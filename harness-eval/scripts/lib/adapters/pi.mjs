// Pi / pi-worker 适配器：配置 `~/.pi/agent/{settings.json, AGENTS.md, agents/, skills/, pi-worker/config.json}`，
// 轨迹 `sessions/<encoded-cwd>/<ts>_<id>.jsonl` 与 pi-worker `tasks/<taskId>.json`（仅取元数据白名单，绝不读 prompt/title 正文）。
// 禁读：`auth.json`、`models.json`（凭据）、pi-worker 任务的 prompt/title/parentSessionTitle/summary/question/options 正文。

import { existsSync } from 'node:fs';
import { join, basename } from 'node:path';

import {
  createEmptyConfigSnapshot, createEmptySession, makeTurn, makeToolCall, resolveRootDir, statSafe, listDirSafe,
  readJsonSafe, describeInstruction, describeSkill, describeAgentFile, describeMcpServer, readJsonlSafe, toCount,
  toMillis, visibleChars, estimateTokens, parseMcpToolName, classifyToolCategory, expandHome, normalizeWindow, sliceSessions,
  inWindow, finalizeSession,
} from '../ir.mjs';

export const HARNESS = 'pi';
/** 环境变量：`--home` 存在时严格忽略。 */
export const ROOT_ENV = 'PI_CODING_AGENT_DIR';
/** pi-worker 任务元数据白名单（其余键一律不投影）。 */
const TASK_META_KEYS = ['taskId', 'cwd', 'parentSessionId', 'status', 'tier', 'model', 'provider', 'thinking', 'createdAt', 'updatedAt', 'lastActivityAt', 'turnCount', 'roundCount', 'stopReason', 'exitCode'];

export function resolveDirs({ homeDir } = {}) {
  const rootDir = resolveRootDir(homeDir, ROOT_ENV, join('.pi', 'agent'));
  return {
    rootDir,
    sessionsDir: join(rootDir, 'sessions'),
    workerDir: join(rootDir, 'pi-worker'),
    tasksDir: join(rootDir, 'pi-worker', 'tasks'),
  };
}

function signalPath(rootDir, p) {
  return p.startsWith(rootDir) ? `.pi/agent${p.slice(rootDir.length)}` : p;
}

export function detect(opts = {}) {
  const { rootDir, sessionsDir, workerDir } = resolveDirs(opts);
  const signals = [];
  let availability = 'missing';
  if (statSafe(rootDir)?.isDirectory()) {
    availability = 'partial';
    for (const p of [join(rootDir, 'settings.json'), join(rootDir, 'AGENTS.md'), sessionsDir, workerDir]) {
      if (existsSync(p)) signals.push(signalPath(rootDir, p));
    }
    if (signals.length) availability = 'present';
  }
  return { harness: HARNESS, availability, rootDir, signals };
}

function asString(v) {
  return typeof v === 'string' && v ? v : null;
}

/** 从 settings.skills[] 取技能路径（字符串或 {path, enabled}）。 */
function skillPathsFromSettings(settings) {
  const out = [];
  for (const entry of Array.isArray(settings?.skills) ? settings.skills : []) {
    if (typeof entry === 'string' && entry) out.push({ path: entry, enabled: true });
    else if (entry && typeof entry === 'object' && asString(entry.path)) out.push({ path: entry.path, enabled: entry.enabled !== false });
  }
  return out;
}

/** 加载 Pi ConfigSnapshot。 */
export function loadConfig(opts = {}) {
  const snap = createEmptyConfigSnapshot(HARNESS);
  const det = detect(opts);
  snap.availability = det.availability;
  if (det.availability === 'missing') return snap;
  const { rootDir } = resolveDirs(opts);
  snap.rootDir = rootDir;
  const settings = readJsonSafe(join(rootDir, 'settings.json')) ?? {};

  const agentsMd = join(rootDir, 'AGENTS.md');
  if (existsSync(agentsMd)) snap.instructions.push(describeInstruction(agentsMd, 'global'));

  // 技能：settings.skills[] 优先；skills/ 目录下未列出的技能目录补充（不读 SKILL.md 以外文件）
  const seen = new Set();
  for (const { path, enabled } of skillPathsFromSettings(settings)) {
    const skill = describeSkill(expandHome(path), { enabled });
    seen.add(skill.path);
    snap.skills.push(skill);
  }
  const skillsDir = join(rootDir, 'skills');
  for (const d of listDirSafe(skillsDir)) {
    const full = join(skillsDir, d);
    if (!statSafe(full)?.isDirectory() || seen.has(full)) continue;
    if (!existsSync(join(full, 'SKILL.md'))) continue;
    snap.skills.push(describeSkill(full));
  }

  const agentsDir = join(rootDir, 'agents');
  for (const f of listDirSafe(agentsDir)) {
    if (/\.md$/i.test(f)) snap.agents.push(describeAgentFile(join(agentsDir, f)));
  }

  // MCP：mcp.json（{ mcpServers } 或直接映射）
  const mcpJson = readJsonSafe(join(rootDir, 'mcp.json'));
  const servers = mcpJson?.mcpServers && typeof mcpJson.mcpServers === 'object' ? mcpJson.mcpServers : (mcpJson ?? {});
  if (mcpJson && typeof mcpJson === 'object') {
    for (const [name, cfg] of Object.entries(servers)) {
      if (cfg && typeof cfg === 'object') snap.mcpServers.push(describeMcpServer(name, cfg));
    }
  }

  // pi-worker：子代理档位与隔离模式
  const workerConfig = readJsonSafe(join(rootDir, 'pi-worker', 'config.json'));
  if (workerConfig && typeof workerConfig === 'object') {
    const tiers = workerConfig.tiers && typeof workerConfig.tiers === 'object' ? workerConfig.tiers : {};
    for (const [tier, cfg] of Object.entries(tiers)) {
      snap.routing.subagentTiers.push({ tier, model: asString(cfg?.model) });
    }
    if (Array.isArray(workerConfig.workerModeExtensions)) snap.resilience.hasSubagentIsolation = workerConfig.workerModeExtensions.length > 0;
  }
  const compaction = settings.compaction;
  snap.resilience.hasAutoCompaction = compaction && typeof compaction === 'object' && compaction.enabled === false ? false : true;
  if (settings.permission && typeof settings.permission === 'object') snap.resilience.hasPermissionGate = true;
  snap.resilience.hasHookGuard = false; // Pi 无原生 hooks，扩展事件不计为守卫
  return snap;
}

/** pi-worker 任务：仅投影白名单元数据，prompt/title/summary/question/options 正文永不进入返回值。 */
export function projectTaskMeta(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const meta = {};
  for (const k of TASK_META_KEYS) if (obj[k] !== undefined) meta[k] = obj[k];
  meta.commandCount = Array.isArray(obj.executedCommands) ? obj.executedCommands.length : null;
  meta.eventCount = Array.isArray(obj.recentEvents) ? obj.recentEvents.length : null;
  return Object.keys(meta).length ? meta : null;
}

function loadWorkerTasks(tasksDir) {
  const map = new Map();
  for (const f of listDirSafe(tasksDir)) {
    if (!f.endsWith('.json')) continue;
    const meta = projectTaskMeta(readJsonSafe(join(tasksDir, f)));
    const id = asString(meta?.taskId) ?? basename(f, '.json');
    if (meta) map.set(id, meta);
  }
  return map;
}

/** Pi 用量归一：按 totalTokens 启发式判断 input 是否已含缓存。 */
export function normalizePiUsage(u) {
  const estimated = { tokenSource: 'estimated', inputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, outputTokens: null, reasoningTokens: null };
  if (!u || typeof u !== 'object') return estimated;
  const input = toCount(u.input);
  const cacheRead = toCount(u.cacheRead);
  const cacheWrite = toCount(u.cacheWrite);
  const output = toCount(u.output);
  const reasoning = toCount(u.reasoning);
  const total = toCount(u.totalTokens);
  if (input === null && cacheRead === null && cacheWrite === null && output === null) return estimated;
  const cr = cacheRead ?? 0;
  const cw = cacheWrite ?? 0;
  let inputTokens;
  if (total !== null && input !== null && input + cr + cw + (output ?? 0) <= total * 1.05 && input < cr) inputTokens = input + cr + cw;
  else inputTokens = Math.max(input ?? 0, cr + cw);
  return { tokenSource: 'provider', inputTokens, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite, outputTokens: output, reasoningTokens: reasoning };
}

/** 消息可见文本长度（仅 text 片段）。 */
function messageChars(content) {
  let n = 0;
  for (const part of Array.isArray(content) ? content : []) {
    if (typeof part === 'string') n += visibleChars(part);
    else if (part && typeof part === 'object' && part.type === 'text') n += visibleChars(part.text);
  }
  return n;
}

function parseSession(path, tasks) {
  const session = createEmptySession(HARNESS, basename(path).replace(/\.jsonl$/i, '').replace(/^\d{4}-\d{2}-\d{2}T[\d-]+_/, ''), { sourcePath: path });
  let current = null;
  let currentHasAssistant = false;
  let lastAt = null;
  const newTurn = (at) => {
    current = makeTurn({ at, model: session.model });
    currentHasAssistant = false;
    session.turns.push(current);
    return current;
  };
  const { warnings } = readJsonlSafe(path, {
    onRecord: (row) => {
      if (!row || typeof row !== 'object') return;
      const at = toMillis(row.timestamp);
      if (typeof at === 'number') lastAt = lastAt === null ? at : Math.max(lastAt, at);
      if (row.type === 'session') {
        if (asString(row.id)) session.sessionId = row.id;
        if (typeof at === 'number') session.startedAt = at;
        return;
      }
      if (row.type === 'model_change') {
        if (asString(row.modelId)) session.model = row.modelId;
        return;
      }
      if (row.type === 'compaction') {
        session.compactions.push({
          at,
          tokensBefore: toCount(row.tokensBefore),
          tokensAfter: toCount(row.tokensAfter),
          trigger: asString(row.trigger) ?? 'compaction',
        });
        return;
      }
      if (row.type !== 'message' || !row.message || typeof row.message !== 'object') return;
      const msg = row.message;
      if (msg.role === 'user') {
        const turn = newTurn(at);
        const chars = messageChars(msg.content);
        turn.userVisibleChars += chars;
        turn.userWriteChars += chars;
        return;
      }
      if (msg.role === 'assistant') {
        // 多步工具循环：每次 assistant（= 一次模型请求）开启新轮；toolResult 回填到紧邻的前一个 assistant 轮
        if (!current || currentHasAssistant) newTurn(at);
        currentHasAssistant = true;
        const turn = current;
        turn.assistantVisibleChars += messageChars(msg.content);
        if (asString(msg.model)) { turn.model = msg.model; session.model ??= msg.model; }
        for (const part of Array.isArray(msg.content) ? msg.content : []) {
          if (!part || typeof part !== 'object' || part.type !== 'toolCall') continue;
          const name = asString(part.name) ?? 'unknown';
          turn.toolCalls.push(makeToolCall(name, { callId: asString(part.id) ?? asString(part.toolCallId) }));
          if (classifyToolCategory(name) === 'ask') turn.hadApprovalOrAsk = true;
          const mcp = parseMcpToolName(name);
          if (mcp) session.mcpInvocations.push({ server: mcp.server, tool: mcp.tool, turnIndex: turn.index, at });
        }
        const usage = normalizePiUsage(msg.usage);
        if (usage.tokenSource === 'provider') {
          turn.tokenSource = 'provider';
          turn.inputTokens = (turn.inputTokens ?? 0) + usage.inputTokens;
          turn.cacheReadTokens = usage.cacheReadTokens === null ? turn.cacheReadTokens : (turn.cacheReadTokens ?? 0) + usage.cacheReadTokens;
          turn.cacheWriteTokens = usage.cacheWriteTokens === null ? turn.cacheWriteTokens : (turn.cacheWriteTokens ?? 0) + usage.cacheWriteTokens;
          turn.outputTokens = usage.outputTokens === null ? turn.outputTokens : (turn.outputTokens ?? 0) + usage.outputTokens;
          turn.reasoningTokens = usage.reasoningTokens === null ? turn.reasoningTokens : (turn.reasoningTokens ?? 0) + usage.reasoningTokens;
        }
        return;
      }
      // toolResult / 其他角色：仅用于 toolCall 时长回填，不读取正文
      if (msg.role === 'toolResult' && current && toCount(msg.durationMs) !== null) {
        const call = current.toolCalls.find((t) => t.callId === msg.toolCallId);
        if (call) call.durationMs = toCount(msg.durationMs);
      }
    },
  });
  for (const turn of session.turns) {
    if (turn.tokenSource !== 'provider') {
      turn.tokenSource = 'estimated';
      turn.inputTokens = estimateFromChars(turn);
      turn.cacheReadTokens = null;
      turn.cacheWriteTokens = null;
    }
    for (const call of turn.toolCalls) delete call.callId;
  }
  session.warnings.push(...warnings);
  if (lastAt !== null) session.endedAt = lastAt;
  const task = tasks.get(session.sessionId);
  if (task) {
    session.parentSessionId = asString(task.parentSessionId);
    session.agentRole = asString(task.tier) ?? 'main';
    session.reported = {
      turns: toCount(task.turnCount),
      rounds: toCount(task.roundCount),
      commands: toCount(task.commandCount),
      status: asString(task.status),
    };
  }
  return finalizeSession(session);
}

function estimateFromChars(turn) {
  return estimateTokens('x'.repeat(turn.userVisibleChars + turn.assistantVisibleChars));
}

/** 加载 Pi 轨迹会话，并按 sessionId === taskId 关联 pi-worker 任务元数据。 */
export function loadSessions(opts = {}) {
  const { sinceMs, maxSessions } = normalizeWindow(opts);
  const { sessionsDir, tasksDir } = resolveDirs(opts);
  const out = [];
  if (!statSafe(sessionsDir)?.isDirectory()) return out;
  const tasks = statSafe(tasksDir)?.isDirectory() ? loadWorkerTasks(tasksDir) : new Map();
  for (const cwdDir of listDirSafe(sessionsDir)) {
    const full = join(sessionsDir, cwdDir);
    if (!statSafe(full)?.isDirectory()) continue;
    for (const f of listDirSafe(full)) {
      if (!f.endsWith('.jsonl')) continue;
      const p = join(full, f);
      const st = statSafe(p);
      if (!st?.isFile() || st.mtimeMs < sinceMs) continue;
      const session = parseSession(p, tasks);
      if (!inWindow(session, sinceMs)) continue;
      out.push(session);
    }
  }
  return sliceSessions(out, maxSessions);
}
