// Qwen Code 适配器：配置 `~/.qwen/{settings.json, QWEN.md, agents/*.md}`，轨迹 `projects/<encoded-cwd>/chats/<id>.jsonl`。
// 禁读：`settings.env`（凭据）、任何凭据文件；用户正文与工具参数一律不进入 IR。

import { existsSync } from 'node:fs';
import { join, basename } from 'node:path';

import {
  createEmptyConfigSnapshot, createEmptySession, makeTurn, makeToolCall, resolveRootDir, statSafe, listDirSafe,
  readJsonSafe, describeInstruction, describeSkill, describeAgentFile, describeMcpServer, collectHooks, readJsonlSafe,
  toCount, toMillis, visibleChars, estimateTokens, classifyToolCategory, parseMcpToolName, expandHome, normalizeWindow,
  sliceSessions, inWindow, finalizeSession,
} from '../ir.mjs';

export const HARNESS = 'qwen';

export function resolveDirs({ homeDir } = {}) {
  const rootDir = resolveRootDir(homeDir, null, '.qwen');
  return { rootDir, projectsDir: join(rootDir, 'projects') };
}

function signalPath(rootDir, p) {
  return p.startsWith(rootDir) ? `.qwen${p.slice(rootDir.length)}` : p;
}

export function detect(opts = {}) {
  const { rootDir, projectsDir } = resolveDirs(opts);
  const signals = [];
  let availability = 'missing';
  if (statSafe(rootDir)?.isDirectory()) {
    availability = 'partial';
    for (const p of [join(rootDir, 'settings.json'), join(rootDir, 'QWEN.md'), projectsDir]) {
      if (existsSync(p)) signals.push(signalPath(rootDir, p));
    }
    if (signals.length) availability = 'present';
  }
  return { harness: HARNESS, availability, rootDir, signals };
}

function asString(v) {
  return typeof v === 'string' && v ? v : null;
}

/** 技能目录 → 技能条目：目录自身含 SKILL.md 视为单个技能，否则枚举一级子目录中的技能。 */
export function describeSkillDirectory(dir, homeDir) {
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

/** 加载 Qwen Code ConfigSnapshot（不读取 settings.env）。 */
export function loadConfig(opts = {}) {
  const snap = createEmptyConfigSnapshot(HARNESS);
  const det = detect(opts);
  snap.availability = det.availability;
  if (det.availability === 'missing') return snap;
  const { rootDir } = resolveDirs(opts);
  snap.rootDir = rootDir;
  const settings = readJsonSafe(join(rootDir, 'settings.json')) ?? {};

  const qw = join(rootDir, 'QWEN.md');
  if (existsSync(qw)) snap.instructions.push(describeInstruction(qw, 'global'));

  const dirs = settings.skills && typeof settings.skills === 'object' && Array.isArray(settings.skills.directories) ? settings.skills.directories : [];
  for (const dir of dirs) if (asString(dir)) snap.skills.push(...describeSkillDirectory(dir, opts.homeDir));

  const agentsDir = join(rootDir, 'agents');
  const seen = new Set();
  for (const f of listDirSafe(agentsDir)) {
    if (!/\.md$/i.test(f)) continue;
    const agent = describeAgentFile(join(agentsDir, f));
    seen.add(agent.name);
    snap.agents.push(agent);
  }
  const agentsCfg = settings.agents && typeof settings.agents === 'object' ? settings.agents : {};
  for (const [name, cfg] of Object.entries(agentsCfg)) {
    if (seen.has(name) || !cfg || typeof cfg !== 'object') continue;
    const tools = Array.isArray(cfg.tools) ? cfg.tools : [];
    snap.agents.push({ name, path: null, model: asString(cfg.model), toolsCount: tools.length, estimatedTokens: 0 });
  }

  snap.hooks.push(...collectHooks(settings.hooks, 'settings.json'));
  // MCP：settings.mcpServers（仅命令摘要 / URL host，env 与 headers 等凭据字段一律不进入 IR）
  const mcpServers = settings.mcpServers && typeof settings.mcpServers === 'object' && !Array.isArray(settings.mcpServers) ? settings.mcpServers : {};
  for (const [name, cfg] of Object.entries(mcpServers)) {
    if (cfg && typeof cfg === 'object') snap.mcpServers.push(describeMcpServer(name, cfg));
  }
  snap.routing.model = asString(settings.model);
  snap.routing.fastModel = asString(settings.fastModel);
  snap.resilience.hasHookGuard = snap.hooks.length > 0;
  if (settings.permissions && typeof settings.permissions === 'object') snap.resilience.hasPermissionGate = true;
  return snap;
}

/** Qwen 用量归一：promptTokenCount 已为完整输入；cachedContentTokenCount 缺失为 null；无 cacheWrite。 */
export function normalizeQwenUsage(m) {
  const estimated = { tokenSource: 'estimated', inputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, outputTokens: null, reasoningTokens: null };
  if (!m || typeof m !== 'object') return estimated;
  const input = toCount(m.promptTokenCount);
  const cached = toCount(m.cachedContentTokenCount);
  const output = toCount(m.candidatesTokenCount);
  const reasoning = toCount(m.thoughtsTokenCount);
  if (input === null && output === null) return estimated;
  return {
    tokenSource: 'provider',
    inputTokens: input ?? 0,
    cacheReadTokens: cached,
    cacheWriteTokens: null,
    outputTokens: output,
    reasoningTokens: reasoning,
  };
}

function parseChat(path) {
  const session = createEmptySession(HARNESS, basename(path).replace(/\.jsonl$/i, ''), { sourcePath: path });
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
      if (asString(row.sessionId)) session.sessionId = row.sessionId;
      if (session.startedAt === null && typeof at === 'number') session.startedAt = at;
      const parts = Array.isArray(row.message?.parts) ? row.message.parts : [];
      if (row.type === 'user') {
        const turn = newTurn(at);
        let chars = 0;
        for (const part of parts) if (part && typeof part === 'object' && typeof part.text === 'string') chars += visibleChars(part.text);
        turn.userVisibleChars += chars;
        turn.userWriteChars += chars;
        return;
      }
      if (row.type === 'assistant') {
        // 多步工具循环：每次 assistant（= 一次模型请求）开启新轮，tool_result 回填到紧邻的前一个 assistant 轮
        if (!current || currentHasAssistant) newTurn(at);
        currentHasAssistant = true;
        const turn = current;
        if (asString(row.model)) { turn.model = row.model; session.model ??= row.model; }
        for (const part of parts) {
          if (!part || typeof part !== 'object') continue;
          if (typeof part.text === 'string' && !part.thought) turn.assistantVisibleChars += visibleChars(part.text);
          const call = part.functionCall;
          if (call && typeof call === 'object') {
            const name = asString(call.name) ?? 'unknown';
            turn.toolCalls.push(makeToolCall(name));
            if (classifyToolCategory(name) === 'ask') turn.hadApprovalOrAsk = true;
            const mcp = parseMcpToolName(name);
            if (mcp) session.mcpInvocations.push({ server: mcp.server, tool: mcp.tool, turnIndex: turn.index, at });
          }
        }
        const usage = normalizeQwenUsage(row.usageMetadata);
        if (usage.tokenSource === 'provider') {
          turn.tokenSource = 'provider';
          turn.inputTokens = (turn.inputTokens ?? 0) + usage.inputTokens;
          turn.cacheReadTokens = usage.cacheReadTokens === null ? turn.cacheReadTokens : (turn.cacheReadTokens ?? 0) + usage.cacheReadTokens;
          turn.cacheWriteTokens = null;
          turn.outputTokens = usage.outputTokens === null ? turn.outputTokens : (turn.outputTokens ?? 0) + usage.outputTokens;
          turn.reasoningTokens = usage.reasoningTokens === null ? turn.reasoningTokens : (turn.reasoningTokens ?? 0) + usage.reasoningTokens;
        }
        return;
      }
      if (row.type === 'system' && /compress|compact/i.test(String(row.subtype ?? ''))) {
        session.compactions.push({
          at,
          tokensBefore: toCount(row.tokensBefore ?? row.usage?.promptTokenCount),
          tokensAfter: toCount(row.tokensAfter),
          trigger: asString(row.subtype) ?? 'compression',
        });
      }
    },
  });
  for (const turn of session.turns) {
    if (turn.tokenSource !== 'provider') {
      turn.tokenSource = 'estimated';
      turn.inputTokens = estimateTokens('x'.repeat(turn.userVisibleChars + turn.assistantVisibleChars));
      turn.cacheReadTokens = null;
      turn.cacheWriteTokens = null;
    }
  }
  session.warnings.push(...warnings);
  if (lastAt !== null) session.endedAt = lastAt;
  return finalizeSession(session);
}

/** 加载 Qwen Code 轨迹会话。 */
export function loadSessions(opts = {}) {
  const { sinceMs, maxSessions } = normalizeWindow(opts);
  const { projectsDir } = resolveDirs(opts);
  const out = [];
  if (!statSafe(projectsDir)?.isDirectory()) return out;
  for (const proj of listDirSafe(projectsDir)) {
    const chatsDir = join(projectsDir, proj, 'chats');
    if (!statSafe(chatsDir)?.isDirectory()) continue;
    for (const f of listDirSafe(chatsDir)) {
      if (!f.endsWith('.jsonl')) continue;
      const p = join(chatsDir, f);
      const st = statSafe(p);
      if (!st?.isFile() || st.mtimeMs < sinceMs) continue;
      const session = parseChat(p);
      if (!inWindow(session, sinceMs)) continue;
      out.push(session);
    }
  }
  return sliceSessions(out, maxSessions);
}
