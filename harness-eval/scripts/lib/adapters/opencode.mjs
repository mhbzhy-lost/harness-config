// OpenCode 适配器：配置 `$XDG_CONFIG_HOME/opencode/opencode.json(c)`，轨迹 `$XDG_DATA_HOME/opencode/opencode.db`（SQLite，WAL 模式）。
// SQLite 一律经 querySqliteReadOnly（先复制 .db/-wal 到临时目录再只读打开，finally 清理），仅静态只读 SQL。
// 禁读：`mcp.*.environment` / `headers`、`provider.*.options.apiKey`、compaction `summary` 正文；用户正文与工具参数不进入 IR。

import { existsSync } from 'node:fs';
import { join } from 'node:path';

import {
  createEmptyConfigSnapshot, createEmptySession, makeTurn, makeToolCall, resolveRootDir, statSafe, listDirSafe,
  readJsoncSafe, describeInstruction, describeSkill, describeMcpServer, querySqliteReadOnly, toCount, visibleChars,
  estimateTokens, classifyToolCategory, parseMcpToolName, expandHome, normalizeWindow, sqlStringLiteral, finalizeSession,
} from '../ir.mjs';

export const HARNESS = 'opencode';
/** 环境变量：`--home` 存在时严格忽略。 */
export const CONFIG_ENV = 'XDG_CONFIG_HOME';
export const DATA_ENV = 'XDG_DATA_HOME';

export function resolveDirs({ homeDir } = {}) {
  const configDir = resolveRootDir(homeDir, CONFIG_ENV, join('.config', 'opencode'), 'opencode');
  const dataDir = resolveRootDir(homeDir, DATA_ENV, join('.local', 'share', 'opencode'), join('opencode'));
  return { rootDir: configDir, configDir, dataDir, dbPath: join(dataDir, 'opencode.db') };
}

function configFiles(configDir) {
  return [join(configDir, 'opencode.json'), join(configDir, 'opencode.jsonc')];
}

export function detect(opts = {}) {
  const { configDir, dbPath } = resolveDirs(opts);
  const signals = [];
  let availability = 'missing';
  if (statSafe(configDir)?.isDirectory() || existsSync(dbPath)) {
    availability = 'partial';
    for (const p of [...configFiles(configDir), dbPath]) if (existsSync(p)) signals.push(p.replace(/\\/g, '/').split('/').slice(-3).join('/'));
    if (signals.length) availability = 'present';
  }
  return { harness: HARNESS, availability, rootDir: configDir, signals };
}

function asString(v) {
  return typeof v === 'string' && v ? v : null;
}

/** 技能目录 → 技能条目（目录自身含 SKILL.md 或一级子目录含 SKILL.md）。 */
function skillEntries(dir, homeDir) {
  const full = expandHome(dir, homeDir);
  if (!statSafe(full)?.isDirectory()) return [];
  if (existsSync(join(full, 'SKILL.md'))) return [describeSkill(full)];
  const out = [];
  for (const d of listDirSafe(full)) {
    const sub = join(full, d);
    if (statSafe(sub)?.isDirectory() && existsSync(join(sub, 'SKILL.md'))) out.push(describeSkill(sub));
  }
  return out;
}

/** 加载 OpenCode ConfigSnapshot（不读取 environment/headers/apiKey）。 */
export function loadConfig(opts = {}) {
  const snap = createEmptyConfigSnapshot(HARNESS);
  const det = detect(opts);
  snap.availability = det.availability;
  if (det.availability === 'missing') return snap;
  const { configDir } = resolveDirs(opts);
  snap.rootDir = configDir;
  let cfg = null;
  for (const f of configFiles(configDir)) {
    cfg = readJsoncSafe(f);
    if (cfg) break;
  }
  if (!cfg || typeof cfg !== 'object') {
    if (det.availability === 'present' && !existsSync(resolveDirs(opts).dbPath)) snap.warnings.push('opencode.json(c): 缺失或无法解析');
    return snap;
  }

  for (const entry of Array.isArray(cfg.instructions) ? cfg.instructions : []) {
    if (asString(entry)) snap.instructions.push(describeInstruction(expandHome(entry, opts.homeDir), 'global'));
  }
  for (const dir of Array.isArray(cfg.skills?.paths) ? cfg.skills.paths : []) if (asString(dir)) snap.skills.push(...skillEntries(dir, opts.homeDir));

  const mcp = cfg.mcp && typeof cfg.mcp === 'object' ? cfg.mcp : {};
  for (const [name, server] of Object.entries(mcp)) {
    if (server && typeof server === 'object') snap.mcpServers.push(describeMcpServer(name, server));
  }

  const agents = cfg.agent && typeof cfg.agent === 'object' ? cfg.agent : {};
  for (const [name, agent] of Object.entries(agents)) {
    if (!agent || typeof agent !== 'object') continue;
    const tools = agent.tools && typeof agent.tools === 'object' ? Object.keys(agent.tools).filter((k) => agent.tools[k] !== false) : [];
    snap.agents.push({
      name,
      path: null,
      model: asString(agent.model),
      toolsCount: tools.length,
      estimatedTokens: estimateTokens(typeof agent.prompt === 'string' ? agent.prompt : ''),
    });
    if (agent.mode === 'subagent') snap.routing.subagentTiers.push({ tier: name, model: asString(agent.model) });
  }

  snap.routing.model = asString(cfg.model);
  if (typeof cfg.autocompact === 'boolean') snap.resilience.hasAutoCompaction = cfg.autocompact;
  if (cfg.permission && typeof cfg.permission === 'object') snap.resilience.hasPermissionGate = true;
  return snap;
}

/** OpenCode 用量归一：input + cache.read + cache.write（Spec 4.3 同理归一）。 */
export function normalizeOpenCodeUsage(tokens) {
  const estimated = { tokenSource: 'estimated', inputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, outputTokens: null, reasoningTokens: null };
  if (!tokens || typeof tokens !== 'object') return estimated;
  const input = toCount(tokens.input);
  const cacheRead = toCount(tokens.cache?.read ?? tokens.cache_read);
  const cacheWrite = toCount(tokens.cache?.write ?? tokens.cache_write);
  const output = toCount(tokens.output);
  const reasoning = toCount(tokens.reasoning);
  if (input === null && cacheRead === null && cacheWrite === null && output === null) return estimated;
  return {
    tokenSource: 'provider',
    inputTokens: (input ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0),
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    outputTokens: output,
    reasoningTokens: reasoning,
  };
}

function tableNames(dbPath) {
  const { rows } = querySqliteReadOnly(dbPath, "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name");
  return new Set(rows.map((r) => String(r[0])));
}

function rowsToObjects(res) {
  return res.rows.map((r) => Object.fromEntries(res.columns.map((c, i) => [c, r[i]])));
}

function parseJson(v) {
  if (typeof v !== 'string') return v && typeof v === 'object' ? v : null;
  try {
    return JSON.parse(v);
  } catch {
    return null;
  }
}

function buildSession(row, messages, parts) {
  const session = createEmptySession(HARNESS, asString(row.id) ?? null, { sourcePath: null });
  const isSub = asString(row.parent_id) !== null;
  session.parentSessionId = asString(row.parent_id);
  session.agentRole = asString(row.agent) ?? (isSub ? 'subagent' : 'main');
  session.startedAt = toCount(row.time_created);
  session.endedAt = toCount(row.time_updated) ?? session.startedAt;
  const partsByMessage = new Map();
  for (const part of parts) {
    const list = partsByMessage.get(part.message_id);
    if (list) list.push(part);
    else partsByMessage.set(part.message_id, [part]);
  }
  let current = null;
  let currentHasAssistant = false;
  const newTurn = (at) => {
    current = makeTurn({ at, model: session.model });
    currentHasAssistant = false;
    session.turns.push(current);
    return current;
  };
  for (const msg of messages) {
    const data = parseJson(msg.data) ?? {};
    const at = toCount(msg.time_created) ?? toCount(data.time?.created);
    const type = String(msg.type ?? data.type ?? (data.role === 'assistant' ? 'assistant' : 'user'));
    const msgParts = partsByMessage.get(msg.id) ?? [];
    if (type === 'user') {
      const turn = newTurn(at);
      for (const part of msgParts) {
        const pd = parseJson(part.data);
        if (pd?.type === 'text' && typeof pd.text === 'string') {
          turn.userVisibleChars += visibleChars(pd.text);
          turn.userWriteChars += visibleChars(pd.text);
        }
      }
      continue;
    }
    if (type === 'assistant') {
      // 多步工具循环：每条 assistant 消息（= 一次模型请求）开启新轮；tool part 归属本轮
      if (!current || currentHasAssistant) newTurn(at);
      currentHasAssistant = true;
      const turn = current;
      if (asString(data.model?.id) ?? asString(data.modelID)) {
        turn.model = asString(data.model?.id) ?? asString(data.modelID);
        session.model ??= turn.model;
      }
      for (const part of msgParts) {
        const pd = parseJson(part.data);
        if (!pd || typeof pd !== 'object') continue;
        if (pd.type === 'text' && typeof pd.text === 'string') turn.assistantVisibleChars += visibleChars(pd.text);
        else if (pd.type === 'tool') {
          const name = asString(pd.tool) ?? 'unknown';
          const start = toCount(pd.state?.time?.start);
          const end = toCount(pd.state?.time?.end);
          turn.toolCalls.push(makeToolCall(name, { durationMs: start !== null && end !== null ? end - start : null }));
          if (classifyToolCategory(name) === 'ask') turn.hadApprovalOrAsk = true;
          const mcp = parseMcpToolName(name);
          if (mcp) session.mcpInvocations.push({ server: mcp.server, tool: mcp.tool, turnIndex: turn.index, at });
        }
      }
      const usage = normalizeOpenCodeUsage(data.tokens);
      if (usage.tokenSource === 'provider') {
        turn.tokenSource = 'provider';
        turn.inputTokens = (turn.inputTokens ?? 0) + usage.inputTokens;
        turn.cacheReadTokens = usage.cacheReadTokens === null ? turn.cacheReadTokens : (turn.cacheReadTokens ?? 0) + usage.cacheReadTokens;
        turn.cacheWriteTokens = usage.cacheWriteTokens === null ? turn.cacheWriteTokens : (turn.cacheWriteTokens ?? 0) + usage.cacheWriteTokens;
        turn.outputTokens = usage.outputTokens === null ? turn.outputTokens : (turn.outputTokens ?? 0) + usage.outputTokens;
        turn.reasoningTokens = usage.reasoningTokens === null ? turn.reasoningTokens : (turn.reasoningTokens ?? 0) + usage.reasoningTokens;
      }
      continue;
    }
    if (type === 'compaction') {
      // 仅取 tokens；summary 正文不读取
      session.compactions.push({ at, tokensBefore: toCount(data.tokens?.input), tokensAfter: null, trigger: 'compaction' });
    }
  }
  // 无消息级用量：回退到 session_v2 列
  if (!session.turns.some((t) => t.tokenSource === 'provider')) {
    const usage = normalizeOpenCodeUsage({ input: row.tokens_input, output: row.tokens_output, reasoning: row.tokens_reasoning, cache: { read: row.tokens_cache_read, write: row.tokens_cache_write } });
    if (usage.tokenSource === 'provider') {
      const turn = newTurn(session.endedAt ?? session.startedAt);
      Object.assign(turn, usage);
    }
  }
  for (const turn of session.turns) {
    if (turn.tokenSource !== 'provider') {
      turn.tokenSource = 'estimated';
      turn.inputTokens = estimateTokens('x'.repeat(turn.userVisibleChars + turn.assistantVisibleChars));
      turn.cacheReadTokens = null;
      turn.cacheWriteTokens = null;
    }
  }
  return finalizeSession(session);
}

/** 加载 OpenCode 轨迹会话（SQLite 只读副本）。 */
export function loadSessions(opts = {}) {
  const { sinceMs, maxSessions } = normalizeWindow(opts);
  const { dbPath } = resolveDirs(opts);
  if (!existsSync(dbPath)) return [];
  const label = dbPath.split('/').pop();
  try {
    const tables = tableNames(dbPath);
    const sessionTable = tables.has('session_v2') ? 'session_v2' : tables.has('session') ? 'session' : null;
    if (!sessionTable) return [createEmptySession(HARNESS, null, { warnings: [`${label}: 未找到 session / session_v2 表`] })];
    const sessionCols = sessionTable === 'session_v2'
      ? 'id, parent_id, directory, tokens_input, tokens_output, tokens_reasoning, tokens_cache_read, tokens_cache_write, cost, time_created, time_updated, time_compacting, agent'
      : 'id, parent_id, directory, NULL AS tokens_input, NULL AS tokens_output, NULL AS tokens_reasoning, NULL AS tokens_cache_read, NULL AS tokens_cache_write, NULL AS cost, time_created, time_updated, NULL AS time_compacting, NULL AS agent';
    const sessions = rowsToObjects(querySqliteReadOnly(dbPath, `SELECT ${sessionCols} FROM ${sessionTable} WHERE time_created >= ${sinceMs} ORDER BY time_created DESC`));
    const picked = sessions.slice(0, maxSessions);
    if (!picked.length) return [];
    const idList = picked.map((s) => sqlStringLiteral(s.id)).join(', ');
    const messageTable = tables.has('session_message') ? 'session_message' : tables.has('message_v2') ? 'message_v2' : null;
    const partTable = tables.has('session_part') ? 'session_part' : tables.has('part_v2') ? 'part_v2' : null;
    const messages = new Map();
    const parts = new Map();
    if (messageTable) {
      const msgCols = messageTable === 'session_message' ? 'id, session_id, type, seq, time_created, data' : 'id, session_id, NULL AS type, NULL AS seq, time_created, data';
      for (const m of rowsToObjects(querySqliteReadOnly(dbPath, `SELECT ${msgCols} FROM ${messageTable} WHERE session_id IN (${idList}) ORDER BY session_id, time_created, seq`))) {
        const list = messages.get(m.session_id);
        if (list) list.push(m);
        else messages.set(m.session_id, [m]);
      }
    }
    if (partTable) {
      for (const p of rowsToObjects(querySqliteReadOnly(dbPath, `SELECT message_id, session_id, time_created, data FROM ${partTable} WHERE session_id IN (${idList}) ORDER BY session_id, time_created`))) {
        const list = parts.get(p.session_id);
        if (list) list.push(p);
        else parts.set(p.session_id, [p]);
      }
    }
    return picked.map((row) => buildSession(row, messages.get(row.id) ?? [], parts.get(row.id) ?? []));
  } catch (e) {
    return [createEmptySession(HARNESS, null, { warnings: [`${label}: 只读查询失败（${e.message}）`] })];
  }
}
