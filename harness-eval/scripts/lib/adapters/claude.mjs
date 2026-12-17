// Claude Code 适配器：配置 `~/.claude/{settings.json, CLAUDE.md, skills/, agents/}` 与 `~/.claude.json`（仅取 mcpServers），
// 轨迹 `~/.claude/projects/<encoded-cwd>/<sid>.jsonl`（子代理在 `<sid>/subagents/agent-*.jsonl`）。
// 禁读：`settings.env`、`~/.claude.json` 的 `projects.*.history`、任何凭据文件；用户正文与工具输入一律不进入 IR。

import { existsSync } from 'node:fs';
import { join, basename } from 'node:path';
import { homedir } from 'node:os';

import {
  createEmptyConfigSnapshot, createEmptySession, makeTurn, makeToolCall, resolveRootDir, statSafe, listDirSafe,
  readJsonSafe, describeInstruction, describeSkill, describeAgentFile, describeMcpServer, collectHooks, readJsonlSafe,
  toCount, toMillis, visibleChars, estimateTokens, classifyToolCategory, parseMcpToolName, normalizeWindow,
  sliceSessions, inWindow, finalizeSession,
} from '../ir.mjs';

export const HARNESS = 'claude';
/** 环境变量：`--home` 存在时严格忽略。 */
export const ROOT_ENV = 'CLAUDE_CONFIG_DIR';

export function resolveDirs({ homeDir } = {}) {
  const rootDir = resolveRootDir(homeDir, ROOT_ENV, '.claude');
  const stateJson = homeDir ? join(homeDir, '.claude.json') : join(homedir(), '.claude.json');
  return { rootDir, projectsDir: join(rootDir, 'projects'), stateJson };
}

function signalPath(rootDir, p) {
  return p.startsWith(rootDir) ? `.claude${p.slice(rootDir.length)}` : basename(p);
}

export function detect(opts = {}) {
  const { rootDir, projectsDir, stateJson } = resolveDirs(opts);
  const signals = [];
  let availability = 'missing';
  if (statSafe(rootDir)?.isDirectory() || existsSync(stateJson)) {
    availability = 'partial';
    for (const p of [join(rootDir, 'settings.json'), join(rootDir, 'CLAUDE.md'), projectsDir, stateJson]) {
      if (existsSync(p)) signals.push(signalPath(rootDir, p));
    }
    if (signals.length) availability = 'present';
  }
  return { harness: HARNESS, availability, rootDir, signals };
}

function asString(v) {
  return typeof v === 'string' && v ? v : null;
}

/** 加载 Claude Code ConfigSnapshot（不读取 settings.env 与 ~/.claude.json 的 projects.*.history）。 */
export function loadConfig(opts = {}) {
  const snap = createEmptyConfigSnapshot(HARNESS);
  const det = detect(opts);
  snap.availability = det.availability;
  if (det.availability === 'missing') return snap;
  const { rootDir, stateJson } = resolveDirs(opts);
  snap.rootDir = rootDir;
  const settings = readJsonSafe(join(rootDir, 'settings.json')) ?? {};

  const claudeMd = join(rootDir, 'CLAUDE.md');
  if (existsSync(claudeMd)) snap.instructions.push(describeInstruction(claudeMd, 'global'));

  const skillsDir = join(rootDir, 'skills');
  for (const d of listDirSafe(skillsDir)) {
    const full = join(skillsDir, d);
    if (statSafe(full)?.isDirectory() && existsSync(join(full, 'SKILL.md'))) snap.skills.push(describeSkill(full));
  }

  const agentsDir = join(rootDir, 'agents');
  for (const f of listDirSafe(agentsDir)) {
    if (/\.md$/i.test(f)) snap.agents.push(describeAgentFile(join(agentsDir, f)));
  }

  // MCP：~/.claude.json 仅投影 mcpServers 键；其余（含 projects.*.history）一律不触碰
  const state = readJsonSafe(stateJson);
  const stateServers = state?.mcpServers && typeof state.mcpServers === 'object' ? state.mcpServers : {};
  const settingServers = settings.mcpServers && typeof settings.mcpServers === 'object' ? settings.mcpServers : {};
  for (const [name, cfg] of Object.entries({ ...settingServers, ...stateServers })) {
    if (cfg && typeof cfg === 'object') snap.mcpServers.push(describeMcpServer(name, cfg));
  }

  snap.hooks.push(...collectHooks(settings.hooks, 'settings.json'));
  snap.routing.model = asString(settings.model);
  snap.resilience.hasHookGuard = snap.hooks.length > 0;
  if (typeof settings.autoCompactEnabled === 'boolean') snap.resilience.hasAutoCompaction = settings.autoCompactEnabled;
  if (settings.permissions && typeof settings.permissions === 'object') snap.resilience.hasPermissionGate = true;
  return snap;
}

/** Claude 用量归一：input_tokens 不含缓存，必须加 cache_read + cache_creation。 */
export function normalizeClaudeUsage(u) {
  const estimated = { tokenSource: 'estimated', inputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, outputTokens: null, reasoningTokens: null };
  if (!u || typeof u !== 'object') return estimated;
  const input = toCount(u.input_tokens);
  const cacheRead = toCount(u.cache_read_input_tokens);
  const cacheWrite = toCount(u.cache_creation_input_tokens);
  const output = toCount(u.output_tokens);
  if (input === null && cacheRead === null && cacheWrite === null && output === null) return estimated;
  return {
    tokenSource: 'provider',
    inputTokens: (input ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0),
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    outputTokens: output,
    reasoningTokens: null,
  };
}

/** 用户侧文本是否为系统注入（命令回显、meta 消息）：计入可见字符，不计入用户书写。 */
function isInjectedUserText(row, text) {
  if (row.isMeta === true) return true;
  return typeof text === 'string' && /^<(command-name|command-message|command-args|local-command-stdout|local-command-stderr|system-reminder)>/.test(text.trim());
}

function parseTranscript(path, { parentSessionId = null, agentRole = 'main' } = {}) {
  const session = createEmptySession(HARNESS, basename(path).replace(/\.jsonl$/i, ''), { sourcePath: path, parentSessionId, agentRole });
  let current = null;
  let currentHasAssistant = false;
  let currentMsgId = null;
  let lastAt = null;
  const newTurn = (at) => {
    current = makeTurn({ at, model: session.model });
    currentHasAssistant = false;
    currentMsgId = null;
    session.turns.push(current);
    return current;
  };
  const { warnings } = readJsonlSafe(path, {
    onRecord: (row) => {
      if (!row || typeof row !== 'object') return;
      const at = toMillis(row.timestamp);
      if (typeof at === 'number') lastAt = lastAt === null ? at : Math.max(lastAt, at);
      // 先判定 sidechain（必须在覆盖 session.sessionId 之前）：主目录内的 sidechain 行属于子代理，
      // 其 sessionId 是主会话 id，不得当作本会话 id，且无 parentSessionId 时回退为 row.sessionId
      const rowSessionId = asString(row.sessionId);
      const rowParentId = asString(row.parentSessionId);
      if (row.isSidechain === true) {
        session.agentRole = 'subagent';
        if (session.parentSessionId === null) session.parentSessionId = rowParentId ?? rowSessionId ?? 'inline-sidechain';
      } else if (rowSessionId && session.agentRole === 'main') {
        session.sessionId = rowSessionId;
      }
      if (session.startedAt === null && typeof at === 'number') session.startedAt = at;
      if (session.parentSessionId === null && rowParentId) session.parentSessionId = rowParentId;
      const content = Array.isArray(row.message?.content) ? row.message.content : typeof row.message?.content === 'string' ? [{ type: 'text', text: row.message.content }] : [];
      if (row.type === 'user') {
        let text = '';
        let hasToolResult = false;
        for (const part of content) {
          if (!part || typeof part !== 'object') continue;
          if (part.type === 'text' && typeof part.text === 'string') text += part.text;
          else if (part.type === 'tool_result') hasToolResult = true;
        }
        if (hasToolResult && !text) return; // 工具结果作为 user 角色回传，不算新轮次
        const turn = newTurn(at);
        const chars = visibleChars(text);
        turn.userVisibleChars += chars;
        if (!isInjectedUserText(row, text)) turn.userWriteChars += chars;
        return;
      }
      if (row.type === 'assistant') {
        // 多步工具循环：每次模型请求开启新轮；同一请求的多块流式消息共享非空 message.id，不拆轮
        const msgId = asString(row.message?.id);
        if (!current || (currentHasAssistant && !(currentMsgId && msgId && currentMsgId === msgId))) newTurn(at);
        currentHasAssistant = true;
        if (msgId) currentMsgId = msgId;
        const turn = current;
        if (asString(row.message?.model)) { turn.model = row.message.model; session.model ??= row.message.model; }
        for (const part of content) {
          if (!part || typeof part !== 'object') continue;
          if (part.type === 'text' && typeof part.text === 'string') turn.assistantVisibleChars += visibleChars(part.text);
          else if (part.type === 'tool_use') {
            const name = asString(part.name) ?? 'unknown';
            turn.toolCalls.push(makeToolCall(name));
            if (classifyToolCategory(name) === 'ask') turn.hadApprovalOrAsk = true;
            const mcp = parseMcpToolName(name);
            if (mcp) session.mcpInvocations.push({ server: mcp.server, tool: mcp.tool, turnIndex: turn.index, at });
          }
        }
        const usage = normalizeClaudeUsage(row.message?.usage);
        if (usage.tokenSource === 'provider') {
          turn.tokenSource = 'provider';
          turn.inputTokens = (turn.inputTokens ?? 0) + usage.inputTokens;
          turn.cacheReadTokens = usage.cacheReadTokens === null ? turn.cacheReadTokens : (turn.cacheReadTokens ?? 0) + usage.cacheReadTokens;
          turn.cacheWriteTokens = usage.cacheWriteTokens === null ? turn.cacheWriteTokens : (turn.cacheWriteTokens ?? 0) + usage.cacheWriteTokens;
          turn.outputTokens = usage.outputTokens === null ? turn.outputTokens : (turn.outputTokens ?? 0) + usage.outputTokens;
        }
        return;
      }
      if (row.type === 'system' && /compact/i.test(String(row.subtype ?? ''))) {
        const meta = row.compactMetadata && typeof row.compactMetadata === 'object' ? row.compactMetadata : {};
        session.compactions.push({
          at,
          tokensBefore: toCount(meta.preTokens),
          tokensAfter: toCount(meta.postTokens),
          trigger: asString(meta.trigger) ?? 'auto',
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

/** 加载 Claude Code 轨迹会话（主会话 + subagents/ 子代理会话）。 */
export function loadSessions(opts = {}) {
  const { sinceMs, maxSessions } = normalizeWindow(opts);
  const { projectsDir } = resolveDirs(opts);
  const out = [];
  if (!statSafe(projectsDir)?.isDirectory()) return out;
  for (const proj of listDirSafe(projectsDir)) {
    const projDir = join(projectsDir, proj);
    if (!statSafe(projDir)?.isDirectory()) continue;
    const collect = (dir, extra) => {
      for (const f of listDirSafe(dir)) {
        if (!f.endsWith('.jsonl')) continue;
        const p = join(dir, f);
        const st = statSafe(p);
        if (!st?.isFile() || st.mtimeMs < sinceMs) continue;
        const session = parseTranscript(p, extra);
        if (!inWindow(session, sinceMs)) continue;
        out.push(session);
      }
    };
    collect(projDir, {});
    for (const sub of listDirSafe(projDir)) {
      const subDir = join(projDir, sub, 'subagents');
      if (statSafe(subDir)?.isDirectory()) collect(subDir, { parentSessionId: sub, agentRole: 'subagent' });
    }
  }
  return sliceSessions(out, maxSessions);
}
