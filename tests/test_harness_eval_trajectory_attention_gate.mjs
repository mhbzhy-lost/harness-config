// Task 3 验收测试：维度 3 轨迹效率、维度 4 注意力与路由、维度 5 非劣效门禁与韧性。
// 仅依赖 Node.js 内置模块；fixture 全部为内存 IR 对象或 OS 临时目录，不触碰真实 ~/. 配置。
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  makeTurn, makeToolCall, createEmptySession, finalizeSession, createEmptyConfigSnapshot, estimateTokens, assertNoSecrets,
} from '../harness-eval/scripts/lib/ir.mjs';
import {
  auditTrajectoryEfficiency, isReadOnlyToolCall, isReadOnlyToolTurn, isChainEligibleReadOnlyTurn, findReadOnlyChains,
} from '../harness-eval/scripts/trajectory-efficiency-audit.mjs';
import {
  ATTENTION_GRID, computeAttentionPoint, computeAttention45Grid, compareAttention45Grid, auditAttentionRouting,
} from '../harness-eval/scripts/attention-routing-audit.mjs';
import {
  evaluateChangeGate, auditResilienceChecklist,
} from '../harness-eval/scripts/change-gate-eval.mjs';
import { loadHarnessSessions } from '../harness-eval/scripts/lib/adapters/index.mjs';

const EVAL_ROOT = join(process.cwd(), 'harness-eval');
const SCRIPTS = Object.freeze({
  trajectory: join(EVAL_ROOT, 'scripts', 'trajectory-efficiency-audit.mjs'),
  attention: join(EVAL_ROOT, 'scripts', 'attention-routing-audit.mjs'),
  gate: join(EVAL_ROOT, 'scripts', 'change-gate-eval.mjs'),
});

const TMP_ROOTS = [];
function mkTmp(label) {
  const dir = mkdtempSync(join(tmpdir(), `heval-g3-${label}-`));
  TMP_ROOTS.push(dir);
  return dir;
}
after(() => {
  for (const dir of TMP_ROOTS) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略清理失败 */ }
  }
});

// 金丝雀：任何输出（JSON 序列化后）都不得包含以下字符串。
const CANARIES = ['sk-CANARY_GATE', 'SECRET_TRAJ_CANARY', 'SECRET_ATTENTION_CANARY'];
function assertClean(obj, label = '') {
  const text = typeof obj === 'string' ? obj : JSON.stringify(obj);
  assertNoSecrets(text, CANARIES);
  for (const c of CANARIES) assert.ok(!text.includes(c), `${label} 泄露金丝雀 ${c}`);
}
// 递归断言所有数值有限（不得出现 NaN / Infinity）。
function assertFiniteNumbers(obj, path = '$') {
  if (typeof obj === 'number') assert.ok(Number.isFinite(obj), `${path} 非有限数值: ${obj}`);
  else if (Array.isArray(obj)) obj.forEach((v, i) => assertFiniteNumbers(v, `${path}[${i}]`));
  else if (obj && typeof obj === 'object') for (const [k, v] of Object.entries(obj)) assertFiniteNumbers(v, `${path}.${k}`);
}
const near = (actual, expected, eps = 1e-9, label = '') => assert.ok(Math.abs(actual - expected) < eps, `${label}: ${actual} ≠ ${expected}`);

const MIN = 60_000;
const T0 = 1_700_000_000_000; // 固定基准时间，避免测试依赖 Date.now()
function mkSession(harness, sessionId, turns, overrides = {}) {
  return finalizeSession(createEmptySession(harness, sessionId, { turns, ...overrides }));
}
const R = (name, outputChars = 100) => makeToolCall(name, { outputChars });

function runNode(args, cwd = process.cwd()) {
  const r = spawnSync(process.execPath, args, { cwd, encoding: 'utf8' });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

// ===========================================================================
// 维度 3：trajectory-efficiency-audit
// ===========================================================================
describe('维度 3 trajectory-efficiency-audit', () => {
  const turnAt = (i, fields) => makeTurn({ at: T0 + i * MIN, ...fields });

  function compositeSessions() {
    const main = mkSession('pi', 's-main', [
      turnAt(0, { inputTokens: 1000, outputTokens: 50, userVisibleChars: 800, userWriteChars: 800, assistantVisibleChars: 200, toolCalls: [R('Read')] }),
      turnAt(1, { inputTokens: 1500, outputTokens: 20, toolCalls: [R('Read')] }),
      turnAt(2, { inputTokens: 1800, outputTokens: 20, toolCalls: [R('Grep', 15000)] }), // 大输出污染（tool_call 精确路径）
      turnAt(3, { inputTokens: 1800, outputTokens: 20, toolCalls: [R('Read')] }),
      turnAt(4, { inputTokens: 2200, outputTokens: 20, toolCalls: [R('LS')] }), // 只读链 t1..t4 = 4
      turnAt(5, { inputTokens: 2000, outputTokens: 20, toolCalls: [R('Edit')] }), // 写入打断
      turnAt(6, { inputTokens: 2100, outputTokens: 20, toolCalls: [R('Read')] }),
      turnAt(7, { inputTokens: 2300, outputTokens: 20, toolCalls: [R('Read')] }),
      turnAt(8, { inputTokens: 2400, outputTokens: 20, toolCalls: [R('Read')], hadApprovalOrAsk: true }), // 审批打断：t6..t7 长度 2 不计
      turnAt(9, { inputTokens: 2500, outputTokens: 20, toolCalls: [R('Read')] }),
      turnAt(10, { inputTokens: 2600, outputTokens: 20, toolCalls: [R('Grep')] }),
      turnAt(11, { inputTokens: 2700, outputTokens: 20, toolCalls: [R('Read')] }), // 只读链 t9..t11 = 3
    ], {
      compactions: [
        { at: T0 + 30_000, tokensBefore: 8000, tokensAfter: 4000, trigger: 'manual' }, // 早压缩：之前仅 t0
        { at: T0 + 270_000, tokensBefore: 100000, tokensAfter: 40000, trigger: 'auto' }, // t0..t4
        { at: T0 + 330_000, tokensBefore: 90000, tokensAfter: 95000, trigger: 'auto' }, // not_smaller
      ],
    });
    const sub = mkSession('pi', 's-sub', [
      turnAt(13, { inputTokens: 500, toolCalls: [R('Edit')] }),
      turnAt(14, { inputTokens: 400, toolCalls: [R('Edit')] }),
      turnAt(15, { inputTokens: 300, toolCalls: [R('Edit')] }),
    ], { parentSessionId: 's-main', agentRole: 'subagent' });
    const main2 = mkSession('pi', 's-main2', [20, 21, 22, 23, 24].map((i) => turnAt(i, { inputTokens: 1000, outputTokens: 10 })));
    return [main, sub, main2];
  }

  test('只读工具 / 只读轮判定与 Spec 口径一致', () => {
    assert.equal(isReadOnlyToolCall(R('Read')), true);
    assert.equal(isReadOnlyToolCall(R('Grep')), true);
    assert.equal(isReadOnlyToolCall(R('LS')), true);
    assert.equal(isReadOnlyToolCall(R('Glob')), true);
    assert.equal(isReadOnlyToolCall(R('Edit')), false);
    assert.equal(isReadOnlyToolCall(R('Write')), false);
    assert.equal(isReadOnlyToolCall(R('Bash')), false);
    assert.equal(isReadOnlyToolCall(makeToolCall('mcp__x__read_file')), false); // mcp 类别不可判定为只读
    assert.equal(isReadOnlyToolTurn(makeTurn({ toolCalls: [R('Read'), R('Grep')] })), true);
    assert.equal(isReadOnlyToolTurn(makeTurn({ toolCalls: [R('Read'), R('Edit')] })), false);
    assert.equal(isReadOnlyToolTurn(makeTurn({ toolCalls: [] })), false);
    assert.equal(isChainEligibleReadOnlyTurn(makeTurn({ toolCalls: [R('Read')], hadApprovalOrAsk: true })), false);
    assert.equal(isChainEligibleReadOnlyTurn(makeTurn({ toolCalls: [R('Read')], userWriteChars: 10 })), false);
    assert.equal(isChainEligibleReadOnlyTurn(makeTurn({ toolCalls: [R('Read')] })), true);
  });

  test('findReadOnlyChains：连续 >=3 轮只读链，ΔN = Σ(chainLen-1)，写入/审批/纯文本轮打断', () => {
    const turns = [
      makeTurn({ toolCalls: [R('Read')] }),
      makeTurn({ toolCalls: [R('Read')] }), // 链 1：长度 2（不计）
      makeTurn({ toolCalls: [R('Edit')] }),
      makeTurn({ toolCalls: [R('Read')] }),
      makeTurn({ toolCalls: [R('Grep')] }),
      makeTurn({ toolCalls: [R('Read')] }),
      makeTurn({ toolCalls: [R('LS')] }), // 链 2：长度 4
      makeTurn({}), // 纯文本轮打断
      makeTurn({ toolCalls: [R('Read')] }),
      makeTurn({ toolCalls: [R('Read')] }),
      makeTurn({ toolCalls: [R('Read')] }), // 链 3：长度 3
      makeTurn({ toolCalls: [R('Read')], hadApprovalOrAsk: true }), // 审批轮打断（本身仍是只读工具轮）
    ];
    const chains = findReadOnlyChains(turns, 3);
    assert.equal(chains.length, 2);
    assert.deepEqual(chains.map((c) => [c.startTurn, c.endTurn, c.length]), [[3, 6, 4], [8, 10, 3]]);
    assert.equal(chains.reduce((s, c) => s + c.length - 1, 0), 5);
  });

  test('auditTrajectoryEfficiency：N / g / 只读链 ΔN / 大输出 / 压缩闭环与高危告警', () => {
    const sessions = compositeSessions();
    const resilience = { ...createEmptyConfigSnapshot('pi').resilience, hasAutoCompaction: true, hasOnDemandRecall: false };
    const r = auditTrajectoryEfficiency({ sessions, resilience, largeOutputChars: 12000, earlyCompactionTurns: 5, minChainLength: 3 });
    assertClean(r, 'trajectory');
    assertFiniteNumbers(r);

    assert.equal(r.sessionCount, 3);
    assert.equal(r.mainSessionCount, 2);
    assert.equal(r.subagentSessionCount, 1);
    // 总请求数 N 与会话级 p50/p90
    assert.equal(r.requests.N, 20);
    assert.equal(r.requests.mainSessionN, 17);
    assert.equal(r.requests.p50, 5);
    assert.equal(r.requests.p90, 5);
    // 步均输入增量 g：正增量 [500,300,400,100,200,100,100,100,100] → 中位数 100，p90 = 400
    assert.equal(r.stepGrowth.g, 100);
    assert.equal(r.stepGrowth.p50, 100);
    assert.equal(r.stepGrowth.p90, 400);
    assert.equal(r.stepGrowth.sampleCount, 9);
    // 只读链：长度 4 与 3 → ΔN = 3 + 2 = 5
    assert.equal(r.readOnlyChains.chainCount, 2);
    assert.equal(r.readOnlyChains.totalChainTurns, 7);
    assert.equal(r.readOnlyChains.maxChainLength, 4);
    assert.equal(r.readOnlyChains.savedRequestsDeltaN, 5);
    assert.equal(r.readOnlyChains.chains[0].sessionId, 's-main');
    assert.deepEqual(r.readOnlyChains.chains[0].toolNames, ['Read', 'Grep', 'Read', 'LS']);
    // 大输出污染：tool_call 精确路径
    assert.equal(r.largeOutput.threshold, 12000);
    assert.equal(r.largeOutput.count, 1);
    assert.equal(r.largeOutput.affectedTurns, 1);
    assert.equal(r.largeOutput.source, 'tool_call');
    assert.equal(r.largeOutput.topTools[0].tool, 'Grep');
    assert.equal(r.largeOutput.topTools[0].count, 1);
    assert.equal(r.largeOutput.topTools[0].outputChars, 15000);
    assert.ok(!r.warnings.some((w) => w.includes('outputChars')), 'tool_call 精确路径不应出现回退告警');
    // 压缩-检索闭环
    assert.equal(r.compaction.count, 3);
    assert.equal(r.compaction.notSmallerCount, 1);
    assert.equal(r.compaction.earlyCount, 1);
    assert.equal(r.compaction.autoCount, 2);
    assert.equal(r.compaction.avgTokensBefore, 66000);
    assert.equal(r.resilience.hasOnDemandRecall, false);
    const high = r.alerts.filter((a) => a.severity === 'high');
    assert.equal(high.length, 1);
    assert.equal(high[0].code, 'no_on_demand_recall');

    // 有按需检索 → 无高危告警
    const ok = auditTrajectoryEfficiency({ sessions, resilience: { ...resilience, hasOnDemandRecall: true } });
    assert.equal(ok.alerts.filter((a) => a.severity === 'high').length, 0);
    // 未知（null）→ 不误报高危，但给出 unknown 提示
    const unknown = auditTrajectoryEfficiency({ sessions, resilience: { ...resilience, hasOnDemandRecall: null } });
    assert.equal(unknown.alerts.filter((a) => a.severity === 'high').length, 0);
    assert.ok(unknown.warnings.some((w) => w.includes('hasOnDemandRecall')));
    assert.equal(unknown.resilience.hasOnDemandRecall, null);
  });

  test('大输出 outputChars 数据源：tool_call / turn_fallback / mixed 显式标注并告警', () => {
    const toolCallOnly = mkSession('pi', 'a', [
      makeTurn({ toolCalls: [R('Read', 13000), R('Grep', 20000)] }),
      makeTurn({ toolCalls: [R('Read', 20000), R('Grep', 100)] }),
    ]);
    const r1 = auditTrajectoryEfficiency({ sessions: [toolCallOnly] });
    assert.equal(r1.largeOutput.source, 'tool_call');
    assert.equal(r1.largeOutput.count, 3);
    assert.equal(r1.largeOutput.affectedTurns, 2);
    assert.deepEqual(r1.largeOutput.topTools, [
      { tool: 'Read', category: 'file', count: 2, outputChars: 33000 },
      { tool: 'Grep', category: 'search', count: 1, outputChars: 20000 },
    ]);
    assert.ok(!r1.warnings.some((w) => w.includes('outputChars')));

    const fallback = mkSession('pi', 'b', [
      makeTurn({ assistantVisibleChars: 15000, toolCalls: [makeToolCall('Read')] }),
      makeTurn({ assistantVisibleChars: 100, toolCalls: [makeToolCall('Grep')] }),
      makeTurn({ assistantVisibleChars: 50000 }), // 无工具调用的纯文本轮不计
    ]);
    const r2 = auditTrajectoryEfficiency({ sessions: [fallback] });
    assert.equal(r2.largeOutput.source, 'turn_fallback');
    assert.equal(r2.largeOutput.count, 1);
    assert.equal(r2.largeOutput.topTools[0].tool, 'Read');
    assert.equal(r2.largeOutput.topTools[0].outputChars, 15000);
    assert.ok(r2.warnings.some((w) => w.includes('outputChars') && w.includes('回退')));

    const mixed = mkSession('pi', 'c', [
      makeTurn({ toolCalls: [R('Read', 13000)] }),
      makeTurn({ assistantVisibleChars: 20000, toolCalls: [makeToolCall('Bash')] }),
    ]);
    const r3 = auditTrajectoryEfficiency({ sessions: [mixed] });
    assert.equal(r3.largeOutput.source, 'mixed');
    assert.equal(r3.largeOutput.count, 2);
    assert.ok(r3.warnings.some((w) => w.includes('outputChars')));

    // 同一轮内部分 toolCall 缺字段：按 tool_call 精确评估已知项，缺失项计 unknown，不回退
    const partial = mkSession('pi', 'd', [makeTurn({ assistantVisibleChars: 90000, toolCalls: [R('Read', 50), makeToolCall('Grep')] })]);
    const r4 = auditTrajectoryEfficiency({ sessions: [partial] });
    assert.equal(r4.largeOutput.count, 0);
    assert.equal(r4.largeOutput.source, 'tool_call');
    assert.equal(r4.largeOutput.unknownToolCalls, 1);
  });

  test('空会话集与缺少 resilience 输入时输出安全默认值（无 NaN、无高危告警）', () => {
    const r = auditTrajectoryEfficiency({ sessions: [] });
    assertFiniteNumbers(r);
    assert.equal(r.requests.N, 0);
    assert.equal(r.requests.p50, null);
    assert.equal(r.stepGrowth.g, null);
    assert.equal(r.readOnlyChains.savedRequestsDeltaN, 0);
    assert.equal(r.compaction.count, 0);
    assert.equal(r.compaction.avgTokensBefore, null);
    assert.equal(r.resilience.hasOnDemandRecall, null);
    assert.equal(r.alerts.filter((a) => a.severity === 'high').length, 0);
  });

  test('F-d0fd4bed2fc9：Pi 适配器多步只读工具循环端到端 → N=4 且检出只读链', () => {
    const home = mkTmp('pi-chain-e2e');
    const iso = (ms) => new Date(ms).toISOString();
    const rows = [
      { type: 'session', version: 3, id: 'pi-chain-e2e', timestamp: iso(T0), cwd: '/proj/x' },
      { type: 'message', id: 'm0', timestamp: iso(T0), message: { role: 'user', content: [{ type: 'text', text: 'audit the repo' }] } },
    ];
    ['read', 'grep', 'read', 'read'].forEach((name, i) => {
      const at = T0 + 1000 * (i + 1);
      rows.push({ type: 'message', id: `a${i}`, timestamp: iso(at), message: { role: 'assistant', content: [{ type: 'text', text: `step ${i}` }, { type: 'toolCall', id: `c${i}`, name, arguments: {} }], usage: { input: 100 + i, output: 10, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 200 }, model: 'glm-5.4' } });
      rows.push({ type: 'message', id: `t${i}`, timestamp: iso(at + 500), message: { role: 'toolResult', toolCallId: `c${i}`, toolName: name, content: [{ type: 'text', text: 'out' }], isError: false, durationMs: 7 } });
    });
    const file = join(home, '.pi', 'agent', 'sessions', 'proj', '2026-12-15T10-00-00_pi-chain-e2e.jsonl');
    mkdirSync(join(home, '.pi', 'agent', 'sessions', 'proj'), { recursive: true });
    writeFileSync(file, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
    const sessions = loadHarnessSessions('pi', { homeDir: home, sinceMs: T0 - MIN });
    assert.equal(sessions.length, 1, JSON.stringify(sessions.map((s) => s.sessionId)));
    const s = sessions[0];
    assert.equal(s.turns.length, 4);
    const r = auditTrajectoryEfficiency({
      sessions,
      resilience: { ...createEmptyConfigSnapshot('pi').resilience, hasAutoCompaction: true, hasOnDemandRecall: false },
      minChainLength: 3,
    });
    assert.equal(r.requests.N, 4);
    assert.equal(r.requests.mainSessionN, 4);
    assert.equal(r.requests.subagentN, 0);
    assert.ok(r.readOnlyChains.chainCount >= 1, JSON.stringify(r.readOnlyChains));
    assert.ok(r.readOnlyChains.chains.length >= 1);
    assert.ok(r.readOnlyChains.savedRequestsDeltaN > 0);
    assertFiniteNumbers(r);
  });
});

// ===========================================================================
// 维度 4：attention-routing-audit
// ===========================================================================
describe('维度 4 attention-routing-audit', () => {
  const BASE = { readTokens: 3000, writeTokens: 300, recapTokens: 600, switches: 2 };

  test('ATTENTION_GRID 精确 45 点：[200,300,500] × [20,30,60] × [0,5,15,30,60]', () => {
    assert.ok(Array.isArray(ATTENTION_GRID));
    assert.equal(ATTENTION_GRID.length, 45);
    const keys = new Set(ATTENTION_GRID.map((p) => `${p.nuRead}/${p.nuWrite}/${p.rBarSeconds}`));
    assert.equal(keys.size, 45);
    for (const nuRead of [200, 300, 500]) for (const nuWrite of [20, 30, 60]) for (const rBarSeconds of [0, 5, 15, 30, 60]) {
      assert.ok(keys.has(`${nuRead}/${nuWrite}/${rBarSeconds}`));
    }
    assert.deepEqual(ATTENTION_GRID[0], { nuRead: 200, nuWrite: 20, rBarSeconds: 0 });
    assert.deepEqual(ATTENTION_GRID[44], { nuRead: 500, nuWrite: 60, rBarSeconds: 60 });
  });

  test('computeAttention45Grid / computeAttentionPoint 与 Spec §4.4 公式手算值相等（误差 < 1e-9）', () => {
    const p = computeAttentionPoint(BASE, 300, 30, 5); // 主算例 A
    near(p.aRead, 10, 1e-9, 'aRead');
    near(p.aWrite, 10, 1e-9, 'aWrite');
    near(p.aRecap, 2 + 2 * 5 / 60, 1e-9, 'aRecap');
    near(p.a, 22 + 1 / 6, 1e-9, 'a');
    near(p.gamma, 1 - (2 + 1 / 6) / (22 + 1 / 6), 1e-9, 'gamma');

    const p0 = computeAttentionPoint(BASE, 200, 20, 0);
    near(p0.aRead, 15); near(p0.aWrite, 15); near(p0.aRecap, 3); near(p0.a, 33); near(p0.gamma, 1 - 3 / 33);
    const pMax = computeAttentionPoint(BASE, 500, 60, 60);
    near(pMax.aRead, 6); near(pMax.aWrite, 5); near(pMax.aRecap, 600 / 500 + 2 * 60 / 60); near(pMax.a, 6 + 5 + 1.2 + 2);
    // A = 0 → gamma = null
    const zero = computeAttentionPoint({ readTokens: 0, writeTokens: 0, recapTokens: 0, switches: 0 }, 300, 30, 5);
    assert.equal(zero.a, 0);
    assert.equal(zero.gamma, null);

    const grid = computeAttention45Grid(BASE);
    assertClean(grid, 'grid');
    assert.equal(grid.points.length, 45);
    const main = grid.points.find((x) => x.nuRead === 300 && x.nuWrite === 30 && x.rBarSeconds === 5);
    assert.deepEqual(main, { ...grid.mainCase });
    near(grid.mainCase.a, 22 + 1 / 6, 1e-9);
    near(grid.minA, computeAttentionPoint(BASE, 500, 60, 0).a, 1e-9);
    near(grid.maxA, computeAttentionPoint(BASE, 200, 20, 60).a, 1e-9);
    // 空输入安全
    const empty = computeAttention45Grid({});
    assert.equal(empty.points.length, 45);
    assert.ok(empty.points.every((x) => x.a === 0 && x.gamma === null));
  });

  test('compareAttention45Grid：全 <1 → true；跨 1 → false；相等 → false；ctrl.A === 0 → null', () => {
    const cand = { readTokens: 1500, writeTokens: 300, recapTokens: 300, switches: 1 };
    const robust = compareAttention45Grid(BASE, cand);
    assert.equal(robust.comparedPoints, 45);
    assert.equal(robust.directionallyRobust, true);
    assert.ok(robust.ratios.every((x) => x.ratio < 1));
    assert.ok(robust.maxRatio < 1);
    assert.equal(robust.zeroBaselinePoints, 0);

    const cross = compareAttention45Grid(BASE, { readTokens: 2400, writeTokens: 450, recapTokens: 600, switches: 2 });
    assert.equal(cross.directionallyRobust, false);
    assert.equal(cross.crossesOne, true);
    assert.ok(cross.minRatio < 1 && cross.maxRatio > 1);

    const same = compareAttention45Grid(BASE, { ...BASE });
    assert.equal(same.directionallyRobust, false);
    assert.ok(same.ratios.every((x) => x.ratio === 1));

    const worse = compareAttention45Grid(BASE, { readTokens: 9000, writeTokens: 900, recapTokens: 1800, switches: 6 });
    assert.equal(worse.directionallyRobust, false);
    assert.ok(worse.minRatio > 1);

    // 接受 computeAttention45Grid 的输出作为输入
    assert.equal(compareAttention45Grid(computeAttention45Grid(BASE), computeAttention45Grid(cand)).directionallyRobust, true);

    const zero = compareAttention45Grid({ readTokens: 0, writeTokens: 0, recapTokens: 0, switches: 0 }, cand);
    assert.equal(zero.directionallyRobust, null);
    assert.equal(zero.zeroBaselinePoints, 45);
    assert.ok(zero.ratios.every((x) => x.ratio === null));
    // 部分 ctrl.A === 0（r̄ = 0 处）同样不可比较 → null，并给出零点数
    const partial = compareAttention45Grid({ readTokens: 0, writeTokens: 0, recapTokens: 0, switches: 1 }, cand);
    assert.equal(partial.directionallyRobust, null);
    assert.equal(partial.zeroBaselinePoints, 9);
    assert.equal(partial.ratios.filter((x) => x.ratio === null).length, 9);
  });

  function attentionSessions() {
    const m1 = mkSession('pi', 'm1', [
      makeTurn({ at: 0, inputTokens: 1000, outputTokens: 100, assistantVisibleChars: 2000, userWriteChars: 800, toolCalls: [makeToolCall('Read')], model: 'coordinator-lite' }),
      makeTurn({ at: 4, inputTokens: 1100, outputTokens: 50, assistantVisibleChars: 2000, toolCalls: [makeToolCall('Read')], hadApprovalOrAsk: true, model: 'coordinator-lite' }),
      makeTurn({ at: 8, inputTokens: 1200, outputTokens: 50, assistantVisibleChars: 2000, userWriteChars: 400, toolCalls: [makeToolCall('Grep')], model: 'coordinator-lite' }),
      makeTurn({ at: 12, inputTokens: 1300, outputTokens: 50, assistantVisibleChars: 2000, toolCalls: [makeToolCall('Edit')], model: 'coordinator-lite' }),
    ], { model: 'coordinator-lite' });
    const m2 = mkSession('pi', 'm2', [
      makeTurn({ at: 1, inputTokens: 500, outputTokens: 10, userWriteChars: 200 }),
      makeTurn({ at: 3, inputTokens: 500, outputTokens: 10 }),
    ], { model: 'coordinator-lite' });
    const c1 = mkSession('pi', 'c1', [
      makeTurn({ at: 2, inputTokens: 2000, outputTokens: 500, assistantVisibleChars: 400 }),
      makeTurn({ at: 6, inputTokens: 3000, outputTokens: 500, assistantVisibleChars: 8000 }), // 末轮 2000 tok → 上限 1600
    ], { parentSessionId: 'm1', agentRole: 'subagent', model: 'strong-alpha' });
    const c2 = mkSession('pi', 'c2', [
      makeTurn({ at: 10, inputTokens: 300, outputTokens: 50, assistantVisibleChars: 2000 }),
      makeTurn({ inputTokens: 300, outputTokens: 50, assistantVisibleChars: 0 }), // 无时间戳：不参与 switches
    ], { parentSessionId: 'm1', agentRole: 'subagent', model: 'weak-beta' });
    return [m1, m2, c1, c2];
  }

  test('auditAttentionRouting：IR 推导 read/write/recap/switches，父子占比、模型分布、只读噪音比', () => {
    const r = auditAttentionRouting({ sessions: attentionSessions() });
    assertClean(r, 'attention');
    assertFiniteNumbers(r);
    assert.equal(r.sessionCount, 4);
    assert.equal(r.mainSessionCount, 2);
    assert.equal(r.subagentSessionCount, 2);
    assert.equal(r.inputs.readTokens, 2000); // m1 四轮 × 2000 字符 → 500 tok
    assert.equal(r.inputs.writeTokens, 100); // 仅 m1 首条用户消息(800)之外的 400 字符
    assert.equal(r.inputs.firstUserMessageTokens, 250);
    assert.equal(r.inputs.subagentRecapTokens, 2100); // min(2000,1600) + 500
    assert.equal(r.inputs.subagentRecapCappedCount, 1);
    assert.equal(r.inputs.recapTokens, 2100);
    assert.equal(r.inputs.multiSessionRecapTokens, 0);
    assert.equal(r.inputs.multiSessionRecapSource, 'unobservable');
    assert.equal(r.inputs.mainSessionSwitches, 2);
    assert.equal(r.inputs.subagentInterventions, 2);
    assert.equal(r.inputs.switches, 4);
    assert.equal(r.inputs.undatedTurns, 1);
    near(r.grid.mainCase.aRead, 2000 / 300);
    near(r.grid.mainCase.aWrite, 100 / 30);
    near(r.grid.mainCase.aRecap, 2100 / 300 + 4 * 5 / 60);
    near(r.grid.mainCase.a, 2000 / 300 + 100 / 30 + 2100 / 300 + 1 / 3);

    const ts = r.routing.tokenShare;
    assert.equal(ts.parentTokens, 5870);
    assert.equal(ts.childTokens, 6700); // c1 6000 + c2 两轮各 350
    assert.equal(ts.totalTokens, 12570);
    near(ts.parentShare, 5870 / 12570);
    near(ts.childShare, 6700 / 12570);
    assert.deepEqual(r.routing.modelTokenDistribution.map((m) => [m.model, m.tokens]), [
      ['strong-alpha', 6000], ['coordinator-lite', 5870], ['weak-beta', 700],
    ]);
    near(r.routing.modelTokenDistribution[0].share, 6000 / 12570);
    const noise = r.routing.readOnlyNoise;
    assert.equal(noise.readOnlyTurns, 3);
    assert.equal(noise.approvalTurns, 1);
    assert.equal(noise.interruptedTurns, 1);
    assert.equal(noise.noisyTurns, 2);
    near(noise.noiseRatio, 2 / 3);
    // 未传 --strong-models：不猜测模型 ID
    assert.equal(r.routing.strongModels, null);
    assert.equal(r.routing.roleReversalDetected, null);
    assert.equal(r.routing.pattern, 'not_assessed');
    assert.equal(r.routing.coordinatorModel, 'coordinator-lite');
    assert.equal(r.routing.coordinatorIsStrong, null);
    assert.equal(r.routing.strongExecutionShare, null);
  });

  test('auditAttentionRouting：传入 strong-models 时检出弱协调+强执行（>85%）role_reversal_antipattern', () => {
    const detected = auditAttentionRouting({ sessions: attentionSessions(), strongModels: ['strong-alpha'] });
    assert.deepEqual(detected.routing.strongModels, ['strong-alpha']);
    assert.equal(detected.routing.executionTokens, 6700);
    assert.equal(detected.routing.strongExecutionTokens, 6000);
    near(detected.routing.strongExecutionShare, 6000 / 6700);
    assert.equal(detected.routing.coordinatorIsStrong, false);
    assert.equal(detected.routing.roleReversalDetected, true);
    assert.equal(detected.routing.pattern, 'role_reversal_antipattern');
    assert.ok(detected.alerts.some((a) => a.code === 'role_reversal_antipattern'));
    assertClean(detected, 'attention-strong');

    // 强模型占比 <= 85% → 不检出
    const weak = auditAttentionRouting({ sessions: attentionSessions(), strongModels: 'weak-beta' });
    assert.equal(weak.routing.roleReversalDetected, false);
    assert.equal(weak.routing.pattern, 'no_role_reversal');
    assert.ok(weak.routing.strongExecutionShare <= 0.85);
    // 协调器本身是强模型 → 不构成角色反转
    const strongCoord = auditAttentionRouting({ sessions: attentionSessions(), strongModels: 'strong-alpha,coordinator-lite' });
    assert.equal(strongCoord.routing.coordinatorIsStrong, true);
    assert.equal(strongCoord.routing.roleReversalDetected, false);
    // 大小写不敏感 + 子串匹配（兼容 provider 前缀，如 zai-coding-cn/glm-5.4）
    const prefixed = auditAttentionRouting({ sessions: attentionSessions(), strongModels: 'Alpha' });
    assert.deepEqual(prefixed.routing.strongModels, ['alpha']);
    assert.equal(prefixed.routing.roleReversalDetected, true);
    // 显式传入但无任何匹配：占比为 0（已评估、未反转），而非 null
    const nomatch = auditAttentionRouting({ sessions: attentionSessions(), strongModels: 'no-such-model' });
    assert.equal(nomatch.routing.strongExecutionShare, 0);
    assert.equal(nomatch.routing.roleReversalDetected, false);
  });

  test('auditAttentionRouting：空会话集输出安全默认值', () => {
    const r = auditAttentionRouting({ sessions: [] });
    assertFiniteNumbers(r);
    assert.equal(r.routing.tokenShare.parentShare, null);
    assert.equal(r.routing.readOnlyNoise.noiseRatio, null);
    assert.equal(r.routing.roleReversalDetected, null);
    assert.equal(r.grid.mainCase.a, 0);
  });
});

// ===========================================================================
// 维度 5：change-gate-eval
// ===========================================================================
describe('维度 5 change-gate-eval', () => {
  // [taskId, score0, score1, cost0, cost1]
  function pair(specs) {
    const baseline = [], candidate = [];
    for (const [taskId, s0, s1, c0, c1] of specs) {
      baseline.push({ taskId, score: s0, cost: c0 });
      candidate.push({ taskId, score: s1, cost: c1 });
    }
    return { baseline, candidate };
  }
  const six = (row) => pair(['a', 'b', 'c', 'd', 'e', 'f'].map((id) => [id, ...row]));

  test('mulberry32 bootstrap：seed 42 两次运行字节一致，输出不含 NaN/Infinity', () => {
    const { baseline, candidate } = pair([['t1', 1, 0.5, 10, 8], ['t2', 1, 2, 10, 9], ['t3', 2, 1, 10, 7]]);
    const s1 = JSON.stringify(evaluateChangeGate(baseline, candidate, { seed: 42 }));
    const s2 = JSON.stringify(evaluateChangeGate(baseline, candidate, { seed: 42 }));
    assert.equal(s1, s2);
    assert.ok(!s1.includes('NaN') && !s1.includes('Infinity'));
    const r = evaluateChangeGate(baseline, candidate);
    assert.equal(r.seed, 42);
    assert.equal(r.iterations, 2000);
    assert.equal(r.epsilon, 0.05);
    assert.equal(r.bootstrap.quantile, 'sorted[Math.floor(q * (n - 1))]');
    // 不同 seed 仍确定性
    assert.equal(JSON.stringify(evaluateChangeGate(baseline, candidate, { seed: 7 })), JSON.stringify(evaluateChangeGate(baseline, candidate, { seed: 7 })));
  });

  test('6 态判定表：valid_optimization 双路径', () => {
    // 规则 1：l > 0 且成本未增
    const r1 = evaluateChangeGate(...Object.values(six([1, 2, 10, 10])));
    assert.equal(r1.verdict, 'valid_optimization');
    assert.equal(r1.decision.matchedRule, 1);
    assert.equal(r1.decision.costLower, false);
    assert.equal(r1.decision.costNotHigher, true);
    assert.deepEqual(r1.ci95, [1, 1]);
    // 规则 2：l > -ε 且 l <= 0 且成本严格下降
    const r2 = evaluateChangeGate(...Object.values(six([1, 1, 10, 8])));
    assert.equal(r2.verdict, 'valid_optimization');
    assert.equal(r2.decision.matchedRule, 2);
    assert.deepEqual(r2.ci95, [0, 0]);
    assert.equal(r2.totals.baseline.W, 6);
    assert.equal(r2.totals.candidate.W, 6);
    assert.equal(r2.totals.baseline.C, 60);
    assert.equal(r2.totals.candidate.C, 48);
    near(r2.totals.baseline.eta, 0.1);
    near(r2.totals.candidate.eta, 0.125);
    near(r2.gainRatio, 1.25);
  });

  test('6 态判定表：quality_cost_tradeoff / cost_quality_tradeoff', () => {
    const r3 = evaluateChangeGate(...Object.values(six([1, 2, 10, 12])));
    assert.equal(r3.verdict, 'quality_cost_tradeoff');
    assert.equal(r3.decision.matchedRule, 3);
    const r4 = evaluateChangeGate(...Object.values(six([1, 0, 10, 8])));
    assert.equal(r4.verdict, 'cost_quality_tradeoff');
    assert.equal(r4.decision.matchedRule, 4);
    assert.deepEqual(r4.ci95, [-1, -1]);
    assert.equal(r4.totals.candidate.W, 0);
    assert.equal(r4.gainRatio, 0);
  });

  test('6 态判定表：inconclusive（CI 跨越 -ε 边界）', () => {
    const { baseline, candidate } = pair([['t1', 1, 0, 10, 8], ['t2', 1, 1.9, 10, 8], ['t3', 1, 0, 10, 8], ['t4', 1, 1.9, 10, 8]]);
    const r = evaluateChangeGate(baseline, candidate, { seed: 42 });
    assert.equal(r.verdict, 'inconclusive');
    assert.equal(r.decision.matchedRule, 5);
    assert.ok(r.ci95[0] <= -0.05, `l=${r.ci95[0]}`);
    assert.ok(r.ci95[1] > -0.05, `u=${r.ci95[1]}`);
    // 同样质量差但成本上升时仍为 inconclusive（规则 4 要求 costLower）
    const up = pair([['t1', 1, 0, 10, 12], ['t2', 1, 1.9, 10, 12], ['t3', 1, 0, 10, 12], ['t4', 1, 1.9, 10, 12]]);
    assert.equal(evaluateChangeGate(up.baseline, up.candidate, { seed: 42 }).verdict, 'inconclusive');
  });

  test('baseline === candidate 退化：CI [0,0] → regression_or_no_gain；全失败 W=0；零成本无 NaN/Infinity', () => {
    const { baseline } = six([1, 1, 10, 10]);
    const same = evaluateChangeGate(baseline, baseline);
    assert.deepEqual(same.ci95, [0, 0]);
    assert.equal(same.verdict, 'regression_or_no_gain');
    assert.equal(same.decision.matchedRule, 6);
    assert.equal(same.decision.costLower, false);
    assert.equal(same.decision.costNotHigher, true);
    assert.equal(same.gainRatio, 1);
    assertClean(same, 'gate-same');

    // 质量显著劣化且成本上升 → regression_or_no_gain
    const worse = evaluateChangeGate(...Object.values(six([1, 0, 10, 12])));
    assert.equal(worse.verdict, 'regression_or_no_gain');
    assert.equal(worse.decision.matchedRule, 6);

    // 全失败：W = 0，η = 0，G = 0
    const allFail = pair([['x', 1, 0, 10, 5], ['y', 2, 0, 10, 5]]);
    const fail = evaluateChangeGate(allFail.baseline, allFail.candidate);
    assert.equal(fail.totals.candidate.W, 0);
    assert.equal(fail.totals.candidate.eta, 0);
    assert.equal(fail.gainRatio, 0);
    assertFiniteNumbers(fail);

    // 零成本：C = 0 → η = null，G = null，绝不产生 NaN/Infinity
    const zeroCost = six([1, 2, 0, 0]);
    const zc = evaluateChangeGate(zeroCost.baseline, zeroCost.candidate);
    assert.equal(zc.totals.baseline.C, 0);
    assert.equal(zc.totals.baseline.eta, null);
    assert.equal(zc.totals.candidate.eta, null);
    assert.equal(zc.gainRatio, null);
    assert.equal(zc.verdict, 'valid_optimization');
    assertFiniteNumbers(zc);
    // baseline 零成本、candidate 有成本 → η0 = null → G = null（η0 > 0 不成立）
    const half = six([1, 1, 0, 5]);
    const hr = evaluateChangeGate(half.baseline, half.candidate);
    assert.equal(hr.gainRatio, null);
    assert.equal(hr.verdict, 'regression_or_no_gain');
    assertFiniteNumbers(hr);
  });

  test('按 taskId 内连接：matched / unmatched 计数；无交集 → insufficient_data', () => {
    const { baseline, candidate } = pair([['a', 1, 1, 1, 1], ['b', 1, 2, 1, 1], ['c', 1, 1, 1, 1], ['d', 1, 1, 1, 1]]);
    const r = evaluateChangeGate(baseline, [...candidate.filter((t) => t.taskId !== 'a'), { taskId: 'e', score: 3, cost: 1 }]);
    assert.equal(r.matchedCount, 3);
    assert.equal(r.unmatchedBaselineCount, 1);
    assert.equal(r.unmatchedCandidateCount, 1);
    assert.deepEqual(r.unmatchedBaselineTaskIds, ['a']);
    assert.deepEqual(r.unmatchedCandidateTaskIds, ['e']);
    // 任务顺序不影响结果（按 taskId 排序后采样）
    const shuffled = evaluateChangeGate([...baseline].reverse(), [...candidate].reverse());
    const straight = evaluateChangeGate(baseline, candidate);
    assert.equal(JSON.stringify(shuffled), JSON.stringify(straight));

    const none = evaluateChangeGate(pair([['a', 1, 1, 1, 1]]).baseline, pair([['b', 1, 1, 1, 1]]).candidate);
    assert.equal(none.verdict, 'insufficient_data');
    assert.equal(none.matchedCount, 0);
    assert.equal(none.unmatchedBaselineCount, 1);
    assert.equal(none.unmatchedCandidateCount, 1);
    assert.equal(none.ci95, null);
    assert.equal(none.gainRatio, null);
    assertFiniteNumbers(none);
    // 空输入
    assert.equal(evaluateChangeGate([], []).verdict, 'insufficient_data');
  });

  test('accepted 缺省按 score >= 1 推导；非法条目被剔除并告警', () => {
    const baseline = [{ taskId: 'a', score: 1, cost: 1 }, { taskId: 'b', score: 0.5, cost: 1 }, { taskId: 'c', score: 2, cost: 1 }];
    const candidate = [{ taskId: 'a', score: 0.2, cost: 1 }, { taskId: 'b', score: 1, accepted: true, cost: 1 }, { taskId: 'c', score: 5, accepted: false, cost: 1 }];
    const r = evaluateChangeGate(baseline, candidate);
    assert.equal(r.totals.baseline.W, 2);
    assert.equal(r.totals.candidate.W, 1);
    const dirty = evaluateChangeGate(
      [{ taskId: 'a', score: 1, cost: 1 }, { taskId: 'a', score: 1, cost: 1 }, { taskId: '', score: 1, cost: 1 }, { taskId: 'bad', score: 'x', cost: 1 }, { taskId: 'neg', score: 1, cost: -1 }],
      [{ taskId: 'a', score: 2, cost: 1 }, { taskId: 'a', score: 2, cost: 1 }],
    );
    assert.equal(dirty.matchedCount, 1);
    assert.equal(dirty.invalidBaselineItems, 3);
    assert.equal(dirty.duplicateBaselineTaskIds, 1);
    assert.equal(dirty.duplicateCandidateTaskIds, 1);
    assert.ok(dirty.warnings.length >= 3);
  });

  test('auditResilienceChecklist：返回 6 项状态与缺口建议', () => {
    const config = createEmptyConfigSnapshot('pi');
    config.resilience = { ...config.resilience, hasAutoCompaction: true, hasOnDemandRecall: false, hasPermissionGate: true };
    const r = auditResilienceChecklist({ config });
    assertClean(r, 'resilience');
    assert.equal(r.harness, 'pi');
    assert.equal(r.items.length, 6);
    assert.deepEqual(r.items.map((i) => i.id), [
      'hasAutoCompaction', 'hasOnDemandRecall', 'hasSubagentIsolation', 'hasPermissionGate', 'hasHookGuard', 'hasRecovery',
    ]);
    assert.deepEqual(r.items.map((i) => i.status), [true, false, 'unknown', true, 'unknown', 'unknown']);
    assert.equal(r.items[1].gap !== null, true);
    assert.equal(r.items[0].gap, null);
    assert.equal(r.summary.present, 2);
    assert.equal(r.summary.missing, 1);
    assert.equal(r.summary.unknown, 3);
    assert.equal(r.gaps.length, 4);
    // 从适配器加载缺失配置 → 全部 unknown
    const home = mkTmp('resilience');
    const missing = auditResilienceChecklist({ harness: 'pi', homeDir: home });
    assert.equal(missing.harness, 'pi');
    assert.equal(missing.availability, 'missing');
    assert.ok(missing.items.every((i) => i.status === 'unknown'));
    assert.equal(missing.summary.unknown, 6);
  });

  test('F-f959abfffdb6：--seed 0 不再被静默替换为 42（API + CLI），iterations 仍要求 >= 1', () => {
    const baseline = [{ taskId: 'a', score: 1, cost: 10 }, { taskId: 'b', score: 1, cost: 10 }];
    const candidate = [{ taskId: 'a', score: 2, cost: 10 }, { taskId: 'b', score: 2, cost: 9 }];
    const zero = evaluateChangeGate(baseline, candidate, { seed: 0, iterations: 200 });
    assert.equal(zero.seed, 0, 'seed 0 必须被保留');
    const zero2 = evaluateChangeGate(baseline, candidate, { seed: 0, iterations: 200 });
    assert.equal(JSON.stringify(zero), JSON.stringify(zero2), '同 seed 字节一致');
    assert.equal(evaluateChangeGate(baseline, candidate, { iterations: 200 }).seed, 42, '未提供 seed 时仍为默认 42');
    assert.equal(evaluateChangeGate(baseline, candidate, { seed: -1 }).seed, 42, '负数 seed 回退默认');
    assert.equal(evaluateChangeGate(baseline, candidate, { seed: 1.5 }).seed, 42, '非整数 seed 回退默认');
    assert.equal(evaluateChangeGate(baseline, candidate, { iterations: 0 }).iterations, 2000, 'iterations 仍要求 >= 1');
    assert.equal(evaluateChangeGate(baseline, candidate, { seed: '' }).seed, 42, '空串视为未提供');
    assertFiniteNumbers(zero);

    const dir = mkTmp('gate-seed0');
    const bPath = join(dir, 'baseline.json');
    const cPath = join(dir, 'candidate.json');
    writeFileSync(bPath, JSON.stringify(baseline));
    writeFileSync(cPath, JSON.stringify(candidate));
    const r = runNode([SCRIPTS.gate, '--baseline', bPath, '--candidate', cPath, '--seed', '0', '--iterations', '200', '--json']);
    assert.equal(r.code, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.seed, 0);
    assert.equal(out.iterations, 200);
    const r2 = runNode([SCRIPTS.gate, '--baseline', bPath, '--candidate', cPath, '--seed', '0', '--iterations', '200', '--json']);
    assert.equal(r2.stdout, r.stdout, '同 seed 两次运行字节一致');
  });

  test('F-88122a4d5c49：极大有限 score/cost 溢出 → 归一化 null + insufficient_data，绝不输出 Infinity/NaN', () => {
    const baseline = [{ taskId: 'a', score: -1e308, cost: 1e308 }, { taskId: 'b', score: 0, cost: 1e308 }];
    const candidate = [{ taskId: 'a', score: 1e308, cost: 1e308 }, { taskId: 'b', score: 0, cost: 1e308 }];
    const g = evaluateChangeGate(baseline, candidate, { seed: 42, iterations: 200 });
    assert.equal(g.verdict, 'insufficient_data');
    assert.equal(g.qualityDelta, null);
    assert.equal(g.ci95, null);
    assert.equal(g.bootstrap, null);
    assert.equal(g.decision, null);
    assert.equal(g.tasks[0].deltaQ, null, '溢出 deltaQ 应归一化为 null');
    assert.equal(g.totals.baseline.C, null, '溢出成本总和应归一化为 null');
    assert.equal(g.totals.candidate.C, null);
    assert.equal(g.gainRatio, null);
    assert.ok(g.warnings.some((w) => /溢出/.test(w)), JSON.stringify(g.warnings));
    assertFiniteNumbers(g);

    // 仅成本溢出（质量正常）
    const g2 = evaluateChangeGate(
      [{ taskId: 'a', score: 1, cost: 1e308 }, { taskId: 'b', score: 1, cost: 1e308 }],
      [{ taskId: 'a', score: 2, cost: 1e308 }, { taskId: 'b', score: 2, cost: 1e308 }],
      { iterations: 100 },
    );
    assert.equal(g2.verdict, 'insufficient_data');
    assert.equal(g2.totals.baseline.C, null);
    assert.equal(g2.ci95, null);
    assertFiniteNumbers(g2);

    // 正常输入不受影响
    const ok = evaluateChangeGate([{ taskId: 'a', score: 1, cost: 10 }], [{ taskId: 'a', score: 2, cost: 10 }], { iterations: 100 });
    assert.equal(ok.verdict, 'valid_optimization');
    assertFiniteNumbers(ok);

    const dir = mkTmp('gate-overflow');
    const bPath = join(dir, 'baseline.json');
    const cPath = join(dir, 'candidate.json');
    writeFileSync(bPath, JSON.stringify(baseline));
    writeFileSync(cPath, JSON.stringify(candidate));
    const r = runNode([SCRIPTS.gate, '--baseline', bPath, '--candidate', cPath, '--iterations', '200', '--json']);
    assert.equal(r.code, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.verdict, 'insufficient_data');
    assert.equal(out.decision, null);
    assert.equal(out.ci95, null);
    assert.equal(out.tasks[0].deltaQ, null);
    assertFiniteNumbers(out);
  });
});

// ===========================================================================
// CLI 子进程：退出码 0、合法 JSON、金丝雀、软链入口、--markdown
// ===========================================================================
describe('CLI 子进程与软链入口', () => {
  test('trajectory-efficiency-audit.mjs：--json / 软链 / --markdown', () => {
    const home = mkTmp('traj-home');
    const r = runNode([SCRIPTS.trajectory, '--harness', 'pi', '--home', home, '--json']);
    assert.equal(r.code, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assertClean(out, 'traj-cli');
    assert.equal(out.schema, 'harness-eval/trajectory-efficiency/report/1');
    assert.equal(out.results.pi.schema, 'harness-eval/trajectory-efficiency/1');
    assert.equal(out.results.pi.sessionCount, 0);
    assert.equal(out.results.pi.alerts.filter((a) => a.severity === 'high').length, 0);

    const link = join(home, 'traj-link.mjs');
    symlinkSync(SCRIPTS.trajectory, link);
    const l = runNode([link, '--harness', 'pi', '--home', home]);
    assert.equal(l.code, 0, l.stderr);
    assert.equal(JSON.parse(l.stdout).results.pi.sessionCount, 0);

    const md = runNode([SCRIPTS.trajectory, '--harness', 'pi', '--home', home, '--markdown']);
    assert.equal(md.code, 0, md.stderr);
    assert.ok(md.stdout.startsWith('# '), md.stdout.slice(0, 40));
    assert.ok(md.stdout.includes('pi'));
    assertClean(md.stdout, 'traj-md');
  });

  test('attention-routing-audit.mjs：--json / --strong-models / 软链 / --markdown', () => {
    const home = mkTmp('attn-home');
    const r = runNode([SCRIPTS.attention, '--harness', 'pi', '--home', home, '--json']);
    assert.equal(r.code, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assertClean(out, 'attn-cli');
    assert.equal(out.schema, 'harness-eval/attention-routing/report/1');
    assert.equal(out.results.pi.schema, 'harness-eval/attention-routing/1');
    assert.equal(out.results.pi.routing.roleReversalDetected, null);
    assert.equal(out.results.pi.grid.points.length, 45);

    const strong = JSON.parse(runNode([SCRIPTS.attention, '--harness', 'pi', '--home', home, '--strong-models', 'foo,bar']).stdout);
    assert.deepEqual(strong.results.pi.routing.strongModels, ['foo', 'bar']);
    assert.equal(strong.results.pi.routing.roleReversalDetected, false);

    const link = join(home, 'attn-link.mjs');
    symlinkSync(SCRIPTS.attention, link);
    const l = runNode([link, '--harness', 'pi', '--home', home]);
    assert.equal(l.code, 0, l.stderr);
    assert.equal(JSON.parse(l.stdout).results.pi.sessionCount, 0);

    const md = runNode([SCRIPTS.attention, '--harness', 'pi', '--home', home, '--markdown']);
    assert.equal(md.code, 0, md.stderr);
    assert.ok(md.stdout.startsWith('# '));
    assertClean(md.stdout, 'attn-md');
  });

  test('change-gate-eval.mjs：A/B 文件 / 确定性 / --harness 韧性清单 / 软链 / 用法错误', () => {
    const dir = mkTmp('gate-home');
    const baseline = [{ taskId: 'a', score: 1, cost: 10 }, { taskId: 'b', score: 1, cost: 10 }];
    const candidate = [{ taskId: 'a', score: 2, cost: 10 }, { taskId: 'b', score: 2, cost: 9 }, { taskId: 'c', score: 1, cost: 1 }];
    const bPath = join(dir, 'baseline.json'), cPath = join(dir, 'candidate.json');
    writeFileSync(bPath, JSON.stringify(baseline));
    writeFileSync(cPath, JSON.stringify(candidate));

    const r1 = runNode([SCRIPTS.gate, '--baseline', bPath, '--candidate', cPath, '--json']);
    assert.equal(r1.code, 0, r1.stderr);
    const out = JSON.parse(r1.stdout);
    assertClean(out, 'gate-cli');
    assert.equal(out.schema, 'harness-eval/change-gate/1');
    assert.equal(out.verdict, 'valid_optimization');
    assert.equal(out.matchedCount, 2);
    assert.equal(out.unmatchedCandidateCount, 1);
    // 同 seed 两次运行字节一致
    const r2 = runNode([SCRIPTS.gate, '--baseline', bPath, '--candidate', cPath, '--seed', '42']);
    assert.equal(r2.stdout, r1.stdout);

    const md = runNode([SCRIPTS.gate, '--baseline', bPath, '--candidate', cPath, '--markdown']);
    assert.equal(md.code, 0, md.stderr);
    assert.ok(md.stdout.startsWith('# '));
    assert.ok(md.stdout.includes('valid_optimization'));
    assertClean(md.stdout, 'gate-md');
    assertFiniteNumbers(JSON.parse(r1.stdout));

    const res = runNode([SCRIPTS.gate, '--harness', 'pi', '--home', dir, '--json']);
    assert.equal(res.code, 0, res.stderr);
    const resOut = JSON.parse(res.stdout);
    assertClean(resOut, 'gate-res');
    assert.equal(resOut.schema, 'harness-eval/resilience-checklist/report/1');
    assert.equal(resOut.results.pi.schema, 'harness-eval/resilience-checklist/1');
    assert.equal(resOut.results.pi.items.length, 6);
    const mdRes = runNode([SCRIPTS.gate, '--harness', 'pi', '--home', dir, '--markdown']);
    assert.ok(mdRes.stdout.startsWith('# '));

    const both = JSON.parse(runNode([SCRIPTS.gate, '--baseline', bPath, '--candidate', cPath, '--harness', 'pi', '--home', dir]).stdout);
    assert.equal(both.gate.verdict, 'valid_optimization');
    assert.equal(both.resilience.pi.items.length, 6);

    const link = join(dir, 'gate-link.mjs');
    symlinkSync(SCRIPTS.gate, link);
    const l = runNode([link, '--baseline', bPath, '--candidate', cPath]);
    assert.equal(l.code, 0, l.stderr);
    assert.equal(JSON.parse(l.stdout).verdict, 'valid_optimization');

    // 用法错误：仅给 --baseline；文件不存在；非法 JSON
    assert.equal(runNode([SCRIPTS.gate, '--baseline', bPath]).code, 2);
    assert.equal(runNode([SCRIPTS.gate]).code, 2);
    assert.equal(runNode([SCRIPTS.gate, '--baseline', join(dir, 'nope.json'), '--candidate', cPath]).code, 2);
    writeFileSync(join(dir, 'broken.json'), '{ not json');
    assert.equal(runNode([SCRIPTS.gate, '--baseline', join(dir, 'broken.json'), '--candidate', cPath]).code, 2);
    // 不支持的 harness
    assert.equal(runNode([SCRIPTS.gate, '--harness', 'nope', '--home', dir]).code, 2);
  });
});
