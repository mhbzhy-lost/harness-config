/**
 * pi-worker 离线 System Prompt / 工具清单捕获回归测试。
 *
 * 以真实 Pi（锁版 @earendil-works/pi-coding-agent）+ 完整态 MCP 跑真实进程，但在发往 LLM 前被本地
 * 零网络 provider 截获：不发起任何 LLM 请求、不读取 API Key、零 token 消耗、不写 session。
 * 1) worker（读写）与 2) worker-readonly（只读）锁定最终 prompt 形态与顶层工具面；
 * 3) CLI dump-prompt.ts 端到端；4) 真实 PiWorkerRunner 与离线捕获共用同一启动构造器的结构对照；
 * 5) 共享构造器的纯函数语义。本机未安装全局 pi 时真实捕获用例 skip。
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { PROTOCOL_APPEND_PROMPT } from "../plugins/pi-worker/src/protocol.ts";
import {
  DEFAULT_EXCLUDE_TOOLS,
  PiWorkerRunner,
  READONLY_APPEND_PROMPT,
  READONLY_EXCLUDE_TOOLS,
  WORKER_EXTENSION_PATH,
  buildWorkerAppendSystemPrompt,
  buildWorkerChildEnv,
  buildWorkerExcludeTools,
  buildWorkerLaunchArgs,
  resolvePiBinary,
  resolveWorkerExtensionArgs,
} from "../plugins/pi-worker/src/runner.ts";
import {
  PROMPT_CAPTURE_EXTENSION_PATH,
  PROMPT_CAPTURE_MODEL_ID,
  PROMPT_CAPTURE_OUT_ENV,
  PROMPT_CAPTURE_PROVIDER_ID,
  buildPromptCaptureOverrideArgs,
} from "../plugins/pi-worker/src/launch-spec.ts";
import { DEFAULT_CAPTURE_USER_PROMPT, buildCaptureLaunchPlan, capturePiPrompt, deriveCapturedSections, estimateTokens, resolveCaptureTempPaths, splitTopLevelPromptSections } from "../plugins/pi-worker/src/prompt-capture.ts";
import { TaskStore } from "../plugins/pi-worker/src/store.ts";
import { parseCliOptions, renderCapturedPiPrompt } from "../plugins/pi-worker/scripts/dump-prompt.ts";
import { DEFAULT_HEADLESS_EXCLUDED_SKILLS, resolveWorkerProfile } from "../plugins/pi-worker/src/profiles.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DUMP_SCRIPT = join(REPO_ROOT, "plugins", "pi-worker", "scripts", "dump-prompt.ts");
const PI_LOCKED_VERSION = JSON.parse(readFileSync(join(REPO_ROOT, "pi", "version.json"), "utf8")).version;
const REAL_CAPTURE_TIMEOUT_MS = 120000;
/** Pi harness 自身说明 / 内置 docs / 全局偏好（pi/GLOBAL.md）不得泄漏进 worker */
const FORBIDDEN_PROMPT_FRAGMENTS = [
  "You are a coding assistant running inside pi",
  "</docs>",
  "Git Commit 规范",
];
/** 交互式 / 直通 MCP / 子代理工具不得出现在无头 worker 顶层工具面 */
const FORBIDDEN_WORKER_TOOLS = [
  "bash_async",
  "bash_async_status",
  "ask_user_question",
  "ask_question",
  "tool_search",
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "read_mcp_resource",
  "contact_supervisor",
  "subagent",
  "subagents_enable",
];

function cleanEnv(overrides = {}) {
  const env = { ...process.env };
  for (const key of [
    "PI_SUBAGENT_CHILD",
    "PI_WORKER_DEPTH",
    "PI_WORKER_OUTCOME_FILE",
    "PI_WORKER_STEER_FILE",
    "PI_WORKER_AGY",
    "PI_SESSION_OWNER_ID",
    "PI_WORKER_DEFAULT_PROVIDER",
    "PI_WORKER_DEFAULT_MODEL",
    "PI_WORKER_DEFAULT_THINKING",
  ]) {
    delete env[key];
  }
  for (const key of Object.keys(env)) {
    if (key.startsWith("PI_WORKER_TIER_")) delete env[key];
  }
  return { ...env, ...overrides };
}

function resolveRealPiBinary() {
  try {
    return resolvePiBinary(cleanEnv());
  } catch {
    return undefined;
  }
}

const realPiBinary = resolveRealPiBinary();
const skipWithoutPi = realPiBinary ? false : "本机未安装全局 pi（@earendil-works/pi-coding-agent），跳过真实离线捕获回归";

function countDirEntries(dir) {
  try {
    return readdirSync(dir).length;
  } catch {
    return 0;
  }
}

function assertCaptureStatsConsistent(captured) {
  const { stats, systemPrompt, tools } = captured;
  assert.equal(stats.systemPromptChars, systemPrompt.length);
  assert.equal(stats.systemPromptBytes, Buffer.byteLength(systemPrompt, "utf8"));
  assert.equal(stats.estimatedSystemPromptTokens, estimateTokens(systemPrompt));
  assert.equal(stats.toolCount, tools.length);
  assert.deepEqual(stats.toolNames, tools.map((tool) => tool.name));
  assert.equal(stats.totalToolSchemaBytes, tools.reduce((sum, tool) => sum + tool.schemaBytes, 0));
  for (const tool of tools) {
    assert.equal(typeof tool.name, "string");
    assert.equal(typeof tool.description, "string");
    assert.equal(tool.schemaBytes, Buffer.byteLength(JSON.stringify(tool.parameters), "utf8"));
  }
  // 捕获覆盖参数固定位于共享 worker 启动参数之后
  const overlay = buildPromptCaptureOverrideArgs({ userPrompt: DEFAULT_CAPTURE_USER_PROMPT });
  assert.deepEqual(captured.args.slice(-overlay.length), overlay);
  assert.ok(captured.args.includes("--no-session"), "离线捕获必须以 --no-session 运行，不写 session");
  assert.ok(!captured.args.includes("--session-dir") && !captured.args.includes("--session-id"));
  assert.equal(captured.args[captured.args.indexOf("--provider") + 1], PROMPT_CAPTURE_PROVIDER_ID);
  assert.equal(captured.args[captured.args.indexOf("--model") + 1], PROMPT_CAPTURE_MODEL_ID);
  assert.ok(captured.args.includes("-e"), "应显式注入扩展");
}

test("worker（读写完整态）离线捕获：协议 prompt + 项目 AGENTS.md，无 harness/<docs>/GLOBAL 泄漏，工具面锁定", { skip: skipWithoutPi, timeout: REAL_CAPTURE_TIMEOUT_MS + 60000 }, async () => {
  const workerStateDirs = ["sessions", "tasks", "outcomes", "steers"]
    .map((name) => join(homedir(), ".pi", "agent", "pi-worker", name))
    .map(countDirEntries)
    .reduce((sum, count) => sum + count, 0);
  const tmpBefore = readdirSync(tmpdir()).filter((name) => name.startsWith("pi-worker-prompt-capture-")).length;

  const captured = await capturePiPrompt({
    mode: "worker",
    cwd: REPO_ROOT,
    includeMcp: true,
    timeoutMs: REAL_CAPTURE_TIMEOUT_MS,
    env: cleanEnv(),
    piBinary: realPiBinary,
  });

  assert.equal(captured.mode, "worker");
  assert.equal(captured.cwd, realpathSync(REPO_ROOT));
  assert.equal(captured.piVersion, PI_LOCKED_VERSION, "实际捕获的 Pi 版本应与 pi/version.json 锁定版本一致");
  assert.equal(captured.exitCode, 0);
  assert.ok(captured.durationMs > 0);

  const { systemPrompt, stats } = captured;
  assert.ok(systemPrompt.includes(PROTOCOL_APPEND_PROMPT), "应原样包含完整 worker 协议 prompt");
  assert.ok(systemPrompt.includes("# 项目维护规则"), "应包含本仓 AGENTS.md 标题");
  assert.ok(!systemPrompt.includes(READONLY_APPEND_PROMPT), "读写模式不应包含只读约束");
  for (const fragment of FORBIDDEN_PROMPT_FRAGMENTS) {
    assert.ok(!systemPrompt.includes(fragment), `worker prompt 不得泄漏: ${fragment}`);
  }

  const { toolNames } = stats;
  for (const expected of ["read", "bash", "edit", "write", "apply_patch", "codemode", "worker_finish", "worker_ask_parent", "worker_report_blocked", "compress"]) {
    assert.ok(toolNames.includes(expected), `worker 顶层工具缺少: ${expected}`);
  }
  for (const forbidden of FORBIDDEN_WORKER_TOOLS) {
    assert.ok(!toolNames.includes(forbidden), `worker 顶层工具不得出现: ${forbidden}`);
  }
  assert.ok(toolNames.every((name) => !name.startsWith("mcp__")), "worker 顶层不得出现 mcp__ 直通工具");
  assert.equal(new Set(toolNames).size, toolNames.length, "工具名不得重复");

  assertCaptureStatsConsistent(captured);

  // 不污染 ~/.pi/agent/pi-worker/ 与会话目录，临时目录在 finally 中彻底清理
  const workerStateDirsAfter = ["sessions", "tasks", "outcomes", "steers"]
    .map((name) => join(homedir(), ".pi", "agent", "pi-worker", name))
    .map(countDirEntries)
    .reduce((sum, count) => sum + count, 0);
  assert.equal(workerStateDirsAfter, workerStateDirs);
  const tmpAfter = readdirSync(tmpdir()).filter((name) => name.startsWith("pi-worker-prompt-capture-"));
  assert.equal(tmpAfter.length, tmpBefore, `残留临时目录: ${tmpAfter.join(", ")}`);
});

test("worker-readonly（只读完整态）离线捕获：只读约束 prompt，工具面严格锁死为 codemode + 控制面", { skip: skipWithoutPi, timeout: REAL_CAPTURE_TIMEOUT_MS + 60000 }, async () => {
  const captured = await capturePiPrompt({
    mode: "worker-readonly",
    cwd: REPO_ROOT,
    includeMcp: true,
    timeoutMs: REAL_CAPTURE_TIMEOUT_MS,
    env: cleanEnv(),
    piBinary: realPiBinary,
  });

  assert.equal(captured.mode, "worker-readonly");
  assert.equal(captured.piVersion, PI_LOCKED_VERSION);
  assert.equal(captured.exitCode, 0);
  const { systemPrompt } = captured;
  assert.ok(systemPrompt.includes(PROTOCOL_APPEND_PROMPT));
  assert.ok(systemPrompt.includes(READONLY_APPEND_PROMPT), "只读模式应包含 READONLY_APPEND_PROMPT 关键约束");
  assert.ok(systemPrompt.includes("# 项目维护规则"));
  for (const fragment of FORBIDDEN_PROMPT_FRAGMENTS) {
    assert.ok(!systemPrompt.includes(fragment), `worker-readonly prompt 不得泄漏: ${fragment}`);
  }

  assert.deepEqual(
    [...captured.stats.toolNames].sort(),
    ["codemode", "compress", "worker_ask_parent", "worker_finish", "worker_report_blocked"],
    "只读模式顶层工具面必须严格等于 codemode + 控制面工具",
  );
  assertCaptureStatsConsistent(captured);
  // 只读模式经 codemode-only 扩展 + 排除写工具实现，不得回退到 codemode-on
  const exts = captured.args.filter((_, index) => captured.args[index - 1] === "-e");
  assert.ok(exts.includes(join(REPO_ROOT, "plugins", "pi-worker", "src", "codemode-only-ext.ts")));
  assert.ok(!exts.includes(join(REPO_ROOT, "plugins", "pi-worker", "src", "codemode-on-ext.ts")));
});

test("CLI: dump-prompt.ts --mode worker-readonly --format json 端到端退出 0 且输出合法 JSON", { skip: skipWithoutPi, timeout: REAL_CAPTURE_TIMEOUT_MS + 60000 }, () => {
  const stdout = execFileSync(
    process.execPath,
    [DUMP_SCRIPT, "--mode", "worker-readonly", "--format", "json"],
    { cwd: REPO_ROOT, env: cleanEnv(), encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.mode, "worker-readonly");
  assert.equal(typeof parsed.systemPrompt, "string");
  assert.ok(parsed.systemPrompt.includes(READONLY_APPEND_PROMPT));
  assert.ok(Array.isArray(parsed.tools) && parsed.tools.every((tool) => typeof tool.name === "string" && typeof tool.schemaBytes === "number"));
  assert.equal(typeof parsed.stats.systemPromptChars, "number");
  assert.deepEqual(
    [...parsed.stats.toolNames].sort(),
    ["codemode", "compress", "worker_ask_parent", "worker_finish", "worker_report_blocked"],
  );
});

test("CLI: dump-prompt.ts --mode interactive 不再误报 profile / extraSkills 仅适用于 worker（交互式对照可用）", { skip: skipWithoutPi, timeout: REAL_CAPTURE_TIMEOUT_MS + 60000 }, () => {
  // 回归：parseCliOptions 未传 --extra-skill 时得到空数组，曾被误判为 worker 专属参数而必败
  const res = spawnSync(process.execPath, [DUMP_SCRIPT, "--mode", "interactive", "--format", "sections"], {
    cwd: REPO_ROOT, env: cleanEnv(), encoding: "utf8", timeout: REAL_CAPTURE_TIMEOUT_MS + 30000, maxBuffer: 64 * 1024 * 1024,
  });
  assert.doesNotMatch(res.stderr ?? "", /仅适用于 worker/);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /mode=interactive/);
  assert.match(res.stdout, /<tools>|tools/);
  // 显式 --profile 仍被互斥拒绝（运行期抛错 exit 1，非用法错误）
  const usage = spawnSync(process.execPath, [DUMP_SCRIPT, "--mode", "interactive", "--profile", "reviewer"], {
    cwd: REPO_ROOT, env: cleanEnv(), encoding: "utf8", timeout: 30000,
  });
  assert.equal(usage.status, 1);
  assert.match(usage.stderr, /仅适用于 worker/);
});

/** 模拟离线捕获 pi：记录 argv，并把最小合法捕获记录写到 PI_PROMPT_CAPTURE_OUT（不发任何模型请求） */
function createFakeCapturePi(dir) {
  const scriptPath = join(dir, "fake-capture-pi.mjs");
  writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from "node:fs";
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
appendFileSync(${JSON.stringify(join(dir, "capture-argv.jsonl"))}, JSON.stringify({ argv: process.argv.slice(2) }) + "\\n", "utf8");
writeFileSync(process.env.PI_PROMPT_CAPTURE_OUT, JSON.stringify({
  schemaVersion: 1, capturedAt: new Date().toISOString(), pid: process.pid, piVersion: "0.0.0-fake", cwd: process.cwd(),
  argv: process.argv.slice(2), model: { provider: "x", id: "y", api: "z" }, messageCount: 0, systemMessages: [],
  systemPrompt: "<skills>fake</skills>", tools: [],
}), { mode: 0o600 });
`,
    { mode: 0o755 },
  );
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

function createFakePiRecorder(dir, recordFile) {
  const scriptPath = join(dir, "fake-pi.mjs");
  writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from "node:fs";
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
appendFileSync(${JSON.stringify(recordFile)}, JSON.stringify({
  argv: process.argv.slice(2),
  stdin: Buffer.concat(chunks).toString("utf8"),
  cwd: process.cwd(),
  env: { ...process.env },
}) + "\\n", "utf8");
const outcomeFile = process.env.PI_WORKER_OUTCOME_FILE;
if (outcomeFile) {
  writeFileSync(outcomeFile, JSON.stringify({
    status: "done", summary: "fake-pi", question: null, options: [], verifiedCommands: [], stopReason: null, error: null,
  }), { mode: 0o600 });
}
`,
    { mode: 0o755 },
  );
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

function valuesAfter(argv, flag) {
  return argv.filter((_, index) => argv[index - 1] === flag);
}

function stripSessionArgs(argv) {
  const kept = [];
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--session-dir" || argv[index] === "--session-id") {
      index += 1;
      continue;
    }
    kept.push(argv[index]);
  }
  return kept;
}

/** 去掉离线捕获相对真实启动仅有的两项差异：--no-session 与末尾的捕获 provider 覆盖参数 */
function stripCaptureOverlay(argv) {
  const overlay = buildPromptCaptureOverrideArgs({ userPrompt: DEFAULT_CAPTURE_USER_PROMPT });
  assert.deepEqual(argv.slice(-overlay.length), overlay, "捕获覆盖参数必须位于共享 worker 启动参数之后");
  const head = argv.slice(0, -overlay.length);
  const noSessionIndex = head.indexOf("--no-session");
  assert.ok(noSessionIndex >= 0, "离线捕获应以 --no-session 代替会话定位参数");
  return [...head.slice(0, noSessionIndex), ...head.slice(noSessionIndex + 1)];
}

async function recordRealRunnerLaunch({ fakePi, recordFile, stateDir, env, projectDir, readOnly }) {
  const runner = new PiWorkerRunner({ store: new TaskStore(stateDir), piBinary: fakePi, env });
  const task = await runner.start({
    cwd: projectDir,
    prompt: "- 结构对照：离线捕获与真实 runner 启动参数必须同源",
    excludeTools: ["write"],
    readOnly,
    waitSeconds: 10,
  });
  assert.ok(["done", "failed"].includes(task.status), `任务应进入终态，实际 ${task.status}`);
  const lines = readFileSync(recordFile, "utf8").trim().split("\n").filter(Boolean);
  const last = JSON.parse(lines[lines.length - 1]);
  return { record: last, task };
}

test("结构对照：真实 PiWorkerRunner 与离线捕获共用同一启动构造器（参数/append-system-prompt/exclude-tools/-e 白名单/环境变量）", async () => {
  const baseDir = mkdtempSync(join(tmpdir(), "pi-worker-prompt-capture-spec-"));
  try {
    const projectDir = join(baseDir, "project");
    const nestedDir = join(projectDir, "pkg", "nested");
    mkdirSync(nestedDir, { recursive: true });
    writeFileSync(join(projectDir, "AGENTS.md"), "# Fake Project Rules\n\n- 结构对照用项目上下文\n");
    execFileSync("git", ["init", "-q"], { cwd: projectDir });
    const recordFile = join(baseDir, "launch-records.jsonl");
    const fakePi = createFakePiRecorder(baseDir, recordFile);
    const stateDir = join(baseDir, "state");
    // 显式带嵌套标记：验证离线捕获会先剥离再经 buildWorkerChildEnv 产出与真实顶层发起一致的 PI_WORKER_DEPTH=1
    const env = cleanEnv({ PI_WORKER_STATE_DIR: stateDir, PI_SUBAGENT_CHILD: "1", PI_WORKER_DEPTH: "3", PI_WORKER_OUTCOME_FILE: "/nonexistent/outcome.json", PI_WORKER_STEER_FILE: "/nonexistent/steer.jsonl" });

    for (const readOnly of [false, true]) {
      const { record: real } = await recordRealRunnerLaunch({ fakePi, recordFile, stateDir, env: cleanEnv({ PI_WORKER_STATE_DIR: stateDir }), projectDir, readOnly });
      const mode = readOnly ? "worker-readonly" : "worker";
      const plan = buildCaptureLaunchPlan({ mode, cwd: projectDir, env, piBinary: fakePi, extraExcludeTools: ["write"] }, resolveCaptureTempPaths(join(baseDir, "plan-tmp")));
      const captureArgs = plan.args;

      // 1) 除会话定位（--session-dir/--session-id ↔ --no-session）与捕获覆盖参数外，完整参数序列逐项一致
      assert.deepEqual(stripCaptureOverlay(captureArgs), stripSessionArgs(real.argv), `${mode}: argv 应与真实 runner 完全同源`);

      // 2) -e 白名单完全一致：最后一项固定 worker-ext.ts，捕获扩展只在其后追加
      const realExts = valuesAfter(real.argv, "-e");
      const captureExts = valuesAfter(captureArgs, "-e");
      assert.equal(realExts.at(-1), WORKER_EXTENSION_PATH);
      assert.equal(captureExts.at(-1), PROMPT_CAPTURE_EXTENSION_PATH);
      assert.deepEqual(captureExts.slice(0, -1), realExts);
      assert.ok(realExts.includes("builtin:mcp"), "完整态应加载 builtin:mcp");

      // 3) --append-system-prompt 完全一致：项目 AGENTS.md → worker 协议 prompt（只读追加只读约束）
      const realPrompts = valuesAfter(real.argv, "--append-system-prompt");
      const capturePrompts = valuesAfter(captureArgs, "--append-system-prompt");
      assert.deepEqual(capturePrompts, realPrompts);
      assert.deepEqual(realPrompts.slice(0, -1), [join(realpathSync(projectDir), "AGENTS.md")]);
      assert.equal(realPrompts.at(-1), buildWorkerAppendSystemPrompt({ readOnly }));
      assert.ok(realPrompts.at(-1).startsWith(PROTOCOL_APPEND_PROMPT));
      assert.equal(realPrompts.at(-1).includes(READONLY_APPEND_PROMPT), readOnly);

      // 4) --exclude-tools 完全一致（默认集 + 只读写工具 + 调用方额外排除）
      const expectedExclude = buildWorkerExcludeTools({ readOnly, extraExcludeTools: ["write"] }).join(",");
      assert.equal(real.argv[real.argv.indexOf("--exclude-tools") + 1], expectedExclude);
      assert.equal(captureArgs[captureArgs.indexOf("--exclude-tools") + 1], expectedExclude);
      assert.ok(expectedExclude.split(",").includes("write"));
      assert.equal(expectedExclude.split(",").includes("edit"), readOnly);

      // 5) 环境变量：只允许 outcome/steer/capture 三个文件路径不同，其余逐项一致
      const realEnv = real.env;
      const captureEnv = plan.env;
      assert.equal(realEnv.PI_SUBAGENT_CHILD, "1");
      assert.equal(captureEnv.PI_SUBAGENT_CHILD, "1");
      assert.equal(realEnv.PI_WORKER_DEPTH, "1", "真实 runner 从顶层发起时深度为 1");
      assert.equal(captureEnv.PI_WORKER_DEPTH, "1", "离线捕获必须剥离嵌套标记后仍为 1");
      assert.ok(realEnv.PI_WORKER_OUTCOME_FILE.startsWith(stateDir));
      assert.ok(captureEnv.PI_WORKER_OUTCOME_FILE.startsWith(join(baseDir, "plan-tmp")));
      assert.ok(realEnv.PI_WORKER_STEER_FILE.startsWith(stateDir));
      assert.ok(captureEnv.PI_WORKER_STEER_FILE.startsWith(join(baseDir, "plan-tmp")));
      assert.ok(captureEnv[PROMPT_CAPTURE_OUT_ENV].startsWith(join(baseDir, "plan-tmp")));
      assert.equal(realEnv[PROMPT_CAPTURE_OUT_ENV], undefined, "真实 worker 环境不得出现捕获输出变量");
      assert.equal(realEnv.PI_SESSION_OWNER_ID, undefined);
      const pathKeys = new Set(["PI_WORKER_OUTCOME_FILE", "PI_WORKER_STEER_FILE", PROMPT_CAPTURE_OUT_ENV]);
      const withoutPathKeys = (value) => Object.fromEntries(Object.entries(value).filter(([key]) => !pathKeys.has(key)));
      assert.deepEqual(withoutPathKeys(captureEnv), withoutPathKeys(realEnv));
    }
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test("共享构造器纯函数语义：noSession / includeMcp / excludeTools / append prompt / child env", () => {
  const base = buildWorkerLaunchArgs({
    cwd: tmpdir(),
    noSession: true,
    excludeTools: ["write", " edit ", "", 3],
  }, { repoRoot: REPO_ROOT });
  assert.ok(base.includes("--no-session"));
  assert.ok(!base.includes("--session-dir") && !base.includes("--session-id"));
  assert.equal(base[base.indexOf("--mode") + 1], "json");
  assert.ok(base.includes("--print"));
  assert.ok(base.includes("--no-extensions"));
  assert.ok(base.includes("--no-context-files"));
  assert.ok(base.includes("--no-prompt-templates"));
  assert.ok(!base.includes("--provider") && !base.includes("--model") && !base.includes("--thinking"));
  assert.equal(base[base.indexOf("--exclude-tools") + 1], buildWorkerExcludeTools({ extraExcludeTools: ["write", " edit ", "", 3] }).join(","));
  assert.deepEqual(buildWorkerExcludeTools({ extraExcludeTools: ["write", " edit ", "", 3] }), [...DEFAULT_EXCLUDE_TOOLS, "write", "edit"]);
  assert.deepEqual(buildWorkerExcludeTools({ readOnly: true }), [...DEFAULT_EXCLUDE_TOOLS, ...READONLY_EXCLUDE_TOOLS]);
  assert.deepEqual(buildWorkerExcludeTools({ readOnly: true, extraExcludeTools: ["bash", "edit"] }), [...DEFAULT_EXCLUDE_TOOLS, ...READONLY_EXCLUDE_TOOLS, "bash"]);
  assert.equal(base.at(-1), PROTOCOL_APPEND_PROMPT);
  assert.equal(base[base.length - 2], "--append-system-prompt");

  assert.throws(() => buildWorkerLaunchArgs({ cwd: tmpdir() }), /sessionDir 与 sessionId|noSession/);
  const withSession = buildWorkerLaunchArgs({ cwd: tmpdir(), sessionDir: "/tmp/s", sessionId: "task-1", provider: "p", model: "m", thinking: "high" });
  assert.deepEqual(withSession.slice(0, 9), ["--mode", "json", "--print", "--session-dir", "/tmp/s", "--session-id", "task-1", "--no-extensions", "-e"]);
  assert.ok(!withSession.includes("--no-session"));
  assert.deepEqual(withSession.slice(-6), ["--provider", "p", "--model", "m", "--thinking", "high"]);

  const readOnlyArgs = buildWorkerLaunchArgs({ cwd: tmpdir(), noSession: true, readOnly: true }, { repoRoot: REPO_ROOT });
  assert.equal(readOnlyArgs.at(-1), `${PROTOCOL_APPEND_PROMPT}\n${READONLY_APPEND_PROMPT}`);
  assert.ok(valuesAfter(readOnlyArgs, "-e").includes(join(REPO_ROOT, "plugins", "pi-worker", "src", "codemode-only-ext.ts")));

  // includeMcp: false 仅跳过 builtin:mcp（连同其前导 -e），其余扩展白名单与参数完全不变
  const withoutExt = (argv, ext) => {
    const kept = [];
    for (let index = 0; index < argv.length; index += 1) {
      if (argv[index] === "-e" && argv[index + 1] === ext) {
        index += 1;
        continue;
      }
      kept.push(argv[index]);
    }
    return kept;
  };
  const withoutMcp = buildWorkerLaunchArgs({ cwd: tmpdir(), noSession: true, includeMcp: false, excludeTools: ["write"] }, { repoRoot: REPO_ROOT });
  assert.ok(!withoutMcp.includes("builtin:mcp"));
  assert.deepEqual(withoutMcp, withoutExt(buildWorkerLaunchArgs({ cwd: tmpdir(), noSession: true, excludeTools: ["write"] }, { repoRoot: REPO_ROOT }), "builtin:mcp"));
  assert.deepEqual(
    resolveWorkerExtensionArgs(REPO_ROOT, [], { includeMcp: false }),
    withoutExt(resolveWorkerExtensionArgs(REPO_ROOT, []), "builtin:mcp"),
  );
  assert.equal(valuesAfter(resolveWorkerExtensionArgs(REPO_ROOT, []), "-e").filter((ext) => ext === "builtin:mcp").length, 1);

  const childEnv = buildWorkerChildEnv(
    { PATH: "/usr/bin", PI_WORKER_DEPTH: "2", PI_WORKER_STEER_FILE: "/parent/steer.jsonl", PI_SESSION_OWNER_ID: "owner", PI_WORKER_AGY: "1", NODE_OPTIONS: "--heapsnapshot-near-heap-limit=2 --diagnostic-dir=/tmp/d --max-old-space-size=4096" },
    { outcomeFile: "/tmp/outcome.json", steerFile: "/tmp/steer.jsonl" },
  );
  assert.equal(childEnv.PI_SUBAGENT_CHILD, "1");
  assert.equal(childEnv.PI_WORKER_DEPTH, "3");
  assert.equal(childEnv.PI_WORKER_OUTCOME_FILE, "/tmp/outcome.json");
  assert.equal(childEnv.PI_WORKER_STEER_FILE, "/tmp/steer.jsonl");
  assert.equal(childEnv.PI_SESSION_OWNER_ID, undefined);
  assert.equal(childEnv.PI_WORKER_AGY, undefined);
  assert.equal(childEnv.NODE_OPTIONS, "--max-old-space-size=4096");
  const noSteer = buildWorkerChildEnv({ PI_WORKER_DEPTH: "x", PI_WORKER_STEER_FILE: "/parent/steer.jsonl" }, { outcomeFile: "/tmp/outcome.json" });
  assert.equal(noSteer.PI_WORKER_DEPTH, "1");
  assert.equal(noSteer.PI_WORKER_STEER_FILE, undefined, "未提供 steerFile 时不得继承上层队列");
});

test("捕获结果派生：顶层标签分段、命名 sections 优先、token 估算与 Pi 内置一致", () => {
  const prompt = [
    "You are a helpful coding assistant.",
    "",
    "<tools>",
    "- read: Read file contents",
    "</tools>",
    "",
    "<addendum>",
    "# 项目维护规则",
    "<nested>",
    "<tools>not top-level</tools>",
    "</nested>",
    "</addendum>",
    "trailing text",
    "",
  ].join("\n");
  const sections = splitTopLevelPromptSections(prompt);
  assert.deepEqual(
    sections.map((section) => [section.name, section.origin]),
    [["preamble", "preamble"], ["tools", "tag"], ["addendum", "tag"]],
  );
  assert.equal(sections[1].text, "<tools>\n- read: Read file contents\n</tools>");
  assert.ok(sections[2].text.includes("<nested>") && sections[2].text.endsWith("trailing text"));
  for (const section of sections) {
    assert.equal(section.chars, section.text.length);
    assert.equal(section.bytes, Buffer.byteLength(section.text, "utf8"));
  }

  const named = deriveCapturedSections({
    systemPrompt: "<x>ignored when named sections exist</x>",
    systemMessages: [
      { index: 0, content: "", contentChars: 0, sections: [{ name: "a", text: "A1" }, { name: "b", text: "B" }], toolsAdded: [], toolsRemoved: [] },
      { index: 1, content: "", contentChars: 0, sections: [{ name: "a", text: "A2" }, { name: "b", text: null }], toolsAdded: [], toolsRemoved: [] },
    ],
  });
  assert.deepEqual(named.map((section) => [section.name, section.origin, section.text]), [["a", "pi-section", "A2"]]);
  assert.deepEqual(splitTopLevelPromptSections("no tags at all").map((section) => section.name), ["preamble"]);
  assert.deepEqual(splitTopLevelPromptSections(""), []);

  assert.equal(estimateTokens(""), 0);
  assert.equal(estimateTokens("abcd"), 1);
  assert.equal(estimateTokens("abcde"), 2);
  assert.equal(existsSync(PROMPT_CAPTURE_EXTENSION_PATH), true, "捕获扩展入口必须存在");
});

test("CLI 参数解析：默认 worker/text/含 MCP，--read-only 等价 worker-readonly，--no-mcp 关闭 MCP，--profile/--extra-skill", async () => {
  assert.deepEqual(parseCliOptions([]), { mode: "worker", cwd: undefined, format: "text", includeMcp: true, timeoutMs: undefined, save: undefined, profile: undefined, extraSkills: [] });
  assert.equal(parseCliOptions(["--read-only"]).mode, "worker-readonly");
  assert.equal(parseCliOptions(["--read-only", "--mode", "worker-readonly"]).mode, "worker-readonly");
  assert.deepEqual(
    parseCliOptions(["--mode", "interactive", "--no-mcp", "--format", "prompt", "--cwd", "/tmp/x", "--timeout-ms", "5000", "--save", "/tmp/y"]),
    { mode: "interactive", cwd: "/tmp/x", format: "prompt", includeMcp: false, timeoutMs: 5000, save: "/tmp/y", profile: undefined, extraSkills: [] },
  );
  // --profile 指定角色；--extra-skill 可重复，按出现顺序保留
  assert.deepEqual(
    parseCliOptions(["--profile", "reviewer", "--extra-skill", "writing-plans", "--extra-skill", "/abs/skill-dir", "--format", "sections"]),
    { mode: "worker", cwd: undefined, format: "sections", includeMcp: true, timeoutMs: undefined, save: undefined, profile: "reviewer", extraSkills: ["writing-plans", "/abs/skill-dir"] },
  );
  // 用法错误经子进程校验（usageError 会 process.exit，不能在测试进程内直接触发）
  const usage = (args) => spawnSync(process.execPath, [DUMP_SCRIPT, ...args], { encoding: "utf8" });
  assert.match(usage(["--profile"]).stderr, /--profile 缺少参数值/);
  assert.match(usage(["--profile", "", "--extra-skill", "x"]).stderr, /--profile 缺少参数值/);
  assert.match(usage(["--extra-skill", " "]).stderr, /--extra-skill 缺少参数值/);
  assert.match(usage(["--profile", "Bad Name"]).stderr, /profile 名非法/);
  assert.match(usage(["--profile", "reviewer", "--mode", "interactive"]).stderr, /仅适用于 worker/);
  // interactive 模式对齐 launcher.zsh：--print/--no-session + 交互式包 -e 注入；--no-mcp 关闭内置 MCP
  const plan = buildCaptureLaunchPlan(
    { mode: "interactive", cwd: REPO_ROOT, includeMcp: false, piBinary: "/nonexistent/pi", env: cleanEnv() },
    resolveCaptureTempPaths("/nonexistent/tmp"),
  );
  assert.deepEqual(plan.args.slice(0, 4), ["--print", "--mode", "json", "--no-session"]);
  assert.ok(plan.args.includes("--no-mcp"));
  const exts = valuesAfter(plan.args, "-e");
  assert.ok(exts.includes("npm:pi-subagents@0.90.0"), "应加载 pi/interactive-packages.json 的交互式包");
  assert.equal(exts.at(-1), PROMPT_CAPTURE_EXTENSION_PATH);
  assert.ok(!plan.args.includes("--no-extensions") && !plan.args.includes("--no-context-files"), "交互式对照不做 worker 白名单裁剪");
  assert.equal(plan.env.PI_SUBAGENT_CHILD, undefined, "交互式对照不叠加 worker 环境变量");
  assert.equal(plan.env[PROMPT_CAPTURE_OUT_ENV], "/nonexistent/tmp/capture.json");
  assert.throws(
    () => buildCaptureLaunchPlan({ mode: "interactive", profile: "reviewer", piBinary: "/nonexistent/pi", env: cleanEnv() }, resolveCaptureTempPaths("/nonexistent/tmp")),
    /仅适用于 worker/,
  );
  // interactive 的互斥仅针对显式 profile 与非空 extraSkills：空数组（CLI 未传 --extra-skill 时）不得误报
  const interactiveEmptyExtra = buildCaptureLaunchPlan(
    { mode: "interactive", extraSkills: [], piBinary: "/nonexistent/pi", env: cleanEnv() },
    resolveCaptureTempPaths("/nonexistent/tmp"),
  );
  assert.deepEqual(interactiveEmptyExtra.missingSkills, []);
  assert.equal(interactiveEmptyExtra.profile, "");
  assert.throws(
    () => buildCaptureLaunchPlan({ mode: "interactive", extraSkills: ["writing-plans"], piBinary: "/nonexistent/pi", env: cleanEnv() }, resolveCaptureTempPaths("/nonexistent/tmp")),
    /仅适用于 worker/,
  );
  await assert.rejects(capturePiPrompt({ timeoutMs: 0 }), /timeoutMs 必须是正数/);
  await assert.rejects(capturePiPrompt({ mode: "bogus" }), /mode 必须是/);
  // 未知 profile 必须在启动 pi 之前报错（不依赖本机是否安装 pi）
  const stateDir = mkdtempSync(join(tmpdir(), "pi-worker-capture-state-"));
  try {
    await assert.rejects(
      capturePiPrompt({ mode: "worker", profile: "no-such-profile", piBinary: "/nonexistent/pi", env: cleanEnv({ PI_WORKER_STATE_DIR: stateDir }) }),
      /未知 profile "no-such-profile"/,
    );
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

/** profile 贯通的隔离沙箱：伪造 HOME / agentDir / pluginsHome / repoRoot，使技能计划完全确定 */
function makeCaptureProfileSandbox(prefix) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  const homeDir = join(base, "home");
  const agentDir = join(homeDir, ".pi", "agent");
  const pluginsHome = join(homeDir, ".agents", "plugins");
  const repoRoot = join(base, "repo");
  for (const dir of [agentDir, pluginsHome, join(repoRoot, ".git")]) mkdirSync(dir, { recursive: true });
  const writeSkill = (dir, name = basename(dir)) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: test skill ${name}\n---\n\n# ${name}\n`, "utf8");
  };
  writeSkill(join(homeDir, ".agents", "skills", "alpha"));
  writeSkill(join(homeDir, ".agents", "skills", "orchestrator"), "pi-worker");
  writeSkill(join(homeDir, ".agents", "role-skills", "solo"));
  writeSkill(join(pluginsHome, "pa", "skills", "beta"));
  writeSkill(join(repoRoot, "skills", "epsilon"));
  writeSkill(join(repoRoot, "skills", "writing-plans"));
  writeSkill(join(repoRoot, "plugins", "code-review", "skills", "code-review"));
  writeSkill(join(repoRoot, ".agents", "skills", "proj-a"));
  const cwd = join(repoRoot, "pkg");
  mkdirSync(cwd);
  const stateDir = join(base, "state");
  const env = cleanEnv({ HOME: homeDir, PI_CODING_AGENT_DIR: agentDir, AGENT_PLUGINS_HOME: pluginsHome, PI_WORKER_STATE_DIR: stateDir });
  return { base, homeDir, agentDir, pluginsHome, repoRoot, cwd, stateDir, env, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

const skillNamesFromArgv = (argv) => valuesAfter(argv, "--skill").map((p) => basename(dirname(p))).sort();
/** 从 systemPrompt 的 <available_skills> 块提取技能名 */
const skillNamesFromPrompt = (systemPrompt) => {
  const block = systemPrompt.match(/<available_skills>([\s\S]*?)<\/available_skills>/)?.[1] ?? "";
  return [...block.matchAll(/<name>([^<]+)<\/name>/g)].map((m) => m[1]);
};

test("共享构造器 profile 语义：--no-skills/--skill/AGENT_PLUGINS_*/MCP 白名单/append prompt，未传 profile 时保持原生发现", () => {
  const sb = makeCaptureProfileSandbox("pi-worker-capture-profile-unit-");
  try {
    const planOptions = { repoRoot: sb.repoRoot, homeDir: sb.homeDir, agentDir: sb.agentDir, pluginsHome: sb.pluginsHome, settingsPath: join(sb.agentDir, "settings.json"), env: sb.env };
    const reviewer = resolveWorkerProfile("reviewer");
    const coding = resolveWorkerProfile("coding");
    const full = resolveWorkerProfile("full");

    // reviewer：白名单角色 → --no-skills + 仅 code-review 与项目技能；append prompt 追加角色说明
    // readOnly 由调用方按 profile.defaultReadOnly 决定（runner / capture 同样如此）
    const reviewerArgs = buildWorkerLaunchArgs({ cwd: sb.cwd, noSession: true, readOnly: reviewer.defaultReadOnly, profile: reviewer }, planOptions);
    assert.ok(reviewerArgs.includes("--no-skills"));
    assert.deepEqual(skillNamesFromArgv(reviewerArgs), ["code-review", "proj-a"]);
    assert.ok(reviewerArgs.includes("builtin:mcp"), "白名单非空时仍需 builtin:mcp 承载被允许的插件 MCP");
    assert.equal(reviewerArgs.at(-1), `${PROTOCOL_APPEND_PROMPT}\n${READONLY_APPEND_PROMPT}\n${reviewer.appendPrompt ?? ""}`.trimEnd());
    assert.ok(valuesAfter(reviewerArgs, "-e").includes(join(REPO_ROOT, "plugins", "pi-worker", "src", "codemode-only-ext.ts")));

    // coding：denylist 角色 → --no-skills + 剔除无头禁用技能，保留 builtin:mcp
    // （code-review 仅在仓内 plugins/、未安装到 AGENT_PLUGINS_HOME：denylist 不自动枚举未安装的仓内插件技能）
    const codingArgs = buildWorkerLaunchArgs({ cwd: sb.cwd, noSession: true, profile: coding }, planOptions);
    assert.deepEqual(skillNamesFromArgv(codingArgs), ["alpha", "beta", "epsilon", "proj-a", "writing-plans"]);
    assert.ok(valuesAfter(codingArgs, "-e").includes("builtin:mcp"));
    assert.ok(!codingArgs.at(-1).includes(READONLY_APPEND_PROMPT), "coding 默认非只读");

    // extraSkills：白名单角色按需追加，缺失项不影响启动
    const extraArgs = buildWorkerLaunchArgs({ cwd: sb.cwd, noSession: true, readOnly: true, profile: reviewer, extraSkills: ["writing-plans", "ghost"] }, planOptions);
    assert.deepEqual(skillNamesFromArgv(extraArgs), ["code-review", "proj-a", "writing-plans"]);

    // full：不过滤、保留原生发现；extraSkills 仍经 --skill 追加
    const fullArgs = buildWorkerLaunchArgs({ cwd: sb.cwd, noSession: true, profile: full }, planOptions);
    assert.ok(!fullArgs.includes("--no-skills") && !fullArgs.includes("--skill"));
    const fullExtraArgs = buildWorkerLaunchArgs({ cwd: sb.cwd, noSession: true, profile: full, extraSkills: ["solo"] }, planOptions);
    assert.ok(!fullExtraArgs.includes("--no-skills"));
    assert.deepEqual(skillNamesFromArgv(fullExtraArgs), ["solo"]);

    // 未传 profile：与旧行为完全一致（不做任何技能过滤）
    const legacyArgs = buildWorkerLaunchArgs({ cwd: sb.cwd, noSession: true }, planOptions);
    assert.ok(!legacyArgs.includes("--no-skills") && !legacyArgs.includes("--skill"));

    // 自定义角色 mcpServers: [] → 强制 includeMcp=false（连同前导 -e 一并省略）
    const noMcpProfile = resolveWorkerProfile("isolated", { isolated: { description: "x", skills: ["alpha"], mcpServers: [] } });
    const noMcpArgs = buildWorkerLaunchArgs({ cwd: sb.cwd, noSession: true, includeMcp: true, profile: noMcpProfile }, planOptions);
    assert.ok(!noMcpArgs.includes("builtin:mcp") && noMcpArgs.includes("-e"));

    // 子进程环境变量：过滤变量按 profile 写入或删除（绝不继承宿主）
    const envBase = { PATH: "/usr/bin", AGENT_PLUGINS_DISABLE_SKILLS: "1", AGENT_PLUGINS_MCP_ALLOWLIST: '["host__mcp"]' };
    const reviewerEnv = buildWorkerChildEnv(envBase, { outcomeFile: "/tmp/o.json", profile: reviewer });
    assert.equal(reviewerEnv.AGENT_PLUGINS_DISABLE_SKILLS, "1");
    assert.equal(reviewerEnv.AGENT_PLUGINS_MCP_ALLOWLIST, JSON.stringify(["code-review__code-review"]));
    const codingEnv = buildWorkerChildEnv(envBase, { outcomeFile: "/tmp/o.json", profile: coding });
    assert.equal(codingEnv.AGENT_PLUGINS_DISABLE_SKILLS, "1");
    assert.equal(codingEnv.AGENT_PLUGINS_MCP_ALLOWLIST, undefined, "mcpServers: all 必须删除继承的白名单");
    const fullEnv = buildWorkerChildEnv(envBase, { outcomeFile: "/tmp/o.json", profile: full });
    assert.equal(fullEnv.AGENT_PLUGINS_DISABLE_SKILLS, undefined);
    assert.equal(fullEnv.AGENT_PLUGINS_MCP_ALLOWLIST, undefined);
    const legacyEnv = buildWorkerChildEnv(envBase, { outcomeFile: "/tmp/o.json" });
    assert.equal(legacyEnv.AGENT_PLUGINS_DISABLE_SKILLS, undefined);
    assert.equal(legacyEnv.AGENT_PLUGINS_MCP_ALLOWLIST, undefined);
    assert.equal(envBase.AGENT_PLUGINS_DISABLE_SKILLS, "1", "不得改动传入的基础环境对象");
    const noMcpEnv = buildWorkerChildEnv(envBase, { outcomeFile: "/tmp/o.json", profile: noMcpProfile });
    assert.equal(noMcpEnv.AGENT_PLUGINS_MCP_ALLOWLIST, "[]");
  } finally {
    sb.cleanup();
  }
});

test("结构对照：profile 经同一构造器产出 --no-skills/--skill/AGENT_PLUGINS_*，真实 PiWorkerRunner 与离线捕获逐项一致", async () => {
  const sb = makeCaptureProfileSandbox("pi-worker-capture-profile-parity-");
  try {
    const recordFile = join(sb.base, "launch.jsonl");
    const fakePi = createFakePiRecorder(sb.base, recordFile);
    for (const profile of ["coding", "reviewer", "full"]) {
      const runner = new PiWorkerRunner({ store: new TaskStore(sb.stateDir), piBinary: fakePi, repoRoot: sb.repoRoot, env: sb.env });
      const task = await runner.start({ cwd: sb.cwd, prompt: `对照 ${profile}`, profile, extraSkills: profile === "reviewer" ? ["solo"] : undefined, waitSeconds: 5 });
      assert.equal(task.status, "done", `${profile} 应正常跑完`);
      const real = readFileSync(recordFile, "utf8").trim().split("\n").map((l) => JSON.parse(l)).at(-1);

      const plan = buildCaptureLaunchPlan(
        { mode: task.readOnly ? "worker-readonly" : "worker", cwd: sb.cwd, env: sb.env, piBinary: fakePi, repoRoot: sb.repoRoot, profile, extraSkills: profile === "reviewer" ? ["solo"] : undefined },
        resolveCaptureTempPaths(join(sb.base, `plan-tmp-${profile}`)),
      );
      assert.deepEqual(stripCaptureOverlay(plan.args), stripSessionArgs(real.argv), `${profile}：参数必须与 runner 完全同源`);
      for (const key of ["AGENT_PLUGINS_DISABLE_SKILLS", "AGENT_PLUGINS_MCP_ALLOWLIST", "PI_SUBAGENT_CHILD", "PI_WORKER_DEPTH"]) {
        assert.equal(plan.env[key], real.env[key], `${profile}：${key} 必须一致`);
      }
      assert.ok(real.argv.includes("--no-skills") === (profile !== "full"));
      assert.equal(real.env.AGENT_PLUGINS_DISABLE_SKILLS, profile === "full" ? undefined : "1");
    }
  } finally {
    sb.cleanup();
  }
});

test("渲染：摘要头输出当前 profile 与显式技能数；缺失技能非空时打印 missingSkills，为空时不打印", () => {
  const captured = {
    mode: "worker", profile: "reviewer", cwd: "/tmp/x", durationMs: 1, args: ["--no-skills", "--skill", "/a/SKILL.md"], piVersion: "0.0.0", exitCode: 0,
    systemPrompt: "", sections: [], systemMessages: [], tools: [], missingSkills: [],
    stats: { systemPromptChars: 0, systemPromptBytes: 0, estimatedSystemPromptTokens: 0, toolCount: 0, toolNames: [], totalToolSchemaBytes: 0, estimatedToolsTokens: 0, skillCount: 1 },
  };
  const text = renderCapturedPiPrompt(captured, "text");
  assert.match(text, /profile\s*:\s*reviewer/);
  assert.match(text, /显式技能\s*:\s*1/);
  assert.doesNotMatch(text, /missingSkills/, "无缺失时不打印");
  assert.equal(JSON.parse(renderCapturedPiPrompt(captured, "json")).profile, "reviewer");
  // 非空 missingSkills：text / sections / tools / json 四种格式均透出，prompt 保持纯净
  const withMissing = { ...captured, missingSkills: ["ghost-skill", "another-ghost"] };
  for (const format of ["text", "sections", "tools"]) {
    const rendered = renderCapturedPiPrompt(withMissing, format);
    assert.match(rendered, /missingSkills\s*:\s*ghost-skill, another-ghost/, `${format} 格式应打印 missingSkills`);
  }
  assert.deepEqual(JSON.parse(renderCapturedPiPrompt(withMissing, "json")).missingSkills, ["ghost-skill", "another-ghost"]);
  assert.equal(renderCapturedPiPrompt(withMissing, "prompt").trim(), "", "prompt 格式不得混入摘要信息");
  // 历史捕获结果无 missingSkills 字段时渲染不报错
  const legacy = { ...captured };
  delete legacy.missingSkills;
  assert.doesNotMatch(renderCapturedPiPrompt(legacy, "text"), /missingSkills/);
});

test("missingSkills 透出：CaptureLaunchPlan / CapturedPiPrompt 记录解析不到的技能，CLI 摘要打印 missingSkills，缺失项不影响其余技能注入", async () => {
  const sb = makeCaptureProfileSandbox("pi-worker-capture-missing-");
  try {
    const fakePi = createFakeCapturePi(sb.base);
    const captureOptions = { mode: "worker", cwd: sb.cwd, env: sb.env, piBinary: fakePi, repoRoot: sb.repoRoot, profile: "reviewer" };

    // 计划阶段即可见（不启动进程）
    const plan = buildCaptureLaunchPlan(
      { ...captureOptions, extraSkills: ["ghost", "writing-plans", "./no-such-dir"] },
      resolveCaptureTempPaths(join(sb.base, "plan-tmp")),
    );
    assert.deepEqual(plan.missingSkills, ["ghost", "./no-such-dir"]);

    const captured = await capturePiPrompt({ ...captureOptions, extraSkills: ["ghost", "writing-plans", "./no-such-dir"] });
    assert.deepEqual(captured.missingSkills, ["ghost", "./no-such-dir"], "缺失技能不再被静默丢弃");
    assert.deepEqual(skillNamesFromArgv(captured.args), ["code-review", "proj-a", "writing-plans"], "已找到的技能仍全部注入");
    assert.equal(captured.stats.skillCount, 3);
    assert.match(renderCapturedPiPrompt(captured, "text"), /missingSkills\s*:\s*ghost, \.\/no-such-dir/);

    // 无缺失时为空数组；interactive 对照恒为空
    const clean = await capturePiPrompt(captureOptions);
    assert.deepEqual(clean.missingSkills, []);
    assert.doesNotMatch(renderCapturedPiPrompt(clean, "text"), /missingSkills/);
    const interactive = buildCaptureLaunchPlan(
      { mode: "interactive", cwd: sb.cwd, env: sb.env, piBinary: fakePi, repoRoot: sb.repoRoot },
      resolveCaptureTempPaths(join(sb.base, "plan-tmp")),
    );
    assert.deepEqual(interactive.missingSkills, []);
  } finally {
    sb.cleanup();
  }
});

test("真实离线捕获：profile reviewer 收窄为 code-review + 项目技能且工具面只读锁定；coding 保留常规技能并剔除无头禁用编排技能", { skip: skipWithoutPi, timeout: REAL_CAPTURE_TIMEOUT_MS * 2 + 120000 }, async () => {
  const env = cleanEnv();
  const reviewer = await capturePiPrompt({ mode: "worker", cwd: REPO_ROOT, includeMcp: true, profile: "reviewer", env });
  const coding = await capturePiPrompt({ mode: "worker", cwd: REPO_ROOT, includeMcp: true, profile: "coding", env });
  for (const captured of [reviewer, coding]) {
    assertCaptureStatsConsistent(captured);
    assert.ok(captured.args.includes("--no-skills"));
    const names = skillNamesFromPrompt(captured.systemPrompt);
    assert.equal(new Set(names).size, names.length, "systemPrompt 中技能名不得重复");
    assert.equal(names.length, captured.stats.skillCount, "systemPrompt 技能数应等于 --skill 数（realpath 去重后）");
  }

  assert.equal(reviewer.profile, "reviewer");
  assert.equal(coding.profile, "coding");
  const reviewerSkills = skillNamesFromPrompt(reviewer.systemPrompt);
  const codingSkills = skillNamesFromPrompt(coding.systemPrompt);
  for (const expected of ["code-review", "pi-docs", "pi-manage-provider", "cliproxyapi-manage-models"]) {
    assert.ok(reviewerSkills.includes(expected), `reviewer 应加载 ${expected}`);
    assert.ok(codingSkills.includes(expected), `coding 应加载 ${expected}`);
  }
  for (const forbidden of ["playwright", "home-connect", "comfyui", "comfyui-download", "deepseek-search", "writing-plans", "writing-skills"]) {
    assert.ok(!reviewerSkills.includes(forbidden), `reviewer 不得加载 ${forbidden}`);
    assert.ok(codingSkills.includes(forbidden), `coding 应保留常规技能 ${forbidden}`);
  }
  for (const forbidden of DEFAULT_HEADLESS_EXCLUDED_SKILLS) {
    assert.ok(!codingSkills.includes(forbidden), `coding 必须剔除无头禁用技能 ${forbidden}`);
  }
  assert.equal(reviewerSkills.length, 4);
  assert.ok(reviewerSkills.length < codingSkills.length);
  assert.ok(reviewer.stats.systemPromptChars < coding.stats.systemPromptChars, `reviewer systemPrompt 应更短：${reviewer.stats.systemPromptChars} < ${coding.stats.systemPromptChars}`);

  // reviewer 默认只读：工具面严格锁死为 codemode + 控制面，且 codemode 仅暴露 code-review 命名空间
  assert.ok(reviewer.stats.toolNames.includes("codemode"));
  assert.deepEqual(
    [...reviewer.stats.toolNames].sort(),
    ["codemode", "compress", "worker_ask_parent", "worker_finish", "worker_report_blocked"],
    "reviewer 默认只读：顶层工具面必须严格等于 codemode + 控制面工具",
  );
  assert.ok(reviewer.systemPrompt.includes(READONLY_APPEND_PROMPT));
  assert.ok(reviewer.args.filter((_, index) => reviewer.args[index - 1] === "-e").includes(join(REPO_ROOT, "plugins", "pi-worker", "src", "codemode-only-ext.ts")));
  // 插件 MCP 命名空间出现在 systemPrompt 的 <codemode> 段：reviewer 仅暴露 code-review
  const codemodeSection = (captured) => captured.systemPrompt.match(/<codemode>[\s\S]*?<\/codemode>/)?.[0] ?? "";
  assert.match(codemodeSection(reviewer), /mcp__code_review__code_review/);
  assert.doesNotMatch(codemodeSection(reviewer), /mcp__home_connect__|mcp__playwright__|mcp__deepseek_search__/);
  assert.match(reviewer.systemPrompt, /READONLY|只读/);
  // coding 默认非只读：保留 write 等常规工具，codemode 暴露全部插件 MCP 命名空间
  assert.ok(coding.stats.toolNames.includes("write"));
  for (const ns of ["mcp__code_review__code_review", "mcp__deepseek_search__deepseek_search", "mcp__home_connect__home", "mcp__playwright__playwright"]) {
    assert.ok(codemodeSection(coding).includes(ns), `coding 应保留 ${ns}`);
  }
});
