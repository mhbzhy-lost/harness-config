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
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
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
import { parseCliOptions } from "../plugins/pi-worker/scripts/dump-prompt.ts";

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
  assert.deepEqual(
    [...toolNames].sort(),
    ["apply_patch", "codemode", "compress", "edit", "worker_ask_parent", "worker_finish", "worker_report_blocked", "write"],
    "读写模式顶层工具面必须严格等于 codemode + 写工具 + 控制面工具（read/bash 等收口进 codemode）",
  );
  assert.ok(systemPrompt.includes("### `read`"), "读写模式 codemode 提示段应完整内联被隐藏的 read 声明");
  assert.ok(systemPrompt.includes("### `bash`"), "读写模式 codemode 提示段应完整内联被隐藏的 bash 声明");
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

test("CLI 参数解析：默认 worker/text/含 MCP，--read-only 等价 worker-readonly，--no-mcp 关闭 MCP", async () => {
  assert.deepEqual(parseCliOptions([]), { mode: "worker", cwd: undefined, format: "text", includeMcp: true, timeoutMs: undefined, save: undefined });
  assert.equal(parseCliOptions(["--read-only"]).mode, "worker-readonly");
  assert.equal(parseCliOptions(["--read-only", "--mode", "worker-readonly"]).mode, "worker-readonly");
  assert.deepEqual(
    parseCliOptions(["--mode", "interactive", "--no-mcp", "--format", "prompt", "--cwd", "/tmp/x", "--timeout-ms", "5000", "--save", "/tmp/y"]),
    { mode: "interactive", cwd: "/tmp/x", format: "prompt", includeMcp: false, timeoutMs: 5000, save: "/tmp/y" },
  );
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
  await assert.rejects(capturePiPrompt({ timeoutMs: 0 }), /timeoutMs 必须是正数/);
  await assert.rejects(capturePiPrompt({ mode: "bogus" }), /mode 必须是/);
});
