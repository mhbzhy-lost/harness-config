// Codex CLI 适配器：配置 `~/.codex/{config.toml, AGENTS.md, hooks.json, skills/}`，
// 轨迹 `sessions/YYYY/MM/DD/rollout-*.jsonl|.zst`（.zst 经 zstd -dc 解压，stdout 上限 64 MiB）。
// 禁读：`auth.json`、TOML 的 `env` / `[mcp_servers.*.env]` / `http_headers`；工具参数与用户正文一律不进入 IR。

import { existsSync } from 'node:fs';
import { join, basename } from 'node:path';

import {
  createEmptyConfigSnapshot, createEmptySession, makeTurn, makeToolCall, resolveRootDir, statSafe, listDirSafe,
  readJsonSafe, readTextSafe, describeInstruction, describeSkill, describeMcpServer, collectHooks, readJsonlSafe,
  readZstdJsonlSafe, toCount, toMillis, visibleChars, estimateTokens, classifyToolCategory, parseMcpToolName,
  isSensitiveKey, normalizeWindow, sliceSessions, inWindow, finalizeSession,
} from '../ir.mjs';

export const HARNESS = 'codex';
/** 环境变量：`--home` 存在时严格忽略。 */
export const ROOT_ENV = 'CODEX_HOME';
/** TOML 中值一律不解析进内存的键（凭据载体）。 */
const SKIP_VALUE_KEYS = new Set(['env', 'http_headers', 'httpheaders', 'environment', 'headers']);

export function resolveDirs({ homeDir } = {}) {
  const rootDir = resolveRootDir(homeDir, ROOT_ENV, '.codex');
  return { rootDir, sessionsDir: join(rootDir, 'sessions') };
}

function signalPath(rootDir, p) {
  return p.startsWith(rootDir) ? `.codex${p.slice(rootDir.length)}` : p;
}

export function detect(opts = {}) {
  const { rootDir, sessionsDir } = resolveDirs(opts);
  const signals = [];
  let availability = 'missing';
  if (statSafe(rootDir)?.isDirectory()) {
    availability = 'partial';
    for (const p of [join(rootDir, 'config.toml'), join(rootDir, 'AGENTS.md'), sessionsDir]) {
      if (existsSync(p)) signals.push(signalPath(rootDir, p));
    }
    if (signals.length) availability = 'present';
  }
  return { harness: HARNESS, availability, rootDir, signals };
}

// ---------------------------------------------------------------------------
// 最小 TOML 解析：表 / 数组表 / 带引号键 / 基本与字面字符串（含多行）/ 数组 / 内联表 / 布尔与数字。
// 键名命中 SKIP_VALUE_KEYS 或 isSensitiveKey 时值以 '[REDACTED]' 占位，绝不进入内存对象。
// ---------------------------------------------------------------------------
function navigate(root, parts, { create }) {
  let node = root;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const key = parts[i];
    if (node[key] === undefined) { if (!create) return undefined; node[key] = {}; }
    else if (Array.isArray(node[key])) {
      if (!node[key].length) { if (!create) return undefined; node[key].push({}); }
      node = node[key];
    }
    node = Array.isArray(node[key]) ? node[key][node[key].length - 1] : node[key];
  }
  return node;
}

export function parseToml(text) {
  const src = typeof text === 'string' ? text : '';
  const root = {};
  let current = root;
  let i = 0;
  const n = src.length;
  const skipInlineWs = () => { while (i < n && (src[i] === ' ' || src[i] === '\t')) i += 1; };
  const skipTrivia = () => {
    for (;;) {
      if (i >= n) return;
      if (/\s/.test(src[i])) { i += 1; continue; }
      if (src[i] === '#') { while (i < n && src[i] !== '\n') i += 1; continue; }
      return;
    }
  };
  const parseBasicString = () => {
    i += 1;
    let out = '';
    while (i < n && src[i] !== '"') {
      if (src[i] === '\\' && i + 1 < n) {
        const c = src[i + 1];
        const map = { n: '\n', t: '\t', r: '\r', '"': '"', '\\': '\\', b: '\b', f: '\f' };
        if (c === 'u' || c === 'U') {
          const len = c === 'u' ? 4 : 8;
          out += String.fromCodePoint(parseInt(src.slice(i + 2, i + 2 + len), 16));
          i += 2 + len;
        } else { out += map[c] ?? c; i += 2; }
      } else { out += src[i]; i += 1; }
    }
    i += 1;
    return out;
  };
  const parseLiteralString = () => {
    i += 1;
    const j = src.indexOf("'", i);
    const out = src.slice(i, j === -1 ? n : j);
    i = j === -1 ? n : j + 1;
    return out;
  };
  const parseMultiline = (quote) => {
    i += 3;
    const end = src.indexOf(quote.repeat(3), i);
    let body = src.slice(i, end === -1 ? n : end);
    i = end === -1 ? n : end + 3;
    if (body.startsWith('\n')) body = body.slice(1);
    return quote === '"' ? body.replace(/\\\n\s*/g, '') : body;
  };
  const parseString = () => {
    const q = src[i];
    if (src.startsWith(q.repeat(3), i)) return parseMultiline(q);
    return q === '"' ? parseBasicString() : parseLiteralString();
  };
  const parseArray = () => {
    i += 1;
    const out = [];
    for (;;) {
      skipTrivia();
      if (i >= n || src[i] === ']') { i += 1; return out; }
      out.push(parseValue());
      skipTrivia();
      if (src[i] === ',') i += 1;
    }
  };
  const parseInlineTable = () => {
    i += 1;
    const table = {};
    for (;;) {
      skipInlineWs();
      if (i >= n || src[i] === '}') { i += 1; return table; }
      const parts = parseKey();
      skipInlineWs();
      if (src[i] === '=') i += 1;
      skipInlineWs();
      assign(table, parts, parseValue());
      skipInlineWs();
      if (src[i] === ',') i += 1;
    }
  };
  const parseValue = () => {
    skipInlineWs();
    const c = src[i];
    if (c === '"' || c === "'") return parseString();
    if (c === '[') return parseArray();
    if (c === '{') return parseInlineTable();
    let j = i;
    while (j < n && !/[\s,#\]\}\n]/.test(src[j])) j += 1;
    const raw = src.slice(i, j);
    i = j;
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    const num = raw.replace(/_/g, '');
    if (/^[+-]?\d+$/.test(num)) return parseInt(num, 10);
    if (/^[+-]?(\d+\.\d+|\d+)([eE][+-]?\d+)?$/.test(num) && /[.eE]/.test(num)) return Number(num);
    return raw;
  };
  const parseKey = () => {
    const parts = [];
    for (;;) {
      skipInlineWs();
      const c = src[i];
      if (c === '"' || c === "'") parts.push(parseString());
      else {
        const m = /^[A-Za-z0-9_-]+/.exec(src.slice(i));
        if (!m) throw new Error(`TOML 键名非法（偏移 ${i}）`);
        parts.push(m[0]);
        i += m[0].length;
      }
      skipInlineWs();
      if (src[i] === '.') { i += 1; continue; }
      return parts;
    }
  };
  const assign = (table, parts, value) => {
    const parent = parts.length > 1 ? navigate(table, parts, { create: true }) : table;
    if (parent === undefined || typeof parent !== 'object') return;
    const last = parts[parts.length - 1];
    const norm = String(last).toLowerCase().replace(/[^a-z0-9]/g, '');
    parent[last] = SKIP_VALUE_KEYS.has(norm) || isSensitiveKey(last) ? '[REDACTED]' : value;
  };
  while (i < n) {
    skipTrivia();
    if (i >= n) break;
    if (src[i] === '[') {
      const isArray = src[i + 1] === '[';
      i += isArray ? 2 : 1;
      const parts = parseKey();
      skipInlineWs();
      if (src[i] === ']') i += isArray ? 2 : 1;
      const parent = navigate(root, parts, { create: true });
      const last = parts[parts.length - 1];
      if (isArray) {
        if (!Array.isArray(parent[last])) parent[last] = [];
        parent[last].push({});
        current = parent[last][parent[last].length - 1];
      } else {
        if (parent[last] === undefined || typeof parent[last] !== 'object') parent[last] = {};
        current = parent[last];
      }
      continue;
    }
    const parts = parseKey();
    skipInlineWs();
    if (src[i] === '=') i += 1;
    skipInlineWs();
    assign(current, parts, parseValue());
  }
  return root;
}

function asString(v) {
  return typeof v === 'string' && v ? v : null;
}

/** 加载 Codex ConfigSnapshot（不读取 auth.json；TOML 的 env/http_headers 不进入 IR）。 */
export function loadConfig(opts = {}) {
  const snap = createEmptyConfigSnapshot(HARNESS);
  const det = detect(opts);
  snap.availability = det.availability;
  if (det.availability === 'missing') return snap;
  const { rootDir } = resolveDirs(opts);
  snap.rootDir = rootDir;

  const agentsMd = join(rootDir, 'AGENTS.md');
  if (existsSync(agentsMd)) snap.instructions.push(describeInstruction(agentsMd, 'global'));

  const skillsDir = join(rootDir, 'skills');
  for (const d of listDirSafe(skillsDir)) {
    const full = join(skillsDir, d);
    if (statSafe(full)?.isDirectory() && existsSync(join(full, 'SKILL.md'))) snap.skills.push(describeSkill(full));
  }

  const tomlText = readTextSafe(join(rootDir, 'config.toml'));
  const cfg = tomlText === null ? {} : safeParseToml(tomlText, snap.warnings);
  const servers = cfg.mcp_servers && typeof cfg.mcp_servers === 'object' ? cfg.mcp_servers : {};
  for (const [name, server] of Object.entries(servers)) {
    if (server && typeof server === 'object') snap.mcpServers.push(describeMcpServer(name, server));
  }

  const hooksJson = readJsonSafe(join(rootDir, 'hooks.json'));
  snap.hooks.push(...collectHooks(hooksJson?.hooks ?? hooksJson, 'hooks.json'));

  snap.routing.model = asString(cfg.model);
  snap.routing.reasoningEffort = asString(cfg.model_reasoning_effort);
  const approval = cfg.approval_policy;
  snap.resilience.hasPermissionGate = approval === 'never' ? false : asString(approval) ? true : null;
  snap.resilience.hasHookGuard = snap.hooks.length > 0;
  if (typeof cfg.model_auto_compact_token_limit === 'number') snap.resilience.hasAutoCompaction = cfg.model_auto_compact_token_limit > 0;
  return snap;
}

function safeParseToml(text, warnings) {
  try {
    return parseToml(text);
  } catch (e) {
    warnings.push(`config.toml: 解析失败（${e.message}），仅使用可解析前缀`);
    try {
    return parseToml(text.split('\n').slice(0, 50).join('\n'));
    } catch {
      return {};
    }
  }
}

/** Codex 用量归一：input_tokens < cached_input_tokens 时相加（+cache_write），否则 input_tokens 已含缓存。 */
export function normalizeCodexUsage(u) {
  const estimated = { tokenSource: 'estimated', inputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, outputTokens: null, reasoningTokens: null };
  if (!u || typeof u !== 'object') return estimated;
  const input = toCount(u.input_tokens);
  const cached = toCount(u.cached_input_tokens ?? u.input_tokens_details?.cached_tokens);
  const cacheWrite = toCount(u.cache_write_input_tokens);
  const output = toCount(u.output_tokens);
  const reasoning = toCount(u.reasoning_output_tokens ?? u.output_tokens_details?.reasoning_tokens);
  if (input === null && cached === null && output === null) return estimated;
  const inp = input ?? 0;
  const c = cached ?? 0;
  return {
    tokenSource: 'provider',
    inputTokens: (inp < c ? inp + c : inp) + (cacheWrite ?? 0),
    cacheReadTokens: cached,
    cacheWriteTokens: cacheWrite,
    outputTokens: output,
    reasoningTokens: reasoning,
  };
}

function dateOfPath(p) {
  const m = /\/(\d{4})[/-](\d{2})[/-](\d{2})\//.exec(p.replace(/\\/g, '/'));
  if (!m) return null;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isNaN(t) ? null : t;
}

function parseRollout(path, zstdBin) {
  const session = createEmptySession(HARNESS, basename(path).replace(/^rollout-/, '').replace(/\.(jsonl|zst)$/i, ''), { sourcePath: path });
  let current = null;
  let currentHasToolResult = false;
  let lastAt = null;
  let sawLastTokenUsage = false;
  const newTurn = (at) => {
    current = makeTurn({ at, model: session.model });
    current.__usage = { last: null, record: null, fallbackUserChars: null, countedUser: false };
    currentHasToolResult = false;
    session.turns.push(current);
    return current;
  };
  // 多步工具循环：工具结果回填后，下一个 assistant 侧条目（= 新一次模型请求）开启新轮
  const stepTurn = (at) => (!current || currentHasToolResult ? newTurn(at) : current);
  const hasUsage = (turn) => Boolean(turn.__usage.last || turn.__usage.record);
  const addUsage = (turn, slot, usage) => {
    if (usage.tokenSource !== 'provider') return;
    const acc = turn.__usage[slot] ??= { inputTokens: 0, cacheReadTokens: null, cacheWriteTokens: null, outputTokens: null, reasoningTokens: null };
    acc.inputTokens += usage.inputTokens;
    for (const k of ['cacheReadTokens', 'cacheWriteTokens', 'outputTokens', 'reasoningTokens']) {
      if (usage[k] !== null) acc[k] = (acc[k] ?? 0) + usage[k];
    }
  };
  const { records, warnings } = path.toLowerCase().endsWith('.zst')
    ? readZstdJsonlSafe(path, { bin: zstdBin })
    : readJsonlSafe(path);
  for (const row of records) {
    if (!row || typeof row !== 'object') continue;
    const at = toMillis(row.timestamp) ?? toMillis(row.payload?.timestamp);
    if (typeof at === 'number') lastAt = lastAt === null ? at : Math.max(lastAt, at);
    const payload = row.payload && typeof row.payload === 'object' ? row.payload : {};
    if (row.type === 'session_meta') {
      if (asString(payload.id)) session.sessionId = payload.id;
      const started = toMillis(payload.timestamp);
      if (started !== null) session.startedAt = started;
      const spawn = payload.source?.subagent?.thread_spawn;
      if (spawn && typeof spawn === 'object') {
        session.parentSessionId = asString(spawn.parent_thread_id) ?? session.parentSessionId;
        session.agentRole = asString(spawn.agent_role) ?? asString(spawn.agent_nickname) ?? 'subagent';
      }
      continue;
    }
    if (row.type === 'turn_context') {
      if (asString(payload.model)) session.model ??= payload.model;
      continue;
    }
    if (row.type === 'compacted' || (row.type === 'event_msg' && payload.type === 'context_compacted')) {
      session.compactions.push({ at, tokensBefore: toCount(payload.tokens_before ?? payload.info?.pre_tokens), tokensAfter: toCount(payload.tokens_after), trigger: asString(payload.trigger ?? payload.info?.trigger) ?? 'auto' });
      continue;
    }
    if (row.type === 'token_usage_record') {
      const turn = current ?? newTurn(at);
      addUsage(turn, 'record', normalizeCodexUsage(payload.usage));
      continue;
    }
    if (row.type === 'event_msg') {
      const kind = String(payload.type ?? '');
      if (kind === 'user_message') {
        // 真实用户消息：无当前轮、上一轮已有 LLM 用量、或当前轮已计入真实用户消息时开启新一轮
        if (!current || hasUsage(current) || current.__usage.countedUser) newTurn(at);
        else if (current.__usage.fallbackUserChars !== null) {
          // 此前暂存的 response_item 回退计数被真实 user_message 取代，避免重复
          current.userVisibleChars -= current.__usage.fallbackUserChars;
          current.userWriteChars -= current.__usage.fallbackUserChars;
          current.__usage.fallbackUserChars = null;
        }
        const chars = visibleChars(payload.message);
        current.userVisibleChars += chars;
        current.userWriteChars += chars;
        current.__usage.countedUser = true;
        continue;
      }
      if (kind === 'token_count') {
        if (payload.info?.last_token_usage && typeof payload.info.last_token_usage === 'object') {
          sawLastTokenUsage = true;
          const turn = current ?? newTurn(at);
          addUsage(turn, 'last', normalizeCodexUsage(payload.info.last_token_usage));
        }
        continue;
      }
      if (kind === 'agent_message') {
        const turn = stepTurn(at);
        turn.assistantVisibleChars += visibleChars(payload.message);
        continue;
      }
      if (kind === 'item_completed' || kind === 'item_started') {
        const item = payload.item && typeof payload.item === 'object' ? payload.item : {};
        const itemType = String(item.type ?? '');
        const turn = current ?? newTurn(at);
        if (/Approval|UserInput|RequestUserInput/i.test(itemType)) turn.hadApprovalOrAsk = true;
        if (itemType === 'McpToolCall') {
          // function_call 已记录同名 MCP 工具时去重，避免双计
          const server = asString(item.server) ?? 'unknown';
          const tool = asString(item.tool) ?? 'unknown';
          if (!turn.toolCalls.some((t) => t.mcpServer === server && t.mcpTool === tool)) {
            session.mcpInvocations.push({ server, tool, turnIndex: turn.index, at });
          }
        }
        continue;
      }
      continue;
    }
    if (row.type === 'response_item') {
      const itemType = String(payload.type ?? '');
      if (itemType === 'function_call_output' || itemType === 'custom_tool_call_output' || itemType === 'local_shell_call_output') {
        // 工具结果：仅标记本轮已完成工具回填，不开启新轮
        if (current) currentHasToolResult = true;
        continue;
      }
      if (itemType === 'function_call' || itemType === 'custom_tool_call' || itemType === 'local_shell_call') {
        const turn = stepTurn(at);
        const name = asString(payload.name) ?? itemType;
        turn.toolCalls.push(makeToolCall(name));
        if (classifyToolCategory(name) === 'ask') turn.hadApprovalOrAsk = true;
        const mcp = parseMcpToolName(name);
        if (mcp) session.mcpInvocations.push({ server: mcp.server, tool: mcp.tool, turnIndex: turn.index, at });
        continue;
      }
      if (itemType === 'message') {
        const text = (Array.isArray(payload.content) ? payload.content : []).map((c) => (typeof c?.text === 'string' ? c.text : '')).join('');
        if (payload.role === 'assistant') {
          const turn = stepTurn(at);
          turn.assistantVisibleChars += visibleChars(text);
        } else if (payload.role === 'user' && !/^<(environment_context|user_instructions|system)/.test(text.trim())) {
          // 旧版 rollout 无 event_msg.user_message：暂存为回退计数；若当前轮已计入真实 user_message 则视为重复，忽略
          if (!current || hasUsage(current)) newTurn(at);
          if (!current.__usage.countedUser) {
            const chars = visibleChars(text);
            current.userVisibleChars += chars;
            current.userWriteChars += chars;
            current.__usage.fallbackUserChars = (current.__usage.fallbackUserChars ?? 0) + chars;
          }
        }
        continue;
      }
    }
  }
  for (const turn of session.turns) {
    const usage = turn.__usage;
    const chosen = sawLastTokenUsage ? usage.last ?? usage.record : usage.record ?? usage.last;
    if (chosen) {
      turn.tokenSource = 'provider';
      Object.assign(turn, chosen);
    } else {
      turn.tokenSource = 'estimated';
      turn.inputTokens = estimateTokens('x'.repeat(turn.userVisibleChars + turn.assistantVisibleChars));
      turn.cacheReadTokens = null;
      turn.cacheWriteTokens = null;
    }
    delete turn.__usage;
  }
  session.warnings.push(...warnings);
  if (lastAt !== null) session.endedAt = lastAt;
  return finalizeSession(session);
}

/** 加载 Codex 轨迹会话（.jsonl 直读，.zst 经注入的 zstd 解压）。 */
export function loadSessions(opts = {}) {
  const { sinceMs, maxSessions } = normalizeWindow(opts);
  const { sessionsDir } = resolveDirs(opts);
  const out = [];
  if (!statSafe(sessionsDir)?.isDirectory()) return out;
  const walk = (dir, depth) => {
    for (const name of listDirSafe(dir)) {
      const p = join(dir, name);
      const st = statSafe(p);
      if (!st) continue;
      if (st.isDirectory()) { if (depth < 3) walk(p, depth + 1); continue; }
      if (!/\.(jsonl|zst)$/i.test(name)) continue;
      if (st.mtimeMs < sinceMs) continue;
      const dirDay = dateOfPath(p);
      if (dirDay !== null && dirDay + 86_400_000 < sinceMs) continue;
      const session = parseRollout(p, opts.zstdBin);
      if (!inWindow(session, sinceMs)) continue;
      out.push(session);
    }
  };
  walk(sessionsDir, 0);
  return sliceSessions(out, maxSessions);
}
