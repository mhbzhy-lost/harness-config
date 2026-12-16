import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import {
  PROTOCOL_APPEND_PROMPT,
  appendSteerEntry,
  getSteerCursorPath,
  readSteerCursor,
  readSteerEntries,
  readSteerEntriesFromOffset,
  writeSteerCursor,
} from "../plugins/pi-worker/src/protocol.ts";
import { readFormattedEventsDelta } from "../plugins/pi-worker/src/stream.ts";
import {
  DEFAULT_EXCLUDE_TOOLS,
  MAX_TITLE_CHARS,
  PiWorkerRunner,
  READONLY_EXCLUDE_TOOLS,
  CODEMODE_ON_EXTENSION_PATH,
  CODEMODE_ONLY_EXTENSION_PATH,
  READONLY_APPEND_PROMPT,
  WORKER_BUILTIN_EXTENSIONS,
  WORKER_EXTENSION_PATH,
  WORKER_MANAGED_EXTENSIONS,
  discoverProjectContextFiles,
  extractTitleFromPrompt,
  resolvePiBinary,
  resolveWorkerExtensionArgs,
  sanitizeStoredPrompt,
  sanitizeTaskTitle,
} from "../plugins/pi-worker/src/runner.ts";
import { TaskStore } from "../plugins/pi-worker/src/store.ts";

function cleanEnv(overrides = {}) {
  const env = { ...process.env };
  delete env.PI_SUBAGENT_CHILD;
  delete env.PI_WORKER_DEPTH;
  delete env.PI_WORKER_AGY;
  delete env.PI_WORKER_DEFAULT_PROVIDER;
  delete env.PI_WORKER_DEFAULT_MODEL;
  delete env.PI_WORKER_DEFAULT_THINKING;
  for (const key of Object.keys(env)) {
    if (key.startsWith("PI_WORKER_TIER_")) delete env[key];
  }
  return { ...env, ...overrides };
}

function createFakePi(dir, recordFile) {
  const scriptPath = join(dir, "fake-pi.mjs");
  const script = `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const argv = process.argv.slice(2);
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const stdinText = Buffer.concat(chunks).toString("utf8");

const record = {
  argv,
  stdin: stdinText,
  cwd: process.cwd(),
  env: {
    PI_SUBAGENT_CHILD: process.env.PI_SUBAGENT_CHILD ?? null,
    PI_WORKER_DEPTH: process.env.PI_WORKER_DEPTH ?? null,
    PI_WORKER_OUTCOME_FILE: process.env.PI_WORKER_OUTCOME_FILE ?? null,
    PI_WORKER_STEER_FILE: process.env.PI_WORKER_STEER_FILE ?? null,
    PI_SESSION_OWNER_ID: process.env.PI_SESSION_OWNER_ID ?? null,
    PI_WORKER_AGY: process.env.PI_WORKER_AGY ?? null,
  },
};
appendFileSync(${JSON.stringify(recordFile)}, JSON.stringify(record) + "\\n", "utf8");

const mode = process.env.FAKE_PI_SCENARIO || "two-round";

if (mode === "steer-e2e") {
  // 模拟长工具执行中消费 steer 队列：轮到 steer 后 echo 其正文并写 done 终态
  process.stdout.write(JSON.stringify({ type: "tool_execution_start", toolCallId: "s-1", toolName: "bash", args: { command: "long build" } }) + "\\n");
  const steerFile = process.env.PI_WORKER_STEER_FILE;
  const deadline = Date.now() + 15000;
  const timer = setInterval(() => {
    let entries = [];
    try {
      entries = readFileSync(steerFile, "utf8").trim().split("\\n").filter(Boolean).map((l) => JSON.parse(l));
    } catch { /* 队列尚未创建 */ }
    if (entries.length > 0) {
      clearInterval(timer);
      const msg = entries[0].message;
      process.stdout.write(JSON.stringify({ type: "queue_update", steering: [msg], followUp: [] }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "user", content: [{ type: "text", text: msg }] } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "tool_execution_end", toolCallId: "s-1", toolName: "bash", isError: false }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "turn_end" }) + "\\n");
      process.stdout.write(JSON.stringify({
        type: "message_end",
        message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "已按插话执行: " + msg }] },
      }) + "\\n");
      writeFileSync(process.env.PI_WORKER_OUTCOME_FILE, JSON.stringify({
        status: "done",
        summary: "已按插话执行: " + msg,
        question: null,
        options: [],
        verifiedCommands: [],
        stopReason: null,
        error: null,
      }), { mode: 0o600 });
      process.exit(0);
    }
    if (Date.now() > deadline) {
      clearInterval(timer);
      process.stderr.write("steer-e2e timeout: no steer entry consumed\\n");
      process.exit(2);
    }
  }, 50);
} else if (mode === "sleep") {
  process.stdout.write("[startup] noisy line\\n");
  process.stdout.write(JSON.stringify({ type: "tool_execution_start", toolName: "bash" }) + "\\n");
  setInterval(() => {}, 1000);
} else if (mode === "fail-then-succeed") {
  const lines = readFileSync(${JSON.stringify(recordFile)}, "utf8").trim().split("\\n");
  if (lines.length === 1) {
    process.stdout.write(JSON.stringify({
      type: "message_end",
      message: { role: "assistant", stopReason: "error", errorMessage: "503 transient", content: [] },
    }) + "\\n");
    process.exit(0);
  }
  writeFileSync(process.env.PI_WORKER_OUTCOME_FILE, JSON.stringify({
    status: "done",
    summary: "重试后成功",
    question: null,
    options: [],
    verifiedCommands: ["node --test"],
    stopReason: null,
    error: null,
  }), { mode: 0o600 });
  process.exit(0);
} else if (mode === "sleep-then-resume") {
  if (stdinText.includes("sleep first")) {
    setInterval(() => {}, 1000);
  } else {
    writeFileSync(process.env.PI_WORKER_OUTCOME_FILE, JSON.stringify({
      status: "done",
      summary: "取消后续跑完成",
      question: null,
      options: [],
      verifiedCommands: [],
      stopReason: null,
      error: null,
    }), { mode: 0o600 });
    process.exit(0);
  }
} else if (mode === "error-exit-zero") {
  process.stdout.write(JSON.stringify({
    type: "message_end",
    message: { role: "assistant", stopReason: "error", errorMessage: "429 Too Many Requests", content: [] },
  }) + "\\n");
  process.exit(0);
} else if (mode === "two-round") {
  const lines = readFileSync(${JSON.stringify(recordFile)}, "utf8").trim().split("\\n");
  const round = lines.length;
  process.stdout.write("[antigravity] non-json startup noise\\n");
  process.stdout.write(JSON.stringify({ type: "session", id: argv[argv.indexOf("--session-id") + 1], cwd: process.cwd() }) + "\\n");
  if (round === 1) {
    process.stdout.write(JSON.stringify({
      type: "tool_execution_start",
      toolCallId: "b-r1-1",
      toolName: "bash",
      args: { command: "git status --short" },
    }) + "\\n");
    process.stdout.write(JSON.stringify({
      type: "tool_execution_end",
      toolCallId: "b-r1-1",
      toolName: "bash",
      isError: false,
      result: { content: [{ type: "text", text: "M src/index.ts" }] },
    }) + "\\n");
  } else {
    process.stdout.write(JSON.stringify({
      type: "tool_execution_start",
      toolCallId: "b-r2-1",
      toolName: "bash",
      args: { command: "node --test" },
    }) + "\\n");
    process.stdout.write(JSON.stringify({
      type: "tool_execution_end",
      toolCallId: "b-r2-1",
      toolName: "bash",
      isError: false,
      result: { content: [{ type: "text", text: "ok 1" }] },
    }) + "\\n");
    process.stdout.write(JSON.stringify({
      type: "tool_execution_start",
      toolCallId: "b-r2-2",
      toolName: "bash",
      args: { command: "npm run lint" },
    }) + "\\n");
    process.stdout.write(JSON.stringify({
      type: "tool_execution_end",
      toolCallId: "b-r2-2",
      toolName: "bash",
      isError: true,
      result: { content: [{ type: "text", text: "lint failed" }] },
    }) + "\\n");
  }
  process.stdout.write(JSON.stringify({ type: "turn_end" }) + "\\n");
  if (round === 1) {
    writeFileSync(process.env.PI_WORKER_OUTCOME_FILE, JSON.stringify({
      status: "needs_input",
      summary: "已完成前期检查",
      question: "选方案 A 还是 B？",
      options: ["A", "B"],
      verifiedCommands: [],
      stopReason: null,
      error: null,
    }), { mode: 0o600 });
    process.stdout.write(JSON.stringify({
      type: "message_end",
      message: { role: "assistant", stopReason: "aborted", content: [] },
    }) + "\\n");
  } else {
    writeFileSync(process.env.PI_WORKER_OUTCOME_FILE, JSON.stringify({
      status: "done",
      summary: "已按方案 A 实施并验收通过",
      question: null,
      options: [],
      verifiedCommands: ["node --test"],
      stopReason: null,
      error: null,
    }), { mode: 0o600 });
    process.stdout.write(JSON.stringify({
      type: "message_end",
      message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] },
    }) + "\\n");
  }
  process.exit(0);
}
`;
  writeFileSync(scriptPath, script, { mode: 0o755 });
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

test("test_start_needs_input_then_reply_resumes_same_session_via_stdin", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-worker-run-"));
  try {
    const stateDir = join(dir, "state");
    const workDir = join(dir, "repo");
    mkdirSync(workDir, { recursive: true });
    const recordFile = join(dir, "invocations.jsonl");
    const fakePi = createFakePi(dir, recordFile);

    const store = new TaskStore(stateDir);
    const runner = new PiWorkerRunner({
      store,
      piBinary: fakePi,
      env: cleanEnv({
        PI_SESSION_OWNER_ID: "should-be-stripped",
        PI_WORKER_AGY: "1",
        FAKE_PI_SCENARIO: "two-round",
      }),
    });

    const first = await runner.start({
      cwd: workDir,
      prompt: "- 检查 @src/index.ts 中的边界问题",
      excludeTools: ["write"],
      waitSeconds: 5,
    });
    assert.equal(first.status, "needs_input");
    assert.equal(first.question, "选方案 A 还是 B？");
    assert.deepEqual(first.options, ["A", "B"]);
    assert.equal(first.roundCount, 1);
    assert.equal(first.turnCount, 1);
    assert.equal(first.executedCommands.length, 1);
    assert.equal(first.executedCommands[0].round, 1);
    assert.equal(first.executedCommands[0].command, "git status --short");
    assert.equal(first.executedCommands[0].isError, false);
    assert.ok(first.executedCommands[0].startSeq < first.executedCommands[0].endSeq);

    const second = await runner.reply({
      taskId: first.taskId,
      reply: "@confirm 选方案 A",
      waitSeconds: 5,
    });
    assert.equal(second.status, "done");
    assert.equal(second.roundCount, 2);
    assert.equal(second.question, null);
    assert.deepEqual(second.verifiedCommands, ["node --test"]);
    // executedCommands 独立于 worker_finish 自述，客观记录本轮全部真实 bash 命令（含失败项）且重置上一轮记录
    assert.equal(second.executedCommands.length, 2);
    assert.deepEqual(
      second.executedCommands.map((c) => ({ round: c.round, command: c.command, isError: c.isError })),
      [
        { round: 2, command: "node --test", isError: false },
        { round: 2, command: "npm run lint", isError: true },
      ],
    );
    assert.ok(second.executedCommands.every((c) => c.startSeq < c.endSeq));

    const records = readFileSync(recordFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(records.length, 2);

    const [r1, r2] = records;
    for (const r of [r1, r2]) {
      assert.ok(r.argv.includes("--mode"));
      assert.equal(r.argv[r.argv.indexOf("--mode") + 1], "json");
      assert.ok(r.argv.includes("--print"));
      assert.ok(!r.argv.includes("-c") && !r.argv.includes("--continue") && !r.argv.includes("--session"));
      assert.equal(r.argv[r.argv.indexOf("--session-dir") + 1], join(stateDir, "sessions"));
      assert.equal(r.argv[r.argv.indexOf("--session-id") + 1], first.taskId);
      // 扩展白名单：最后一项 -e 固定为 worker-ext.ts；协议 prompt 为最后一个 --append-system-prompt
      assert.equal(r.argv[r.argv.lastIndexOf("-e") + 1], WORKER_EXTENSION_PATH);
      assert.equal(r.argv[r.argv.lastIndexOf("--append-system-prompt") + 1], PROTOCOL_APPEND_PROMPT);
      const excluded = r.argv[r.argv.indexOf("--exclude-tools") + 1].split(",");
      for (const tool of [...DEFAULT_EXCLUDE_TOOLS, "write"]) {
        assert.ok(excluded.includes(tool), `missing excluded tool: ${tool}`);
      }
      assert.equal(r.env.PI_SUBAGENT_CHILD, "1");
      assert.equal(r.env.PI_WORKER_DEPTH, "1");
      assert.equal(r.env.PI_SESSION_OWNER_ID, null);
      assert.equal(r.env.PI_WORKER_AGY, null);
    }
    assert.equal(r1.stdin, "- 检查 @src/index.ts 中的边界问题");
    assert.equal(r2.stdin, "@confirm 选方案 A");
    assert.equal(
      r1.argv[r1.argv.lastIndexOf("--append-system-prompt") + 1],
      r2.argv[r2.argv.lastIndexOf("--append-system-prompt") + 1],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("test_sanitize_stored_prompt_truncates_over_20000_chars", () => {
  assert.equal(sanitizeStoredPrompt(""), "");
  const short = "短 prompt";
  assert.equal(sanitizeStoredPrompt(short), short);
  const exact = "a".repeat(20000);
  assert.equal(sanitizeStoredPrompt(exact), exact);
  const over = "b".repeat(20001);
  const truncated = sanitizeStoredPrompt(over);
  assert.ok(truncated.startsWith("b".repeat(20000)));
  assert.ok(truncated.endsWith("\n…（已截断，共 20001 字符）"));
  assert.ok(truncated.length < 20000 + 40);
});

test("test_start_persists_prompt_on_task_record", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-worker-prompt-"));
  try {
    const workDir = join(dir, "repo");
    mkdirSync(workDir, { recursive: true });
    const fakePi = createFakePi(dir, join(dir, "invocations.jsonl"));
    const store = new TaskStore(join(dir, "state"));
    const runner = new PiWorkerRunner({
      store,
      piBinary: fakePi,
      env: cleanEnv({ FAKE_PI_SCENARIO: "error-exit-zero" }),
    });

    const prompt = `在 ${workDir} 中修复 lint\n` + "y".repeat(20050);
    const rec = await runner.start({ cwd: workDir, prompt, waitSeconds: 5 });
    assert.ok(rec.prompt, "start 返回的记录应包含 prompt");
    assert.ok(rec.prompt.startsWith("在 " + workDir + " 中修复 lint\n"));
    assert.ok(rec.prompt.endsWith("…（已截断，共 " + prompt.length + " 字符）"));
    // 磁盘记录同样持久化截断后的 prompt；列表摘要不含 prompt
    assert.equal(store.load(rec.taskId)?.prompt, rec.prompt);
    assert.equal("prompt" in store.list()[0], false);
    // 子进程仍收到完整原始 prompt（截断仅影响落盘展示）
    const invocation = JSON.parse(readFileSync(join(dir, "invocations.jsonl"), "utf8").trim().split("\n")[0]);
    assert.ok(invocation.stdin.includes("y".repeat(20050)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("test_fallback_when_outcome_file_missing_catches_error_stop_reason_on_exit_zero", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-worker-err-"));
  try {
    const workDir = join(dir, "repo");
    mkdirSync(workDir, { recursive: true });
    const fakePi = createFakePi(dir, join(dir, "invocations.jsonl"));
    const runner = new PiWorkerRunner({
      store: new TaskStore(join(dir, "state")),
      piBinary: fakePi,
      env: cleanEnv({ FAKE_PI_SCENARIO: "error-exit-zero" }),
    });

    const rec = await runner.start({ cwd: workDir, prompt: "do work", waitSeconds: 5 });
    assert.equal(rec.status, "failed");
    assert.equal(rec.stopReason, "error");
    assert.match(rec.error ?? "", /429 Too Many Requests/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("test_rejects_provider_without_model_and_recursive_env", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-worker-guard-"));
  try {
    const workDir = join(dir, "repo");
    mkdirSync(workDir, { recursive: true });
    const fakePi = createFakePi(dir, join(dir, "invocations.jsonl"));

    const normalRunner = new PiWorkerRunner({
      store: new TaskStore(join(dir, "state")),
      piBinary: fakePi,
      env: cleanEnv(),
    });
    await assert.rejects(
      () => normalRunner.start({ cwd: workDir, prompt: "hi", provider: "openai" }),
      /provider.*model/i,
    );

    const depthRunner = new PiWorkerRunner({
      store: new TaskStore(join(dir, "state-depth")),
      piBinary: fakePi,
      env: cleanEnv({ PI_WORKER_DEPTH: "1" }),
    });
    await assert.rejects(
      () => depthRunner.start({ cwd: workDir, prompt: "hi" }),
      /嵌套|递归/,
    );

    const childRunner = new PiWorkerRunner({
      store: new TaskStore(join(dir, "state-child")),
      piBinary: fakePi,
      env: cleanEnv({ PI_SUBAGENT_CHILD: "1" }),
    });
    await assert.rejects(
      () => childRunner.start({ cwd: workDir, prompt: "hi" }),
      /嵌套|递归/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("test_concurrent_cwd_lock_cancel_semantics_and_no_finalizing_orphan_race", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-worker-lock-"));
  try {
    const workDir = join(dir, "repo");
    mkdirSync(workDir, { recursive: true });
    const aliasDir = join(dir, "repo-link");
    symlinkSync(workDir, aliasDir);

    const fakePi = createFakePi(dir, join(dir, "invocations.jsonl"));
    const runner = new PiWorkerRunner({
      store: new TaskStore(join(dir, "state")),
      piBinary: fakePi,
      env: cleanEnv({ FAKE_PI_SCENARIO: "sleep" }),
    });

    const running = await runner.start({ cwd: workDir, prompt: "long job", waitSeconds: 0 });
    assert.equal(running.status, "running");

    // 同一 cwd 的软链别名也必须被并发写锁拒绝
    await assert.rejects(
      () => runner.start({ cwd: aliasDir, prompt: "second job", waitSeconds: 0 }),
      /并发|运行中/,
    );

    const cancelled = await runner.cancel({ taskId: running.taskId });
    assert.equal(cancelled.wasRunning, true);
    assert.equal(cancelled.task.status, "cancelled");

    // 已终态再次 cancel 保持原状态且 wasRunning 为 false
    const cancelAgain = await runner.cancel({ taskId: running.taskId });
    assert.equal(cancelAgain.wasRunning, false);
    assert.equal(cancelAgain.task.status, "cancelled");

    // 取消后可重新启动（快速退出场景检验不误报 orphan_process）
    const fastRunner = new PiWorkerRunner({
      store: new TaskStore(join(dir, "state")),
      piBinary: fakePi,
      env: cleanEnv({ FAKE_PI_SCENARIO: "two-round" }),
    });
    const quick = await fastRunner.start({ cwd: workDir, prompt: "quick", waitSeconds: 0 });
    const finalStatus = await fastRunner.status({ taskId: quick.taskId, waitSeconds: 5 });
    assert.equal(finalStatus.status, "needs_input");
    assert.notEqual(finalStatus.error, "orphan_process");

    // 对 needs_input 取消应转为 cancelled 且 wasRunning 为 false
    const cancelPending = await fastRunner.cancel({ taskId: quick.taskId });
    assert.equal(cancelPending.wasRunning, false);
    assert.equal(cancelPending.task.status, "cancelled");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("test_cancel_terminates_detached_process_group", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-worker-cancel-pg-"));
  try {
    const workDir = join(dir, "repo");
    mkdirSync(workDir, { recursive: true });
    const fakePi = createFakePi(dir, join(dir, "invocations.jsonl"));
    const runner = new PiWorkerRunner({
      store: new TaskStore(join(dir, "state")),
      piBinary: fakePi,
      env: cleanEnv({ FAKE_PI_SCENARIO: "sleep" }),
    });

    const started = await runner.start({ cwd: workDir, prompt: "hang", waitSeconds: 0 });
    assert.equal(started.status, "running");
    assert.ok(started.pid && started.pid > 0);

    const cancelled = await runner.cancel({ taskId: started.taskId });
    assert.equal(cancelled.wasRunning, true);
    assert.equal(cancelled.task.status, "cancelled");
    assert.throws(() => process.kill(started.pid, 0));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("test_resolve_pi_binary_skips_symlink_to_launcher_zsh", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-worker-bin-"));
  try {
    const piDir = join(dir, "repo", "pi");
    const firstBinDir = join(dir, "bin1");
    const secondBinDir = join(dir, "bin2");
    mkdirSync(piDir, { recursive: true });
    mkdirSync(firstBinDir, { recursive: true });
    mkdirSync(secondBinDir, { recursive: true });

    const launcher = join(piDir, "launcher.zsh");
    writeFileSync(launcher, "#!/bin/zsh\nexit 0\n", { mode: 0o755 });
    chmodSync(launcher, 0o755);
    symlinkSync(launcher, join(firstBinDir, "pi"));

    const realPi = join(secondBinDir, "pi");
    writeFileSync(realPi, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    chmodSync(realPi, 0o755);

    const resolved = resolvePiBinary({
      PATH: `${firstBinDir}:${secondBinDir}`,
      HOME: join(dir, "empty-home"),
    });
    assert.equal(resolved, realPi);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("test_cross_process_cancel_waits_for_detached_pid_exit_before_releasing_lock", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-worker-xproc-"));
  try {
    const workDir = join(dir, "repo");
    mkdirSync(workDir, { recursive: true });
    const stateDir = join(dir, "state");
    const fakePi = createFakePi(dir, join(dir, "invocations.jsonl"));

    // Runner 1 启动一个长睡 detached 子进程
    const runner1 = new PiWorkerRunner({
      store: new TaskStore(stateDir),
      piBinary: fakePi,
      env: cleanEnv({ FAKE_PI_SCENARIO: "sleep" }),
    });
    const started = await runner1.start({ cwd: workDir, prompt: "sleep", waitSeconds: 0 });
    assert.equal(started.status, "running");
    assert.ok(started.pid && started.pid > 0);

    // 模拟另一个独立的 MCP Server 进程（不持有 runner1 内存 active 表）执行 cancel
    const runner2 = new PiWorkerRunner({
      store: new TaskStore(stateDir),
      piBinary: fakePi,
      env: cleanEnv({ FAKE_PI_SCENARIO: "sleep" }),
    });
    const res = await runner2.cancel({ taskId: started.taskId });
    assert.equal(res.wasRunning, true);
    assert.equal(res.task.status, "cancelled");

    // 关键：cancel 返回时目标进程必须已经真正退出（process.kill(pid, 0) 抛 ESRCH）
    assert.throws(() => process.kill(started.pid, 0));

    // 等待 runner1 内部收尾后清理
    await runner1.shutdown();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("test_cancel_during_finalizing_does_not_overwrite_completed_task", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-worker-fin-"));
  try {
    const workDir = join(dir, "repo");
    mkdirSync(workDir, { recursive: true });
    const fakePi = createFakePi(dir, join(dir, "invocations.jsonl"));

    let enteredGitStatus;
    const gitStatusStarted = new Promise((r) => { enteredGitStatus = r; });
    let releaseGitStatus;
    const gitStatusGate = new Promise((r) => { releaseGitStatus = r; });

    const runner = new PiWorkerRunner({
      store: new TaskStore(join(dir, "state")),
      piBinary: fakePi,
      env: cleanEnv({ FAKE_PI_SCENARIO: "two-round" }),
      collectGitChanges: async () => {
        enteredGitStatus();
        await gitStatusGate;
        return [" M file.ts"];
      },
    });

    const started = await runner.start({ cwd: workDir, prompt: "fast exit", waitSeconds: 0 });
    await gitStatusStarted;

    // 此时子进程已退出并进入 finalizing（正在等 collectGitChanges）
    const cancelPromise = runner.cancel({ taskId: started.taskId });
    releaseGitStatus();
    const cancelResult = await cancelPromise;

    assert.equal(cancelResult.wasRunning, false);
    assert.equal(cancelResult.task.status, "needs_input");
    assert.deepEqual(cancelResult.task.gitChanges, [" M file.ts"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("test_reply_overrides_model_thinking_and_resumes_failed_and_cancelled_tasks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-worker-resume-"));
  try {
    const workDir = join(dir, "repo");
    mkdirSync(workDir, { recursive: true });
    const recordFile = join(dir, "invocations.jsonl");
    const fakePi = createFakePi(dir, recordFile);

    // 1. failed 状态续跑并覆盖 provider/model/thinking
    const failRunner = new PiWorkerRunner({
      store: new TaskStore(join(dir, "state-fail")),
      piBinary: fakePi,
      env: cleanEnv({ FAKE_PI_SCENARIO: "fail-then-succeed" }),
    });
    const failed = await failRunner.start({ cwd: workDir, prompt: "first try", waitSeconds: 5 });
    assert.equal(failed.status, "failed");

    // 仅传 provider 且无既有/新传 model 必须报错
    await assert.rejects(
      () => failRunner.reply({ taskId: failed.taskId, reply: "bad", provider: "zai-coding-cn" }),
      /provider.*model/i,
    );

    const retried = await failRunner.reply({
      taskId: failed.taskId,
      reply: "retry with lower thinking",
      provider: "zai-coding-cn",
      model: "glm-5.4",
      thinking: "low",
      waitSeconds: 5,
    });
    assert.equal(retried.status, "done");
    assert.equal(retried.roundCount, 2);
    assert.equal(retried.error, null);
    assert.equal(retried.provider, "zai-coding-cn");
    assert.equal(retried.model, "glm-5.4");
    assert.equal(retried.thinking, "low");

    const records = readFileSync(recordFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const r2 = records[1];
    assert.equal(r2.argv[r2.argv.indexOf("--provider") + 1], "zai-coding-cn");
    assert.equal(r2.argv[r2.argv.indexOf("--model") + 1], "glm-5.4");
    assert.equal(r2.argv[r2.argv.indexOf("--thinking") + 1], "low");

    // 2. cancelled 状态续跑并覆盖 thinking
    const cancelRecordFile = join(dir, "cancel-invocations.jsonl");
    const cancelFakePi = createFakePi(dir, cancelRecordFile);
    const cancelRunner = new PiWorkerRunner({
      store: new TaskStore(join(dir, "state-cancel")),
      piBinary: cancelFakePi,
      env: cleanEnv({ FAKE_PI_SCENARIO: "sleep-then-resume" }),
    });
    const started = await cancelRunner.start({ cwd: workDir, prompt: "sleep first", waitSeconds: 0 });
    const cancelled = await cancelRunner.cancel({ taskId: started.taskId });
    assert.equal(cancelled.task.status, "cancelled");

    const resumed = await cancelRunner.reply({
      taskId: started.taskId,
      reply: "continue now",
      thinking: "minimal",
      waitSeconds: 5,
    });
    assert.equal(resumed.status, "done");
    assert.equal(resumed.roundCount, 2);
    assert.equal(resumed.thinking, "minimal");
    const cancelRecords = readFileSync(cancelRecordFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const lastCancelRecord = cancelRecords[cancelRecords.length - 1];
    assert.equal(lastCancelRecord.argv[lastCancelRecord.argv.indexOf("--thinking") + 1], "minimal");
    await cancelRunner.shutdown();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("test_wait_until_settled_blocks_until_round_finishes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-worker-settled-"));
  try {
    const workDir = join(dir, "repo");
    mkdirSync(workDir, { recursive: true });
    const fakePi = createFakePi(dir, join(dir, "invocations.jsonl"));
    const runner = new PiWorkerRunner({
      store: new TaskStore(join(dir, "state")),
      piBinary: fakePi,
      env: cleanEnv({ FAKE_PI_SCENARIO: "two-round" }),
    });

    const first = await runner.start({ cwd: workDir, prompt: "go", waitUntilSettled: true });
    assert.equal(first.status, "needs_input");

    const second = await runner.reply({ taskId: first.taskId, reply: "A", waitUntilSettled: true });
    assert.equal(second.status, "done");
    assert.equal(second.roundCount, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("test_start_applies_default_model_config_with_env_and_explicit_precedence", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-worker-default-model-"));
  try {
    const stateDir = join(dir, "state");
    const workDir = join(dir, "repo");
    mkdirSync(workDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    const recordFile = join(dir, "invocations.jsonl");
    const fakePi = createFakePi(dir, recordFile);

    const store = new TaskStore(stateDir);
    writeFileSync(
      store.configPath,
      JSON.stringify({ provider: "zai-coding-cn", model: "glm-5.4", thinking: "high" }),
      "utf8",
    );

    // 1. start 省略模型参数时读取 config.json 默认值
    const runner1 = new PiWorkerRunner({
      store,
      piBinary: fakePi,
      env: cleanEnv({ FAKE_PI_SCENARIO: "two-round" }),
    });
    const t1 = await runner1.start({ cwd: workDir, prompt: "use file defaults", waitUntilSettled: true });
    assert.equal(t1.provider, "zai-coding-cn");
    assert.equal(t1.model, "glm-5.4");
    assert.equal(t1.thinking, "high");

    // 2. 显式仅传 model 时不混用 config.json 默认 provider，仍继承默认 thinking
    const t2 = await runner1.start({ cwd: workDir, prompt: "explicit model", model: "openai/gpt-4o", waitUntilSettled: true });
    assert.equal(t2.provider, undefined);
    assert.equal(t2.model, "openai/gpt-4o");
    assert.equal(t2.thinking, "high");

    // 3. 环境变量覆盖 config.json 默认值
    const runner2 = new PiWorkerRunner({
      store,
      piBinary: fakePi,
      env: cleanEnv({
        FAKE_PI_SCENARIO: "two-round",
        PI_WORKER_DEFAULT_PROVIDER: "qoder-pool",
        PI_WORKER_DEFAULT_MODEL: "GLM-5.3",
        PI_WORKER_DEFAULT_THINKING: "low",
      }),
    });
    const t3 = await runner2.start({ cwd: workDir, prompt: "use env defaults", waitUntilSettled: true });
    assert.equal(t3.provider, "qoder-pool");
    assert.equal(t3.model, "GLM-5.3");
    assert.equal(t3.thinking, "low");

    const records = readFileSync(recordFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(records.length, 3);
    assert.equal(records[0].argv[records[0].argv.indexOf("--provider") + 1], "zai-coding-cn");
    assert.equal(records[0].argv[records[0].argv.indexOf("--model") + 1], "glm-5.4");
    assert.equal(records[0].argv[records[0].argv.indexOf("--thinking") + 1], "high");
    assert.equal(records[1].argv.includes("--provider"), false);
    assert.equal(records[1].argv[records[1].argv.indexOf("--model") + 1], "openai/gpt-4o");
    assert.equal(records[2].argv[records[2].argv.indexOf("--provider") + 1], "qoder-pool");
    assert.equal(records[2].argv[records[2].argv.indexOf("--model") + 1], "GLM-5.3");
    assert.equal(records[2].argv[records[2].argv.indexOf("--thinking") + 1], "low");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("test_tier_resolution_reply_switch_and_readonly_concurrency", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-worker-tier-ro-"));
  try {
    const stateDir = join(dir, "state");
    const workDir = join(dir, "repo");
    mkdirSync(workDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    const recordFile = join(dir, "invocations.jsonl");
    const fakePi = createFakePi(dir, recordFile);

    const store = new TaskStore(stateDir);
    writeFileSync(
      store.configPath,
      JSON.stringify({
        default: { provider: "zai-coding-cn", model: "glm-5.4", thinking: "medium" },
        tiers: {
          fast: { provider: "zai-coding-cn", model: "glm-5.3-flash", thinking: "low" },
        },
      }),
      "utf8",
    );

    const runner = new PiWorkerRunner({
      store,
      piBinary: fakePi,
      env: cleanEnv({ FAKE_PI_SCENARIO: "two-round" }),
    });

    // 1. fast 档位 + readOnly 禁用 write/edit 并追加只读提示
    const fastRo = await runner.start({
      cwd: workDir,
      prompt: "inspect codebase",
      tier: "fast",
      readOnly: true,
      waitUntilSettled: true,
    });
    assert.equal(fastRo.tier, "fast");
    assert.equal(fastRo.readOnly, true);
    assert.equal(fastRo.provider, "zai-coding-cn");
    assert.equal(fastRo.model, "glm-5.3-flash");
    assert.equal(fastRo.thinking, "low");
    assert.deepEqual([...READONLY_EXCLUDE_TOOLS], ["write", "edit", "apply_patch"]);
    for (const tool of READONLY_EXCLUDE_TOOLS) {
      assert.ok(fastRo.excludeTools.includes(tool), `readOnly must exclude ${tool}`);
    }

    // 2. reply 可切换 tier（heavy 未配置时自动回退 default）
    const upgraded = await runner.reply({
      taskId: fastRo.taskId,
      reply: "deep review",
      tier: "heavy",
      waitUntilSettled: true,
    });
    assert.equal(upgraded.tier, "heavy");
    assert.equal(upgraded.provider, "zai-coding-cn");
    assert.equal(upgraded.model, "glm-5.4");
    assert.equal(upgraded.thinking, "medium");

    const records = readFileSync(recordFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.match(records[0].argv[records[0].argv.lastIndexOf("--append-system-prompt") + 1], /只读模式/);
    assert.equal(records[0].argv[records[0].argv.indexOf("--model") + 1], "glm-5.3-flash");
    assert.equal(records[1].argv[records[1].argv.indexOf("--model") + 1], "glm-5.4");

    // 3. 同一 cwd 支持多路 readOnly=true 任务并发运行（不互相抢写锁）
    const sleepRunner = new PiWorkerRunner({
      store: new TaskStore(join(dir, "state-concurrent")),
      piBinary: fakePi,
      env: cleanEnv({ FAKE_PI_SCENARIO: "sleep" }),
    });
    const ro1 = await sleepRunner.start({ cwd: workDir, prompt: "ro-1", readOnly: true, waitSeconds: 0 });
    const ro2 = await sleepRunner.start({ cwd: workDir, prompt: "ro-2", readOnly: true, waitSeconds: 0 });
    assert.equal(ro1.status, "running");
    assert.equal(ro2.status, "running");
    await sleepRunner.shutdown();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("test_title_sanitization_and_prompt_first_line_extraction", () => {
  assert.equal(MAX_TITLE_CHARS, 48);
  // 清洗：去首尾空白、合并换行/连续空白
  assert.equal(sanitizeTaskTitle("  修复\n  登录   崩溃  "), "修复 登录 崩溃");
  assert.equal(sanitizeTaskTitle("   "), undefined);
  assert.equal(sanitizeTaskTitle(42), undefined);
  assert.equal(sanitizeTaskTitle(undefined), undefined);
  // 截断到 48 字 + 省略号
  assert.equal(sanitizeTaskTitle("字".repeat(60)), `${"字".repeat(48)}…`);
  assert.equal(sanitizeTaskTitle("字".repeat(48)), "字".repeat(48));

  // prompt 首条有意义行：剥离 Markdown/列表/编号/引用/常见任务前缀，跳过分隔线
  assert.equal(extractTitleFromPrompt("\n---\n# 任务目标：修复监控面板\n\n细节"), "修复监控面板");
  assert.equal(extractTitleFromPrompt("- 只读调研：分析崩溃根因"), "分析崩溃根因");
  assert.equal(extractTitleFromPrompt("1. 第一条有意义行\nsecond"), "第一条有意义行");
  assert.equal(extractTitleFromPrompt("> 引用行内容"), "引用行内容");
  assert.equal(extractTitleFromPrompt("```\n---\n"), undefined);
  assert.equal(extractTitleFromPrompt(""), undefined);
  assert.equal(extractTitleFromPrompt("任务目标："), undefined);
  assert.equal(extractTitleFromPrompt(`# ${"长".repeat(60)}`), `${"长".repeat(48)}…`);
});

test("test_start_persists_explicit_title_and_auto_extracted_title_and_parent_session_title", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-worker-run-title-"));
  try {
    const stateDir = join(dir, "state");
    const workDir = join(dir, "repo");
    mkdirSync(workDir, { recursive: true });
    const recordFile = join(dir, "invocations.jsonl");
    const fakePi = createFakePi(dir, recordFile);
    const store = new TaskStore(stateDir);
    const runner = new PiWorkerRunner({
      store,
      piBinary: fakePi,
      env: cleanEnv({ FAKE_PI_SCENARIO: "two-round" }),
    });

    // 显式 title 优先，且与 parentSessionTitle 一并清洗落盘
    const explicit = await runner.start({
      cwd: workDir,
      prompt: "# 任务目标：不应被用作标题\n其余说明",
      title: "  显式\n 标题 ",
      parentSessionId: "conv-title",
      parentSessionTitle: " 父会话\n标题 ",
      waitSeconds: 5,
    });
    assert.equal(explicit.title, "显式 标题");
    assert.equal(explicit.parentSessionTitle, "父会话 标题");
    const loaded = store.load(explicit.taskId);
    assert.equal(loaded.title, "显式 标题");
    assert.equal(loaded.parentSessionTitle, "父会话 标题");

    // reply 续跑保留标题字段
    const resumed = await runner.reply({ taskId: explicit.taskId, reply: "@confirm 继续", waitSeconds: 5 });
    assert.equal(resumed.status, "done");
    assert.equal(resumed.title, "显式 标题");
    assert.equal(resumed.parentSessionTitle, "父会话 标题");

    // 未显式传 title：自动从 prompt 首条有意义行提取；未传 parentSessionTitle 则不落盘
    const auto = await runner.start({
      cwd: workDir,
      prompt: "\n---\n任务目标：自动提取标题\n后续细节",
      parentSessionId: "conv-title",
      waitSeconds: 5,
    });
    assert.equal(auto.title, "自动提取标题");
    assert.equal(auto.parentSessionTitle, undefined);
    assert.equal("parentSessionTitle" in store.load(auto.taskId), false);

    // list 摘要携带 title
    const summary = store.list({ parentSessionId: "conv-title" }).find((t) => t.taskId === auto.taskId);
    assert.equal(summary.title, "自动提取标题");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("test_steer_queues_entry_writes_event_and_fake_pi_consumes_end_to_end", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-worker-steer-e2e-"));
  try {
    const stateDir = join(dir, "state");
    const workDir = join(dir, "repo");
    mkdirSync(workDir, { recursive: true });
    const recordFile = join(dir, "invocations.jsonl");
    const fakePi = createFakePi(dir, recordFile);
    const store = new TaskStore(stateDir);
    const progressEvents = [];
    const runner = new PiWorkerRunner({
      store,
      piBinary: fakePi,
      env: cleanEnv({ FAKE_PI_SCENARIO: "steer-e2e" }),
    });

    const started = await runner.start({
      cwd: workDir,
      prompt: "long job",
      waitSeconds: 0,
      onProgress: (ev) => progressEvents.push(ev),
    });
    assert.equal(started.status, "running");
    assert.equal(started.steerPath, join(stateDir, "steers", `${started.taskId}.jsonl`));

    const res = await runner.steer({ taskId: started.taskId, message: "改用方案 B 并补测试", source: "agent" });
    assert.equal(res.queued, true);
    assert.equal(res.status, "running");
    assert.equal(res.taskId, started.taskId);
    assert.equal(res.message, "改用方案 B 并补测试");
    assert.equal(res.source, "agent");
    assert.ok(res.steerId);
    assert.ok(res.queuedAt);

    // 磁盘队列条目与入队回执一致
    const entries = readSteerEntries(started.steerPath);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].id, res.steerId);
    assert.equal(entries[0].message, "改用方案 B 并补测试");
    assert.equal(entries[0].source, "agent");

    // eventsPath 立即出现统一格式的 steer 事件，且进程内 onProgress 同步收到
    const delta = readFormattedEventsDelta(started.eventsPath, 0);
    const steerEvents = delta.events.filter((ev) => ev.kind === "steer");
    assert.equal(steerEvents.length, 1);
    assert.match(steerEvents[0].title, /主代理/);
    assert.equal(steerEvents[0].detail, "改用方案 B 并补测试");
    assert.ok(progressEvents.some((ev) => ev.kind === "steer" && ev.detail === "改用方案 B 并补测试"));

    // 假 Pi 消费 steer 后继续执行并正常结束（端到端注入闭环）
    const final = await runner.status({ taskId: started.taskId, waitSeconds: 15 });
    assert.equal(final.status, "done");
    assert.match(final.summary ?? "", /已按插话执行: 改用方案 B 并补测试/);

    // 子进程 env 收到 PI_WORKER_STEER_FILE；queue_update 等未知事件不产生乱码条目
    const records = readFileSync(recordFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(records[0].env.PI_WORKER_STEER_FILE, started.steerPath);
    const allEvents = readFormattedEventsDelta(started.eventsPath, 0, { maxEvents: 500 }).events;
    assert.equal(allEvents.some((ev) => ev.kind === "other"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("test_steer_rejects_non_running_and_invalid_input_and_supports_cross_process", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-worker-steer-guard-"));
  try {
    const stateDir = join(dir, "state");
    const workDir = join(dir, "repo");
    mkdirSync(workDir, { recursive: true });
    const fakePi = createFakePi(dir, join(dir, "invocations.jsonl"));

    // 参数校验
    const runner = new PiWorkerRunner({
      store: new TaskStore(stateDir),
      piBinary: fakePi,
      env: cleanEnv({ FAKE_PI_SCENARIO: "sleep" }),
    });
    await assert.rejects(() => runner.steer({ taskId: "  ", message: "x" }), /taskId 不能为空/);
    await assert.rejects(() => runner.steer({ taskId: "some-task", message: "   " }), /message 不能为空/);

    // 跨进程：runner1 启动 detached 长睡任务，runner2（无内存 active 表）steer 成功入队
    const runner1 = new PiWorkerRunner({
      store: new TaskStore(stateDir),
      piBinary: fakePi,
      env: cleanEnv({ FAKE_PI_SCENARIO: "sleep" }),
    });
    const started = await runner1.start({ cwd: workDir, prompt: "sleep", waitSeconds: 0 });
    assert.equal(started.status, "running");

    const runner2 = new PiWorkerRunner({
      store: new TaskStore(stateDir),
      piBinary: fakePi,
      env: cleanEnv({ FAKE_PI_SCENARIO: "sleep" }),
    });
    const res = await runner2.steer({ taskId: started.taskId, message: "面板纠偏", source: "app" });
    assert.equal(res.queued, true);
    assert.equal(res.source, "app");
    const entries = readSteerEntries(started.steerPath);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].source, "app");
    const delta = readFormattedEventsDelta(started.eventsPath, 0, { maxEvents: 500 });
    const steerEv = delta.events.find((ev) => ev.kind === "steer");
    assert.ok(steerEv);
    assert.match(steerEv.title, /面板/);

    await runner1.shutdown();

    // 非运行态（cancelled）拒绝 steer 并引导 pi_worker_reply
    await assert.rejects(
      () => runner2.steer({ taskId: started.taskId, message: "迟到插话" }),
      /非运行中无法实时插话.*pi_worker_reply/s,
    );

    // needs_input 同样拒绝
    const twoRunner = new PiWorkerRunner({
      store: new TaskStore(join(dir, "state-two")),
      piBinary: fakePi,
      env: cleanEnv({ FAKE_PI_SCENARIO: "two-round" }),
    });
    const pending = await twoRunner.start({ cwd: workDir, prompt: "go", waitSeconds: 5 });
    assert.equal(pending.status, "needs_input");
    await assert.rejects(
      () => twoRunner.steer({ taskId: pending.taskId, message: "插话" }),
      /needs_input.*pi_worker_reply/s,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("test_launch_round_clears_stale_steer_queue_before_reply", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-worker-steer-clean-"));
  try {
    const workDir = join(dir, "repo");
    mkdirSync(workDir, { recursive: true });
    const fakePi = createFakePi(dir, join(dir, "invocations.jsonl"));
    const runner = new PiWorkerRunner({
      store: new TaskStore(join(dir, "state")),
      piBinary: fakePi,
      env: cleanEnv({ FAKE_PI_SCENARIO: "two-round" }),
    });

    const first = await runner.start({ cwd: workDir, prompt: "go", waitSeconds: 5 });
    assert.equal(first.status, "needs_input");

    // 上一轮残留的失效 steer：reply 启动前必须被清理，不得误触发新一轮
    appendSteerEntry(first.steerPath, { id: "stale", message: "过期插话", createdAt: "old" });
    assert.equal(readSteerEntries(first.steerPath).length, 1);

    const second = await runner.reply({ taskId: first.taskId, reply: "A", waitSeconds: 5 });
    assert.equal(second.status, "done");
    assert.deepEqual(readSteerEntries(first.steerPath), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("test_launch_round_save_failure_rolls_back_child_process_and_releases_lock", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-worker-save-fail-"));
  try {
    const stateDir = join(dir, "state");
    const workDir = join(dir, "repo");
    mkdirSync(workDir, { recursive: true });
    const fakePi = createFakePi(dir, join(dir, "invocations.jsonl"));
    const store = new TaskStore(stateDir);
    store.save = () => {
      throw new Error("simulated disk full");
    };
    const runner = new PiWorkerRunner({
      store,
      piBinary: fakePi,
      env: cleanEnv({ FAKE_PI_SCENARIO: "sleep" }),
    });

    await assert.rejects(
      () => runner.start({ cwd: workDir, prompt: "should rollback", waitSeconds: 0 }),
      /simulated disk full/,
    );

    // 写锁必须已被释放（locks 目录无残留 .lock）
    const lockFiles = readdirSync(join(stateDir, "locks")).filter((n) => n.endsWith(".lock"));
    assert.deepEqual(lockFiles, []);
    // 同一 cwd 可立即由正常 runner 启动，无残留冲突
    const okRunner = new PiWorkerRunner({
      store: new TaskStore(stateDir),
      piBinary: fakePi,
      env: cleanEnv({ FAKE_PI_SCENARIO: "two-round" }),
    });
    const started = await okRunner.start({ cwd: workDir, prompt: "after rollback", waitSeconds: 5 });
    assert.equal(started.status, "needs_input");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("test_exit_with_grandchild_holding_stdio_kills_pgid_and_releases_lock_after_grace", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-worker-grandchild-"));
  try {
    const stateDir = join(dir, "state");
    const workDir = join(dir, "repo");
    mkdirSync(workDir, { recursive: true });
    const grandchildPidFile = join(dir, "grandchild.pid");
    const scriptPath = join(dir, "fake-pi-grandchild.mjs");
    writeFileSync(scriptPath, `#!/usr/bin/env node
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
for await (const _chunk of process.stdin) {}
const gc = spawn("sleep", ["20"], { stdio: "inherit" });
writeFileSync(${JSON.stringify(grandchildPidFile)}, String(gc.pid), "utf8");
writeFileSync(process.env.PI_WORKER_OUTCOME_FILE, JSON.stringify({
  status: "done",
  summary: "main exited while grandchild held stdio",
  question: null,
  options: [],
  verifiedCommands: [],
  stopReason: null,
  error: null,
}), { mode: 0o600 });
process.exit(0);
`, { mode: 0o755 });
    chmodSync(scriptPath, 0o755);

    const store = new TaskStore(stateDir);
    const runner = new PiWorkerRunner({
      store,
      piBinary: scriptPath,
      pipeDrainGraceMs: 150,
      env: cleanEnv(),
    });

    const t0 = Date.now();
    const settled = await runner.start({
      cwd: workDir,
      prompt: "spawn grandchild",
      waitUntilSettled: true,
    });
    const elapsedMs = Date.now() - t0;
    assert.equal(settled.status, "done");
    assert.ok(elapsedMs < 3000, `expected grace timeout to settle quickly, took ${elapsedMs}ms`);

    // 孙进程组必须已被 SIGKILL 清理，且 cwd 写锁已释放
    const gcPid = Number(readFileSync(grandchildPidFile, "utf8").trim());
    assert.ok(Number.isSafeInteger(gcPid) && gcPid > 0);
    assert.throws(() => process.kill(gcPid, 0));
    const lockFiles = readdirSync(join(stateDir, "locks")).filter((n) => n.endsWith(".lock"));
    assert.deepEqual(lockFiles, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("test_cross_process_cancel_skips_signal_when_pid_signature_mismatches", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-worker-xproc-sig-"));
  let dummy;
  try {
    const stateDir = join(dir, "state");
    const workDir = join(dir, "repo");
    mkdirSync(workDir, { recursive: true });
    dummy = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    assert.ok(dummy.pid && dummy.pid > 0);

    const store = new TaskStore(stateDir);
    const taskId = "55555555-5555-4555-8555-555555555555";
    const paths = store.allocateTaskPaths(taskId);
    const now = new Date().toISOString();
    store.acquireCwdLock(workDir, { taskId, ownerPid: 99999999 });
    store.save({
      taskId,
      cwd: workDir,
      sessionDir: paths.sessionDir,
      logPath: paths.logPath,
      eventsPath: paths.eventsPath,
      outcomePath: paths.outcomePath,
      steerPath: paths.steerPath,
      status: "running",
      pid: dummy.pid,
      pidSignature: "Mon Jan 01 00:00:00 1990",
      excludeTools: [],
      createdAt: now,
      updatedAt: now,
      lastActivityAt: now,
      turnCount: 0,
      roundCount: 1,
      lastTool: null,
      recentEvents: [],
      summary: null,
      question: null,
      options: [],
      verifiedCommands: [],
      executedCommands: [],
      stopReason: null,
      exitCode: null,
      error: null,
      gitChanges: [],
    });

    const runner = new PiWorkerRunner({ store, env: cleanEnv() });
    const res = await runner.cancel({ taskId });
    assert.equal(res.task.status, "cancelled");
    assert.equal(res.task.pid, null);
    // 无关进程组不得被误杀
    assert.doesNotThrow(() => process.kill(dummy.pid, 0));
    const lockFiles = readdirSync(join(stateDir, "locks")).filter((n) => n.endsWith(".lock"));
    assert.deepEqual(lockFiles, []);
  } finally {
    if (dummy?.pid) {
      try { dummy.kill("SIGKILL"); } catch {}
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("test_build_child_env_strips_diagnostic_node_options", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-worker-node-opts-"));
  try {
    const workDir = join(dir, "repo");
    mkdirSync(workDir, { recursive: true });
    const outFile = join(dir, "child-node-opts.txt");
    const scriptPath = join(dir, "fake-pi-opts.mjs");
    writeFileSync(scriptPath, `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
for await (const _chunk of process.stdin) {}
writeFileSync(${JSON.stringify(outFile)}, process.env.NODE_OPTIONS ?? "__UNSET__", "utf8");
writeFileSync(process.env.PI_WORKER_OUTCOME_FILE, JSON.stringify({
  status: "done",
  summary: "ok",
  question: null,
  options: [],
  verifiedCommands: [],
  stopReason: null,
  error: null,
}), { mode: 0o600 });
process.exit(0);
`, { mode: 0o755 });
    chmodSync(scriptPath, 0o755);

    const runner = new PiWorkerRunner({
      store: new TaskStore(join(dir, "state")),
      piBinary: scriptPath,
      env: cleanEnv({
        NODE_OPTIONS: '--max-old-space-size=4096 --heapsnapshot-near-heap-limit=2 --diagnostic-dir="/tmp/my diag dir" --enable-source-maps',
      }),
    });
    const rec = await runner.start({ cwd: workDir, prompt: "check opts", waitUntilSettled: true });
    assert.equal(rec.status, "done");
    const childOpts = readFileSync(outFile, "utf8");
    assert.doesNotMatch(childOpts, /--heapsnapshot-near-heap-limit/);
    assert.doesNotMatch(childOpts, /--diagnostic-dir/);
    assert.match(childOpts, /--max-old-space-size=4096/);
    assert.match(childOpts, /--enable-source-maps/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** 收集 argv 中某个可重复选项的全部取值（如 `-e`、`--append-system-prompt`） */
function collectOptionValues(argv, flag) {
  const values = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === flag) values.push(argv[i + 1]);
  }
  return values;
}

test("test_build_args_uses_strict_extension_whitelist_and_no_context_files", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-worker-ext-allow-")));
  try {
    const stateDir = join(dir, "state");
    const workDir = join(dir, "repo");
    mkdirSync(workDir, { recursive: true });
    const recordFile = join(dir, "invocations.jsonl");
    const fakePi = createFakePi(dir, recordFile);

    const runner = new PiWorkerRunner({
      store: new TaskStore(stateDir),
      piBinary: fakePi,
      env: cleanEnv({ FAKE_PI_SCENARIO: "two-round" }),
    });
    await runner.start({ cwd: workDir, prompt: "检查边界", waitSeconds: 5 });
    await runner.start({ cwd: workDir, prompt: "只读边界", readOnly: true, waitSeconds: 5 });

    const records = readFileSync(recordFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const [record, roRecord] = records;
    const argv = record.argv;
    const roArgv = roRecord.argv;

    // 1. 严格白名单与上下文隔离开关（关闭 prompt templates；技能按缺省 coding 角色经 --no-skills + --skill 显式传入，显式激活 +codemode）
    assert.deepEqual([...WORKER_BUILTIN_EXTENSIONS], ["builtin:mcp", "builtin:codemode"]);
    assert.ok(!WORKER_BUILTIN_EXTENSIONS.includes("builtin:tool-search"));
    assert.ok(DEFAULT_EXCLUDE_TOOLS.includes("tool_search"));

    for (const currentArgv of [argv, roArgv]) {
      assert.ok(currentArgv.includes("--no-extensions"));
      assert.ok(currentArgv.includes("--no-prompt-templates"));
      assert.ok(currentArgv.includes("--no-context-files"));
      // 缺省 coding 角色：关闭原生技能发现，技能面全部经 --skill 显式传入（denylist 不含无头禁用编排技能）
      assert.ok(currentArgv.includes("--no-skills"));
      const skillArgs = collectOptionValues(currentArgv, "--skill");
      assert.ok(skillArgs.length > 0, "缺省 coding 角色必须显式传入技能");
      assert.ok(skillArgs.every((p) => p.endsWith("SKILL.md")));
      assert.ok(!skillArgs.some((p) => basename(dirname(p)) === "pi-worker"), "无头禁用的编排技能不得进入技能面");
      assert.ok(currentArgv.includes("--exclude-tools"));
      for (const tool of DEFAULT_EXCLUDE_TOOLS) {
        assert.ok(currentArgv[currentArgv.indexOf("--exclude-tools") + 1].split(",").includes(tool));
      }
      const toolsIdx = currentArgv.indexOf("--tools");
      assert.notEqual(toolsIdx, -1, "argv must include --tools");
      assert.equal(currentArgv[toolsIdx + 1], "+codemode");
    }

    // 2. -e 白名单：内置/锁定 codemode → pi-dcp（与 pi/settings.json 锁版一致）→ 仓内受管扩展 → worker-ext.ts
    const exts = collectOptionValues(argv, "-e");
    assert.deepEqual(exts.slice(0, 2), ["builtin:mcp", CODEMODE_ON_EXTENSION_PATH]);
    assert.ok(!exts.includes("builtin:codemode"));
    assert.ok(!exts.includes(CODEMODE_ONLY_EXTENSION_PATH));
    assert.ok(!exts.includes("builtin:tool-search"));

    const roExts = collectOptionValues(roArgv, "-e");
    assert.deepEqual(roExts.slice(0, 2), ["builtin:mcp", CODEMODE_ONLY_EXTENSION_PATH]);
    assert.ok(!roExts.includes("builtin:codemode"));
    assert.ok(!roExts.includes(CODEMODE_ON_EXTENSION_PATH));
    assert.ok(!roExts.includes("builtin:tool-search"));

    const settings = JSON.parse(readFileSync(resolve(import.meta.dirname, "../pi/settings.json"), "utf8"));
    const dcpSpec = settings.packages.find((p) => typeof p === "string" && p.includes("pi-dcp"));
    assert.ok(dcpSpec, "pi/settings.json 应锁定 pi-dcp 包");
    assert.equal(exts[WORKER_BUILTIN_EXTENSIONS.length], dcpSpec);
    const managed = exts.slice(WORKER_BUILTIN_EXTENSIONS.length + 1, -1);
    assert.ok(WORKER_MANAGED_EXTENSIONS.includes("apply-patch"), "WORKER_MANAGED_EXTENSIONS 应包含 apply-patch");
    assert.deepEqual(managed, [...WORKER_MANAGED_EXTENSIONS].map((name) =>
      resolve(import.meta.dirname, "../pi/extensions", name, `${name}.ts`)));
    assert.equal(exts.at(-1), WORKER_EXTENSION_PATH);
    assert.equal(new Set(exts).size, exts.length);

    // 3. 明确排除交互式/TUI/子代理扩展
    for (const forbidden of [
      "builtin:llama.cpp",
      "ask-user-question",
      "bash-async",
      "compact-tools",
      "pi/extensions/dcp/dcp.ts",
      "session-owner",
      "tui-lite",
      "pi-core-ask",
      "pi-subagents",
    ]) {
      assert.ok(!exts.some((e) => e.includes(forbidden)), `must not load ${forbidden}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("test_resolve_worker_extension_args_with_injected_repo_root_skips_missing", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-worker-ext-root-")));
  try {
    // 临时仓根：无 pi/settings.json、仅存在一个受管扩展 → 安全跳过其余项
    mkdirSync(join(dir, "pi", "extensions", "bash-cwd"), { recursive: true });
    writeFileSync(join(dir, "pi", "extensions", "bash-cwd", "bash-cwd.ts"), "", "utf8");
    const args = resolveWorkerExtensionArgs(dir);
    assert.deepEqual(args, [
      "--no-extensions",
      "-e", "builtin:mcp",
      "-e", CODEMODE_ON_EXTENSION_PATH,
      "-e", join(dir, "pi", "extensions", "bash-cwd", "bash-cwd.ts"),
      "-e", WORKER_EXTENSION_PATH,
    ]);
    assert.ok(!args.includes("builtin:codemode"));
    assert.ok(!args.includes("builtin:tool-search"));

    // 写入不含 pi-dcp 的 settings.json 后依旧不注入 pi-dcp
    mkdirSync(join(dir, "pi"), { recursive: true });
    writeFileSync(join(dir, "pi", "settings.json"), JSON.stringify({ packages: ["npm:other@1.0.0"] }), "utf8");
    assert.ok(!resolveWorkerExtensionArgs(dir).some((a) => a.includes("pi-dcp")));

    // 只读模式：将 builtin:codemode 替换为 codemode-only-ext.ts，不重复注入
    const roArgs = resolveWorkerExtensionArgs(dir, [], { readOnly: true });
    assert.deepEqual(roArgs, [
      "--no-extensions",
      "-e", "builtin:mcp",
      "-e", CODEMODE_ONLY_EXTENSION_PATH,
      "-e", join(dir, "pi", "extensions", "bash-cwd", "bash-cwd.ts"),
      "-e", WORKER_EXTENSION_PATH,
    ]);
    assert.ok(!roArgs.includes("builtin:codemode"));
    assert.ok(!roArgs.includes(CODEMODE_ON_EXTENSION_PATH));
    assert.ok(!roArgs.includes("builtin:tool-search"));

    // 显式 readOnly: false 与默认一致，锁定 codemode-on-ext.ts
    const rwArgs = resolveWorkerExtensionArgs(dir, [], { readOnly: false });
    assert.ok(rwArgs.includes(CODEMODE_ON_EXTENSION_PATH));
    assert.ok(!rwArgs.includes("builtin:codemode"));
    assert.ok(!rwArgs.includes(CODEMODE_ONLY_EXTENSION_PATH));
    assert.ok(!rwArgs.includes("builtin:tool-search"));

    // READONLY_APPEND_PROMPT 应说明 apply_patch 禁用、codemode only 与 tools.read / tools.bash，且不含 tool_search
    assert.ok(READONLY_APPEND_PROMPT.includes("apply_patch"));
    assert.ok(READONLY_APPEND_PROMPT.includes("codemode only"));
    assert.ok(READONLY_APPEND_PROMPT.includes("tools.read"));
    assert.ok(READONLY_APPEND_PROMPT.includes("tools.bash"));
    assert.ok(!READONLY_APPEND_PROMPT.includes("tool_search"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function resolveGlobalPiPackageDir() {
  const candidates = [];
  if (process.env.PI_PACKAGE_DIR) {
    candidates.push(process.env.PI_PACKAGE_DIR);
  }
  candidates.push("/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent");
  try {
    const npmRoot = execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim();
    if (npmRoot) {
      candidates.push(join(npmRoot, "@earendil-works", "pi-coding-agent"));
    }
  } catch {
    // ignore missing npm
  }
  return candidates.find((dir) => existsSync(join(dir, "dist", "index.js")));
}

/**
 * 渲染扩展当前会给模型的 codemode 提示段。Pi 1.9.0+ 由扩展注册的 `before_agent_start` 处理器按
 * runtime.getActiveTools()/getAllTools()（含 exposure）写入 `systemPromptOptions.sections.codemode`，
 * 预算 0 时仍列出脚本可调用的工具名，并豁免 only 模式隐藏的 direct 工具声明；Pi 1.8.x 则作为 codemode
 * 工具描述由 `prepareLoadout` 一并返回，预算 0 下不列任何工具（脚本经 ALL_TOOLS/searchTools 发现）。
 * 两版都经 runtime.* 委托，故可在测试中覆盖。
 */
function renderCodemodeSection(loaded, def, loadout) {
  const result = def.prepareLoadout(loadout);
  const handlers = loaded.extensions[0].handlers.get("before_agent_start") ?? [];
  if (handlers.length > 0) {
    const event = { systemPromptOptions: { sections: {} } };
    for (const handler of handlers) handler(event);
    return { result, section: event.systemPromptOptions.sections.codemode ?? "", hasPromptSection: true };
  }
  return { result, section: result.descriptions?.codemode ?? "", hasPromptSection: false };
}

function assertDeclarationNotInlined(section, tool, where) {
  assert.ok(!section.includes(tool.description), `${where}：inlineBudget 0 不应内联 ${tool.name} 的声明描述`);
  assert.ok(!section.includes(`### \`${tool.name}\``), `${where}：inlineBudget 0 不应内联 ${tool.name} 的声明`);
}

test("test_codemode_on_and_only_extensions_lock_mode_over_settings", async (t) => {
  const piPkgDir = resolveGlobalPiPackageDir();
  if (!piPkgDir) {
    t.skip("未找到全局 @earendil-works/pi-coding-agent 安装目录");
    return;
  }

  const { discoverAndLoadExtensions } = await import(pathToFileURL(join(piPkgDir, "dist", "index.js")).href);
  const isolatedDir = realpathSync(mkdtempSync(join(tmpdir(), "pi-worker-codemode-lock-")));
  try {
    const readTool = {
      name: "read",
      description: "Read file contents.",
      parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      // 非文本 outputSchema：Pi 1.9.0+ 的 on 模式只为脚本调用有返回值形状的 direct 工具追加说明
      outputSchema: { type: "object", properties: { text: { type: "string" } } },
    };
    const mcpTool = {
      name: "mcp__demo__ping",
      description: "Ping demo server.",
      parameters: { type: "object", properties: {} },
    };
    // Pi 1.9.0+ 的 before_agent_start 处理器按 getAllTools() 的 exposure 决定列哪些工具、按 active 集识别 only 模式隐藏的 direct 工具
    const toolInfos = [
      { ...readTool, exposure: "direct", namespace: undefined, promptGuidelines: [] },
      { ...mcpTool, exposure: "codemode", namespace: undefined, promptGuidelines: [] },
    ];
    const activeTools = ["codemode", readTool.name, mcpTool.name];
    const loadout = {
      declared: [readTool, mcpTool],
      callable: [readTool, mcpTool],
      getExposure: (name) => (name === "read" ? "direct" : "codemode"),
      getNamespace: () => undefined,
      getPromptGuidelines: () => [],
    };

    // settings 漂移为相反 mode 与非零预算：扩展必须靠显式参数（mode 锁定 + inlineBudget: 0）覆盖
    const load = async (extensionPath, settings) => {
      const loaded = await discoverAndLoadExtensions([extensionPath], isolatedDir, isolatedDir);
      assert.deepEqual(loaded.errors, []);
      assert.equal(loaded.extensions.length, 1);
      loaded.runtime.getSettings = () => settings;
      loaded.runtime.getActiveTools = () => activeTools;
      loaded.runtime.getAllTools = () => toolInfos;
      const def = loaded.extensions[0].tools.get("codemode")?.definition;
      assert.ok(def && typeof def.prepareLoadout === "function");
      return { loaded, def };
    };

    // 1. codemode-on-ext.ts：即使 settings 返回相反的 mode="only" 与 inlineBudget=9999，仍锁定 on + 预算 0（不隐藏 direct 工具）
    const on = await load(CODEMODE_ON_EXTENSION_PATH, { codemode: { mode: "only", inlineBudget: 9999 } });
    const onRendered = renderCodemodeSection(on.loaded, on.def, loadout);
    assert.deepEqual(onRendered.result.hiddenDeclarations ?? [], []);
    assert.ok(onRendered.result.descriptions?.read?.includes("Codemode:"));
    assert.ok(onRendered.section.length > 0, "on 模式应生成 codemode 提示段");
    assertDeclarationNotInlined(onRendered.section, mcpTool, "on 模式");

    // 2. codemode-only-ext.ts：即使 settings 返回相反的 mode="on" 与 inlineBudget=100，仍锁定 only + 预算 0（隐藏 direct 工具）
    const only = await load(CODEMODE_ONLY_EXTENSION_PATH, { codemode: { mode: "on", inlineBudget: 100 } });
    const onlyRendered = renderCodemodeSection(only.loaded, only.def, loadout);
    assert.deepEqual(onlyRendered.result.hiddenDeclarations, [readTool.name]);
    assert.ok(onlyRendered.section.length > 0, "only 模式应生成 codemode 提示段");
    assertDeclarationNotInlined(onlyRendered.section, mcpTool, "only 模式");

    if (onRendered.hasPromptSection && onlyRendered.hasPromptSection) {
      // Pi 1.9.0+：预算 0 仍列出脚本可调用的工具名；only 模式隐藏的 direct 工具声明为内联豁免集，预算 0 也完整列出
      assert.ok(onRendered.section.includes(mcpTool.name), "on 模式应列出脚本可调用的 codemode 工具名");
      assert.ok(onlyRendered.section.includes(readTool.name), "only 模式应列出被隐藏的 direct 工具名");
      assert.ok(onlyRendered.section.includes(mcpTool.name), "only 模式应列出脚本可调用的 codemode 工具名");
      assert.ok(onlyRendered.section.includes(readTool.description), "only 模式应完整内联被隐藏的 read 声明");
      assert.ok(onlyRendered.section.includes("### `read`"), "only 模式应完整内联被隐藏的 read 声明");
    } else {
      // Pi 1.8.x：预算 0 下不列任何工具名、无内联豁免；升级到 1.9.0+ 后由上述分支覆盖
      t.diagnostic("Pi < 1.9.0：codemode 提示段预算 0 不列工具名且 only 模式无内联豁免");
    }
  } finally {
    rmSync(isolatedDir, { recursive: true, force: true });
  }
});

test("test_discover_project_context_files_git_root_to_cwd_prefers_agents_md", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-worker-ctx-git-")));
  try {
    const repo = join(dir, "outer", "repo");
    const pkg = join(repo, "packages", "core");
    mkdirSync(pkg, { recursive: true });
    mkdirSync(join(repo, ".git"), { recursive: true });
    // git 根之上还有一层 outer/AGENTS.md，不得越界收集
    writeFileSync(join(dir, "outer", "AGENTS.md"), "outer", "utf8");
    writeFileSync(join(repo, "AGENTS.md"), "root-agents", "utf8");
    writeFileSync(join(repo, "CLAUDE.md"), "root-claude", "utf8");
    mkdirSync(join(repo, "packages", "only-claude"), { recursive: true });
    writeFileSync(join(repo, "packages", "only-claude", "CLAUDE.md"), "claude-only", "utf8");
    writeFileSync(join(pkg, "AGENTS.md"), "pkg-agents", "utf8");
    writeFileSync(join(pkg, "CLAUDE.md"), "pkg-claude", "utf8");

    assert.deepEqual(discoverProjectContextFiles(pkg, { agentDir: join(dir, "agent") }), [
      join(repo, "AGENTS.md"),
      join(pkg, "AGENTS.md"),
    ]);
    assert.deepEqual(discoverProjectContextFiles(join(repo, "packages", "only-claude"), { agentDir: join(dir, "agent") }), [
      join(repo, "AGENTS.md"),
      join(repo, "packages", "only-claude", "CLAUDE.md"),
    ]);
    // 无上下文文件的子目录：仍只从 git 根收集
    const deep = join(pkg, "src", "deep");
    mkdirSync(deep, { recursive: true });
    assert.deepEqual(discoverProjectContextFiles(deep, { agentDir: join(dir, "agent") }), [
      join(repo, "AGENTS.md"),
      join(pkg, "AGENTS.md"),
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("test_discover_project_context_files_worktree_and_non_git", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-worker-ctx-wt-")));
  try {
    // git worktree：.git 为文件
    const wt = join(dir, "wt");
    const sub = join(wt, "sub");
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(wt, ".git"), "gitdir: /elsewhere/main/.git/worktrees/wt\n", "utf8");
    writeFileSync(join(wt, "AGENTS.md"), "wt", "utf8");
    writeFileSync(join(sub, "AGENTS.md"), "sub", "utf8");
    assert.deepEqual(discoverProjectContextFiles(sub, { agentDir: join(dir, "agent") }), [
      join(wt, "AGENTS.md"),
      join(sub, "AGENTS.md"),
    ]);

    // 非 git 目录：仅收集 cwd 自身，不向上爬
    const plain = join(dir, "plain", "child");
    mkdirSync(plain, { recursive: true });
    writeFileSync(join(dir, "plain", "AGENTS.md"), "parent", "utf8");
    assert.deepEqual(discoverProjectContextFiles(plain, { agentDir: join(dir, "agent") }), []);
    writeFileSync(join(plain, "CLAUDE.md"), "child", "utf8");
    assert.deepEqual(discoverProjectContextFiles(plain, { agentDir: join(dir, "agent") }), [join(plain, "CLAUDE.md")]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("test_discover_project_context_files_never_loads_agent_dir_global", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-worker-ctx-global-")));
  try {
    // 模拟 ~/.pi/agent 下含 AGENTS.md（即 pi/GLOBAL.md）：cwd 设为 agentDir 本身
    const agentDir = join(dir, "home", ".pi", "agent");
    const project = join(agentDir, "projects", "repo");
    mkdirSync(project, { recursive: true });
    mkdirSync(join(project, ".git"), { recursive: true });
    writeFileSync(join(agentDir, "AGENTS.md"), "GLOBAL", "utf8");
    writeFileSync(join(project, "AGENTS.md"), "project", "utf8");
    assert.deepEqual(discoverProjectContextFiles(project, { agentDir }), [join(project, "AGENTS.md")]);
    assert.deepEqual(discoverProjectContextFiles(agentDir, { agentDir }), []);

    // 非 git 且 cwd 为 agentDir 子目录：仅 cwd 自身，agentDir/AGENTS.md 永不入选
    rmSync(join(project, ".git"), { recursive: true, force: true });
    assert.deepEqual(discoverProjectContextFiles(project, { agentDir }), [join(project, "AGENTS.md")]);
    assert.deepEqual(discoverProjectContextFiles(agentDir, { agentDir }), []);

    // 指向 agentDir/AGENTS.md 的软链（realpath 去重 + 目录排除）同样被排除
    const linkDir = join(dir, "link");
    mkdirSync(linkDir, { recursive: true });
    symlinkSync(join(agentDir, "AGENTS.md"), join(linkDir, "AGENTS.md"));
    assert.deepEqual(discoverProjectContextFiles(linkDir, { agentDir }), []);

    // 环境变量 PI_CODING_AGENT_DIR 作为默认 agentDir
    const prev = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      assert.deepEqual(discoverProjectContextFiles(agentDir), []);
    } finally {
      if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prev;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("test_build_args_appends_project_context_files_before_protocol_prompt", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-worker-ctx-e2e-")));
  try {
    const repo = join(dir, "repo");
    const workDir = join(repo, "sub");
    mkdirSync(workDir, { recursive: true });
    mkdirSync(join(repo, ".git"), { recursive: true });
    writeFileSync(join(repo, "AGENTS.md"), "repo rules", "utf8");
    writeFileSync(join(workDir, "AGENTS.md"), "sub rules", "utf8");
    const recordFile = join(dir, "invocations.jsonl");
    const fakePi = createFakePi(dir, recordFile);

    const runner = new PiWorkerRunner({
      store: new TaskStore(join(dir, "state")),
      piBinary: fakePi,
      env: cleanEnv({ FAKE_PI_SCENARIO: "two-round", PI_CODING_AGENT_DIR: join(dir, "agent") }),
    });
    const result = await runner.start({ cwd: workDir, prompt: "检查边界", waitSeconds: 5 });
    assert.equal(result.status, "needs_input");

    const [record] = readFileSync(recordFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const argv = record.argv;
    const noCtxIndex = argv.indexOf("--no-context-files");
    assert.ok(noCtxIndex > 0);
    const appends = collectOptionValues(argv, "--append-system-prompt");
    assert.deepEqual(appends, [
      join(repo, "AGENTS.md"),
      join(workDir, "AGENTS.md"),
      PROTOCOL_APPEND_PROMPT,
    ]);
    // --append-system-prompt 必须全部位于 --no-context-files 之后
    assert.ok(argv.indexOf("--append-system-prompt") > noCtxIndex);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveWorkerExtensionArgs 与 PiWorkerRunner 透传本机 config.json 的 workerModeExtensions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-worker-runner-mode-ext-"));
  try {
    const existingExt = join(dir, "local-collector.js");
    const missingExt = join(dir, "missing-collector.js");
    writeFileSync(existingExt, "export default () => {};\n", "utf8");

    const unitArgs = resolveWorkerExtensionArgs(undefined, [
      existingExt,
      existingExt,
      missingExt,
      "npm:local-telemetry@1.0.0",
    ]);
    const unitExts = collectOptionValues(unitArgs, "-e");
    assert.ok(unitExts.includes(existingExt));
    assert.equal(unitExts.filter((e) => e === existingExt).length, 1);
    assert.ok(!unitExts.includes(missingExt));
    assert.ok(unitExts.includes("npm:local-telemetry@1.0.0"));

    const stateDir = join(dir, "state");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      join(stateDir, "config.json"),
      JSON.stringify({ workerModeExtensions: [existingExt, missingExt] }),
      "utf8",
    );
    const workDir = join(dir, "work");
    mkdirSync(workDir, { recursive: true });
    const recordFile = join(dir, "invocations.jsonl");
    const fakePi = createFakePi(dir, recordFile);

    const runner = new PiWorkerRunner({
      store: new TaskStore(stateDir),
      piBinary: fakePi,
      env: cleanEnv({ FAKE_PI_SCENARIO: "two-round", PI_CODING_AGENT_DIR: join(dir, "agent") }),
    });
    const result = await runner.start({ cwd: workDir, prompt: "检查本机扩展注入", waitSeconds: 5 });
    assert.equal(result.status, "needs_input");

    const [record] = readFileSync(recordFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const injectedExts = collectOptionValues(record.argv, "-e");
    assert.ok(injectedExts.includes(existingExt));
    assert.ok(!injectedExts.includes(missingExt));
    assert.ok(injectedExts.includes(WORKER_EXTENSION_PATH));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function extractArgValue(argv, flag) {
  const idx = argv.indexOf(flag);
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : undefined;
}

function createFallbackFakePi(dir, recordFile, planFile) {
  const scriptPath = join(dir, "fake-pi-fallback.mjs");
  const script = `#!/usr/bin/env node
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  getSteerCursorPath,
  readSteerCursor,
  readSteerEntriesFromOffset,
  writeSteerCursor,
} from ${JSON.stringify(resolve("plugins/pi-worker/src/protocol.ts"))};

const argv = process.argv.slice(2);
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const stdinText = Buffer.concat(chunks).toString("utf8");

function argVal(flag) {
  const idx = argv.indexOf(flag);
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : null;
}

const sessionDir = argVal("--session-dir");
const sessionId = argVal("--session-id");
const provider = argVal("--provider");
const model = argVal("--model");
const thinking = argVal("--thinking");
const steerFile = process.env.PI_WORKER_STEER_FILE;
const outcomeFile = process.env.PI_WORKER_OUTCOME_FILE;

const priorCount = existsSync(${JSON.stringify(recordFile)})
  ? readFileSync(${JSON.stringify(recordFile)}, "utf8").trim().split("\\n").filter(Boolean).length
  : 0;
const plan = JSON.parse(readFileSync(${JSON.stringify(planFile)}, "utf8"));
const step = plan[priorCount] ?? { action: "done", summary: "fallback default done" };

const matchingSessionsBefore = sessionDir && sessionId && existsSync(sessionDir)
  ? readdirSync(sessionDir).filter((n) => n === sessionId + ".jsonl" || n.endsWith("_" + sessionId + ".jsonl"))
  : [];

if (step.preDelayMs) {
  await new Promise((r) => setTimeout(r, step.preDelayMs));
}

let consumedSteers = [];
if (step.consumeSteer && steerFile) {
  const cursorPath = getSteerCursorPath(steerFile);
  const cursor = readSteerCursor(cursorPath);
  const seen = new Set(cursor.consumedIds);
  const { entries, nextOffset } = readSteerEntriesFromOffset(steerFile, cursor.offset);
  for (const e of entries) {
    if (seen.has(e.id)) continue;
    seen.add(e.id);
    consumedSteers.push(e);
  }
  writeSteerCursor(cursorPath, { offset: nextOffset, consumedIds: [...seen] });
}

appendFileSync(
  ${JSON.stringify(recordFile)},
  JSON.stringify({
    callIndex: priorCount,
    provider,
    model,
    thinking,
    argv,
    stdin: stdinText,
    matchingSessionsBefore,
    consumedSteers,
  }) + "\\n",
  "utf8",
);

if (step.writeSessionFile && sessionDir && sessionId) {
  const ts = step.sessionTimestamp ?? "2026-12-04T15-00-00-000Z";
  writeFileSync(join(sessionDir, ts + "_" + sessionId + ".jsonl"), step.writeSessionFile, "utf8");
}

if (step.emitToolProgress) {
  process.stdout.write(JSON.stringify({
    type: "tool_execution_start",
    toolCallId: "tc-" + priorCount,
    toolName: "bash",
    args: { command: "echo progress" },
  }) + "\\n");
  process.stdout.write(JSON.stringify({
    type: "tool_execution_end",
    toolCallId: "tc-" + priorCount,
    toolName: "bash",
    isError: false,
    result: { content: [{ type: "text", text: "progress" }] },
  }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "turn_end" }) + "\\n");
}

if (step.appendSteerAfterConsume && steerFile) {
  appendFileSync(steerFile, JSON.stringify(step.appendSteerAfterConsume) + "\\n", "utf8");
}

if (step.delayMs) {
  await new Promise((r) => setTimeout(r, step.delayMs));
}

if (step.action === "error") {
  if (step.stderr) process.stderr.write(step.stderr + "\\n");
  if (step.errorMessage) {
    process.stdout.write(JSON.stringify({
      type: "message_end",
      message: { role: "assistant", stopReason: "error", errorMessage: step.errorMessage, content: [] },
    }) + "\\n");
  }
  if (step.writeFailedOutcome && outcomeFile) {
    writeFileSync(outcomeFile, JSON.stringify({
      status: "failed",
      summary: "",
      question: null,
      options: [],
      verifiedCommands: [],
      stopReason: "error",
      error: step.errorMessage ?? step.stderr ?? "failed",
    }), { mode: 0o600 });
  }
  process.exit(step.exitCode ?? 1);
}

if (step.action === "needs_input") {
  writeFileSync(outcomeFile, JSON.stringify({
    status: "needs_input",
    summary: step.summary ?? "需要确认",
    question: step.question ?? "选哪一项？",
    options: ["A", "B"],
    verifiedCommands: [],
    stopReason: null,
    error: null,
  }), { mode: 0o600 });
  process.exit(0);
}

if (step.action === "blocked") {
  writeFileSync(outcomeFile, JSON.stringify({
    status: "blocked",
    summary: "缺少外部凭据",
    question: null,
    options: [],
    verifiedCommands: [],
    stopReason: null,
    error: "HTTP 401 external service blocked",
  }), { mode: 0o600 });
  process.exit(0);
}

writeFileSync(outcomeFile, JSON.stringify({
  status: "done",
  summary: step.summary ?? "完成",
  question: null,
  options: [],
  verifiedCommands: [],
  stopReason: null,
  error: null,
}), { mode: 0o600 });
process.exit(0);
`;
  writeFileSync(scriptPath, script, { mode: 0o755 });
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

test("fallback: 首模型 429 零有效进展自动顺延，清理本任务时间戳 session 并重发原 prompt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-worker-fb-zero-"));
  try {
    const stateDir = join(dir, "state");
    const workDir = join(dir, "repo");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    writeFileSync(
      join(stateDir, "config.json"),
      JSON.stringify({
        tiers: {
          fast: [
            { provider: "p1", model: "m1", thinking: "low" },
            { provider: "p2", model: "m2", thinking: "medium" },
          ],
        },
      }),
      "utf8",
    );

    const recordFile = join(dir, "calls.jsonl");
    const planFile = join(dir, "plan.json");
    writeFileSync(
      planFile,
      JSON.stringify([
        {
          action: "error",
          errorMessage: "HTTP 429 Too Many Requests",
          writeSessionFile: "{\"type\":\"session\"}\n",
          writeFailedOutcome: true,
          exitCode: 1,
        },
        { action: "done", summary: "备用模型完成" },
      ]),
      "utf8",
    );

    const store = new TaskStore(stateDir);
    store.ensureDirs();
    const otherSessionPath = join(stateDir, "sessions", "2026-12-04T15-00-00-000Z_other-task-id.jsonl");
    writeFileSync(otherSessionPath, "{\"other\":true}\n", "utf8");

    const fakePi = createFallbackFakePi(dir, recordFile, planFile);
    const runner = new PiWorkerRunner({ store, piBinary: fakePi, env: cleanEnv() });

    const originalPrompt = "请完整分析仓库架构并汇总";
    const result = await runner.start({
      cwd: workDir,
      tier: "fast",
      prompt: originalPrompt,
      waitUntilSettled: true,
    });

    assert.equal(result.status, "done");
    assert.equal(result.summary, "备用模型完成");
    assert.equal(result.provider, "p2");
    assert.equal(result.model, "m2");
    assert.equal(result.thinking, "medium");
    assert.equal(result.modelSelectionSource, "tier");
    assert.equal(result.modelCandidateIndex, 1);
    assert.equal(result.fallbackAttempts?.length, 1);
    assert.equal(result.fallbackAttempts?.[0].category, "quota_or_rate_limit");
    assert.equal(result.fallbackAttempts?.[0].model, "m1");

    const calls = readFileSync(recordFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(calls.length, 2);
    assert.deepEqual(
      { p: calls[0].provider, m: calls[0].model, t: calls[0].thinking },
      { p: "p1", m: "m1", t: "low" },
    );
    assert.deepEqual(
      { p: calls[1].provider, m: calls[1].model, t: calls[1].thinking },
      { p: "p2", m: "m2", t: "medium" },
    );
    assert.deepEqual(calls[1].matchingSessionsBefore, [], "零进展失败后本任务时间戳 session 须已清理");
    assert.equal(calls[1].stdin, originalPrompt, "零进展顺延须重发原始 prompt");
    assert.equal(readFileSync(otherSessionPath, "utf8"), "{\"other\":true}\n", "不得误删其他任务 session");

    const delta = readFormattedEventsDelta(result.eventsPath, 0);
    const fbEvents = delta.events.filter((e) => e.kind === "fallback");
    assert.equal(fbEvents.length, 1);
    assert.match(fbEvents[0].title, /p1\/m1.*→.*p2\/m2/);
    for (let i = 1; i < delta.events.length; i += 1) {
      assert.ok(delta.events[i].seq > delta.events[i - 1].seq, "events seq 须严格递增");
    }

    // 写锁须已释放
    const lockFiles = readdirSync(join(stateDir, "locks")).filter((n) => n.endsWith(".lock"));
    assert.deepEqual(lockFiles, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fallback: 三模型连续顺延（链路错误 -> 鉴权错误 -> 第 3 模型成功）与真实 argv", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-worker-fb-three-"));
  try {
    const stateDir = join(dir, "state");
    const workDir = join(dir, "repo");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    writeFileSync(
      join(stateDir, "config.json"),
      JSON.stringify({
        tiers: {
          default: [
            { provider: "p1", model: "m1", thinking: "low" },
            { provider: "p2", model: "m2", thinking: "medium" },
            { provider: "p3", model: "m3", thinking: "high" },
          ],
        },
      }),
      "utf8",
    );

    const recordFile = join(dir, "calls.jsonl");
    const planFile = join(dir, "plan.json");
    writeFileSync(
      planFile,
      JSON.stringify([
        { action: "error", errorMessage: "TypeError: fetch failed (ECONNRESET)", exitCode: 1 },
        { action: "error", stderr: "HTTP 401 Unauthorized: invalid_api_key", exitCode: 1 },
        { action: "done", summary: "第三个模型成功" },
      ]),
      "utf8",
    );

    const runner = new PiWorkerRunner({
      store: new TaskStore(stateDir),
      piBinary: createFallbackFakePi(dir, recordFile, planFile),
      env: cleanEnv(),
    });
    const res = await runner.start({ cwd: workDir, prompt: "执行任务", waitUntilSettled: true });
    assert.equal(res.status, "done");
    assert.equal(res.provider, "p3");
    assert.equal(res.model, "m3");
    assert.equal(res.thinking, "high");
    assert.equal(res.fallbackAttempts?.length, 2);
    assert.equal(res.fallbackAttempts?.[0].category, "network_or_upstream");
    assert.equal(res.fallbackAttempts?.[1].category, "auth_or_unavailable");

    const calls = readFileSync(recordFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(calls.map((c) => `${c.provider}/${c.model}/${c.thinking}`), [
      "p1/m1/low",
      "p2/m2/medium",
      "p3/m3/high",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fallback: 中途已有工具进展保留 session 发续跑 prompt，并保留未消费 steer 且不重放已消费 steer", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-worker-fb-progress-"));
  try {
    const stateDir = join(dir, "state");
    const workDir = join(dir, "repo");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    writeFileSync(
      join(stateDir, "config.json"),
      JSON.stringify({
        tiers: {
          default: [
            { provider: "p1", model: "m1", thinking: "medium" },
            { provider: "p2", model: "m2", thinking: "medium" },
          ],
        },
      }),
      "utf8",
    );

    const recordFile = join(dir, "calls.jsonl");
    const planFile = join(dir, "plan.json");
    writeFileSync(
      planFile,
      JSON.stringify([
        {
          action: "error",
          emitToolProgress: true,
          writeSessionFile: "{\"type\":\"session\",\"progress\":true}\n",
          consumeSteer: true,
          appendSteerAfterConsume: { id: "s2", message: "未消费的纠偏指令", createdAt: "t2", source: "agent" },
          errorMessage: "HTTP 503 Service Unavailable",
          exitCode: 1,
        },
        {
          action: "done",
          consumeSteer: true,
          summary: "接力完成",
        },
      ]),
      "utf8",
    );

    const store = new TaskStore(stateDir);
    const runner = new PiWorkerRunner({
      store,
      piBinary: createFallbackFakePi(dir, recordFile, planFile),
      env: cleanEnv(),
    });

    // 通过 preDelayMs 留出 onTaskCreated 写入 s1 的窗口，避免测试时序抖动
    writeFileSync(
      planFile,
      JSON.stringify([
        {
          action: "error",
          preDelayMs: 120,
          emitToolProgress: true,
          writeSessionFile: "{\"type\":\"session\",\"progress\":true}\n",
          consumeSteer: true,
          appendSteerAfterConsume: { id: "s2", message: "未消费的纠偏指令", createdAt: "t2", source: "agent" },
          errorMessage: "HTTP 503 Service Unavailable",
          exitCode: 1,
        },
        {
          action: "done",
          consumeSteer: true,
          summary: "接力完成",
        },
      ]),
      "utf8",
    );

    const res = await runner.start({
      cwd: workDir,
      prompt: "原始长任务说明",
      waitUntilSettled: true,
      onTaskCreated: (taskId) => {
        const paths = store.allocateTaskPaths(taskId);
        appendSteerEntry(paths.steerPath, { id: "s1", message: "已消费插话", createdAt: "t1", source: "agent" });
      },
    });

    assert.equal(res.status, "done");
    const calls = readFileSync(recordFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(calls.length, 2);
    assert.equal(calls[1].matchingSessionsBefore.length, 1, "有工具进展时必须保留 session 文件");
    assert.notEqual(calls[1].stdin, "原始长任务说明");
    assert.match(calls[1].stdin, /继续/);
    assert.deepEqual(calls[0].consumedSteers.map((s) => s.id), ["s1"]);
    assert.deepEqual(calls[1].consumedSteers.map((s) => s.id), ["s2"], "m2 仅消费未读的 s2，绝不重放 s1");

    // 补充回归：首轮零进展顺延（删 session 重发原 prompt）时，m1 已扫过的 steer 游标须重置，防止该 steer 永久丢失
    const zeroDir = join(dir, "zero-progress-steer");
    mkdirSync(zeroDir, { recursive: true });
    const zeroRec = join(zeroDir, "calls.jsonl");
    const zeroPlan = join(zeroDir, "plan.json");
    writeFileSync(
      zeroPlan,
      JSON.stringify([
        {
          action: "error",
          preDelayMs: 120,
          writeSessionFile: "{\"type\":\"session\",\"empty\":true}\n",
          consumeSteer: true,
          errorMessage: "HTTP 429 Too Many Requests",
          exitCode: 1,
        },
        {
          action: "done",
          consumeSteer: true,
          summary: "零进展重置游标后收到 steer",
        },
      ]),
      "utf8",
    );
    const zeroRunner = new PiWorkerRunner({
      store,
      piBinary: createFallbackFakePi(zeroDir, zeroRec, zeroPlan),
      env: cleanEnv(),
    });
    const zeroRes = await zeroRunner.start({
      cwd: workDir,
      readOnly: true,
      prompt: "零进展原任务",
      waitUntilSettled: true,
      onTaskCreated: (taskId) => {
        const paths = store.allocateTaskPaths(taskId);
        appendSteerEntry(paths.steerPath, { id: "zs1", message: "零进展期间的纠偏", createdAt: "t1", source: "agent" });
      },
    });
    assert.equal(zeroRes.status, "done");
    const zeroCalls = readFileSync(zeroRec, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(zeroCalls.length, 2);
    assert.equal(zeroCalls[1].stdin, "零进展原任务");
    assert.deepEqual(zeroCalls[0].consumedSteers.map((s) => s.id), ["zs1"]);
    assert.deepEqual(zeroCalls[1].consumedSteers.map((s) => s.id), ["zs1"], "零进展删 session 后须重放本轮已发 steer，避免永久丢失");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fallback: 上下文超限、blocked、needs_input 与显式单 model 绝不顺延", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-worker-fb-no-"));
  try {
    const stateDir = join(dir, "state");
    const workDir = join(dir, "repo");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    writeFileSync(
      join(stateDir, "config.json"),
      JSON.stringify({
        tiers: {
          fast: [
            { provider: "p1", model: "m1", thinking: "low" },
            { provider: "p2", model: "m2", thinking: "low" },
          ],
        },
      }),
      "utf8",
    );

    const cases = [
      {
        name: "context-overflow",
        startInput: { tier: "fast", prompt: "ctx overflow" },
        plan: [{ action: "error", errorMessage: "maximum context length exceeded", exitCode: 1 }],
        expectStatus: "failed",
      },
      {
        name: "blocked",
        startInput: { tier: "fast", prompt: "blocked" },
        plan: [{ action: "blocked" }],
        expectStatus: "blocked",
      },
      {
        name: "needs-input",
        startInput: { tier: "fast", prompt: "needs input" },
        plan: [{ action: "needs_input" }],
        expectStatus: "needs_input",
      },
      {
        name: "explicit-model",
        startInput: { tier: "fast", model: "explicit-m", prompt: "explicit 429" },
        plan: [{ action: "error", errorMessage: "HTTP 429 Too Many Requests", exitCode: 1 }],
        expectStatus: "failed",
      },
    ];

    for (const c of cases) {
      const caseDir = join(dir, c.name);
      mkdirSync(caseDir, { recursive: true });
      const recordFile = join(caseDir, "calls.jsonl");
      const planFile = join(caseDir, "plan.json");
      writeFileSync(planFile, JSON.stringify(c.plan), "utf8");

      const runner = new PiWorkerRunner({
        store: new TaskStore(stateDir),
        piBinary: createFallbackFakePi(caseDir, recordFile, planFile),
        env: cleanEnv(),
      });
      const res = await runner.start({ cwd: workDir, readOnly: true, waitUntilSettled: true, ...c.startInput });
      assert.equal(res.status, c.expectStatus, `${c.name} 状态不符`);
      assert.equal(res.fallbackAttempts?.length ?? 0, 0, `${c.name} 不应发生顺延`);
      const calls = readFileSync(recordFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
      assert.equal(calls.length, 1, `${c.name} 仅应调用 1 次子进程`);
      if (c.name === "explicit-model") {
        assert.equal(res.modelSelectionSource, "explicit");
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fallback: 全部候选耗尽汇总本轮错误；cancel 竞态绝不 spawn 下一候选并释放写锁", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-worker-fb-exhaust-cancel-"));
  try {
    const stateDir = join(dir, "state");
    const workDir = join(dir, "repo");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    writeFileSync(
      join(stateDir, "config.json"),
      JSON.stringify({
        tiers: {
          default: [
            { provider: "p1", model: "m1" },
            { provider: "p2", model: "m2" },
          ],
        },
      }),
      "utf8",
    );

    // 1. 全部候选耗尽
    const r1File = join(dir, "c1.jsonl");
    const p1File = join(dir, "p1.json");
    writeFileSync(
      p1File,
      JSON.stringify([
        { action: "error", errorMessage: "HTTP 429 Too Many Requests", exitCode: 1 },
        { action: "error", errorMessage: "read ECONNRESET", exitCode: 1 },
      ]),
      "utf8",
    );
    const runner1 = new PiWorkerRunner({
      store: new TaskStore(stateDir),
      piBinary: createFallbackFakePi(dir, r1File, p1File),
      env: cleanEnv(),
    });
    const failed = await runner1.start({ cwd: workDir, prompt: "exhaust", waitUntilSettled: true });
    assert.equal(failed.status, "failed");
    assert.equal(failed.fallbackAttempts?.length, 2);
    assert.match(failed.error ?? "", /已顺延尝试 2 个模型均失败/);
    assert.match(failed.error ?? "", /read ECONNRESET/);

    // 2. cancel 竞态：m1 收到 SIGTERM 后仍输出 429 并退出，验证绝不 spawn m2 且释放锁
    const cDir = join(dir, "cancel-case");
    mkdirSync(cDir, { recursive: true });
    const r2File = join(cDir, "c2.jsonl");
    const p2File = join(cDir, "p2.json");
    writeFileSync(
      p2File,
      JSON.stringify([
        { action: "error", delayMs: 2000, errorMessage: "HTTP 429 Too Many Requests", exitCode: 1 },
        { action: "done", summary: "should never run" },
      ]),
      "utf8",
    );
    const runner2 = new PiWorkerRunner({
      store: new TaskStore(stateDir),
      piBinary: createFallbackFakePi(cDir, r2File, p2File),
      env: cleanEnv(),
    });
    const started = await runner2.start({ cwd: workDir, prompt: "cancel me", waitSeconds: 0 });
    const waitStart = Date.now();
    while (!existsSync(r2File) && Date.now() - waitStart < 3000) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(existsSync(r2File), "m1 须先进入运行态");
    const cancelled = await runner2.cancel({ taskId: started.taskId });
    assert.equal(cancelled.task.status, "cancelled");
    const calls2 = readFileSync(r2File, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(calls2.length, 1, "取消后绝不可 spawn 候选 2");
    const lockFiles = readdirSync(join(stateDir, "locks")).filter((n) => n.endsWith(".lock"));
    assert.deepEqual(lockFiles, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fallback: reply 续跑（沿用已跑通索引 / 全耗尽重启且本轮独立计数 / 单候选重读 vs 显式锁 / provider-only / 换 tier）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-worker-fb-reply-"));
  try {
    const stateDir = join(dir, "state");
    const workDir = join(dir, "repo");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    const configPath = join(stateDir, "config.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        tiers: {
          fast: [
            { provider: "p1", model: "m1", thinking: "low" },
            { provider: "p2", model: "m2", thinking: "low" },
            { provider: "p3", model: "m3", thinking: "low" },
          ],
          heavy: [
            { provider: "ph1", model: "hm1", thinking: "high" },
            { provider: "ph2", model: "hm2", thinking: "high" },
          ],
        },
      }),
      "utf8",
    );

    // 场景 A：第 1 轮 m1 429 -> m2 needs_input；第 2 轮 reply 直接从 m2 起跑，429 后顺延到 m3
    const dirA = join(dir, "a");
    mkdirSync(dirA, { recursive: true });
    const recA = join(dirA, "calls.jsonl");
    const planA = join(dirA, "plan.json");
    writeFileSync(
      planA,
      JSON.stringify([
        { action: "error", errorMessage: "HTTP 429 Too Many Requests", exitCode: 1 },
        { action: "needs_input", question: "继续？" },
        { action: "error", errorMessage: "HTTP 429 Too Many Requests", exitCode: 1 },
        { action: "done", summary: "第 2 轮顺延 m3 成功" },
      ]),
      "utf8",
    );
    const runnerA = new PiWorkerRunner({
      store: new TaskStore(stateDir),
      piBinary: createFallbackFakePi(dirA, recA, planA),
      env: cleanEnv(),
    });
    const rA1 = await runnerA.start({ cwd: workDir, tier: "fast", readOnly: true, prompt: "go A", waitUntilSettled: true });
    assert.equal(rA1.status, "needs_input");
    assert.equal(rA1.model, "m2");
    const rA2 = await runnerA.reply({ taskId: rA1.taskId, reply: "继续", waitUntilSettled: true });
    assert.equal(rA2.status, "done");
    assert.equal(rA2.model, "m3");
    assert.equal(rA2.fallbackAttempts?.length, 2, "跨轮保留 fallbackAttempts");
    const callsA = readFileSync(recA, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(callsA.map((c) => c.model), ["m1", "m2", "m2", "m3"]);

    // 场景 B：2 候选两轮全部耗尽，第 2 轮从 m1 重启，总历史 4 条但本轮 error 仅统计本轮 2 个模型
    writeFileSync(
      configPath,
      JSON.stringify({
        tiers: {
          fast: [
            { provider: "p1", model: "m1" },
            { provider: "p2", model: "m2" },
          ],
          heavy: [
            { provider: "ph1", model: "hm1", thinking: "high" },
            { provider: "ph2", model: "hm2", thinking: "high" },
          ],
        },
      }),
      "utf8",
    );
    const dirB = join(dir, "b");
    mkdirSync(dirB, { recursive: true });
    const recB = join(dirB, "calls.jsonl");
    const planB = join(dirB, "plan.json");
    writeFileSync(
      planB,
      JSON.stringify([
        { action: "error", errorMessage: "HTTP 429", exitCode: 1 },
        { action: "error", errorMessage: "HTTP 503", exitCode: 1 },
        { action: "error", errorMessage: "HTTP 429", exitCode: 1 },
        { action: "error", errorMessage: "read ECONNRESET", exitCode: 1 },
      ]),
      "utf8",
    );
    const runnerB = new PiWorkerRunner({
      store: new TaskStore(stateDir),
      piBinary: createFallbackFakePi(dirB, recB, planB),
      env: cleanEnv(),
    });
    const rB1 = await runnerB.start({ cwd: workDir, tier: "fast", readOnly: true, prompt: "go B", waitUntilSettled: true });
    assert.equal(rB1.status, "failed");
    const rB2 = await runnerB.reply({ taskId: rB1.taskId, reply: "重试", waitUntilSettled: true });
    assert.equal(rB2.status, "failed");
    assert.equal(rB2.fallbackAttempts?.length, 4);
    assert.match(rB2.error ?? "", /已顺延尝试 2 个模型均失败/, "第 2 轮耗尽汇总必须仅统计本轮尝试数");
    const callsB = readFileSync(recB, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(callsB.map((c) => c.model), ["m1", "m2", "m1", "m2"]);

    // 场景 C：配置单候选失败后改 config.json 再 reply 生效 vs 显式单模型失败后 reply 仍锁定
    writeFileSync(configPath, JSON.stringify({ tiers: { fast: [{ provider: "p1", model: "m-old" }] } }), "utf8");
    const dirC = join(dir, "c");
    mkdirSync(dirC, { recursive: true });
    const recC = join(dirC, "calls.jsonl");
    const planC = join(dirC, "plan.json");
    writeFileSync(
      planC,
      JSON.stringify([
        { action: "error", errorMessage: "HTTP 429", exitCode: 1 },
        { action: "done", summary: "新配置成功" },
        { action: "error", errorMessage: "HTTP 429", exitCode: 1 },
        { action: "done", summary: "显式锁保持" },
      ]),
      "utf8",
    );
    const runnerC = new PiWorkerRunner({
      store: new TaskStore(stateDir),
      piBinary: createFallbackFakePi(dirC, recC, planC),
      env: cleanEnv(),
    });
    const rC1 = await runnerC.start({ cwd: workDir, tier: "fast", readOnly: true, prompt: "single tier", waitUntilSettled: true });
    assert.equal(rC1.status, "failed");
    writeFileSync(configPath, JSON.stringify({ tiers: { fast: [{ provider: "p2", model: "m-new" }] } }), "utf8");
    const rC2 = await runnerC.reply({ taskId: rC1.taskId, reply: "再用新配置", waitUntilSettled: true });
    assert.equal(rC2.status, "done");
    assert.equal(rC2.model, "m-new");

    const rExp1 = await runnerC.start({ cwd: workDir, tier: "fast", model: "explicit-locked", readOnly: true, prompt: "exp", waitUntilSettled: true });
    assert.equal(rExp1.status, "failed");
    const rExp2 = await runnerC.reply({ taskId: rExp1.taskId, reply: "继续显式", waitUntilSettled: true });
    assert.equal(rExp2.status, "done");
    assert.equal(rExp2.model, "explicit-locked", "显式单模型失败后 reply 不得跳回档位配置");

    // 场景 D（provider-only 兼容）与 场景 E（显式换 tier）
    writeFileSync(
      configPath,
      JSON.stringify({
        tiers: {
          fast: [{ provider: "p1", model: "m1" }, { provider: "p2", model: "m2" }],
          heavy: [{ provider: "ph1", model: "hm1", thinking: "high" }, { provider: "ph2", model: "hm2", thinking: "high" }],
        },
      }),
      "utf8",
    );
    const dirDE = join(dir, "de");
    mkdirSync(dirDE, { recursive: true });
    const recDE = join(dirDE, "calls.jsonl");
    const planDE = join(dirDE, "plan.json");
    writeFileSync(
      planDE,
      JSON.stringify([
        { action: "needs_input" },
        { action: "error", errorMessage: "HTTP 429", exitCode: 1 },
        { action: "error", errorMessage: "HTTP 429", exitCode: 1 },
        { action: "done", summary: "heavy backup ok" },
      ]),
      "utf8",
    );
    const runnerDE = new PiWorkerRunner({
      store: new TaskStore(stateDir),
      piBinary: createFallbackFakePi(dirDE, recDE, planDE),
      env: cleanEnv(),
    });
    const rDE1 = await runnerDE.start({ cwd: workDir, tier: "fast", readOnly: true, prompt: "go DE", waitUntilSettled: true });
    const rDE2 = await runnerDE.reply({ taskId: rDE1.taskId, provider: "p-override", reply: "只换 provider", waitUntilSettled: true });
    assert.equal(rDE2.status, "failed", "provider-only 锁定单模型，不自动顺延");
    assert.equal(rDE2.provider, "p-override");
    assert.equal(rDE2.modelSelectionSource, "explicit");
    const rDE3 = await runnerDE.reply({ taskId: rDE1.taskId, tier: "heavy", reply: "切 heavy 档位", waitUntilSettled: true });
    assert.equal(rDE3.status, "done");
    assert.equal(rDE3.model, "hm2");
    const callsDE = readFileSync(recDE, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(extractArgValue(callsDE[1].argv, "--provider"), "p-override");
    assert.equal(extractArgValue(callsDE[1].argv, "--model"), "m1");
    assert.deepEqual(callsDE.slice(2).map((c) => c.model), ["hm1", "hm2"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * profile 贯通回归：start()/reply() 必须在获取 cwd 锁之前完成角色解析，launch-spec 按 profile 产出
 * --no-skills / --skill / AGENT_PLUGINS_* 过滤变量，显式 tier / readOnly / model 覆盖角色默认值。
 * 全部用例运行在隔离的 HOME / PI_CODING_AGENT_DIR / AGENT_PLUGINS_HOME / repoRoot 下，技能计划完全确定。
 */
function createProfileFakePi(dir, recordFile) {
  const scriptPath = join(dir, "fake-pi-profile.mjs");
  const script = `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
const argv = process.argv.slice(2);
const modelIndex = argv.indexOf("--model");
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const recordFile = ${JSON.stringify(recordFile)};
const priorCount = existsSync(recordFile)
  ? readFileSync(recordFile, "utf8").trim().split("\\n").filter(Boolean).length
  : 0;
appendFileSync(recordFile, JSON.stringify({
  callIndex: priorCount,
  argv,
  model: modelIndex >= 0 ? argv[modelIndex + 1] : null,
  env: {
    AGENT_PLUGINS_DISABLE_SKILLS: process.env.AGENT_PLUGINS_DISABLE_SKILLS ?? null,
    AGENT_PLUGINS_MCP_ALLOWLIST: process.env.AGENT_PLUGINS_MCP_ALLOWLIST ?? null,
  },
}) + "\\n", "utf8");
// 首轮可按需改写 config.json（模拟角色在运行中被删除），用于验证 fallback 重试不重解析配置
const rewriteConfig = process.env.FAKE_PROFILE_REWRITE_CONFIG;
if (priorCount === 0 && rewriteConfig) {
  writeFileSync(rewriteConfig, JSON.stringify({ tiers: { fast: [{ provider: "p1", model: "m1" }, { provider: "p2", model: "m2" }] } }), "utf8");
}
const firstStatus = process.env.FAKE_PROFILE_FIRST_STATUS ?? "done";
// 一次性触发文件：存在则本轮以 needs_input 结束并删除，用于按需制造可续跑的任务
const needsInputOnce = process.env.FAKE_PROFILE_NEEDS_INPUT_ONCE;
const needsInput = Boolean(needsInputOnce) && existsSync(needsInputOnce);
if (needsInput) unlinkSync(needsInputOnce);
if (priorCount === 0 && firstStatus === "error-429") {
  process.stdout.write(JSON.stringify({
    type: "message_end",
    message: { role: "assistant", stopReason: "error", errorMessage: "HTTP 429 Too Many Requests", content: [] },
  }) + "\\n");
  process.exit(1);
}
const status = needsInput ? "needs_input" : "done";
writeFileSync(process.env.PI_WORKER_OUTCOME_FILE, JSON.stringify({
  status,
  summary: status === "needs_input" ? "需要确认" : "profile fake done",
  question: status === "needs_input" ? "继续？" : null,
  options: [],
  verifiedCommands: [],
  stopReason: null,
  error: null,
}), { mode: 0o600 });
process.exit(0);
`;
  writeFileSync(scriptPath, script, { mode: 0o755 });
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

const skillNamesFromArgv = (argv) => collectOptionValues(argv, "--skill").map((p) => basename(dirname(p))).sort();

function makeProfileSandbox(prefix) {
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
  writeSkill(join(homeDir, ".agents", "skills", "council"), "council-mode");
  writeSkill(join(homeDir, ".agents", "role-skills", "solo"));
  writeSkill(join(pluginsHome, "pa", "skills", "beta"));
  writeSkill(join(repoRoot, "skills", "epsilon"));
  writeSkill(join(repoRoot, "skills", "writing-plans"));
  writeSkill(join(repoRoot, "plugins", "code-review", "skills", "code-review"));
  writeSkill(join(repoRoot, ".agents", "skills", "proj-a"));
  const cwd = join(repoRoot, "pkg");
  mkdirSync(cwd);
  const stateDir = join(base, "state");
  const env = cleanEnv({ HOME: homeDir, PI_CODING_AGENT_DIR: agentDir, AGENT_PLUGINS_HOME: pluginsHome });
  return {
    base, homeDir, agentDir, pluginsHome, repoRoot, cwd, stateDir, env,
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  };
}

const readLaunchRecords = (recordFile) =>
  readFileSync(recordFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));

const listLockFiles = (stateDir) => {
  try {
    return readdirSync(join(stateDir, "locks")).filter((name) => name.endsWith(".lock"));
  } catch {
    return [];
  }
};

test("profile: 缺省 start() 以 coding 启动，--no-skills + denylist 技能面，保留 builtin:mcp 且不写 MCP 白名单", async () => {
  const sb = makeProfileSandbox("pi-worker-profile-default-");
  try {
    const recordFile = join(sb.base, "launch.jsonl");
    const runner = new PiWorkerRunner({
      store: new TaskStore(sb.stateDir),
      piBinary: createProfileFakePi(sb.base, recordFile),
      repoRoot: sb.repoRoot,
      env: sb.env,
    });
    const task = await runner.start({ cwd: sb.cwd, prompt: "缺省角色", waitSeconds: 5 });
    assert.equal(task.status, "done");
    assert.equal(task.profile, "coding");
    assert.equal(task.extraSkills, undefined);

    const [record] = readLaunchRecords(recordFile);
    assert.ok(record.argv.includes("--no-skills"), "coding 走 denylist，必须关闭原生技能发现");
    // code-review 仅存在于仓内 plugins/、未安装到 AGENT_PLUGINS_HOME：denylist 不自动枚举未安装的仓内插件技能
    assert.deepEqual(skillNamesFromArgv(record.argv), ["alpha", "beta", "epsilon", "proj-a", "writing-plans"]);
    assert.ok(collectOptionValues(record.argv, "-e").includes("builtin:mcp"), "coding 保留插件 MCP（mcpServers: all）");
    assert.equal(record.env.AGENT_PLUGINS_DISABLE_SKILLS, "1");
    assert.equal(record.env.AGENT_PLUGINS_MCP_ALLOWLIST, null, "mcpServers: all 不得写白名单");
  } finally {
    sb.cleanup();
  }
});

test("profile: reviewer 默认 heavy + 只读、仅挂载 code-review 与项目技能、MCP 白名单注入；显式 tier/readOnly/model 覆盖默认", async () => {
  const sb = makeProfileSandbox("pi-worker-profile-reviewer-");
  try {
    const recordFile = join(sb.base, "launch.jsonl");
    const store = new TaskStore(sb.stateDir);
    const runner = new PiWorkerRunner({ store, piBinary: createProfileFakePi(sb.base, recordFile), repoRoot: sb.repoRoot, env: sb.env });

    // 1) 角色默认：heavy + readOnly，技能面与 MCP 白名单收窄
    const reviewed = await runner.start({ cwd: sb.cwd, prompt: "审查", profile: "reviewer", waitSeconds: 5 });
    assert.equal(reviewed.status, "done");
    assert.equal(reviewed.profile, "reviewer");
    assert.equal(reviewed.readOnly, true);
    assert.equal(reviewed.tier, "heavy");
    const [first] = readLaunchRecords(recordFile);
    assert.deepEqual(skillNamesFromArgv(first.argv), ["code-review", "proj-a"]);
    assert.ok(first.argv.includes("--no-skills"));
    assert.equal(first.env.AGENT_PLUGINS_DISABLE_SKILLS, "1");
    assert.equal(first.env.AGENT_PLUGINS_MCP_ALLOWLIST, JSON.stringify(["code-review__code-review"]));
    assert.ok(collectOptionValues(first.argv, "-e").includes("builtin:mcp"), "reviewer 白名单非空，仍需 builtin:mcp 承载 code-review MCP");
    assert.ok(collectOptionValues(first.argv, "-e").some((ext) => ext.endsWith("codemode-only-ext.ts")), "只读角色经 codemode-only 扩展收窄工具面");

    // 2) 显式 tier / readOnly 覆盖角色默认
    const overridden = await runner.start({ cwd: sb.cwd, prompt: "覆盖", profile: "reviewer", tier: "fast", readOnly: false, waitSeconds: 5 });
    assert.equal(overridden.tier, "fast");
    assert.equal(Boolean(overridden.readOnly), false);
    const [, second] = readLaunchRecords(recordFile);
    const excludeTools = second.argv[second.argv.indexOf("--exclude-tools") + 1].split(",");
    assert.ok(!excludeTools.includes("write"), "显式 readOnly=false 时不禁用写工具");
    assert.equal(second.env.AGENT_PLUGINS_MCP_ALLOWLIST, JSON.stringify(["code-review__code-review"]), "覆盖 tier/readOnly 不改变角色技能面");

    // 3) 显式 model（未传 tier）绝不继承 profile.defaultTier 的 provider/thinking
    const explicitModel = await runner.start({ cwd: sb.cwd, prompt: "显式模型", profile: "reviewer", model: "explicit-only-model", waitSeconds: 5 });
    assert.equal(explicitModel.tier, undefined);
    assert.equal(explicitModel.model, "explicit-only-model");
    assert.equal(explicitModel.provider, undefined);
    assert.deepEqual(explicitModel.modelCandidates, [{ model: "explicit-only-model" }]);
    assert.equal(explicitModel.readOnly, true, "未显式覆盖 readOnly 时仍沿用角色默认");

    // 4) extraSkills 逃生口：在角色技能面之后追加并持久化
    const withExtra = await runner.start({ cwd: sb.cwd, prompt: "补技能", profile: "reviewer", extraSkills: ["writing-plans"], waitSeconds: 5 });
    assert.deepEqual(withExtra.extraSkills, ["writing-plans"]);
    const [, , , fourth] = readLaunchRecords(recordFile);
    assert.deepEqual(skillNamesFromArgv(fourth.argv), ["code-review", "proj-a", "writing-plans"]);
  } finally {
    sb.cleanup();
  }
});

test("profile: 解析不到的 extraSkills 以 missingSkills 透出到 start() 返回值并持久化，不再静默丢弃", async () => {
  const sb = makeProfileSandbox("pi-worker-profile-missing-");
  try {
    const recordFile = join(sb.base, "launch.jsonl");
    const store = new TaskStore(sb.stateDir);
    const runner = new PiWorkerRunner({ store, piBinary: createProfileFakePi(sb.base, recordFile), repoRoot: sb.repoRoot, env: sb.env });

    // 1) 缺失项进入 missingSkills，已找到的仍经 --skill 注入
    const task = await runner.start({
      cwd: sb.cwd, prompt: "缺失技能", profile: "reviewer", extraSkills: ["nonexistent-skill-xyz", "writing-plans"], waitSeconds: 5,
    });
    assert.equal(task.status, "done");
    assert.deepEqual(task.extraSkills, ["nonexistent-skill-xyz", "writing-plans"]);
    assert.deepEqual(task.missingSkills, ["nonexistent-skill-xyz"], "pi_worker_start 返回结果立即可见");
    assert.deepEqual(store.load(task.taskId)?.missingSkills, ["nonexistent-skill-xyz"], "持久化到 TaskRecord");
    const [record] = readLaunchRecords(recordFile);
    assert.deepEqual(skillNamesFromArgv(record.argv), ["code-review", "proj-a", "writing-plans"], "缺失项不影响其余技能注入");

    // 2) 全部命中时不写字段（与旧记录形态一致）
    const found = await runner.start({ cwd: sb.cwd, prompt: "无缺失", profile: "reviewer", extraSkills: ["writing-plans"], waitSeconds: 5 });
    assert.equal(found.missingSkills, undefined);
    assert.equal(store.load(found.taskId)?.missingSkills, undefined);

    // 3) reply 续跑保留启动时记录的 missingSkills；status/load 等读取路径同样透出
    assert.deepEqual((await runner.status({ taskId: task.taskId })).missingSkills, ["nonexistent-skill-xyz"]);

    // 4) 白名单角色自身的缺失技能同样透出
    const doomed = await runner.start({ cwd: sb.cwd, prompt: "角色缺技能", profile: "browser", waitSeconds: 5 });
    assert.deepEqual(doomed.missingSkills, ["playwright"]);
    assert.deepEqual(store.load(doomed.taskId)?.missingSkills, ["playwright"]);
  } finally {
    sb.cleanup();
  }
});

test("profile: full 不过滤且删除继承的 AGENT_PLUGINS_DISABLE_SKILLS / AGENT_PLUGINS_MCP_ALLOWLIST", async () => {
  const sb = makeProfileSandbox("pi-worker-profile-full-");
  try {
    const recordFile = join(sb.base, "launch.jsonl");
    const runner = new PiWorkerRunner({
      store: new TaskStore(sb.stateDir),
      piBinary: createProfileFakePi(sb.base, recordFile),
      repoRoot: sb.repoRoot,
      env: { ...sb.env, AGENT_PLUGINS_DISABLE_SKILLS: "1", AGENT_PLUGINS_MCP_ALLOWLIST: '["other__mcp"]' },
    });
    const task = await runner.start({ cwd: sb.cwd, prompt: "无过滤", profile: "full", waitSeconds: 5 });
    assert.equal(task.status, "done");
    assert.equal(task.profile, "full");
    const [record] = readLaunchRecords(recordFile);
    assert.ok(!record.argv.includes("--no-skills") && !record.argv.includes("--skill"), "full 保留 Pi 原生技能发现");
    assert.ok(collectOptionValues(record.argv, "-e").includes("builtin:mcp"));
    assert.equal(record.env.AGENT_PLUGINS_DISABLE_SKILLS, null, "不得把宿主过滤变量污染进 full 子进程");
    assert.equal(record.env.AGENT_PLUGINS_MCP_ALLOWLIST, null);
  } finally {
    sb.cleanup();
  }
});

test("profile: 自定义角色 mcpServers [] 关闭 builtin:mcp；未知 profile 在锁前拒绝且不落盘", async () => {
  const sb = makeProfileSandbox("pi-worker-profile-custom-");
  try {
    mkdirSync(sb.stateDir, { recursive: true });
    writeFileSync(join(sb.stateDir, "config.json"), JSON.stringify({
      profiles: { isolated: { description: "隔离角色", skills: ["alpha"], mcpServers: [] } },
    }), "utf8");
    const recordFile = join(sb.base, "launch.jsonl");
    const runner = new PiWorkerRunner({
      store: new TaskStore(sb.stateDir),
      piBinary: createProfileFakePi(sb.base, recordFile),
      repoRoot: sb.repoRoot,
      env: sb.env,
    });

    const task = await runner.start({ cwd: sb.cwd, prompt: "隔离", profile: "isolated", waitSeconds: 5 });
    assert.equal(task.status, "done");
    assert.equal(task.profile, "isolated");
    const [record] = readLaunchRecords(recordFile);
    assert.deepEqual(skillNamesFromArgv(record.argv), ["alpha"]);
    assert.ok(!collectOptionValues(record.argv, "-e").includes("builtin:mcp"), "mcpServers: [] 必须关闭 builtin:mcp");
    assert.ok(record.argv.includes("--no-mcp"), "mcpServers: [] 必须同时传 --no-mcp，彻底阻止 builtin:mcp 读取用户/项目 mcp.json");
    assert.equal(record.env.AGENT_PLUGINS_MCP_ALLOWLIST, "[]");

    // 非空白名单角色不得误传 --no-mcp（仍需 builtin:mcp 承载被允许的插件 MCP）
    const reviewerRunner = new PiWorkerRunner({ store: new TaskStore(sb.stateDir), piBinary: createProfileFakePi(sb.base, recordFile), repoRoot: sb.repoRoot, env: sb.env });
    await reviewerRunner.start({ cwd: sb.cwd, prompt: "审查", profile: "reviewer", waitSeconds: 5 });
    const [, reviewerRecord] = readLaunchRecords(recordFile);
    assert.ok(!reviewerRecord.argv.includes("--no-mcp"), "非空白名单不得传 --no-mcp");
    assert.ok(collectOptionValues(reviewerRecord.argv, "-e").includes("builtin:mcp"));

    const tasksBefore = readdirSync(join(sb.stateDir, "tasks"));
    await assert.rejects(
      runner.start({ cwd: sb.cwd, prompt: "不存在", profile: "no-such-profile", waitSeconds: 5 }),
      /未知 profile "no-such-profile"/,
    );
    assert.deepEqual(readdirSync(join(sb.stateDir, "tasks")), tasksBefore, "非法 profile 不得创建任务记录");
    assert.deepEqual(listLockFiles(sb.stateDir), [], "非法 profile 不得泄漏 cwd 锁");
  } finally {
    sb.cleanup();
  }
});

test("profile: reply() 对旧记录（缺 profile）按 full 续跑并保留 readOnly；角色被删除时在锁前报错不泄漏锁；fallback 重试复用已解析角色", async () => {
  const sb = makeProfileSandbox("pi-worker-profile-reply-");
  try {
    const recordFile = join(sb.base, "launch.jsonl");
    const store = new TaskStore(sb.stateDir);
    const needsInputOnce = join(sb.base, "needs-input.once");
    const runner = new PiWorkerRunner({ store, piBinary: createProfileFakePi(sb.base, recordFile), repoRoot: sb.repoRoot, env: { ...sb.env, FAKE_PROFILE_NEEDS_INPUT_ONCE: needsInputOnce } });

    // 1) 旧记录缺 profile：按 FALLBACK_LEGACY_PROFILE(full) 续跑，readOnly / extraSkills 原样保留
    writeFileSync(needsInputOnce, "", "utf8");
    const legacy = await runner.start({ cwd: sb.cwd, prompt: "旧记录", profile: "full", readOnly: true, extraSkills: ["solo"], waitSeconds: 5 });
    assert.equal(legacy.status, "needs_input");
    const legacyRecord = store.load(legacy.taskId);
    delete legacyRecord.profile;
    store.save(legacyRecord);

    const resumed = await runner.reply({ taskId: legacy.taskId, reply: "继续", waitSeconds: 5 });
    assert.equal(resumed.status, "done");
    assert.equal(resumed.profile, "full");
    assert.deepEqual(resumed.extraSkills, ["solo"]);
    assert.equal(resumed.readOnly, true);
    const [, second] = readLaunchRecords(recordFile);
    assert.ok(!second.argv.includes("--no-skills"), "缺 profile 的旧记录按 full 续跑，不过滤技能");
    assert.deepEqual(skillNamesFromArgv(second.argv), ["solo"], "extraSkills 仍经 --skill 追加");
    assert.ok(second.argv[second.argv.indexOf("--exclude-tools") + 1].split(",").includes("write"), "reply 保留 record.readOnly");

    // 2) 角色在运行中被删除：reply() 必须在获取 cwd 锁之前失败
    mkdirSync(sb.stateDir, { recursive: true });
    const configPath = join(sb.stateDir, "config.json");
    writeFileSync(configPath, JSON.stringify({ profiles: { spec: { description: "待删除角色", skills: ["alpha"] } } }), "utf8");
    writeFileSync(needsInputOnce, "", "utf8");
    const doomed = await runner.start({ cwd: sb.cwd, prompt: "将被删除的角色", profile: "spec", waitSeconds: 5 });
    assert.equal(doomed.status, "needs_input");
    assert.equal(Boolean(doomed.readOnly), false);
    writeFileSync(configPath, JSON.stringify({ profiles: {} }), "utf8");
    await assert.rejects(runner.reply({ taskId: doomed.taskId, reply: "继续", waitSeconds: 5 }), /未知 profile "spec"/);
    assert.deepEqual(listLockFiles(sb.stateDir), [], "角色解析失败不得泄漏 cwd 锁");
    const afterFailure = await runner.start({ cwd: sb.cwd, prompt: "锁应可用", profile: "full", waitSeconds: 5 });
    assert.equal(afterFailure.status, "done", "同 cwd 写锁未被泄漏占用");

    // 3) fallback 重试：首轮期间删除 config.json 中的角色，重试仍复用已解析角色（不在 close 回调里重解析）
    writeFileSync(configPath, JSON.stringify({
      tiers: { fast: [{ provider: "p1", model: "m1" }, { provider: "p2", model: "m2" }] },
      profiles: { spec: { description: "fallback 角色", skills: ["alpha"], defaultTier: "fast" } },
    }), "utf8");
    const fallbackRecordFile = join(sb.base, "fallback.jsonl");
    const fallbackRunner = new PiWorkerRunner({
      store: new TaskStore(sb.stateDir),
      piBinary: createProfileFakePi(sb.base, fallbackRecordFile),
      repoRoot: sb.repoRoot,
      env: { ...sb.env, FAKE_PROFILE_FIRST_STATUS: "error-429", FAKE_PROFILE_REWRITE_CONFIG: configPath },
    });
    const retried = await fallbackRunner.start({ cwd: sb.cwd, prompt: "顺延重试", profile: "spec", waitSeconds: 5 });
    assert.equal(retried.status, "done");
    assert.equal(retried.profile, "spec");
    const fallbackRecords = readLaunchRecords(fallbackRecordFile);
    assert.equal(fallbackRecords.length, 2);
    assert.deepEqual(fallbackRecords.map((r) => r.model), ["m1", "m2"]);
    for (const launch of fallbackRecords) {
      assert.ok(launch.argv.includes("--no-skills"));
      assert.deepEqual(skillNamesFromArgv(launch.argv), ["alpha"], "重试轮必须复用首轮已解析的角色技能面");
    }
    assert.equal(JSON.parse(readFileSync(configPath, "utf8")).profiles, undefined, "前提：角色确实已在首轮被删除");
  } finally {
    sb.cleanup();
  }
});
