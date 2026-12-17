// AGY（Antigravity）适配器：配置 `~/.gemini/{settings.json, config/*}`，轨迹 `antigravity/brain/<id>/.system_generated/logs/transcript.jsonl`。
// 禁读：`sandbox/`、任何凭据文件；工具参数与用户正文一律不进入 IR（仅统计字符数与工具名）。

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

import {
  createEmptyConfigSnapshot, createEmptySession, makeTurn, makeToolCall, resolveRootDir, statSafe, listDirSafe,
  readJsonSafe, describeInstruction, describeSkillPath, pathDedupKey, describeAgentFile, describeMcpServer, mcpServersOf, describeHook,
  readJsonlSafe, toCount, toMillis, visibleChars, estimateTokens, normalizeWindow, sliceSessions, inWindow,
  finalizeSession, parseAgyLazyMcpServer, asIdentifier,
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

/**
 * AGY hooks.json 可按 hook 名再分组一层：`{ <name>: { enabled?, <Event>: [ ... ] } }`；
 * 事件列表元素既可为 `{ matcher, hooks: [...] }` 分组，也可为裸 hook（`{ type: 'command', command, timeout }`，AGY 原生插件形态）；
 * 对象值递归为分组并在 source 后追加 `#<name>`（hook 名为配置标识符，非正文）。
 */
const HOOK_OBJECT_KEYS = ['command', 'commands', 'shell', 'type', 'prompt'];
function collectAgyHooks(obj, source, out = []) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
  const pushAll = (event, list) => { for (const hook of list) if (hook && typeof hook === 'object') out.push(describeHook(event, hook, source)); };
  for (const [key, value] of Object.entries(obj)) {
    if (Array.isArray(value)) {
      for (const item of value) {
        if (!item || typeof item !== 'object') continue;
        if (Array.isArray(item.hooks)) pushAll(key, item.hooks);
        else if (Array.isArray(item)) pushAll(key, item);
        else if (HOOK_OBJECT_KEYS.some((k) => k in item)) out.push(describeHook(key, item, source));
      }
    } else if (value && typeof value === 'object') collectAgyHooks(value, `${source}#${key}`, out);
  }
  return out;
}

/** 加载 AGY ConfigSnapshot。 */
export function loadConfig(opts = {}) {
  const snap = createEmptyConfigSnapshot(HARNESS);
  const det = detect(opts);
  snap.availability = det.availability;
  if (det.availability === 'missing') return snap;
  const { rootDir, configDir } = resolveDirs(opts);
  snap.rootDir = rootDir;
  // `--home` 隔离：`~` 与 <home>/.agents 一律以 homeDir 为基准，未传时才回退真实 $HOME
  const homeDir = opts.homeDir ?? homedir();

  // 指令文件：根目录 GEMINI.md / AGENTS.md 与 config/rules/*.md 均为全局规则
  for (const name of ['GEMINI.md', 'AGENTS.md']) {
    const p = join(rootDir, name);
    if (existsSync(p)) snap.instructions.push(describeInstruction(p, 'global'));
  }
  const rulesDir = join(configDir, 'rules');
  for (const f of listDirSafe(rulesDir)) {
    if (/\.md$/i.test(f)) snap.instructions.push(describeInstruction(join(rulesDir, f), 'global'));
  }

  const settings = readJsonSafe(join(rootDir, 'settings.json')) ?? {};
  const configJson = readJsonSafe(join(configDir, 'config.json')) ?? {};
  const mcpConfig = readJsonSafe(join(configDir, 'mcp_config.json')) ?? {};
  const pluginsDir = join(configDir, 'plugins');
  const pluginNames = listDirSafe(pluginsDir).filter((d) => statSafe(join(pluginsDir, d))?.isDirectory());
  // config.json.plugins[<name>].enabled === false 视为停用（技能 / MCP 同步标记）
  const pluginEnabled = (name) => configJson?.plugins?.[name]?.enabled !== false;

  // 技能：config/skills.json 的 entries[].path（技能目录 / SKILL.md / 技能容器目录）→ 插件 skills/ → <home>/.agents/skills/；按规范化路径去重
  const seenSkills = new Set();
  const addSkills = (entries) => {
    for (const s of entries) {
      const key = pathDedupKey(s.path);
      if (seenSkills.has(key)) continue;
      seenSkills.add(key);
      snap.skills.push(s);
    }
  };
  const skillsJson = readJsonSafe(join(configDir, 'skills.json'));
  for (const entry of Array.isArray(skillsJson?.entries) ? skillsJson.entries : []) {
    addSkills(describeSkillPath(asString(entry?.path), { homeDir, enabled: entry?.enabled !== false }));
  }

  // 子代理定义：config/agents/*.md
  const agentsDir = join(configDir, 'agents');
  for (const f of listDirSafe(agentsDir)) {
    if (/\.md$/i.test(f)) snap.agents.push(describeAgentFile(join(agentsDir, f)));
  }

  // MCP：settings.json.mcpServers 与 config/mcp_config.json（或 config.json）合并，再汇入插件 config/plugins/<plugin>/(mcp_config.json || mcp.json)；按 server 名去重，凭据不进入 IR
  const servers = new Map();
  for (const [name, cfg] of Object.entries(mcpServersOf(settings))) servers.set(name, cfg);
  const declaredServers = mcpServersOf(mcpConfig);
  for (const [name, cfg] of Object.entries(Object.keys(declaredServers).length ? declaredServers : mcpServersOf(configJson))) servers.set(name, cfg);
  for (const plugin of pluginNames) {
    const dir = join(pluginsDir, plugin);
    const enabled = pluginEnabled(plugin);
    addSkills(describeSkillPath(join(dir, 'skills'), { homeDir, enabled }));
    snap.hooks.push(...collectAgyHooks(readJsonSafe(join(dir, 'hooks.json')), `config/plugins/${plugin}/hooks.json`));
    const mcp = readJsonSafe(join(dir, 'mcp_config.json')) ?? readJsonSafe(join(dir, 'mcp.json'));
    for (const [name, cfg] of Object.entries(mcpServersOf(mcp))) {
      if (servers.has(name)) continue;
      servers.set(name, enabled ? cfg : { ...cfg, enabled: false });
    }
  }
  for (const [name, cfg] of servers) snap.mcpServers.push(describeMcpServer(name, cfg));
  addSkills(describeSkillPath(join(homeDir, '.agents', 'skills'), { homeDir }));

  // Hooks：settings.json（BeforeTool/AfterTool…）与 config/hooks.json（可按 hook 名分组）；插件 hooks.json 已在上面汇入
  snap.hooks.push(...collectAgyHooks(settings.hooks, 'settings.json'));
  snap.hooks.push(...collectAgyHooks(readJsonSafe(join(configDir, 'hooks.json')), 'config/hooks.json'));

  snap.routing.model = asString(settings.model) ?? asString(configJson.userSettings?.orchestratorModel);
  // 维度 5 静态韧性：仅由配置证据映射，无证据保持 null
  const installed = [...pluginNames, ...snap.mcpServers.map((m) => m.name)].map((s) => s.toLowerCase());
  snap.resilience.hasHookGuard = snap.hooks.length > 0;
  if (hasObjectSetting(settings.permissions) || hasObjectSetting(configJson.permissions) || snap.hooks.some((h) => /beforetool|pretooluse/i.test(h.event))) {
    snap.resilience.hasPermissionGate = true;
  }
  if (snap.agents.length > 0 || installed.some((s) => /pi-worker|subagent/.test(s))) snap.resilience.hasSubagentIsolation = true;
  if (installed.some((s) => /shared-memory|memory|recall/.test(s))) snap.resilience.hasOnDemandRecall = true;
  return snap;
}

/** permissions 类配置只要存在（任意对象 / 数组）即视为证据。 */
function hasObjectSetting(v) {
  return v !== null && v !== undefined && typeof v === 'object';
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
  let truncatedResults = 0;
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
  // 多步工具循环：每个 PLANNER_RESPONSE（= 一次模型步骤）开启新轮；GENERIC 工具结果行仅归属当前轮（按顺序回填字符数，绝不写入正文）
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
          // 懒加载 call_mcp_tool：仅取非私密标识符字段 ServerName / ToolName；Arguments 等正文永不读取
          const args = call?.args && typeof call.args === 'object' ? call.args : {};
          const lazyServer = name === 'call_mcp_tool' ? parseAgyLazyMcpServer(args.ServerName) : null;
          const lazy = name === 'call_mcp_tool' ? { mcpServer: lazyServer, mcpTool: lazyServer ? asIdentifier(args.ToolName) : null } : {};
          const tc = makeToolCall(name, lazy);
          turn.toolCalls.push(tc);
          if (tc.category === 'ask') turn.hadApprovalOrAsk = true;
          // MCP 调用遥测：原生 mcp_<plugin>_<server>_<tool> 与懒加载 call_mcp_tool 均记入（仅 server / tool 名）
          if (tc.category === 'mcp' && tc.mcpServer) session.mcpInvocations.push({ server: tc.mcpServer, tool: tc.mcpTool ?? name, turnIndex: turn.index, at });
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
      if (type === 'GENERIC') {
        // 工具返回行：按顺序回填到当前轮尚未填 outputChars 的调用；多余返回忽略，缺返回的调用保留 undefined 交给维度 3 回退判定
        if (typeof row.content !== 'string' || !current) return;
        const call = current.toolCalls.find((t) => t.outputChars === undefined);
        if (!call) return;
        call.outputChars = visibleChars(row.content);
        if (Array.isArray(row.truncated_fields) && row.truncated_fields.includes('content')) truncatedResults += 1;
        return;
      }
      if (type === 'CHECKPOINT' || /APPROVAL|ASK_USER|ASKUSER/i.test(type)) {
        if (current) current.hadApprovalOrAsk = true;
      }
    },
  });
  session.warnings.push(...warnings);
  if (truncatedResults > 0) session.warnings.push(`${truncatedResults} 条 GENERIC 工具返回在日志中已截断（truncated_fields 含 content），toolCall.outputChars 仅为下界`);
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
