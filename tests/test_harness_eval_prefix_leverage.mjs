// Task 2 验收测试：维度 1（前缀缓存稳定性）与维度 2（能力持有成本 / ROI）脚本与规程。
// 仅依赖 Node.js 内置模块；fixture 全部在 OS 临时目录内合成，不触碰真实 ~/. 配置。
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, readFileSync, existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

import {
  redactDeep, assertNoSecrets, estimateTokens, createEmptyConfigSnapshot, createEmptySession, makeTurn, makeToolCall,
  describeInstruction, describeSkill, describeMcpServer, describeHook,
} from '../harness-eval/scripts/lib/ir.mjs';
import { SUPPORTED_HARNESSES } from '../harness-eval/scripts/lib/adapters/index.mjs';
import {
  PROVENANCE, DEFAULT_CACHE_WEIGHT, DYNAMIC_INJECTION_PATTERNS,
  stripCacheControl, cachePolicyFingerprint, fingerprintRequest, firstRequestDifference, compareContextPrefix,
  scanDynamicInjection, auditPayloadDrift, auditPrefixCache, runCli as runPrefixCli,
} from '../harness-eval/scripts/prefix-cache-audit.mjs';
import {
  DEFAULT_CONTEXT_WINDOW, DEFAULT_HALF_LIFE_DAYS, MCP_MAX_TOOLS, MCP_MAX_SCHEMA_TOKENS, HOOKS_MAX_COUNT, HOOK_MAX_TIMEOUT_MS,
  computeBreakEven, computeHalfLifeScore, skillDirTokenLimit, auditLeverageRoi, runCli as runRoiCli,
} from '../harness-eval/scripts/leverage-roi-audit.mjs';

const ROOT = process.cwd();
const PREFIX_CLI = join(ROOT, 'harness-eval', 'scripts', 'prefix-cache-audit.mjs');
const ROI_CLI = join(ROOT, 'harness-eval', 'scripts', 'leverage-roi-audit.mjs');
const PREFIX_GUIDE = join(ROOT, 'harness-eval', 'guides', 'prefix-cache-audit.md');
const ROI_GUIDE = join(ROOT, 'harness-eval', 'guides', 'leverage-roi-audit.md');
const TMP_ROOTS = [];
const DAY = 86_400_000;
const NOW = Date.now();
const T0 = NOW - 2 * DAY;
const HEX64 = /^[0-9a-f]{64}$/;

function mkTmp(label) {
  const dir = mkdtempSync(join(tmpdir(), `heval-pl-${label}-`));
  TMP_ROOTS.push(dir);
  return dir;
}
after(() => {
  for (const dir of TMP_ROOTS) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略清理失败 */ }
  }
});

const round = (x, n = 4) => { const f = 10 ** n; return Math.round(x * f) / f; };
const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const sum = (xs) => xs.reduce((a, b) => a + b, 0);

const CANARIES = ['SECRET_PAYLOAD_USER_CANARY', 'SECRET_RULE_TEXT_CANARY', 'SECRET_SKILL_CANARY', 'sk-CANARY_PAYLOAD_KEY', 'SECRET_MCP_CANARY'];
function assertClean(obj, label = '') {
  const text = typeof obj === 'string' ? obj : JSON.stringify(obj);
  assertNoSecrets(text, CANARIES);
  for (const c of CANARIES) assert.ok(!text.includes(c), `${label} 泄露金丝雀 ${c}`);
}
/** 递归断言输出中不含 NaN / Infinity（JSON 序列化会把它们变成 null，故在序列化前遍历）。 */
function assertNoNaN(value, path = '$') {
  if (typeof value === 'number') assert.ok(Number.isFinite(value), `${path} 为 ${value}`);
  else if (Array.isArray(value)) value.forEach((v, i) => assertNoNaN(v, `${path}[${i}]`));
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) assertNoNaN(v, `${path}.${k}`);
}
function writeFile(path, content) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof content === 'string' ? content : `${JSON.stringify(content)}\n`);
}

// ---------------------------------------------------------------------------
// 请求 fixture
// ---------------------------------------------------------------------------
const msg = (text) => ({ role: 'user', content: [{ type: 'text', text }] });
const SYS = 'You are a helpful assistant for the repo.';
function req(over = {}) {
  return {
    system: SYS,
    tools: [{ name: 'read', description: 'Read a file' }, { name: 'bash', description: 'Run a shell command' }],
    thinking: { type: 'enabled', budget_tokens: 1024 },
    messages: [msg('hello')],
    ...over,
  };
}
function call(callId, request, over = {}) {
  return { callId, providerId: 'anthropic', modelId: 'claude-x', apiId: 'messages', captureEpoch: 1, requestJson: JSON.stringify(request), ...over };
}

// ===========================================================================
describe('compareContextPrefix', () => {
  test('无 baseline → SESSION_START；requestJson 无效或非对象 → NOT_COMPARABLE', () => {
    assert.deepEqual(compareContextPrefix(call('c1', req()), null), { relation: 'EPOCH_START', epochReason: 'SESSION_START' });
    assert.deepEqual(compareContextPrefix(call('c1', req()), undefined), { relation: 'EPOCH_START', epochReason: 'SESSION_START' });
    assert.deepEqual(compareContextPrefix(call('c1', req()), call('c0', req(), { requestJson: '{not json' })), { relation: 'NOT_COMPARABLE' });
    assert.deepEqual(compareContextPrefix(call('c1', req(), { requestJson: '[1,2]' }), call('c0', req())), { relation: 'NOT_COMPARABLE' });
    assert.deepEqual(compareContextPrefix(call('c1', req(), { requestJson: null }), call('c0', req())), { relation: 'NOT_COMPARABLE' });
    // requestJson 允许直接传对象
    assert.deepEqual(compareContextPrefix(call('c1', req(), { requestJson: req() }), call('c0', req())), { relation: 'IDENTICAL', baselineCallId: 'c0' });
  });

  test('EPOCH_START 原因：PROVIDER_CHANGED / MODEL_CHANGED / API_CHANGED / CAPTURE_RESUMED', () => {
    const base = call('c0', req());
    assert.deepEqual(compareContextPrefix(call('c1', req(), { providerId: 'openai' }), base), { relation: 'EPOCH_START', epochReason: 'PROVIDER_CHANGED' });
    assert.deepEqual(compareContextPrefix(call('c1', req(), { modelId: 'gpt-5' }), base), { relation: 'EPOCH_START', epochReason: 'MODEL_CHANGED' });
    assert.deepEqual(compareContextPrefix(call('c1', req(), { apiId: 'responses' }), base), { relation: 'EPOCH_START', epochReason: 'API_CHANGED' });
    assert.deepEqual(compareContextPrefix(call('c1', req(), { captureEpoch: 2 }), base), { relation: 'EPOCH_START', epochReason: 'CAPTURE_RESUMED' });
    // null 与 undefined 视为同一“未知”值，不误报 epoch 切换
    assert.equal(compareContextPrefix(call('c1', req(), { captureEpoch: undefined }), call('c0', req(), { captureEpoch: null })).relation, 'IDENTICAL');
  });

  test('cache_policy：cache_control 位置或值变化 → CACHE_POLICY_CHANGED（而非 DIVERGED）；剔除后内容一致 → IDENTICAL / APPEND_ONLY', () => {
    const sysCc = [{ type: 'text', text: SYS, cache_control: { type: 'ephemeral' } }];
    const a = call('a', req({ system: sysCc, messages: [msg('a')] }));
    assert.deepEqual(compareContextPrefix(call('b', req({ system: sysCc, messages: [msg('a')] })), a), { relation: 'IDENTICAL', baselineCallId: 'a' });
    assert.deepEqual(compareContextPrefix(call('b', req({ system: sysCc, messages: [msg('a'), msg('b')] })), a), { relation: 'APPEND_ONLY', baselineCallId: 'a' });
    // cache_control 从 system 挪到首条消息：位置变化 → 新 epoch，绝不报 DIVERGED
    const moved = call('c', req({ system: [{ type: 'text', text: SYS }], messages: [{ ...msg('a'), cache_control: { type: 'ephemeral' } }] }));
    assert.deepEqual(compareContextPrefix(moved, a), { relation: 'EPOCH_START', epochReason: 'CACHE_POLICY_CHANGED' });
    // 值变化（ttl）同理
    const ttl = call('d', req({ system: [{ type: 'text', text: SYS, cache_control: { type: 'ephemeral', ttl: '1h' } }], messages: [msg('a')] }));
    assert.deepEqual(compareContextPrefix(ttl, a), { relation: 'EPOCH_START', epochReason: 'CACHE_POLICY_CHANGED' });
    // 在追加消息上新增 cache_control 同样改变策略指纹 → 新 epoch（而非 APPEND_ONLY）
    const two = call('e', req({ system: sysCc, messages: [msg('a'), { ...msg('b'), cache_control: { type: 'ephemeral' } }] }));
    assert.deepEqual(compareContextPrefix(two, a), { relation: 'EPOCH_START', epochReason: 'CACHE_POLICY_CHANGED' });
    assert.equal(cachePolicyFingerprint(req({ system: sysCc })), cachePolicyFingerprint(JSON.parse(JSON.stringify(req({ system: sysCc })))));
    assert.notEqual(cachePolicyFingerprint(req({ system: sysCc })), cachePolicyFingerprint(req({ system: [{ type: 'text', text: SYS }] })));
    assert.deepEqual(stripCacheControl({ a: [{ cache_control: { type: 'ephemeral' }, x: 1, nested: { cache_control: 1, y: 2 } }], b: 'k' }), { a: [{ x: 1, nested: { y: 2 } }], b: 'k' });
  });

  test('IDENTICAL / APPEND_ONLY（严格前缀）/ DIVERGED 基本判定', () => {
    const base = call('c0', req({ messages: [msg('a')] }));
    assert.deepEqual(compareContextPrefix(call('c1', req({ messages: [msg('a')] })), base), { relation: 'IDENTICAL', baselineCallId: 'c0' });
    assert.deepEqual(compareContextPrefix(call('c1', req({ messages: [msg('a'), msg('b')] })), base), { relation: 'APPEND_ONLY', baselineCallId: 'c0' });
    assert.deepEqual(compareContextPrefix(call('c1', req({ messages: [msg('a'), msg('b'), msg('c')] })), base), { relation: 'APPEND_ONLY', baselineCallId: 'c0' });
    // 非前缀：顺序颠倒 / 中间改写 / 基线更长
    assert.deepEqual(compareContextPrefix(call('c1', req({ messages: [msg('b'), msg('a')] })), base), { relation: 'DIVERGED', baselineCallId: 'c0', firstDifferencePointer: '/messages/0/content/0/text' });
    const mid = call('c0', req({ messages: [msg('a'), msg('b'), msg('c')] }));
    assert.equal(compareContextPrefix(call('c1', req({ messages: [msg('a'), msg('B'), msg('c'), msg('d')] })), mid).relation, 'DIVERGED');
    assert.equal(compareContextPrefix(call('c1', req({ messages: [msg('a')] })), mid).firstDifferencePointer, '/messages/1');
    assert.deepEqual(compareContextPrefix(call('c1', req({ messages: [] })), base), { relation: 'DIVERGED', baselineCallId: 'c0', firstDifferencePointer: '/messages/0' });
    // system / tools / thinking 任一不同即不得判 APPEND_ONLY，即使消息是前缀
    const r = compareContextPrefix(call('c1', req({ tools: [{ name: 'read', description: 'Read the file' }, { name: 'bash', description: 'Run a shell command' }], messages: [msg('a'), msg('b')] })), base);
    assert.equal(r.relation, 'DIVERGED');
    assert.equal(r.firstDifferencePointer, '/tools/0/description');
    assert.equal(r.baselineCallId, 'c0');
    // 仅 DIVERGED 携带 pointer；IDENTICAL / APPEND_ONLY 不携带
    assert.equal('firstDifferencePointer' in compareContextPrefix(call('c1', req({ messages: [msg('a'), msg('b')] })), base), false);
  });

  test('DIVERGED 的 RFC 6901 firstDifferencePointer 精确到首个不等字段（按 system → tools → thinking → messages 顺序）', () => {
    const base = call('c0', req());
    // system 优先级最高：即使 tools 与 messages 也不同
    assert.equal(compareContextPrefix(call('c1', req({ system: 'Other', tools: [], messages: [msg('z')] })), base).firstDifferencePointer, '/system');
    assert.equal(compareContextPrefix(call('c1', req({ system: [{ type: 'text', text: 'Other' }] })), base).firstDifferencePointer, '/system');
    assert.equal(compareContextPrefix(call('c1', req({ system: [{ type: 'text', text: 'x' }, { type: 'text', text: 'y' }] }), { }), call('c0', req({ system: [{ type: 'text', text: 'x' }, { type: 'text', text: 'z' }] }))).firstDifferencePointer, '/system/1/text');
    // tools
    assert.equal(compareContextPrefix(call('c1', req({ tools: [{ name: 'read', description: 'Read a file' }, { name: 'bash', description: 'Run' }] })), base).firstDifferencePointer, '/tools/1/description');
    assert.equal(compareContextPrefix(call('c1', req({ tools: [{ name: 'read', description: 'Read a file' }, { description: 'Run a shell command' }] })), base).firstDifferencePointer, '/tools/1/name');
    assert.equal(compareContextPrefix(call('c1', req({ tools: [{ name: 'read', description: 'Read a file' }] })), base).firstDifferencePointer, '/tools/1');
    // thinking 家族
    assert.equal(compareContextPrefix(call('c1', req({ thinking: { type: 'disabled', budget_tokens: 1024 } })), base).firstDifferencePointer, '/thinking/type');
    assert.equal(compareContextPrefix(call('c1', req({ thinking: undefined, reasoning_effort: 'low' })), base).firstDifferencePointer, '/thinking');
    assert.equal(compareContextPrefix(call('c1', req({ thinking: { type: 'enabled', budget_tokens: 1024 }, output_config: { format: 'json' } })), base).firstDifferencePointer, '/output_config');
    // messages
    const m2 = call('c0', req({ messages: [msg('a'), msg('b'), msg('c')] }));
    assert.equal(compareContextPrefix(call('c1', req({ messages: [msg('a'), msg('B'), msg('c')] })), m2).firstDifferencePointer, '/messages/1/content/0/text');
    // 别名键：instructions / input
    assert.equal(compareContextPrefix(call('c1', { instructions: [{ type: 'text', text: 'x' }, { type: 'text', text: 'y' }], messages: [msg('a')] }), call('c0', { instructions: [{ type: 'text', text: 'x' }, { type: 'text', text: 'z' }], messages: [msg('a')] })).firstDifferencePointer, '/instructions/1/text');
    assert.equal(compareContextPrefix(call('c1', { input: [msg('a'), msg('B')] }), call('c0', { input: [msg('a'), msg('b')] })).firstDifferencePointer, '/input/1/content/0/text');
    // 键名转义（~ → ~0，/ → ~1）与键顺序差异（序列化字节不同即前缀不同）
    const esc = 'a/b~c';
    const withKey = (v) => ({ tools: [{ name: 'read', input_schema: { properties: { [esc]: v } } }], messages: [msg('a')] });
    assert.equal(compareContextPrefix(call('c1', withKey('x')), call('c0', withKey('y'))).firstDifferencePointer, '/tools/0/input_schema/properties/a~1b~0c');
    assert.equal(compareContextPrefix(call('c1', { tools: [{ name: 'read', description: 'd' }], messages: [msg('a')] }), call('c0', { tools: [{ description: 'd', name: 'read' }], messages: [msg('a')] })).firstDifferencePointer, '/tools/0');
    // 根类型不同
    assert.equal(compareContextPrefix(call('c1', { messages: [msg('a')] }), call('c0', { messages: 'a' })).firstDifferencePointer, '/messages');
    // 不携带任何差异原文
    const out = JSON.stringify(compareContextPrefix(call('c1', req({ system: 'SECRET_PAYLOAD_USER_CANARY' })), base));
    assertClean(out, 'DIVERGED');
  });
});

// ===========================================================================
describe('fingerprintRequest / firstRequestDifference', () => {
  test('逐段 SHA-256 + 字节 / Token 长度；确定性；剔除 cache_control', () => {
    const fp = fingerprintRequest(req());
    for (const seg of [fp.request, fp.systemPrompt, fp.tools, fp.thinking, ...fp.messages]) {
      assert.match(seg.sha256, HEX64);
      assert.ok(Number.isInteger(seg.bytes) && seg.bytes > 0);
      assert.ok(Number.isInteger(seg.estimatedTokens) && seg.estimatedTokens > 0);
    }
    assert.equal(fp.messages.length, 1);
    assert.deepEqual(fingerprintRequest(req()), fp);
    assert.equal(fp.tools.sha256, sha256(JSON.stringify(req().tools)));
    assert.equal(fp.systemPrompt.bytes, Buffer.byteLength(SYS));
    assert.equal(fp.systemPrompt.estimatedTokens, estimateTokens(SYS));
    // cache_control 不参与哈希
    const cc = (o) => JSON.parse(JSON.stringify(o, (k, v) => (k === 'text' ? v : v)));
    const withCc = req({ system: [{ type: 'text', text: SYS, cache_control: { type: 'ephemeral' } }], messages: [{ ...msg('hello'), cache_control: { type: 'ephemeral' } }] });
    const noCc = req({ system: [{ type: 'text', text: SYS }], messages: [msg('hello')] });
    assert.deepEqual(fingerprintRequest(withCc), fingerprintRequest(noCc));
    // 缺失段归一为 null，两侧同缺则一致
    assert.equal(fingerprintRequest({ messages: [msg('a')] }).thinking.sha256, sha256('null'));
    assert.equal(fingerprintRequest({ messages: [msg('a')] }).messages.length, 1);
  });

  test('firstRequestDifference 按 system_prompt → tools → thinking → messages → identical 顺序命中首次裂口', () => {
    const base = req();
    assert.deepEqual(firstRequestDifference(base, req()), { segment: 'identical', messageIndex: null, mainHash: null, nextHash: null });
    // 全部不同时 system_prompt 优先
    let d = firstRequestDifference(base, req({ system: 'other', tools: [], thinking: null, messages: [msg('z')] }));
    assert.equal(d.segment, 'system_prompt');
    assert.equal(d.messageIndex, null);
    assert.match(d.mainHash, HEX64);
    assert.match(d.nextHash, HEX64);
    d = firstRequestDifference(base, req({ tools: [{ name: 'x' }], thinking: null, messages: [msg('z')] }));
    assert.equal(d.segment, 'tools');
    assert.equal(d.messageIndex, null);
    d = firstRequestDifference(base, req({ thinking: { type: 'enabled', budget_tokens: 2048 }, messages: [msg('z')] }));
    assert.equal(d.segment, 'thinking');
    d = firstRequestDifference(base, req({ messages: [msg('hello'), msg('x'), msg('y')] }));
    assert.deepEqual([d.segment, d.messageIndex], ['messages', 1]);
    d = firstRequestDifference(base, req({ messages: [msg('nope')] }));
    assert.deepEqual([d.segment, d.messageIndex], ['messages', 0]);
    assert.notEqual(d.mainHash, d.nextHash);
    // 裂口在更后段时，前面段哈希相同
    const e = firstRequestDifference(base, req({ messages: [msg('hello'), msg('x')] }));
    const fa = fingerprintRequest(base);
    const fb = fingerprintRequest(req({ messages: [msg('hello'), msg('x')] }));
    assert.equal(e.mainHash, null);
    assert.equal(e.nextHash, fb.messages[1].sha256);
    assert.deepEqual([fa.systemPrompt.sha256, fa.tools.sha256, fa.thinking.sha256, fa.messages[0].sha256], [fb.systemPrompt.sha256, fb.tools.sha256, fb.thinking.sha256, fb.messages[0].sha256]);
    // 接受指纹对象；cache_control 不构成裂口
    assert.deepEqual(firstRequestDifference(fa, fb), e);
    assert.equal(firstRequestDifference(withCc(), withCc()).segment, 'identical');
    assert.equal(firstRequestDifference(noCc(), withCc()).segment, 'identical');
  });
});

function withCc() {
  return req({ system: [{ type: 'text', text: SYS, cache_control: { type: 'ephemeral' } }], messages: [{ ...msg('hello'), cache_control: { type: 'ephemeral' } }] });
}
function noCc() {
  return req({ system: [{ type: 'text', text: SYS }], messages: [msg('hello')] });
}

// ===========================================================================
describe('auditPrefixCache', () => {
  const turn = (i, input, cacheRead, extra = {}) => makeTurn({ index: i, at: T0 + i * 1000, inputTokens: input, cacheReadTokens: cacheRead, cacheWriteTokens: null, outputTokens: 10, tokenSource: 'provider', ...extra });

  test('AGY：cacheWriteTokens 汇总为 null 而非 0；命中率按 provider 用量加权；无 provider 用量时命中率为 null 而非 0', () => {
    const snap = createEmptyConfigSnapshot('agy');
    snap.availability = 'present';
    const s1 = createEmptySession('agy', 's1', { startedAt: T0, turns: [turn(0, 5000, 3000), turn(1, 6000, 5000), turn(2, 4000, 1000)] });
    const s2 = createEmptySession('agy', 's2', { startedAt: T0, turns: [makeTurn({ index: 0, at: T0, inputTokens: 120, cacheReadTokens: null, tokenSource: 'estimated' })] });
    const report = auditPrefixCache({ harnesses: ['agy'], configs: { agy: snap }, sessions: { agy: [s1, s2] }, nowMs: NOW });
    assert.equal(report.tool, 'prefix-cache-audit');
    assert.equal(report.dimension, 1);
    assert.equal(report.cacheWeight, DEFAULT_CACHE_WEIGHT);
    assert.equal(report.harnesses.length, 1);
    const hr = report.harnesses[0].cacheHitRate;
    assert.equal(hr.sessions, 2);
    assert.equal(hr.providerTurns, 3);
    assert.equal(hr.estimatedTurns, 1);
    assert.equal(hr.eligibleTurns, 3);
    assert.equal(hr.inputTokens, 15000);
    assert.equal(hr.cacheReadTokens, 9000);
    assert.equal(hr.cacheWriteTokens, null, 'AGY 无 cache_write 字段：汇总必须是 null');
    assert.equal(hr.weightedHitRate, 0.6);
    assert.equal(hr.turnMeanHitRate, round((0.6 + 5000 / 6000 + 0.25) / 3));
    assert.equal(hr.inputTokenDrops, 1, 'turn 2 输入 Token 下降应计为一次疑似前缀重建');
    assert.equal(hr.tokenSource, 'mixed');
    assert.equal(report.harnesses[0].sessions[0].sessionId, 's1');
    assertNoNaN(report);
    assertClean(report, 'agy report');
    // 无 provider 用量
    const r2 = auditPrefixCache({ harnesses: ['agy'], configs: { agy: snap }, sessions: { agy: [s2] }, nowMs: NOW });
    const hr2 = r2.harnesses[0].cacheHitRate;
    assert.equal(hr2.eligibleTurns, 0);
    assert.equal(hr2.weightedHitRate, null);
    assert.equal(hr2.turnMeanHitRate, null);
    assert.equal(hr2.cacheWriteTokens, null);
    assert.equal(hr2.inputTokenDrops, 0);
    assert.equal(hr2.tokenSource, 'estimated');
    // Pi：有 cache_write 数值时求和
    const pi = createEmptySession('pi', 'p1', { startedAt: T0, turns: [turn(0, 5000, 3000, { cacheWriteTokens: 1000 }), turn(1, 6000, 5000, { cacheWriteTokens: 500 })] });
    const r3 = auditPrefixCache({ harnesses: ['pi'], configs: { pi: createEmptyConfigSnapshot('pi') }, sessions: { pi: [pi] }, nowMs: NOW });
    assert.equal(r3.harnesses[0].cacheHitRate.cacheWriteTokens, 1500);
    assert.equal(r3.harnesses[0].cacheHitRate.tokenSource, 'provider');
    // 完全无会话
    const r4 = auditPrefixCache({ harnesses: ['pi'], configs: { pi: createEmptyConfigSnapshot('pi') }, sessions: { pi: [] }, nowMs: NOW });
    assert.equal(r4.harnesses[0].cacheHitRate.weightedHitRate, null);
    assert.equal(r4.harnesses[0].cacheHitRate.tokenSource, 'none');
    assertNoNaN(r4);
  });

  test('静态动态注入扫描：识别日期 / git 动态输出模式，仅输出模式名与行号，绝不输出规则原文', () => {
    assert.equal(DYNAMIC_INJECTION_PATTERNS.length >= 5, true);
    const text = [
      '# Rules',
      'Run `date +%F` before starting and embed $(git rev-parse HEAD).',
      'Today is {date} and the branch comes from git status.',
      'Deployed on 2026-12-01.',
      'Use plain words like time and date carefully; no pattern here.',
      'echo $HOME && export NOW=$(date)',
    ].join('\n');
    const r = scanDynamicInjection(text);
    assert.deepEqual(r.findings.map((f) => [f.line, f.pattern]), [
      [2, 'shell-date-time-substitution'], [2, 'git-dynamic-output'],
      [3, 'date-time-placeholder'],
      [4, 'date-literal'],
      [6, 'shell-date-time-substitution'], [6, 'env-or-shell-substitution'],
    ]);
    assert.equal(r.riskLevel, 'high');
    assert.equal(r.patternCounts['git-dynamic-output'], 1, '第 3 行仅是散文提及 git status，不再计入 git-dynamic-output');
    assert.equal(scanDynamicInjection('Plain text without dynamics.').riskLevel, 'none');
    assert.equal(scanDynamicInjection('Deployed on 2026-12-01.').riskLevel, 'low');
    assert.equal(scanDynamicInjection('Today is {date}.').riskLevel, 'medium');
    assert.deepEqual(scanDynamicInjection('').findings, []);

    // 经真实 AGY 适配器：规则文件含金丝雀正文，输出只含路径 / 行号 / 模式名
    const home = mkTmp('agy');
    writeFile(join(home, '.gemini', 'settings.json'), {});
    writeFile(join(home, '.gemini', 'config', 'rules', 'dyn.md'), '# 动态规则\n\n请在开始前执行 `date +%F`，SECRET_RULE_TEXT_CANARY 并写入提示词。\n分支名来自 $(git rev-parse HEAD)。\n合并前核对实际 `git diff` / `git status`。\n');
    const report = auditPrefixCache({ harnesses: ['agy'], homeDir: home, nowMs: NOW });
    const h = report.harnesses[0];
    assert.equal(h.harness, 'agy');
    assert.equal(h.availability, 'present');
    assert.equal(h.staticInjectionRisk.riskLevel, 'high');
    assert.deepEqual(h.staticInjectionRisk.findings.map((f) => [f.line, f.pattern]), [[3, 'shell-date-time-substitution'], [4, 'git-dynamic-output']]);
    assert.equal(h.staticInjectionRisk.scannedLines >= 5, true, '第 5 行（静态 git 文档提及）已扫描但不得产生 finding');
    assert.ok(h.staticInjectionRisk.findings.every((f) => f.path.endsWith(join('.gemini', 'config', 'rules', 'dyn.md'))));
    assert.ok(h.prefixTax.instructionsTokens > 0);
    assertClean(report, 'static scan');
    assertNoNaN(report);
  });

  test('git-dynamic-output：仅命中命令替换 / 模板插值 / `!` 命令执行 / 实时 git 状态快照头，静态文档提及不再误报', () => {
    const dynamic = [
      'embed $(git rev-parse HEAD)',
      'BRANCH=$(git status --porcelain)',
      'x=$( git log -1 --format=%H )',
      'version: {{git rev-parse --short HEAD}}',
      'status: {% git status %}',
      '!`git status`',
      '!`git diff --stat`',
      'On branch main',
      'HEAD detached at abc1234',
      'Your branch is up to date with \'origin/main\'.',
      'Changes not staged for commit:',
      'Untracked files:',
      'gitStatus: M a.ts',
      'Current branch: fix/x',
      'Latest commit: abc1234def',
      'Latest commit: 0123456789abcdef0123456789abcdef01234567',
      '  On branch fix/harness-eval-calibration',
    ];
    for (const line of dynamic) {
      const r = scanDynamicInjection(line);
      assert.deepEqual(r.findings.map((f) => f.pattern), ['git-dynamic-output'], line);
      assert.equal(r.riskLevel, 'high', line);
    }
    const staticMentions = [
      '- **磁盘证据核验**：不直接转述子代理自述总结；合并或最终回复前核对实际 `git diff` / `git status`、真实执行命令与退出码。',
      '执行 `git status` 后再提交。',
      'Before committing run git status and git diff.',
      '分支名来自 git rev-parse HEAD。',
      'Use git log --oneline to review history.',
      'git status 输出中若出现 Untracked，请先确认再提交。',
      'Latest commit: yesterday',
      'Current branch:',
      'Your branch is protected by review rules.',
      'On branch policy: never force-push.',
    ];
    for (const line of staticMentions) {
      const r = scanDynamicInjection(line);
      assert.equal(r.riskLevel, 'none', `静态提及不得误报：${line}`);
      assert.deepEqual(r.findings, [], line);
    }
    // 混合行：静态提及 + 真实命令替换仍按命中计一次
    const mixed = scanDynamicInjection('核对 `git diff` / `git status`，并把 $(git rev-parse HEAD) 写入报告。');
    assert.deepEqual(mixed.findings, [{ line: 1, pattern: 'git-dynamic-output' }]);
    // 真实 Pi 全局规则形态：仅静态提及 → none
    const home = mkTmp('git-static');
    writeFile(join(home, '.pi', 'agent', 'settings.json'), {});
    writeFile(join(home, '.pi', 'agent', 'AGENTS.md'), '# 规则\n\n- **磁盘证据核验**：合并或最终回复前核对实际 `git diff` / `git status`、真实执行命令与退出码。\n');
    const report = auditPrefixCache({ harnesses: ['pi'], homeDir: home, nowMs: NOW });
    assert.equal(report.harnesses[0].staticInjectionRisk.riskLevel, 'none');
    assert.deepEqual(report.harnesses[0].staticInjectionRisk.findings, []);
    assertClean(report, 'git static');
  });

  test('--payloads 逐 Call 前缀漂移：仅输出 pointer / hash / 长度，绝不输出原文或差异片段；Δτ = (1-α)·L_invalidated', () => {
    const SECRET = 'SECRET_PAYLOAD_USER_CANARY';
    const KEY = 'sk-CANARY_PAYLOAD_KEY';
    const head = {
      system: [{ type: 'text', text: `System prompt mentioning ${SECRET}`, cache_control: { type: 'ephemeral' } }],
      tools: [{ name: 'read', description: `Read files with key ${KEY}` }],
      thinking: { type: 'enabled', budget_tokens: 1024 },
    };
    const recs = [
      call('k0', { ...head, messages: [msg(SECRET)] }),
      call('k1', { ...head, messages: [msg(SECRET), msg('second SECRET_PAYLOAD_USER_CANARY')] }),
      call('k2', { ...head, messages: [msg(SECRET), msg('second SECRET_PAYLOAD_USER_CANARY'), msg('third')] }),
      call('k3', { ...head, tools: [{ name: 'read', description: `Read files with key ${KEY} changed` }], messages: [msg(SECRET), msg('second SECRET_PAYLOAD_USER_CANARY'), msg('third')] }),
      call('k4', { ...head, messages: [msg(SECRET), msg('second SECRET_PAYLOAD_USER_CANARY'), msg('third')] }, { modelId: 'claude-y' }),
    ];
    const drift = auditPayloadDrift(recs, { cacheWeight: 0.2 });
    assert.equal(drift.calls.length, 5);
    assert.deepEqual(drift.relations, { IDENTICAL: 0, APPEND_ONLY: 2, DIVERGED: 1, EPOCH_START: 2, NOT_COMPARABLE: 0 });
    assert.deepEqual(drift.epochReasons, { SESSION_START: 1, PROVIDER_CHANGED: 0, MODEL_CHANGED: 1, API_CHANGED: 0, CAPTURE_RESUMED: 0, CACHE_POLICY_CHANGED: 0 });
    assert.deepEqual(drift.divergencePoints, [{ firstDifferencePointer: '/tools/0/description', count: 1 }]);
    assert.deepEqual([drift.calls[0].relation, drift.calls[0].epochReason], ['EPOCH_START', 'SESSION_START']);
    assert.deepEqual([drift.calls[1].relation, drift.calls[1].baselineCallId, drift.calls[1].invalidatedPrefixTokens, drift.calls[1].weightedMissPenaltyTokens], ['APPEND_ONLY', 'k0', 0, 0]);
    assert.equal(drift.calls[2].relation, 'APPEND_ONLY');
    assert.deepEqual([drift.calls[3].relation, drift.calls[3].firstDifferencePointer, drift.calls[3].baselineCallId], ['DIVERGED', '/tools/0/description', 'k2']);
    assert.deepEqual([drift.calls[4].relation, drift.calls[4].epochReason], ['EPOCH_START', 'MODEL_CHANGED']);
    const total = (c) => c.systemPrompt.estimatedTokens + c.tools.estimatedTokens + c.thinking.estimatedTokens + sum(c.messages.map((m) => m.estimatedTokens));
    const c0 = drift.calls[0];
    const c3 = drift.calls[3];
    const c4 = drift.calls[4];
    assert.equal(c0.invalidatedPrefixTokens, total(c0), 'EPOCH_START：整段请求失效');
    assert.equal(c3.invalidatedPrefixTokens, c3.tools.estimatedTokens + c3.thinking.estimatedTokens + sum(c3.messages.map((m) => m.estimatedTokens)), 'tools 裂口：tools 及其后全部失效');
    assert.equal(c4.invalidatedPrefixTokens, total(c4));
    assert.equal(drift.invalidatedPrefixTokens, c0.invalidatedPrefixTokens + c3.invalidatedPrefixTokens + c4.invalidatedPrefixTokens);
    assert.equal(drift.weightedMissPenaltyTokens, round(0.8 * drift.invalidatedPrefixTokens, 1));
    assert.equal(drift.requestTokens, sum(drift.calls.map(total)));
    assert.equal(drift.cacheWeight, 0.2);
    for (const c of drift.calls) {
      for (const seg of [c.request, c.systemPrompt, c.tools, c.thinking, ...c.messages]) assert.match(seg.sha256, HEX64);
      assert.deepEqual(Object.keys(c).sort(), ['apiId', 'baselineCallId', 'callId', 'epochReason', 'firstDifferencePointer', 'invalidatedPrefixTokens', 'messages', 'modelId', 'providerId', 'relation', 'request', 'systemPrompt', 'thinking', 'tools', 'weightedMissPenaltyTokens'].sort());
    }
    const text = JSON.stringify(redactDeep(drift));
    for (const s of [SECRET, 'second', 'third', 'changed', 'mentioning', 'files with key', 'helpful']) assert.ok(!text.includes(s), `payloads 输出泄露原文片段 ${s}`);
    assertClean(drift, 'payloads drift');
    assertNoNaN(drift);
    // 自定义权重 + 显式 baselineCallId + 坏行入 warnings
    const recs2 = [
      call('a', { ...head, messages: [msg('x')] }),
      { ...call('b', { ...head, messages: [msg('y')] }), baselineCallId: 'a' },
      { ...call('c', { ...head, messages: [msg('y')] }), baselineCallId: 'a' },
    ];
    const d2 = auditPayloadDrift([...recs2.slice(0, 1), '{bad json', ...recs2.slice(1)], { cacheWeight: 0.5 });
    assert.equal(d2.calls.length, 3);
    assert.equal(d2.warnings.length, 1);
    assert.deepEqual([d2.calls[1].relation, d2.calls[2].relation, d2.calls[2].baselineCallId], ['DIVERGED', 'DIVERGED', 'a']);
    assert.equal(d2.calls[2].invalidatedPrefixTokens, sum(d2.calls[2].messages.map((m) => m.estimatedTokens)), 'messages 裂口：仅裂口及其后失效');
    assert.equal(d2.weightedMissPenaltyTokens, round(0.5 * (d2.calls[0].invalidatedPrefixTokens + d2.calls[1].invalidatedPrefixTokens + d2.calls[2].invalidatedPrefixTokens), 1));
  });

  test('F-cc711466c4d9 / F-6327b70c3bf6：显式 baselineCallId 未命中（不存在 / 拼错 / 前向引用）→ NOT_COMPARABLE，绝不回退上一条', () => {
    const head = { system: SYS, tools: [{ name: 'read', description: 'Read a file' }], thinking: { type: 'enabled', budget_tokens: 1024 } };
    const recs = [
      call('k0', { ...head, messages: [msg('a')] }),
      call('k1', { ...head, messages: [msg('a'), msg('b')] }),
      { ...call('k2', { ...head, messages: [msg('a'), msg('b'), msg('c')] }), baselineCallId: 'nope' },
      { ...call('k3', { ...head, messages: [msg('a'), msg('b'), msg('c')] }), baselineCallId: 'k0' },
      { ...call('k4', { ...head, messages: [msg('a'), msg('b'), msg('c')] }), baselineCallId: 'k9' },
      { ...call('k5', { ...head, messages: [msg('a'), msg('b'), msg('c')] }), baselineCallId: 'k0 ' },
      call('k6', { ...head, messages: [msg('a'), msg('b'), msg('c')] }, { baselineCallId: '' }),
    ];
    const d = auditPayloadDrift(recs, { cacheWeight: 0.2 });
    const by = Object.fromEntries(d.calls.map((c) => [c.callId, c]));
    assert.equal(by.k0.relation, 'EPOCH_START');
    assert.deepEqual([by.k1.relation, by.k1.baselineCallId], ['APPEND_ONLY', 'k0']);
    // 不存在 / 拼错：不回退上一条（否则会是 APPEND_ONLY）
    assert.equal(by.k2.relation, 'NOT_COMPARABLE');
    assert.equal(by.k2.baselineCallId, 'nope');
    assert.equal(by.k2.epochReason, null);
    assert.equal(by.k2.firstDifferencePointer, null);
    assert.equal(by.k2.invalidatedPrefixTokens, null);
    assert.equal(by.k2.weightedMissPenaltyTokens, null);
    // 显式基线命中：生效
    assert.deepEqual([by.k3.relation, by.k3.baselineCallId], ['APPEND_ONLY', 'k0']);
    // 前向引用：同样 NOT_COMPARABLE
    assert.equal(by.k4.relation, 'NOT_COMPARABLE');
    assert.equal(by.k4.baselineCallId, 'k9');
    assert.equal(by.k4.invalidatedPrefixTokens, null);
    assert.equal(by.k4.weightedMissPenaltyTokens, null);
    // 带尾随空格的未命中 id
    assert.equal(by.k5.relation, 'NOT_COMPARABLE');
    assert.equal(by.k5.baselineCallId, 'k0 ');
    // 空串视为未提供 → 回退上一条
    assert.deepEqual([by.k6.relation, by.k6.baselineCallId], ['IDENTICAL', 'k5']);
    assert.equal(d.relations.NOT_COMPARABLE, 3);
    assert.equal(d.warnings.length, 3, JSON.stringify(d.warnings));
    assert.ok(d.warnings.every((w) => /baselineCallId/.test(w)), JSON.stringify(d.warnings));
    assertNoNaN(d);
    assertClean(d, 'drift-baseline-miss');
    // 未命中记录不得计入失效前缀与惩罚
    assert.equal(d.invalidatedPrefixTokens, by.k0.invalidatedPrefixTokens);
    assert.equal(d.weightedMissPenaltyTokens, round(0.8 * d.invalidatedPrefixTokens, 1));
  });
});

// ===========================================================================
describe('computeBreakEven / computeHalfLifeScore', () => {
  test('computeBreakEven：h=285、n=1、N=18 → ≈1026 且 low_reuse；阈值边界；零流量 / 零复用；绝不 NaN/Infinity', () => {
    assert.equal(computeBreakEven({ holdingTokens: 285, reuseCount: 1, totalRequests: 18, cacheWeight: 0.2 }).minBreakEvenSavingsTokens, 1026);
    assert.deepEqual(computeBreakEven({ holdingTokens: 285, reuseCount: 1, totalRequests: 18, cacheWeight: 0.2 }), { reuseRate: round(1 / 18), minBreakEvenSavingsTokens: 1026, status: 'low_reuse' });
    // n_c >= 3 且 盈亏平衡 <= 5000 → active
    const a = computeBreakEven({ holdingTokens: 285, reuseCount: 3, totalRequests: 18, cacheWeight: 0.2 });
    assert.deepEqual([a.reuseRate, a.minBreakEvenSavingsTokens, a.status], [round(1 / 6), 342, 'active']);
    // n_c < 3 → low_reuse，即使盈亏平衡很小
    assert.equal(computeBreakEven({ holdingTokens: 10, reuseCount: 2, totalRequests: 100, cacheWeight: 0.2 }).status, 'low_reuse');
    // 盈亏平衡 > 5000 → low_reuse
    const big = computeBreakEven({ holdingTokens: 20000, reuseCount: 5, totalRequests: 100, cacheWeight: 0.2 });
    assert.equal(big.minBreakEvenSavingsTokens, 80000);
    assert.equal(big.status, 'low_reuse');
    // 盈亏平衡 > 5000 → low_reuse（即使 n_c >= 3）
    assert.equal(computeBreakEven({ holdingTokens: 2500, reuseCount: 4, totalRequests: 100, cacheWeight: 0.2 }).minBreakEvenSavingsTokens, 12500);
    assert.equal(computeBreakEven({ holdingTokens: 2500, reuseCount: 4, totalRequests: 100, cacheWeight: 0.2 }).status, 'low_reuse');
    // 恰好 5000 → active；n_c 恰好 4 不因计数判低
    assert.equal(computeBreakEven({ holdingTokens: 1000, reuseCount: 4, totalRequests: 100, cacheWeight: 0.2 }).minBreakEvenSavingsTokens, 5000);
    assert.equal(computeBreakEven({ holdingTokens: 1000, reuseCount: 4, totalRequests: 100, cacheWeight: 0.2 }).status, 'active');
    // 零流量 / 零复用
    assert.deepEqual(computeBreakEven({ holdingTokens: 285, reuseCount: 0, totalRequests: 0, cacheWeight: 0.2 }), { reuseRate: null, minBreakEvenSavingsTokens: null, status: 'no_traffic' });
    assert.deepEqual(computeBreakEven({ holdingTokens: 285, reuseCount: 0, totalRequests: 18, cacheWeight: 0.2 }), { reuseRate: 0, minBreakEvenSavingsTokens: null, status: 'unused_dead_weight' });
    // 无效输入退化为零流量 / 零复用，绝不 NaN/Infinity
    for (const bad of [undefined, null, {}, { holdingTokens: NaN, reuseCount: NaN, totalRequests: NaN }, { holdingTokens: -1, reuseCount: -5, totalRequests: -1 }, { holdingTokens: Infinity, reuseCount: 1, totalRequests: 'x' }]) {
      const r = computeBreakEven(bad);
      assertNoNaN(r);
      assert.ok(['active', 'low_reuse', 'unused_dead_weight', 'no_traffic'].includes(r.status), JSON.stringify(r));
    }
    assert.equal(computeBreakEven({ holdingTokens: 285, reuseCount: 1, totalRequests: 18, cacheWeight: 9 }).minBreakEvenSavingsTokens, 5130, 'cacheWeight 超界应被夹到 [0, 1]（1 × 285 × 18）');
    assert.equal(computeBreakEven({ holdingTokens: 285, reuseCount: 1, totalRequests: 18, cacheWeight: 0 }).minBreakEvenSavingsTokens, 0);
    assert.equal(computeBreakEven({ holdingTokens: null, reuseCount: 3, totalRequests: 18 }).minBreakEvenSavingsTokens, null, '持有成本未知 → 盈亏平衡未知');
    assert.equal(computeBreakEven({ holdingTokens: null, reuseCount: 3, totalRequests: 18 }).status, 'active');
    // 复用次数超过请求数（多次调用 / 请求）时命中率夹到 1
    assert.equal(computeBreakEven({ holdingTokens: 100, reuseCount: 50, totalRequests: 10 }).reuseRate, 1);
  });

  test('computeHalfLifeScore：30 天半衰期单调衰减；未来时间记 1；无效时间戳跳过；空数组为 0', () => {
    const iso = (ms) => new Date(ms).toISOString();
    const now = NOW;
    assert.equal(computeHalfLifeScore([], now), 0);
    assert.equal(computeHalfLifeScore([iso(now)], now), 1);
    assert.equal(computeHalfLifeScore([iso(now - 30 * DAY)], now), 0.5);
    assert.equal(computeHalfLifeScore([iso(now - 60 * DAY)], now), 0.25);
    assert.equal(computeHalfLifeScore([iso(now - 15 * DAY)], now), round(2 ** -0.5));
    assert.equal(computeHalfLifeScore([iso(now + 5 * DAY)], now), 1, '未来时间 Δt 取 0');
    const s1 = computeHalfLifeScore([iso(now), iso(now - DAY), iso(now - 2 * DAY)], now);
    const s2 = computeHalfLifeScore([iso(now - 30 * DAY), iso(now - 31 * DAY), iso(now - 32 * DAY)], now);
    const s3 = computeHalfLifeScore([iso(now - 90 * DAY), iso(now - 91 * DAY), iso(now - 92 * DAY)], now);
    assert.ok(s1 > s2 && s2 > s3, `${s1} > ${s2} > ${s3}`);
    assert.equal(computeHalfLifeScore(['not a date', null, undefined, '', iso(now - 30 * DAY)], now), 0.5);
    assert.equal(computeHalfLifeScore([now - 30 * DAY], now), 0.5, '接受毫秒数值');
    assert.equal(computeHalfLifeScore([Math.round((now - 30 * DAY) / 1000)], now), 0.5, '接受秒数值');
    assert.equal(computeHalfLifeScore([iso(now - 30 * DAY)], now, 60), round(2 ** -0.5));
    assert.equal(DEFAULT_HALF_LIFE_DAYS, 30);
    assertNoNaN(computeHalfLifeScore([iso(now - 100000 * DAY)], now));
    assert.throws(() => computeHalfLifeScore([iso(now)], NaN), TypeError);
    assert.throws(() => computeHalfLifeScore([iso(now)], now, 0), TypeError);
  });
});

// ===========================================================================
describe('auditLeverageRoi', () => {
  function buildSnapshot(home) {
    const snap = createEmptyConfigSnapshot('pi');
    snap.availability = 'present';
    snap.rootDir = join(home, '.pi', 'agent');
    const rules = join(home, '.pi', 'agent', 'AGENTS.md');
    writeFile(rules, `# Pi 全局偏好\n\n默认中文回复。SECRET_SKILL_CANARY\n${'规则说明。'.repeat(40)}`);
    snap.instructions = [describeInstruction(rules, 'global')];
    for (const [name, body] of [['sk-a', 'Use sk-a carefully.'], ['sk-b', 'Use sk-b.'], ['sk-c', 'Use sk-c.']]) {
      writeFile(join(home, 'skills', name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name} skill\n---\n${body}`);
      snap.skills.push(describeSkill(join(home, 'skills', name)));
    }
    snap.mcpServers = [
      describeMcpServer('demo', { command: 'npx', args: ['--api-key', 'SECRET_MCP_CANARY', '-y', 'server'] }),
      describeMcpServer('idle', { url: 'https://user:pw@mcp.example.com/x?token=abc' }),
    ];
    snap.hooks = [describeHook('PreToolUse', { command: 'bash "/x/hook.sh" --token sk-CANARY_HOOK', timeout: 2000 }, 'settings.json')];
    return snap;
  }
  const inv = (server, tool, turnIndex) => ({ server, tool, turnIndex, at: T0 + turnIndex });
  const skillInv = (name, turnIndex) => ({ name, turnIndex, at: T0 + turnIndex });
  function sessionWithTurns(n, extra = {}) {
    return createEmptySession('pi', 'p1', {
      startedAt: T0,
      turns: Array.from({ length: n }, (_, i) => makeTurn({ index: i, at: T0 + i, inputTokens: 1000, cacheReadTokens: 500, tokenSource: 'provider' })),
      ...extra,
    });
  }

  test('Rules / Instructions / Hooks 标为 not_applicable；Skills / MCP 按遥测给出 active / unused_dead_weight；半衰期得分正确', () => {
    const home = mkTmp('pi');
    const snap = buildSnapshot(home);
    const sessions = [sessionWithTurns(18, {
      mcpInvocations: [inv('demo', 't1', 0), inv('demo', 't2', 1), inv('demo', 't1', 2)],
      skillInvocations: [skillInv('sk-a', 0), skillInv('sk-a', 5), skillInv('sk-a', 9)],
    })];
    const roi = auditLeverageRoi({ harnesses: ['pi'], configs: { pi: snap }, sessions: { pi: sessions }, nowMs: NOW, contextWindow: 200000 });
    assert.equal(roi.tool, 'leverage-roi-audit');
    assert.equal(roi.dimension, 2);
    assert.equal(roi.thresholds.skillDirMaxTokens, skillDirTokenLimit(200000));
    assert.equal(roi.thresholds.skillDirMaxTokens, 4000);
    assert.equal(skillDirTokenLimit(400000), 5000, '上限 5000');
    const h = roi.harnesses[0];
    assert.equal(h.harness, 'pi');
    assert.equal(h.totalRequests, 18);
    assert.equal(h.sessionsCount, 1);
    // Instructions：not_applicable，仅报告 h_c 与占比
    assert.equal(h.instructions.length, 1);
    assert.equal(h.instructions[0].status, 'not_applicable');
    assert.ok(h.instructions[0].holdingTokens > 0);
    assert.equal(h.instructions[0].shareOfWindow, round(h.instructions[0].holdingTokens / 200000));
    // Hooks：not_applicable，不误判为 unused_dead_weight
    assert.equal(h.hooks.status, 'not_applicable');
    assert.equal(h.hooks.count, 1);
    assert.equal(h.hooks.maxTimeoutMs, 2000);
    assert.deepEqual(h.hooks.budget, { count: 'within', timeout: 'within' });
    // Skills
    const sk = Object.fromEntries(h.skills.map((s) => [s.name, s]));
    assert.deepEqual(Object.keys(sk).sort(), ['sk-a', 'sk-b', 'sk-c']);
    assert.equal(sk['sk-a'].reuseCount, 3);
    assert.equal(sk['sk-a'].reuseRate, round(3 / 18));
    assert.ok(sk['sk-a'].fullFileTokens > sk['sk-a'].holdingTokens, '全文上界应大于常驻描述税');
    assert.equal(sk['sk-a'].holdingTokens, estimateTokens('sk-a\nsk-a skill'));
    assert.equal(sk['sk-a'].minBreakEvenSavingsTokens, round((0.2 * sk['sk-a'].holdingTokens) / (1 / 6), 1));
    assert.equal(sk['sk-a'].status, 'active');
    assert.equal(sk['sk-a'].halfLifeScore, round(2 ** (-2 / 30) + 2 ** (-2 / 30) + 2 ** (-2 / 30)), '三次调用均在 2 天前');
    assert.equal(sk['sk-b'].status, 'unused_dead_weight');
    assert.equal(sk['sk-b'].reuseRate, 0);
    assert.equal(sk['sk-b'].minBreakEvenSavingsTokens, null);
    assert.equal(sk['sk-b'].reuseCount, 0);
    assert.equal(sk['sk-c'].status, 'unused_dead_weight');
    assert.equal(h.telemetry.skills, 'per_skill');
    // MCP
    const mcp = Object.fromEntries(h.mcpServers.map((s) => [s.name, s]));
    assert.equal(mcp.demo.reuseCount, 3, '按 (session, turn) 去重');
    assert.equal(mcp.demo.status, 'active');
    assert.equal(mcp.demo.holdingTokens, null, '未提供 inventory 时 schema token 未知');
    assert.equal(mcp.demo.minBreakEvenSavingsTokens, null);
    assert.equal(mcp.demo.toolCount, null);
    assert.equal(mcp.demo.toolCountObserved, 2, '轨迹中观测到的不同工具名');
    assert.deepEqual(mcp.demo.budget, { tools: 'unknown', schemaTokens: 'unknown' });
    assert.equal(mcp.idle.status, 'unused_dead_weight');
    assert.equal(mcp.idle.reuseRate, 0);
    assert.equal(h.telemetry.mcp, 'per_server');
    // 预算与告警
    assert.equal(h.skillDirectory.status, 'within');
    assert.equal(h.skillDirectory.limit, 4000);
    assert.ok(h.skillDirectory.fullFileTokens > h.skillDirectory.tokens, '目录全文上界应大于常驻描述税');
    assert.deepEqual(h.alerts, []);
    assert.ok(h.prefixTax.instructionsTokens > 0 && h.prefixTax.skillsTokens > 0);
    assertClean(roi, 'roi');
    assertNoNaN(roi);
    // JSON 序列化后无 NaN/Infinity 字面量
    assert.ok(!/NaN|Infinity/.test(JSON.stringify(roi)));
  });

  test('F-55860eea6e4f：mcpInvocations 与 turn.toolCalls 同源调用只计一次时间戳（halfLifeScore 不翻倍）', () => {
    const home = mkTmp('pi-mcp-dedupe');
    const snap = buildSnapshot(home);
    const turn = makeTurn({
      index: 0,
      at: T0,
      inputTokens: 1000,
      cacheReadTokens: 500,
      tokenSource: 'provider',
      toolCalls: [makeToolCall('mcp__demo__t1')],
    });
    const session = createEmptySession('pi', 'p1', {
      startedAt: T0,
      turns: [turn],
      mcpInvocations: [{ server: 'demo', tool: 't1', turnIndex: 0, at: T0 }],
    });
    const roi = auditLeverageRoi({ harnesses: ['pi'], configs: { pi: snap }, sessions: { pi: [session] }, nowMs: NOW, contextWindow: 200000 });
    const mcp = roi.harnesses[0].mcpServers.find((s) => s.name === 'demo');
    assert.equal(mcp.reuseCount, 1, '按 (session, turn) 去重');
    const single = round(2 ** (-2 / 30));
    assert.equal(mcp.halfLifeScore, single, `halfLifeScore 应为单次衰减值 ${single}，实际 ${mcp.halfLifeScore}`);
    assert.notEqual(mcp.halfLifeScore, round(2 * single), '不得因双来源而翻倍');
    assert.equal(mcp.lastInvokedAt, new Date(T0).toISOString());
    assert.equal(mcp.toolCountObserved, 1);
    // 仅 mcpInvocations 缺 at 时由 turn.at 补全
    const session2 = createEmptySession('pi', 'p2', {
      startedAt: T0,
      turns: [makeTurn({ index: 0, at: T0, inputTokens: 1000, cacheReadTokens: 500, tokenSource: 'provider', toolCalls: [makeToolCall('mcp__demo__t1')] })],
      mcpInvocations: [{ server: 'demo', tool: 't1', turnIndex: 0, at: null }],
    });
    const roi2 = auditLeverageRoi({ harnesses: ['pi'], configs: { pi: snap }, sessions: { pi: [session2] }, nowMs: NOW, contextWindow: 200000 });
    const mcp2 = roi2.harnesses[0].mcpServers.find((s) => s.name === 'demo');
    assert.equal(mcp2.reuseCount, 1);
    assert.equal(mcp2.halfLifeScore, single, 'turn.at 应补全缺失的 inv.at');
    assertNoNaN(roi);
    assertNoNaN(roi2);
  });

  test('N_P = 0 → 全部 no_traffic；无逐技能遥测时给出 caveat 而非伪造调用数', () => {
    const home = mkTmp('pi0');
    const snap = buildSnapshot(home);
    const roi = auditLeverageRoi({ harnesses: ['pi'], configs: { pi: snap }, sessions: { pi: [] }, nowMs: NOW });
    const h = roi.harnesses[0];
    assert.equal(h.totalRequests, 0);
    for (const s of [...h.skills, ...h.mcpServers]) {
      assert.equal(s.status, 'no_traffic');
      assert.equal(s.reuseRate, null);
      assert.equal(s.minBreakEvenSavingsTokens, null);
    }
    assert.equal(h.instructions[0].status, 'not_applicable');
    assert.equal(h.hooks.status, 'not_applicable');
    assertNoNaN(roi);
    // 有流量但 IR 未提供逐技能调用：status 按 n_c=0 判 unused_dead_weight，但必须带 caveat
    const roi2 = auditLeverageRoi({ harnesses: ['pi'], configs: { pi: snap }, sessions: { pi: [sessionWithTurns(5)] }, nowMs: NOW });
    const h2 = roi2.harnesses[0];
    assert.equal(h2.telemetry.skills, 'none');
    assert.equal(h2.skills[0].status, 'unused_dead_weight');
    assert.ok(typeof h2.skills[0].caveat === 'string' && h2.skills[0].caveat.length > 0);
    assert.equal(h2.telemetry.mcp, 'none');
    assert.equal(h2.mcpServers[0].caveat !== undefined, false, 'MCP 逐服务遥测来自 IR 本身（为 0 即未用），无需 caveat');
  });

  test('预算红线：MCP > 64 工具 / > 27.5k Token、Skill 目录 > min(2%·window, 5000)、Hook > 64 个或单超时 > 10s 触发告警', () => {
    const home = mkTmp('red');
    const snap = buildSnapshot(home);
    // 技能目录超预算：按常驻描述税判定——新增一个描述约 5000 token 的技能（20000 ASCII 字符 × 0.25），正文另计全文上界
    writeFile(join(home, 'skills', 'sk-big', 'SKILL.md'), `---\nname: sk-big\ndescription: ${'d'.repeat(20000)}\n---\n${'a'.repeat(30000)}`);
    snap.skills.push(describeSkill(join(home, 'skills', 'sk-big')));
    // Hook：65 个 + 一个 15s 超时
    snap.hooks = Array.from({ length: HOOKS_MAX_COUNT }, (_, i) => describeHook('PreToolUse', { command: `bash h${i}.sh`, timeout: 2000 }, 'settings.json'));
    snap.hooks.push(describeHook('PostToolUse', { command: 'bash slow.sh', timeout: HOOK_MAX_TIMEOUT_MS + 5000 }, 'settings.json'));
    // 轨迹：demo 服务被观测到 70 个不同工具
    const turns = Array.from({ length: 70 }, (_, i) => makeTurn({ index: i, at: T0 + i, inputTokens: 1000, cacheReadTokens: 500, tokenSource: 'provider', toolCalls: [makeToolCall(`mcp__demo__tool${i}`)] }));
    const sessions = [createEmptySession('pi', 'p1', { startedAt: T0, turns, mcpInvocations: turns.map((t, i) => inv('demo', `tool${i}`, i)) })];
    const roi = auditLeverageRoi({
      harnesses: ['pi'], configs: { pi: snap }, sessions: { pi: sessions }, nowMs: NOW, contextWindow: 200000,
      mcpInventory: { demo: { toolCount: 70, schemaTokens: 30000 } },
    });
    const h = roi.harnesses[0];
    const codes = h.alerts.map((a) => a.code);
    assert.deepEqual([...codes].sort(), ['HOOKS_COUNT_OVER_LIMIT', 'HOOK_TIMEOUT_OVER_LIMIT', 'MCP_SCHEMA_TOKENS_OVER_LIMIT', 'MCP_TOOLS_OVER_LIMIT', 'SKILL_DIR_TOKENS_OVER_LIMIT'].sort());
    const byCode = Object.fromEntries(h.alerts.map((a) => [a.code, a]));
    assert.deepEqual([byCode.MCP_TOOLS_OVER_LIMIT.value, byCode.MCP_TOOLS_OVER_LIMIT.limit, byCode.MCP_TOOLS_OVER_LIMIT.subject], [70, MCP_MAX_TOOLS, 'demo']);
    assert.deepEqual([byCode.MCP_SCHEMA_TOKENS_OVER_LIMIT.value, byCode.MCP_SCHEMA_TOKENS_OVER_LIMIT.limit], [30000, MCP_MAX_SCHEMA_TOKENS]);
    assert.deepEqual([byCode.SKILL_DIR_TOKENS_OVER_LIMIT.value > 4000, byCode.SKILL_DIR_TOKENS_OVER_LIMIT.limit], [true, 4000]);
    assert.deepEqual([byCode.HOOKS_COUNT_OVER_LIMIT.value, byCode.HOOKS_COUNT_OVER_LIMIT.limit], [65, HOOKS_MAX_COUNT]);
    assert.deepEqual([byCode.HOOK_TIMEOUT_OVER_LIMIT.value, byCode.HOOK_TIMEOUT_OVER_LIMIT.limit], [15000, HOOK_MAX_TIMEOUT_MS]);
    assert.ok(h.alerts.every((a) => a.level === 'red'));
    const demo = h.mcpServers.find((s) => s.name === 'demo');
    assert.deepEqual(demo.budget, { tools: 'exceeded', schemaTokens: 'exceeded' });
    assert.equal(demo.toolCount, 70);
    assert.equal(demo.toolCountObserved, 70);
    assert.equal(demo.holdingTokens, 30000);
    assert.equal(demo.minBreakEvenSavingsTokens, 6000, '70/70 复用率夹到 1；(0.2×30000)/1');
    assert.equal(demo.status, 'low_reuse', '盈亏平衡 6000 > 5000 → low_reuse');
    assert.equal(h.hooks.budget.count, 'exceeded');
    assert.equal(h.hooks.budget.timeout, 'exceeded');
    assert.equal(h.skillDirectory.status, 'exceeded');
    assert.ok(h.skillDirectory.fullFileTokens > h.skillDirectory.tokens);
    assertClean(roi, 'alerts');
    assertNoNaN(roi);
    // 仅靠观测下界也能触发工具数超限（无 inventory）；无超时声明的 Hook 超时项为 unknown
    const roi2 = auditLeverageRoi({ harnesses: ['pi'], configs: { pi: snap }, sessions: { pi: sessions }, nowMs: NOW });
    const demo2 = roi2.harnesses[0].mcpServers.find((s) => s.name === 'demo');
    assert.equal(demo2.budget.tools, 'exceeded');
    assert.equal(demo2.budget.schemaTokens, 'unknown');
    assert.equal(demo2.holdingTokens, null);
    assert.ok(roi2.harnesses[0].alerts.some((a) => a.code === 'MCP_TOOLS_OVER_LIMIT'));
    assert.ok(!roi2.harnesses[0].alerts.some((a) => a.code === 'MCP_SCHEMA_TOKENS_OVER_LIMIT'));
    const noTimeout = buildSnapshot(mkTmp('nt'));
    noTimeout.hooks = [describeHook('PreToolUse', { command: 'bash x.sh' }, 'settings.json')];
    const roi3 = auditLeverageRoi({ harnesses: ['pi'], configs: { pi: noTimeout }, sessions: { pi: [] }, nowMs: NOW });
    assert.deepEqual(roi3.harnesses[0].hooks.budget, { count: 'within', timeout: 'unknown' });
    assert.equal(roi3.harnesses[0].hooks.maxTimeoutMs, null);
  });

  test('Skill 目录红线按常驻描述税判定：大正文 + 短描述不触发 SKILL_DIR_TOKENS_OVER_LIMIT', () => {
    const home = mkTmp('skill-resident');
    const snap = buildSnapshot(home);
    writeFile(join(home, 'skills', 'hugebody', 'SKILL.md'), `---\nname: hugebody\ndescription: tiny desc\n---\n${'a'.repeat(40000)}`);
    snap.skills.push(describeSkill(join(home, 'skills', 'hugebody')));
    const roi = auditLeverageRoi({ harnesses: ['pi'], configs: { pi: snap }, sessions: { pi: [sessionWithTurns(6)] }, nowMs: NOW, contextWindow: 200000 });
    const h = roi.harnesses[0];
    const s = h.skills.find((x) => x.name === 'hugebody');
    assert.ok(s.fullFileTokens > 10000, '全文上界应包含大正文');
    assert.ok(s.holdingTokens < 10, '常驻描述税只含 name+description');
    assert.equal(h.skillDirectory.status, 'within');
    assert.ok(!h.alerts.some((a) => a.code === 'SKILL_DIR_TOKENS_OVER_LIMIT'), '正文大不是常驻税，不得触发目录红线');
    assert.ok(h.skillDirectory.fullFileTokens > 10000);
    assertClean(roi, 'resident');
    assertNoNaN(roi);
  });
});

// ===========================================================================
describe('CLI 子进程（含软链入口）与规程文件', () => {
  function run(script, args, opts = {}) {
    return spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, ...opts });
  }
  function assertJsonReport(r, tool, expectedHarnesses = SUPPORTED_HARNESSES) {
    assert.equal(r.status, 0, r.stderr);
    const report = JSON.parse(r.stdout);
    assert.equal(report.tool, tool);
    assert.deepEqual(report.harnesses.map((h) => h.harness), [...expectedHarnesses]);
    assertClean(r.stdout, `${tool} stdout`);
    assertNoNaN(report);
    return report;
  }

  test('prefix-cache-audit：--json 默认 / --markdown / --help / --payloads 零原文泄露 / --home 不存在退出 1', () => {
    const home = mkTmp('home');
    mkdirSync(join(home, '.pi', 'agent'), { recursive: true });
    writeFile(join(home, '.pi', 'agent', 'settings.json'), {});
    const report = assertJsonReport(run(PREFIX_CLI, ['--home', home]), 'prefix-cache-audit');
    assert.equal(report.payloads, null);
    assert.equal(report.harnesses.find((h) => h.harness === 'pi').availability, 'present');
    assert.equal(report.harnesses.find((h) => h.harness === 'agy').availability, 'missing');
    assert.equal(report.window.days, 30);
    assert.equal(report.window.maxSessions, 200);
    assert.ok(report.provenance.includes('MiniMax-AI/minimax-code'));
    assert.equal(report.provenance, PROVENANCE);
    const single = assertJsonReport(run(PREFIX_CLI, ['--home', home, '--harness', 'pi', '--days', '7', '--max-sessions', '3', '--cache-weight', '0.5']), 'prefix-cache-audit', ['pi']);
    assert.equal(single.harnesses.length, 1);
    assert.equal(single.window.days, 7);
    assert.equal(single.window.maxSessions, 3);
    assert.equal(single.cacheWeight, 0.5);
    const md = run(PREFIX_CLI, ['--home', home, '--markdown']);
    assert.equal(md.status, 0, md.stderr);
    assert.ok(md.stdout.startsWith('# '), md.stdout.slice(0, 80));
    assert.ok(!md.stdout.startsWith('{'));
    assertClean(md.stdout, 'prefix markdown');
    const help = run(PREFIX_CLI, ['--help']);
    assert.equal(help.status, 0, help.stderr);
    assert.ok(help.stdout.includes('--payloads') && help.stdout.includes('--markdown'));
    assert.equal(run(PREFIX_CLI, ['--home', join(home, 'nope')]).status, 1);
    assert.equal(run(PREFIX_CLI, ['--payloads']).status, 1);
    assert.equal(run(PREFIX_CLI, ['--cache-weight', 'abc', '--home', home]).status, 1);
    assert.equal(run(PREFIX_CLI, ['--harness', 'nope', '--home', home]).status, 1);

    // --payloads：金丝雀正文与密钥均不得出现
    const SECRET = 'SECRET_PAYLOAD_USER_CANARY';
    const head = { system: `System ${SECRET}`, tools: [{ name: 'read', description: 'sk-CANARY_PAYLOAD_KEY' }], thinking: { type: 'enabled' } };
    const payloads = join(home, 'payloads.jsonl');
    writeFile(payloads, [
      call('k0', { ...head, messages: [msg(SECRET)] }),
      call('k1', { ...head, messages: [msg(SECRET), msg('more SECRET_PAYLOAD_USER_CANARY')] }),
      call('k2', { ...head, system: `changed ${SECRET}`, messages: [msg(SECRET)] }),
      '{broken line',
    ].map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n');
    const pr = assertJsonReport(run(PREFIX_CLI, ['--home', home, '--payloads', payloads, '--harness', 'pi']), 'prefix-cache-audit', ['pi']);
    assert.equal(pr.payloads.calls.length, 3);
    assert.deepEqual(pr.payloads.relations, { IDENTICAL: 0, APPEND_ONLY: 1, DIVERGED: 1, EPOCH_START: 1, NOT_COMPARABLE: 0 });
    assert.equal(pr.payloads.calls[2].firstDifferencePointer, '/system');
    assert.ok(pr.warnings.length >= 1, '坏行应进入 warnings');
    assertClean(pr.payloads, 'payloads');
    const pmd = run(PREFIX_CLI, ['--home', home, '--payloads', payloads, '--harness', 'pi', '--markdown']);
    assert.equal(pmd.status, 0, pmd.stderr);
    assertClean(pmd.stdout, 'payloads markdown');
    assert.equal(run(PREFIX_CLI, ['--home', home, '--payloads', join(home, 'missing.jsonl')]).status, 0, 'payloads 文件缺失只告警不失败');
    const missing = JSON.parse(run(PREFIX_CLI, ['--home', home, '--payloads', join(home, 'missing.jsonl'), '--harness', 'pi']).stdout);
    assert.equal(missing.payloads, null);
    assert.ok(missing.warnings.some((w) => w.includes('missing.jsonl')));
  });

  test('leverage-roi-audit：--json 默认 / --markdown / --help / --mcp-inventory / --context-window / --home 不存在退出 1', () => {
    const home = mkTmp('home2');
    writeFile(join(home, '.claude', 'settings.json'), { hooks: { PreToolUse: [{ matcher: 'x', hooks: [{ type: 'command', command: 'bash "/x/h.sh" --api-key sk-CANARY_HOOK', timeout: 15000 }] }] } });
    const report = assertJsonReport(run(ROI_CLI, ['--home', home]), 'leverage-roi-audit');
    assert.equal(report.contextWindow, DEFAULT_CONTEXT_WINDOW);
    const claude = report.harnesses.find((h) => h.harness === 'claude');
    assert.equal(claude.availability, 'present');
    assert.equal(claude.hooks.status, 'not_applicable');
    assert.equal(claude.hooks.maxTimeoutMs, 15000);
    assert.ok(claude.alerts.some((a) => a.code === 'HOOK_TIMEOUT_OVER_LIMIT'));
    for (const h of report.harnesses) {
      for (const s of [...h.skills, ...h.mcpServers]) assert.equal(s.status, 'no_traffic');
      for (const i of h.instructions) assert.equal(i.status, 'not_applicable');
    }
    const inv = join(home, 'inventory.json');
    writeFile(inv, { demo: { toolCount: 70, schemaTokens: 30000 } });
    writeFile(join(home, '.claude.json'), { mcpServers: { demo: { command: 'npx', args: ['-y', 's'] } } });
    const r2 = assertJsonReport(run(ROI_CLI, ['--home', home, '--mcp-inventory', inv, '--context-window', '400000', '--harness', 'claude', '--cache-weight', '0.3']), 'leverage-roi-audit', ['claude']);
    assert.equal(r2.contextWindow, 400000);
    assert.equal(r2.cacheWeight, 0.3);
    assert.equal(r2.thresholds.skillDirMaxTokens, 5000);
    const demo = r2.harnesses[0].mcpServers.find((s) => s.name === 'demo');
    assert.equal(demo.toolCount, 70);
    assert.equal(demo.schemaTokens, 30000);
    assert.ok(r2.harnesses[0].alerts.some((a) => a.code === 'MCP_TOOLS_OVER_LIMIT'));
    const md = run(ROI_CLI, ['--home', home, '--markdown']);
    assert.equal(md.status, 0, md.stderr);
    assert.ok(md.stdout.startsWith('# '));
    assertClean(md.stdout, 'roi markdown');
    const help = run(ROI_CLI, ['--help']);
    assert.equal(help.status, 0, help.stderr);
    assert.ok(help.stdout.includes('--mcp-inventory'));
    assert.equal(run(ROI_CLI, ['--home', join(home, 'nope')]).status, 1);
    assert.equal(run(ROI_CLI, ['--context-window', 'abc', '--home', home]).status, 1);
    assert.equal(run(ROI_CLI, ['--cache-weight', '1.5', '--home', home]).status, 1);
  });

  test('经软链路径调用两个 CLI：isMainModule 判定为主模块，退出 0 且输出合法 JSON', () => {
    if (process.platform === 'win32') return;
    const home = mkTmp('link');
    const dir = mkTmp('links');
    for (const [script, tool] of [[PREFIX_CLI, 'prefix-cache-audit'], [ROI_CLI, 'leverage-roi-audit']]) {
      const link = join(dir, `linked-${tool}.mjs`);
      symlinkSync(script, link);
      const r = run(link, ['--home', home, '--json']);
      assertJsonReport(r, tool);
      const r2 = run(link, ['--home', home]);
      assertJsonReport(r2, tool);
    }
    // 被其他模块导入时不得执行 CLI 主流程（无 stdout 副作用）
    const runner = join(dir, 'runner.mjs');
    writeFileSync(runner, `await import(${JSON.stringify(pathToFileURL(PREFIX_CLI).href)});\nawait import(${JSON.stringify(pathToFileURL(ROI_CLI).href)});\nprocess.stdout.write('imported-only');\n`);
    const r = run(runner, []);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, 'imported-only');
  });

  test('runCli 可在进程内调用：错误写 stderr 并返回 1，正常返回 0', () => {
    const out = [];
    const err = [];
    const io = { stdout: { write: (s) => { out.push(s); } }, stderr: { write: (s) => { err.push(s); } } };
    const tmp = mkTmp('iocli');
    assert.equal(runPrefixCli(['--home', tmp, '--harness', 'pi'], io), 0);
    assert.equal(JSON.parse(out[0]).tool, 'prefix-cache-audit');
    assert.equal(err.length, 0);
    assert.equal(runRoiCli(['--home', join(tmp, 'missing')], io), 1);
    assert.ok(JSON.parse(err[0]).error.includes('missing'));
    assert.equal(runRoiCli(['--help'], io), 0);
  });

  test('规程为纯 Markdown（无 YAML frontmatter），命令统一为 node "<EVAL_ROOT>/scripts/..."；脚本头部注明移植来源；无 skills 泄漏', () => {
    for (const [guide, script] of [[PREFIX_GUIDE, 'prefix-cache-audit.mjs'], [ROI_GUIDE, 'leverage-roi-audit.mjs']]) {
      assert.ok(existsSync(guide), guide);
      const text = readFileSync(guide, 'utf8');
      assert.equal(text.startsWith('---'), false, `${guide} 不得以 YAML frontmatter 开头`);
      assert.ok(/^#\s/m.test(text), `${guide} 应有标题`);
      assert.ok(text.includes(`node "<EVAL_ROOT>/scripts/${script}"`), `${guide} 命令示例应使用 node "<EVAL_ROOT>/scripts/${script}"`);
      assert.ok(text.includes('--json') && text.includes('--markdown'));
      assert.ok(/反事实/.test(text), `${guide} 应含反事实诚实边界`);
      assert.ok(/整改/.test(text), `${guide} 应含整改建议`);
      assert.ok(/AGY/.test(text) && /OpenCode/.test(text), `${guide} 应覆盖六大 Harness`);
      assert.ok(!/^name:\s/m.test(text) && !/^description:\s/m.test(text));
    }
    const src = readFileSync(PREFIX_CLI, 'utf8');
    const header = src.split('\n').slice(0, 12).join('\n');
    for (const needle of ['MiniMax-AI/minimax-code', 'v0.8.5', '787f87a', 'MIT']) assert.ok(header.includes(needle), `文件头应注明 ${needle}`);
    assert.ok(!existsSync(join(ROOT, 'harness-eval', 'skills')) && !existsSync(join(ROOT, 'harness-eval', 'SKILL.md')));
    assert.ok(!existsSync(join(ROOT, 'harness-eval', 'package.json')), '不得引入 package.json');
  });

  test('MCP 服务名连字符/下划线等价归因，且 budget.schemaTokens 经 redactDeep 不被误脱敏', () => {
    const now = Date.parse('2026-04-10T12:00:00Z');
    const cfg = {
      harness: 'pi',
      availability: 'present',
      rootDir: '/tmp/pi',
      instructions: [],
      skills: [],
      agents: [],
      hooks: [],
      mcpServers: [{ name: 'deepseek-search', transport: 'stdio', enabled: true }],
    };
    const sess = [{
      sessionId: 's-mcp-norm',
      turns: [{
        index: 0,
        at: '2026-04-09T12:00:00Z',
        toolCalls: [{ name: 'mcp__deepseek_search__web_search', category: 'mcp', mcpServer: 'deepseek_search', mcpTool: 'web_search' }],
      }],
      mcpInvocations: [{ server: 'deepseek_search', tool: 'web_search', turnIndex: 0, at: '2026-04-09T12:00:00Z' }],
    }];
    const r = auditLeverageRoi({
      harnesses: ['pi'],
      configs: { pi: cfg },
      sessions: { pi: sess },
      mcpInventory: { 'deepseek-search': { toolCount: 2, schemaTokens: 600 } },
      nowMs: now,
    });
    const srv = r.harnesses[0].mcpServers[0];
    assert.equal(srv.name, 'deepseek-search');
    assert.equal(srv.reuseCount, 1);
    assert.equal(srv.toolCountObserved, 1);
    assert.equal(srv.budget.schemaTokens, 'within');
    const rNoInv = auditLeverageRoi({
      harnesses: ['pi'],
      configs: { pi: cfg },
      sessions: { pi: sess },
      nowMs: now,
    });
    assert.equal(rNoInv.harnesses[0].mcpServers[0].budget.schemaTokens, 'unknown');
  });
});
