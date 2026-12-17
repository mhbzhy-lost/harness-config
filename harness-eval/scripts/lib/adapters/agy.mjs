// AGY（Antigravity）适配器：配置 `~/.gemini/{settings.json, config/*}`，轨迹 `antigravity/brain/<id>/.system_generated/logs/transcript.jsonl`。
// 禁读：`sandbox/`、任何凭据文件；工具参数与用户正文一律不进入 IR（仅统计字符数与工具名）。

import { existsSync } from 'node:fs';
import { join } from 'node:path';

import {
  createEmptyConfigSnapshot, createEmptySession, makeTurn, makeToolCall, resolveRootDir, statSafe, listDirSafe,
  readJsonSafe, describeInstruction, describeSkill, describeAgentFile, describeMcpServer, collectHooks,
  readJsonlSafe, toCount, toMillis, visibleChars, estimateTokens, normalizeWindow, sliceSessions, inWindow,
  finalizeSession,
} from '../ir.mjs';

export const HARNESS = 'agy';

/** 解析目录：AGY 无环境变量覆盖，`--home` 下严格落在 `<home>/.gemini`。 */
export function resolveDirs({ homeDir } = {}) {
  const rootDir = resolveRootDir(homeDir, null, '.gemini');
  return {
    rootDir,
    configDir: join(rootDir, 'config'),
    brainDir: join(rootDir, 'antigravity', 'brain'),
  };
}

function signalPath(rootDir, p) {
  return p.startsWith(rootDir) ? p.slice(rootDir.length - '.gemini'.length) : p;
}

/** 探测 AGY 安装状态与可见信号。 */
export function detect(opts = {}) {
  const { rootDir, configDir, brainDir } = resolveDirs(opts);
  const signals = [];
  let availability = 'missing';
  if (statSafe(rootDir)?.isDirectory()) {
    availability = 'partial';
    for (const p of [join(rootDir, 'settings.json'), configDir, brainDir]) {
      if (existsSync(p)) signals.push(signalPath(rootDir, p));
    }
    if (signals.length) availability = 'present';
  }
  return { harness: HARNESS, availability, rootDir, signals };
}

function asString(v) {
  return typeof v === 'string' && v ? v : null;
}

/** 加载 AGY ConfigSnapshot。 */
export function loadConfig(opts = {}) {
  const snap = createEmptyConfigSnapshot(HARNESS);
  const det = detect(opts);
  snap.availability = det.availability;
  if (det.availability === 'missing') return snap;
  const { rootDir, configDir } = resolveDirs(opts);
  snap.rootDir = rootDir;

  // 指令文件：根目录 GEMINI.md / AGENTS.md 与 config/rules/*.md 均为全局规则
  for (const name of ['GEMINI.md', 'AGENTS.md']) {
    const p = join(rootDir, name);
    if (existsSync(p)) snap.instructions.push(describeInstruction(p, 'global'));
  }
  const rulesDir = join(configDir, 'rules');
  for (const f of listDirSafe(rulesDir)) {
    if (/\.md$/i.test(f)) snap.instructions.push(describeInstruction(join(rulesDir, f), 'global'));
  }

  // 技能：config/skills.json 的 entries[].path（目录或 SKILL.md）
  const skillsJson = readJsonSafe(join(configDir, 'skills.json'));
  for (const entry of Array.isArray(skillsJson?.entries) ? skillsJson.entries : []) {
    const p = asString(entry?.path);
    if (!p) continue;
    snap.skills.push(describeSkill(p, { enabled: entry.enabled !== false }));
  }

  // 子代理定义：config/agents/*.md
  const agentsDir = join(configDir, 'agents');
  for (const f of listDirSafe(agentsDir)) {
    if (/\.md$/i.test(f)) snap.agents.push(describeAgentFile(join(agentsDir, f)));
  }

  // MCP：settings.json.mcpServers 与 config/mcp_config.json（或 config.json）合并；凭据字段不进入 IR
  const settings = readJsonSafe(join(rootDir, 'settings.json')) ?? {};
  const configJson = readJsonSafe(join(configDir, 'config.json')) ?? {};
  const mcpConfig = readJsonSafe(join(configDir, 'mcp_config.json')) ?? {};
  const servers = {
    ...(settings.mcpServers && typeof settings.mcpServers === 'object' ? settings.mcpServers : {}),
    ...(mcpConfig.mcpServers && typeof mcpConfig.mcpServers === 'object' ? mcpConfig.mcpServers : configJson.mcpServers ?? {}),
  };
  for (const [name, cfg] of Object.entries(servers)) snap.mcpServers.push(describeMcpServer(name, cfg));

  // Hooks：settings.json（BeforeTool/AfterTool…）与 config/hooks.json
  snap.hooks.push(...collectHooks(settings.hooks, 'settings.json'));
  snap.hooks.push(...collectHooks(readJsonSafe(join(configDir, 'hooks.json')), 'config/hooks.json'));

  snap.routing.model = asString(settings.model) ?? asString(configJson.userSettings?.orchestratorModel);
  snap.resilience.hasHookGuard = snap.hooks.length > 0;
  return snap;
}

/** 索引子代理描述符：childConversationId → { parentSessionId, role }。 */
function indexSubagents(brainDir) {
  const index = new Map();
  for (const id of listDirSafe(brainDir)) {
    const subDir = join(brainDir, id, '.system_generated', 'subagents');
    for (const f of listDirSafe(subDir)) {
      if (!f.endsWith('.json')) continue;
      const meta = readJsonSafe(join(subDir, f));
      const childId = asString(meta?.conversationId);
      if (!childId) continue;
      const desc = meta.subagentDescriptor && typeof meta.subagentDescriptor === 'object' ? meta.subagentDescriptor : {};
      index.set(childId, { parentSessionId: id, role: asString(desc.role) ?? asString(desc.typeName) ?? 'subagent' });
    }
  }
  return index;
}

/** 单条 PLANNER_RESPONSE 的用量归一：Math.max(input_tokens, cache_read_tokens)，cacheWrite 显式 null。 */
export function normalizeAgyUsage(row) {
  const input = toCount(row.input_tokens);
  const cacheRead = toCount(row.cache_read_tokens);
  const output = toCount(row.output_tokens);
  if (input === null && cacheRead === null && output === null) return null;
  return {
    inputTokens: Math.max(input ?? 0, cacheRead ?? 0),
    cacheReadTokens: cacheRead,
    outputTokens: output,
  };
}

function parseTranscript(path, sessionId, sub) {
  const session = createEmptySession(HARNESS, sessionId, {
    sourcePath: path,
    parentSessionId: sub?.parentSessionId ?? null,
    agentRole: sub?.role ?? 'main',
  });
  let current = null;
  let currentHasAssistant = false;
  let lastAt = null;
  const acc = [];
  const ensureTurn = (at) => {
    if (!current) {
      current = makeTurn({ at });
      current.__sum = { input: 0, cacheRead: null, output: 0, responses: 0, provider: 0 };
      acc.push(current);
      session.turns.push(current);
    }
    return current;
  };
  // 多步工具循环：每个 PLANNER_RESPONSE（= 一次模型步骤）开启新轮；GENERIC 工具结果行仅归属当前轮
  const startTurn = (at) => {
    current = null;
    currentHasAssistant = false;
    return ensureTurn(at);
  };
  const { warnings } = readJsonlSafe(path, {
    onRecord: (row) => {
      if (!row || typeof row !== 'object') return;
      const at = toMillis(row.created_at);
      if (typeof at === 'number') lastAt = lastAt === null ? at : Math.max(lastAt, at);
      const type = String(row.type ?? '');
      const source = String(row.source ?? '');
      if (type === 'USER_INPUT') {
        // 用户输入开启新一轮；子代理的注入提示（SYSTEM 来源）仅计可见字符
        const turn = startTurn(at);
        const chars = visibleChars(row.content);
        turn.userVisibleChars += chars;
        if (source.startsWith('USER')) turn.userWriteChars += chars;
        return;
      }
      if (type === 'PLANNER_RESPONSE') {
        const turn = currentHasAssistant ? startTurn(at) : ensureTurn(at);
        currentHasAssistant = true;
        turn.assistantVisibleChars += visibleChars(row.content);
        if (asString(row.model)) { turn.model = row.model; session.model ??= row.model; }
        for (const call of Array.isArray(row.tool_calls) ? row.tool_calls : []) {
          const name = asString(call?.name) ?? 'unknown';
          const tc = makeToolCall(name);
          turn.toolCalls.push(tc);
          if (tc.category === 'ask') turn.hadApprovalOrAsk = true;
        }
        const usage = normalizeAgyUsage(row);
        turn.__sum.responses += 1;
        if (usage) {
          turn.__sum.provider += 1;
          turn.__sum.input += usage.inputTokens;
          turn.__sum.output += usage.outputTokens ?? 0;
          if (usage.cacheReadTokens !== null) turn.__sum.cacheRead = (turn.__sum.cacheRead ?? 0) + usage.cacheReadTokens;
        }
        return;
      }
      if (type === 'CHECKPOINT' || /APPROVAL|ASK_USER|ASKUSER/i.test(type)) {
        if (current) current.hadApprovalOrAsk = true;
      }
    },
  });
  session.warnings.push(...warnings);
  for (const turn of acc) {
    const sum = turn.__sum;
    if (sum.provider > 0) {
      turn.inputTokens = sum.input;
      turn.cacheReadTokens = sum.cacheRead;
      turn.outputTokens = sum.output;
      turn.tokenSource = 'provider';
    } else {
      turn.inputTokens = estimateFromChars(turn);
      turn.tokenSource = 'estimated';
    }
    turn.cacheWriteTokens = null; // AGY 日志无 cache_write 字段
    turn.reasoningTokens = null;
    delete turn.__sum;
  }
  if (lastAt !== null) session.endedAt = lastAt;
  return finalizeSession(session);
}

function estimateFromChars(turn) {
  return estimateTokens('x'.repeat(turn.userVisibleChars + turn.assistantVisibleChars));
}

/** 加载 AGY 轨迹会话（主会话 + 子代理会话）。 */
export function loadSessions(opts = {}) {
  const { sinceMs, maxSessions } = normalizeWindow(opts);
  const { brainDir } = resolveDirs(opts);
  const out = [];
  if (!statSafe(brainDir)?.isDirectory()) return out;
  const subagentIndex = indexSubagents(brainDir);
  for (const id of listDirSafe(brainDir)) {
    const transcript = join(brainDir, id, '.system_generated', 'logs', 'transcript.jsonl');
    const st = statSafe(transcript);
    if (!st?.isFile()) continue;
    if (st.mtimeMs < sinceMs) continue; // 文件 mtime 早于窗口，必然过期
    const session = parseTranscript(transcript, id, subagentIndex.get(id) ?? null);
    if (!inWindow(session, sinceMs)) continue;
    out.push(session);
  }
  return sliceSessions(out, maxSessions);
}
