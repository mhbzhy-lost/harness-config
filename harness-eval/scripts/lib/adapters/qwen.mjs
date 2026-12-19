// Qwen Code 适配器：配置 `~/.qwen/{settings.json, QWEN.md, agents/*.md, skills/, extensions/*}` 与 `~/.agents/skills/`，
// 轨迹 `projects/<encoded-cwd>/{chats/*.jsonl, subagents/<parentId>/*.jsonl}`。
// 禁读：`settings.env`（凭据）、任何凭据文件、压缩历史正文与子代理自由描述；用户正文与工具参数/返回正文一律不进入 IR。

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, basename } from 'node:path';

import {
  createEmptyConfigSnapshot, createEmptySession, makeTurn, makeToolCall, resolveRootDir, statSafe, listDirSafe,
  readJsonSafe, describeInstruction, describeSkillPath, describeAgentFile, describeMcpServer, collectHooks, readJsonlSafe,
  toCount, toMillis, visibleChars, estimateTokens, asIdentifier, pathDedupKey, normalizeWindow,
  sliceSessions, inWindow, finalizeSession,
} from '../ir.mjs';

export const HARNESS = 'qwen';

const INJECTED_USER_TAG_RE = /^<(task-notification|system-reminder|command-name|command-message|command-args|local-command-stdout|local-command-stderr)>/;
const SKILL_LOADER_RE = /^(?:skill|use[_-]?skill|load[_-]?skill)$/i;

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

/** 受限技能名（允许 `<ext>:<name>` 命名空间，剥离插件前缀以对齐 config.skills）；疑似凭据或自由文本一律拒绝。 */
function asSkillName(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!s || s.length > 128) return null;
  const segs = s.split(':');
  if (segs.length > 2) return null;
  const clean = segs.map((seg) => asIdentifier(seg));
  if (clean.some((seg) => !seg)) return null;
  return clean[clean.length - 1];
}

/** 从配置对象提取 `{ serverName: serverCfg }`（支持 `{ mcpServers }` 或直接映射，跳过非对象元字段）。 */
function mcpServersOf(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
  const raw = obj.mcpServers && typeof obj.mcpServers === 'object' && !Array.isArray(obj.mcpServers) ? obj.mcpServers : obj;
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v && typeof v === 'object' && !Array.isArray(v)) out[k] = v;
  }
  return out;
}

/** 技能目录 → 技能条目：目录自身含 SKILL.md 视为单个技能，否则枚举一级子目录中的技能（自动跳过 harness-eval/）。 */
export function describeSkillDirectory(dir, homeDir) {
  return describeSkillPath(dir, { homeDir });
}

/** 加载 Qwen Code ConfigSnapshot（不读取 settings.env 与凭据字段）。 */
export function loadConfig(opts = {}) {
  const snap = createEmptyConfigSnapshot(HARNESS);
  const det = detect(opts);
  snap.availability = det.availability;
  if (det.availability === 'missing') return snap;
  const { rootDir } = resolveDirs(opts);
  snap.rootDir = rootDir;
  // `--home` 隔离：`~` 与 <home>/.agents 一律以 homeDir 为基准，未传时才回退真实 $HOME
  const homeDir = opts.homeDir ?? homedir();
  const settings = readJsonSafe(join(rootDir, 'settings.json')) ?? {};

  const qw = join(rootDir, 'QWEN.md');
  if (existsSync(qw)) snap.instructions.push(describeInstruction(qw, 'global'));

  // 技能：settings.skills.directories → <rootDir>/skills/ → <rootDir>/extensions/*/skills/ → <home>/.agents/skills/；按规范化路径去重
  const seenSkills = new Set();
  const addSkills = (entries) => {
    for (const s of entries) {
      const key = pathDedupKey(s.path);
      if (seenSkills.has(key)) continue;
      seenSkills.add(key);
      snap.skills.push(s);
    }
  };
  const dirs = settings.skills && typeof settings.skills === 'object' && Array.isArray(settings.skills.directories) ? settings.skills.directories : [];
  for (const dir of dirs) if (asString(dir)) addSkills(describeSkillPath(dir, { homeDir }));
  addSkills(describeSkillPath(join(rootDir, 'skills'), { homeDir }));

  const agentsDir = join(rootDir, 'agents');
  const seenAgents = new Set();
  for (const f of listDirSafe(agentsDir)) {
    if (!/\.md$/i.test(f)) continue;
    const agent = describeAgentFile(join(agentsDir, f));
    seenAgents.add(agent.name);
    snap.agents.push(agent);
  }
  const agentsCfg = settings.agents && typeof settings.agents === 'object' && !Array.isArray(settings.agents) ? settings.agents : {};
  for (const [name, cfg] of Object.entries(agentsCfg)) {
    if (seenAgents.has(name) || !cfg || typeof cfg !== 'object' || name === 'builtin') continue;
    const tools = Array.isArray(cfg.tools) ? cfg.tools : [];
    snap.agents.push({ name, path: null, model: asString(cfg.model), toolsCount: tools.length, estimatedTokens: 0 });
  }

  snap.hooks.push(...collectHooks(settings.hooks, 'settings.json'));

  // MCP 与扩展技能：settings.mcpServers + <rootDir>/extensions/<ext>/(mcp.json || mcp_config.json)（Qwen 原生遵循 Agent Plugins v1，优先 mcp.json）
  const servers = new Map(Object.entries(mcpServersOf(settings.mcpServers)));
  const extDir = join(rootDir, 'extensions');
  const extEnablement = readJsonSafe(join(extDir, 'extension-enablement.json')) ?? {};
  const isExtEnabled = (name) => {
    const entry = extEnablement?.[name];
    if (entry === false) return false;
    if (entry && typeof entry === 'object' && entry.enabled === false) return false;
    return true;
  };
  for (const ext of listDirSafe(extDir)) {
    const dir = join(extDir, ext);
    if (!statSafe(dir)?.isDirectory()) continue;
    const enabled = isExtEnabled(ext);
    addSkills(describeSkillPath(join(dir, 'skills'), { homeDir, enabled }));
    const mcp = readJsonSafe(join(dir, 'mcp.json')) ?? readJsonSafe(join(dir, 'mcp_config.json'));
    for (const [name, cfg] of Object.entries(mcpServersOf(mcp))) {
      if (servers.has(name)) continue;
      servers.set(name, enabled ? cfg : { ...cfg, enabled: false });
    }
  }
  for (const [name, cfg] of servers) snap.mcpServers.push(describeMcpServer(name, cfg));
  addSkills(describeSkillPath(join(homeDir, '.agents', 'skills'), { homeDir }));

  snap.routing.model = asString(settings.model);
  snap.routing.fastModel = asString(settings.fastModel);

  // 维度 5 静态韧性：仅由确定性配置证据映射，无证据保持 null
  snap.resilience.hasHookGuard = snap.hooks.length > 0;
  if (settings.permissions && typeof settings.permissions === 'object') snap.resilience.hasPermissionGate = true;
  if (snap.agents.length > 0 || Object.keys(agentsCfg).length > 0) snap.resilience.hasSubagentIsolation = true;
  const compactDisabled = settings.context?.autoCompactThreshold === 0 || settings.model?.chatCompression?.enabled === false;
  snap.resilience.hasAutoCompaction = !compactDisabled;
  if (settings.memory?.enableStructuredRecall === true || snap.mcpServers.some((m) => /shared-memory|memory|recall/i.test(m.name))) {
    snap.resilience.hasOnDemandRecall = true;
  }
  const hasFallbacks = (typeof settings.modelFallbacks === 'string' && settings.modelFallbacks.trim().length > 0)
    || (Array.isArray(settings.modelFallbacks) && settings.modelFallbacks.length > 0);
  if (hasFallbacks || (toCount(settings.model?.generationConfig?.maxRetries) ?? 0) > 0) {
    snap.resilience.hasRecovery = true;
  }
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

/** 用户侧行/文本是否为系统注入（异步任务通知、meta、system-reminder 等）：计入可见字符，不计入用户书写。 */
function isInjectedUserRow(row) {
  return row.provenance === 'system' || row.subtype === 'notification' || row.isMeta === true;
}
function isInjectedUserText(text) {
  return typeof text === 'string' && INJECTED_USER_TAG_RE.test(text.trim());
}

/** 受限模型 ID（允许 `/` 或 `:` 分隔如 `openai/gpt-5`）；疑似凭据或自由文本一律拒绝。 */
function asModelId(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!s || s.length > 128) return null;
  const segs = s.split(/[/:]/);
  if (segs.length > 3 || segs.some((seg) => !asIdentifier(seg))) return null;
  return s;
}

/** 读取子代理 `.meta.json` 白名单元数据（绝不读取 description / persistedCliFlags 等可能含正文字段）。 */
function readSubagentMeta(jsonlPath) {
  const meta = readJsonSafe(jsonlPath.replace(/\.jsonl$/i, '.meta.json'));
  if (!meta || typeof meta !== 'object') return null;
  return {
    agentId: asIdentifier(meta.agentId),
    parentSessionId: asIdentifier(meta.parentSessionId),
    agentRole: asIdentifier(meta.subagentName) ?? asIdentifier(meta.agentType),
    model: asModelId(meta.model),
  };
}

function parseChat(path, { sessionIdOverride = null, parentSessionId = null, agentRole = 'main', modelOverride = null } = {}) {
  const initialId = sessionIdOverride ?? basename(path).replace(/\.jsonl$/i, '');
  const session = createEmptySession(HARNESS, initialId, { sourcePath: path, parentSessionId, agentRole });
  if (modelOverride) session.model = modelOverride;
  let current = null;
  let currentHasAssistant = false;
  let lastAt = null;
  const callById = new Map();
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
      // 仅主会话以 row.sessionId 覆盖；子代理行里的 row.sessionId 为父会话 id，不得覆盖子会话自身 id
      if (session.agentRole === 'main' && asString(row.sessionId)) session.sessionId = row.sessionId;
      if (session.startedAt === null && typeof at === 'number') session.startedAt = at;
      const parts = Array.isArray(row.message?.parts) ? row.message.parts : [];
      if (row.type === 'user') {
        const turn = newTurn(at);
        const rowInjected = isInjectedUserRow(row);
        for (const part of parts) {
          if (!part || typeof part !== 'object' || typeof part.text !== 'string') continue;
          const chars = visibleChars(part.text);
          turn.userVisibleChars += chars;
          if (!rowInjected && !isInjectedUserText(part.text)) turn.userWriteChars += chars;
        }
        return;
      }
      if (row.type === 'assistant') {
        // 多步工具循环：每次 assistant（= 一次模型请求）开启新轮，tool_result 按 callId 回填到对应调用
        if (!current || currentHasAssistant) newTurn(at);
        currentHasAssistant = true;
        const turn = current;
        const turnIdx = session.turns.length - 1;
        if (asString(row.model)) { turn.model = row.model; session.model ??= row.model; }
        for (const part of parts) {
          if (!part || typeof part !== 'object') continue;
          if (typeof part.text === 'string' && !part.thought) turn.assistantVisibleChars += visibleChars(part.text);
          const call = part.functionCall;
          if (call && typeof call === 'object') {
            const rawName = asString(call.name) ?? 'unknown';
            const callArgs = call.args && typeof call.args === 'object' ? call.args : {};
            // Qwen 的 MCP / agent / 扩展工具经 `tool_call` 包装，内层工具名在 args.name（仅取受限标识符）
            const unwrapped = rawName === 'tool_call' ? asIdentifier(callArgs.name) : null;
            const name = unwrapped ?? rawName;
            const callId = asString(call.id);
            const tc = makeToolCall(name, callId ? { callId } : {});
            turn.toolCalls.push(tc);
            if (callId) callById.set(callId, tc);
            if (tc.category === 'ask') turn.hadApprovalOrAsk = true;
            if (tc.category === 'mcp' && tc.mcpServer) {
              session.mcpInvocations.push({ server: tc.mcpServer, tool: tc.mcpTool ?? name, turnIndex: turnIdx, at });
            }
            if (SKILL_LOADER_RE.test(name)) {
              const skillName = asSkillName(callArgs.skill ?? callArgs.name);
              if (skillName) session.skillInvocations.push({ name: skillName, turnIndex: turnIdx, at });
            }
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
      if (row.type === 'tool_result') {
        // 仅提取工具返回文本的可见字符数并回填 outputChars，绝不将正文写入 IR
        for (const part of parts) {
          const fr = part && typeof part === 'object' ? part.functionResponse : null;
          if (!fr || typeof fr !== 'object') continue;
          const callId = asString(fr.id);
          const resp = fr.response && typeof fr.response === 'object' ? fr.response : {};
          const text = typeof resp.output === 'string' ? resp.output : typeof resp.error === 'string' ? resp.error : null;
          if (text === null) continue;
          const target = (callId && callById.get(callId)) || current?.toolCalls.find((t) => t.outputChars === undefined);
          if (target && target.outputChars === undefined) target.outputChars = visibleChars(text);
        }
        return;
      }
      if (row.type === 'system' && /compress|compact/i.test(String(row.subtype ?? ''))) {
        // 仅读取 systemPayload.info 数值元字段；绝不触碰 systemPayload.compressedHistory 正文
        const info = row.systemPayload?.info && typeof row.systemPayload.info === 'object' ? row.systemPayload.info : {};
        session.compactions.push({
          at,
          tokensBefore: toCount(row.tokensBefore ?? info.originalTokenCount ?? row.usage?.promptTokenCount),
          tokensAfter: toCount(row.tokensAfter ?? info.newTokenCount),
          trigger: asString(info.triggerReason) ?? asString(row.subtype) ?? 'compression',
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
    for (const call of turn.toolCalls) delete call.callId;
  }
  session.warnings.push(...warnings);
  if (lastAt !== null) session.endedAt = lastAt;
  return finalizeSession(session);
}

/** 加载 Qwen Code 轨迹会话（主会话 chats/*.jsonl + 子代理 subagents/<parentId>/*.jsonl）。 */
export function loadSessions(opts = {}) {
  const { sinceMs, maxSessions } = normalizeWindow(opts);
  const { projectsDir } = resolveDirs(opts);
  const out = [];
  if (!statSafe(projectsDir)?.isDirectory()) return out;
  for (const proj of listDirSafe(projectsDir)) {
    const projDir = join(projectsDir, proj);
    const chatsDir = join(projDir, 'chats');
    if (statSafe(chatsDir)?.isDirectory()) {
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
    const subagentsDir = join(projDir, 'subagents');
    if (statSafe(subagentsDir)?.isDirectory()) {
      for (const parentDir of listDirSafe(subagentsDir)) {
        const subDir = join(subagentsDir, parentDir);
        if (!statSafe(subDir)?.isDirectory()) continue;
        for (const f of listDirSafe(subDir)) {
          if (!f.endsWith('.jsonl')) continue;
          const p = join(subDir, f);
          const st = statSafe(p);
          if (!st?.isFile() || st.mtimeMs < sinceMs) continue;
          const meta = readSubagentMeta(p);
          const session = parseChat(p, {
            sessionIdOverride: meta?.agentId ?? basename(f, '.jsonl'),
            parentSessionId: meta?.parentSessionId ?? parentDir,
            agentRole: meta?.agentRole ?? 'subagent',
            modelOverride: meta?.model ?? null,
          });
          if (!inWindow(session, sinceMs)) continue;
          out.push(session);
        }
      }
    }
  }
  return sliceSessions(out, maxSessions);
}
