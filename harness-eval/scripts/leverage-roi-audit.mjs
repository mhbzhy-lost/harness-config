// harness-eval/scripts/leverage-roi-audit.mjs
// 维度 2：能力持有成本 / ROI 审计。对 Skills / MCP Servers 计算 30 天半衰期复用得分与"达到盈亏平衡所需的每次调用净节省 Token"，
// 对 Rules / Instructions / Hooks 显式标为 not_applicable（仅报告静态前缀税 h_c 与预算合规状态），
// 并对 MCP（> 64 工具或 > 27,500 Token）、Skill 目录（> min(2%·contextWindow, 5000)）、Hooks（> 64 个或单超时 > 10s）触发红线告警。
// 零外部依赖，仅使用 Node.js >= 22 内置模块。
//
// 反事实诚实边界：MCP Schema Token 大小不在 IR 中，仅在提供 --mcp-inventory 时判定，否则为 null / unknown；
// 逐技能调用遥测来自 IR 的 skillInvocations，宿主未提供时附 caveat，不得据 unused_dead_weight 直接卸载。
// 全部输出在序列化前统一经 redactDeep 脱敏；任何指标都不得产生 NaN / Infinity。

import { basename } from 'node:path';

import {
  redactDeep, isMainModule, readJsonSafe, statSafe, toCount, toMillis, parseCommonCliArgs, SUPPORTED_HARNESSES,
} from './lib/ir.mjs';
import { detectHarnesses, loadHarnessConfig, loadHarnessSessions } from './lib/adapters/index.mjs';

export const TOOL_NAME = 'leverage-roi-audit';
/** 缓存写放大系数 α_c 默认值（可经 --cache-weight 覆盖，取值 [0, 1]）。 */
export const DEFAULT_CACHE_WEIGHT = 0.2;
/** 低复用判定：调用次数 n_c 低于该值，或盈亏平衡所需净节省超过 LOW_REUSE_MAX_BREAK_EVEN_TOKENS。 */
export const LOW_REUSE_MIN_COUNT = 3;
export const LOW_REUSE_MAX_BREAK_EVEN_TOKENS = 5000;
/** 预算红线。 */
export const MCP_MAX_TOOLS = 64;
export const MCP_MAX_SCHEMA_TOKENS = 27500;
export const SKILL_DIR_WINDOW_FRACTION = 0.02;
export const SKILL_DIR_MAX_TOKENS = 5000;
export const HOOKS_MAX_COUNT = 64;
export const HOOK_MAX_TIMEOUT_MS = 10000;
/** 上下文窗口默认值（可经 --context-window 覆盖）；仅用于 Skill 目录预算与占比展示。 */
export const DEFAULT_CONTEXT_WINDOW = 200000;
export const DEFAULT_HALF_LIFE_DAYS = 30;
export const BREAK_EVEN_STATUSES = Object.freeze(['active', 'low_reuse', 'unused_dead_weight', 'no_traffic']);
export const ALERT_CODES = Object.freeze([
  'MCP_TOOLS_OVER_LIMIT', 'MCP_SCHEMA_TOKENS_OVER_LIMIT', 'SKILL_DIR_TOKENS_OVER_LIMIT', 'HOOKS_COUNT_OVER_LIMIT', 'HOOK_TIMEOUT_OVER_LIMIT',
]);
const DAY_MS = 86_400_000;
const SKILL_LOADER_NAME_RE = /^(?:skill|skills|load[_-]?skill|use[_-]?skill|read[_-]?skill|invoke[_-]?skill|open[_-]?skill|skill[_-]?tool|run[_-]?skill)$/i;

// ---------------------------------------------------------------------------
// 基础辅助
// ---------------------------------------------------------------------------
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const sum = (xs) => xs.reduce((a, b) => a + b, 0);
const round = (x, n = 4) => { const f = 10 ** n; return Math.round(x * f) / f; };
const normName = (s) => String(s ?? '').trim().toLowerCase();
/** MCP 服务名归一键：连字符与下划线等价（如配置 `deepseek-search` 与工具名 `mcp__deepseek_search__web_search`）。 */
const normMcpName = (s) => normName(s).replace(/[-_]+/g, '_');

function toFinite(v) {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
}
function nonNegInt(v) {
  const n = toFinite(v);
  return n !== null && n > 0 ? Math.floor(n) : 0;
}
function nonNegNumOrNull(v) {
  const n = toFinite(v);
  return n !== null && n >= 0 ? n : null;
}
function positiveInt(v, fallback) {
  const n = nonNegNumOrNull(v);
  return n !== null && n >= 1 ? Math.floor(n) : fallback;
}

export function clampCacheWeight(v, fallback = DEFAULT_CACHE_WEIGHT) {
  const n = toFinite(v);
  return n === null ? fallback : Math.min(1, Math.max(0, n));
}

/** 解析 harness 列表（字符串 / 数组 / all），按固定顺序去重；未知值抛错。 */
export function resolveHarnessList(input) {
  const items = Array.isArray(input) ? input : typeof input === 'string' ? input.split(',') : [];
  const set = new Set();
  for (const raw of items) {
    const k = String(raw).trim().toLowerCase();
    if (!k) continue;
    if (k === 'all') { for (const s of SUPPORTED_HARNESSES) set.add(s); continue; }
    if (!SUPPORTED_HARNESSES.includes(k)) throw new Error(`不支持的 harness: ${k}（可选 ${SUPPORTED_HARNESSES.join(' | ')} | all）`);
    set.add(k);
  }
  return SUPPORTED_HARNESSES.filter((h) => set.size === 0 || set.has(h));
}

// ---------------------------------------------------------------------------
// 纯函数：盈亏平衡与半衰期
// ---------------------------------------------------------------------------
/**
 * 盈亏平衡判定：reuseRate = n_c / N_P；minBreakEvenSavingsTokens = (α_c · h_c) / reuseRate。
 * - N_P = 0 → no_traffic（reuseRate、minBreakEvenSavingsTokens 均为 null）
 * - n_c = 0 → unused_dead_weight（reuseRate 0，minBreakEvenSavingsTokens null）
 * - n_c < 3 或 盈亏平衡 > 5000 → low_reuse；否则 active
 * 输入无效时按 0 / null 处理，绝不产生 NaN / Infinity。
 * @param {{holdingTokens?: number|null, reuseCount?: number, totalRequests?: number, cacheWeight?: number}} [input]
 * @returns {{reuseRate: number|null, minBreakEvenSavingsTokens: number|null, status: 'active'|'low_reuse'|'unused_dead_weight'|'no_traffic'}}
 */
export function computeBreakEven(input = {}) {
  const { holdingTokens, reuseCount, totalRequests, cacheWeight } = isPlainObject(input) ? input : {};
  const requests = nonNegInt(totalRequests);
  const reused = nonNegInt(reuseCount);
  const holding = nonNegNumOrNull(holdingTokens);
  const alpha = clampCacheWeight(cacheWeight);
  if (requests === 0) return { reuseRate: null, minBreakEvenSavingsTokens: null, status: 'no_traffic' };
  if (reused === 0) return { reuseRate: 0, minBreakEvenSavingsTokens: null, status: 'unused_dead_weight' };
  const rate = Math.min(1, reused / requests);
  const minBreakEven = holding === null ? null : round((alpha * holding) / rate, 1);
  const lowReuse = reused < LOW_REUSE_MIN_COUNT || (minBreakEven !== null && minBreakEven > LOW_REUSE_MAX_BREAK_EVEN_TOKENS);
  return { reuseRate: round(rate), minBreakEvenSavingsTokens: minBreakEven, status: lowReuse ? 'low_reuse' : 'active' };
}

/**
 * 30 天半衰期复用得分：Σ 2^(-max(0, now - t_i) / 半衰期)。未来时间按 0 计，无效时间戳跳过，空输入为 0。
 * @param {Array<string|number>} timestamps ISO 字符串 / 毫秒 / 秒
 * @param {number} nowMs 参考时刻（毫秒）
 * @param {number} [halfLifeDays=30]
 */
export function computeHalfLifeScore(timestamps, nowMs, halfLifeDays = DEFAULT_HALF_LIFE_DAYS) {
  if (!Number.isFinite(nowMs)) throw new TypeError('nowMs 必须是有限数值');
  const hl = toFinite(halfLifeDays);
  if (hl === null || hl <= 0) throw new TypeError('halfLifeDays 必须是正数');
  const halfLifeMs = hl * DAY_MS;
  let score = 0;
  for (const t of Array.isArray(timestamps) ? timestamps : []) {
    const ms = toMillis(t);
    if (ms === null) continue;
    const delta = Math.max(0, nowMs - ms);
    score += 2 ** (-(delta / halfLifeMs));
  }
  return round(score);
}

/** Skill 目录 Token 预算上限：min(2% · contextWindow, 5000)。 */
export function skillDirTokenLimit(contextWindow) {
  const window = positiveInt(contextWindow, DEFAULT_CONTEXT_WINDOW);
  return Math.min(SKILL_DIR_WINDOW_FRACTION * window, SKILL_DIR_MAX_TOKENS);
}

// ---------------------------------------------------------------------------
// 遥测采集（仅基于 IR）
// ---------------------------------------------------------------------------
function newUse() {
  return { requests: new Set(), timestamps: [], tools: new Set() };
}
function useFor(map, key) {
  let u = map.get(key);
  if (!u) { u = newUse(); map.set(key, u); }
  return u;
}
function turnKeyOf(session, inv, k) {
  const idx = Number.isInteger(inv?.turnIndex) ? inv.turnIndex : toCount(inv?.turn?.index);
  return `${session.sessionId ?? '?'}#${idx ?? `inv-${k}`}`;
}
function pushTime(u, inv, turn) {
  const ms = toMillis(inv?.at ?? turn?.at);
  if (ms !== null) u.timestamps.push(ms);
}

/** 逐技能调用：按 (session, turn) 去重。 */
function collectSkillUse(sessions) {
  const map = new Map();
  for (const session of sessions) {
    const invs = Array.isArray(session?.skillInvocations) ? session.skillInvocations : [];
    invs.forEach((inv, k) => {
      if (!isPlainObject(inv)) return;
      const raw = [inv.name, inv.skill, inv.skillName].find((v) => typeof v === 'string' && v.trim());
      const name = raw ?? (typeof inv.path === 'string' ? basename(inv.path) : '');
      if (!name) return;
      const u = useFor(map, normName(name));
      u.requests.add(turnKeyOf(session, inv, k));
      pushTime(u, inv, null);
    });
  }
  return map;
}

/** 逐 MCP 服务调用：合并 IR 的 mcpInvocations 与 toolCalls(category=mcp)，按 (session, turn) 去重，并收集观测到的不同工具名。 */
function collectMcpUse(sessions) {
  const map = new Map();
  for (const session of sessions) {
    // 同一调用可能同时出现在 mcpInvocations 与 turn.toolCalls 两个来源：
    // 按 (server, turnKey) 去重时间戳（优先 mcpInvocations.at，缺失时由 turn.at 补全），避免 halfLifeScore 翻倍
    const timeByKey = new Map();
    const noteTime = (serverKey, key, ms) => {
      if (ms === null) return;
      const k = `${serverKey}\u0000${key}`;
      if (!timeByKey.has(k)) timeByKey.set(k, { serverKey, ms });
    };
    const invs = Array.isArray(session?.mcpInvocations) ? session.mcpInvocations : [];
    invs.forEach((inv, k) => {
      if (!isPlainObject(inv) || typeof inv.server !== 'string' || !inv.server) return;
      const serverKey = normMcpName(inv.server);
      const u = useFor(map, serverKey);
      const key = turnKeyOf(session, inv, k);
      u.requests.add(key);
      if (typeof inv.tool === 'string' && inv.tool) u.tools.add(inv.tool);
      noteTime(serverKey, key, toMillis(inv?.at));
    });
    for (const turn of Array.isArray(session?.turns) ? session.turns : []) {
      for (const tc of Array.isArray(turn?.toolCalls) ? turn.toolCalls : []) {
        if (!isPlainObject(tc) || tc.category !== 'mcp' || typeof tc.mcpServer !== 'string' || !tc.mcpServer) continue;
        const serverKey = normMcpName(tc.mcpServer);
        const u = useFor(map, serverKey);
        const key = turnKeyOf(session, { turnIndex: turn.index }, 0);
        u.requests.add(key);
        const tool = typeof tc.mcpTool === 'string' && tc.mcpTool ? tc.mcpTool : tc.name;
        if (typeof tool === 'string' && tool) u.tools.add(tool);
        noteTime(serverKey, key, toMillis(turn?.at));
      }
    }
    for (const { serverKey, ms } of timeByKey.values()) useFor(map, serverKey).timestamps.push(ms);
  }
  return map;
}

function countSkillLoaderCalls(sessions) {
  let n = 0;
  for (const session of sessions) {
    for (const turn of Array.isArray(session?.turns) ? session.turns : []) {
      for (const tc of Array.isArray(turn?.toolCalls) ? turn.toolCalls : []) {
        if (isPlainObject(tc) && (tc.category === 'skill' || SKILL_LOADER_NAME_RE.test(String(tc.name ?? '')))) n += 1;
      }
    }
  }
  return n;
}

function latestIso(timestamps) {
  const valid = timestamps.filter((t) => Number.isFinite(t));
  return valid.length ? new Date(Math.max(...valid)).toISOString() : null;
}

// ---------------------------------------------------------------------------
// MCP inventory（可选）：{ "<server>": { toolCount?, schemaTokens? } } 或 { servers: {...} }
// ---------------------------------------------------------------------------
function loadMcpInventory(input) {
  let raw = input;
  if (typeof input === 'string') {
    if (!input.trim()) return null;
    if (!statSafe(input)?.isFile()) throw new Error(`--mcp-inventory 文件不存在: ${basename(input)}`);
    raw = readJsonSafe(input);
    if (!isPlainObject(raw)) throw new Error('--mcp-inventory 不是合法的 JSON 对象');
  }
  if (!isPlainObject(raw)) return null;
  const src = isPlainObject(raw.servers) ? raw.servers : raw;
  const out = {};
  for (const [name, v] of Object.entries(src)) {
    if (!isPlainObject(v)) continue;
    out[normMcpName(name)] = {
      toolCount: nonNegNumOrNull(v.toolCount ?? v.tools),
      schemaTokens: nonNegNumOrNull(v.schemaTokens ?? v.tokens),
    };
  }
  return out;
}

// ---------------------------------------------------------------------------
// 审计主流程
// ---------------------------------------------------------------------------
function alert(alerts, code, subject, metric, value, limit) {
  alerts.push({ level: 'red', code, subject, metric, value, limit });
}

function auditHarnessRoi(harness, detected, config, sessions, ctx) {
  const availability = config?.availability ?? detected?.availability ?? 'missing';
  const rootDir = config?.rootDir ?? detected?.rootDir ?? null;
  const list = Array.isArray(sessions) ? sessions : [];
  const totalRequests = sum(list.map((s) => (Array.isArray(s?.turns) ? s.turns.filter(isPlainObject).length : 0)));
  const warnings = [];
  for (const w of Array.isArray(config?.warnings) ? config.warnings : []) warnings.push(String(w));
  for (const s of list) for (const w of Array.isArray(s?.warnings) ? s.warnings : []) warnings.push(`${s.sessionId ?? 'session'}: ${String(w)}`);
  const alerts = [];

  // ---- 遥测 ----
  const skillUse = collectSkillUse(list);
  const mcpUse = collectMcpUse(list);
  const skillLoaderCalls = countSkillLoaderCalls(list);
  const hasPerSkillTelemetry = [...skillUse.values()].some((u) => u.requests.size > 0);
  const skillsTelemetry = hasPerSkillTelemetry ? 'per_skill' : skillLoaderCalls > 0 ? 'aggregate' : 'none';
  const mcpTelemetry = [...mcpUse.values()].some((u) => u.requests.size > 0) ? 'per_server' : 'none';

  // ---- Skills ----
  const skills = (Array.isArray(config?.skills) ? config.skills : []).filter(isPlainObject).map((sk) => {
    const use = skillUse.get(normName(sk.name)) ?? newUse();
    // 常驻持有成本 = name+description 描述税；全文（含按需加载正文）仅作上界信息字段
    const holding = nonNegNumOrNull(sk.descriptionTokens);
    const entry = {
      name: sk.name ?? null,
      path: sk.path ?? null,
      enabled: sk.enabled !== false,
      holdingTokens: holding,
      fullFileTokens: nonNegNumOrNull(sk.estimatedTokens),
      shareOfWindow: holding === null ? null : round(holding / ctx.contextWindow),
      reuseCount: use.requests.size,
      ...computeBreakEven({ holdingTokens: holding, reuseCount: use.requests.size, totalRequests, cacheWeight: ctx.cacheWeight }),
      halfLifeScore: computeHalfLifeScore(use.timestamps, ctx.nowMs),
      lastInvokedAt: latestIso(use.timestamps),
    };
    if (skillsTelemetry !== 'per_skill') {
      entry.caveat = skillsTelemetry === 'aggregate'
        ? `IR 仅观测到 ${skillLoaderCalls} 次技能加载工具调用，无法逐技能归因；unused_dead_weight 不可作为卸载依据`
        : '未检测到逐技能调用遥测；unused_dead_weight 不可作为卸载依据，请结合宿主自身的技能使用记录复核';
    }
    return entry;
  });

  // ---- MCP Servers ----
  const mcpServers = (Array.isArray(config?.mcpServers) ? config.mcpServers : []).filter(isPlainObject).map((srv) => {
    const use = mcpUse.get(normMcpName(srv.name)) ?? newUse();
    const inv = ctx.inventory?.[normMcpName(srv.name)] ?? null;
    const toolCount = inv?.toolCount ?? null;
    const schemaTokens = inv?.schemaTokens ?? null;
    const toolCountObserved = use.tools.size;
    const budget = {
      tools: toolCount !== null ? (toolCount > MCP_MAX_TOOLS ? 'exceeded' : 'within') : (toolCountObserved > MCP_MAX_TOOLS ? 'exceeded' : 'unknown'),
      schemaTokens: schemaTokens === null ? 'unknown' : (schemaTokens > MCP_MAX_SCHEMA_TOKENS ? 'exceeded' : 'within'),
    };
    if (budget.tools === 'exceeded') alert(alerts, 'MCP_TOOLS_OVER_LIMIT', srv.name, 'toolCount', toolCount ?? toolCountObserved, MCP_MAX_TOOLS);
    if (budget.schemaTokens === 'exceeded') alert(alerts, 'MCP_SCHEMA_TOKENS_OVER_LIMIT', srv.name, 'schemaTokens', schemaTokens, MCP_MAX_SCHEMA_TOKENS);
    return {
      name: srv.name ?? null,
      transport: srv.transport ?? null,
      enabled: srv.enabled !== false,
      holdingTokens: schemaTokens,
      schemaTokens,
      toolCount,
      toolCountObserved,
      reuseCount: use.requests.size,
      ...computeBreakEven({ holdingTokens: schemaTokens, reuseCount: use.requests.size, totalRequests, cacheWeight: ctx.cacheWeight }),
      halfLifeScore: computeHalfLifeScore(use.timestamps, ctx.nowMs),
      lastInvokedAt: latestIso(use.timestamps),
      budget,
    };
  });

  // ---- Rules / Instructions：无调用信号 → not_applicable，仅报告 h_c ----
  const instructions = (Array.isArray(config?.instructions) ? config.instructions : []).filter(isPlainObject).map((ins) => {
    const holding = nonNegNumOrNull(ins.estimatedTokens);
    return {
      path: ins.path ?? null,
      scope: ins.scope ?? null,
      exists: ins.exists !== false,
      bytes: toCount(ins.bytes),
      holdingTokens: holding,
      shareOfWindow: holding === null ? null : round(holding / ctx.contextWindow),
      status: 'not_applicable',
      budget: 'not_defined',
    };
  });

  // ---- Hooks：不进入 Prompt 前缀（h_c = 0），仅做预算合规 ----
  const allHooks = (Array.isArray(config?.hooks) ? config.hooks : []).filter(isPlainObject);
  const enabledHooks = allHooks.filter((h) => h.enabled !== false);
  const timeouts = enabledHooks.map((h) => toCount(h.timeoutMs)).filter((v) => v !== null);
  const maxTimeoutMs = timeouts.length ? Math.max(...timeouts) : null;
  const events = {};
  for (const h of enabledHooks) {
    const ev = typeof h.event === 'string' && h.event ? h.event : 'unknown';
    events[ev] = (events[ev] ?? 0) + 1;
  }
  const hooksBudget = {
    count: enabledHooks.length > HOOKS_MAX_COUNT ? 'exceeded' : 'within',
    timeout: maxTimeoutMs === null ? 'unknown' : (maxTimeoutMs > HOOK_MAX_TIMEOUT_MS ? 'exceeded' : 'within'),
  };
  if (hooksBudget.count === 'exceeded') alert(alerts, 'HOOKS_COUNT_OVER_LIMIT', harness, 'hookCount', enabledHooks.length, HOOKS_MAX_COUNT);
  if (hooksBudget.timeout === 'exceeded') alert(alerts, 'HOOK_TIMEOUT_OVER_LIMIT', harness, 'maxTimeoutMs', maxTimeoutMs, HOOK_MAX_TIMEOUT_MS);
  const hooks = {
    count: enabledHooks.length,
    totalCount: allHooks.length,
    maxTimeoutMs,
    events,
    holdingTokens: 0,
    status: 'not_applicable',
    budget: hooksBudget,
  };

  // ---- Skill 目录预算（按常驻描述税判定；全文上界仅 informational） ----
  const enabledSkills = skills.filter((s) => s.enabled);
  const skillsTokens = sum(enabledSkills.map((s) => s.holdingTokens ?? 0));
  const skillDirectory = {
    tokens: skillsTokens,
    fullFileTokens: sum(enabledSkills.map((s) => s.fullFileTokens ?? 0)),
    limit: ctx.skillDirLimit,
    status: skillsTokens > ctx.skillDirLimit ? 'exceeded' : 'within',
  };
  if (skillDirectory.status === 'exceeded') alert(alerts, 'SKILL_DIR_TOKENS_OVER_LIMIT', harness, 'skillDirectoryTokens', skillsTokens, ctx.skillDirLimit);

  // ---- 静态前缀税汇总 ----
  const instructionsTokens = sum(instructions.map((i) => i.holdingTokens ?? 0));
  const agentsTokens = sum((Array.isArray(config?.agents) ? config.agents : []).map((a) => toCount(a?.estimatedTokens) ?? 0));
  const prefixTax = { instructionsTokens, skillsTokens, agentsTokens, totalTokens: instructionsTokens + skillsTokens + agentsTokens };

  return {
    harness,
    availability,
    rootDir,
    sessionsCount: list.length,
    totalRequests,
    telemetry: { skills: skillsTelemetry, skillLoaderCalls, mcp: mcpTelemetry },
    skills,
    mcpServers,
    instructions,
    hooks,
    skillDirectory,
    prefixTax,
    alerts,
    warnings,
  };
}

/**
 * 维度 2 审计。
 * @param {{harnesses?: string[]|string, homeDir?: string|null, days?: number, maxSessions?: number, sinceMs?: number, nowMs?: number,
 *   cacheWeight?: number, contextWindow?: number, mcpInventory?: Record<string, {toolCount?: number, schemaTokens?: number}>|string|null,
 *   configs?: Record<string, any>, sessions?: Record<string, any[]>}} [opts]
 *   `mcpInventory` 为对象或 JSON 文件路径；`configs` / `sessions` 用于注入已加载的 IR（测试或批处理），缺省经 adapters 读取。
 */
export function auditLeverageRoi(opts = {}) {
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const homeDir = typeof opts.homeDir === 'string' && opts.homeDir.trim() ? opts.homeDir : null;
  const harnesses = resolveHarnessList(opts.harnesses);
  const days = Number.isFinite(opts.days) && opts.days > 0 ? opts.days : 30;
  const maxSessions = Number.isInteger(opts.maxSessions) && opts.maxSessions > 0 ? opts.maxSessions : 200;
  const sinceMs = Number.isFinite(opts.sinceMs) ? Math.round(opts.sinceMs) : Math.round(nowMs - days * DAY_MS);
  const cacheWeight = clampCacheWeight(opts.cacheWeight);
  const contextWindow = positiveInt(opts.contextWindow, DEFAULT_CONTEXT_WINDOW);
  const skillDirLimit = skillDirTokenLimit(contextWindow);
  const inventory = loadMcpInventory(opts.mcpInventory);
  const injectedConfigs = isPlainObject(opts.configs) ? opts.configs : {};
  const injectedSessions = isPlainObject(opts.sessions) ? opts.sessions : {};
  const fullyInjected = harnesses.every((h) => injectedConfigs[h] && injectedSessions[h]);
  const detected = fullyInjected ? null : detectHarnesses({ homeDir });
  const warnings = [];

  const report = {
    tool: TOOL_NAME,
    dimension: 2,
    title: '维度 2：能力持有成本 / ROI',
    generatedAt: new Date(nowMs).toISOString(),
    window: { days, maxSessions, sinceMs },
    nowMs,
    halfLifeDays: DEFAULT_HALF_LIFE_DAYS,
    cacheWeight,
    contextWindow,
    thresholds: {
      lowReuseMinCount: LOW_REUSE_MIN_COUNT,
      lowReuseMaxBreakEvenTokens: LOW_REUSE_MAX_BREAK_EVEN_TOKENS,
      mcpMaxTools: MCP_MAX_TOOLS,
      mcpMaxSchemaTokens: MCP_MAX_SCHEMA_TOKENS,
      skillDirMaxTokens: skillDirLimit,
      hooksMaxCount: HOOKS_MAX_COUNT,
      hookMaxTimeoutMs: HOOK_MAX_TIMEOUT_MS,
    },
    mcpInventoryProvided: inventory !== null,
    harnesses: [],
    warnings,
  };
  const ctx = { cacheWeight, contextWindow, skillDirLimit, inventory, nowMs };

  for (const harness of harnesses) {
    let config = injectedConfigs[harness] ?? null;
    let sessions = injectedSessions[harness] ?? null;
    if (!config) {
      try { config = loadHarnessConfig(harness, { homeDir }); } catch (e) { warnings.push(`${harness}: 加载配置失败（${e.message}）`); }
    }
    if (!sessions) {
      try { sessions = loadHarnessSessions(harness, { homeDir, sinceMs, maxSessions }); } catch (e) { warnings.push(`${harness}: 加载轨迹失败（${e.message}）`); sessions = []; }
    }
    report.harnesses.push(auditHarnessRoi(harness, detected?.[harness] ?? null, config, sessions, ctx));
  }
  return report;
}

// ---------------------------------------------------------------------------
// Markdown 渲染
// ---------------------------------------------------------------------------
const code = (s) => `\`${String(s ?? '').replaceAll('|', '\\|').replaceAll('`', '')}\``;
const num = (x) => (x === null || x === undefined ? 'n/a' : String(x));
const pct = (x) => (x === null || x === undefined ? 'n/a' : `${(x * 100).toFixed(2)}%`);

export function renderMarkdown(report) {
  const lines = [];
  const t = report.thresholds ?? {};
  lines.push(`# ${report.title ?? '维度 2：能力持有成本 / ROI'}`, '');
  lines.push(`- 生成时间：${report.generatedAt}`);
  lines.push(`- 统计窗口：最近 ${report.window.days} 天（起点 ${new Date(report.window.sinceMs).toISOString()}），每宿主最多 ${report.window.maxSessions} 个会话`);
  lines.push(`- 参数：α_c = ${report.cacheWeight}；半衰期 ${report.halfLifeDays} 天；上下文窗口 ${report.contextWindow}（Skill 目录预算 ${t.skillDirMaxTokens}）；MCP inventory：${report.mcpInventoryProvided ? '已提供' : '未提供（Schema Token 与持有成本不可判定）'}`, '');
  lines.push('## 预算红线与告警', '',
    `红线：MCP 内联 > ${t.mcpMaxTools} 工具或 > ${t.mcpMaxSchemaTokens} Token；Skill 目录 > ${t.skillDirMaxTokens}；Hook > ${t.hooksMaxCount} 个或单超时 > ${t.hookMaxTimeoutMs} ms；低复用 = 调用 < ${t.lowReuseMinCount} 次或盈亏平衡 > ${t.lowReuseMaxBreakEvenTokens} Token。`, '');
  const alerts = report.harnesses.flatMap((h) => h.alerts.map((a) => ({ harness: h.harness, ...a })));
  if (alerts.length) {
    lines.push('| Harness | 告警码 | 对象 | 指标 | 实测 | 上限 |', '|---|---|---|---|---|---|');
    for (const a of alerts) lines.push(`| ${a.harness} | ${a.code} | ${code(a.subject)} | ${a.metric} | ${a.value} | ${a.limit} |`);
  } else {
    lines.push('未触发红线告警。');
  }
  lines.push('');
  for (const h of report.harnesses) {
    lines.push(`## ${h.harness}（可用性 ${h.availability}；会话 ${h.sessionsCount}；请求 N_P = ${h.totalRequests}）`, '');
    lines.push(`- 遥测：skills = ${h.telemetry.skills}${h.telemetry.skillLoaderCalls ? `（技能加载工具调用 ${h.telemetry.skillLoaderCalls} 次）` : ''}；mcp = ${h.telemetry.mcp}`);
    lines.push(`- 静态前缀税（估算 Token，常驻口径）：Instructions ${h.prefixTax.instructionsTokens} + Skills ${h.prefixTax.skillsTokens} + Agents ${h.prefixTax.agentsTokens} = ${h.prefixTax.totalTokens}`);
    lines.push(`- Skill 目录预算（常驻描述税）：${h.skillDirectory.tokens} / ${h.skillDirectory.limit}（${h.skillDirectory.status}）；全文上界 ${h.skillDirectory.fullFileTokens}（正文按需加载，非常驻）`);
    lines.push(`- Hooks：启用 ${h.hooks.count}（上限 ${t.hooksMaxCount}：${h.hooks.budget.count}）；最大超时 ${num(h.hooks.maxTimeoutMs)} ms（${h.hooks.budget.timeout}）；状态 not_applicable`, '');
    const capRows = [
      ...h.skills.map((s) => ({ kind: 'skill', name: s.name, holding: s.holdingTokens, reuse: s.reuseCount, rate: s.reuseRate, be: s.minBreakEvenSavingsTokens, status: s.status, hl: s.halfLifeScore, extra: `全文 ${num(s.fullFileTokens)} ${s.enabled ? '' : '已禁用 '}${s.caveat ?? ''}`.trim() })),
      ...h.mcpServers.map((s) => ({ kind: 'mcp', name: s.name, holding: s.holdingTokens, reuse: s.reuseCount, rate: s.reuseRate, be: s.minBreakEvenSavingsTokens, status: s.status, hl: s.halfLifeScore, extra: `工具 ${s.toolCount ?? '未知'}（观测 ≥${s.toolCountObserved}）schema ${num(s.schemaTokens)} ${s.budget.tools}/${s.budget.schemaTokens}` })),
      ...h.instructions.map((s) => ({ kind: 'instruction', name: s.path, holding: s.holdingTokens, reuse: null, rate: null, be: null, status: s.status, hl: null, extra: `${s.scope ?? ''} 占比 ${pct(s.shareOfWindow)}`.trim() })),
    ];
    if (capRows.length) {
      lines.push('| 类型 | 名称 | h_c（估算 Token） | 复用次数 | 复用率 | 盈亏平衡净节省 Token | 半衰期得分 | 状态 | 备注 |', '|---|---|---|---|---|---|---|---|---|');
      for (const r of capRows) lines.push(`| ${r.kind} | ${code(r.name)} | ${num(r.holding)} | ${num(r.reuse)} | ${pct(r.rate)} | ${num(r.be)} | ${num(r.hl)} | ${r.status} | ${r.extra} |`);
    } else {
      lines.push('未发现 Skills / MCP / Instructions 配置。');
    }
    lines.push('');
  }
  const harnessWarnings = report.harnesses.flatMap((h) => h.warnings.map((w) => `[${h.harness}] ${w}`));
  if (report.warnings.length || harnessWarnings.length) {
    lines.push('## 告警', '');
    for (const w of [...report.warnings, ...harnessWarnings]) lines.push(`- ${w}`);
    lines.push('');
  }
  return `${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
export const USAGE = `用法：node "<EVAL_ROOT>/scripts/leverage-roi-audit.mjs" [选项]

维度 2：能力持有成本 / ROI 审计。只读，不修改任何配置；Skills / MCP 计算半衰期复用得分与盈亏平衡，
Rules / Instructions / Hooks 标为 not_applicable，并对 MCP / Skill 目录 / Hooks 预算红线告警。

选项：
  --harness <a|a,b|all>        目标 Harness（可重复；默认 all：${SUPPORTED_HARNESSES.join(' | ')}）
  --home <dir>                 以 <dir> 代替 ~ 作为各 Harness 根目录（封闭性测试用）
  --days <n>                   统计窗口天数（默认 30）
  --max-sessions <n>           每宿主最多读取的会话数（默认 200）
  --mcp-inventory <json>       MCP 工具清单：{ "<server>": { "toolCount": 70, "schemaTokens": 30000 } }（或 { "servers": {...} }）
  --context-window <n>         上下文窗口 Token 数（默认 ${DEFAULT_CONTEXT_WINDOW}；仅用于 Skill 目录预算与占比）
  --cache-weight <0..1>        缓存写放大系数 α_c（默认 ${DEFAULT_CACHE_WEIGHT}）
  --json | --markdown          输出格式（默认 json；亦可用 --format json|markdown）
  --help                       显示本帮助

输出：JSON 已统一脱敏；退出码 0 成功，1 参数或环境错误。
`;

function parseWeightArg(raw, name) {
  if (raw === undefined || raw === true) throw new Error(`${name} 需要一个 [0, 1] 内的数值`);
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 1) throw new Error(`${name} 必须是 [0, 1] 内的数值，收到: ${raw}`);
  return n;
}

function parsePositiveIntArg(raw, name) {
  if (raw === undefined || raw === true) throw new Error(`${name} 需要一个正整数`);
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${name} 必须是正整数，收到: ${raw}`);
  return n;
}

function parsePathArg(raw, name) {
  if (raw === true || typeof raw !== 'string' || !raw.trim()) throw new Error(`${name} 需要一个文件路径`);
  return raw;
}

/**
 * CLI 主流程（可在进程内调用）。
 * @param {string[]} argv
 * @param {{stdout: {write: (s: string) => any}, stderr: {write: (s: string) => any}}} [io]
 * @returns {number} 退出码
 */
export function runCli(argv = [], io = { stdout: process.stdout, stderr: process.stderr }) {
  try {
    if (argv.includes('--help') || argv.includes('-h')) { io.stdout.write(USAGE); return 0; }
    const args = parseCommonCliArgs(argv);
    const extra = args.extra ?? {};
    if (Array.isArray(extra._) && extra._.length) throw new Error(`不接受位置参数: ${extra._.join(' ')}`);
    for (const k of Object.keys(extra)) {
      if (k !== '_' && !['mcp-inventory', 'context-window', 'cache-weight'].includes(k)) throw new Error(`不支持的参数: --${k}`);
    }
    const mcpInventory = extra['mcp-inventory'] === undefined ? null : parsePathArg(extra['mcp-inventory'], '--mcp-inventory');
    const contextWindow = extra['context-window'] === undefined ? DEFAULT_CONTEXT_WINDOW : parsePositiveIntArg(extra['context-window'], '--context-window');
    const cacheWeight = extra['cache-weight'] === undefined ? DEFAULT_CACHE_WEIGHT : parseWeightArg(extra['cache-weight'], '--cache-weight');
    const report = auditLeverageRoi({
      harnesses: args.harness, homeDir: args.home, days: args.days, maxSessions: args.maxSessions, cacheWeight, contextWindow, mcpInventory,
    });
    const safe = redactDeep(report);
    io.stdout.write(args.format === 'markdown' ? renderMarkdown(safe) : `${JSON.stringify(safe, null, 2)}\n`);
    return 0;
  } catch (e) {
    io.stderr.write(`${JSON.stringify(redactDeep({ tool: TOOL_NAME, error: e && e.message ? String(e.message) : String(e) }))}\n`);
    return 1;
  }
}

if (isMainModule(import.meta.url, process.argv[1])) {
  process.exitCode = runCli(process.argv.slice(2));
}
