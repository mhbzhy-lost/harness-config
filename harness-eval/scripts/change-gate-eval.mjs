// 维度 5：非劣效门禁与韧性清单（harness-evaluator Spec §4.5）。
// 产出：evaluateChangeGate（按 taskId 内连接 → 确定性 mulberry32 bootstrap 95% CI → 严格有序 6 态判定表）与
//       auditResilienceChecklist（ConfigSnapshot.resilience 六项状态与缺口建议）。
// 零外部依赖；所有输出经 redactDeep；输出不含任何时间戳，同 seed 字节一致；仅作为入口（含软链调用）时执行 CLI。

import { readFileSync } from 'node:fs';
import { createEmptyConfigSnapshot, isMainModule, parseCommonCliArgs, redactDeep } from './lib/ir.mjs';
import { loadHarnessConfig } from './lib/adapters/index.mjs';
import { emitReport } from './trajectory-efficiency-audit.mjs';

export const DEFAULTS = Object.freeze({ seed: 42, iterations: 2000, epsilon: 0.05, lowerQ: 0.025, upperQ: 0.975 });
export const VERDICTS = Object.freeze(['valid_optimization', 'quality_cost_tradeoff', 'cost_quality_tradeoff', 'inconclusive', 'regression_or_no_gain', 'insufficient_data']);

/** 韧性六项：id、标签、缺口建议（字段不命名为 key：JSON 中 `"key":"..."` 会命中脱敏的 key-value 规则）。 */
export const RESILIENCE_ITEMS = Object.freeze([
  Object.freeze({ id: 'hasAutoCompaction', label: '自动上下文压缩', gap: '开启自动上下文压缩，避免长会话超出上下文窗口' }),
  Object.freeze({ id: 'hasOnDemandRecall', label: '按需检索/召回', gap: '提供压缩后按需找回被摘要内容的机制（如会话摘要检索、记忆工具），否则压缩即永久丢失' }),
  Object.freeze({ id: 'hasSubagentIsolation', label: '子代理上下文隔离', gap: '把重型执行下沉到具备独立上下文的子代理，避免污染主会话' }),
  Object.freeze({ id: 'hasPermissionGate', label: '权限门禁', gap: '为 shell / 写文件等高风险工具配置权限审批或只读校验 hook' }),
  Object.freeze({ id: 'hasHookGuard', label: 'Hook 守卫', gap: '配置 SessionStart / PreToolUse 等生命周期 hook 做注入与守卫' }),
  Object.freeze({ id: 'hasRecovery', label: '故障恢复', gap: '提供中断续跑、失败重试或会话恢复机制' }),
]);

// ---------------------------------------------------------------------------
// 确定性 PRNG 与 bootstrap
// ---------------------------------------------------------------------------
/** mulberry32：32 位确定性 PRNG，返回 () => [0, 1) 浮点。 */
export function mulberry32(seed) {
  let a = (typeof seed === 'number' && Number.isFinite(seed) ? Math.floor(seed) : 0) | 0;
  return function next() {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 对 Δq 做 matchedCount 次重采样求均值的 bootstrap；返回未排序的均值数组。 */
function bootstrapMeans(deltas, seed, iterations) {
  const n = deltas.length;
  const rand = mulberry32(seed);
  const means = new Array(iterations);
  for (let it = 0; it < iterations; it += 1) {
    let total = 0;
    for (let k = 0; k < n; k += 1) total += deltas[Math.floor(rand() * n)];
    means[it] = total / n;
  }
  return means;
}

// ---------------------------------------------------------------------------
// 输入归一
// ---------------------------------------------------------------------------
const isFiniteNumber = (v) => typeof v === 'number' && Number.isFinite(v);

/** 整数参数归一：非有限 / 非整数 / 小于 min 时回退默认值（空串与纯空白视为未提供）。 */
function intOr(v, fallback, min = 1) {
  if (typeof v === 'string' && !v.trim()) return fallback;
  const n = typeof v === 'number' || typeof v === 'string' ? Number(v) : NaN;
  return Number.isInteger(n) && n >= min ? n : fallback;
}

function finiteOr(v, fallback) {
  const n = typeof v === 'number' || typeof v === 'string' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : fallback;
}

function cleanHome(v) {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

/** 归一化一侧输入为 Map<taskId, {taskId, score, accepted, cost}>；非法条目剔除并告警，重复 taskId 保留首次。 */
function normalizeItems(raw, side, counters, warnings) {
  const list = Array.isArray(raw) ? raw : raw && typeof raw === 'object' && Array.isArray(raw.tasks) ? raw.tasks : null;
  if (!list) throw new TypeError(`--${side} 必须是任务数组或 { tasks: [...] } 对象`);
  const map = new Map();
  list.forEach((item, i) => {
    const reject = (why) => {
      counters.invalid[side] += 1;
      warnings.push(`${side}[${i}] 已剔除：${why}`);
    };
    if (!item || typeof item !== 'object') { reject('非对象条目'); return; }
    const taskId = (typeof item.taskId === 'string' || typeof item.taskId === 'number') ? String(item.taskId).trim() : '';
    if (!taskId) { reject('缺少 taskId'); return; }
    if (!isFiniteNumber(item.score)) { reject('score 非有限数值'); return; }
    if (!isFiniteNumber(item.cost) || item.cost < 0) { reject('cost 缺失、非有限或为负数'); return; }
    if (map.has(taskId)) {
      counters.duplicates[side] += 1;
      warnings.push(`${side} 存在重复 taskId "${taskId}"，保留首次出现的条目`);
      return;
    }
    map.set(taskId, { taskId, score: item.score, accepted: typeof item.accepted === 'boolean' ? item.accepted : item.score >= 1, cost: item.cost });
  });
  return map;
}

// ---------------------------------------------------------------------------
// 非劣效门禁
// ---------------------------------------------------------------------------
/**
 * 变更门禁评估（Spec §4.5）。
 * @param {Array<{taskId: string, score: number, accepted?: boolean, cost: number}>|{tasks: Array}} baseline
 * @param {Array<{taskId: string, score: number, accepted?: boolean, cost: number}>|{tasks: Array}} candidate
 * @param {{seed?: number, iterations?: number, epsilon?: number}} [opts]
 */
export function evaluateChangeGate(baseline, candidate, opts = {}) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const seed = intOr(o.seed, DEFAULTS.seed, 0); // seed 允许 0（合法的 mulberry32 种子）
  const iterations = intOr(o.iterations, DEFAULTS.iterations, 1);
  const epsilon = finiteOr(o.epsilon, DEFAULTS.epsilon);
  const warnings = [];
  const counters = { invalid: { baseline: 0, candidate: 0 }, duplicates: { baseline: 0, candidate: 0 } };
  const b = normalizeItems(baseline, 'baseline', counters, warnings);
  const c = normalizeItems(candidate, 'candidate', counters, warnings);

  const matchedIds = [...b.keys()].filter((id) => c.has(id)).sort();
  const unmatchedBaselineTaskIds = [...b.keys()].filter((id) => !c.has(id)).sort();
  const unmatchedCandidateTaskIds = [...c.keys()].filter((id) => !b.has(id)).sort();
  const matchedCount = matchedIds.length;

  const tasks = matchedIds.map((id) => {
    const x = b.get(id);
    const y = c.get(id);
    return { taskId: id, scoreBaseline: x.score, scoreCandidate: y.score, deltaQ: y.score - x.score, acceptedBaseline: x.accepted, acceptedCandidate: y.accepted, costBaseline: x.cost, costCandidate: y.cost };
  });
  const W0 = tasks.reduce((s, t) => s + (t.acceptedBaseline ? 1 : 0), 0);
  const W1 = tasks.reduce((s, t) => s + (t.acceptedCandidate ? 1 : 0), 0);
  const C0 = tasks.reduce((s, t) => s + t.costBaseline, 0);
  const C1 = tasks.reduce((s, t) => s + t.costCandidate, 0);
  const eta0 = C0 > 0 ? W0 / C0 : null;
  const eta1 = C1 > 0 ? W1 / C1 : null;
  const gainRatio = eta0 !== null && eta0 > 0 && eta1 !== null ? eta1 / eta0 : null;

  // 极大有限输入（±1e308）会使 deltaQ / 成本总和 / bootstrap 均值溢出为 ±Infinity：
  // 一旦出现非有限值，归一化为 null、降级为 insufficient_data，绝不让 Infinity / NaN 进入返回对象
  const overflowFields = [];
  const noteOverflow = (name, v) => {
    if (typeof v === 'number' && !Number.isFinite(v)) overflowFields.push(name);
    return v;
  };
  for (const t of tasks) noteOverflow(`deltaQ(${t.taskId})`, t.deltaQ);
  noteOverflow('totals.baseline.C', C0);
  noteOverflow('totals.candidate.C', C1);
  noteOverflow('totals.baseline.eta', eta0);
  noteOverflow('totals.candidate.eta', eta1);
  noteOverflow('gainRatio', gainRatio);

  let means = null;
  let l = null;
  let u = null;
  let qualityDelta = null;
  if (matchedCount > 0) {
    // 确定性 bootstrap：mulberry32(seed) 重采样 matchedCount 次求均值，排序后分位数 sorted[Math.floor(q * (n - 1))]
    const deltas = tasks.map((t) => t.deltaQ);
    means = bootstrapMeans(deltas, seed, iterations).sort((x, y) => x - y);
    l = means[Math.floor(DEFAULTS.lowerQ * (means.length - 1))];
    u = means[Math.floor(DEFAULTS.upperQ * (means.length - 1))];
    qualityDelta = { mean: deltas.reduce((s, d) => s + d, 0) / deltas.length, min: Math.min(...deltas), max: Math.max(...deltas), sampleCount: deltas.length };
    noteOverflow('bootstrap.lower', l);
    noteOverflow('bootstrap.upper', u);
    noteOverflow('qualityDelta.mean', qualityDelta.mean);
    noteOverflow('qualityDelta.min', qualityDelta.min);
    noteOverflow('qualityDelta.max', qualityDelta.max);
  }
  const fin = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  if (overflowFields.length) {
    warnings.push(`数值溢出：${overflowFields.join('、')} 不是有限数值（Infinity / NaN），已归一化为 null，裁决降级为 insufficient_data`);
  }

  const base = {
    schema: 'harness-eval/change-gate/1',
    generatedBy: 'change-gate-eval.mjs',
    dimension: 5,
    seed,
    iterations,
    epsilon,
    matchedCount,
    unmatchedBaselineCount: unmatchedBaselineTaskIds.length,
    unmatchedCandidateCount: unmatchedCandidateTaskIds.length,
    unmatchedBaselineTaskIds,
    unmatchedCandidateTaskIds,
    invalidBaselineItems: counters.invalid.baseline,
    invalidCandidateItems: counters.invalid.candidate,
    duplicateBaselineTaskIds: counters.duplicates.baseline,
    duplicateCandidateTaskIds: counters.duplicates.candidate,
    totals: { baseline: { W: W0, C: fin(C0), eta: fin(eta0) }, candidate: { W: W1, C: fin(C1), eta: fin(eta1) } },
    gainRatio: fin(gainRatio),
    tasks: tasks.map((t) => ({ ...t, deltaQ: fin(t.deltaQ) })),
    warnings,
  };
  if (matchedCount === 0 || overflowFields.length) {
    return { ...base, verdict: 'insufficient_data', qualityDelta: null, ci95: null, bootstrap: null, decision: null };
  }

  // 严格有序 6 态判定表（无重叠，按顺序 if / else if）
  const costLower = C1 < C0;
  const costNotHigher = C1 <= C0;
  let verdict;
  let matchedRule;
  let rationale;
  if (l > 0 && costNotHigher) {
    matchedRule = 1; verdict = 'valid_optimization'; rationale = '质量显著提升（l > 0）且成本未增';
  } else if (l > -epsilon && l <= 0 && costLower) {
    matchedRule = 2; verdict = 'valid_optimization'; rationale = '通过非劣效门禁（l > -ε）且成本严格下降';
  } else if (l > 0 && !costNotHigher) {
    matchedRule = 3; verdict = 'quality_cost_tradeoff'; rationale = '质量显著提升但成本更高';
  } else if (u <= -epsilon && costLower) {
    matchedRule = 4; verdict = 'cost_quality_tradeoff'; rationale = '省成本但质量显著劣化（u <= -ε），绝不宣称优化';
  } else if (l <= -epsilon && u > -epsilon) {
    matchedRule = 5; verdict = 'inconclusive'; rationale = '置信区间跨越 -ε 边界，门禁未决';
  } else {
    matchedRule = 6; verdict = 'regression_or_no_gain'; rationale = '质量未提升且成本未降';
  }

  return {
    ...base,
    qualityDelta,
    bootstrap: { method: 'mulberry32-mean-bootstrap', resamples: iterations, quantile: 'sorted[Math.floor(q * (n - 1))]', lowerQ: DEFAULTS.lowerQ, upperQ: DEFAULTS.upperQ, lower: l, upper: u },
    ci95: [l, u],
    decision: { costLower, costNotHigher, matchedRule, verdict, rationale },
    verdict,
  };
}

// ---------------------------------------------------------------------------
// 静态韧性清单
// ---------------------------------------------------------------------------
/**
 * 韧性清单：输出 ConfigSnapshot.resilience 六项状态（true / false / 'unknown'）与缺口建议。
 * @param {{config?: object, harness?: string, homeDir?: string, home?: string}} [opts]
 */
export function auditResilienceChecklist(opts = {}) {
  const o = opts && typeof opts === 'object' ? opts : {};
  let config = o.config;
  if (!config || typeof config !== 'object') {
    const harness = o.harness;
    if (typeof harness !== 'string' || !harness) throw new TypeError('需要传入 config（ConfigSnapshot），或提供 harness 以读取配置快照');
    config = loadHarnessConfig(harness, { homeDir: cleanHome(o.homeDir ?? o.home) });
  }
  const base = createEmptyConfigSnapshot(typeof config.harness === 'string' ? config.harness : 'unknown').resilience;
  const resilience = { ...base, ...(config.resilience && typeof config.resilience === 'object' ? config.resilience : {}) };
  const warnings = [];
  const items = RESILIENCE_ITEMS.map(({ id, label, gap }) => {
    const raw = resilience[id];
    const status = typeof raw === 'boolean' ? raw : 'unknown';
    if (status === 'unknown') warnings.push(`${id} 未知（null）：适配器未能从配置判定，请人工核对`);
    return { id, label, status, gap: status === true ? null : gap };
  });
  const summary = {
    present: items.filter((i) => i.status === true).length,
    missing: items.filter((i) => i.status === false).length,
    unknown: items.filter((i) => i.status === 'unknown').length,
  };
  return redactDeep({
    schema: 'harness-eval/resilience-checklist/1',
    generatedBy: 'change-gate-eval.mjs',
    dimension: 5,
    harness: config.harness ?? o.harness ?? null,
    availability: config.availability ?? null,
    items,
    summary,
    gaps: items.filter((i) => i.gap !== null).map((i) => `${i.id}（${i.label}）：${i.gap}`),
    warnings,
  });
}

// ---------------------------------------------------------------------------
// Markdown 渲染与 CLI
// ---------------------------------------------------------------------------
const fmt = (v, digits = 4) => (v === null || v === undefined ? 'n/a' : typeof v === 'number' ? (Number.isInteger(v) ? String(v) : v.toFixed(digits)) : String(v));

function renderGate(g, lines) {
  lines.push(`- 裁决：**${g.verdict}**（规则 ${g.decision?.matchedRule ?? '-'}：${g.decision?.rationale ?? '配对任务为空，无法评估'}）`);
  lines.push(`- 配对：matched=${g.matchedCount}，unmatchedBaseline=${g.unmatchedBaselineCount}，unmatchedCandidate=${g.unmatchedCandidateCount}${g.unmatchedBaselineTaskIds.length ? `（baseline 侧：${g.unmatchedBaselineTaskIds.join(', ')}）` : ''}${g.unmatchedCandidateTaskIds.length ? `（candidate 侧：${g.unmatchedCandidateTaskIds.join(', ')}）` : ''}`);
  lines.push(`- 总量：W₀=${g.totals.baseline.W}，C₀=${g.totals.baseline.C}，η₀=${fmt(g.totals.baseline.eta)}；W₁=${g.totals.candidate.W}，C₁=${g.totals.candidate.C}，η₁=${fmt(g.totals.candidate.eta)}；增益比 G=${fmt(g.gainRatio)}`);
  if (g.ci95) {
    lines.push(`- 质量 Δq 均值=${fmt(g.qualityDelta.mean)}（min ${fmt(g.qualityDelta.min)}，max ${fmt(g.qualityDelta.max)}）；bootstrap 95% CI [l, u] = [${fmt(g.ci95[0])}, ${fmt(g.ci95[1])}]（seed=${g.seed}，iterations=${g.iterations}，ε=${g.epsilon}）`);
    lines.push(`- 判定输入：costLower=${g.decision.costLower}，costNotHigher=${g.decision.costNotHigher}`);
  }
  if (g.warnings.length) lines.push('', '### 提示', '', ...g.warnings.map((w) => `- ${w}`));
}

function renderResilience(name, r, lines) {
  lines.push('', `## 韧性清单：${name}`, '');
  lines.push(`- 可用性：${r.availability ?? 'n/a'}；present=${r.summary.present}，missing=${r.summary.missing}，unknown=${r.summary.unknown}`);
  lines.push('', '| 能力 | 状态 | 缺口建议 |', '|---|---|---|');
  for (const i of r.items) lines.push(`| ${i.label}（\`${i.id}\`） | ${i.status === 'unknown' ? 'unknown' : i.status ? 'present' : 'missing'} | ${i.gap ?? ''} |`);
  if (r.warnings.length) lines.push('', ...r.warnings.map((w) => `- ${w}`));
}

export function renderMarkdown(report) {
  const lines = [];
  const isGate = (x) => x && typeof x === 'object' && 'verdict' in x && 'totals' in x;
  if (report.gate && report.resilience) {
    lines.push('# 变更门禁评估 + 韧性清单（维度 5）', '', '## 门禁', '');
    renderGate(report.gate, lines);
    for (const [name, r] of Object.entries(report.resilience)) renderResilience(name, r, lines);
  } else if (isGate(report)) {
    lines.push('# 变更门禁评估（维度 5）', '');
    renderGate(report, lines);
  } else if (report.results) {
    lines.push('# 韧性清单（维度 5）');
    for (const [name, r] of Object.entries(report.results)) renderResilience(name, r, lines);
  } else if (report.items) {
    lines.push('# 韧性清单（维度 5）');
    renderResilience(report.harness ?? 'unknown', report, lines);
  } else {
    lines.push('# 变更门禁评估（维度 5）', '', '（无内容）');
  }
  return lines.join('\n');
}

function readJsonFile(path, label) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    throw new Error(`${label} 文件读取失败（${path}）：${err.message}`);
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`${label} 不是合法 JSON（${path}）：${err.message}`);
  }
}

/**
 * CLI：
 *   --baseline <json> --candidate <json> [--seed N] [--iterations N] [--epsilon x]   → 门禁评估
 *   --harness <name|all> [--home <dir>]                                              → 韧性清单
 *   两者同时给出 → { gate, resilience }；--json（默认）/ --markdown
 * @returns {number} 退出码：0 成功；2 用法 / 文件 / 加载错误
 */
export function runCli(argv = process.argv.slice(2), io = { stdout: process.stdout, stderr: process.stderr }) {
  let args;
  try {
    args = parseCommonCliArgs(argv);
  } catch (err) {
    io.stderr.write(`参数错误: ${err.message}\n`);
    return 2;
  }
  const extra = args.extra ?? {};
  const pick = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const baselinePath = pick(extra.baseline);
  const candidatePath = pick(extra.candidate);
  const usage = '用法：change-gate-eval.mjs --baseline <json> --candidate <json> [--seed N --iterations N --epsilon x] 和/或 --harness <name|all> [--home <dir>] [--json|--markdown]';
  if ((baselinePath === null) !== (candidatePath === null)) {
    io.stderr.write('--baseline 与 --candidate 必须同时提供\n');
    return 2;
  }
  const harnesses = args.harness;
  if (baselinePath === null && harnesses.length === 0) {
    io.stderr.write(`${usage}\n`);
    return 2;
  }
  try {
    let gate = null;
    if (baselinePath !== null) {
      gate = evaluateChangeGate(readJsonFile(baselinePath, '--baseline'), readJsonFile(candidatePath, '--candidate'), {
        seed: extra.seed, iterations: extra.iterations, epsilon: extra.epsilon,
      });
    }
    let resilience = null;
    if (harnesses.length) {
      resilience = {};
      for (const h of harnesses) resilience[h] = auditResilienceChecklist({ harness: h, homeDir: cleanHome(args.home) });
    }
    let out;
    if (gate && resilience) out = { schema: 'harness-eval/change-gate-eval/report/1', generatedBy: 'change-gate-eval.mjs', dimension: 5, gate, resilience };
    else if (gate) out = gate;
    else out = { schema: 'harness-eval/resilience-checklist/report/1', generatedBy: 'change-gate-eval.mjs', dimension: 5, results: resilience };
    emitReport(out, args.format, io, renderMarkdown);
    return 0;
  } catch (err) {
    io.stderr.write(`change-gate-eval 失败: ${err.message}\n`);
    return 2;
  }
}

if (isMainModule(import.meta.url, process.argv[1])) {
  process.exitCode = runCli();
}
