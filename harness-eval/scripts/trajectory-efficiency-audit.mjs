// 维度 3：轨迹效率审计（harness-evaluator Spec §4.3）。
// 输入：TrajectorySession[]（直接传入，或提供 harness 经适配器加载）与 ConfigSnapshot.resilience。
// 产出：会话级与 p50/p90 的总请求数 N、步均输入增量 g；可批处理只读链 ΔN；
//       大输出污染（tool_call / turn_fallback / mixed 显式数据源）；压缩-检索闭环与“无按需检索”高危告警。
// 零外部依赖；所有输出经 redactDeep；仅作为入口（含软链调用）时执行 CLI（--json 默认 / --markdown）。

import {
  SUPPORTED_HARNESSES, classifyToolCategory, createEmptyConfigSnapshot, isMainModule, parseCommonCliArgs, redactDeep, toCount, toMillis,
} from './lib/ir.mjs';
import { loadHarnessConfig, loadHarnessSessions } from './lib/adapters/index.mjs';

export const DEFAULTS = Object.freeze({ largeOutputChars: 12000, earlyCompactionTurns: 5, minChainLength: 3, topToolsLimit: 10, chainsLimit: 50 });

const RESILIENCE_KEYS = Object.freeze(['hasAutoCompaction', 'hasOnDemandRecall', 'hasSubagentIsolation', 'hasPermissionGate', 'hasHookGuard', 'hasRecovery']);

/** `file` 类别中视为只读的工具名（归一化后精确匹配）；`search` 类别整体视为只读。 */
const READ_ONLY_FILE_TOOLS = new Set(['read', 'readfile', 'readfilecontent', 'view', 'viewfile', 'cat']);

// ---------------------------------------------------------------------------
// 基础辅助
// ---------------------------------------------------------------------------
const turnsOf = (session) => (session && Array.isArray(session.turns) ? session.turns : []);
/** 主会话：无父会话且非子代理角色（纵深防御：parentSessionId 为 null 但 agentRole 为 subagent 时仍归为子会话）。 */
const isMainSession = (s) => (s.parentSessionId === null || s.parentSessionId === undefined) && s.agentRole !== 'subagent';
const isSubagentSession = (s) => !isMainSession(s);
const isFiniteNumber = (v) => typeof v === 'number' && Number.isFinite(v);
const normalizeName = (name) => (typeof name === 'string' ? name.toLowerCase().replace(/[^a-z0-9]/g, '') : '');
const toolCategoryOf = (tc) => (typeof tc?.category === 'string' && tc.category ? tc.category : classifyToolCategory(tc?.name));
const toolNameOf = (tc) => (typeof tc?.name === 'string' ? tc.name : String(tc?.name ?? ''));
const sum = (values) => values.reduce((acc, v) => acc + v, 0);

function cleanHome(v) {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

/** 正整数参数归一（非法定义时回退默认值）。 */
function positiveInt(v, fallback) {
  const n = typeof v === 'number' || typeof v === 'string' ? Number(v) : NaN;
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function nonNegInt(v, fallback) {
  const n = typeof v === 'number' || typeof v === 'string' ? Number(v) : NaN;
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

/** 分位数：sorted[Math.floor(q * (n - 1))]；空集返回 null。 */
export function percentile(values, q) {
  const sorted = values.filter(isFiniteNumber).sort((a, b) => a - b);
  if (!sorted.length) return null;
  return sorted[Math.floor(q * (sorted.length - 1))];
}

const mean = (values) => {
  const ok = values.filter(isFiniteNumber);
  return ok.length ? sum(ok) / ok.length : null;
};
const median = (values) => percentile(values, 0.5);
const fmt = (v, digits = 2) => (v === null || v === undefined ? 'n/a' : typeof v === 'number' ? (Number.isInteger(v) ? String(v) : v.toFixed(digits)) : String(v));

// ---------------------------------------------------------------------------
// 只读工具 / 只读轮 / 可批处理只读链
// ---------------------------------------------------------------------------
/**
 * 单个 toolCall 是否只读：`search` 类别整体只读；`file` 类别仅 read/readfile/readfilecontent/view/viewfile/cat；
 * mcp / shell / web / subagent / ask / other 一律不判定为只读（无法证明无副作用）。
 */
export function isReadOnlyToolCall(tc) {
  if (!tc || typeof tc !== 'object') return false;
  const category = toolCategoryOf(tc);
  if (category === 'search') return true;
  return category === 'file' && READ_ONLY_FILE_TOOLS.has(normalizeName(tc.name));
}

/** 轮次含 >= 1 个工具调用且全部只读（不考虑审批/用户交互）。 */
export function isReadOnlyToolTurn(turn) {
  if (!turn || !Array.isArray(turn.toolCalls) || turn.toolCalls.length === 0) return false;
  return turn.toolCalls.every(isReadOnlyToolCall);
}

/** 可进入只读链的轮次：只读工具轮，且无审批/提问（hadApprovalOrAsk !== true）、无用户输入（userWriteChars === 0）。 */
export function isChainEligibleReadOnlyTurn(turn) {
  if (!isReadOnlyToolTurn(turn)) return false;
  if (turn.hadApprovalOrAsk === true) return false;
  return !((toCount(turn.userWriteChars) ?? 0) > 0);
}

function describeChain(turns, start, end) {
  const slice = turns.slice(start, end + 1);
  const toolNames = [];
  for (const t of slice) for (const tc of t.toolCalls) toolNames.push(toolNameOf(tc));
  return {
    startTurn: start,
    endTurn: end,
    length: slice.length,
    savedRequests: slice.length - 1,
    toolCallCount: toolNames.length,
    toolNames,
    startAt: slice[0]?.at ?? null,
    endAt: slice[slice.length - 1]?.at ?? null,
  };
}

/**
 * 在单个会话的 turn 序列中查找连续 >= minChainLength 的可批处理只读链。
 * 任何非合格轮（写入、shell、审批/提问、用户输入、纯文本轮）都会打断链。
 * @returns {{startTurn: number, endTurn: number, length: number, savedRequests: number, toolCallCount: number, toolNames: string[], startAt: number|null, endAt: number|null}[]}
 */
export function findReadOnlyChains(turns, minChainLength = DEFAULTS.minChainLength) {
  const min = positiveInt(minChainLength, DEFAULTS.minChainLength);
  const list = Array.isArray(turns) ? turns : [];
  const chains = [];
  let start = -1;
  for (let i = 0; i <= list.length; i += 1) {
    const eligible = i < list.length && isChainEligibleReadOnlyTurn(list[i]);
    if (eligible && start < 0) start = i;
    if (!eligible && start >= 0) {
      const length = i - start;
      if (length >= min) chains.push(describeChain(list, start, i - 1));
      start = -1;
    }
  }
  return chains;
}

// ---------------------------------------------------------------------------
// 会话输入 / 韧性输入解析（维度 4 复用）
// ---------------------------------------------------------------------------
/**
 * 解析会话输入：优先使用 opts.sessions；否则按 harness 经适配器加载（opts.homeDir | opts.home, days, maxSessions, sinceMs）。
 * @returns {{sessions: object[], harness: string|null}}
 */
export function resolveSessionInputs(opts = {}) {
  if (Array.isArray(opts.sessions)) {
    return { sessions: opts.sessions, harness: typeof opts.harness === 'string' && opts.harness ? opts.harness : null };
  }
  const harness = opts.harness;
  if (typeof harness !== 'string' || !harness) {
    throw new TypeError('需要传入 sessions 数组，或提供 harness 以从适配器加载轨迹');
  }
  const homeDir = cleanHome(opts.homeDir ?? opts.home);
  const sessions = loadHarnessSessions(harness, { homeDir, days: opts.days, maxSessions: opts.maxSessions, sinceMs: opts.sinceMs });
  return { sessions, harness };
}

/** 解析 resilience 六项：显式传入优先；否则按 harness 读取 ConfigSnapshot.resilience；都没有时全为 null（未知）。 */
export function resolveResilience(opts = {}, harness = null) {
  const base = createEmptyConfigSnapshot(typeof harness === 'string' && harness ? harness : 'unknown').resilience;
  const given = opts.resilience && typeof opts.resilience === 'object' ? opts.resilience : null;
  const source = given || (typeof harness === 'string' && harness ? loadHarnessConfig(harness, { homeDir: cleanHome(opts.homeDir ?? opts.home) }).resilience : null);
  const out = { ...base, ...(source && typeof source === 'object' ? source : {}) };
  for (const k of RESILIENCE_KEYS) if (out[k] === undefined) out[k] = null;
  return out;
}

// ---------------------------------------------------------------------------
// 各分项统计
// ---------------------------------------------------------------------------
function summarizeRequests(sessions) {
  const perSession = sessions.map((s) => ({ sessionId: s.sessionId ?? null, turns: turnsOf(s).length, main: isMainSession(s) }));
  const mainTurns = sum(perSession.filter((x) => x.main).map((x) => x.turns));
  const subTurns = sum(perSession.filter((x) => !x.main).map((x) => x.turns));
  const counts = perSession.map((x) => x.turns);
  return {
    N: mainTurns + subTurns,
    mainSessionN: mainTurns,
    subagentN: subTurns,
    p50: percentile(counts, 0.5),
    p90: percentile(counts, 0.9),
    maxTurnsPerSession: counts.length ? Math.max(...counts) : null,
    perSession,
  };
}

/** 步均输入增量 g：每个会话内相邻 turn 的 inputTokens 正增量，取全体正增量的中位数（p50）与 p90。 */
function summarizeStepGrowth(sessions) {
  const all = [];
  const perSession = sessions.map((s) => {
    const turns = turnsOf(s);
    const deltas = [];
    for (let i = 1; i < turns.length; i += 1) {
      const prev = turns[i - 1]?.inputTokens;
      const cur = turns[i]?.inputTokens;
      if (isFiniteNumber(prev) && isFiniteNumber(cur) && cur - prev > 0) deltas.push(cur - prev);
    }
    all.push(...deltas);
    return { sessionId: s.sessionId ?? null, positiveDeltas: deltas.length, g: median(deltas) };
  });
  return { g: median(all), p50: percentile(all, 0.5), p90: percentile(all, 0.9), sampleCount: all.length, perSession };
}

function summarizeReadOnlyChains(sessions, minChainLength, limit, warnings) {
  const chains = [];
  let totalChainTurns = 0;
  for (const s of sessions) {
    const found = findReadOnlyChains(turnsOf(s), minChainLength);
    for (const c of found) {
      totalChainTurns += c.length;
      chains.push({ sessionId: s.sessionId ?? null, ...c });
    }
  }
  let maxChainLength = 0;
  for (const c of chains) maxChainLength = Math.max(maxChainLength, c.length);
  if (chains.length > limit) warnings.push(`只读链 ${chains.length} 条，仅列出前 ${limit} 条（统计量按全量计算）`);
  return {
    minChainLength,
    chainCount: chains.length,
    totalChainTurns,
    maxChainLength: chains.length ? maxChainLength : null,
    savedRequestsDeltaN: sum(chains.map((c) => c.savedRequests)),
    chains: chains.slice(0, limit),
  };
}

/**
 * 大输出污染（裁定 A1）：优先读取 toolCall.outputChars（或 toolOutputChars）；
 * 某轮所有 toolCall 均缺该字段时回退用该轮 assistantVisibleChars 判定，并把轮内工具计入 Top 工具；
 * 同轮部分缺失时仅评估已知项，缺失项计入 unknownToolCalls，不回退。
 * 数据源在 source 中显式标注，且绝不隐瞒（warnings 记录回退）。
 */
function summarizeLargeOutput(sessions, threshold, limit, warnings) {
  const agg = new Map();
  let count = 0;
  let affectedTurns = 0;
  let unknownToolCalls = 0;
  let fallbackTurns = 0;
  let toolCallTurns = 0;
  const addEvent = (tc, chars) => {
    const name = toolNameOf(tc);
    const e = agg.get(name) ?? { tool: name, category: toolCategoryOf(tc), count: 0, outputChars: 0 };
    e.count += 1;
    e.outputChars += chars;
    agg.set(name, e);
  };
  for (const s of sessions) {
    for (const t of turnsOf(s)) {
      const calls = Array.isArray(t.toolCalls) ? t.toolCalls : [];
      if (!calls.length) continue;
      const sizes = calls.map((tc) => toCount(tc?.outputChars ?? tc?.toolOutputChars));
      const known = sizes.filter((v) => v !== null).length;
      let events = 0;
      if (known === 0) {
        // 全部缺失：按轮次可见输出保守回退
        fallbackTurns += 1;
        const turnChars = toCount(t.assistantVisibleChars) ?? 0;
        if (turnChars > threshold) {
          for (const tc of calls) addEvent(tc, turnChars);
          events = 1;
        }
      } else {
        toolCallTurns += 1;
        unknownToolCalls += calls.length - known;
        calls.forEach((tc, i) => {
          if (sizes[i] !== null && sizes[i] > threshold) { addEvent(tc, sizes[i]); events += 1; }
        });
      }
      if (events > 0) { count += events; affectedTurns += 1; }
    }
  }
  let source = 'none';
  if (fallbackTurns > 0 && toolCallTurns > 0) source = 'mixed';
  else if (fallbackTurns > 0) source = 'turn_fallback';
  else if (toolCallTurns > 0) source = 'tool_call';
  if (fallbackTurns > 0 && toolCallTurns === 0) {
    warnings.push(`全部 ${fallbackTurns} 个含工具调用的轮次缺 toolCall.outputChars 字段，已按轮次可见输出（assistantVisibleChars）保守回退判定大输出（source=turn_fallback）`);
  } else if (fallbackTurns > 0) {
    warnings.push(`部分轮次（${fallbackTurns} 个）的 toolCall 缺 outputChars 字段，已按轮次可见输出保守回退（source=mixed）`);
  }
  if (unknownToolCalls > 0) {
    warnings.push(`${unknownToolCalls} 个 toolCall 缺 outputChars 字段（同轮其他调用已有精确值），未计入大输出判定`);
  }
  const topTools = [...agg.values()]
    .sort((a, b) => b.count - a.count || b.outputChars - a.outputChars || a.tool.localeCompare(b.tool))
    .slice(0, limit)
    .map((e) => ({ tool: e.tool, category: e.category, count: e.count, outputChars: e.outputChars }));
  return { threshold, count, affectedTurns, source, toolCallTurns, fallbackTurns, unknownToolCalls, topTools };
}

/** 压缩-检索闭环：频次、平均 tokensBefore、not_smaller、早压缩（压缩前已开始轮数 < earlyCompactionTurns）、自动压缩。 */
function summarizeCompaction(sessions, resilience, earlyTurns) {
  let count = 0;
  let notSmallerCount = 0;
  let earlyCount = 0;
  let autoCount = 0;
  let undatedCount = 0;
  const before = [];
  const reductions = [];
  for (const s of sessions) {
    const turns = turnsOf(s);
    const dated = turns.filter((t) => isFiniteNumber(t?.at));
    const list = Array.isArray(s.compactions) ? s.compactions : [];
    for (const c of list) {
      if (!c || typeof c !== 'object') continue;
      count += 1;
      const b = c.tokensBefore;
      const a = c.tokensAfter;
      if (isFiniteNumber(b)) before.push(b);
      if (isFiniteNumber(b) && isFiniteNumber(a)) {
        if (a >= b) notSmallerCount += 1;
        if (b > 0) reductions.push(1 - a / b);
      }
      let at = isFiniteNumber(c.at) ? c.at : toMillis(c.at);
      let turnsBefore;
      if (at !== null && at !== undefined) turnsBefore = dated.filter((t) => t.at <= at).length;
      else { turnsBefore = turns.length; undatedCount += 1; }
      if (turnsBefore < earlyTurns) earlyCount += 1;
      if (typeof c.trigger === 'string' && /auto/i.test(c.trigger)) autoCount += 1;
    }
  }
  return {
    count,
    avgTokensBefore: mean(before),
    notSmallerCount,
    earlyCount,
    autoCount,
    undatedCount,
    meanReductionRate: mean(reductions),
    earlyCompactionTurns: earlyTurns,
    autoCompactionConfigured: resilience.hasAutoCompaction === true,
  };
}

// ---------------------------------------------------------------------------
// 主入口
// ---------------------------------------------------------------------------
/**
 * 轨迹效率审计。
 * @param {{
 *   sessions?: object[], harness?: string, homeDir?: string, home?: string, days?: number, maxSessions?: number, sinceMs?: number,
 *   resilience?: object, largeOutputChars?: number, earlyCompactionTurns?: number, minChainLength?: number,
 * }} [opts]
 */
export function auditTrajectoryEfficiency(opts = {}) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const { sessions, harness } = resolveSessionInputs(o);
  const resilience = resolveResilience(o, harness);
  const largeOutputChars = positiveInt(o.largeOutputChars, DEFAULTS.largeOutputChars);
  const earlyCompactionTurns = nonNegInt(o.earlyCompactionTurns, DEFAULTS.earlyCompactionTurns);
  const minChainLength = positiveInt(o.minChainLength, DEFAULTS.minChainLength);
  const list = (Array.isArray(sessions) ? sessions : []).filter((s) => s && typeof s === 'object');
  const warnings = [];

  const requests = summarizeRequests(list);
  const stepGrowth = summarizeStepGrowth(list);
  const readOnlyChains = summarizeReadOnlyChains(list, minChainLength, DEFAULTS.chainsLimit, warnings);
  const largeOutput = summarizeLargeOutput(list, largeOutputChars, DEFAULTS.topToolsLimit, warnings);
  const compaction = summarizeCompaction(list, resilience, earlyCompactionTurns);

  const alerts = [];
  const compactionPresent = compaction.earlyCount > 0 || compaction.autoCount > 0 || resilience.hasAutoCompaction === true;
  if (compactionPresent && resilience.hasOnDemandRecall === false) {
    alerts.push({
      severity: 'high',
      code: 'no_on_demand_recall',
      message: `存在早压缩（${compaction.earlyCount} 次）或自动压缩（轨迹 ${compaction.autoCount} 次，配置 ${resilience.hasAutoCompaction === true ? '开启' : '未确认'}），但 resilience.hasOnDemandRecall === false：被压缩掉的上下文无法按需找回`,
    });
  } else if (compactionPresent && resilience.hasOnDemandRecall === null) {
    warnings.push('存在早压缩或自动压缩，但 resilience.hasOnDemandRecall 未知（null）：无法判定压缩-检索闭环是否闭合，请补齐配置快照后复核');
  }
  if (compaction.notSmallerCount > 0) {
    alerts.push({ severity: 'medium', code: 'compaction_not_smaller', message: `${compaction.notSmallerCount}/${compaction.count} 次压缩后 tokensAfter >= tokensBefore，压缩未释放上下文` });
  }
  if (largeOutput.count > 0) {
    alerts.push({
      severity: 'medium',
      code: 'large_output_pollution',
      message: `${largeOutput.count} 次单次输出 > ${largeOutputChars} 字符（数据源 ${largeOutput.source}），Top 工具：${largeOutput.topTools.slice(0, 3).map((t) => `${t.tool}×${t.count}`).join('、') || 'n/a'}`,
    });
  }
  if (readOnlyChains.savedRequestsDeltaN > 0) {
    alerts.push({
      severity: 'low',
      code: 'batchable_read_only_chains',
      message: `${readOnlyChains.chainCount} 条连续 >= ${minChainLength} 轮的只读链可批处理，估算可省请求 ΔN = ${readOnlyChains.savedRequestsDeltaN}（占 N 的 ${requests.N > 0 ? ((readOnlyChains.savedRequestsDeltaN / requests.N) * 100).toFixed(1) : '0.0'}%）`,
    });
  }

  const resilienceOut = {};
  for (const k of RESILIENCE_KEYS) resilienceOut[k] = resilience[k] === undefined ? null : resilience[k];
  for (const [k, v] of Object.entries(resilience)) if (!(k in resilienceOut)) resilienceOut[k] = v;

  return redactDeep({
    schema: 'harness-eval/trajectory-efficiency/1',
    generatedBy: 'trajectory-efficiency-audit.mjs',
    dimension: 3,
    harness,
    sessionCount: list.length,
    mainSessionCount: list.filter(isMainSession).length,
    subagentSessionCount: list.filter(isSubagentSession).length,
    thresholds: { largeOutputChars, earlyCompactionTurns, minChainLength },
    requests,
    stepGrowth,
    readOnlyChains,
    largeOutput,
    compaction,
    resilience: resilienceOut,
    alerts,
    warnings,
  });
}

// ---------------------------------------------------------------------------
// Markdown 渲染与 CLI
// ---------------------------------------------------------------------------
export function renderMarkdown(report) {
  const lines = ['# 轨迹效率审计（维度 3）', ''];
  lines.push(`- 窗口：最近 ${report.window.days} 天，最多 ${report.window.maxSessions} 个会话`);
  lines.push(`- 阈值：largeOutputChars=${report.thresholds.largeOutputChars}，earlyCompactionTurns=${report.thresholds.earlyCompactionTurns}，minChainLength=${report.thresholds.minChainLength}`);
  const entries = Object.entries(report.results ?? {});
  if (!entries.length) lines.push('', '（未选择任何 harness）');
  for (const [name, r] of entries) {
    lines.push('', `## ${name}`, '');
    lines.push(`- 会话数：${r.sessionCount}（主会话 ${r.mainSessionCount}，子会话 ${r.subagentSessionCount}）`);
    lines.push(`- 总请求数 N=${r.requests.N}（主会话 ${r.requests.mainSessionN}）；会话级 p50=${fmt(r.requests.p50)} / p90=${fmt(r.requests.p90)} 轮`);
    lines.push(`- 步均输入增量 g=${fmt(r.stepGrowth.g)} tok（正增量样本 ${r.stepGrowth.sampleCount}，p90=${fmt(r.stepGrowth.p90)}）`);
    lines.push(`- 可批处理只读链：${r.readOnlyChains.chainCount} 条，最长 ${fmt(r.readOnlyChains.maxChainLength)} 轮，可省请求 ΔN=${r.readOnlyChains.savedRequestsDeltaN}`);
    lines.push(`- 大输出污染（> ${r.largeOutput.threshold} 字符）：${r.largeOutput.count} 次 / ${r.largeOutput.affectedTurns} 轮，数据源 \`${r.largeOutput.source}\`（tool_call 轮 ${r.largeOutput.toolCallTurns}，回退轮 ${r.largeOutput.fallbackTurns}，未知调用 ${r.largeOutput.unknownToolCalls}）`);
    if (r.largeOutput.topTools.length) {
      lines.push('', '| 工具 | 类别 | 次数 | 输出字符（归因合计） |', '|---|---|---:|---:|');
      for (const t of r.largeOutput.topTools) lines.push(`| ${t.tool} | ${t.category} | ${t.count} | ${t.outputChars} |`);
    }
    lines.push(`- 压缩-检索闭环：压缩 ${r.compaction.count} 次，平均 tokensBefore=${fmt(r.compaction.avgTokensBefore, 0)}，not_smaller=${r.compaction.notSmallerCount}，早压缩=${r.compaction.earlyCount}，自动压缩=${r.compaction.autoCount}`);
    lines.push(`- 韧性：hasAutoCompaction=${r.resilience.hasAutoCompaction}，hasOnDemandRecall=${r.resilience.hasOnDemandRecall}`);
    if (r.alerts.length) {
      lines.push('', '### 告警', '');
      for (const a of r.alerts) lines.push(`- [${a.severity}] \`${a.code}\`：${a.message}`);
    }
    if (r.warnings.length) {
      lines.push('', '### 提示', '');
      for (const w of r.warnings) lines.push(`- ${w}`);
    }
  }
  return lines.join('\n');
}

/** 序列化输出：先 redactDeep，再按 --json（默认）或 --markdown（可指定渲染器，默认维度 3）写出。 */
export function emitReport(out, format, io, render = renderMarkdown) {
  const safe = redactDeep(out);
  if (format === 'markdown') io.stdout.write(`${render(safe)}\n`);
  else io.stdout.write(`${JSON.stringify(safe, null, 2)}\n`);
}

/**
 * CLI：--harness <name|all>（默认 all）--home <dir> --days N --max-sessions N --large-output-chars N --early-compaction-turns N --min-chain-length N [--json|--markdown]
 * @returns {number} 退出码：0 成功；2 参数或加载错误
 */
export function runCli(argv = process.argv.slice(2), io = { stdout: process.stdout, stderr: process.stderr }) {
  let args;
  try {
    args = parseCommonCliArgs(argv);
  } catch (err) {
    io.stderr.write(`参数错误: ${err.message}\n`);
    return 2;
  }
  const harnesses = args.harness.length ? args.harness : [...SUPPORTED_HARNESSES];
  const homeDir = cleanHome(args.home);
  const extra = args.extra ?? {};
  try {
    const results = {};
    for (const h of harnesses) {
      results[h] = auditTrajectoryEfficiency({
        harness: h,
        homeDir,
        days: args.days,
        maxSessions: args.maxSessions,
        largeOutputChars: extra['large-output-chars'],
        earlyCompactionTurns: extra['early-compaction-turns'],
        minChainLength: extra['min-chain-length'],
      });
    }
    const first = harnesses.length ? results[harnesses[0]] : null;
    emitReport({
      schema: 'harness-eval/trajectory-efficiency/report/1',
      generatedBy: 'trajectory-efficiency-audit.mjs',
      dimension: 3,
      window: { days: args.days, maxSessions: args.maxSessions },
      thresholds: first ? first.thresholds : { ...DEFAULTS },
      results,
    }, args.format, io);
    return 0;
  } catch (err) {
    io.stderr.write(`trajectory-efficiency-audit 失败: ${err.message}\n`);
    return 2;
  }
}

if (isMainModule(import.meta.url, process.argv[1])) {
  process.exitCode = runCli();
}
