// harness-eval/scripts/prefix-cache-audit.mjs
// 维度 1：前缀缓存稳定性审计（静态动态注入风险 + 动态缓存命中率 + --payloads 逐 Call 前缀漂移）。
// 算法移植自 MiniMax-AI/minimax-code v0.8.5（commit 787f87a，MIT License）的前缀比较 / 请求指纹算法；
// 本文件为自包含的 ESM JavaScript 重实现，仅保留算法与判定规则，不携带上游其他依赖。
// 零外部依赖，仅使用 Node.js >= 22 内置模块。
//
// 安全边界：--payloads 模式只输出 pointer、SHA-256 与字节 / Token 长度，绝不输出请求原文或差异片段；
// 全部输出在序列化前统一经 redactDeep 脱敏。

import { createHash } from 'node:crypto';
import { basename } from 'node:path';

import {
  estimateTokens, redactDeep, isMainModule, readTextSafe, readJsonlSafe, statSafe, toCount, parseCommonCliArgs,
  SUPPORTED_HARNESSES,
} from './lib/ir.mjs';
import { detectHarnesses, loadHarnessConfig, loadHarnessSessions } from './lib/adapters/index.mjs';

export const TOOL_NAME = 'prefix-cache-audit';
export const PROVENANCE = '算法移植自 MiniMax-AI/minimax-code v0.8.5 (787f87a, MIT License)：前缀比较与请求指纹；本文件为自包含重实现';
/** 缓存写放大系数 α_c 默认值（可经 --cache-weight 覆盖，取值 [0, 1]）。 */
export const DEFAULT_CACHE_WEIGHT = 0.2;
/** 供应商"思考预算"类参数的候选键，按此固定顺序参与比较。 */
export const THINKING_KEYS = Object.freeze(['thinking', 'output_config', 'reasoning', 'reasoning_effort']);
export const RELATIONS = Object.freeze(['IDENTICAL', 'APPEND_ONLY', 'DIVERGED', 'EPOCH_START', 'NOT_COMPARABLE']);
export const EPOCH_REASONS = Object.freeze(['SESSION_START', 'PROVIDER_CHANGED', 'MODEL_CHANGED', 'API_CHANGED', 'CAPTURE_RESUMED', 'CACHE_POLICY_CHANGED']);
/** 调用元数据字段 → 不一致时的 epoch 原因（按顺序判定）。 */
const EPOCH_FIELDS = Object.freeze([['providerId', 'PROVIDER_CHANGED'], ['modelId', 'MODEL_CHANGED'], ['apiId', 'API_CHANGED'], ['captureEpoch', 'CAPTURE_RESUMED']]);
const DAY_MS = 86_400_000;

// ---------------------------------------------------------------------------
// 基础辅助
// ---------------------------------------------------------------------------
const sha256Hex = (s) => createHash('sha256').update(s, 'utf8').digest('hex');
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const sum = (xs) => xs.reduce((a, b) => a + b, 0);
const round = (x, n = 4) => { const f = 10 ** n; return Math.round(x * f) / f; };

/** RFC 6901：`~` → `~0`，`/` → `~1`。 */
function escapePointerToken(token) {
  return String(token).replaceAll('~', '~0').replaceAll('/', '~1');
}

/** 结构化快速相等（按序列化字节比较：键顺序不同视为不同，与字节级前缀缓存语义一致）。 */
function fastEqual(a, b) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

function sameId(a, b) {
  return (a ?? null) === (b ?? null);
}

export function clampCacheWeight(v, fallback = DEFAULT_CACHE_WEIGHT) {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(1, Math.max(0, n));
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
// cache_control 处理
// ---------------------------------------------------------------------------
/** 深拷贝并剔除所有层级的 `cache_control` 键，保留其余键顺序。 */
export function stripCacheControl(value) {
  if (Array.isArray(value)) return value.map((v) => (v && typeof v === 'object' ? stripCacheControl(v) : v));
  if (isPlainObject(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === 'cache_control') continue;
      out[k] = v && typeof v === 'object' ? stripCacheControl(v) : v;
    }
    return out;
  }
  return value;
}

/** 缓存策略指纹：递归收集全部 `cache_control` 的位置（JSON Pointer）与值，序列化后 SHA-256。 */
export function cachePolicyFingerprint(request) {
  const hits = [];
  const walk = (v, path) => {
    if (Array.isArray(v)) {
      v.forEach((x, i) => walk(x, `${path}/${i}`));
      return;
    }
    if (isPlainObject(v)) {
      for (const k of Object.keys(v)) {
        const p = `${path}/${escapePointerToken(k)}`;
        if (k === 'cache_control') hits.push([p, v[k]]);
        else walk(v[k], p);
      }
    }
  };
  walk(request, '');
  return sha256Hex(JSON.stringify(hits));
}

// ---------------------------------------------------------------------------
// 请求归一 / 分段度量 / 指纹
// ---------------------------------------------------------------------------
/**
 * 归一化请求：解析 `system|instructions`、`tools`、思考键族、`messages|input`，全部剔除 `cache_control`。
 * @returns {{systemKey: string, system: any, tools: any, thinking: any, thinkingKeys: string[], messagesKey: string, messages: any[]}}
 */
export function normalizeRequest(payload) {
  const req = isPlainObject(payload) ? payload : {};
  let systemKey = 'system';
  let system = req.system;
  if (system === undefined && req.instructions !== undefined) { systemKey = 'instructions'; system = req.instructions; }
  let messagesKey = 'messages';
  let messages = req.messages;
  if (messages === undefined && req.input !== undefined) { messagesKey = 'input'; messages = req.input; }
  const thinking = {};
  for (const k of THINKING_KEYS) if (req[k] !== undefined) thinking[k] = req[k];
  const hasThinking = Object.keys(thinking).length > 0;
  const normalizedMessages = messages === undefined ? [] : Array.isArray(messages) ? messages.map(stripCacheControl) : stripCacheControl(messages);
  return {
    systemKey,
    system: stripCacheControl(system === undefined ? null : system),
    tools: stripCacheControl(req.tools === undefined ? null : req.tools),
    thinking: hasThinking ? stripCacheControl(thinking) : null,
    thinkingKeys: Object.keys(thinking),
    messagesKey,
    messages: normalizedMessages, // 非数组保持原类型，便于指针精确定位到 /messages 本身
  };
}

/** 单段度量：SHA-256（按规范化 JSON）、UTF-8 字节数与估算 Token（字符串按原文，其余按 JSON）。 */
export function measureSegment(value) {
  const canonical = JSON.stringify(value === undefined ? null : value);
  const text = typeof value === 'string' ? value : canonical;
  return { sha256: sha256Hex(canonical), bytes: Buffer.byteLength(text, 'utf8'), estimatedTokens: estimateTokens(text) };
}

/**
 * 请求指纹：对 systemPrompt、tools、thinking 与每条 message 分别做 SHA-256 摘要（剔除 cache_control 后）。
 * @returns {{request: object, systemPrompt: object, tools: object, thinking: object, messages: object[]}}
 */
export function fingerprintRequest(payload) {
  const n = normalizeRequest(payload);
  const messages = Array.isArray(n.messages) ? n.messages : [n.messages];
  return {
    request: measureSegment([n.system, n.tools, n.thinking, messages]),
    systemPrompt: measureSegment(n.system),
    tools: measureSegment(n.tools),
    thinking: measureSegment(n.thinking),
    messages: messages.map(measureSegment),
  };
}

function isFingerprint(x) {
  return isPlainObject(x) && isPlainObject(x.request) && typeof x.request.sha256 === 'string'
    && isPlainObject(x.systemPrompt) && isPlainObject(x.tools) && isPlainObject(x.thinking) && Array.isArray(x.messages);
}

/**
 * 两份请求（或指纹）的首次裂口：按 `system_prompt → tools → thinking → messages → identical` 顺序判定。
 * @returns {{segment: 'system_prompt'|'tools'|'thinking'|'messages'|'identical', messageIndex: number|null, mainHash: string|null, nextHash: string|null}}
 */
export function firstRequestDifference(main, next) {
  const a = isFingerprint(main) ? main : fingerprintRequest(main);
  const b = isFingerprint(next) ? next : fingerprintRequest(next);
  if (a.systemPrompt.sha256 !== b.systemPrompt.sha256) return { segment: 'system_prompt', messageIndex: null, mainHash: a.systemPrompt.sha256, nextHash: b.systemPrompt.sha256 };
  if (a.tools.sha256 !== b.tools.sha256) return { segment: 'tools', messageIndex: null, mainHash: a.tools.sha256, nextHash: b.tools.sha256 };
  if (a.thinking.sha256 !== b.thinking.sha256) return { segment: 'thinking', messageIndex: null, mainHash: a.thinking.sha256, nextHash: b.thinking.sha256 };
  const n = Math.min(a.messages.length, b.messages.length);
  for (let i = 0; i < n; i += 1) {
    if (a.messages[i].sha256 !== b.messages[i].sha256) return { segment: 'messages', messageIndex: i, mainHash: a.messages[i].sha256, nextHash: b.messages[i].sha256 };
  }
  if (a.messages.length !== b.messages.length) {
    return { segment: 'messages', messageIndex: n, mainHash: a.messages[n]?.sha256 ?? null, nextHash: b.messages[n]?.sha256 ?? null };
  }
  return { segment: 'identical', messageIndex: null, mainHash: null, nextHash: null };
}

// ---------------------------------------------------------------------------
// 前缀比较（移植自 minimax-code 的 prefix comparator）
// ---------------------------------------------------------------------------
function parseRequest(raw) {
  let v = raw;
  if (typeof raw === 'string') {
    try { v = JSON.parse(raw); } catch { return { ok: false, value: null }; }
  }
  if (!isPlainObject(v)) return { ok: false, value: null };
  return { ok: true, value: v };
}

function isStrictPrefix(base, current) {
  if (!Array.isArray(base) || !Array.isArray(current) || base.length >= current.length) return false;
  for (let i = 0; i < base.length; i += 1) if (!fastEqual(base[i], current[i])) return false;
  return true;
}

/** 递归定位首个不等字段的 RFC 6901 JSON Pointer；完全相等返回 null。 */
function firstDifference(x, y, path) {
  if (fastEqual(x, y)) return null;
  if (Array.isArray(x) && Array.isArray(y)) {
    const n = Math.min(x.length, y.length);
    for (let i = 0; i < n; i += 1) {
      const p = firstDifference(x[i], y[i], `${path}/${i}`);
      if (p !== null) return p;
    }
    return `${path}/${n}`;
  }
  if (isPlainObject(x) && isPlainObject(y)) {
    const keysX = Object.keys(x);
    const keysY = Object.keys(y);
    for (const k of keysX) {
      const p = `${path}/${escapePointerToken(k)}`;
      if (!Object.prototype.hasOwnProperty.call(y, k)) return p;
      const inner = firstDifference(x[k], y[k], p);
      if (inner !== null) return inner;
    }
    for (const k of keysY) if (!Object.prototype.hasOwnProperty.call(x, k)) return `${path}/${escapePointerToken(k)}`;
    return path; // 键集合与值相同但键顺序不同：序列化字节不同
  }
  return path; // 类型或原始值不同
}

function locateFirstDifference(a, b) {
  let p = firstDifference(a.system, b.system, `/${escapePointerToken(a.systemKey)}`);
  if (p !== null) return p;
  p = firstDifference(a.tools, b.tools, '/tools');
  if (p !== null) return p;
  for (const k of THINKING_KEYS) {
    const inA = a.thinking !== null && Object.prototype.hasOwnProperty.call(a.thinking, k);
    const inB = b.thinking !== null && Object.prototype.hasOwnProperty.call(b.thinking, k);
    if (!inA && !inB) continue;
    if (!inA || !inB) return `/${k}`;
    p = firstDifference(a.thinking[k], b.thinking[k], `/${k}`);
    if (p !== null) return p;
  }
  p = firstDifference(a.messages, b.messages, `/${escapePointerToken(a.messagesKey)}`);
  return p === null ? '' : p;
}

/**
 * 比较当前 Call 与基线 Call 的上下文前缀关系。
 * @param {{callId?: string, providerId?: any, modelId?: any, apiId?: any, captureEpoch?: any, requestJson?: string|object}} current
 * @param {typeof current|null|undefined} baseline
 * @returns {{relation: 'IDENTICAL'|'APPEND_ONLY'|'DIVERGED'|'EPOCH_START'|'NOT_COMPARABLE', epochReason?: string, baselineCallId?: string|null, firstDifferencePointer?: string}}
 */
export function compareContextPrefix(current, baseline) {
  if (!isPlainObject(baseline)) return { relation: 'EPOCH_START', epochReason: 'SESSION_START' };
  if (!isPlainObject(current)) return { relation: 'NOT_COMPARABLE' };
  for (const [field, reason] of EPOCH_FIELDS) {
    if (!sameId(current[field], baseline[field])) return { relation: 'EPOCH_START', epochReason: reason };
  }
  const cur = parseRequest(current.requestJson);
  const base = parseRequest(baseline.requestJson);
  if (!cur.ok || !base.ok) return { relation: 'NOT_COMPARABLE' };
  if (cachePolicyFingerprint(cur.value) !== cachePolicyFingerprint(base.value)) return { relation: 'EPOCH_START', epochReason: 'CACHE_POLICY_CHANGED' };
  const a = normalizeRequest(cur.value);
  const b = normalizeRequest(base.value);
  const baselineCallId = baseline.callId ?? null;
  const headEqual = fastEqual(a.system, b.system) && fastEqual(a.tools, b.tools) && fastEqual(a.thinking, b.thinking);
  if (headEqual && fastEqual(a.messages, b.messages)) return { relation: 'IDENTICAL', baselineCallId };
  if (headEqual && isStrictPrefix(b.messages, a.messages)) return { relation: 'APPEND_ONLY', baselineCallId };
  return { relation: 'DIVERGED', baselineCallId, firstDifferencePointer: locateFirstDifference(a, b) };
}

// ---------------------------------------------------------------------------
// 静态动态注入风险：规则文件中的日期 / 时间 / git 动态输出模式（只输出模式名与行号）
// ---------------------------------------------------------------------------
/** [模式名, 正则]。按行匹配，命中仅记录模式名与行号，绝不记录匹配文本。 */
export const DYNAMIC_INJECTION_PATTERNS = Object.freeze([
  ['shell-date-time-substitution', /\$\(\s*(?:g?date|time|datetime|clock|uptime)\b|`\s*(?:g?date|time|datetime|clock|uptime)\b[^`]*`/],
  // 仅匹配真实动态注入形态：命令替换 `$(git …)`、模板插值 `{{…}}` / `{%…%}`、Claude Code `!` 命令执行，以及注入的实时 git 状态快照头；
  // 普通 Markdown 文档提及（如“核对实际 `git diff` / `git status`”）不命中
  ['git-dynamic-output', /\$\(\s*git\s+[a-z-]+|\{\{[^}\n]*\bgit\s+[a-z-]+[^}\n]*\}\}|\{%[^%\n]*\bgit\s+[a-z-]+[^%\n]*%\}|!`\s*git\s+[a-z-]+\s*[^\n`]*`|^\s*(?:On branch \S+\s*$|HEAD detached (?:at|from)\s+\S+|Your branch is (?:up to date with|ahead of|behind|based on)\b|Changes not staged for commit:|Untracked files:|gitStatus\s*:)|\bCurrent branch:\s*\S+|\bLatest commit:\s*[0-9a-f]{7,40}\b/i],
  ['env-or-shell-substitution', /\$(?:whoami|hostname|pwd|PWD|HOME|USER|USERNAME|RANDOM|UUID|LINENO|SECONDS|DATE|TIME|NOW|TODAY|TIMESTAMP)\b|`\s*(?:whoami|hostname|pwd|uname|uuidgen)\b/],
  ['date-time-placeholder', /\{\{[^}\n]*\b(?:date|time|day|today|now|timestamp|datetime)\b[^}\n]*\}\}|\{(?:date|time|today|now|timestamp|datetime)\b[^}\n]*\}|<\s*(?:current[_ -]?)?(?:date|time|today|now|timestamp|datetime)\b[^>\n]*>|\[(?:date|time|today|now|timestamp|datetime)\b[^\]\n]*\]/],
  ['clock-keyword', /\b(?:current[_ -]?(?:date|time|timeframe)|today(?:['\u2019]s)?\s+(?:date|time)|new Date\(\)|Date\.now\(\)|dayOfWeek|day of week|ISO ?(?:date|timestamp))\b/],
  ['date-literal', /\b20\d{2}-\d{2}-\d{2}\b|\b20\d{2}\/\d{1,2}\/\d{1,2}\b/],
  ['random-or-uuid', /\b(?:uuidgen|uuid|randomUUID|Math\.random|crypto\.randomBytes|\$RANDOM)\b|\brandom\s+(?:id|name|value|number)\b/],
]);
const HIGH_RISK_PATTERNS = new Set(['shell-date-time-substitution', 'git-dynamic-output', 'env-or-shell-substitution', 'random-or-uuid']);
const MEDIUM_RISK_PATTERNS = new Set(['date-time-placeholder', 'clock-keyword']);

function riskLevelOf(patterns) {
  if (patterns.some((p) => HIGH_RISK_PATTERNS.has(p))) return 'high';
  if (patterns.some((p) => MEDIUM_RISK_PATTERNS.has(p))) return 'medium';
  return patterns.length ? 'low' : 'none';
}

/**
 * 扫描文本中的动态注入模式。
 * @returns {{findings: {line: number, pattern: string}[], patternCounts: Record<string, number>, riskLevel: 'high'|'medium'|'low'|'none'}}
 */
export function scanDynamicInjection(text) {
  const lines = (typeof text === 'string' ? text : '').split('\n');
  const findings = [];
  const patternCounts = {};
  for (let i = 0; i < lines.length; i += 1) {
    for (const [name, re] of DYNAMIC_INJECTION_PATTERNS) {
      if (re.test(lines[i])) {
        findings.push({ line: i + 1, pattern: name });
        patternCounts[name] = (patternCounts[name] ?? 0) + 1;
      }
    }
  }
  return { findings, patternCounts, riskLevel: riskLevelOf(findings.map((f) => f.pattern)) };
}

function auditStaticInjectionRisk(config) {
  const out = { riskLevel: 'none', scannedFiles: 0, scannedLines: 0, patternCounts: {}, findings: [] };
  for (const ins of Array.isArray(config?.instructions) ? config.instructions : []) {
    if (!isPlainObject(ins) || ins.exists === false) continue;
    const path = typeof ins.path === 'string' ? ins.path : '';
    if (!path) continue;
    const text = readTextSafe(path); // 私密路径 / 不可读一律跳过
    if (text === null) continue;
    const r = scanDynamicInjection(text);
    out.scannedFiles += 1;
    out.scannedLines += text.split('\n').length;
    for (const f of r.findings) out.findings.push({ path, line: f.line, pattern: f.pattern });
    for (const [k, n] of Object.entries(r.patternCounts)) out.patternCounts[k] = (out.patternCounts[k] ?? 0) + n;
  }
  out.riskLevel = riskLevelOf(out.findings.map((f) => f.pattern));
  return out;
}

// ---------------------------------------------------------------------------
// 动态缓存命中率（仅基于 provider 用量；无数据一律 null）
// ---------------------------------------------------------------------------
/**
 * 汇总会话命中率。eligible = tokenSource 为 provider 且 inputTokens > 0 且 cacheReadTokens 非 null 的轮次。
 * @returns {{sessions: number, providerTurns: number, estimatedTurns: number, eligibleTurns: number, inputTokens: number, cacheReadTokens: number,
 *   cacheWriteTokens: number|null, cacheWriteTurns: number, weightedHitRate: number|null, turnMeanHitRate: number|null, inputTokenDrops: number, tokenSource: string}}
 */
export function computeCacheHitRate(sessions) {
  const out = {
    sessions: 0, providerTurns: 0, estimatedTurns: 0, eligibleTurns: 0, inputTokens: 0, cacheReadTokens: 0,
    cacheWriteTokens: null, cacheWriteTurns: 0, weightedHitRate: null, turnMeanHitRate: null, inputTokenDrops: 0, tokenSource: 'none',
  };
  const ratios = [];
  const sources = new Set();
  let writeSum = 0;
  const list = Array.isArray(sessions) ? sessions : [];
  out.sessions = list.length;
  for (const session of list) {
    const turns = Array.isArray(session?.turns) ? session.turns : [];
    let prevInput = null;
    for (const turn of turns) {
      if (!isPlainObject(turn)) continue;
      if (turn.tokenSource === 'provider') {
        out.providerTurns += 1;
        sources.add('provider');
        const input = toCount(turn.inputTokens);
        const read = toCount(turn.cacheReadTokens);
        const write = toCount(turn.cacheWriteTokens);
        if (write !== null) { writeSum += write; out.cacheWriteTurns += 1; }
        if (input !== null && input > 0 && read !== null) {
          out.eligibleTurns += 1;
          out.inputTokens += input;
          out.cacheReadTokens += read;
          ratios.push(Math.min(1, read / input));
        }
        if (input !== null && input > 0) {
          if (prevInput !== null && input < prevInput) out.inputTokenDrops += 1;
          prevInput = input;
        }
      } else {
        out.estimatedTurns += 1;
        sources.add('estimated');
      }
    }
  }
  out.cacheWriteTokens = out.cacheWriteTurns > 0 ? writeSum : null;
  out.weightedHitRate = out.eligibleTurns > 0 ? round(out.cacheReadTokens / out.inputTokens) : null;
  out.turnMeanHitRate = ratios.length > 0 ? round(sum(ratios) / ratios.length) : null;
  out.tokenSource = sources.size === 0 ? 'none' : sources.size === 1 ? [...sources][0] : 'mixed';
  return out;
}

function summarizeSessions(sessions) {
  const out = [];
  for (const session of Array.isArray(sessions) ? sessions : []) {
    if (!isPlainObject(session)) continue;
    if (typeof session.agentRole === 'string' && session.agentRole !== 'main') continue;
    const hr = computeCacheHitRate([session]);
    if (hr.providerTurns === 0) continue;
    out.push({
      sessionId: session.sessionId ?? null,
      agentRole: session.agentRole ?? 'main',
      turns: hr.providerTurns,
      weightedHitRate: hr.weightedHitRate,
      inputTokenDrops: hr.inputTokenDrops,
      inputTokens: hr.inputTokens,
      cacheReadTokens: hr.cacheReadTokens,
    });
  }
  out.sort((a, b) => (a.weightedHitRate ?? 2) - (b.weightedHitRate ?? 2) || (b.turns - a.turns));
  return out.slice(0, 10);
}

// ---------------------------------------------------------------------------
// --payloads 逐 Call 前缀漂移
// ---------------------------------------------------------------------------
const EMPTY_SEGMENT = Object.freeze({ sha256: null, bytes: 0, estimatedTokens: 0 });
const seg = (s) => s ?? EMPTY_SEGMENT;
const totalTokens = (fp) => fp.systemPrompt.estimatedTokens + fp.tools.estimatedTokens + fp.thinking.estimatedTokens + sum(fp.messages.map((m) => m.estimatedTokens));

/** 由首个不等指针推断失效起点所属段。 */
function pointerSegment(pointer) {
  const tokens = String(pointer).split('/').slice(1).map((t) => t.replaceAll('~1', '/').replaceAll('~0', '~'));
  const head = tokens[0];
  if (head === 'system' || head === 'instructions') return { family: 'system', index: null };
  if (head === 'tools') return { family: 'tools', index: null };
  if (THINKING_KEYS.includes(head)) return { family: 'thinking', index: null };
  if (head === 'messages' || head === 'input') {
    const i = Number(tokens[1]);
    return { family: 'messages', index: Number.isInteger(i) && i >= 0 ? i : 0 };
  }
  return { family: 'system', index: null }; // 未知指针：按整段失效保守估计
}

/** 失效前缀长度 L_invalidated（估算 Token）：自裂口所在段起至请求末尾。 */
function invalidatedTokensFor(relation, pointer, fp) {
  if (relation === 'EPOCH_START') return totalTokens(fp);
  if (relation !== 'DIVERGED') return 0;
  const s = pointerSegment(pointer);
  const messages = sum(fp.messages.map((m) => m.estimatedTokens));
  if (s.family === 'system') return totalTokens(fp);
  if (s.family === 'tools') return fp.tools.estimatedTokens + fp.thinking.estimatedTokens + messages;
  if (s.family === 'thinking') return fp.thinking.estimatedTokens + messages;
  return sum(fp.messages.slice(s.index).map((m) => m.estimatedTokens));
}

/**
 * 逐 Call 前缀漂移：默认与上一条 Call 比较；记录含 `baselineCallId` 时与指定 Call 比较。
 * 输出仅含 pointer、SHA-256 与字节 / Token 长度。记录可为已解析对象或原始 JSONL 行字符串（坏行跳过并计入 warnings）。
 * @param {any[]} records JSONL 记录（`{callId, providerId, modelId, apiId, captureEpoch, requestJson, baselineCallId?}`）
 * @param {{cacheWeight?: number}} [opts]
 */
export function auditPayloadDrift(records, opts = {}) {
  const cacheWeight = clampCacheWeight(opts.cacheWeight);
  const warnings = [];
  const list = [];
  (Array.isArray(records) ? records : []).forEach((item, i) => {
    let rec = item;
    if (typeof item === 'string') {
      if (!item.trim()) return;
      try { rec = JSON.parse(item); } catch { warnings.push(`第 ${i + 1} 行不是合法 JSON，已跳过`); return; }
    }
    if (!isPlainObject(rec)) { warnings.push(`第 ${i + 1} 行不是 JSON 对象，已跳过`); return; }
    list.push(rec);
  });
  const byId = new Map();
  const calls = [];
  const relations = Object.fromEntries(RELATIONS.map((r) => [r, 0]));
  const epochReasons = Object.fromEntries(EPOCH_REASONS.map((r) => [r, 0]));
  const pointerCounts = new Map();
  let invalidated = 0;
  let penalty = 0;
  let requestTokens = 0;
  list.forEach((rec, i) => {
    const callId = typeof rec.callId === 'string' && rec.callId ? rec.callId : `call-${i + 1}`;
    // 区分“未提供有效 baselineCallId”与“显式提供但未命中”：后者绝不静默回退上一条
    const explicitId = typeof rec.baselineCallId === 'string' && rec.baselineCallId ? rec.baselineCallId : null;
    const explicit = explicitId !== null ? byId.get(explicitId) : undefined;
    const baselineMissing = explicitId !== null && explicit === undefined;
    if (baselineMissing) {
      warnings.push(`call ${callId}: baselineCallId "${explicitId}" 未命中已出现的 Call（不存在 / 拼写错误 / 前向引用），标记 NOT_COMPARABLE，不回退上一条`);
    }
    const baseline = baselineMissing ? null : (explicit !== undefined ? explicit : (i > 0 ? list[i - 1] : null));
    const cmp = baselineMissing
      ? { relation: 'NOT_COMPARABLE', epochReason: null, baselineCallId: explicitId, firstDifferencePointer: null }
      : compareContextPrefix(rec, baseline);
    const parsed = parseRequest(rec.requestJson);
    const fp = parsed.ok ? fingerprintRequest(parsed.value) : null;
    const invalidatedTokens = baselineMissing || !fp ? null : invalidatedTokensFor(cmp.relation, cmp.firstDifferencePointer, fp);
    const penaltyTokens = invalidatedTokens === null ? null : round((1 - cacheWeight) * invalidatedTokens, 1);
    relations[cmp.relation] = (relations[cmp.relation] ?? 0) + 1;
    if (cmp.epochReason) epochReasons[cmp.epochReason] = (epochReasons[cmp.epochReason] ?? 0) + 1;
    if (cmp.firstDifferencePointer) pointerCounts.set(cmp.firstDifferencePointer, (pointerCounts.get(cmp.firstDifferencePointer) ?? 0) + 1);
    if (fp) requestTokens += totalTokens(fp);
    if (invalidatedTokens !== null) { invalidated += invalidatedTokens; penalty += (1 - cacheWeight) * invalidatedTokens; }
    calls.push({
      callId,
      providerId: rec.providerId ?? null,
      modelId: rec.modelId ?? null,
      apiId: rec.apiId ?? null,
      relation: cmp.relation,
      epochReason: cmp.epochReason ?? null,
      baselineCallId: cmp.baselineCallId ?? null,
      firstDifferencePointer: cmp.firstDifferencePointer ?? null,
      request: seg(fp?.request),
      systemPrompt: seg(fp?.systemPrompt),
      tools: seg(fp?.tools),
      thinking: seg(fp?.thinking),
      messages: fp ? fp.messages : [],
      invalidatedPrefixTokens: invalidatedTokens,
      weightedMissPenaltyTokens: penaltyTokens,
    });
    byId.set(callId, rec);
  });
  const divergencePoints = [...pointerCounts.entries()]
    .map(([firstDifferencePointer, count]) => ({ firstDifferencePointer, count }))
    .sort((a, b) => b.count - a.count || (a.firstDifferencePointer < b.firstDifferencePointer ? -1 : 1));
  return {
    calls,
    relations,
    epochReasons,
    divergencePoints,
    requestTokens,
    invalidatedPrefixTokens: invalidated,
    weightedMissPenaltyTokens: round(penalty, 1),
    cacheWeight,
    warnings,
  };
}

// ---------------------------------------------------------------------------
// 审计主流程
// ---------------------------------------------------------------------------
function auditHarness(harness, detected, config, sessions) {
  const availability = config?.availability ?? detected?.availability ?? 'missing';
  const rootDir = config?.rootDir ?? detected?.rootDir ?? null;
  const list = Array.isArray(sessions) ? sessions : [];
  const instructions = Array.isArray(config?.instructions) ? config.instructions : [];
  const warnings = [];
  for (const w of Array.isArray(config?.warnings) ? config.warnings : []) warnings.push(String(w));
  for (const s of list) for (const w of Array.isArray(s?.warnings) ? s.warnings : []) warnings.push(`${s.sessionId ?? 'session'}: ${String(w)}`);
  return {
    harness,
    availability,
    rootDir,
    staticInjectionRisk: auditStaticInjectionRisk(config),
    prefixTax: {
      instructionFiles: instructions.length,
      instructionsBytes: sum(instructions.map((i) => toCount(i?.bytes) ?? 0)),
      instructionsTokens: sum(instructions.map((i) => toCount(i?.estimatedTokens) ?? 0)),
      skills: Array.isArray(config?.skills) ? config.skills.length : 0,
      mcpServers: Array.isArray(config?.mcpServers) ? config.mcpServers.length : 0,
      hooks: Array.isArray(config?.hooks) ? config.hooks.length : 0,
    },
    cacheHitRate: computeCacheHitRate(list),
    sessionCount: list.length,
    sessions: summarizeSessions(list),
    warnings,
  };
}

/**
 * 维度 1 审计。
 * @param {{harnesses?: string[]|string, homeDir?: string|null, days?: number, maxSessions?: number, sinceMs?: number, nowMs?: number,
 *   cacheWeight?: number, payloadsPath?: string|null, configs?: Record<string, any>, sessions?: Record<string, any[]>}} [opts]
 *   `configs` / `sessions` 用于注入已加载的 IR（测试或批处理），缺省经 adapters 读取。
 */
export function auditPrefixCache(opts = {}) {
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const homeDir = typeof opts.homeDir === 'string' && opts.homeDir.trim() ? opts.homeDir : null;
  const harnesses = resolveHarnessList(opts.harnesses);
  const days = Number.isFinite(opts.days) && opts.days > 0 ? opts.days : 30;
  const maxSessions = Number.isInteger(opts.maxSessions) && opts.maxSessions > 0 ? opts.maxSessions : 200;
  const sinceMs = Number.isFinite(opts.sinceMs) ? Math.round(opts.sinceMs) : Math.round(nowMs - days * DAY_MS);
  const cacheWeight = clampCacheWeight(opts.cacheWeight);
  const injectedConfigs = isPlainObject(opts.configs) ? opts.configs : {};
  const injectedSessions = isPlainObject(opts.sessions) ? opts.sessions : {};
  const fullyInjected = harnesses.every((h) => injectedConfigs[h] && injectedSessions[h]);
  const detected = fullyInjected ? null : detectHarnesses({ homeDir });
  const warnings = [];

  const report = {
    tool: TOOL_NAME,
    dimension: 1,
    title: '维度 1：前缀缓存稳定性',
    generatedAt: new Date(nowMs).toISOString(),
    window: { days, maxSessions, sinceMs },
    cacheWeight,
    provenance: PROVENANCE,
    harnesses: [],
    payloads: null,
    warnings,
  };

  for (const harness of harnesses) {
    let config = injectedConfigs[harness] ?? null;
    let sessions = injectedSessions[harness] ?? null;
    if (!config) {
      try { config = loadHarnessConfig(harness, { homeDir }); } catch (e) { warnings.push(`${harness}: 加载配置失败（${e.message}）`); }
    }
    if (!sessions) {
      try { sessions = loadHarnessSessions(harness, { homeDir, sinceMs, maxSessions }); } catch (e) { warnings.push(`${harness}: 加载轨迹失败（${e.message}）`); sessions = []; }
    }
    report.harnesses.push(auditHarness(harness, detected?.[harness] ?? null, config, sessions));
  }

  const payloadsPath = typeof opts.payloadsPath === 'string' ? opts.payloadsPath.trim() : '';
  if (payloadsPath) {
    const st = statSafe(payloadsPath);
    if (!st?.isFile()) {
      warnings.push(`${basename(payloadsPath)}: payloads 文件不存在或不是普通文件`);
    } else {
      const { records, warnings: readWarnings } = readJsonlSafe(payloadsPath);
      warnings.push(...readWarnings);
      report.payloads = { path: payloadsPath, ...auditPayloadDrift(records, { cacheWeight }) };
    }
  }
  return report;
}

// ---------------------------------------------------------------------------
// Markdown 渲染
// ---------------------------------------------------------------------------
const pct = (x) => (x === null || x === undefined ? 'n/a' : `${(x * 100).toFixed(1)}%`);
const code = (s) => `\`${String(s ?? '').replaceAll('|', '\\|').replaceAll('`', '')}\``;

export function renderMarkdown(report) {
  const lines = [];
  lines.push(`# ${report.title ?? '维度 1：前缀缓存稳定性'}`, '');
  lines.push(`- 生成时间：${report.generatedAt}`);
  lines.push(`- 统计窗口：最近 ${report.window.days} 天（起点 ${new Date(report.window.sinceMs).toISOString()}），每宿主最多 ${report.window.maxSessions} 个会话`);
  lines.push(`- 缓存写放大系数 α_c：${report.cacheWeight}（Δτ = (1 - α_c) · L_invalidated，均为估算）`);
  lines.push(`- 算法来源：${report.provenance}`, '');
  lines.push('## 静态动态注入风险与动态缓存命中率', '',
    '| Harness | 可用性 | 注入风险 | 扫描文件数 | 命中率（加权） | 命中率（轮次均值） | cache_write 合计 | 输入下降次数 | provider / 估算轮次 |',
    '|---|---|---|---|---|---|---|---|---|');
  for (const h of report.harnesses) {
    const hr = h.cacheHitRate;
    lines.push(`| ${h.harness} | ${h.availability} | ${h.staticInjectionRisk.riskLevel} | ${h.staticInjectionRisk.scannedFiles} | ${pct(hr.weightedHitRate)} | ${pct(hr.turnMeanHitRate)} | ${hr.cacheWriteTokens ?? 'n/a'} | ${hr.inputTokenDrops} | ${hr.providerTurns} / ${hr.estimatedTurns} |`);
  }
  lines.push('');
  const findings = report.harnesses.flatMap((h) => h.staticInjectionRisk.findings.map((f) => ({ harness: h.harness, ...f })));
  if (findings.length) {
    lines.push('### 动态注入命中（仅模式名与行号，不含规则原文）', '', '| Harness | 文件 | 行 | 模式 |', '|---|---|---|---|');
    for (const f of findings) lines.push(`| ${f.harness} | ${code(f.path)} | ${f.line} | ${f.pattern} |`);
    lines.push('');
  }
  const low = report.harnesses.flatMap((h) => h.sessions.map((s) => ({ harness: h.harness, ...s }))).sort((a, b) => (a.weightedHitRate ?? 2) - (b.weightedHitRate ?? 2)).slice(0, 10);
  if (low.length) {
    lines.push('### 命中率最低的主会话（Top 10）', '', '| Harness | 会话 | provider 轮次 | 命中率（加权） | 输入下降次数 |', '|---|---|---|---|---|');
    for (const s of low) lines.push(`| ${s.harness} | ${code(s.sessionId)} | ${s.turns} | ${pct(s.weightedHitRate)} | ${s.inputTokenDrops} |`);
    lines.push('');
  }
  if (report.payloads) {
    const p = report.payloads;
    lines.push('## --payloads 逐 Call 前缀漂移', '',
      `- 文件：${code(p.path)}；Call 数：${p.calls.length}；缓存写放大系数 α_c：${p.cacheWeight}`,
      `- 关系分布：IDENTICAL ${p.relations.IDENTICAL} / APPEND_ONLY ${p.relations.APPEND_ONLY} / DIVERGED ${p.relations.DIVERGED} / EPOCH_START ${p.relations.EPOCH_START} / NOT_COMPARABLE ${p.relations.NOT_COMPARABLE}`,
      `- EPOCH 原因：${Object.entries(p.epochReasons).filter(([, n]) => n > 0).map(([k, n]) => `${k} ${n}`).join('，') || '无'}`,
      `- 请求总量（估算 Token）：${p.requestTokens}；失效前缀合计：${p.invalidatedPrefixTokens}；未命中加权损失 Δτ 合计：${p.weightedMissPenaltyTokens}`, '');
    if (p.divergencePoints.length) {
      lines.push('| 首个不等指针 | 次数 |', '|---|---|');
      for (const d of p.divergencePoints) lines.push(`| ${code(d.firstDifferencePointer)} | ${d.count} |`);
      lines.push('');
    }
    lines.push('| Call | 关系 | 原因 / 指针 | 基线 | 请求 sha256 前 12 位 | 请求字节 / 估算 Token | 失效前缀 Token | Δτ |', '|---|---|---|---|---|---|---|---|');
    for (const c of p.calls) {
      const reason = c.epochReason ?? c.firstDifferencePointer ?? '';
      lines.push(`| ${code(c.callId)} | ${c.relation} | ${code(reason)} | ${code(c.baselineCallId ?? '-')} | ${c.request.sha256 ? c.request.sha256.slice(0, 12) : 'n/a'} | ${c.request.bytes} / ${c.request.estimatedTokens} | ${c.invalidatedPrefixTokens ?? 'n/a'} | ${c.weightedMissPenaltyTokens ?? 'n/a'} |`);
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
export const USAGE = `用法：node "<EVAL_ROOT>/scripts/prefix-cache-audit.mjs" [选项]

维度 1：前缀缓存稳定性审计。只读，不修改任何配置；--payloads 模式仅输出 pointer、SHA-256 与字节 / Token 长度。

选项：
  --harness <a|a,b|all>     目标 Harness（可重复；默认 all：${SUPPORTED_HARNESSES.join(' | ')}）
  --home <dir>              以 <dir> 代替 ~ 作为各 Harness 根目录（封闭性测试用）
  --days <n>                统计窗口天数（默认 30）
  --max-sessions <n>        每宿主最多读取的会话数（默认 200）
  --payloads <jsonl>        逐 Call 前缀漂移：每行 {callId, providerId, modelId, apiId, captureEpoch, requestJson[, baselineCallId]}
  --cache-weight <0..1>     缓存写放大系数 α_c（默认 ${DEFAULT_CACHE_WEIGHT}）
  --json | --markdown       输出格式（默认 json；亦可用 --format json|markdown）
  --help                    显示本帮助

输出：JSON 已统一脱敏；退出码 0 成功，1 参数或环境错误。
`;

function parseWeightArg(raw, name) {
  if (raw === undefined || raw === true) throw new Error(`${name} 需要一个 [0, 1] 内的数值`);
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 1) throw new Error(`${name} 必须是 [0, 1] 内的数值，收到: ${raw}`);
  return n;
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
    for (const k of Object.keys(extra)) if (k !== '_' && !['payloads', 'cache-weight'].includes(k)) throw new Error(`不支持的参数: --${k}`);
    const payloadsPath = extra.payloads === undefined ? null : parsePathArg(extra.payloads, '--payloads');
    const cacheWeight = extra['cache-weight'] === undefined ? DEFAULT_CACHE_WEIGHT : parseWeightArg(extra['cache-weight'], '--cache-weight');
    const report = auditPrefixCache({
      harnesses: args.harness, homeDir: args.home, days: args.days, maxSessions: args.maxSessions, payloadsPath, cacheWeight,
    });
    const safe = redactDeep(report);
    io.stdout.write(args.format === 'markdown' ? renderMarkdown(safe) : `${JSON.stringify(safe, null, 2)}\n`);
    return 0;
  } catch (e) {
    io.stderr.write(`${JSON.stringify(redactDeep({ tool: TOOL_NAME, error: e && e.message ? String(e.message) : String(e) }))}\n`);
    return 1;
  }
}

function parsePathArg(raw, name) {
  if (raw === true || typeof raw !== 'string' || !raw.trim()) throw new Error(`${name} 需要一个文件路径`);
  return raw;
}

if (isMainModule(import.meta.url, process.argv[1])) {
  process.exitCode = runCli(process.argv.slice(2));
}
