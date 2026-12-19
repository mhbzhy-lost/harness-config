// Task 1 验收测试：统一 IR、脱敏工具、只读存储辅助与六大 Harness 适配器。
// 仅依赖 Node.js 内置模块；所有 fixture 均在 OS 临时目录内合成，不触碰真实 ~/. 配置。
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, existsSync, readdirSync,
  realpathSync, statSync, readFileSync, chmodSync,
} from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';

import {
  estimateTokens, summarizeCommand, sanitizeText, redactDeep, assertNoSecrets, isSecretPath,
  classifyToolCategory, parseMcpToolName, parseAgyLazyMcpServer, isMainModule, readJsonSafe, readJsoncSafe, readJsonlSafe,
  readZstdJsonlSafe, querySqliteReadOnly, createEmptyConfigSnapshot, createEmptySession,
  parseCommonCliArgs, parseFrontmatter, makeTurn, describeSkillPath, visibleChars, asIdentifier,
} from '../harness-eval/scripts/lib/ir.mjs';
import {
  SUPPORTED_HARNESSES, detectHarnesses, loadHarnessConfig, loadHarnessSessions,
} from '../harness-eval/scripts/lib/adapters/index.mjs';
import { findReadOnlyChains, auditTrajectoryEfficiency } from '../harness-eval/scripts/trajectory-efficiency-audit.mjs';
import { auditAttentionRouting } from '../harness-eval/scripts/attention-routing-audit.mjs';
import { auditResilienceChecklist } from '../harness-eval/scripts/change-gate-eval.mjs';

const PREFIX_CLI = join(process.cwd(), 'harness-eval/scripts/prefix-cache-audit.mjs');

const IR_URL = pathToFileURL(join(process.cwd(), 'harness-eval/scripts/lib/ir.mjs')).href;
const TMP_ROOTS = [];
const SQLITE_TMP_PREFIX = 'harness-eval-sqlite-';

function mkTmp(label) {
  const dir = mkdtempSync(join(tmpdir(), `heval-${label}-`));
  TMP_ROOTS.push(dir);
  return dir;
}

after(() => {
  for (const dir of TMP_ROOTS) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略清理失败 */ }
  }
});

// ---------------------------------------------------------------------------
// 金丝雀：任何导出结果（JSON 序列化后）都不得包含以下任何字符串。
// ---------------------------------------------------------------------------
const CANARIES = [
  'sk-CANARY_HOOK', 'sk-CANARY_MCP', 'sk-CANARY_QWEN_ENV', 'sk-CANARY_CLAUDE_ENV',
  'sk-CANARY_TOML', 'sk-CANARY_TOML_ENV', 'sk-CANARY_TOML_HDR', 'sk-CANARY_CODEX_AUTH',
  'sk-CANARY_OC', 'sk-CANARY_OC_ENV', 'sk-CANARY_OC_HDR', 'sk-CANARY_OC_SERVICE',
  'SECRET_CLAUDE_HISTORY_CANARY', 'SECRET_PI_PROMPT_CANARY', 'SECRET_PI_TITLE_CANARY',
  'SECRET_PI_EXEC_CANARY', 'SECRET_PI_USER_CANARY', 'SECRET_PI_USER2_CANARY', 'SECRET_PI_SUMMARY_CANARY',
  'SECRET_AGY_USER_CANARY', 'SECRET_AGY_USER2_CANARY', 'SECRET_QWEN_USER_CANARY',
  'SECRET_CLAUDE_USER_CANARY', 'SECRET_CODEX_USER_CANARY', 'SECRET_CODEX_USER2_CANARY',
  'SECRET_OC_USER_CANARY', 'SECRET_OC_USER2_CANARY', 'SECRET_OC_SUMMARY_CANARY', 'SECRET_PROVIDER_KEY',
  'sk-CANARY_PLUGIN_DUP', 'sk-CANARY_PLUGIN_ENV', 'sk-CANARY_PLUGIN_HDR', 'sk-CANARY_PLUGIN_HOOK', 'sk-CANARY_PLUGIN_URL',
  'sk-CANARY_PI_PLUGIN_ENV', 'sk-CANARY_PI_PLUGIN_URL', 'SECRET_AGY_ARGS_CANARY', 'SECRET_AGY_TOOL_OUT_CANARY', 'SECRET_PI_TOOL_OUT_CANARY',
];
function assertClean(obj, label = '') {
  const text = typeof obj === 'string' ? obj : JSON.stringify(obj);
  assert.equal(typeof text, 'string');
  assertNoSecrets(text, CANARIES);
  for (const c of CANARIES) assert.ok(!text.includes(c), `${label} 泄露金丝雀 ${c}`);
}

function writeFile(path, content) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof content === 'string' ? content : `${JSON.stringify(content)}\n`);
}

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const NOW = Date.now();
const T0 = NOW - 2 * DAY; // 两天前，落在默认 30 天窗口内
const iso = (ms) => new Date(ms).toISOString();

// ---------------------------------------------------------------------------
// 合成 Home：六大 Harness 的配置与轨迹 fixture
// ---------------------------------------------------------------------------
function buildHome() {
  const home = mkTmp('home');
  const fx = { home };

  // ===================== AGY =====================
  const agy = join(home, '.gemini');
  writeFile(join(agy, 'settings.json'), {
    hooks: {
      BeforeTool: [{ matcher: 'run_shell_command', hooks: [{ type: 'command', command: 'bash "/x/r2c/hook.sh" --token sk-CANARY_HOOK', timeout: 5000 }] }],
    },
    mcpServers: {},
  });
  writeFile(join(agy, 'config', 'hooks.json'), {
    AfterTool: [{ matcher: 'run_shell_command', hooks: [{ type: 'command', command: 'bash "/x/r2c/hook2.sh"', timeout: 3000 }] }],
  });
  // 技能：skills.json 同时指向单个 SKILL.md 与技能容器目录；容器内 harness-eval/ 绝不进入快照
  writeFile(join(agy, 'config', 'skills.json'), { entries: [{ path: join(home, 'skills', 'agy-s1', 'SKILL.md') }, { path: join(home, 'agy-skills-cont') }] });
  writeFile(join(home, 'skills', 'agy-s1', 'SKILL.md'), '---\nname: agy-s1\ndescription: demo skill\n---\nUse me carefully please.');
  writeFile(join(home, 'agy-skills-cont', 'agy-s2', 'SKILL.md'), '---\nname: agy-s2\ndescription: container skill\n---\nContainer skill body.');
  writeFile(join(home, 'agy-skills-cont', 'agy-s3', 'SKILL.md'), '---\nname: agy-s3\ndescription: another container skill\n---\nAnother body.');
  writeFile(join(home, 'agy-skills-cont', 'README.md'), 'not a skill');
  writeFile(join(home, 'agy-skills-cont', 'harness-eval', 'SKILL.md'), '---\nname: harness-eval\ndescription: never a skill\n---\nMust never be scanned.');
  writeFile(join(agy, 'config', 'config.json'), { plugins: { p1: { enabled: true }, p2: { enabled: false } }, userSettings: { orchestratorModel: 'gemini-3-pro-preview' } });
  writeFile(join(agy, 'config', 'agents', 'reviewer.md'), '---\nname: reviewer\nmodel: gemini-3-flash\ntools: read, grep\n---\nReview the code.');
  writeFile(join(agy, 'config', 'rules', 'harness-config.md'), '# 全局规则\n请遵循仓库约定。');
  writeFile(join(agy, 'config', 'mcp_config.json'), {
    mcpServers: { demo: { command: 'npx', args: ['--api-key', 'sk-CANARY_MCP', '-y', 'server'] } },
  });
  // 插件：config/plugins/<plugin>/{mcp_config.json|mcp.json, hooks.json, skills/}；<home>/.agents/skills/ 共享技能
  const agyPlugins = join(agy, 'config', 'plugins');
  writeFile(join(agyPlugins, 'p1', 'mcp_config.json'), {
    mcpServers: {
      demo: { command: 'npx', args: ['-y', 'dupe'] },
      plug1: { command: 'node', args: ['${PLUGIN_ROOT}/src/server.ts'], env: { API_KEY: 'sk-CANARY_PLUGIN_ENV' }, headers: { Authorization: 'Bearer sk-CANARY_PLUGIN_HDR' } },
    },
  });
  writeFile(join(agyPlugins, 'p1', 'mcp.json'), { mcpServers: { 'p1-ignored': { command: 'node', args: ['ignored.js'] } } });
  writeFile(join(agyPlugins, 'p1', 'hooks.json'), { 'plug-before': [{ matcher: 'run_shell_command', hooks: [{ type: 'command', command: 'node ${PLUGIN_ROOT}/hooks/guard.js --token sk-CANARY_PLUGIN_HOOK', timeout: 1500 }] }] });
  writeFile(join(agyPlugins, 'p1', 'skills', 'agy-p1', 'SKILL.md'), '---\nname: agy-p1\ndescription: plugin skill\n---\nPlugin skill body.');
  writeFile(join(agyPlugins, 'p2', 'mcp.json'), { mcpServers: { plug2: { url: 'https://user:pw@mcp.example.com/x?token=sk-CANARY_PLUGIN_URL' } } });
  writeFile(join(agyPlugins, 'shared-memory', 'mcp_config.json'), { mcpServers: { 'shared-memory': { command: 'node', args: ['${PLUGIN_ROOT}/server.js'] } } });
  // 插件 hooks.json 真实形态：按 hook 名分组，且事件列表元素为裸 hook 对象（无 matcher/hooks 包装）
  writeFile(join(agyPlugins, 'shared-memory', 'hooks.json'), { 'shared-memory-session-start': { enabled: true, SessionStart: [{ type: 'command', command: 'node ${PLUGIN_ROOT}/hooks/start.js', timeout: 30 }] }, 'shared-memory-stop': { Stop: [{ type: 'command', command: 'node ${PLUGIN_ROOT}/hooks/stop.js' }] } });
  writeFile(join(home, '.agents', 'skills', 'agy-shared', 'SKILL.md'), '---\nname: agy-shared\ndescription: shared skill\n---\nShared skill body.');
  const agyBrain = join(agy, 'antigravity', 'brain');
  fx.agyBrainId = 'agy-brain-main';
  fx.agySubBrainId = 'agy-brain-sub';
  writeFile(join(agyBrain, fx.agyBrainId, '.system_generated', 'logs', 'transcript.jsonl'), [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(T0), content: 'SECRET_AGY_USER_CANARY hello' },
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso(T0 + 1000), model: 'gemini-3-pro', input_tokens: 5000, cache_read_tokens: 3000, output_tokens: 120, thinking: '...', content: 'ok', tool_calls: [{ name: 'run_shell_command', args: { command: 'ls' } }] },
    { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: iso(T0 + 1500), content: 'file' },
    { step_index: 3, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(T0 + 2000), content: 'SECRET_AGY_USER2_CANARY again' },
    { step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso(T0 + 3000), model: 'gemini-3-pro', input_tokens: 4000, cache_read_tokens: 4500, output_tokens: 80, content: 'done', tool_calls: [] },
    '{not json at all',
    { step_index: 5, source: 'SYSTEM', type: 'CHECKPOINT', status: 'DONE', created_at: iso(T0 + 3500) },
  ].map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n');
  writeFile(join(agyBrain, fx.agyBrainId, '.system_generated', 'subagents', '11111111-1111-4111-8111-111111111111.json'), {
    conversationId: fx.agySubBrainId, subagentDescriptor: { typeName: 'read_only_agent', role: 'explorer' }, state: 'DONE', spawnStepIndex: 1,
  });
  writeFile(join(agyBrain, fx.agySubBrainId, '.system_generated', 'logs', 'transcript.jsonl'), [
    { step_index: 0, source: 'SYSTEM', type: 'USER_INPUT', status: 'DONE', created_at: iso(T0 + 1500), content: 'SECRET_AGY_SUB_PROMPT_CANARY' },
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso(T0 + 1600), model: 'gemini-3-flash', input_tokens: 800, cache_read_tokens: 0, output_tokens: 30, content: 'sub done', tool_calls: [] },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n');
  fx.agyOldBrainId = 'agy-brain-old';
  writeFile(join(agyBrain, fx.agyOldBrainId, '.system_generated', 'logs', 'transcript.jsonl'), [
    { step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso(T0 - 40 * DAY), model: 'gemini-3-pro', input_tokens: 10, cache_read_tokens: 0, output_tokens: 1, content: 'old', tool_calls: [] },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n');

  // ===================== Pi =====================
  const pi = join(home, '.pi', 'agent');
  writeFile(join(pi, 'settings.json'), {
    packages: ['npm:pi-subagents@1.0.0', 'git:https://github.com/example/pi-ext.git#abc123'],
    extensions: ['./extensions/local.ts'],
    defaultTools: ['read', 'bash', 'codemode'],
    // 第二条为同路径重复条目（去重后以首条为准）；第三条为技能容器目录
    skills: [join(home, 'skills', 'pi-s1'), { path: join(home, 'skills', 'pi-s1'), enabled: false }, join(home, 'pi-skills-cont')],
    compaction: { enabled: true, reserveTokens: 20000 },
  });
  writeFile(join(home, 'skills', 'pi-s1', 'SKILL.md'), '---\nname: pi-s1\ndescription: pi skill\n---\nDo the pi thing.');
  writeFile(join(home, 'pi-skills-cont', 'pi-s2', 'SKILL.md'), '---\nname: pi-s2\ndescription: container skill\n---\nContainer body.');
  writeFile(join(home, 'pi-skills-cont', 'pi-s3', 'SKILL.md'), '---\nname: pi-s3\ndescription: another\n---\nAnother body.');
  writeFile(join(home, 'pi-skills-cont', 'harness-eval', 'SKILL.md'), '---\nname: harness-eval\n---\nnever');
  writeFile(join(pi, 'skills', 'pi-root', 'SKILL.md'), '---\nname: pi-root\ndescription: root skills dir\n---\nRoot body.');
  writeFile(join(pi, 'AGENTS.md'), '# Pi 全局偏好\n默认中文回复。');
  // <home>/.agents：插件（MCP + skills）与共享技能目录
  const agentsHome = join(home, '.agents');
  writeFile(join(agentsHome, 'plugins', 'pp1', 'mcp.json'), { mcpServers: { pp1: { command: 'node', args: ['server.js'], env: { TOKEN: 'sk-CANARY_PI_PLUGIN_ENV' } } } });
  writeFile(join(agentsHome, 'plugins', 'pp1', 'skills', 'pi-pp1', 'SKILL.md'), '---\nname: pi-pp1\ndescription: plugin skill\n---\nPlugin body.');
  writeFile(join(agentsHome, 'plugins', 'pp2', 'mcp_config.json'), { mcpServers: { pp2: { url: 'https://user:pw@mcp.example.com/sse?token=sk-CANARY_PI_PLUGIN_URL' } } });
  writeFile(join(agentsHome, 'plugins', 'pp2', 'mcp.json'), { mcpServers: { 'pp2-ignored': { command: 'node', args: ['ignored.js'] } } });
  writeFile(join(agentsHome, 'skills', 'pi-shared', 'SKILL.md'), '---\nname: pi-shared\ndescription: shared\n---\nShared body.');
  writeFile(join(pi, 'agents', 'reviewer.md'), '---\nname: reviewer\ndescription: reviews\nmodel: openai/gpt-5\ntools: read, grep, bash\n---\nReview code carefully.');
  writeFile(join(pi, 'agents', 'worker.md'), '---\nname: worker\ntools:\n  - read\n  - bash\n---\nWork.');
  writeFile(join(pi, 'pi-worker', 'config.json'), {
    default: { mode: 'bypass' },
    tiers: { fast: { model: 'glm-5.4' }, heavy: { model: 'claude-opus-x' } },
    workerModeExtensions: ['mcp', 'codemode'],
  });
  writeFile(join(pi, 'auth.json'), { OPENAI_API_KEY: 'sk-CANARY_PI_AUTH' }); // 绝不能被读取
  fx.piSessionId = 'pi-session-main';
  const piCwd = 'project-x';
  writeFile(join(pi, 'sessions', piCwd, `2026-12-15T10-00-00_${fx.piSessionId}.jsonl`), [
    { type: 'session', version: 3, id: fx.piSessionId, timestamp: iso(T0), cwd: '/proj/x' },
    { type: 'model_change', provider: 'zai-coding-cn', modelId: 'glm-5.4' },
    { type: 'message', id: 'm1', timestamp: iso(T0), message: { role: 'user', content: [{ type: 'text', text: 'SECRET_PI_USER_CANARY hello' }] } },
    { type: 'message', id: 'm2', timestamp: iso(T0 + 1000), message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }, { type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'ls' } }], usage: { input: 900, output: 50, cacheRead: 100, cacheWrite: 0, reasoning: 0, totalTokens: 1050, cost: 0 }, model: 'glm-5.4', provider: 'zai-coding-cn', api: 'openai-completions', stopReason: 'toolUse' } },
    { type: 'message', id: 'm3', timestamp: iso(T0 + 2000), message: { role: 'toolResult', toolCallId: 'c1', toolName: 'bash', content: [{ type: 'text', text: 'file' }], isError: false, durationMs: 12 } },
    { type: 'message', id: 'm4', timestamp: iso(T0 + 3000), message: { role: 'user', content: [{ type: 'text', text: 'SECRET_PI_USER2_CANARY again' }] } },
    { type: 'message', id: 'm5', timestamp: iso(T0 + 4000), message: { role: 'assistant', content: [{ type: 'text', text: 'done' }, { type: 'toolCall', id: 'c2', name: 'ask_user_question', arguments: { question: 'ok?' } }], usage: { input: 10, output: 20, cacheRead: 1900, cacheWrite: 100, reasoning: 5, totalTokens: 2030, cost: 0 }, model: 'glm-5.4', provider: 'zai-coding-cn', api: 'anthropic-messages', stopReason: 'toolUse' } },
    '{broken',
    { type: 'compaction', id: 'cmp1', timestamp: iso(T0 + 5000), summary: 'SECRET_PI_SUMMARY_CANARY', tokensBefore: 12000 },
    { type: 'message', id: 'm6', timestamp: iso(T0 + 6000), message: { role: 'toolResult', toolCallId: 'c2', toolName: 'ask_user_question', content: [{ type: 'text', text: 'yes' }], isError: false, durationMs: 5 } },
  ].map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n');
  writeFile(join(pi, 'pi-worker', 'tasks', `${fx.piSessionId}.json`), {
    taskId: fx.piSessionId, prompt: 'SECRET_PI_PROMPT_CANARY do the work', title: 'SECRET_PI_TITLE_CANARY', parentSessionTitle: 'SECRET_PI_TITLE_CANARY',
    cwd: '/proj/x', parentSessionId: 'pi-parent-session', status: 'completed', tier: 'heavy', model: 'glm-5.4', provider: 'zai-coding-cn', thinking: 'high',
    createdAt: iso(T0), updatedAt: iso(T0 + 6000), turnCount: 2, roundCount: 4, stopReason: 'done', exitCode: 0,
    executedCommands: [{ command: 'echo SECRET_PI_EXEC_CANARY', isError: false, durationMs: 3 }, { command: 'ls', isError: false, durationMs: 4 }],
    recentEvents: [1, 2, 3],
  });
  writeFile(join(pi, 'pi-worker', 'tasks', 'pi-task-without-session.json'), { taskId: 'pi-task-without-session', prompt: 'SECRET_PI_PROMPT_CANARY orphan' });
  fx.piOldSessionId = 'pi-session-old';
  writeFile(join(pi, 'sessions', piCwd, `2026-11-01T10-00-00_${fx.piOldSessionId}.jsonl`), [
    { type: 'session', version: 3, id: fx.piOldSessionId, timestamp: iso(T0 - 40 * DAY), cwd: '/proj/x' },
    { type: 'message', id: 'o1', timestamp: iso(T0 - 40 * DAY), message: { role: 'assistant', content: [{ type: 'text', text: 'old' }], usage: { input: 5, output: 1, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 6 }, model: 'glm-5.4', provider: 'zai-coding-cn', api: 'openai-completions', stopReason: 'stop' } },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n');

  // ===================== Qwen =====================
  const qw = join(home, '.qwen');
  writeFile(join(qw, 'settings.json'), {
    env: { OPENAI_API_KEY: 'sk-CANARY_QWEN_ENV' },
    skills: { directories: [join(home, 'skills', 'qw-dir')] },
    hooks: { SessionStart: [{ matcher: '', hooks: [{ type: 'command', command: 'bash /x/init.sh --key sk-CANARY_HOOK' }] }] },
    model: 'qwen4-max-preview',
    fastModel: 'qwen4-flash',
    agents: { 'review-agent': { model: 'qwen4-max-preview' } },
  });
  writeFile(join(home, 'skills', 'qw-dir', 'qw-a', 'SKILL.md'), '---\nname: qw-a\n---\nQwen skill A.');
  writeFile(join(home, 'skills', 'qw-dir', 'qw-b', 'SKILL.md'), '---\nname: qw-b\n---\nQwen skill B.');
  writeFile(join(qw, 'QWEN.md'), '# QWEN 全局偏好\n中文回复。');
  writeFile(join(qw, 'agents', 'review-agent.md'), '---\nname: review-agent\ndescription: review\nmodel: qwen4-max-preview\ntools: read, grep, bash\n---\nReview.');
  writeFile(join(qw, 'agents', 'planner.md'), '---\nname: planner\ntools: [read, write]\n---\nPlan.');
  fx.qwenSessionId = 'qwen-chat-main';
  writeFile(join(qw, 'projects', '-proj-x', 'chats', `${fx.qwenSessionId}.jsonl`), [
    { type: 'user', timestamp: iso(T0), sessionId: fx.qwenSessionId, message: { role: 'user', parts: [{ text: 'SECRET_QWEN_USER_CANARY hi' }] } },
    { type: 'assistant', timestamp: iso(T0 + 1000), sessionId: fx.qwenSessionId, model: 'qwen4-max-preview', message: { role: 'model', parts: [{ thought: true, text: 'thinking...' }, { text: 'answer' }, { functionCall: { id: 'c1', name: 'read_file', args: { path: 'a.ts' } } }] }, usageMetadata: { promptTokenCount: 1200, candidatesTokenCount: 80, thoughtsTokenCount: 30, totalTokenCount: 1310, cachedContentTokenCount: 800 } },
    { type: 'tool_result', timestamp: iso(T0 + 2000), sessionId: fx.qwenSessionId, message: { role: 'user', parts: [{ functionResponse: { id: 'c1', name: 'read_file', response: { output: '...' } } }] } },
    { type: 'system', timestamp: iso(T0 + 2500), sessionId: fx.qwenSessionId, subtype: 'chat_compression' },
    { type: 'user', timestamp: iso(T0 + 2800), sessionId: fx.qwenSessionId, message: { role: 'user', parts: [{ text: 'SECRET_QWEN_USER2_CANARY again' }] } },
    { type: 'assistant', timestamp: iso(T0 + 3000), sessionId: fx.qwenSessionId, model: 'qwen4-max-preview', message: { role: 'model', parts: [{ text: 'done' }] }, usageMetadata: { promptTokenCount: 500, candidatesTokenCount: 20, thoughtsTokenCount: 0, totalTokenCount: 520 } },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n');

  // ===================== Claude =====================
  const cl = join(home, '.claude');
  writeFile(join(cl, 'settings.json'), {
    env: { ANTHROPIC_API_KEY: 'sk-CANARY_CLAUDE_ENV' },
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'python3 -m hook_guard --key sk-CANARY_HOOK' }] }] },
    model: 'opus',
    autoCompactEnabled: true,
  });
  writeFile(join(cl, 'CLAUDE.md'), '# CLAUDE 全局\nFollow repo conventions.');
  writeFile(join(cl, 'skills', 'cl-s1', 'SKILL.md'), '---\nname: cl-s1\n---\nClaude skill one.');
  writeFile(join(cl, 'skills', 'cl-s2', 'SKILL.md'), '---\nname: cl-s2\n---\nClaude skill two.');
  writeFile(join(cl, 'agents', 'reviewer.md'), '---\nname: reviewer\ndescription: reviews\nmodel: sonnet\ntools: Read, Grep, Bash\n---\nReview code.');
  writeFile(join(home, '.claude.json'), {
    mcpServers: { demo: { command: 'npx', args: ['-y', 'server', '--api-key', 'sk-CANARY_MCP'] } },
    projects: { '/proj/x': { history: [{ display: 'SECRET_CLAUDE_HISTORY_CANARY', timestamp: iso(T0) }] } },
  });
  fx.claudeSessionId = 'claude-session-main';
  writeFile(join(cl, 'projects', '-proj-x', `${fx.claudeSessionId}.jsonl`), [
    { type: 'user', sessionId: fx.claudeSessionId, timestamp: iso(T0), isSidechain: false, message: { role: 'user', content: [{ type: 'text', text: 'SECRET_CLAUDE_USER_CANARY hi' }] } },
    { type: 'assistant', sessionId: fx.claudeSessionId, timestamp: iso(T0 + 1000), isSidechain: false, message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }, { type: 'tool_use', id: 'c1', name: 'Bash', input: { command: 'ls' } }], usage: { input_tokens: 50, cache_read_input_tokens: 1000, cache_creation_input_tokens: 200, output_tokens: 40 }, model: 'claude-opus-x', stop_reason: 'tool_use' } },
    { type: 'user', sessionId: fx.claudeSessionId, timestamp: iso(T0 + 2000), isSidechain: false, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'file' }] } },
    { type: 'user', sessionId: fx.claudeSessionId, timestamp: iso(T0 + 2500), isSidechain: false, message: { role: 'user', content: [{ type: 'text', text: '<command-name>/clear</command-name>' }] }, isMeta: true },
    { type: 'assistant', sessionId: fx.claudeSessionId, timestamp: iso(T0 + 3000), isSidechain: false, message: { role: 'assistant', content: [{ type: 'text', text: 'done' }], usage: { input_tokens: 10, cache_read_input_tokens: 1200, cache_creation_input_tokens: 0, output_tokens: 20 }, model: 'claude-opus-x', stop_reason: 'end_turn' } },
    { type: 'system', sessionId: fx.claudeSessionId, timestamp: iso(T0 + 3500), isSidechain: false, subtype: 'compact_boundary', compactMetadata: { trigger: 'auto', preTokens: 50000 } },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n');
  fx.claudeSubagentId = 'agent-abc123';
  writeFile(join(cl, 'projects', '-proj-x', fx.claudeSessionId, 'subagents', `${fx.claudeSubagentId}.jsonl`), [
    { type: 'user', sessionId: fx.claudeSubagentId, parentSessionId: fx.claudeSessionId, agentId: 'abc123', timestamp: iso(T0 + 2200), isSidechain: true, message: { role: 'user', content: [{ type: 'text', text: 'SECRET_CLAUDE_SUB_CANARY review please' }] } },
    { type: 'assistant', sessionId: fx.claudeSubagentId, parentSessionId: fx.claudeSessionId, agentId: 'abc123', timestamp: iso(T0 + 2300), isSidechain: true, message: { role: 'assistant', content: [{ type: 'tool_use', id: 's1', name: 'AskUserQuestion', input: {} }], usage: { input_tokens: 30, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 15 }, model: 'claude-sonnet-x', stop_reason: 'tool_use' } },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n');

  // ===================== Codex =====================
  const cx = join(home, '.codex');
  writeFile(join(cx, 'config.toml'), `# Codex 配置
model = "gpt-5.1"
approval_policy = "on-request"
model_reasoning_effort = "medium"

[mcp_servers.demo]
command = "npx"
args = ["--api-key", "sk-CANARY_TOML", "-y", "server"]

[mcp_servers.demo.env]
API_KEY = "sk-CANARY_TOML_ENV"

[mcp_servers.demo.http_headers]
"X-Api-Key" = "sk-CANARY_TOML_HDR"

[mcp_servers.remote]
url = "https://mcp.example.com/mcp"
enabled = false

[plugins."developer@openai"]
enabled = true

[projects."/proj/x"]
trust_level = "trusted"
`);
  writeFile(join(cx, 'AGENTS.md'), '# CODEX 全局\nFollow AGENTS.');
  writeFile(join(cx, 'skills', 'cx-s1', 'SKILL.md'), '---\nname: cx-s1\n---\nCodex skill one.');
  writeFile(join(cx, 'auth.json'), { OPENAI_API_KEY: 'sk-CANARY_CODEX_AUTH' }); // 绝不能被读取
  fx.codexSessionId = 'codex-main-0001';
  fx.codexSubId = 'codex-sub-0002';
  const t0Date = new Date(T0);
  const t0Y = String(t0Date.getUTCFullYear());
  const t0M = String(t0Date.getUTCMonth() + 1).padStart(2, '0');
  const t0D = String(t0Date.getUTCDate()).padStart(2, '0');
  const dayDir = join(cx, 'sessions', t0Y, t0M, t0D);
  writeFile(join(dayDir, `rollout-${t0Y}-${t0M}-${t0D}T10-00-00-${fx.codexSessionId}.jsonl`), [
    { timestamp: iso(T0), type: 'session_meta', payload: { id: fx.codexSessionId, timestamp: iso(T0), cwd: '/proj/x', originator: 'codex_cli_rs', cli_version: '0.50.0', source: 'cli', thread_source: 'cli' } },
    { timestamp: iso(T0 + 10), type: 'turn_context', payload: { cwd: '/proj/x', approval_policy: 'on-request', sandbox_policy: { type: 'workspace-write' }, model: 'gpt-5.1', effort: 'medium' } },
    { timestamp: iso(T0 + 100), type: 'event_msg', payload: { type: 'user_message', message: 'SECRET_CODEX_USER_CANARY hello', kind: 'plain' } },
    { timestamp: iso(T0 + 200), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'SECRET_CODEX_USER_CANARY hello' }] } },
    { timestamp: iso(T0 + 300), type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: '{"command":["ls"]}', call_id: 'c1' } },
    { timestamp: iso(T0 + 400), type: 'response_item', payload: { type: 'function_call_output', call_id: 'c1', output: 'file' } },
    { timestamp: iso(T0 + 500), type: 'event_msg', payload: { type: 'item_completed', item: { id: 'i1', type: 'CommandExecution', command: '/bin/ls -la', aggregated_output: '...', exit_code: 0, status: 'completed' } } },
    { timestamp: iso(T0 + 600), type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 9000, cached_input_tokens: 5000, output_tokens: 300 }, last_token_usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 50, reasoning_output_tokens: 20, input_tokens_details: { cached_tokens: 400 } }, model_context_window: 272000 } } },
    { timestamp: iso(T0 + 650), type: 'event_msg', payload: { type: 'context_compacted', info: { trigger: 'auto' } } },
    { timestamp: iso(T0 + 700), type: 'event_msg', payload: { type: 'user_message', message: 'SECRET_CODEX_USER_CANARY again', kind: 'plain' } },
    { timestamp: iso(T0 + 800), type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 19000, cached_input_tokens: 12000, output_tokens: 600 }, last_token_usage: { input_tokens: 1100, cached_input_tokens: 1100, output_tokens: 60, reasoning_output_tokens: 10 }, model_context_window: 272000 } } },
    { timestamp: iso(T0 + 900), type: 'event_msg', payload: { type: 'task_complete', turn_id: 't2', last_agent_message: 'done' } },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n');
  // .zst：内容为明文 JSONL，由假 zstd（cat 包装）解压
  writeFile(join(dayDir, `rollout-${t0Y}-${t0M}-${t0D}T10-05-00-${fx.codexSubId}.zst`), [
    { timestamp: iso(T0), type: 'session_meta', payload: { id: fx.codexSubId, timestamp: iso(T0), cwd: '/proj/x', source: { subagent: { thread_spawn: { parent_thread_id: fx.codexSessionId, agent_nickname: 'scout', agent_role: 'explorer' } } } } },
    { timestamp: iso(T0 + 100), type: 'event_msg', payload: { type: 'user_message', message: 'SECRET_CODEX_USER2_CANARY go', kind: 'plain' } },
    { timestamp: iso(T0 + 300), type: 'response_item', payload: { type: 'function_call', name: 'mcp__demo__search', arguments: '{}', call_id: 'c2' } },
    { timestamp: iso(T0 + 400), type: 'event_msg', payload: { type: 'item_completed', item: { type: 'McpToolCall', server: 'demo', tool: 'search', arguments: {}, status: 'completed' } } },
    { timestamp: iso(T0 + 500), type: 'token_usage_record', payload: { turn_id: 't1', usage: { input_tokens: 100, cached_input_tokens: 400, output_tokens: 10, reasoning_output_tokens: 5 } } },
    { timestamp: iso(T0 + 600), type: 'event_msg', payload: { type: 'user_message', message: 'SECRET_CODEX_USER2_CANARY more', kind: 'plain' } },
    { timestamp: iso(T0 + 700), type: 'token_usage_record', payload: { turn_id: 't2', usage: { input_tokens: 150, cached_input_tokens: 250, output_tokens: 7, reasoning_output_tokens: 0 } } },
    { timestamp: iso(T0 + 800), type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 800, cached_input_tokens: 650, output_tokens: 17 } } } },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n');

  // ===================== OpenCode =====================
  const ocCfg = join(home, '.config', 'opencode');
  writeFile(join(ocCfg, 'opencode.jsonc'), `{
  // 行注释
  "$schema": "https://opencode.ai/config.json",
  "model": "openai/gpt-5",
  "mcp": {
    "demo": { "type": "local", "command": ["npx", "-y", "server", "--api-key", "sk-CANARY_OC"], "environment": { "API_KEY": "sk-CANARY_OC_ENV" }, "enabled": true, },
    "remote": { "type": "remote", "url": "https://mcp.example.com/mcp", "headers": { "Authorization": "Bearer sk-CANARY_OC_HDR" }, "enabled": false },
  },
  "provider": { "openai": { "options": { "apiKey": "sk-CANARY_OC_SERVICE" } } },
  "agent": {
    "reviewer": { "description": "reviews", "model": "openai/gpt-5", "prompt": "You review code", "tools": { "write": false }, "mode": "subagent" },
    "build": { "mode": "primary" },
  },
  "instructions": ["~/.config/opencode/AGENTS.md"],
  "skills": { "paths": ["${join(home, 'skills', 'oc-dir')}"] },
  "plugin": ["pkg-a"],
  "permission": { "edit": "ask" },
  "autocompact": true,
}
`);
  writeFile(join(ocCfg, 'AGENTS.md'), '# OpenCode 全局\nBe concise.');
  writeFile(join(home, 'skills', 'oc-dir', 'oc-s1', 'SKILL.md'), '---\nname: oc-s1\n---\nOpenCode skill one.');
  fx.ocDbPath = join(home, '.local', 'share', 'opencode', 'opencode.db');
  fx.ocSessionA = 'oc-session-a';
  fx.ocSessionB = 'oc-session-b';
  fx.ocSessionOld = 'oc-session-old';
  return fx;
}

// SQL 字符串字面量（单引号转义）
const sqlStr = (v) => `'${String(v).replaceAll("'", "''")}'`;
const sqlVal = (v) => (v === null || v === undefined ? 'NULL' : typeof v === 'number' ? String(v) : sqlStr(v));

async function createSqliteDb(dbPath, statements) {
  mkdirSync(dirname(dbPath), { recursive: true });
  const nodeSqlite = await import('node:sqlite').catch(() => null);
  if (nodeSqlite) {
    const db = new nodeSqlite.DatabaseSync(dbPath);
    for (const s of statements) db.exec(s);
    db.close();
    return 'node:sqlite';
  }
  const cli = findBin('sqlite3');
  if (cli) {
    execFileSync(cli, [dbPath], { input: `${statements.join(';\n')};\n`, stdio: ['pipe', 'ignore', 'ignore'] });
    return 'sqlite3-cli';
  }
  return null;
}

function findBin(name) {
  for (const dir of (process.env.PATH || '').split(':')) {
    const p = join(dir, name);
    try { if (statSync(p).isFile()) return p; } catch { /* 继续 */ }
  }
  return null;
}

function ocSchema() {
  return [
    'CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER, tokens_cache_read INTEGER, tokens_cache_write INTEGER, cost REAL, time_created INTEGER, time_updated INTEGER, time_compacting INTEGER, agent TEXT)',
    'CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT)',
    'CREATE TABLE session_part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT)',
  ];
}

function ocRows(fx) {
  const ins = (table, cols, rows) => rows.map((r) => `INSERT INTO ${table} (${cols.join(',')}) VALUES (${cols.map((c) => sqlVal(r[c])).join(',')})`).join(';\n');
  return [
    ins('session_v2', ['id', 'parent_id', 'directory', 'tokens_input', 'tokens_output', 'tokens_reasoning', 'tokens_cache_read', 'tokens_cache_write', 'cost', 'time_created', 'time_updated', 'time_compacting', 'agent'], [
      { id: fx.ocSessionA, parent_id: null, directory: '/proj/x', tokens_input: 1700, tokens_output: 70, tokens_reasoning: 30, tokens_cache_read: 2900, tokens_cache_write: 100, cost: 0.01, time_created: T0, time_updated: T0 + 5000, time_compacting: null, agent: 'build' },
      { id: fx.ocSessionB, parent_id: fx.ocSessionA, directory: '/proj/x', tokens_input: 400, tokens_output: 20, tokens_reasoning: 0, tokens_cache_read: 100, tokens_cache_write: 0, cost: 0, time_created: T0 + 2000, time_updated: T0 + 2500, time_compacting: null, agent: 'reviewer' },
      { id: fx.ocSessionOld, parent_id: null, directory: '/proj/x', tokens_input: 5, tokens_output: 1, tokens_reasoning: 0, tokens_cache_read: 0, tokens_cache_write: 0, cost: 0, time_created: T0 - 40 * DAY, time_updated: T0 - 40 * DAY, time_compacting: null, agent: 'build' },
    ]),
    ins('session_message', ['id', 'session_id', 'type', 'seq', 'time_created', 'data'], [
      { id: 'mA0', session_id: fx.ocSessionA, type: 'user', seq: 0, time_created: T0, data: '{}' },
      { id: 'mA1', session_id: fx.ocSessionA, type: 'assistant', seq: 1, time_created: T0 + 1000, data: JSON.stringify({ tokens: { input: 1000, output: 50, reasoning: 20, cache: { read: 900, write: 100 } }, model: { id: 'gpt-5', providerID: 'openai' }, agent: 'build', finish: 'tool-calls' }) },
      { id: 'mA2', session_id: fx.ocSessionA, type: 'user', seq: 2, time_created: T0 + 2000, data: '{}' },
      { id: 'mA3', session_id: fx.ocSessionA, type: 'assistant', seq: 3, time_created: T0 + 3000, data: JSON.stringify({ tokens: { input: 500, output: 10, reasoning: 0, cache: { read: 0, write: 0 } }, model: { id: 'gpt-5', providerID: 'openai' }, agent: 'build', finish: 'stop' }) },
      { id: 'mA4', session_id: fx.ocSessionA, type: 'compaction', seq: 4, time_created: T0 + 3500, data: JSON.stringify({ tokens: { input: 30000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, summary: 'SECRET_OC_SUMMARY_CANARY summary body' }) },
    ]),
    ins('session_part', ['id', 'message_id', 'session_id', 'time_created', 'data'], [
      { id: 'pA0', message_id: 'mA0', session_id: fx.ocSessionA, time_created: T0, data: JSON.stringify({ type: 'text', text: 'SECRET_OC_USER_CANARY hi' }) },
      { id: 'pA1', message_id: 'mA1', session_id: fx.ocSessionA, time_created: T0 + 1000, data: JSON.stringify({ type: 'text', text: 'ok' }) },
      { id: 'pA1t', message_id: 'mA1', session_id: fx.ocSessionA, time_created: T0 + 1100, data: JSON.stringify({ type: 'tool', tool: 'bash', callID: 'c1', state: { status: 'completed', input: { command: 'ls' }, output: 'file', time: { start: 0, end: 20 } } }) },
      { id: 'pA2', message_id: 'mA2', session_id: fx.ocSessionA, time_created: T0 + 2000, data: JSON.stringify({ type: 'text', text: 'SECRET_OC_USER2_CANARY again' }) },
      { id: 'pA3t', message_id: 'mA3', session_id: fx.ocSessionA, time_created: T0 + 3100, data: JSON.stringify({ type: 'tool', tool: 'question', callID: 'c2', state: { status: 'completed', input: {}, output: 'yes', time: { start: 0, end: 5 } } }) },
    ]),
  ];
}

function countSqliteTempDirs() {
  try { return readdirSync(tmpdir()).filter((n) => n.startsWith(SQLITE_TMP_PREFIX)).length; } catch { return 0; }
}

// ---------------------------------------------------------------------------
// IR 基础工具
// ---------------------------------------------------------------------------
describe('ir.mjs 基础工具', () => {
  test('estimateTokens：ASCII 0.25 / CJK 0.67 token 每字符，向上取整', () => {
    assert.equal(estimateTokens(''), 0);
    assert.equal(estimateTokens(null), 0);
    assert.equal(estimateTokens(undefined), 0);
    assert.equal(estimateTokens('abcd'), 1);
    assert.equal(estimateTokens('abcdefghij'.repeat(10)), 25);
    assert.equal(estimateTokens('中文'), 2); // ceil(2 * 0.67)
    assert.equal(estimateTokens('a中文'), 2); // ceil(0.25 + 1.34)
    assert.equal(estimateTokens('a'.repeat(1000)), 250);
    assert.equal(estimateTokens('      const x = 1;\n'.repeat(40)), estimateTokens('      const x = 1;\n'.repeat(40)));
  });

  test('summarizeCommand：仅输出 <basename> (<N> args)，绝不带参数', () => {
    assert.equal(summarizeCommand(['npx', '-y', 'server']), 'npx (2 args)');
    assert.equal(summarizeCommand(['/usr/local/bin/node', 'x.js', '--token', 'abc']), 'node (3 args)');
    assert.equal(summarizeCommand(['python3']), 'python3 (0 args)');
    assert.equal(summarizeCommand('/opt/homebrew/bin/npx --api-key SECRET_PROVIDER_KEY -y srv'), 'npx (4 args)');
    assert.equal(summarizeCommand('npx'), 'npx (0 args)');
    assert.equal(summarizeCommand(['C:\\tools\\npx.cmd', '/c', 'x']), 'npx.cmd (2 args)');
    assert.equal(summarizeCommand([]), null);
    assert.equal(summarizeCommand(''), null);
    assert.equal(summarizeCommand(null), null);
    assert.equal(summarizeCommand(undefined), null);
    assert.equal(summarizeCommand({ command: 'x' }), null);
    assert.equal(summarizeCommand(['bash', '-lc', 'curl -H "Authorization: Bearer x"']), 'bash (2 args)');
    assert.equal(summarizeCommand([123, 'a']), '123 (1 args)');
  });

  test('sanitizeText：移除 ANSI 转义与控制字符，保留换行制表', () => {
    assert.equal(sanitizeText('x\u001b[31my\u001b[0m\u0000z'), 'xyz');
    assert.equal(sanitizeText('a\u001b]0;title\u0007b\rc\nd\te'), 'abc\nd\te');
    assert.equal(sanitizeText(null), '');
    assert.equal(sanitizeText(42), '42');
  });

  test('redactDeep：按键名脱敏字符串值，保留数值型 token 计数与白名单键，不修改原对象', () => {
    const input = {
      apiKey: 'sk-abc', nested: { api_key: 'k', AUTHORIZATION: 'Bearer abc', Cookie: 'a=b', password: 'p', secret: 's', ipcToken: 't' },
      inputTokens: 123, cacheReadTokens: 45, tokensource: 'provider', tokenSource: 'provider', model: 'glm-5.4',
      list: ['sk-CANARY_HOOK', { note: 'use key=abcdefghijklmnop now' }], num_token: 7,
    };
    const snapshot = JSON.stringify(input);
    const out = redactDeep(input);
    assert.equal(JSON.stringify(input), snapshot, '原对象不得被修改');
    assert.equal(out.apiKey, '[REDACTED]');
    assert.equal(out.nested.api_key, '[REDACTED]');
    assert.equal(out.nested.AUTHORIZATION, '[REDACTED]');
    assert.equal(out.nested.Cookie, '[REDACTED]');
    assert.equal(out.nested.password, '[REDACTED]');
    assert.equal(out.nested.secret, '[REDACTED]');
    assert.equal(out.nested.ipcToken, '[REDACTED]');
    assert.equal(out.inputTokens, 123);
    assert.equal(out.cacheReadTokens, 45);
    assert.equal(out.num_token, 7);
    assert.equal(out.tokensource, 'provider');
    assert.equal(out.tokenSource, 'provider');
    assert.equal(out.model, 'glm-5.4');
    assert.equal(out.list[0], '[REDACTED]');
    assert.equal(out.list[1].note.includes('key=abcdefghijklmnop'), false);
    assert.equal(redactDeep(null), null);
    assert.equal(redactDeep('plain'), 'plain');
    assert.deepEqual(redactDeep([1, { a: 'b' }]), [1, { a: 'b' }]);
    const cyc = { name: 'x' }; cyc.self = cyc;
    assert.equal(redactDeep(cyc).self.name, 'x');
  });

  test('redactDeep：字符串内敏感模式按子串替换', () => {
    const out = redactDeep({ note: 'use sk-abcdefghijklmnopqrstuvwxyz123456 to auth', cmd: 'Bearer QWERTYUIOPASDFGHJKLZXCVBNM', jwt: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk' });
    assert.equal(out.note.includes('sk-abcdefghijklmnopqrstuvwxyz123456'), false);
    assert.ok(out.note.startsWith('use ') && out.note.endsWith(' to auth'));
    assert.equal(out.cmd, '[REDACTED]');
    assert.equal(out.jwt, '[REDACTED]');
  });

  test('assertNoSecrets：通过普通文本与 [REDACTED]，拒绝密钥模式且错误信息不含密钥本身', () => {
    assert.doesNotThrow(() => assertNoSecrets('{"a":1,"commandSummary":"python3 (2 args)"}'));
    assert.doesNotThrow(() => assertNoSecrets('[REDACTED]'));
    const bad = [
      'sk-CANARY_XYZ_SECRET_VALUE', 'Authorization: Bearer abcdefghijklmnop', 'token=abcdefghijklmnopqrst',
      '-----BEGIN RSA PRIVATE KEY-----', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk',
      'AIzaSyA1234567890abcdefghijklmnopqrstuv', 'AKIAABCDEFGHIJKLMNOP', 'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
    ];
    for (const text of bad) {
      assert.throws(() => assertNoSecrets(text), Error, `应拒绝: ${text.slice(0, 12)}...`);
      const err = (() => { try { assertNoSecrets(text); return null; } catch (e) { return e; } })();
      assert.ok(err && !err.message.includes(text), '错误信息不得回显秘密');
      assert.ok(err && !err.message.includes('sk-CANARY_XYZ_SECRET_VALUE'));
    }
    assert.throws(() => assertNoSecrets('inline sk-CANARY_XYZ_SECRET_VALUE here', ['sk-CANARY_XYZ_SECRET_VALUE']), /canary|金丝雀|敏感/i);
    const err2 = (() => { try { assertNoSecrets('inline sk-CANARY_XYZ_SECRET_VALUE here', ['sk-CANARY_XYZ_SECRET_VALUE']); } catch (e) { return e; } })();
    assert.ok(!err2.message.includes('sk-CANARY_XYZ_SECRET_VALUE'));
  });

  test('isSecretPath：识别凭据与私密文件，放行普通配置与轨迹', () => {
    for (const p of ['/h/.codex/auth.json', '/x/.env', '/x/.env.local', '/x/service.json', '/x/.ssh/id_ed25519', '/x/.ssh/config', '/x/credentials.json', '/x/cookies.txt', '/x/.aws/credentials', '/x/.netrc', '/x/.npmrc', '/x/.git-credentials', '/x/token.json', '/x/server.cert.pem']) {
      assert.equal(isSecretPath(p), true, p);
    }
    for (const p of ['/h/.codex/config.toml', '/h/.claude/settings.json', '/h/AGENTS.md', '/h/sessions/x.jsonl', '/h/.claude.json', '/h/.pi/agent/models.json', '/h/environment.md', '/h/.envrc.md']) {
      assert.equal(isSecretPath(p), false, p);
    }
  });

  test('classifyToolCategory / parseMcpToolName', () => {
    const table = [
      ['read', 'file'], ['read_file', 'file'], ['Read', 'file'], ['view', 'file'], ['write', 'file'], ['edit', 'file'], ['apply_patch', 'file'], ['Write', 'file'],
      ['bash', 'shell'], ['shell', 'shell'], ['run_shell_command', 'shell'], ['execute_command', 'shell'], ['Bash', 'shell'], ['powershell', 'shell'],
      ['grep', 'search'], ['glob', 'search'], ['search', 'search'], ['find', 'search'], ['ls', 'search'], ['web_search', 'search'],
      ['web_fetch', 'web'], ['fetch', 'web'], ['WebFetch', 'web'],
      ['mcp__code_review__code_review', 'mcp'], ['mcp__demo__search', 'mcp'],
      ['task', 'subagent'], ['subagent', 'subagent'], ['spawn_agent', 'subagent'], ['run_subagent', 'subagent'], ['Agent', 'subagent'],
      ['ask_user_question', 'ask'], ['AskUserQuestion', 'ask'], ['ask_user', 'ask'], ['request_user_input', 'ask'], ['question', 'ask'], ['ExitPlanMode', 'ask'],
      ['todo_write', 'other'], ['unknown_tool', 'other'], ['', 'other'], [null, 'other'],
    ];
    for (const [name, cat] of table) assert.equal(classifyToolCategory(name), cat, String(name));
    assert.deepEqual(parseMcpToolName('mcp__demo__search'), { server: 'demo', tool: 'search' });
    assert.deepEqual(parseMcpToolName('mcp__srv__ns__tool'), { server: 'srv', tool: 'ns__tool' });
    assert.equal(parseMcpToolName('bash'), null);
    assert.equal(parseMcpToolName(null), null);
  });

  test('parseMcpToolName：兼容 AGY 原生 mcp_<plugin>_<server>_<tool>（同名折叠 / 三段 / 两段），call_mcp_tool 归类 mcp，懒加载 ServerName 仅取 server', () => {
    // AGY 原生命名：plugin 与 server 同名 → mcp_<X>_<X>_<tool>
    assert.deepEqual(parseMcpToolName('mcp_pi-worker_pi-worker_pi_worker_start'), { server: 'pi-worker', tool: 'pi_worker_start' });
    assert.deepEqual(parseMcpToolName('mcp_code-review_code-review_code_review_inventory'), { server: 'code-review', tool: 'code_review_inventory' });
    // plugin ≠ server → 三段切分，server 为第二段
    assert.deepEqual(parseMcpToolName('mcp_home-connect_home_run'), { server: 'home', tool: 'run' });
    assert.deepEqual(parseMcpToolName('mcp_home-connect_comfyui_generate_image'), { server: 'comfyui', tool: 'generate_image' });
    assert.deepEqual(parseMcpToolName('mcp_home_home2_tool'), { server: 'home2', tool: 'tool' });
    // 仅两段 → mcp_<server>_<tool>
    assert.deepEqual(parseMcpToolName('mcp_chrome_devtools'), { server: 'chrome', tool: 'devtools' });
    // 非法形态一律 null
    for (const bad of ['mcp_', 'mcp__x', 'mcp_x_', 'mcp_x__y', 'mcp_', 'mcp_tool', 'call_mcp_tool', 'mcpx_a_b']) assert.equal(parseMcpToolName(bad), null, bad);
    assert.equal(classifyToolCategory('call_mcp_tool'), 'mcp', 'AGY 懒加载 MCP 调用归 mcp');
    assert.equal(classifyToolCategory('mcp_pi-worker_pi-worker_pi_worker_start'), 'mcp');
    assert.equal(parseMcpToolName('call_mcp_tool'), null, '懒加载工具名本身不含 server');
    // call_mcp_tool 的 args.ServerName 形如 <plugin>_<server>（单服务器插件亦重复插件名），只保留 server；真实轨迹中常带 JSON 引号
    assert.equal(parseAgyLazyMcpServer('code-review_code-review'), 'code-review');
    assert.equal(parseAgyLazyMcpServer('"home-connect_home"'), 'home', 'JSON 引号包裹的 ServerName 需解包');
    assert.equal(parseAgyLazyMcpServer('"deepseek-search_deepseek-search"'), 'deepseek-search');
    assert.equal(parseAgyLazyMcpServer('home-connect_home'), 'home');
    assert.equal(parseAgyLazyMcpServer('home-connect_comfyui'), 'comfyui');
    assert.equal(parseAgyLazyMcpServer('pi-worker'), 'pi-worker');
    for (const bad of [null, undefined, 42, '', 'has space', 'sk-CANARY_PLUGIN_ENV', '"sk-CANARY_PLUGIN_ENV"', 'a/b', 'x_y!', '"unterminated', '""', '"a"b"']) assert.equal(parseAgyLazyMcpServer(bad), null, String(bad));
    assert.equal(asIdentifier('"home_exec"'), 'home_exec');
    assert.equal(asIdentifier('"memory_get"'), 'memory_get');
    assert.equal(asIdentifier('"sk-CANARY_PLUGIN_ENV"'), null);
    assert.equal(asIdentifier('"'.repeat(200) + 'x'), null);
  });

  test('parseFrontmatter：解析 name/model/tools（逗号列表、行内数组、块列表）', () => {
    const a = parseFrontmatter('---\nname: reviewer\ndescription: reviews code\nmodel: openai/gpt-5\ntools: read, grep, bash\n---\nReview code carefully.');
    assert.equal(a.frontmatter.name, 'reviewer');
    assert.equal(a.frontmatter.model, 'openai/gpt-5');
    assert.deepEqual(a.tools, ['read', 'grep', 'bash']);
    assert.equal(a.body, 'Review code carefully.');
    const b = parseFrontmatter('---\nname: worker\ntools:\n  - read\n  - bash\n---\nWork.');
    assert.deepEqual(b.tools, ['read', 'bash']);
    const c = parseFrontmatter('---\nname: planner\ntools: [read, write]\n---\nPlan.');
    assert.deepEqual(c.tools, ['read', 'write']);
    const d = parseFrontmatter('no frontmatter here');
    assert.deepEqual(d.frontmatter, {});
    assert.equal(d.body, 'no frontmatter here');
  });

  test('isMainModule：兼容软链入口与 tmp → /private/tmp（macOS）', () => {
    const dir = mkTmp('main');
    const real = join(dir, 'real_main.mjs');
    writeFileSync(real, `import { isMainModule } from ${JSON.stringify(IR_URL)};\nprocess.stdout.write(String(isMainModule(import.meta.url)));\n`);
    assert.equal(isMainModule(pathToFileURL(realpathSync(real)).href, real), true);
    assert.equal(isMainModule(pathToFileURL(join(dir, 'other.mjs')).href, join(dir, 'another.mjs')), false);
    assert.equal(typeof isMainModule(import.meta.url), 'boolean');
    if (process.platform !== 'win32') {
      const link = join(dir, 'link_main.mjs');
      symlinkSync(real, link);
      const r1 = spawnSync(process.execPath, [link], { encoding: 'utf8' });
      assert.equal(r1.status, 0, r1.stderr);
      assert.equal(r1.stdout.trim(), 'true', '通过软链入口运行应判定为主模块');
      const runner = join(dir, 'runner.mjs');
      writeFileSync(runner, `await import(${JSON.stringify(pathToFileURL(real).href)});\n`);
      const r2 = spawnSync(process.execPath, [runner], { encoding: 'utf8' });
      assert.equal(r2.status, 0, r2.stderr);
      assert.equal(r2.stdout.trim(), 'false', '被其他模块导入时不得判定为主模块');
    }
  });

  test('readJsonSafe / readJsoncSafe / readJsonlSafe', () => {
    const dir = mkTmp('read');
    writeFile(join(dir, 'a.json'), '{"x": 1}');
    writeFile(join(dir, 'bad.json'), '{oops');
    writeFile(join(dir, 'b.jsonc'), '{ // c\n "a": 1, /* b */ "list": [1,2,], "s": "http://x", }');
    assert.deepEqual(readJsonSafe(join(dir, 'a.json')), { x: 1 });
    assert.equal(readJsonSafe(join(dir, 'bad.json')), null);
    assert.equal(readJsonSafe(join(dir, 'missing.json')), null);
    assert.deepEqual(readJsoncSafe(join(dir, 'b.jsonc')), { a: 1, list: [1, 2], s: 'http://x' });
    assert.equal(readJsoncSafe(join(dir, 'missing.jsonc')), null);
    writeFile(join(dir, 'c.jsonl'), '{"a":1}\n\n{"a":2}\nnot json\n{"a":3}\n{"a":4}'); // 末行无换行
    const r = readJsonlSafe(join(dir, 'c.jsonl'));
    assert.deepEqual(r.records.map((x) => x.a), [1, 2, 3, 4]);
    assert.equal(r.warnings.length, 1);
    assert.match(r.warnings[0], /line 4/i);
    const seen = [];
    const r2 = readJsonlSafe(join(dir, 'c.jsonl'), { onRecord: (x) => seen.push(x.a) });
    assert.deepEqual(seen, [1, 2, 3, 4]);
    assert.deepEqual(r2.records, []);
    assert.equal(readJsonSafe(join(dir, 'secret', 'auth.json')), null);
  });

  test('readZstdJsonlSafe：注入假 zstd（cat 包装）成功解析；缺失 bin 与失败 bin 均返回确定性 warning', () => {
    const dir = mkTmp('zstd');
    const zst = join(dir, 'rollout.zst');
    writeFileSync(zst, '{"a":1}\n{"a":2}\n');
    const fakeZstd = join(dir, 'fake-zstd.sh');
    writeFileSync(fakeZstd, '#!/bin/sh\n# usage: zstd -dc <file>\nexec cat "$2"\n');
    chmodSync(fakeZstd, 0o755);
    const ok = readZstdJsonlSafe(zst, { bin: fakeZstd });
    assert.deepEqual(ok.records, [{ a: 1 }, { a: 2 }]);
    assert.deepEqual(ok.warnings, []);
    const seen = [];
    readZstdJsonlSafe(zst, { bin: fakeZstd, onRecord: (x) => seen.push(x.a) });
    assert.deepEqual(seen, [1, 2]);
    const missing = readZstdJsonlSafe(zst, { bin: join(dir, 'does-not-exist') });
    assert.deepEqual(missing.records, []);
    assert.equal(missing.warnings.length, 1);
    assert.match(missing.warnings[0], /rollout\.zst/);
    assert.match(missing.warnings[0], /zstd/);
    const failing = join(dir, 'failing-zstd.sh');
    writeFileSync(failing, '#!/bin/sh\necho "corrupt" >&2\nexit 3\n');
    chmodSync(failing, 0o755);
    const bad = readZstdJsonlSafe(zst, { bin: failing });
    assert.deepEqual(bad.records, []);
    assert.equal(bad.warnings.length, 1);
    assert.match(bad.warnings[0], /exit|code|status/i);
    assert.match(bad.warnings[0], /3/);
    const truncated = join(dir, 'truncated-zstd.sh');
    writeFileSync(truncated, '#!/bin/sh\nprintf \'{"a":1}\\n{"a":2}\\n{"a":\\n\'\n');
    chmodSync(truncated, 0o755);
    const tr = readZstdJsonlSafe(zst, { bin: truncated });
    assert.deepEqual(tr.records, [{ a: 1 }, { a: 2 }]);
    assert.equal(tr.warnings.length, 1);
    const noFile = readZstdJsonlSafe(join(dir, 'missing.zst'), { bin: fakeZstd });
    assert.deepEqual(noFile.records, []);
    assert.equal(noFile.warnings.length, 1);
  });

  test('querySqliteReadOnly：拒绝非只读 SQL；临时目录在 finally 清理；损坏 db 两路径均失败时抛出且不残留', async () => {
    const dir = mkTmp('sqlite');
    const dbPath = join(dir, 'broken.db');
    writeFileSync(dbPath, Buffer.from([0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x20, 0x66, 0x6f, 0x72, 0x6d, 0x61, 0x74, 0x20, 0x33, 0x2e, 0x00, 0xff, 0xfe, 0xfd, 0x00, 0x00, 0x00, 0x00]));
    for (const sql of ['DELETE FROM t', 'INSERT INTO t VALUES (1)', 'UPDATE t SET a=1', 'DROP TABLE t', 'ATTACH DATABASE \'/x\' AS y', 'PRAGMA journal_mode=DELETE', 'SELECT 1; DELETE FROM t', 'CREATE TABLE t(a)', '']) {
      assert.throws(() => querySqliteReadOnly(dbPath, sql), /只读|read-only|SELECT/i, sql);
    }
    assert.throws(() => querySqliteReadOnly(dbPath, 'SELECT 1'), /broken\.db/, '错误信息应提及目标 db 文件名');
    assert.equal(countSqliteTempDirs(), 0, '失败后不得残留临时目录');
    const ok = await createSqliteDb(join(dir, 'ok.db'), ['CREATE TABLE t(a INTEGER, b TEXT)', "INSERT INTO t VALUES (1, 'x')", "INSERT INTO t VALUES (2, 'y')"]);
    if (!ok) { assert.ok(true, '本机无 node:sqlite 与 sqlite3 CLI，跳过正常路径'); return; }
    const good = join(dir, 'ok.db');
    const r = querySqliteReadOnly(good, 'SELECT a, b FROM t ORDER BY a');
    assert.deepEqual(r.columns, ['a', 'b']);
    assert.deepEqual(r.rows, [[1, 'x'], [2, 'y']]);
    assert.equal(countSqliteTempDirs(), 0);
    const empty = querySqliteReadOnly(good, 'SELECT a FROM t WHERE a > 10');
    assert.deepEqual(empty.rows, []);
    assert.equal(countSqliteTempDirs(), 0);
    const err = (() => { try { querySqliteReadOnly(good, 'SELECT nope FROM t'); return null; } catch (e) { return e; } })();
    assert.ok(err instanceof Error, '查询不存在的列应抛错');
    assert.equal(countSqliteTempDirs(), 0);
    const missingDb = join(dir, 'missing.db');
    assert.throws(() => querySqliteReadOnly(missingDb, 'SELECT 1'), /missing\.db/);
  });

  test('querySqliteReadOnly：sqlite3 CLI 回退（forceCli）与 node:sqlite 结果一致', async () => {
    const dir = mkTmp('sqlite-cli');
    const cli = findBin('sqlite3');
    if (!cli) { assert.ok(true, '本机无 sqlite3 CLI，跳过'); return; }
    const dbPath = join(dir, 'cli.db');
    const made = await createSqliteDb(dbPath, ['CREATE TABLE t(a INTEGER, b TEXT)', "INSERT INTO t VALUES (1, 'x')", "INSERT INTO t VALUES (2, 'it''s')"]);
    assert.ok(made);
    const viaCli = querySqliteReadOnly(dbPath, 'SELECT a, b FROM t ORDER BY a', { bin: cli, forceCli: true });
    assert.deepEqual(viaCli.columns, ['a', 'b']);
    assert.deepEqual(viaCli.rows, [[1, 'x'], [2, "it's"]]);
    const emptyViaCli = querySqliteReadOnly(dbPath, 'SELECT a FROM t WHERE a > 10', { bin: cli, forceCli: true });
    assert.deepEqual(emptyViaCli.rows, []);
    assert.equal(countSqliteTempDirs(), 0);
    assert.throws(() => querySqliteReadOnly(join(dir, 'nope.db'), 'SELECT 1', { bin: cli, forceCli: true }), /nope\.db/, '数据库不存在应拖错');
    assert.equal(countSqliteTempDirs(), 0);
  });

  test('querySqliteReadOnly：活动 WAL 库先复制 .db 与 -wal 再只读打开，不改动原库', async () => {
    const dir = mkTmp('sqlite-wal');
    const nodeSqlite = await import('node:sqlite').catch(() => null);
    if (!nodeSqlite) { assert.ok(true, '本机无 node:sqlite，跳过 WAL 场景'); return; }
    const dbPath = join(dir, 'live.db');
    const db = new nodeSqlite.DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE t(a INTEGER);');
    try {
      db.exec('INSERT INTO t VALUES (7)');
      assert.ok(existsSync(`${dbPath}-wal`), 'fixture 应产生 -wal 文件');
      const before = createHash('sha256').update(readFileSync(dbPath)).digest('hex');
      const r = querySqliteReadOnly(dbPath, 'SELECT a FROM t');
      assert.deepEqual(r.rows, [[7]]);
      assert.equal(createHash('sha256').update(readFileSync(dbPath)).digest('hex'), before, '原库文件不得被改动');
      assert.equal(countSqliteTempDirs(), 0);
      db.exec('INSERT INTO t VALUES (8)');
      const r2 = querySqliteReadOnly(dbPath, 'SELECT a FROM t ORDER BY a', { bin: findBin('sqlite3'), forceCli: Boolean(findBin('sqlite3')) });
      assert.deepEqual(r2.rows, [[7], [8]]);
    } finally {
      db.close();
    }
  });

  test('createEmptyConfigSnapshot / createEmptySession 结构完整', () => {
    for (const h of SUPPORTED_HARNESSES) {
      const c = createEmptyConfigSnapshot(h);
      assert.equal(c.harness, h);
      assert.equal(c.availability, 'missing');
      assert.equal(c.rootDir, null);
      assert.deepEqual(c.instructions, []);
      assert.deepEqual(c.skills, []);
      assert.deepEqual(c.mcpServers, []);
      assert.deepEqual(c.hooks, []);
      assert.deepEqual(c.agents, []);
      assert.deepEqual(c.routing, { model: null, fastModel: null, reasoningEffort: null, subagentTiers: [] });
      assert.deepEqual(Object.keys(c.resilience).sort(), ['hasAutoCompaction', 'hasHookGuard', 'hasOnDemandRecall', 'hasPermissionGate', 'hasRecovery', 'hasSubagentIsolation']);
      assert.deepEqual(c.warnings, []);
      const s = createEmptySession(h, 'sid-1');
      assert.equal(s.harness, h);
      assert.equal(s.sessionId, 'sid-1');
      assert.equal(s.parentSessionId, null);
      assert.equal(s.agentRole, 'main');
      assert.equal(s.startedAt, null);
      assert.equal(s.endedAt, null);
      assert.equal(s.sourcePath, null);
      assert.ok(['provider', 'estimated', 'mixed'].includes(s.tokenSource));
      assert.equal(s.model, null);
      for (const k of ['turns', 'compactions', 'skillInvocations', 'mcpInvocations', 'warnings']) assert.deepEqual(s[k], [], k);
      assert.deepEqual(createEmptySession(h, 'sid-2', { sourcePath: '/x', startedAt: T0 }).startedAt, T0);
    }
  });

  test('parseCommonCliArgs：统一 --harness/--home/--days/--max-sessions/--format，未知参数进 extra', () => {
    const d = parseCommonCliArgs([]);
    assert.deepEqual(d.harness, []);
    assert.equal(d.home, null);
    assert.equal(d.homeExplicit, false);
    assert.equal(d.days, 30);
    assert.equal(d.maxSessions, 200);
    assert.equal(d.format, 'json');
    assert.deepEqual(d.extra, {});
    const a = parseCommonCliArgs(['--harness', 'codex,pi', '--harness', 'agy', '--home', '/h', '--days', '7', '--max-sessions', '5', '--markdown']);
    assert.deepEqual(a.harness, ['codex', 'pi', 'agy']);
    assert.equal(a.home, '/h');
    assert.equal(a.homeExplicit, true);
    assert.equal(a.days, 7);
    assert.equal(a.maxSessions, 5);
    assert.equal(a.format, 'markdown');
    const b = parseCommonCliArgs(['--harness', 'all', '--format', 'md', '--payloads', 'f.jsonl', '--extra-flag', '--mode', 'strict', 'positional']);
    assert.deepEqual(b.harness, [...SUPPORTED_HARNESSES]);
    assert.equal(b.format, 'markdown');
    assert.deepEqual(b.extra, { payloads: 'f.jsonl', 'extra-flag': true, mode: 'strict', _: ['positional'] });
    assert.equal(parseCommonCliArgs(['--home=']).homeExplicit, false);
    assert.equal(parseCommonCliArgs(['--home', '']).homeExplicit, false);
    assert.equal(parseCommonCliArgs(['--days', 'abc']).days, 30);
    assert.equal(parseCommonCliArgs(['--days', '-1']).days, 30);
    assert.equal(parseCommonCliArgs(['--max-sessions', '0']).maxSessions, 200);
    assert.throws(() => parseCommonCliArgs(['--harness', 'nope']), /nope/);
    assert.equal(parseCommonCliArgs(['--format', 'json']).format, 'json');
  });
});

// ---------------------------------------------------------------------------
// detectHarnesses
// ---------------------------------------------------------------------------
describe('detectHarnesses', () => {
  test('空 home：全部 missing，不受外部 env 干扰', () => {
    const empty = mkTmp('empty-home');
    const env = captureEnv();
    process.env.CODEX_HOME = join(empty, 'decoy', '.codex');
    process.env.CLAUDE_CONFIG_DIR = join(empty, 'decoy', '.claude');
    try {
      const r = detectHarnesses({ homeDir: empty });
      assert.deepEqual(Object.keys(r).sort(), [...SUPPORTED_HARNESSES].sort());
      for (const h of SUPPORTED_HARNESSES) {
        assert.equal(r[h].availability, 'missing', h);
        assert.ok(r[h].rootDir.startsWith(empty), `${h} rootDir 应指向 home 下的探测路径: ${r[h].rootDir}`);
        assert.ok(Array.isArray(r[h].signals));
      }
      assertClean(r);
    } finally { restoreEnv(env); }
  });

  test('仅有私密文件（auth.json）的目录为 partial，且不读取该文件', () => {
    const home = mkTmp('partial-home');
    writeFile(join(home, '.codex', 'auth.json'), { OPENAI_API_KEY: 'sk-CANARY_CODEX_AUTH' });
    writeFile(join(home, '.claude', 'settings.json'), '{}');
    const r = detectHarnesses({ homeDir: home });
    assert.equal(r.codex.availability, 'partial');
    assert.equal(r.claude.availability, 'present');
    assert.equal(r.pi.availability, 'missing');
    assertClean(r);
  });

  test('合成完整 home：六大 Harness 均 present，rootDir 均位于 home 之下', async () => {
    const fx = buildHome();
    assert.ok(await createSqliteDb(fx.ocDbPath, [...ocSchema(), ...ocRows(fx)]), '需要 node:sqlite 或 sqlite3 CLI 生成 fixture');
    const r = detectHarnesses({ homeDir: fx.home });
    for (const h of SUPPORTED_HARNESSES) {
      assert.equal(r[h].availability, 'present', `${h}: ${JSON.stringify(r[h])}`);
      assert.ok(r[h].rootDir.startsWith(fx.home), `${h} rootDir 应位于 home 内: ${r[h].rootDir}`);
      assert.ok(r[h].signals.length > 0);
    }
    assert.equal(r.codex.rootDir, join(fx.home, '.codex'));
    assert.equal(r.opencode.rootDir, join(fx.home, '.config', 'opencode'));
    assertClean(r);
  });
});

// ---------------------------------------------------------------------------
// loadHarnessConfig
// ---------------------------------------------------------------------------
describe('loadHarnessConfig', () => {
  test('缺失时返回 missing 快照；未知 harness 抛错', () => {
    const empty = mkTmp('cfg-empty');
    for (const h of SUPPORTED_HARNESSES) {
      const c = loadHarnessConfig(h, { homeDir: empty });
      assert.equal(c.availability, 'missing', h);
      assert.equal(c.rootDir, null, h);
      assert.deepEqual(c.warnings, [], h);
    }
    assert.throws(() => loadHarnessConfig('cursor', { homeDir: empty }), /cursor/);
    assert.throws(() => loadHarnessConfig('agy', { homeDir: join(empty, 'nope') }), /not found|不存在|ENOENT/i);
  });

  test('AGY：hooks/skills/agents/rules/mcp 全部进入快照且零泄露', () => {
    const fx = buildHome();
    const c = loadHarnessConfig('agy', { homeDir: fx.home });
    assert.equal(c.harness, 'agy');
    assert.equal(c.availability, 'present');
    assert.equal(c.rootDir, join(fx.home, '.gemini'));
    assert.ok(c.instructions.some((i) => i.path === join(fx.home, '.gemini', 'config', 'rules', 'harness-config.md') && i.scope === 'global' && i.exists === true && i.bytes > 0 && i.estimatedTokens > 0));
    // 技能：skills.json（SKILL.md 文件 + 容器目录一级展开）→ 插件 skills/ → <home>/.agents/skills/（与 Pi 共享）；容器目录与 harness-eval 不得成为技能
    assert.deepEqual(c.skills.map((s) => [s.name, s.enabled]), [['agy-s1', true], ['agy-s2', true], ['agy-s3', true], ['agy-p1', true], ['agy-shared', true], ['pi-shared', true]]);
    assert.ok(c.skills.every((s) => s.estimatedTokens > 0));
    assert.ok(c.skills.every((s) => s.path.startsWith(fx.home)), '技能路径必须严格落在 --home 之下');
    // MCP：settings / config/mcp_config.json 优先，插件 mcp_config.json 优先于 mcp.json，按 server 名去重；config.json 标记停用的插件 → enabled:false
    assert.deepEqual(c.mcpServers.map((m) => ({ name: m.name, transport: m.transport, commandSummary: m.commandSummary, urlHost: m.urlHost, enabled: m.enabled })), [
      { name: 'demo', transport: 'stdio', commandSummary: 'npx (4 args)', urlHost: null, enabled: true },
      { name: 'plug1', transport: 'stdio', commandSummary: 'node (1 args)', urlHost: null, enabled: true },
      { name: 'plug2', transport: 'http', commandSummary: null, urlHost: 'mcp.example.com', enabled: false },
      { name: 'shared-memory', transport: 'stdio', commandSummary: 'node (1 args)', urlHost: null, enabled: true },
    ]);
    assert.ok(!JSON.stringify(c).includes('harness-eval'), 'harness-eval/ 不得进入快照');
    const hookKey = (h) => `${h.event}@${h.source}`;
    const byKey = (a, b) => hookKey(a).localeCompare(hookKey(b), 'en');
    assert.deepEqual(c.hooks.map((h) => ({ event: h.event, commandSummary: h.commandSummary, timeoutMs: h.timeoutMs, source: h.source })).sort(byKey), [
      { event: 'AfterTool', commandSummary: 'bash (1 args)', timeoutMs: 3000, source: 'config/hooks.json' },
      { event: 'BeforeTool', commandSummary: 'bash (3 args)', timeoutMs: 5000, source: 'settings.json' },
      { event: 'SessionStart', commandSummary: 'node (1 args)', timeoutMs: 30, source: 'config/plugins/shared-memory/hooks.json#shared-memory-session-start' },
      { event: 'Stop', commandSummary: 'node (1 args)', timeoutMs: null, source: 'config/plugins/shared-memory/hooks.json#shared-memory-stop' },
      { event: 'plug-before', commandSummary: 'node (3 args)', timeoutMs: 1500, source: 'config/plugins/p1/hooks.json' },
    ].sort(byKey), '插件 hooks.json 按 hook 名分组嵌套时逐组展开，source 带分组名');
    assert.equal(c.agents.length, 1);
    assert.equal(c.agents[0].name, 'reviewer');
    assert.equal(c.agents[0].model, 'gemini-3-flash');
    assert.equal(c.agents[0].toolsCount, 2);
    assert.ok(c.agents[0].estimatedTokens > 0);
    assert.equal(c.routing.model, 'gemini-3-pro-preview');
    // 维度 5：hooks → hasHookGuard / BeforeTool → hasPermissionGate；agents / pi-worker 插件 → hasSubagentIsolation；shared-memory 插件 → hasOnDemandRecall；无证据项保持 null
    assert.deepEqual(c.resilience, { hasAutoCompaction: null, hasOnDemandRecall: true, hasSubagentIsolation: true, hasPermissionGate: true, hasHookGuard: true, hasRecovery: null });
    assertClean(c, 'agy config');
  });

  test('Pi：packages/skills/agents/pi-worker 隔离进入快照，不读 auth.json', () => {
    const fx = buildHome();
    const c = loadHarnessConfig('pi', { homeDir: fx.home });
    assert.equal(c.rootDir, join(fx.home, '.pi', 'agent'));
    assert.ok(c.instructions.some((i) => i.path === join(fx.home, '.pi', 'agent', 'AGENTS.md') && i.scope === 'global' && i.exists && i.estimatedTokens > 0));
    // 技能：settings.skills[]（单技能目录 + 容器展开，重复条目以首条为准）→ <rootDir>/skills/ → <home>/.agents/plugins/*/skills/ → <home>/.agents/skills/（与 AGY 共享）
    assert.deepEqual(c.skills.map((s) => [s.name, s.enabled]), [['pi-s1', true], ['pi-s2', true], ['pi-s3', true], ['pi-root', true], ['pi-pp1', true], ['agy-shared', true], ['pi-shared', true]]);
    assert.ok(c.skills.every((s) => s.estimatedTokens > 0 && s.path.startsWith(fx.home)));
    assert.ok(!JSON.stringify(c).includes('harness-eval'), 'harness-eval/ 不得进入快照');
    assert.ok(c.agents.some((a) => a.name === 'reviewer' && a.model === 'openai/gpt-5' && a.toolsCount === 3));
    assert.ok(c.agents.some((a) => a.name === 'worker' && a.toolsCount === 2));
    assert.deepEqual(c.routing.subagentTiers.sort((a, b) => a.tier.localeCompare(b.tier)), [{ tier: 'fast', model: 'glm-5.4' }, { tier: 'heavy', model: 'claude-opus-x' }]);
    assert.equal(c.resilience.hasSubagentIsolation, true);
    assert.equal(c.resilience.hasAutoCompaction, true);
    assert.equal(c.resilience.hasHookGuard, false, '无 hooks 亦无守卫类扩展 → false');
    // MCP：<rootDir>/mcp.json + <home>/.agents/plugins/<plugin>/(mcp_config.json || mcp.json)，按 server 名去重，凭据不进入 IR
    assert.deepEqual(c.mcpServers.map((m) => ({ name: m.name, transport: m.transport, commandSummary: m.commandSummary, urlHost: m.urlHost, enabled: m.enabled })), [
      { name: 'pp1', transport: 'stdio', commandSummary: 'node (1 args)', urlHost: null, enabled: true },
      { name: 'pp2', transport: 'http', commandSummary: null, urlHost: 'mcp.example.com', enabled: true },
    ]);
    assertClean(c, 'pi config');
  });

  test('Qwen：跳过 env，hooks/skills/agents/model 与扩展 MCP/技能进入快照', () => {
    const fx = buildHome();
    const c = loadHarnessConfig('qwen', { homeDir: fx.home });
    assert.equal(c.rootDir, join(fx.home, '.qwen'));
    assert.ok(c.instructions.some((i) => i.path === join(fx.home, '.qwen', 'QWEN.md') && i.exists && i.estimatedTokens > 0));
    assert.deepEqual(c.skills.map((s) => s.name).sort(), ['agy-shared', 'pi-shared', 'qw-a', 'qw-b']);
    assert.deepEqual(c.hooks.map((h) => ({ event: h.event, commandSummary: h.commandSummary })), [{ event: 'SessionStart', commandSummary: 'bash (3 args)' }]);
    assert.ok(c.agents.some((a) => a.name === 'review-agent' && a.model === 'qwen4-max-preview' && a.toolsCount === 3));
    assert.ok(c.agents.some((a) => a.name === 'planner' && a.toolsCount === 2));
    assert.equal(c.routing.model, 'qwen4-max-preview');
    assert.equal(c.routing.fastModel, 'qwen4-flash');
    assert.equal(c.resilience.hasHookGuard, true);
    assert.equal(c.resilience.hasSubagentIsolation, true);
    assert.equal(c.resilience.hasAutoCompaction, true);
    assertClean(c, 'qwen config');
  });

  test('Claude：settings hooks/skills/agents 与 ~/.claude.json 的 mcpServers，跳过 env 与 projects.*.history', () => {
    const fx = buildHome();
    const c = loadHarnessConfig('claude', { homeDir: fx.home });
    assert.equal(c.rootDir, join(fx.home, '.claude'));
    assert.ok(c.instructions.some((i) => i.path === join(fx.home, '.claude', 'CLAUDE.md') && i.exists && i.estimatedTokens > 0));
    assert.deepEqual(c.skills.map((s) => s.name).sort(), ['cl-s1', 'cl-s2']);
    assert.deepEqual(c.mcpServers.map((m) => ({ name: m.name, transport: m.transport, commandSummary: m.commandSummary })), [{ name: 'demo', transport: 'stdio', commandSummary: 'npx (4 args)' }]);
    assert.deepEqual(c.hooks.map((h) => ({ event: h.event, commandSummary: h.commandSummary })), [{ event: 'PreToolUse', commandSummary: 'python3 (4 args)' }]);
    assert.ok(c.agents.some((a) => a.name === 'reviewer' && a.model === 'sonnet' && a.toolsCount === 3));
    assert.equal(c.routing.model, 'opus');
    assert.equal(c.resilience.hasHookGuard, true);
    assert.equal(c.resilience.hasAutoCompaction, true);
    assertClean(c, 'claude config');
  });

  test('Codex：TOML 的 mcp_servers 仅保留命令摘要与 URL host，跳过 env/http_headers 与 auth.json', () => {
    const fx = buildHome();
    const c = loadHarnessConfig('codex', { homeDir: fx.home });
    assert.equal(c.rootDir, join(fx.home, '.codex'));
    assert.ok(c.instructions.some((i) => i.path === join(fx.home, '.codex', 'AGENTS.md') && i.exists && i.estimatedTokens > 0));
    assert.deepEqual(c.skills.map((s) => s.name), ['cx-s1']);
    assert.deepEqual(c.mcpServers.map((m) => ({ name: m.name, transport: m.transport, commandSummary: m.commandSummary, urlHost: m.urlHost, enabled: m.enabled })), [
      { name: 'demo', transport: 'stdio', commandSummary: 'npx (4 args)', urlHost: null, enabled: true },
      { name: 'remote', transport: 'http', commandSummary: null, urlHost: 'mcp.example.com', enabled: false },
    ]);
    assert.deepEqual(c.hooks, []);
    assert.equal(c.routing.model, 'gpt-5.1');
    assert.equal(c.routing.reasoningEffort, 'medium');
    assert.equal(c.resilience.hasPermissionGate, true);
    assertClean(c, 'codex config');
  });

  test('OpenCode：JSONC 配置仅保留 MCP 命令摘要与 URL host，跳过 environment/headers/apiKey', async () => {
    const fx = buildHome();
    await createSqliteDb(fx.ocDbPath, [...ocSchema(), ...ocRows(fx)]);
    const c = loadHarnessConfig('opencode', { homeDir: fx.home });
    assert.equal(c.rootDir, join(fx.home, '.config', 'opencode'));
    assert.ok(c.instructions.some((i) => i.path === join(fx.home, '.config', 'opencode', 'AGENTS.md') && i.exists && i.estimatedTokens > 0));
    assert.deepEqual(c.skills.map((s) => s.name), ['oc-s1']);
    assert.deepEqual(c.mcpServers.map((m) => ({ name: m.name, transport: m.transport, commandSummary: m.commandSummary, urlHost: m.urlHost, enabled: m.enabled })), [
      { name: 'demo', transport: 'stdio', commandSummary: 'npx (4 args)', urlHost: null, enabled: true },
      { name: 'remote', transport: 'http', commandSummary: null, urlHost: 'mcp.example.com', enabled: false },
    ]);
    assert.equal(c.routing.model, 'openai/gpt-5');
    assert.deepEqual(c.routing.subagentTiers, [{ tier: 'reviewer', model: 'openai/gpt-5' }]);
    assert.equal(c.resilience.hasAutoCompaction, true);
    assert.equal(c.resilience.hasPermissionGate, true);
    assertClean(c, 'opencode config');
  });
});

// ---------------------------------------------------------------------------
// loadHarnessSessions
// ---------------------------------------------------------------------------
describe('loadHarnessSessions', () => {
  test('缺失目录返回空数组；未知 harness 抛错', () => {
    const empty = mkTmp('sess-empty');
    for (const h of SUPPORTED_HARNESSES) assert.deepEqual(loadHarnessSessions(h, { homeDir: empty }), []);
    assert.throws(() => loadHarnessSessions('emacs', { homeDir: empty }), /emacs/);
  });

  test('AGY：max(input, cache_read) 归一，cacheWrite=null，CHECKPOINT 标记 ask，子代理父子关系，坏行入 warnings', () => {
    const fx = buildHome();
    const sessions = loadHarnessSessions('agy', { homeDir: fx.home, sinceMs: T0 - HOUR });
    const main = sessions.find((s) => s.sessionId === fx.agyBrainId);
    assert.ok(main, JSON.stringify(sessions.map((s) => s.sessionId)));
    assert.equal(main.harness, 'agy');
    assert.equal(main.agentRole, 'main');
    assert.equal(main.parentSessionId, null);
    assert.equal(main.startedAt, T0);
    assert.equal(main.endedAt, T0 + 3500);
    assert.equal(main.model, 'gemini-3-pro');
    assert.equal(main.tokenSource, 'provider');
    assert.equal(main.turns.length, 2);
    assert.equal(main.turns[0].inputTokens, 5000);
    assert.equal(main.turns[0].cacheReadTokens, 3000);
    assert.equal(main.turns[0].cacheWriteTokens, null);
    assert.equal(main.turns[0].outputTokens, 120);
    assert.equal(main.turns[0].tokenSource, 'provider');
    assert.equal(main.turns[0].userWriteChars, 'SECRET_AGY_USER_CANARY hello'.length);
    assert.equal(main.turns[0].userVisibleChars, 'SECRET_AGY_USER_CANARY hello'.length);
    assert.equal(main.turns[0].assistantVisibleChars, 2);
    assert.deepEqual(main.turns[0].toolCalls.map((t) => [t.name, t.category]), [['run_shell_command', 'shell']]);
    assert.equal(main.turns[0].toolCalls[0].outputChars, 4, '紧跟 PLANNER_RESPONSE 的 GENERIC 工具返回按顺序回填字符数');
    assert.equal(main.turns[0].hadApprovalOrAsk, false);
    assert.equal(main.turns[1].inputTokens, 4500);
    assert.equal(main.turns[1].cacheReadTokens, 4500);
    assert.equal(main.turns[1].hadApprovalOrAsk, true);
    assert.equal(main.warnings.length, 1);
    for (const t of main.turns) assert.ok(t.cacheReadTokens / t.inputTokens <= 1 && t.cacheReadTokens / t.inputTokens >= 0);
    const sub = sessions.find((s) => s.sessionId === fx.agySubBrainId);
    assert.ok(sub);
    assert.equal(sub.parentSessionId, fx.agyBrainId);
    assert.equal(sub.agentRole, 'explorer');
    assert.equal(sub.turns[0].inputTokens, 800);
    assert.equal(sub.turns[0].cacheWriteTokens, null);
    assert.equal(sessions.some((s) => s.sessionId === fx.agyOldBrainId), false, '窗口外会话应被过滤');
    assert.deepEqual(loadHarnessSessions('agy', { homeDir: fx.home, sinceMs: T0 - HOUR, maxSessions: 1 }).length, 1);
    assertClean(sessions, 'agy sessions');
  });

  test('Pi：totalTokens 启发式分支、compaction、pi-worker 任务元数据（不读 prompt）、孤儿任务忽略', () => {
    const fx = buildHome();
    const sessions = loadHarnessSessions('pi', { homeDir: fx.home, sinceMs: T0 - HOUR });
    const s = sessions.find((x) => x.sessionId === fx.piSessionId);
    assert.ok(s);
    assert.equal(s.startedAt, T0);
    assert.equal(s.endedAt, T0 + 6000);
    assert.equal(s.model, 'glm-5.4');
    assert.equal(s.turns.length, 2);
    // 第 1 轮：input 已含缓存（input >= cacheRead）→ max 分支
    assert.equal(s.turns[0].inputTokens, 900);
    assert.equal(s.turns[0].cacheReadTokens, 100);
    assert.equal(s.turns[0].cacheWriteTokens, 0);
    assert.equal(s.turns[0].outputTokens, 50);
    assert.equal(s.turns[0].reasoningTokens, 0);
    assert.equal(s.turns[0].tokenSource, 'provider');
    assert.equal(s.turns[0].userWriteChars, 'SECRET_PI_USER_CANARY hello'.length);
    assert.equal(s.turns[0].assistantVisibleChars, 2);
    assert.deepEqual(s.turns[0].toolCalls.map((t) => [t.name, t.category]), [['bash', 'shell']]);
    assert.deepEqual(s.turns[0].toolCalls[0], { name: 'bash', category: 'shell', mcpServer: null, mcpTool: null, durationMs: 12, outputChars: 4 });
    assert.equal(s.turns[0].hadApprovalOrAsk, false);
    // 第 2 轮：input 未含缓存 → uncached + cacheRead + cacheWrite
    assert.equal(s.turns[1].inputTokens, 2010);
    assert.equal(s.turns[1].cacheReadTokens, 1900);
    assert.equal(s.turns[1].cacheWriteTokens, 100);
    assert.equal(s.turns[1].outputTokens, 20);
    assert.equal(s.turns[1].reasoningTokens, 5);
    assert.deepEqual(s.turns[1].toolCalls.map((t) => [t.name, t.category]), [['ask_user_question', 'ask']]);
    assert.equal(s.turns[1].toolCalls[0].outputChars, 3, '跨 compaction 行的 toolResult 仍按 toolCallId 回填');
    assert.equal(s.turns[1].hadApprovalOrAsk, true);
    assert.equal(s.tokenSource, 'provider');
    assert.deepEqual(s.compactions.map((c) => ({ at: c.at, tokensBefore: c.tokensBefore })), [{ at: T0 + 5000, tokensBefore: 12000 }]);
    assert.equal(s.parentSessionId, 'pi-parent-session');
    assert.equal(s.agentRole, 'heavy');
    assert.deepEqual(s.reported, { turns: 2, rounds: 4, commands: 2, status: 'completed' });
    assert.equal(s.warnings.length, 1);
    assert.equal(sessions.some((x) => x.sessionId === fx.piOldSessionId), false);
    assert.equal(sessions.some((x) => x.sessionId === 'pi-task-without-session'), false, '无会话的孤儿任务不应生成会话');
    assertClean(sessions, 'pi sessions');
  });

  test('Pi：pi-worker/sessions 平铺轨迹计入子会话并关联任务元数据，缺任务时兜底 subagent', () => {
    const home = mkTmp('pi-worker-sessions');
    const pi = join(home, '.pi', 'agent');
    const workerSessions = join(pi, 'pi-worker', 'sessions');
    const mkSession = (id, at) => [
      { type: 'session', version: 3, id, timestamp: iso(at), cwd: '/proj/x' },
      { type: 'message', id: 'u1', timestamp: iso(at), message: { role: 'user', content: [{ type: 'text', text: 'SECRET_PI_USER_CANARY work' }] } },
      { type: 'message', id: 'a1', timestamp: iso(at + 1000), message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }, { type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'ls' } }], usage: { input: 100, output: 10, cacheRead: 50, cacheWrite: 0, reasoning: 0, totalTokens: 110 }, model: 'glm-5.4', provider: 'zai-coding-cn', api: 'openai-completions', stopReason: 'toolUse' } },
      { type: 'message', id: 't1', timestamp: iso(at + 2000), message: { role: 'toolResult', toolCallId: 'c1', toolName: 'bash', content: [{ type: 'text', text: 'file' }], isError: false, durationMs: 7 } },
    ].map((l) => JSON.stringify(l)).join('\n') + '\n';
    writeFile(join(workerSessions, '2026-12-15T10-00-00-000Z_worker-task-joined.jsonl'), mkSession('worker-task-joined', T0));
    writeFile(join(pi, 'pi-worker', 'tasks', 'worker-task-joined.json'), {
      taskId: 'worker-task-joined', prompt: 'SECRET_PI_PROMPT_CANARY secret work', parentSessionId: 'pi-parent-session', status: 'done', tier: 'fast',
      createdAt: iso(T0), turnCount: 1, roundCount: 2, exitCode: 0,
    });
    writeFile(join(workerSessions, '2026-12-15T11-00-00-000Z_worker-task-orphan.jsonl'), mkSession('worker-task-orphan', T0 + HOUR));
    writeFile(join(pi, 'sessions', 'project-x', '2026-12-15T09-00-00-000Z_pi-main.jsonl'), mkSession('pi-main', T0 - HOUR));
    writeFile(join(workerSessions, '2026-11-01T10-00-00-000Z_worker-old.jsonl'), mkSession('worker-old', T0 - 40 * DAY));

    const sessions = loadHarnessSessions('pi', { homeDir: home, sinceMs: T0 - 2 * HOUR });
    assert.equal(sessions.length, 3);
    const joined = sessions.find((s) => s.sessionId === 'worker-task-joined');
    assert.ok(joined, 'worker 平铺轨迹应被加载');
    assert.equal(joined.parentSessionId, 'pi-parent-session');
    assert.equal(joined.agentRole, 'fast');
    assert.deepEqual(joined.reported, { turns: 1, rounds: 2, commands: null, status: 'done' });
    assert.equal(joined.turns.length, 1);
    assert.equal(joined.turns[0].toolCalls[0].outputChars, 4);
    const orphan = sessions.find((s) => s.sessionId === 'worker-task-orphan');
    assert.ok(orphan);
    assert.equal(orphan.agentRole, 'subagent', '无任务元数据的 worker 会话仍应归为子会话');
    assert.equal(orphan.parentSessionId, null);
    assert.ok(sessions.some((s) => s.sessionId === 'pi-main'), '交互式主会话不受影响');
    assert.equal(sessions.some((s) => s.sessionId === 'worker-old'), false, '窗口外 worker 会话应被过滤');
    assertClean(sessions, 'pi worker sessions');
  });

  test('Qwen：promptTokenCount 全量口径，cachedContentTokenCount 缺失为 null，chat_compression 入 compactions', () => {
    const fx = buildHome();
    const sessions = loadHarnessSessions('qwen', { homeDir: fx.home, sinceMs: T0 - HOUR });
    const s = sessions.find((x) => x.sessionId === fx.qwenSessionId);
    assert.ok(s);
    assert.equal(s.turns.length, 2);
    assert.equal(s.turns[0].inputTokens, 1200);
    assert.equal(s.turns[0].cacheReadTokens, 800);
    assert.equal(s.turns[0].cacheWriteTokens, null);
    assert.equal(s.turns[0].outputTokens, 80);
    assert.equal(s.turns[0].reasoningTokens, 30);
    assert.equal(s.turns[0].assistantVisibleChars, 'answer'.length);
    assert.equal(s.turns[0].userWriteChars, 'SECRET_QWEN_USER_CANARY hi'.length);
    assert.deepEqual(s.turns[0].toolCalls.map((t) => [t.name, t.category]), [['read_file', 'file']]);
    assert.equal(s.turns[0].toolCalls[0].outputChars, 3, 'tool_result 应按 callId 回填 outputChars');
    assert.equal(s.turns[1].inputTokens, 500);
    assert.equal(s.turns[1].cacheReadTokens, null);
    assert.equal(s.turns[1].cacheWriteTokens, null);
    assert.equal(s.turns[1].userWriteChars, 'SECRET_QWEN_USER2_CANARY again'.length);
    assert.equal(s.model, 'qwen4-max-preview');
    assert.deepEqual(s.compactions.map((c) => [c.at, c.tokensBefore, c.trigger]), [[T0 + 2500, null, 'chat_compression']]);
    assert.equal(s.tokenSource, 'provider');
    assertClean(sessions, 'qwen sessions');
  });

  test('Claude：input_tokens + cache_read + cache_creation 相加归一，meta 消息不算用户书写，子代理 sidechain 归属父会话', () => {
    const fx = buildHome();
    const sessions = loadHarnessSessions('claude', { homeDir: fx.home, sinceMs: T0 - HOUR });
    const s = sessions.find((x) => x.sessionId === fx.claudeSessionId);
    assert.ok(s, JSON.stringify(sessions.map((x) => [x.sessionId, x.agentRole])));
    assert.equal(s.agentRole, 'main');
    assert.equal(s.turns.length, 2);
    assert.equal(s.turns[0].inputTokens, 1250);
    assert.equal(s.turns[0].cacheReadTokens, 1000);
    assert.equal(s.turns[0].cacheWriteTokens, 200);
    assert.equal(s.turns[0].outputTokens, 40);
    assert.equal(s.turns[0].userWriteChars, 'SECRET_CLAUDE_USER_CANARY hi'.length);
    assert.equal(s.turns[0].userVisibleChars, 'SECRET_CLAUDE_USER_CANARY hi'.length);
    assert.equal(s.turns[0].assistantVisibleChars, 2);
    assert.deepEqual(s.turns[0].toolCalls.map((t) => [t.name, t.category]), [['Bash', 'shell']]);
    assert.equal(s.turns[1].inputTokens, 1210);
    assert.equal(s.turns[1].cacheWriteTokens, 0);
    assert.equal(s.turns[1].userWriteChars, 0);
    assert.equal(s.turns[1].userVisibleChars, '<command-name>/clear</command-name>'.length);
    assert.deepEqual(s.compactions.map((c) => [c.at, c.tokensBefore, c.trigger]), [[T0 + 3500, 50000, 'auto']]);
    assert.equal(s.model, 'claude-opus-x');
    assert.equal(s.tokenSource, 'provider');
    const sub = sessions.find((x) => x.sessionId === fx.claudeSubagentId);
    assert.ok(sub);
    assert.equal(sub.agentRole, 'subagent');
    assert.equal(sub.parentSessionId, fx.claudeSessionId);
    assert.equal(sub.turns[0].inputTokens, 30);
    assert.equal(sub.turns[0].hadApprovalOrAsk, true);
    for (const x of sessions) for (const t of x.turns) assert.ok(t.cacheReadTokens <= t.inputTokens, '命中率不得 > 1');
    assertClean(sessions, 'claude sessions');
  });

  test('Codex：仅取 last_token_usage / token_usage_record，绝不取 total_token_usage；.zst 经注入 zstd 解析；子代理 thread_spawn 归属', () => {
    const fx = buildHome();
    const fakeZstd = join(fx.home, 'fake-zstd.sh');
    writeFileSync(fakeZstd, '#!/bin/sh\nexec cat "$2"\n');
    chmodSync(fakeZstd, 0o755);
    const sessions = loadHarnessSessions('codex', { homeDir: fx.home, sinceMs: T0 - HOUR, zstdBin: fakeZstd });
    const main = sessions.find((s) => s.sessionId === fx.codexSessionId);
    assert.ok(main, JSON.stringify(sessions.map((s) => s.sessionId)));
    assert.equal(main.agentRole, 'main');
    assert.equal(main.startedAt, T0);
    assert.equal(main.model, 'gpt-5.1');
    assert.equal(main.turns.length, 2);
    assert.equal(main.turns[0].inputTokens, 1000, 'input_tokens 已含 cached，不得取 total_token_usage=9000');
    assert.equal(main.turns[0].cacheReadTokens, 400);
    assert.equal(main.turns[0].cacheWriteTokens, null);
    assert.equal(main.turns[0].outputTokens, 50);
    assert.equal(main.turns[0].reasoningTokens, 20);
    assert.equal(main.turns[0].tokenSource, 'provider');
    assert.equal(main.turns[0].userWriteChars, 'SECRET_CODEX_USER_CANARY hello'.length, 'event_msg 与 response_item 的重复用户文本只计一次');
    assert.deepEqual(main.turns[0].toolCalls.map((t) => [t.name, t.category]), [['shell', 'shell']]);
    assert.equal(main.turns[1].inputTokens, 1100);
    assert.equal(main.turns[1].cacheReadTokens, 1100);
    assert.equal(main.turns[1].outputTokens, 60);
    assert.equal(main.turns[1].userWriteChars, 'SECRET_CODEX_USER_CANARY again'.length);
    assert.equal(main.turns[0].hadApprovalOrAsk, false);
    assert.deepEqual(main.compactions.map((c) => [c.at, c.trigger]), [[T0 + 650, 'auto']]);
    assert.equal(main.tokenSource, 'provider');
    const sub = sessions.find((s) => s.sessionId === fx.codexSubId);
    assert.ok(sub, 'zst 会话应被解析');
    assert.equal(sub.parentSessionId, fx.codexSessionId);
    assert.equal(sub.agentRole, 'explorer');
    assert.equal(sub.turns.length, 2);
    assert.equal(sub.turns[0].inputTokens, 500, 'input < cached → 相加');
    assert.equal(sub.turns[0].cacheReadTokens, 400);
    assert.equal(sub.turns[0].outputTokens, 10);
    assert.equal(sub.turns[0].reasoningTokens, 5);
    assert.equal(sub.turns[1].inputTokens, 400);
    assert.deepEqual(sub.turns[0].toolCalls.map((t) => [t.name, t.category, t.mcpServer, t.mcpTool]), [['mcp__demo__search', 'mcp', 'demo', 'search']]);
    assert.deepEqual(sub.mcpInvocations.map((m) => [m.server, m.tool, m.turnIndex]), [['demo', 'search', 0]]);
    assert.equal(sub.tokenSource, 'provider');
    for (const s of sessions) for (const t of s.turns) assert.ok(t.cacheReadTokens === null || t.cacheReadTokens <= t.inputTokens);
    assertClean(sessions, 'codex sessions');
  });

  test('Codex：zstd 缺失或失败时确定性 warning，不抛错，其他会话仍返回', () => {
    const fx = buildHome();
    const sessions = loadHarnessSessions('codex', { homeDir: fx.home, sinceMs: T0 - HOUR, zstdBin: join(fx.home, 'no-zstd') });
    assert.ok(sessions.some((s) => s.sessionId === fx.codexSessionId));
    assert.equal(sessions.some((s) => s.sessionId === fx.codexSubId), false);
    const allWarnings = sessions.flatMap((s) => s.warnings);
    assert.ok(allWarnings.some((w) => /\.zst/.test(w) && /zstd/.test(w)), JSON.stringify(allWarnings));
    assertClean(sessions);
    const failing = join(fx.home, 'fail-zstd.sh');
    writeFileSync(failing, '#!/bin/sh\nexit 2\n');
    chmodSync(failing, 0o755);
    const s2 = loadHarnessSessions('codex', { homeDir: fx.home, sinceMs: T0 - HOUR, zstdBin: failing });
    assert.ok(s2.some((s) => s.sessionId === fx.codexSessionId));
    assert.ok(s2.some((s) => s.warnings.some((w) => /\.zst/.test(w))));
  });

  test('OpenCode：读取 WAL 模式库的副本，会话级与消息级 token 求和归一，compaction 消息入 compactions', async () => {
    const fx = buildHome();
    assert.ok(await createSqliteDb(fx.ocDbPath, [...ocSchema(), ...ocRows(fx)]), '需要 node:sqlite 或 sqlite3 CLI 生成 fixture');
    const sessions = loadHarnessSessions('opencode', { homeDir: fx.home, sinceMs: T0 - HOUR });
    const a = sessions.find((s) => s.sessionId === fx.ocSessionA);
    assert.ok(a, JSON.stringify(sessions.map((s) => s.sessionId)));
    assert.equal(a.agentRole, 'build');
    assert.equal(a.startedAt, T0);
    assert.equal(a.endedAt, T0 + 5000);
    assert.equal(a.model, 'gpt-5');
    assert.equal(a.turns.length, 2);
    assert.equal(a.turns[0].inputTokens, 2000);
    assert.equal(a.turns[0].cacheReadTokens, 900);
    assert.equal(a.turns[0].cacheWriteTokens, 100);
    assert.equal(a.turns[0].outputTokens, 50);
    assert.equal(a.turns[0].reasoningTokens, 20);
    assert.equal(a.turns[0].tokenSource, 'provider');
    assert.equal(a.turns[0].userWriteChars, 'SECRET_OC_USER_CANARY hi'.length);
    assert.equal(a.turns[0].assistantVisibleChars, 2);
    assert.deepEqual(a.turns[0].toolCalls.map((t) => [t.name, t.category, t.durationMs]), [['bash', 'shell', 20]]);
    assert.equal(a.turns[1].inputTokens, 500);
    assert.equal(a.turns[1].cacheWriteTokens, 0);
    assert.deepEqual(a.turns[1].toolCalls.map((t) => [t.name, t.category]), [['question', 'ask']]);
    assert.equal(a.turns[1].hadApprovalOrAsk, true);
    assert.deepEqual(a.compactions.map((c) => [c.at, c.tokensBefore]), [[T0 + 3500, 30000]]);
    assert.equal(a.tokenSource, 'provider');
    const b = sessions.find((s) => s.sessionId === fx.ocSessionB);
    assert.ok(b);
    assert.equal(b.parentSessionId, fx.ocSessionA);
    assert.equal(b.agentRole, 'reviewer');
    assert.equal(b.turns.length, 1, '无消息级用量时回退到 session_v2 列');
    assert.equal(b.turns[0].inputTokens, 500);
    assert.equal(b.turns[0].cacheReadTokens, 100);
    assert.equal(b.turns[0].cacheWriteTokens, 0);
    assert.equal(b.turns[0].outputTokens, 20);
    assert.equal(b.turns[0].tokenSource, 'provider');
    assert.equal(sessions.some((s) => s.sessionId === fx.ocSessionOld), false, '窗口外会话应被过滤');
    for (const s of sessions) for (const t of s.turns) assert.ok(t.cacheReadTokens <= t.inputTokens && t.cacheWriteTokens <= t.inputTokens);
    assertClean(sessions, 'opencode sessions');
    assert.equal(countSqliteTempDirs(), 0, 'SQLite 临时目录必须清理');
    assert.deepEqual(loadHarnessSessions('opencode', { homeDir: fx.home, sinceMs: T0 - HOUR, maxSessions: 1 }).length, 1);
  });

  test('OpenCode：db 缺失或损坏时返回空/带 warning，不抛错', () => {
    const fx = buildHome();
    assert.deepEqual(loadHarnessSessions('opencode', { homeDir: fx.home, sinceMs: T0 - HOUR }), []);
    mkdirSync(dirname(fx.ocDbPath), { recursive: true });
    writeFileSync(fx.ocDbPath, Buffer.from('SQLite format 3\0garbagegarbage\0\0\0\xff'));
    const sessions = loadHarnessSessions('opencode', { homeDir: fx.home, sinceMs: T0 - HOUR });
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].sessionId, null);
    assert.ok(sessions[0].warnings.some((w) => /opencode\.db/.test(w)));
    assertClean(sessions);
    assert.equal(countSqliteTempDirs(), 0);
  });

  test('所有会话 inputTokens 口径：cacheRead/inputTokens ∈ [0,1] 或 null', async () => {
    const fx = buildHome();
    assert.ok(await createSqliteDb(fx.ocDbPath, [...ocSchema(), ...ocRows(fx)]));
    const fakeZstd = join(fx.home, 'fake-zstd.sh');
    writeFileSync(fakeZstd, '#!/bin/sh\nexec cat "$2"\n');
    chmodSync(fakeZstd, 0o755);
    for (const h of SUPPORTED_HARNESSES) {
      const sessions = loadHarnessSessions(h, { homeDir: fx.home, sinceMs: T0 - HOUR, zstdBin: fakeZstd });
      assert.ok(sessions.length > 0, `${h} 应有会话`);
      for (const s of sessions) {
        assert.equal(s.harness, h);
        for (const t of s.turns) {
          assert.ok(Number.isFinite(t.inputTokens) && t.inputTokens >= 0, `${h} inputTokens`);
          if (t.cacheReadTokens !== null) assert.ok(t.cacheReadTokens >= 0 && t.cacheReadTokens <= t.inputTokens, `${h} 命中率越界 ${JSON.stringify(t)}`);
          if (t.cacheWriteTokens !== null) assert.ok(t.cacheWriteTokens >= 0 && t.cacheWriteTokens <= t.inputTokens, `${h} cacheWrite 越界 ${JSON.stringify(t)}`);
          assert.ok(['provider', 'estimated'].includes(t.tokenSource));
          for (const tc of t.toolCalls) assert.ok(typeof tc.name === 'string' && typeof tc.category === 'string' && !('args' in tc) && !('input' in tc) && !('arguments' in tc), 'toolCalls 不得携带参数正文');
        }
        assert.ok(['provider', 'estimated', 'mixed'].includes(s.tokenSource));
        assert.ok(typeof s.sourcePath === 'string' || s.sourcePath === null);
      }
      assertClean(sessions, `${h} all sessions`);
    }
  });
});

// ---------------------------------------------------------------------------
// --home 封闭：严格忽略 CODEX_HOME / CLAUDE_CONFIG_DIR / XDG_CONFIG_HOME / XDG_DATA_HOME / PI_CODING_AGENT_DIR
// ---------------------------------------------------------------------------
describe('--home 封闭性', () => {
  test('传入 homeDir 时忽略全部环境变量；未传时尊重环境变量', async () => {
    const fx = buildHome();
    assert.ok(await createSqliteDb(fx.ocDbPath, [...ocSchema(), ...ocRows(fx)]));
    const decoy = mkTmp('decoy');
    const env = captureEnv();
    process.env.CODEX_HOME = join(decoy, '.codex');
    process.env.CLAUDE_CONFIG_DIR = join(decoy, '.claude');
    process.env.XDG_CONFIG_HOME = join(decoy, '.config');
    process.env.XDG_DATA_HOME = join(decoy, '.local', 'share');
    process.env.PI_CODING_AGENT_DIR = join(decoy, '.pi-agent');
    try {
      const d = detectHarnesses({ homeDir: fx.home });
      for (const h of SUPPORTED_HARNESSES) assert.equal(d[h].availability, 'present', `${h} 应从 homeDir 识别`);
      assert.equal(d.codex.rootDir, join(fx.home, '.codex'));
      assert.equal(d.claude.rootDir, join(fx.home, '.claude'));
      assert.equal(d.pi.rootDir, join(fx.home, '.pi', 'agent'));
      assert.equal(d.opencode.rootDir, join(fx.home, '.config', 'opencode'));
      assert.ok(!JSON.stringify(d).includes(decoy), '不得出现 decoy 路径');
      const cc = loadHarnessConfig('codex', { homeDir: fx.home });
      assert.equal(cc.rootDir, join(fx.home, '.codex'));
      assert.ok(!JSON.stringify(cc).includes(decoy));
      const oc = loadHarnessConfig('opencode', { homeDir: fx.home });
      assert.ok(!JSON.stringify(oc).includes(decoy));
      const sessions = loadHarnessSessions('opencode', { homeDir: fx.home, sinceMs: T0 - HOUR });
      assert.ok(sessions.some((s) => s.sessionId === fx.ocSessionA), 'opencode 轨迹应来自 homeDir 的 XDG 数据目录');
      const piS = loadHarnessSessions('pi', { homeDir: fx.home, sinceMs: T0 - HOUR });
      assert.ok(piS.some((s) => s.sessionId === fx.piSessionId));
      // 未传 homeDir：尊重环境变量（AGY / Qwen 无环境变量覆盖，始终指向真实 ~，这里只断言有覆盖的四个）
      const d2 = detectHarnesses({});
      assert.equal(d2.codex.rootDir, join(decoy, '.codex'));
      assert.equal(d2.claude.rootDir, join(decoy, '.claude'));
      assert.equal(d2.pi.rootDir, join(decoy, '.pi-agent'));
      assert.equal(d2.opencode.rootDir, join(decoy, '.config', 'opencode'));
      for (const h of ['codex', 'pi', 'opencode']) assert.equal(d2[h].availability, 'missing', h);
      // claude 的 stateJson 按设计锚定真实 home（不受 CLAUDE_CONFIG_DIR 影响）：装过 Claude Code 的机器 present 属预期
      const claudeStateExists = existsSync(join(homedir(), '.claude.json'));
      assert.equal(d2.claude.availability, claudeStateExists ? 'present' : 'missing', 'claude');
      assert.equal(loadHarnessConfig('codex', {}).rootDir, null);
    } finally { restoreEnv(env); }
  });
});

function captureEnv() {
  const keys = ['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'PI_CODING_AGENT_DIR'];
  return Object.fromEntries(keys.map((k) => [k, process.env[k]]));
}
function restoreEnv(env) {
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
}

/** 统计 readZstdJsonlSafe 遗留的临时目录数（必须恒为 0）。 */
function countZstdTempDirs() {
  return readdirSync(tmpdir()).filter((n) => n.startsWith('harness-eval-zst-')).length;
}

/** 写一行 JSONL（对象自动序列化）。 */
function jsonl(rows) {
  return `${rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n')}\n`;
}

// ===========================================================================
// 整分支审查 r-mxrazyye-31c80c 定向修复回归
// ===========================================================================
describe('定向修复回归（r-mxrazyye-31c80c）', () => {
  test('F-192a475488da：Qwen settings.mcpServers 进入快照，env 与凭据隔离', () => {
    const home = mkTmp('qwen-mcp');
    writeFile(join(home, '.qwen', 'settings.json'), {
      model: 'qwen4-max-preview',
      env: { OPENAI_API_KEY: 'sk-CANARY_QWEN_ENV' },
      mcpServers: {
        demo: { command: 'npx', args: ['--api-key', 'sk-CANARY_QWEN_MCP', '-y', 'server'], env: { API_KEY: 'sk-CANARY_QWEN_MCP_ENV' } },
        remote: { url: 'https://user:pw@mcp.example.com/x?token=abc', type: 'http', env: { TOKEN: 'sk-CANARY_QWEN_MCP_ENV2' }, headers: { 'X-Api-Key': 'sk-CANARY_QWEN_MCP_HDR' } },
      },
    });
    const snap = loadHarnessConfig('qwen', { homeDir: home });
    assert.equal(snap.availability, 'present');
    assert.equal(snap.mcpServers.length, 2, JSON.stringify(snap.mcpServers));
    assert.deepEqual(snap.mcpServers.map((s) => s.name).sort(), ['demo', 'remote']);
    const demo = snap.mcpServers.find((s) => s.name === 'demo');
    assert.equal(demo.transport, 'stdio');
    assert.equal(demo.commandSummary, 'npx (4 args)');
    const remote = snap.mcpServers.find((s) => s.name === 'remote');
    assert.equal(remote.transport, 'http');
    assert.equal(remote.urlHost, 'mcp.example.com');
    const text = JSON.stringify(snap);
    for (const c of ['sk-CANARY_QWEN_ENV', 'sk-CANARY_QWEN_MCP', 'sk-CANARY_QWEN_MCP_ENV', 'sk-CANARY_QWEN_MCP_ENV2', 'sk-CANARY_QWEN_MCP_HDR', 'user:pw', 'token=abc']) {
      assert.ok(!text.includes(c), `Qwen 快照泄露 ${c}`);
    }
    for (const s of snap.mcpServers) assert.ok(!('env' in s) && !('headers' in s), '不得透出 env / headers');
  });

  test('F-4a9ab39b906e：坏行警告绝不携带原文片段（readJsonlSafe / readZstdJsonlSafe / CLI JSON + Markdown）', () => {
    const PRIVATE = 'PRIVATE_MEETING_NOTES_ALPHA_999';
    const dir = mkTmp('badline');
    const body = `{"a":1}\n${PRIVATE} 这是一段普通私密正文，不是合法 JSON\n{"a":2}\n`;
    writeFileSync(join(dir, 'notes.jsonl'), body);
    const r = readJsonlSafe(join(dir, 'notes.jsonl'));
    assert.deepEqual(r.records.map((x) => x.a), [1, 2]);
    assert.equal(r.warnings.length, 1);
    assert.match(r.warnings[0], /line 2/);
    assert.ok(!r.warnings[0].includes(PRIVATE), `warning 泄露原文: ${r.warnings[0]}`);
    assert.ok(!JSON.stringify(r).includes(PRIVATE));

    // zstd 路径：成功解压 + 坏行
    const fakeZstd = join(dir, 'fake-zstd.sh');
    writeFileSync(fakeZstd, '#!/bin/sh\nexec cat "$2"\n');
    chmodSync(fakeZstd, 0o755);
    writeFileSync(join(dir, 'notes.zst'), body);
    const z = readZstdJsonlSafe(join(dir, 'notes.zst'), { bin: fakeZstd });
    assert.deepEqual(z.records.map((x) => x.a), [1, 2]);
    assert.equal(z.warnings.length, 1);
    assert.match(z.warnings[0], /notes\.zst/, '警告应保留原 .zst 文件名');
    assert.ok(!z.warnings[0].includes(PRIVATE), `zstd warning 泄露原文: ${z.warnings[0]}`);

    // zstd 失败：stderr 里的私密正文不得进入 warning
    const leaking = join(dir, 'leaking-zstd.sh');
    writeFileSync(leaking, `#!/bin/sh\necho "${PRIVATE} stderr detail" >&2\nexit 3\n`);
    chmodSync(leaking, 0o755);
    const bad = readZstdJsonlSafe(join(dir, 'notes.zst'), { bin: leaking });
    assert.deepEqual(bad.records, []);
    assert.equal(bad.warnings.length, 1);
    assert.match(bad.warnings[0], /exit code 3/);
    assert.ok(!bad.warnings[0].includes(PRIVATE), `zstd 失败 warning 泄露 stderr: ${bad.warnings[0]}`);

    // CLI：JSON 与 Markdown 报告均不得出现私密正文
    const home = mkTmp('badline-home');
    writeFile(join(home, '.pi', 'agent', 'sessions', 'proj', '2026-12-15T10-00-00_badline.jsonl'), jsonl([
      { type: 'session', version: 3, id: 'badline', timestamp: iso(T0), cwd: '/proj/x' },
      { type: 'message', id: 'm1', timestamp: iso(T0), message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } },
      { type: 'message', id: 'm2', timestamp: iso(T0 + 1000), message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 12 }, model: 'glm-5.4' } },
      `${PRIVATE} 普通私密正文，不是合法 JSON`,
    ]));
    for (const fmt of ['--json', '--markdown']) {
      const out = spawnSync(process.execPath, [PREFIX_CLI, '--harness', 'pi', '--home', home, '--days', '30', fmt], { encoding: 'utf8' });
      assert.equal(out.status, 0, out.stderr);
      assert.ok(!out.stdout.includes(PRIVATE), `${fmt} 输出泄露私密正文`);
      assert.ok(!out.stderr.includes(PRIVATE), `${fmt} stderr 泄露私密正文`);
      assert.ok(out.stdout.includes('不是合法 JSON'), `${fmt} 应保留坏行警告`);
    }
  });

  test('F-d0fd4bed2fc9：>65MiB 解压输出完整解析（无 ENOBUFS）且无残余临时目录', () => {
    const dir = mkTmp('zstd-big');
    const N = 20000;
    const pad = 'x'.repeat(3400);
    const parts = [];
    for (let i = 0; i < N; i += 1) parts.push(JSON.stringify({ i, pad }));
    const zst = join(dir, 'big.zst');
    writeFileSync(zst, `${parts.join('\n')}\n`);
    assert.ok(statSync(zst).size > 65 * 1024 * 1024, `fixture 应 > 65MiB，实际 ${statSync(zst).size}`);
    const fakeZstd = join(dir, 'fake-zstd.sh');
    writeFileSync(fakeZstd, '#!/bin/sh\nexec cat "$2"\n');
    chmodSync(fakeZstd, 0o755);
    const before = countZstdTempDirs();
    const t0 = Date.now();
    const r = readZstdJsonlSafe(zst, { bin: fakeZstd });
    const elapsed = Date.now() - t0;
    assert.equal(r.records.length, N, `应完整解析 ${N} 行，实际 ${r.records.length}（warnings=${JSON.stringify(r.warnings)}）`);
    assert.equal(r.records[0].i, 0);
    assert.equal(r.records[N - 1].i, N - 1);
    assert.deepEqual(r.warnings, []);
    assert.ok(!r.warnings.some((w) => /ENOBUFS/.test(w)));
    assert.equal(countZstdTempDirs(), before, '不得残留临时目录');
    assert.ok(elapsed < 2000, `耗时 ${elapsed}ms 应 < 2000ms`);
  });

  test('F-d0fd4bed2fc9：Pi 单条 user 触发 4 次连续 assistant 只读工具调用 → 4 个 turn', () => {
    const home = mkTmp('pi-chain');
    const rows = [
      { type: 'session', version: 3, id: 'pi-chain', timestamp: iso(T0), cwd: '/proj/x' },
      { type: 'message', id: 'm0', timestamp: iso(T0), message: { role: 'user', content: [{ type: 'text', text: 'audit the repo' }] } },
    ];
    ['read', 'grep', 'read', 'read'].forEach((name, i) => {
      const at = T0 + 1000 * (i + 1);
      rows.push({ type: 'message', id: `a${i}`, timestamp: iso(at), message: { role: 'assistant', content: [{ type: 'text', text: `step ${i}` }, { type: 'toolCall', id: `c${i}`, name, arguments: {} }], usage: { input: 100 + i, output: 10, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 200 }, model: 'glm-5.4' } });
      rows.push({ type: 'message', id: `t${i}`, timestamp: iso(at + 500), message: { role: 'toolResult', toolCallId: `c${i}`, toolName: name, content: [{ type: 'text', text: 'out' }], isError: false, durationMs: 7 } });
    });
    writeFile(join(home, '.pi', 'agent', 'sessions', 'proj', '2026-12-15T10-00-00_pi-chain.jsonl'), jsonl(rows));
    const sessions = loadHarnessSessions('pi', { homeDir: home, sinceMs: T0 - HOUR });
    const s = sessions.find((x) => x.sessionId === 'pi-chain');
    assert.ok(s, JSON.stringify(sessions.map((x) => x.sessionId)));
    assert.equal(s.turns.length, 4, '每个 assistant 步骤应独立成轮');
    assert.deepEqual(s.turns.map((t) => t.toolCalls.map((c) => c.name)), [['read'], ['grep'], ['read'], ['read']]);
    assert.equal(s.turns[0].userWriteChars, 'audit the repo'.length);
    for (const t of s.turns.slice(1)) {
      assert.equal(t.userWriteChars, 0, '后续轮不得继承首轮用户输入');
      assert.equal(t.userVisibleChars, 0);
    }
    for (const t of s.turns) assert.equal(t.toolCalls[0].durationMs, 7, 'toolResult 应回填到紧邻的前一个 assistant 轮');
    const chains = findReadOnlyChains(s.turns, 3);
    assert.ok(chains.length >= 1, `应检出只读链: ${JSON.stringify(s.turns.map((t) => [t.userWriteChars, t.toolCalls.map((c) => c.name)]))}`);
    assert.ok(chains.reduce((a, c) => a + c.savedRequests, 0) > 0);
    assertClean(sessions, 'pi chain');
  });

  test('F-d0fd4bed2fc9：Claude 同 message.id 流式分块不拆轮，不同 id / 无 id 拆轮', () => {
    const home = mkTmp('claude-chain');
    const usage = (i) => ({ input_tokens: 10 + i, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 5 });
    const rows = [
      { type: 'user', sessionId: 'cl-chain', timestamp: iso(T0), isSidechain: false, message: { role: 'user', content: [{ type: 'text', text: 'go' }] } },
      { type: 'assistant', sessionId: 'cl-chain', timestamp: iso(T0 + 100), isSidechain: false, message: { id: 'msg_1', role: 'assistant', content: [{ type: 'text', text: 'thinking' }], usage: usage(0), model: 'claude-x' } },
      { type: 'assistant', sessionId: 'cl-chain', timestamp: iso(T0 + 200), isSidechain: false, message: { id: 'msg_1', role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name: 'Read', input: {} }], usage: usage(0), model: 'claude-x' } },
      { type: 'user', sessionId: 'cl-chain', timestamp: iso(T0 + 300), isSidechain: false, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'file' }] } },
      { type: 'assistant', sessionId: 'cl-chain', timestamp: iso(T0 + 400), isSidechain: false, message: { id: 'msg_2', role: 'assistant', content: [{ type: 'tool_use', id: 'c2', name: 'Grep', input: {} }], usage: usage(1), model: 'claude-x' } },
      { type: 'user', sessionId: 'cl-chain', timestamp: iso(T0 + 500), isSidechain: false, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c2', content: 'hits' }] } },
      { type: 'assistant', sessionId: 'cl-chain', timestamp: iso(T0 + 600), isSidechain: false, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'c3', name: 'Read', input: {} }], usage: usage(2), model: 'claude-x' } },
    ];
    writeFile(join(home, '.claude', 'projects', '-proj-x', 'cl-chain.jsonl'), jsonl(rows));
    const sessions = loadHarnessSessions('claude', { homeDir: home, sinceMs: T0 - HOUR });
    const s = sessions.find((x) => x.sessionId === 'cl-chain');
    assert.ok(s, JSON.stringify(sessions.map((x) => x.sessionId)));
    assert.equal(s.turns.length, 3, 'msg_1 的两块合并为 1 轮；msg_2 与无 id 行各自开新轮');
    assert.deepEqual(s.turns.map((t) => t.toolCalls.map((c) => c.name)), [['Read'], ['Grep'], ['Read']]);
    assert.equal(s.turns[0].assistantVisibleChars, 'thinking'.length);
  });

  test('F-d0fd4bed2fc9：Qwen 多步工具循环按 assistant 行拆轮', () => {
    const home = mkTmp('qwen-chain');
    const rows = [{ type: 'user', timestamp: iso(T0), sessionId: 'qw-chain', message: { role: 'user', parts: [{ text: 'go' }] } }];
    ['read_file', 'grep_search', 'read_file'].forEach((name, i) => {
      rows.push({ type: 'assistant', timestamp: iso(T0 + 1000 * (i + 1)), sessionId: 'qw-chain', model: 'qwen4-max-preview', message: { role: 'model', parts: [{ functionCall: { id: `c${i}`, name, args: {} } }] }, usageMetadata: { promptTokenCount: 100 + i, candidatesTokenCount: 10, thoughtsTokenCount: 0, totalTokenCount: 200 } });
      rows.push({ type: 'tool_result', timestamp: iso(T0 + 1000 * (i + 1) + 500), sessionId: 'qw-chain', message: { role: 'user', parts: [{ functionResponse: { id: `c${i}`, name, response: { output: 'x' } } }] } });
    });
    writeFile(join(home, '.qwen', 'projects', '-proj-x', 'chats', 'qw-chain.jsonl'), jsonl(rows));
    const sessions = loadHarnessSessions('qwen', { homeDir: home, sinceMs: T0 - HOUR });
    const s = sessions.find((x) => x.sessionId === 'qw-chain');
    assert.ok(s, JSON.stringify(sessions.map((x) => x.sessionId)));
    assert.equal(s.turns.length, 3, '每个 assistant 行一个轮');
    assert.deepEqual(s.turns.map((t) => t.toolCalls.map((c) => c.name)), [['read_file'], ['grep_search'], ['read_file']]);
    for (const t of s.turns.slice(1)) assert.equal(t.userWriteChars, 0);
    for (const t of s.turns) assert.equal(t.toolCalls[0].outputChars, 1);
  });

  test('Qwen 盲区补齐：extensions MCP/skills 优先 mcp.json、tool_call 解包、skill 归因、system notification 过滤、compaction info、subagents 归属与脱敏', () => {
    const home = mkTmp('qwen-blindspots');
    const qw = join(home, '.qwen');
    writeFile(join(qw, 'settings.json'), {
      model: 'glm-5.4',
      skills: { directories: [join(home, 'custom-skills')] },
      agents: { builtin: { exploreModel: 'fast' } },
      context: { autoCompactThreshold: 0.85 },
      memory: { enableStructuredRecall: true },
      modelFallbacks: ['qwen4-max-preview'],
    });
    writeFile(join(home, 'custom-skills', 'plan-skill', 'SKILL.md'), '---\nname: plan-skill\n---\nPlan body.');
    writeFile(join(qw, 'skills', 'local-skill', 'SKILL.md'), '---\nname: local-skill\n---\nLocal body.');
    // 扩展插件：同时含 mcp.json 与 mcp_config.json，Qwen 优先读 mcp.json；凭据隔离
    writeFile(join(qw, 'extensions', 'home-connect', 'mcp.json'), {
      mcpServers: {
        home: { command: 'node', args: ['server.js', '--secret', 'sk-CANARY_QW_EXT_ARG'], env: { KEY: 'sk-CANARY_QW_EXT_ENV' } },
      },
    });
    writeFile(join(qw, 'extensions', 'home-connect', 'mcp_config.json'), {
      mcpServers: { 'ignored-agy-only': { command: 'node', args: ['agy.js'] } },
    });
    writeFile(join(qw, 'extensions', 'home-connect', 'skills', 'comfyui', 'SKILL.md'), '---\nname: comfyui\n---\nComfy body.');
    writeFile(join(qw, 'extensions', 'disabled-ext', 'mcp.json'), {
      mcpServers: { offsrv: { url: 'https://user:pw@off.example.com/mcp?token=sk-CANARY_QW_URL' } },
    });
    writeFile(join(qw, 'extensions', 'extension-enablement.json'), { 'disabled-ext': { enabled: false } });

    const cfg = loadHarnessConfig('qwen', { homeDir: home });
    assert.deepEqual(cfg.skills.map((s) => s.name).sort(), ['comfyui', 'local-skill', 'plan-skill']);
    assert.deepEqual(
      cfg.mcpServers.map((m) => ({ name: m.name, commandSummary: m.commandSummary, urlHost: m.urlHost, enabled: m.enabled })).sort((a, b) => a.name.localeCompare(b.name)),
      [
        { name: 'home', commandSummary: 'node (3 args)', urlHost: null, enabled: true },
        { name: 'offsrv', commandSummary: null, urlHost: 'off.example.com', enabled: false },
      ],
    );
    assert.equal(cfg.resilience.hasSubagentIsolation, true);
    assert.equal(cfg.resilience.hasAutoCompaction, true);
    assert.equal(cfg.resilience.hasOnDemandRecall, true);
    assert.equal(cfg.resilience.hasRecovery, true);
    assert.ok(!cfg.agents.some((a) => a.name === 'builtin'), 'settings.agents.builtin 不是独立子代理定义');
    const cfgText = JSON.stringify(cfg);
    for (const c of ['sk-CANARY_QW_EXT_ARG', 'sk-CANARY_QW_EXT_ENV', 'sk-CANARY_QW_URL', 'user:pw']) {
      assert.ok(!cfgText.includes(c), `Qwen 配置泄露 ${c}`);
    }

    // 轨迹：真实用户 + system notification + system-reminder + tool_call(mcp/agent) + skill + tool_result(output/error) + chat_compression(info) + subagents
    const mainId = 'qw-main-1';
    const subId = 'qw-sub-agent-1';
    writeFile(join(qw, 'projects', '-proj-z', 'chats', `${mainId}.jsonl`), jsonl([
      { type: 'user', provenance: 'real_user', timestamp: iso(T0), sessionId: mainId, message: { role: 'user', parts: [{ text: 'hello world' }] } },
      {
        type: 'assistant', timestamp: iso(T0 + 500), sessionId: mainId, model: 'glm-5.4',
        message: {
          role: 'model',
          parts: [
            { text: 'checking' },
            { functionCall: { id: 'fc1', name: 'tool_call', args: { name: 'mcp__home__home_exec', arguments: { cmd: 'SECRET_CMD_CANARY' } } } },
            { functionCall: { id: 'fc2', name: 'skill', args: { skill: 'home-connect:comfyui', args: 'SECRET_SKILL_ARG' } } },
            { functionCall: { id: 'fc3', name: 'tool_call', args: { name: 'agent', arguments: { prompt: 'SECRET_SUB_PROMPT' } } } },
          ],
        },
        usageMetadata: { promptTokenCount: 2000, cachedContentTokenCount: 1500, candidatesTokenCount: 50 },
      },
      { type: 'tool_result', timestamp: iso(T0 + 600), sessionId: mainId, message: { role: 'user', parts: [{ functionResponse: { id: 'fc1', name: 'tool_call', response: { output: 'SECRET_TOOL_OUT_CANARY'.repeat(10) } } }] } },
      { type: 'tool_result', timestamp: iso(T0 + 700), sessionId: mainId, message: { role: 'user', parts: [{ functionResponse: { id: 'fc2', name: 'skill', response: { error: 'SECRET_TOOL_ERR_CANARY' } } }] } },
      { type: 'user', provenance: 'system', subtype: 'notification', timestamp: iso(T0 + 1000), sessionId: mainId, message: { role: 'user', parts: [{ text: '<task-notification>SECRET_NOTIF_CANARY_LONG_BODY</task-notification>' }] } },
      { type: 'user', provenance: 'real_user', timestamp: iso(T0 + 1200), sessionId: mainId, message: { role: 'user', parts: [{ text: '<system-reminder>SECRET_REMINDER</system-reminder>' }, { text: 'follow up' }] } },
      {
        type: 'assistant', timestamp: iso(T0 + 1500), sessionId: mainId, model: 'glm-5.4',
        message: { role: 'model', parts: [{ text: 'all set' }] },
        usageMetadata: { promptTokenCount: 2600, cachedContentTokenCount: 2000, candidatesTokenCount: 20 },
      },
      {
        type: 'system', subtype: 'chat_compression', timestamp: iso(T0 + 2000), sessionId: mainId,
        systemPayload: {
          info: { originalTokenCount: 241406, newTokenCount: 6992, triggerReason: 'manual' },
          compressedHistory: [{ text: 'SECRET_COMPACT_HISTORY_CANARY' }],
        },
      },
    ]));
    writeFile(join(qw, 'projects', '-proj-z', 'subagents', mainId, `${subId}.meta.json`), {
      agentId: subId, agentType: 'Explore', parentSessionId: mainId, model: 'qwen4-flash', description: 'SECRET_SUB_DESC_CANARY',
    });
    writeFile(join(qw, 'projects', '-proj-z', 'subagents', mainId, `${subId}.jsonl`), jsonl([
      { type: 'user', provenance: 'real_user', timestamp: iso(T0 + 650), sessionId: mainId, message: { role: 'user', parts: [{ text: 'SECRET_SUB_INPUT' }] } },
      { type: 'assistant', timestamp: iso(T0 + 800), sessionId: mainId, message: { role: 'model', parts: [{ text: 'sub ok' }] }, usageMetadata: { promptTokenCount: 600, cachedContentTokenCount: 400, candidatesTokenCount: 30 } },
    ]));

    const sessions = loadHarnessSessions('qwen', { homeDir: home, sinceMs: T0 - HOUR });
    const main = sessions.find((s) => s.sessionId === mainId);
    const sub = sessions.find((s) => s.sessionId === subId);
    assert.ok(main, JSON.stringify(sessions.map((s) => s.sessionId)));
    assert.ok(sub, '应加载 subagents/*.jsonl 子会话且不被父 sessionId 覆盖');
    assert.equal(sub.parentSessionId, mainId);
    assert.equal(sub.agentRole, 'Explore');
    assert.equal(sub.model, 'qwen4-flash', '子会话 JSONL 缺 row.model 时应回退 .meta.json 的 model');
    assert.equal(sub.turns[0].model, 'qwen4-flash');
    assert.equal(sub.turns[0].inputTokens, 600);

    // tool_call 解包与 outputChars / mcpInvocations / skillInvocations
    assert.deepEqual(main.turns[0].toolCalls.map((t) => [t.name, t.category, t.mcpServer, t.mcpTool, t.outputChars]), [
      ['mcp__home__home_exec', 'mcp', 'home', 'home_exec', 'SECRET_TOOL_OUT_CANARY'.length * 10],
      ['skill', 'other', null, null, 'SECRET_TOOL_ERR_CANARY'.length],
      ['agent', 'subagent', null, null, undefined],
    ]);
    assert.deepEqual(main.mcpInvocations.map((m) => [m.server, m.tool, m.turnIndex]), [['home', 'home_exec', 0]]);
    assert.deepEqual(main.skillInvocations.map((s) => [s.name, s.turnIndex]), [['comfyui', 0]]);
    // system notification 不计入 userWriteChars；real_user 中的 system-reminder part 也不计入 userWriteChars
    assert.equal(main.turns[0].userWriteChars, 'hello world'.length);
    assert.equal(main.turns[1].userWriteChars, 0);
    assert.ok(main.turns[1].userVisibleChars > 0);
    assert.equal(main.turns[2].userWriteChars, 'follow up'.length);
    // chat_compression 从 systemPayload.info 提取前后 Token 与 triggerReason
    assert.deepEqual(main.compactions.map((c) => [c.tokensBefore, c.tokensAfter, c.trigger]), [[241406, 6992, 'manual']]);
    // 严格零正文泄露
    const sessText = JSON.stringify(sessions);
    for (const c of ['SECRET_CMD_CANARY', 'SECRET_SKILL_ARG', 'SECRET_SUB_PROMPT', 'SECRET_TOOL_OUT_CANARY', 'SECRET_TOOL_ERR_CANARY', 'SECRET_NOTIF_CANARY', 'SECRET_REMINDER', 'SECRET_COMPACT_HISTORY_CANARY', 'SECRET_SUB_DESC_CANARY', 'SECRET_SUB_INPUT']) {
      assert.ok(!sessText.includes(c), `Qwen 轨迹泄露 ${c}`);
    }
    assertClean(sessions, 'qwen blindspots sessions');
  });

  test('F-2d40713d1c73：主目录内 isSidechain 且无 parentSessionId → subagent，attention 归入子会话', () => {
    const home = mkTmp('claude-side');
    writeFile(join(home, '.claude', 'projects', '-proj-x', 'main-s1.jsonl'), jsonl([
      { type: 'user', sessionId: 'main-s1', timestamp: iso(T0), isSidechain: true, message: { role: 'user', content: [{ type: 'text', text: 'sub task' }] } },
      { type: 'assistant', sessionId: 'main-s1', timestamp: iso(T0 + 100), isSidechain: true, message: { role: 'assistant', content: [{ type: 'text', text: 'sub done' }], usage: { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 5 }, model: 'claude-x' } },
    ]));
    const sessions = loadHarnessSessions('claude', { homeDir: home, sinceMs: T0 - HOUR });
    assert.equal(sessions.length, 1);
    const s = sessions[0];
    assert.equal(s.agentRole, 'subagent');
    assert.equal(s.parentSessionId, 'main-s1');
    const audit = auditAttentionRouting({ sessions });
    assert.equal(audit.mainSessionCount, 0, 'sidechain 不得被归为主会话');
    assert.equal(audit.subagentSessionCount, 1);

    // 纵深防御：parentSessionId 为 null 但 agentRole === subagent 时仍归为子会话
    const fake = createEmptySession('claude', 'x', { agentRole: 'subagent', turns: [makeTurn({ at: T0, assistantVisibleChars: 8 })] });
    const a2 = auditAttentionRouting({ sessions: [fake] });
    assert.equal(a2.mainSessionCount, 0);
    assert.equal(a2.subagentSessionCount, 1);
  });
});

// ---------------------------------------------------------------------------
// 校准回归：技能容器展开 / 插件 MCP 与 hooks / AGY MCP 调用遥测 / outputChars 回填 / 维度 5 静态韧性
// ---------------------------------------------------------------------------
describe('校准回归：AGY 与 Pi 能力观测补全', () => {
  test('describeSkillPath：SKILL.md 文件 / 单技能目录 / 容器目录一级展开；harness-eval 永不进入；~ 严格按 homeDir 展开', () => {
    const home = mkTmp('skillpath');
    writeFile(join(home, 'c', 'a', 'SKILL.md'), '---\nname: a\n---\nA body.');
    writeFile(join(home, 'c', 'b', 'SKILL.md'), '---\nname: b\n---\nB body.');
    writeFile(join(home, 'c', 'harness-eval', 'SKILL.md'), '---\nname: harness-eval\n---\nnever');
    writeFile(join(home, 'c', 'notskill', 'README.md'), 'x');
    writeFile(join(home, 's', 'SKILL.md'), '---\nname: s\n---\nS body.');
    writeFile(join(home, 'c', 'harness-eval-root', 'SKILL.md'), '---\nname: her\n---\nharness-eval 只是名字片段，不是路径段');
    assert.deepEqual(describeSkillPath(join(home, 'c')).map((s) => [s.name, s.path, s.enabled]), [
      ['a', join(home, 'c', 'a'), true], ['b', join(home, 'c', 'b'), true], ['her', join(home, 'c', 'harness-eval-root'), true],
    ], '容器目录按一级子目录展开，仅收录含 SKILL.md 的子目录');
    assert.deepEqual(describeSkillPath(join(home, 'c'), { enabled: false }).map((s) => [s.name, s.enabled]), [['a', false], ['b', false], ['her', false]]);
    assert.deepEqual(describeSkillPath(join(home, 's', 'SKILL.md'), { enabled: false }), [{ name: 's', path: join(home, 's'), enabled: false, estimatedTokens: estimateTokens('---\nname: s\n---\nS body.'), descriptionTokens: estimateTokens('s\n') }]);
    assert.deepEqual(describeSkillPath(join(home, 's')).map((s) => s.name), ['s'], '单技能目录不展开');
    assert.deepEqual(describeSkillPath(join(home, 'c', 'harness-eval')), [], 'harness-eval 目录本身拒绝');
    assert.deepEqual(describeSkillPath(join(home, 'c', 'notskill', 'README.md')), [], '非 SKILL.md 文件不视为技能');
    assert.deepEqual(describeSkillPath(join(home, 'nope')), []);
    assert.deepEqual(describeSkillPath(null), []);
    assert.deepEqual(describeSkillPath(42), []);
    // ~ 展开：homeDir 给定时严格落在该目录，绝不回退真实 $HOME
    assert.deepEqual(describeSkillPath('~/.agents/skills', { homeDir: home }), []);
    writeFile(join(home, '.agents', 'skills', 'z', 'SKILL.md'), '---\nname: z\n---\nZ.');
    assert.deepEqual(describeSkillPath('~/.agents/skills', { homeDir: home }).map((s) => s.path), [join(home, '.agents', 'skills', 'z')]);
  });

  test('AGY：原生 mcp_<plugin>_<server>_<tool> 与懒加载 call_mcp_tool 记入 mcpInvocations；GENERIC 工具返回按顺序回填 outputChars 且零正文', () => {
    const home = mkTmp('agy-mcp');
    const logs = join(home, '.gemini', 'antigravity', 'brain', 'b1', '.system_generated', 'logs');
    const big = 'SECRET_AGY_TOOL_OUT_CANARY ' + 'x'.repeat(13000);
    writeFile(join(logs, 'transcript.jsonl'), [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(T0), content: 'SECRET_AGY_USER_CANARY go' },
      { step_index: 1, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: iso(T0 + 500), content: 'stray generic before any tool call' },
      { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso(T0 + 1000), model: 'gemini-3-pro', input_tokens: 1000, cache_read_tokens: 500, output_tokens: 10, content: 'ok', tool_calls: [
        { name: 'read_file', args: { path: '/x' } },
        { name: 'mcp_pi-worker_pi-worker_pi_worker_start', args: { prompt: 'SECRET_AGY_ARGS_CANARY' } },
        { name: 'call_mcp_tool', args: { ServerName: '"code-review_code-review"', ToolName: '"code_review_inventory"', Arguments: '{"q":"SECRET_AGY_ARGS_CANARY"}' } },
        { name: 'call_mcp_tool', args: { ServerName: 'home-connect_home', ToolName: 'home_run' } },
        { name: 'call_mcp_tool', args: { ServerName: '"sk-CANARY_PLUGIN_ENV"', ToolName: '"x"', Arguments: '{"q":"SECRET_AGY_ARGS_CANARY"}' } },
        { name: 'mcp_home-connect_comfyui_generate' },
      ] },
      { step_index: 3, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: iso(T0 + 1100), content: 'file' },
      { step_index: 4, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: iso(T0 + 1200), content: big, truncated_fields: ['content'] },
      { step_index: 5, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: iso(T0 + 1300), content: '[]' },
      { step_index: 6, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: iso(T0 + 1350), content: { not: 'a string' } },
      { step_index: 7, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(T0 + 2000), content: 'SECRET_AGY_USER2_CANARY again' },
      { step_index: 8, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso(T0 + 2500), model: 'gemini-3-pro', input_tokens: 1000, cache_read_tokens: 500, output_tokens: 10, content: 'ok', tool_calls: [{ name: 'read_file', args: { path: '/y' } }] },
    ].map((l) => JSON.stringify(l)).join('\n') + '\n');
    const sessions = loadHarnessSessions('agy', { homeDir: home, sinceMs: T0 - HOUR });
    const s = sessions[0];
    assert.equal(s.turns.length, 2);
    assert.equal(s.turns[1].toolCalls[0].outputChars, undefined, '无 GENERIC 返回行的调用保留 undefined');
    const t = s.turns[0];
    assert.equal(t.toolCalls.length, 6);
    assert.deepEqual(t.toolCalls.map((c) => [c.name, c.category, c.mcpServer, c.mcpTool, c.outputChars]), [
      ['read_file', 'file', null, null, 4],
      ['mcp_pi-worker_pi-worker_pi_worker_start', 'mcp', 'pi-worker', 'pi_worker_start', big.length],
      ['call_mcp_tool', 'mcp', 'code-review', 'code_review_inventory', 2],
      ['call_mcp_tool', 'mcp', 'home', 'home_run', undefined],
      ['call_mcp_tool', 'mcp', null, null, undefined],
      ['mcp_home-connect_comfyui_generate', 'mcp', 'comfyui', 'generate', undefined],
    ]);
    assert.deepEqual(s.mcpInvocations, [
      { server: 'pi-worker', tool: 'pi_worker_start', turnIndex: 0, at: T0 + 1000 },
      { server: 'code-review', tool: 'code_review_inventory', turnIndex: 0, at: T0 + 1000 },
      { server: 'home', tool: 'home_run', turnIndex: 0, at: T0 + 1000 },
      { server: 'comfyui', tool: 'generate', turnIndex: 0, at: T0 + 1000 },
    ]);
    assert.equal(s.warnings.length, 1);
    assert.ok(s.warnings[0].includes('1') && s.warnings[0].includes('截断'), '日志中已截断的工具返回应给出下界告警');
    assertClean(sessions, 'agy mcp');
    // 维度 3：回填轮按 tool_call 精确判定大输出，缺行调用计 unknown 而不回退；与无返回行的轮次并存时为 mixed
    const r = auditTrajectoryEfficiency({ sessions });
    assert.equal(r.largeOutput.source, 'mixed');
    assert.equal(r.largeOutput.count, 1);
    assert.equal(r.largeOutput.toolCallTurns, 1);
    assert.equal(r.largeOutput.fallbackTurns, 1);
    assert.equal(r.largeOutput.unknownToolCalls, 3);
    assert.deepEqual(r.largeOutput.topTools, [{ tool: 'mcp_pi-worker_pi-worker_pi_worker_start', category: 'mcp', count: 1, outputChars: big.length }]);
    assertClean(r, 'agy dim3');
    assert.ok(r.warnings.some((w) => w.includes('outputChars') && w.includes('回退')), 'mixed 需显式告警');
    // 工具返回少于调用数时不得抛错；无 GENERIC 行的轮次保留 undefined → turn_fallback
    const home2 = mkTmp('agy-nogeneric');
    writeFile(join(home2, '.gemini', 'antigravity', 'brain', 'b2', '.system_generated', 'logs', 'transcript.jsonl'), [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso(T0), content: 'go' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso(T0 + 1000), model: 'm', input_tokens: 10, cache_read_tokens: 0, output_tokens: 1, content: 'ok', tool_calls: [{ name: 'run_shell_command', args: {} }, { name: 'read_file', args: {} }] },
    ].map((l) => JSON.stringify(l)).join('\n') + '\n');
    const s2 = loadHarnessSessions('agy', { homeDir: home2, sinceMs: T0 - HOUR })[0];
    assert.deepEqual(s2.turns[0].toolCalls.map((c) => c.outputChars), [undefined, undefined]);
    assert.equal(s2.mcpInvocations.length, 0);
    assert.equal(auditTrajectoryEfficiency({ sessions: [s2] }).largeOutput.source, 'turn_fallback');
  });

  test('Pi：toolResult 无论是否带 durationMs 均按 toolCallId 回填 outputChars（仅字符数），孤儿结果忽略', () => {
    const home = mkTmp('pi-outchars');
    const pi = join(home, '.pi', 'agent');
    const big = 'SECRET_PI_TOOL_OUT_CANARY ' + 'y'.repeat(13000);
    writeFile(join(pi, 'sessions', 'p', '2026-12-15T10-00-00_s1.jsonl'), [
      { type: 'session', version: 3, id: 's1', timestamp: iso(T0), cwd: '/p' },
      { type: 'message', id: 'm1', timestamp: iso(T0), message: { role: 'user', content: [{ type: 'text', text: 'SECRET_PI_USER_CANARY go' }] } },
      { type: 'message', id: 'm2', timestamp: iso(T0 + 1000), message: { role: 'assistant', content: [
        { type: 'toolCall', id: 'c1', name: 'read', arguments: { path: '/x' } },
        { type: 'toolCall', id: 'c2', name: 'bash', arguments: { command: 'cat big' } },
        { type: 'toolCall', id: 'c3', name: 'grep', arguments: { pattern: 'q' } },
      ], usage: { input: 900, output: 50, cacheRead: 100, cacheWrite: 0, reasoning: 0, totalTokens: 1050, cost: 0 }, model: 'glm-5.4', provider: 'zai-coding-cn', api: 'openai-completions', stopReason: 'toolUse' } },
      { type: 'message', id: 'm3', timestamp: iso(T0 + 2000), message: { role: 'toolResult', toolCallId: 'c2', toolName: 'bash', content: [{ type: 'text', text: big }, { type: 'image', data: 'AAAA', mimeType: 'image/png' }], isError: false } },
      { type: 'message', id: 'm4', timestamp: iso(T0 + 2500), message: { role: 'toolResult', toolCallId: 'c1', toolName: 'read', content: [{ type: 'text', text: 'line1\nline2' }] } },
      { type: 'message', id: 'm5', timestamp: iso(T0 + 3000), message: { role: 'toolResult', toolCallId: 'c-orphan', toolName: 'bash', content: [{ type: 'text', text: 'orphan' }] } },
    ].map((l) => JSON.stringify(l)).join('\n') + '\n');
    const sessions = loadHarnessSessions('pi', { homeDir: home, sinceMs: T0 - HOUR });
    const calls = sessions[0].turns[0].toolCalls;
    assert.deepEqual(calls.map((c) => [c.name, c.outputChars, c.durationMs]), [['read', 11, null], ['bash', visibleChars(big), null], ['grep', undefined, null]]);
    assert.deepEqual(sessions[0].mcpInvocations, []);
    assertClean(sessions, 'pi outchars');
    const r = auditTrajectoryEfficiency({ sessions });
    assert.equal(r.largeOutput.source, 'tool_call');
    assert.equal(r.largeOutput.count, 1);
    assert.equal(r.largeOutput.unknownToolCalls, 1);
    assert.deepEqual(r.largeOutput.topTools, [{ tool: 'bash', category: 'shell', count: 1, outputChars: visibleChars(big) }]);
    assertClean(r, 'pi dim3');
  });

  test('Pi：维度 5 由 extensions / packages / mcpServers / pi-worker 档位候选确定性映射，无证据保持 null', () => {
    const home = mkTmp('pi-resilience');
    const pi = join(home, '.pi', 'agent');
    writeFile(join(pi, 'settings.json'), {
      extensions: ['/x/pi/extensions/security-gates/security-gates.ts', '/x/pi/extensions/tool-timing/index.ts'],
      packages: ['npm:pi-subagents@1.0.0', 'git:https://github.com/example/pi-dcp.git#v1.0.0', { source: 'npm:@scope/network-recovery@2.0.0' }],
      permission: {},
    });
    writeFile(join(pi, 'mcp.json'), { mcpServers: { 'shared-memory': { command: 'node', args: ['m.js'] } } });
    writeFile(join(pi, 'pi-worker', 'config.json'), { tiers: { fast: [{ model: 'a' }, { model: 'b' }], heavy: { model: 'c', candidates: [{ model: 'c' }, { model: 'd' }] }, edge: { model: 'e' } } });
    const c = loadHarnessConfig('pi', { homeDir: home });
    assert.deepEqual(c.resilience, { hasAutoCompaction: true, hasOnDemandRecall: true, hasSubagentIsolation: true, hasPermissionGate: true, hasHookGuard: true, hasRecovery: true });
    assert.deepEqual(c.routing.subagentTiers, [{ tier: 'fast', model: 'a' }, { tier: 'heavy', model: 'c' }, { tier: 'edge', model: 'e' }]);
    // 无证据：仅默认项（compaction 未显式关闭 → true；Pi 无原生 hooks → false）
    const bare = mkTmp('pi-bare');
    writeFile(join(bare, '.pi', 'agent', 'settings.json'), { extensions: ['./extensions/local.ts'], packages: ['npm:pi-core@1.0.0'] });
    assert.deepEqual(loadHarnessConfig('pi', { homeDir: bare }).resilience, { hasAutoCompaction: true, hasOnDemandRecall: null, hasSubagentIsolation: null, hasPermissionGate: null, hasHookGuard: false, hasRecovery: null });
    // 关键词必须落在条目标识名上：路径目录名含 hook/memory 不算
    const decoy = mkTmp('pi-decoy');
    writeFile(join(decoy, '.pi', 'agent', 'settings.json'), { extensions: ['/x/hooks/memory/local.ts'], packages: ['npm:plain@1.0.0'] });
    const d = loadHarnessConfig('pi', { homeDir: decoy }).resilience;
    assert.equal(d.hasHookGuard, false);
    assert.equal(d.hasOnDemandRecall, null);
    // workerModeExtensions 显式为空 → 沿用 false；有 agents 或 subagents 包 → true
    const ag = mkTmp('pi-agents');
    writeFile(join(ag, '.pi', 'agent', 'settings.json'), {});
    writeFile(join(ag, '.pi', 'agent', 'pi-worker', 'config.json'), { workerModeExtensions: [] });
    assert.equal(loadHarnessConfig('pi', { homeDir: ag }).resilience.hasSubagentIsolation, false);
    writeFile(join(ag, '.pi', 'agent', 'agents', 'w.md'), '---\nname: w\n---\nWork.');
    assert.equal(loadHarnessConfig('pi', { homeDir: ag }).resilience.hasSubagentIsolation, true);
  });

  test('维度 5 韧性清单：AGY 与 Pi 的 unknown 仅为无配置证据项', () => {
    const fx = buildHome();
    const agy = auditResilienceChecklist({ harness: 'agy', homeDir: fx.home });
    assert.deepEqual(agy.items.map((i) => [i.id, i.status]), [
      ['hasAutoCompaction', 'unknown'], ['hasOnDemandRecall', true], ['hasSubagentIsolation', true], ['hasPermissionGate', true], ['hasHookGuard', true], ['hasRecovery', 'unknown'],
    ]);
    assert.deepEqual(agy.summary, { present: 4, missing: 0, unknown: 2 });
    const pi = auditResilienceChecklist({ harness: 'pi', homeDir: fx.home });
    assert.deepEqual(pi.items.map((i) => [i.id, i.status]), [
      ['hasAutoCompaction', true], ['hasOnDemandRecall', 'unknown'], ['hasSubagentIsolation', true], ['hasPermissionGate', 'unknown'], ['hasHookGuard', false], ['hasRecovery', 'unknown'],
    ]);
    assert.deepEqual(pi.summary, { present: 2, missing: 1, unknown: 3 });
    assertClean(agy, 'resilience agy');
    assertClean(pi, 'resilience pi');
    // AGY 无任何插件 / agents / 权限配置：仅 hooks 证据
    const bare = mkTmp('agy-bare');
    writeFile(join(bare, '.gemini', 'settings.json'), { hooks: { AfterTool: [{ hooks: [{ type: 'command', command: 'bash /x/a.sh' }] }] } });
    const r = auditResilienceChecklist({ harness: 'agy', homeDir: bare });
    assert.deepEqual(r.items.map((i) => [i.id, i.status]), [
      ['hasAutoCompaction', 'unknown'], ['hasOnDemandRecall', 'unknown'], ['hasSubagentIsolation', 'unknown'], ['hasPermissionGate', 'unknown'], ['hasHookGuard', true], ['hasRecovery', 'unknown'],
    ]);
    // AGY 的 PreToolUse 守卫 hook 亦作为权限门禁证据（config/hooks.json 嵌套分组展开后）
    const guard = mkTmp('agy-guard');
    writeFile(join(guard, '.gemini', 'config', 'hooks.json'), { 'git-commit-guard': { PreToolUse: [{ matcher: 'bash', hooks: [{ type: 'command', command: 'node /x/guard.js' }] }] } });
    const g = loadHarnessConfig('agy', { homeDir: guard });
    assert.deepEqual(g.hooks.map((h) => [h.event, h.source]), [['PreToolUse', 'config/hooks.json#git-commit-guard']]);
    assert.deepEqual(g.resilience, { hasAutoCompaction: null, hasOnDemandRecall: null, hasSubagentIsolation: null, hasPermissionGate: true, hasHookGuard: true, hasRecovery: null });
  });
});
