// Pi / pi-worker 适配器：配置 `~/.pi/agent/{settings.json, AGENTS.md, agents/, skills/, pi-worker/config.json}`，
// 轨迹 `sessions/<encoded-cwd>/<ts>_<id>.jsonl`（交互式）与 `pi-worker/sessions/<ts>_<taskId>.jsonl`（worker 平铺布局），
// 关联 pi-worker `tasks/<taskId>.json`（仅取元数据白名单，绝不读 prompt/title 正文）。
// 禁读：`auth.json`、`models.json`（凭据）、pi-worker 任务的 prompt/title/parentSessionTitle/summary/question/options 正文。

import { existsSync } from 'node:fs';
import { join, basename } from 'node:path';
import { homedir } from 'node:os';

import {
  createEmptyConfigSnapshot, createEmptySession, makeTurn, makeToolCall, resolveRootDir, statSafe, listDirSafe,
  readJsonSafe, describeInstruction, describeSkillPath, pathDedupKey, describeAgentFile, describeMcpServer, mcpServersOf, readJsonlSafe, toCount,
  toMillis, visibleChars, estimateTokens, parseMcpToolName, classifyToolCategory, normalizeWindow, sliceSessions,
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
    workerSessionsDir: join(rootDir, 'pi-worker', 'sessions'),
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

/**
 * 扩展 / 包条目 → 小写标识名：路径取 basename 去扩展名；`npm:` / `git:` 取包名或仓库末段并去版本 / ref。
 * 只读条目的路径 / 包名字符串，绝不执行或读取扩展内容。
 */
export function extensionIdentifier(entry) {
  let s = null;
  if (typeof entry === 'string') s = entry;
  else if (entry && typeof entry === 'object') s = asString(entry.source) ?? asString(entry.name) ?? asString(entry.path);
  if (!s) return null;
  s = s.trim().replace(/^(?:npm|git):/i, '').replace(/[#@][^#/]*$/, '').replace(/[/\\]+$/, '');
  return basename(s).replace(/\.(?:mjs|cjs|js|ts|git)$/i, '').toLowerCase() || null;
}

/** pi-worker 档位：兼容 `{ model, candidates }` 与直接候选列表 `[{ model, provider }]`；返回主模型与候选数。 */
function tierOf(cfg) {
  const list = Array.isArray(cfg) ? cfg.filter((c) => c && typeof c === 'object') : [];
  const candidates = list.length ? list : Array.isArray(cfg?.candidates) ? cfg.candidates.filter((c) => c && typeof c === 'object') : [];
  return { model: asString(cfg?.model) ?? asString(candidates[0]?.model), candidates: candidates.length };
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
  // `--home` 隔离：`~` 与 <home>/.agents 一律以 homeDir 为基准，未传时才回退真实 $HOME
  const homeDir = opts.homeDir ?? homedir();

  const agentsMd = join(rootDir, 'AGENTS.md');
  if (existsSync(agentsMd)) snap.instructions.push(describeInstruction(agentsMd, 'global'));

  // 技能：settings.skills[]（技能目录 / SKILL.md / 技能容器目录）→ <rootDir>/skills/ → <home>/.agents/plugins/*/skills/ → <home>/.agents/skills/；按规范化路径去重，绝不扫描 harness-eval/
  const seen = new Set();
  const addSkills = (entries) => {
    for (const s of entries) {
      const key = pathDedupKey(s.path);
      if (seen.has(key)) continue;
      seen.add(key);
      snap.skills.push(s);
    }
  };
  for (const { path, enabled } of skillPathsFromSettings(settings)) addSkills(describeSkillPath(path, { homeDir, enabled }));
  addSkills(describeSkillPath(join(rootDir, 'skills'), { homeDir }));

  const agentsDir = join(rootDir, 'agents');
  for (const f of listDirSafe(agentsDir)) {
    if (/\.md$/i.test(f)) snap.agents.push(describeAgentFile(join(agentsDir, f)));
  }

  // MCP：<rootDir>/mcp.json（{ mcpServers } 或直接映射）+ <home>/.agents/plugins/<plugin>/(mcp_config.json || mcp.json)，按 server 名去重；凭据不进入 IR
  const servers = new Map(Object.entries(mcpServersOf(readJsonSafe(join(rootDir, 'mcp.json')))));
  const agentsHome = join(homeDir, '.agents');
  const pluginsDir = join(agentsHome, 'plugins');
  for (const plugin of listDirSafe(pluginsDir)) {
    const dir = join(pluginsDir, plugin);
    if (!statSafe(dir)?.isDirectory()) continue;
    addSkills(describeSkillPath(join(dir, 'skills'), { homeDir }));
    const mcp = readJsonSafe(join(dir, 'mcp_config.json')) ?? readJsonSafe(join(dir, 'mcp.json'));
    for (const [name, cfg] of Object.entries(mcpServersOf(mcp))) if (!servers.has(name)) servers.set(name, cfg);
  }
  for (const [name, cfg] of servers) snap.mcpServers.push(describeMcpServer(name, cfg));
  addSkills(describeSkillPath(join(agentsHome, 'skills'), { homeDir }));

  // pi-worker：子代理档位（兼容候选列表）与隔离模式
  const workerConfig = readJsonSafe(join(rootDir, 'pi-worker', 'config.json'));
  let multiCandidateTiers = 0;
  const workerModeExts = Array.isArray(workerConfig?.workerModeExtensions) ? workerConfig.workerModeExtensions : null;
  if (workerConfig && typeof workerConfig === 'object') {
    const tiers = workerConfig.tiers && typeof workerConfig.tiers === 'object' ? workerConfig.tiers : {};
    for (const [tier, cfg] of Object.entries(tiers)) {
      const t = tierOf(cfg);
      snap.routing.subagentTiers.push({ tier, model: t.model });
      if (t.candidates > 1) multiCandidateTiers += 1;
    }
  }

  // 维度 5 静态韧性：由 settings.extensions / packages 标识名、MCP server 名、pi-worker 配置确定性映射；无证据保持 null
  const identifiers = [...(Array.isArray(settings.extensions) ? settings.extensions : []), ...(Array.isArray(settings.packages) ? settings.packages : [])]
    .map(extensionIdentifier).filter(Boolean);
  const hasExt = (re) => identifiers.some((id) => re.test(id));
  const hasMcp = (re) => snap.mcpServers.some((m) => re.test(m.name.toLowerCase()));
  if (workerModeExts?.length || snap.agents.length > 0 || hasExt(/subagent/)) snap.resilience.hasSubagentIsolation = true;
  else if (workerModeExts) snap.resilience.hasSubagentIsolation = false; // 显式空列表：沿用既有判定
  if ((settings.permission && typeof settings.permission === 'object') || hasExt(/security-gates|permission/)) snap.resilience.hasPermissionGate = true;
  if (snap.hooks.length > 0 || hasExt(/security-gates|guard|hook/)) snap.resilience.hasHookGuard = true;
  else snap.resilience.hasHookGuard = false; // Pi 无原生 hooks，无守卫类扩展时不计为守卫
  if (hasExt(/shared-memory|memory|recall|compact-tools|dcp/) || hasMcp(/shared-memory|memory|recall/)) snap.resilience.hasOnDemandRecall = true;
  if (hasExt(/network-recovery|endpoint-fallback|recovery/) || multiCandidateTiers > 0) snap.resilience.hasRecovery = true;

  const compaction = settings.compaction;
  snap.resilience.hasAutoCompaction = compaction && typeof compaction === 'object' && compaction.enabled === false ? false : true;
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

/** 消息可见文本长度（仅 text 片段；顶层字符串亦按可见字符计）。 */
function messageChars(content) {
  if (typeof content === 'string') return visibleChars(content);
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
      // toolResult：按 toolCallId 回填到紧邻的前一个 assistant 轮；无论是否带 durationMs 都回填 outputChars（仅整数字符数，正文不进入 IR）
      if (msg.role === 'toolResult' && current) {
        const call = current.toolCalls.find((t) => t.callId === msg.toolCallId);
        if (!call) return;
        call.outputChars = messageChars(msg.content);
        const durationMs = toCount(msg.durationMs);
        if (durationMs !== null) call.durationMs = durationMs;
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

/** 加载 Pi 轨迹会话（交互式 sessions/<encoded-cwd>/ 与 worker pi-worker/sessions/ 平铺布局），按 sessionId === taskId 关联任务元数据。 */
export function loadSessions(opts = {}) {
  const { sinceMs, maxSessions } = normalizeWindow(opts);
  const { sessionsDir, workerSessionsDir, tasksDir } = resolveDirs(opts);
  const out = [];
  const tasks = statSafe(tasksDir)?.isDirectory() ? loadWorkerTasks(tasksDir) : new Map();
  const files = [];
  for (const cwdDir of listDirSafe(sessionsDir)) {
    const full = join(sessionsDir, cwdDir);
    if (!statSafe(full)?.isDirectory()) continue;
    for (const f of listDirSafe(full)) {
      if (f.endsWith('.jsonl')) files.push({ path: join(full, f), worker: false });
    }
  }
  for (const f of listDirSafe(workerSessionsDir)) {
    if (f.endsWith('.jsonl')) files.push({ path: join(workerSessionsDir, f), worker: true });
  }
  for (const { path: p, worker } of files) {
    const st = statSafe(p);
    if (!st?.isFile() || st.mtimeMs < sinceMs) continue;
    const session = parseSession(p, tasks);
    // worker 目录的会话天然是子会话：任务元数据缺失或无 parentSessionId 时不得归为主会话
    if (worker && (session.parentSessionId === null || session.parentSessionId === undefined)) session.agentRole = 'subagent';
    if (!inWindow(session, sinceMs)) continue;
    out.push(session);
  }
  return sliceSessions(out, maxSessions);
}
