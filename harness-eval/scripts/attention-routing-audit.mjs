// 维度 4：注意力与路由审计（harness-evaluator Spec §4.4，论文 §4.2 式 (14)）。
// 产出：45 点注意力折算网格（νr × νw × r̄）、compareAttention45Grid 方向稳健性、非对称模型路由诊断。
// IR 推导：readTokens / writeTokens / recapTokens / switches；recapTokens 中“多会话间状态回顾”在 IR 中不可观测，
//       按 B1 裁定记 0 并显式标注来源（multiSessionRecapSource = 'unobservable'），即为保守下界。
// 零外部依赖；所有输出经 redactDeep；仅作为入口（含软链调用）时执行 CLI（--json 默认 / --markdown）。

import { SUPPORTED_HARNESSES, isMainModule, parseCommonCliArgs, redactDeep, toCount } from './lib/ir.mjs';
import { emitReport, isReadOnlyToolTurn, resolveSessionInputs } from './trajectory-efficiency-audit.mjs';

/** 网格：νr ∈ {200,300,500} tok/min × νw ∈ {20,30,60} tok/min × r̄ ∈ {0,5,15,30,60} s，共 45 点（主算例 A：300/30/5s）。 */
export const ATTENTION_GRID = Object.freeze(
  [200, 300, 500].flatMap((nuRead) => [20, 30, 60].flatMap((nuWrite) => [0, 5, 15, 30, 60].map((rBarSeconds) => Object.freeze({ nuRead, nuWrite, rBarSeconds })))),
);
export const MAIN_CASE = Object.freeze({ nuRead: 300, nuWrite: 30, rBarSeconds: 5 });
/** 每个子会话的汇总文本折算上限（tok）。 */
export const SUBAGENT_RECAP_CAP_TOKENS = 1600;
/** 角色反转判定阈值：子代理强模型占全量执行 Token 的比例。 */
export const ROLE_REVERSAL_THRESHOLD = 0.85;

const nonNeg = (v) => {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

/** 字符数 → 估算 Token（ASCII 0.25 tok/字符，向上取整），与 ir.estimateTokens('x'.repeat(n)) 完全一致。 */
export function charsToEstimatedTokens(chars) {
  const n = toCount(chars) ?? 0;
  return n > 0 ? Math.ceil(n / 4) : 0;
}

const turnsOf = (session) => (session && Array.isArray(session.turns) ? session.turns : []);
/** 主会话：无父会话且非子代理角色（纵深防御：parentSessionId 为 null 但 agentRole 为 subagent 时仍归为子会话）。 */
const isMainSession = (s) => (s.parentSessionId === null || s.parentSessionId === undefined) && s.agentRole !== 'subagent';
const isFiniteNumber = (v) => typeof v === 'number' && Number.isFinite(v);
const fmt = (v, digits = 2) => (v === null || v === undefined ? 'n/a' : typeof v === 'number' ? (Number.isInteger(v) ? String(v) : v.toFixed(digits)) : String(v));

function cleanHome(v) {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

// ---------------------------------------------------------------------------
// 45 点注意力折算
// ---------------------------------------------------------------------------
/**
 * 单点折算：A_read = readTokens/νr，A_write = writeTokens/νw，A_recap = recapTokens/νr + switches·r̄/60；
 * A = A_read + A_write + A_recap；γ = A > 0 ? 1 − A_recap/A : null。
 */
export function computeAttentionPoint(metrics, nuRead, nuWrite, rBarSeconds) {
  const m = metrics && typeof metrics === 'object' ? metrics : {};
  const nr = nonNeg(nuRead);
  const nw = nonNeg(nuWrite);
  if (nr <= 0 || nw <= 0) throw new RangeError('νr 与 νw 必须为正数');
  const readTokens = nonNeg(m.readTokens);
  const writeTokens = nonNeg(m.writeTokens);
  const recapTokens = nonNeg(m.recapTokens);
  const switches = nonNeg(m.switches);
  const r = nonNeg(rBarSeconds);
  const aRead = readTokens / nr;
  const aWrite = writeTokens / nw;
  const aRecap = recapTokens / nr + switches * (r / 60);
  const a = aRead + aWrite + aRecap;
  return { nuRead: nr, nuWrite: nw, rBarSeconds: r, aRead, aWrite, aRecap, a, gamma: a > 0 ? 1 - aRecap / a : null };
}

/** 在全部 45 点上折算，并给出主算例 A（300/30/5s）与 min/max。 */
export function computeAttention45Grid(metrics) {
  const m = metrics && typeof metrics === 'object' ? metrics : {};
  const inputs = { readTokens: nonNeg(m.readTokens), writeTokens: nonNeg(m.writeTokens), recapTokens: nonNeg(m.recapTokens), switches: nonNeg(m.switches) };
  const points = ATTENTION_GRID.map((g) => computeAttentionPoint(inputs, g.nuRead, g.nuWrite, g.rBarSeconds));
  const mainCase = points.find((p) => p.nuRead === MAIN_CASE.nuRead && p.nuWrite === MAIN_CASE.nuWrite && p.rBarSeconds === MAIN_CASE.rBarSeconds);
  const as = points.map((p) => p.a);
  return { inputs, points, mainCase, minA: Math.min(...as), maxA: Math.max(...as) };
}

function toGrid(x) {
  return x && typeof x === 'object' && Array.isArray(x.points) && x.points.length === ATTENTION_GRID.length
    ? x
    : computeAttention45Grid(x);
}

/**
 * 对照：45 点 ratio = cand.A / ctrl.A。ctrl.A > 0 且全部 45 点 ratio < 1 → directionallyRobust = true；
 * 任一点 ctrl.A === 0（无法计算 ratio）→ null（incomparable）。
 * 接受 metrics 对象或 computeAttention45Grid 的输出。
 */
export function compareAttention45Grid(baseline, candidate) {
  const b = toGrid(baseline);
  const c = toGrid(candidate);
  const ratios = b.points.map((bp, i) => {
    const cp = c.points[i];
    return {
      nuRead: bp.nuRead,
      nuWrite: bp.nuWrite,
      rBarSeconds: bp.rBarSeconds,
      baselineA: bp.a,
      candidateA: cp.a,
      ratio: bp.a > 0 ? cp.a / bp.a : null,
    };
  });
  const valid = ratios.filter((x) => x.ratio !== null);
  const zeroBaselinePoints = ratios.length - valid.length;
  const minRatio = valid.length ? Math.min(...valid.map((x) => x.ratio)) : null;
  const maxRatio = valid.length ? Math.max(...valid.map((x) => x.ratio)) : null;
  const allBelowOne = zeroBaselinePoints > 0 ? null : valid.every((x) => x.ratio < 1);
  const directionallyRobust = allBelowOne === null ? null : allBelowOne === true;
  const crossesOne = minRatio !== null && minRatio < 1 && maxRatio > 1;
  const verdict = directionallyRobust === null ? 'incomparable' : directionallyRobust ? 'directionally_robust' : crossesOne ? 'mixed' : 'not_robust';
  return { comparedPoints: ratios.length, ratios, minRatio, maxRatio, allBelowOne, directionallyRobust, zeroBaselinePoints, crossesOne, verdict };
}

// ---------------------------------------------------------------------------
// IR 推导与非对称路由诊断
// ---------------------------------------------------------------------------
const turnTokens = (t) => (toCount(t?.inputTokens) ?? 0) + (toCount(t?.outputTokens) ?? 0);
const sessionModelOf = (s, t) => (typeof t?.model === 'string' && t.model ? t.model : typeof s.model === 'string' && s.model ? s.model : 'unknown');
const countChanges = (seq) => {
  let n = 0;
  for (let i = 1; i < seq.length; i += 1) if (seq[i].sessionId !== seq[i - 1].sessionId) n += 1;
  return n;
};

/** `--strong-models a,b`（字符串或数组）→ 小写去空白非空列表；未传 / 空串 / 裸旗标 → null（不猜测）。 */
export function parseStrongModels(v) {
  if (typeof v === 'string') {
    const list = v.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    return list.length ? list : null;
  }
  if (Array.isArray(v)) {
    const list = v.map((s) => String(s ?? '').trim().toLowerCase()).filter(Boolean);
    return list.length ? list : null;
  }
  return null;
}

/**
 * 注意力与路由审计。
 * @param {{
 *   sessions?: object[], harness?: string, homeDir?: string, home?: string, days?: number, maxSessions?: number, sinceMs?: number,
 *   strongModels?: string|string[]|null,
 * }} [opts]
 */
export function auditAttentionRouting(opts = {}) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const { sessions, harness } = resolveSessionInputs(o);
  const list = (Array.isArray(sessions) ? sessions : []).filter((s) => s && typeof s === 'object');
  const main = list.filter(isMainSession);
  const sub = list.filter((s) => !isMainSession(s));
  const warnings = [];

  // readTokens：所有主会话 assistantVisibleChars 估算之和
  let readTokens = 0;
  // writeTokens：主会话中除首条用户消息外的后续 userWriteChars 估算之和
  let writeTokens = 0;
  let firstUserMessageTokens = 0;
  for (const s of main) {
    for (const t of turnsOf(s)) readTokens += charsToEstimatedTokens(t?.assistantVisibleChars);
    let skippedFirst = false;
    for (const t of turnsOf(s)) {
      const w = charsToEstimatedTokens(t?.userWriteChars);
      if (!skippedFirst && w > 0) { skippedFirst = true; firstUserMessageTokens += w; continue; }
      writeTokens += w;
    }
  }

  // recapTokens：子会话末轮（最后一个有可见文本的轮）assistantVisibleChars 估算，每子会话上限 1600 tok；多会话间状态回顾不可观测 → 0
  let subagentRecapTokens = 0;
  let subagentRecapCappedCount = 0;
  for (const s of sub) {
    const turns = turnsOf(s);
    let last = null;
    for (const t of turns) if (charsToEstimatedTokens(t?.assistantVisibleChars) > 0) last = t;
    if (!last && turns.length) last = turns[turns.length - 1];
    const est = charsToEstimatedTokens(last?.assistantVisibleChars);
    if (est > SUBAGENT_RECAP_CAP_TOKENS) subagentRecapCappedCount += 1;
    subagentRecapTokens += Math.min(est, SUBAGENT_RECAP_CAP_TOKENS);
  }
  const multiSessionRecapTokens = 0;
  const recapTokens = subagentRecapTokens + multiSessionRecapTokens;

  // switches：按时间排序后主会话 sessionId 变化次数 + 子会话介入次数（窗口内有 >= 1 轮的子会话数）
  const dated = [];
  let undatedTurns = 0;
  list.forEach((s, si) => {
    const subFlag = !isMainSession(s);
    turnsOf(s).forEach((t, ti) => {
      if (isFiniteNumber(t?.at)) dated.push({ at: t.at, si, ti, sessionId: s.sessionId ?? null, sub: subFlag });
      else undatedTurns += 1;
    });
  });
  dated.sort((x, y) => x.at - y.at || x.si - y.si || x.ti - y.ti);
  const mainSessionSwitches = countChanges(dated.filter((d) => !d.sub));
  const subagentInterventions = new Set(dated.filter((d) => d.sub).map((d) => d.sessionId)).size;
  const switches = mainSessionSwitches + subagentInterventions;
  if (undatedTurns > 0) warnings.push(`${undatedTurns} 轮缺少时间戳（at），未参与会话切换次数统计`);

  // 父子 Token 占比与按模型名聚合
  let parentTokens = 0;
  let childTokens = 0;
  const byModel = new Map();
  const mainByModel = new Map();
  const noteModel = (map, m, tk) => map.set(m, (map.get(m) ?? 0) + tk);
  for (const s of list) {
    const subFlag = !isMainSession(s);
    for (const t of turnsOf(s)) {
      const tk = turnTokens(t);
      if (subFlag) childTokens += tk; else parentTokens += tk;
      const m = sessionModelOf(s, t);
      const e = byModel.get(m) ?? { model: m, tokens: 0, sessions: new Set() };
      e.tokens += tk;
      e.sessions.add(s.sessionId ?? null);
      byModel.set(m, e);
      if (!subFlag) noteModel(mainByModel, m, tk);
    }
  }
  const totalTokens = parentTokens + childTokens;
  const tokenShare = {
    parentTokens,
    childTokens,
    totalTokens,
    parentShare: totalTokens > 0 ? parentTokens / totalTokens : null,
    childShare: totalTokens > 0 ? childTokens / totalTokens : null,
  };
  const modelTokenDistribution = [...byModel.values()]
    .map((e) => ({ model: e.model, tokens: e.tokens, sessions: e.sessions.size, share: totalTokens > 0 ? e.tokens / totalTokens : null }))
    .sort((a, b) => b.tokens - a.tokens || a.model.localeCompare(b.model));

  // 只读轮审批/打断噪音比（主会话；会话首轮的用户输入是任务本身，不计为打断）
  let readOnlyTurns = 0;
  let approvalTurns = 0;
  let interruptedTurns = 0;
  let noisyTurns = 0;
  for (const s of main) {
    turnsOf(s).forEach((t, pos) => {
      if (!isReadOnlyToolTurn(t)) return;
      readOnlyTurns += 1;
      const approval = t.hadApprovalOrAsk === true;
      const interrupted = pos > 0 && (toCount(t.userWriteChars) ?? 0) > 0;
      if (approval) approvalTurns += 1;
      if (interrupted) interruptedTurns += 1;
      if (approval || interrupted) noisyTurns += 1;
    });
  }
  const readOnlyNoise = { readOnlyTurns, approvalTurns, interruptedTurns, noisyTurns, noiseRatio: readOnlyTurns > 0 ? noisyTurns / readOnlyTurns : null };

  // 非对称路由：仅当显式传入 strongModels 时判定 roleReversalDetected
  const strongModels = parseStrongModels(o.strongModels);
  const strongSet = strongModels ? new Set(strongModels) : null;
  const isStrong = (model) => {
    const lm = String(model ?? '').toLowerCase();
    return [...strongSet].some((s) => lm === s || lm.includes(s));
  };
  let executionTokens = 0;
  let strongExecutionTokens = 0;
  for (const s of sub) {
    for (const t of turnsOf(s)) {
      const tk = turnTokens(t);
      executionTokens += tk;
      if (strongSet && isStrong(sessionModelOf(s, t))) strongExecutionTokens += tk;
    }
  }
  const coordEntry = [...mainByModel.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0] ?? null;
  const coordinatorModel = coordEntry ? coordEntry[0] : null;
  const strongExecutionShare = strongSet && executionTokens > 0 ? strongExecutionTokens / executionTokens : null;
  const coordinatorIsStrong = strongSet && coordinatorModel !== null ? isStrong(coordinatorModel) : null;
  const roleReversalDetected = strongSet
    ? strongExecutionShare !== null && strongExecutionShare > ROLE_REVERSAL_THRESHOLD && coordinatorIsStrong === false
    : null;
  const pattern = !strongSet ? 'not_assessed' : roleReversalDetected ? 'role_reversal_antipattern' : 'no_role_reversal';
  if (o.strongModels !== undefined && o.strongModels !== null && !strongSet) {
    warnings.push('--strong-models 为空或缺少取值，已忽略：roleReversalDetected 保持 null（不猜测模型 ID）');
  }

  const alerts = [];
  if (roleReversalDetected === true) {
    alerts.push({
      severity: 'high',
      code: 'role_reversal_antipattern',
      message: `弱协调 + 强执行：子代理强模型占全量执行 Token ${(strongExecutionShare * 100).toFixed(1)}%（> ${ROLE_REVERSAL_THRESHOLD * 100}%），而协调器模型 "${coordinatorModel}" 不在强模型集合中；建议反转：强模型协调、弱模型执行`,
    });
  }
  if (readOnlyNoise.noiseRatio !== null && readOnlyNoise.noiseRatio > 0.5) {
    alerts.push({ severity: 'medium', code: 'read_only_approval_noise', message: `主会话只读轮中 ${(readOnlyNoise.noiseRatio * 100).toFixed(1)}% 伴随审批/提问或用户打断（${readOnlyNoise.noisyTurns}/${readOnlyNoise.readOnlyTurns}），建议为只读工具放行权限以降低噪音` });
  }

  const grid = computeAttention45Grid({ readTokens, writeTokens, recapTokens, switches });

  return redactDeep({
    schema: 'harness-eval/attention-routing/1',
    generatedBy: 'attention-routing-audit.mjs',
    dimension: 4,
    harness,
    sessionCount: list.length,
    mainSessionCount: main.length,
    subagentSessionCount: sub.length,
    inputs: {
      readTokens,
      writeTokens,
      firstUserMessageTokens,
      subagentRecapTokens,
      subagentRecapCappedCount,
      multiSessionRecapTokens,
      multiSessionRecapSource: 'unobservable',
      recapTokens,
      recapBoundary: 'conservative_lower_bound',
      mainSessionSwitches,
      subagentInterventions,
      switches,
      undatedTurns,
    },
    grid,
    routing: {
      tokenShare,
      modelTokenDistribution,
      coordinatorModel,
      readOnlyNoise,
      strongModels,
      executionTokens,
      strongExecutionTokens,
      strongExecutionShare,
      coordinatorIsStrong,
      roleReversalThreshold: ROLE_REVERSAL_THRESHOLD,
      roleReversalDetected,
      pattern,
    },
    alerts,
    warnings,
  });
}

// ---------------------------------------------------------------------------
// Markdown 渲染与 CLI
// ---------------------------------------------------------------------------
const nuReads = [200, 300, 500];
const nuWrites = [20, 30, 60];
const rBars = [0, 5, 15, 30, 60];

function renderGridTable(grid) {
  const lines = ['| A（分钟） νr/νw | ' + rBars.map((r) => `r̄=${r}s`).join(' | ') + ' |', '|---|' + rBars.map(() => '---:').join('|') + '|'];
  for (const nuRead of nuReads) {
    for (const nuWrite of nuWrites) {
      const cells = rBars.map((rBarSeconds) => {
        const p = grid.points.find((x) => x.nuRead === nuRead && x.nuWrite === nuWrite && x.rBarSeconds === rBarSeconds);
        return p ? p.a.toFixed(2) : 'n/a';
      });
      lines.push(`| ${nuRead}/${nuWrite} | ${cells.join(' | ')} |`);
    }
  }
  return lines;
}

export function renderMarkdown(report) {
  const lines = ['# 注意力与路由审计（维度 4）', ''];
  lines.push(`- 窗口：最近 ${report.window.days} 天，最多 ${report.window.maxSessions} 个会话`);
  lines.push(`- 强模型集合：${report.strongModelsProvided ? '已显式传入（--strong-models）' : '未传入 → roleReversalDetected = null（不猜测模型 ID）'}`);
  const entries = Object.entries(report.results ?? {});
  if (!entries.length) lines.push('', '（未选择任何 harness）');
  for (const [name, r] of entries) {
    const i = r.inputs;
    lines.push('', `## ${name}`, '');
    lines.push(`- 会话数：${r.sessionCount}（主会话 ${r.mainSessionCount}，子会话 ${r.subagentSessionCount}）`);
    lines.push(`- IR 推导：readTokens=${i.readTokens}，writeTokens=${i.writeTokens}（首条用户消息 ${i.firstUserMessageTokens} 已排除），recapTokens=${i.recapTokens}（子会话 ${i.subagentRecapTokens}，触顶 ${i.subagentRecapCappedCount}；多会话 ${i.multiSessionRecapTokens}，来源 \`${i.multiSessionRecapSource}\` → 保守下界），switches=${i.switches}（主会话切换 ${i.mainSessionSwitches} + 子会话介入 ${i.subagentInterventions}${i.undatedTurns ? `，${i.undatedTurns} 轮无时间戳未计` : ''}）`);
    const m = r.grid.mainCase;
    lines.push(`- 主算例 A（300/30/5s）：A_read=${fmt(m.aRead)}，A_write=${fmt(m.aWrite)}，A_recap=${fmt(m.aRecap)}，A=${fmt(m.a)} 分钟，γ=${fmt(m.gamma, 4)}`);
    lines.push(`- 45 点范围：min A=${fmt(r.grid.minA)}，max A=${fmt(r.grid.maxA)}`);
    lines.push('', '### 45 点网格', '', ...renderGridTable(r.grid));
    const ts = r.routing.tokenShare;
    lines.push('', '### 非对称路由', '');
    lines.push(`- 父/子会话 Token 占比：${(ts.parentShare === null ? 'n/a' : (ts.parentShare * 100).toFixed(1) + '%')} / ${(ts.childShare === null ? 'n/a' : (ts.childShare * 100).toFixed(1) + '%')}（父 ${ts.parentTokens}，子 ${ts.childTokens}）`);
    if (r.routing.modelTokenDistribution.length) {
      lines.push('', '| 模型 | Token | 占比 | 会话数 |', '|---|---:|---:|---:|');
      for (const md of r.routing.modelTokenDistribution) lines.push(`| ${md.model} | ${md.tokens} | ${md.share === null ? 'n/a' : (md.share * 100).toFixed(1) + '%'} | ${md.sessions} |`);
    }
    const n = r.routing.readOnlyNoise;
    lines.push(`- 只读轮审批/打断噪音比：${n.noiseRatio === null ? 'n/a' : (n.noiseRatio * 100).toFixed(1) + '%'}（只读轮 ${n.readOnlyTurns}，审批 ${n.approvalTurns}，打断 ${n.interruptedTurns}）`);
    lines.push(`- 角色反转：roleReversalDetected=${r.routing.roleReversalDetected}（pattern=${r.routing.pattern}；协调器 ${r.routing.coordinatorModel ?? 'n/a'}，强执行占比 ${r.routing.strongExecutionShare === null ? 'n/a' : (r.routing.strongExecutionShare * 100).toFixed(1) + '%'}，阈值 ${r.routing.roleReversalThreshold * 100}%）`);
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

/**
 * CLI：--harness <name|all>（默认 all）--home <dir> --days N --max-sessions N --strong-models <csv> [--json|--markdown]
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
  const strongModels = typeof args.extra['strong-models'] === 'string' ? args.extra['strong-models'] : undefined;
  try {
    const results = {};
    for (const h of harnesses) {
      results[h] = auditAttentionRouting({ harness: h, homeDir, days: args.days, maxSessions: args.maxSessions, strongModels });
    }
    emitReport({
      schema: 'harness-eval/attention-routing/report/1',
      generatedBy: 'attention-routing-audit.mjs',
      dimension: 4,
      window: { days: args.days, maxSessions: args.maxSessions },
      strongModelsProvided: typeof strongModels === 'string',
      results,
    }, args.format, io, renderMarkdown);
    return 0;
  } catch (err) {
    io.stderr.write(`attention-routing-audit 失败: ${err.message}\n`);
    return 2;
  }
}

if (isMainModule(import.meta.url, process.argv[1])) {
  process.exitCode = runCli();
}
