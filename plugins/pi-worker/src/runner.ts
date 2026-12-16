import { execFile, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants,
  createWriteStream,
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
} from "node:fs";
import type { WriteStream } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  PROTOCOL_APPEND_PROMPT,
  appendSteerEntry,
  createLineSplitter,
  extractAssistantMessage,
  getSteerCursorPath,
  parsePiJsonLine,
  readOutcomeFile,
  truncateTail,
} from "./protocol.ts";
import {
  buildFallbackResumePrompt,
  classifyFallbackError,
  dedupeModelProfiles,
  formatExhaustedFallbackError,
  formatModelLabel,
} from "./fallback.ts";
import type { FallbackAttemptRecord, WorkerModelProfile } from "./fallback.ts";
import { TaskStore, defaultIsPidAlive, groupTasksByParentSession, validateWorkerTier } from "./store.ts";
import type {
  ExecutedCommandEvidence,
  ModelSelectionSource,
  TaskRecord,
  TaskSessionGroup,
  TaskStatus,
  TaskSummary,
  WorkerTier,
} from "./store.ts";
import { appendSteerEvent, createEventFormatter } from "./stream.ts";
import type { FormattedStreamEvent } from "./stream.ts";

export const MAX_WAIT_SECONDS = 30;
export const DEFAULT_EXCLUDE_TOOLS = [
  "ask_question",
  "ask_user_question",
  "bash_async",
  "bash_async_status",
  "tool_search",
] as const;
export const READONLY_EXCLUDE_TOOLS = ["write", "edit", "apply_patch"] as const;
export const READONLY_APPEND_PROMPT =
  "8. 当前为只读模式（readOnly=true）：write、edit 与 apply_patch 工具已禁用，严禁通过 bash 创建、修改或删除项目源码/配置文件（测试或构建命令产生的正常临时产物除外）；且已启用 codemode only 模式（除顶层控制面工具 worker_* / compress 外，读取文件与命令检索均通过 codemode 调用 tools.read / tools.bash 批量执行）。";

/** 子进程允许加载的 Pi 内置扩展白名单（不含 llama.cpp 与 tool-search） */
export const WORKER_BUILTIN_EXTENSIONS = ["builtin:mcp", "builtin:codemode"] as const;
/** 子进程允许加载的仓内受管扩展白名单（严格排除纯交互/TUI 扩展） */
export const WORKER_MANAGED_EXTENSIONS = [
  "agent-plugins",
  "apply-patch",
  "bash-cwd",
  "endpoint-fallback",
  "network-recovery",
  "cliproxyapi",
  "security-gates",
  "tool-timing",
] as const;
const WORKER_DCP_PACKAGE_NAME = "pi-dcp";

export const WORKER_EXTENSION_PATH = join(dirname(fileURLToPath(import.meta.url)), "worker-ext.ts");
export const CODEMODE_ON_EXTENSION_PATH = join(dirname(fileURLToPath(import.meta.url)), "codemode-on-ext.ts");
export const CODEMODE_ONLY_EXTENSION_PATH = join(dirname(fileURLToPath(import.meta.url)), "codemode-only-ext.ts");

/** 从 `pi/settings.json` 的 `packages` 中查找 pi-dcp 锁版条目（单一事实源） */
function findDcpPackageSpec(repoRoot: string): string | undefined {
  let settings: unknown;
  try {
    settings = JSON.parse(readFileSync(join(repoRoot, "pi", "settings.json"), "utf8"));
  } catch {
    return undefined;
  }
  const packages = (settings as { packages?: unknown } | null)?.packages;
  if (!Array.isArray(packages)) return undefined;
  return packages.find((p): p is string => typeof p === "string" && p.includes(WORKER_DCP_PACKAGE_NAME));
}

/**
 * 构造子进程扩展参数：`--no-extensions` 关闭自动发现，再按白名单显式 `-e` 注入，
 * 避免本机 settings.json / 交互式包（pi-subagents 等）与纯交互扩展泄漏到无头 worker。
 * 支持通过本机 `config.json` 的 `workerModeExtensions` 声明在 worker 模式下也会被加载的本机扩展名单。
 */
export function resolveWorkerExtensionArgs(
  repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../.."),
  workerModeExtensions: readonly string[] = [],
  options: { readOnly?: boolean } = {},
): string[] {
  const args: string[] = ["--no-extensions"];
  const added = new Set<string>();
  const addExt = (spec: string): void => {
    if (added.has(spec)) return;
    added.add(spec);
    args.push("-e", spec);
  };
  for (const builtin of WORKER_BUILTIN_EXTENSIONS) {
    if (builtin === "builtin:codemode") {
      addExt(options.readOnly === true ? CODEMODE_ONLY_EXTENSION_PATH : CODEMODE_ON_EXTENSION_PATH);
      continue;
    }
    addExt(builtin);
  }
  const dcpSpec = findDcpPackageSpec(repoRoot);
  if (dcpSpec) addExt(dcpSpec);
  for (const name of WORKER_MANAGED_EXTENSIONS) {
    const extPath = join(repoRoot, "pi", "extensions", name, `${name}.ts`);
    if (existsSync(extPath)) addExt(extPath);
  }
  for (const rawSpec of workerModeExtensions) {
    const spec = rawSpec.trim();
    if (!spec) continue;
    if (isAbsolute(spec) && !existsSync(spec)) continue;
    addExt(spec);
  }
  addExt(WORKER_EXTENSION_PATH);
  return args;
}

/**
 * 发现目标项目自身的上下文文件（`AGENTS.md` 优先，其次 `CLAUDE.md`）：
 * 在 git 仓库内从项目根向下收集到 `cwd`；不在 git 仓库中时仅检查 `cwd` 自身，不向上爬。
 * 明确排除 `agentDir` 下的文件（即 `~/.pi/agent/AGENTS.md` = `pi/GLOBAL.md`），保证全局偏好不泄漏进 worker。
 */
export function discoverProjectContextFiles(
  cwd: string,
  options: { agentDir?: string } = {},
): string[] {
  const resolvedCwd = realpathSync(resolve(cwd));
  const agentDirSource = resolve(
    options.agentDir ?? process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"),
  );
  const agentDir = existsSync(agentDirSource) ? realpathSync(agentDirSource) : agentDirSource;
  const CONTEXT_FILE_NAMES = ["AGENTS.md", "CLAUDE.md"];
  const contextFileInDir = (dir: string): string | undefined => {
    for (const name of CONTEXT_FILE_NAMES) {
      const candidate = join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
    return undefined;
  };

  let projectRoot: string | undefined;
  for (let dir = resolvedCwd; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) {
      projectRoot = dir;
      break;
    }
    if (dirname(dir) === dir) break;
  }

  // 从 cwd 向上走到项目根后逆序，得到根 → cwd 的目录序列；不在 git 仓库中时仅 cwd 自身
  const dirs: string[] = [];
  if (projectRoot) {
    for (let dir = resolvedCwd; ; dir = dirname(dir)) {
      dirs.push(dir);
      if (dir === projectRoot) break;
    }
    dirs.reverse();
  } else {
    dirs.push(resolvedCwd);
  }

  const files: string[] = [];
  const seenReal = new Set<string>();
  for (const dir of dirs) {
    const file = contextFileInDir(dir);
    if (!file) continue;
    let realFile: string;
    try {
      realFile = realpathSync(file);
    } catch {
      continue;
    }
    if (dirname(realFile) === agentDir || seenReal.has(realFile)) continue;
    seenReal.add(realFile);
    files.push(file);
  }
  return files;
}

/** 任务/会话标题统一截断长度 */
export const MAX_TITLE_CHARS = 48;

/** 清洗标题：去首尾空白、合并换行/连续空白、截断到 MAX_TITLE_CHARS */
export function sanitizeTaskTitle(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.replace(/\s+/g, " ").trim();
  if (!cleaned) return undefined;
  return cleaned.length > MAX_TITLE_CHARS ? `${cleaned.slice(0, MAX_TITLE_CHARS)}…` : cleaned;
}

/** 落盘 prompt 长度上限：防止超大启动 prompt 撑爆任务文件与监控轮询负载 */
const MAX_STORED_PROMPT_CHARS = 20000;

/** 启动 prompt 落盘保护：超长截断并标注原始长度，仅用于监控面板展示 */
export function sanitizeStoredPrompt(raw: string): string {
  if (typeof raw !== "string") return "";
  if (raw.length <= MAX_STORED_PROMPT_CHARS) return raw;
  return `${raw.slice(0, MAX_STORED_PROMPT_CHARS)}\n…（已截断，共 ${raw.length} 字符）`;
}

/** 从 prompt 提取首条有意义文本行作为默认标题（去除 Markdown/列表/常见任务前缀后截断） */
export function extractTitleFromPrompt(prompt: string): string | undefined {
  if (typeof prompt !== "string") return undefined;
  for (const rawLine of prompt.split(/\r?\n/)) {
    let line = rawLine.trim();
    // 反复剥离常见前缀：Markdown 标题/列表/引用/编号，以及“任务目标：”等标签
    let prev = "";
    while (line && line !== prev) {
      prev = line;
      line = line
        .replace(/^#{1,6}\s+/, "")
        .replace(/^[-*+]\s+/, "")
        .replace(/^\d+[.)、]\s*/, "")
        .replace(/^>\s*/, "")
        .replace(/^(任务目标|任务说明|任务|目标|只读调研|调研|背景|需求)[:：]\s*/, "")
        .trim();
    }
    // 跳过纯分隔线/代码围栏等无意义行
    if (!line || /^[-=*_`~]{3,}$/.test(line)) continue;
    return sanitizeTaskTitle(line);
  }
  return undefined;
}

const MAX_RECENT_EVENTS = 10;
const MAX_EXECUTED_COMMANDS = 50;
const MAX_EXECUTED_COMMAND_PREVIEW_CHARS = 300;
const MAX_STDERR_CHARS = 16 * 1024;
const CANCEL_GRACE_MS = 3000;
const PIPE_DRAIN_GRACE_MS = 1500;
const STREAM_END_TIMEOUT_MS = 1000;
const GIT_STATUS_TIMEOUT_MS = 2000;
const MAX_GIT_STATUS_LINES = 50;

export interface StartTaskInput {
  cwd: string;
  prompt: string;
  parentSessionId?: string;
  title?: string;
  parentSessionTitle?: string;
  tier?: WorkerTier;
  readOnly?: boolean;
  model?: string;
  provider?: string;
  thinking?: string;
  excludeTools?: string[];
  waitSeconds?: number;
  waitUntilSettled?: boolean;
  onTaskCreated?: (taskId: string) => void;
  onProgress?: (event: FormattedStreamEvent) => void;
}

export interface ReplyTaskInput {
  taskId: string;
  reply: string;
  tier?: WorkerTier;
  model?: string;
  provider?: string;
  thinking?: string;
  waitSeconds?: number;
  waitUntilSettled?: boolean;
  onTaskCreated?: (taskId: string) => void;
  onProgress?: (event: FormattedStreamEvent) => void;
}

export interface StatusTaskInput {
  taskId: string;
  waitSeconds?: number;
}

export interface CancelTaskInput {
  taskId: string;
}

export interface SteerTaskInput {
  taskId: string;
  message: string;
  source?: "agent" | "app";
}

export interface SteerTaskResult {
  taskId: string;
  steerId: string;
  queued: true;
  status: "running";
  message: string;
  queuedAt: string;
  source: "agent" | "app";
}

export interface ListTasksInput {
  status?: TaskStatus;
  cwd?: string;
  parentSessionId?: string;
  limit?: number;
}

export interface PiWorkerRunnerOptions {
  store?: TaskStore;
  env?: NodeJS.ProcessEnv;
  piBinary?: string;
  collectGitChanges?: (cwd: string) => Promise<string[]>;
  pipeDrainGraceMs?: number;
  streamEndTimeoutMs?: number;
  /** 覆盖仓根路径（仅测试注入；默认由本文件位置推导） */
  repoRoot?: string;
}

interface ActiveExecution {
  record: TaskRecord;
  child: ChildProcess;
  cancelled: boolean;
  finalizing: boolean;
  killTimer: NodeJS.Timeout | null;
  settled: Promise<TaskRecord>;
  waiters: Set<(record: TaskRecord) => void>;
  onProgress?: (event: FormattedStreamEvent) => void;
  emitSteerEvent?: (input: { message: string; source?: "agent" | "app"; timestamp?: string }) => Promise<FormattedStreamEvent>;
}

export function isNestedWorkerEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const depth = Number(env.PI_WORKER_DEPTH ?? "0");
  return (Number.isFinite(depth) && depth >= 1) || env.PI_SUBAGENT_CHILD === "1";
}

function isLauncherZsh(pathStr: string): boolean {
  const normalized = pathStr.replace(/\\/g, "/");
  if (normalized.endsWith("/pi/launcher.zsh")) return true;
  try {
    const resolved = realpathSync(pathStr).replace(/\\/g, "/");
    return resolved.endsWith("/pi/launcher.zsh");
  } catch {
    return false;
  }
}

function isUsableExecutable(candidate: string): boolean {
  try {
    if (isLauncherZsh(candidate)) return false;
    const info = statSync(candidate);
    if (!info.isFile()) return false;
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolvePiBinary(env: NodeJS.ProcessEnv = process.env): string {
  const candidates: string[] = [];
  const workerBin = env.PI_WORKER_BIN?.trim();
  if (workerBin) candidates.push(workerBin);
  const realBin = env.PI_REAL_BIN?.trim();
  if (realBin) candidates.push(realBin);

  const pathVar = env.PATH ?? "";
  for (const dir of pathVar.split(delimiter)) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    candidates.push(join(trimmed, "pi"));
  }

  const home = env.HOME?.trim() || homedir();
  candidates.push(
    "/opt/homebrew/bin/pi",
    "/usr/local/bin/pi",
    join(home, ".local", "share", "pitty", "node_modules", ".bin", "pi"),
  );

  for (const candidate of candidates) {
    if (isUsableExecutable(candidate)) return candidate;
  }
  throw new Error(
    "未找到可用的 pi 可执行文件（已跳过 pi/launcher.zsh）；请安装 @earendil-works/pi-coding-agent 或设置 PI_WORKER_BIN",
  );
}

function validateCwd(cwd: string): string {
  if (typeof cwd !== "string" || !cwd.trim()) {
    throw new Error("cwd 不能为空");
  }
  if (!isAbsolute(cwd)) {
    throw new Error(`cwd 必须是绝对路径: ${cwd}`);
  }
  let canonical: string;
  try {
    canonical = realpathSync(cwd);
    if (!statSync(canonical).isDirectory()) {
      throw new Error("不是目录");
    }
  } catch {
    throw new Error(`cwd 不存在或不是目录: ${cwd}`);
  }
  return canonical;
}

function validateWaitSeconds(value: number | undefined): number {
  if (value === undefined) return 0;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > MAX_WAIT_SECONDS) {
    throw new Error(`waitSeconds 必须是 0–${MAX_WAIT_SECONDS} 之间的数字`);
  }
  return value;
}

function mergeExcludeTools(extra?: string[], readOnly = false): string[] {
  const merged = new Set<string>(DEFAULT_EXCLUDE_TOOLS);
  if (readOnly) {
    for (const tool of READONLY_EXCLUDE_TOOLS) merged.add(tool);
  }
  if (Array.isArray(extra)) {
    for (const item of extra) {
      if (typeof item === "string" && item.trim()) merged.add(item.trim());
    }
  }
  return [...merged];
}

function collectGitChanges(cwd: string): Promise<string[]> {
  return new Promise((resolvePromise) => {
    execFile(
      "git",
      ["status", "--short"],
      { cwd, timeout: GIT_STATUS_TIMEOUT_MS, maxBuffer: 256 * 1024 },
      (err, stdout) => {
        if (err || typeof stdout !== "string") {
          resolvePromise([]);
          return;
        }
        const lines = stdout
          .split("\n")
          .map((line) => line.trimEnd())
          .filter((line) => line.length > 0)
          .slice(0, MAX_GIT_STATUS_LINES);
        resolvePromise(lines);
      },
    );
  });
}

function isTaskSessionFile(fileName: string, taskId: string): boolean {
  return fileName === `${taskId}.jsonl` || fileName.endsWith(`_${taskId}.jsonl`);
}

function cleanupTaskSessionFiles(sessionDir: string, taskId: string): void {
  try {
    for (const name of readdirSync(sessionDir)) {
      if (isTaskSessionFile(name, taskId)) {
        try { unlinkSync(join(sessionDir, name)); } catch { /* best-effort */ }
      }
    }
  } catch {
    // best-effort
  }
}

function applyProfileToRecord(
  record: TaskRecord,
  profile: WorkerModelProfile,
  candidateIndex: number,
): void {
  if (profile.provider) {
    record.provider = profile.provider;
  } else {
    delete record.provider;
  }
  if (profile.model) {
    record.model = profile.model;
  } else {
    delete record.model;
  }
  if (profile.thinking) {
    record.thinking = profile.thinking;
  } else {
    delete record.thinking;
  }
  record.modelCandidateIndex = candidateIndex;
}

function tightenSessionPermissions(sessionDir: string, taskId: string): void {
  try {
    for (const name of readdirSync(sessionDir)) {
      if (name.endsWith(".jsonl") && name.includes(taskId)) {
        try { chmodSync(join(sessionDir, name), 0o600); } catch { /* best-effort */ }
      }
    }
  } catch {
    // best-effort
  }
}

function signalProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (pid && pid > 0) {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // 进程组不存在或平台不支持时降级为单进程 kill
    }
  }
  try { child.kill(signal); } catch { /* 已退出 */ }
}

async function waitUntilPidExits(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!defaultIsPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 40));
  }
  return !defaultIsPidAlive(pid);
}

function endStreamWithTimeout(stream: WriteStream, timeoutMs: number): Promise<void> {
  if (stream.destroyed || stream.writableEnded) return Promise.resolve();
  return new Promise<void>((resolveDone) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveDone();
    };
    const timer = setTimeout(() => {
      try { stream.destroy(); } catch { /* 忽略 */ }
      finish();
    }, timeoutMs);
    timer.unref?.();
    stream.once("error", finish);
    stream.once("close", finish);
    try {
      stream.end(finish);
    } catch {
      finish();
    }
  });
}

function stripDiagnosticNodeOptions(raw: string | undefined): string | undefined {
  if (!raw || !raw.trim()) return undefined;
  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;
  let escaped = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (escaped) {
      current += ch;
      inToken = true;
      escaped = false;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      inToken = true;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === "\\") {
        escaped = true;
      } else {
        current += ch;
      }
      inToken = true;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      inToken = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    current += ch;
    inToken = true;
  }
  if (escaped) current += "\\";
  if (inToken) tokens.push(current);

  const kept: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (
      tok === "--heapsnapshot-near-heap-limit"
      || tok === "--diagnostic-dir"
    ) {
      // 空格分隔参数形式（如 --diagnostic-dir /tmp/dir）一并跳过其值
      if (i + 1 < tokens.length && !tokens[i + 1].startsWith("-")) {
        i += 1;
      }
      continue;
    }
    if (
      tok.startsWith("--heapsnapshot-near-heap-limit=")
      || tok.startsWith("--diagnostic-dir=")
    ) {
      continue;
    }
    kept.push(/[\s"'\\]/.test(tok) ? `"${tok.replace(/([\\"])/g, "\\$1")}"` : tok);
  }
  return kept.length > 0 ? kept.join(" ") : undefined;
}

export class PiWorkerRunner {
  readonly store: TaskStore;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly explicitPiBinary?: string;
  private readonly collectGitChangesFn: (cwd: string) => Promise<string[]>;
  private readonly pipeDrainGraceMs: number;
  private readonly streamEndTimeoutMs: number;
  private readonly repoRoot: string | undefined;
  private readonly active = new Map<string, ActiveExecution>();
  private readonly inFlight = new Set<string>();
  private shutdownPromise: Promise<void> | null = null;

  constructor(options: PiWorkerRunnerOptions = {}) {
    this.baseEnv = options.env ?? process.env;
    this.store = options.store ?? new TaskStore(undefined);
    this.explicitPiBinary = options.piBinary;
    this.repoRoot = options.repoRoot;
    this.collectGitChangesFn = options.collectGitChanges ?? collectGitChanges;
    this.pipeDrainGraceMs = options.pipeDrainGraceMs ?? PIPE_DRAIN_GRACE_MS;
    this.streamEndTimeoutMs = options.streamEndTimeoutMs ?? STREAM_END_TIMEOUT_MS;
  }

  private assertNotNested(): void {
    if (isNestedWorkerEnv(this.baseEnv)) {
      throw new Error("检测到处于 pi-worker / Pi 子代理嵌套环境中，禁止递归委派任务");
    }
  }

  private resolveBinary(): string {
    if (this.explicitPiBinary) return this.explicitPiBinary;
    return resolvePiBinary(this.baseEnv);
  }

  private buildArgs(record: TaskRecord): string[] {
    const appendPrompt = record.readOnly
      ? `${PROTOCOL_APPEND_PROMPT}\n${READONLY_APPEND_PROMPT}`
      : PROTOCOL_APPEND_PROMPT;
    const workerModeExtensions = this.store.loadConfig(this.baseEnv).workerModeExtensions;
    const args: string[] = [
      "--mode", "json",
      "--print",
      "--session-dir", record.sessionDir,
      "--session-id", record.taskId,
      ...resolveWorkerExtensionArgs(this.repoRoot, workerModeExtensions, { readOnly: record.readOnly }),
      "--tools", "+codemode",
      "--exclude-tools", record.excludeTools.join(","),
      "--no-prompt-templates",
      "--no-context-files",
    ];
    for (const contextFile of discoverProjectContextFiles(record.cwd)) {
      args.push("--append-system-prompt", contextFile);
    }
    args.push("--append-system-prompt", appendPrompt);
    if (record.provider) args.push("--provider", record.provider);
    if (record.model) args.push("--model", record.model);
    if (record.thinking) args.push("--thinking", record.thinking);
    return args;
  }

  private buildChildEnv(record: TaskRecord): NodeJS.ProcessEnv {
    const currentDepth = Number(this.baseEnv.PI_WORKER_DEPTH ?? "0");
    const nextDepth = Number.isFinite(currentDepth) && currentDepth >= 0 ? currentDepth + 1 : 1;
    const childEnv: NodeJS.ProcessEnv = {
      ...this.baseEnv,
      PI_SUBAGENT_CHILD: "1",
      PI_WORKER_DEPTH: String(nextDepth),
      PI_WORKER_OUTCOME_FILE: record.outcomePath,
      PI_WORKER_STEER_FILE: record.steerPath,
    };
    delete childEnv.PI_SESSION_OWNER_ID;
    delete childEnv.PI_WORKER_AGY;
    const sanitizedNodeOpts = stripDiagnosticNodeOptions(childEnv.NODE_OPTIONS);
    if (sanitizedNodeOpts) {
      childEnv.NODE_OPTIONS = sanitizedNodeOpts;
    } else {
      delete childEnv.NODE_OPTIONS;
    }
    return childEnv;
  }

  private launchRound(
    record: TaskRecord,
    promptText: string,
    onProgress?: (event: FormattedStreamEvent) => void,
  ): ActiveExecution {
    const piBinary = this.resolveBinary();
    const candidates: WorkerModelProfile[] = record.modelCandidates && record.modelCandidates.length > 0
      ? record.modelCandidates.map((c) => ({ ...c }))
      : [{
          ...(record.provider ? { provider: record.provider } : {}),
          ...(record.model ? { model: record.model } : {}),
          ...(record.thinking ? { thinking: record.thinking } : {}),
        }];
    const startIndex = Math.min(Math.max(0, record.modelCandidateIndex ?? 0), candidates.length - 1);
    applyProfileToRecord(record, candidates[startIndex], startIndex);

    const holdsWriteLock = !record.readOnly;
    if (holdsWriteLock) {
      const lockResult = this.store.acquireCwdLock(
        record.cwd,
        { taskId: record.taskId, ownerPid: process.pid },
        { inFlightTaskIds: this.inFlight },
      );
      if ("conflictTaskId" in lockResult) {
        throw new Error(
          `同一工作区 ${record.cwd} 已有运行中任务（taskId=${lockResult.conflictTaskId}），禁止并发写入`,
        );
      }
    }

    // 获锁后再清理上一轮残留 outcome、steer 队列及其游标文件，避免并发冲突时误删原结果
    try { unlinkSync(record.outcomePath); } catch { /* 文件不存在忽略 */ }
    try { unlinkSync(record.steerPath); } catch { /* 文件不存在忽略 */ }
    try { unlinkSync(getSteerCursorPath(record.steerPath)); } catch { /* 文件不存在忽略 */ }

    const firstArgs = this.buildArgs(record);
    const firstChildEnv = this.buildChildEnv(record);
    let firstChild: ChildProcess;
    try {
      firstChild = spawn(piBinary, firstArgs, {
        cwd: record.cwd,
        env: firstChildEnv,
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      if (holdsWriteLock) this.store.releaseCwdLock(record.cwd, record.taskId);
      throw err;
    }

    const now = new Date().toISOString();
    record.status = "running";
    record.pid = firstChild.pid ?? null;
    const pidSig = firstChild.pid ? this.store.getProcessSignature(firstChild.pid) : null;
    if (pidSig) {
      record.pidSignature = pidSig;
    } else {
      delete record.pidSignature;
    }
    record.updatedAt = now;
    record.lastActivityAt = now;

    let logStream: WriteStream | null = null;
    let eventsStream: WriteStream | null = null;
    let execState: ActiveExecution;
    let resolveSettled!: (finalRecord: TaskRecord) => void;

    try {
      this.inFlight.add(record.taskId);
      this.store.save(record);

      const settled = new Promise<TaskRecord>((r) => { resolveSettled = r; });

      execState = {
        record,
        child: firstChild,
        cancelled: false,
        finalizing: false,
        killTimer: null,
        settled,
        waiters: new Set(),
        ...(onProgress ? { onProgress } : {}),
      };
      this.active.set(record.taskId, execState);

      logStream = createWriteStream(record.logPath, { flags: "a", mode: 0o600 });
      logStream.on("error", () => { /* 日志写入失败不阻塞主流程 */ });
      eventsStream = createWriteStream(record.eventsPath, { flags: "a", mode: 0o600 });
      eventsStream.on("error", () => { /* 进度流写入失败不阻塞主流程 */ });
    } catch (err) {
      signalProcessGroup(firstChild, "SIGKILL");
      try { logStream?.destroy(); } catch { /* 忽略 */ }
      try { eventsStream?.destroy(); } catch { /* 忽略 */ }
      this.active.delete(record.taskId);
      this.inFlight.delete(record.taskId);
      if (holdsWriteLock) this.store.releaseCwdLock(record.cwd, record.taskId);
      throw err;
    }

    const activeLogStream = logStream;
    const activeEventsStream = eventsStream;
    const eventFormatter = createEventFormatter({ round: record.roundCount });
    const pendingBashCommands = new Map<string, { command: string; startSeq: number }>();
    const compactCommandPreview = (text: string): string => {
      const cleaned = text.replace(/\s+/g, " ").trim();
      if (cleaned.length <= MAX_EXECUTED_COMMAND_PREVIEW_CHARS) return cleaned;
      return `${cleaned.slice(0, MAX_EXECUTED_COMMAND_PREVIEW_CHARS)}…`;
    };
    const recordFormattedEvents = (formatted: FormattedStreamEvent[]): void => {
      for (const item of formatted) {
        activeEventsStream.write(`${JSON.stringify(item)}\n`);
        if (item.kind === "tool_start" && item.toolName === "bash") {
          const key = item.toolCallId ?? "bash";
          pendingBashCommands.set(key, {
            command: compactCommandPreview(item.detail ?? item.preview ?? ""),
            startSeq: item.seq,
          });
        } else if (item.kind === "tool_end" && item.toolName === "bash") {
          const key = item.toolCallId ?? "bash";
          const started = pendingBashCommands.get(key);
          if (started) pendingBashCommands.delete(key);
          const entry: ExecutedCommandEvidence = {
            round: item.round ?? record.roundCount,
            startSeq: started?.startSeq ?? item.seq,
            endSeq: item.seq,
            command: started?.command ?? "",
            isError: item.isError === true,
            ...(item.durationMs !== undefined ? { durationMs: item.durationMs } : {}),
          };
          record.executedCommands.push(entry);
          if (record.executedCommands.length > MAX_EXECUTED_COMMANDS) {
            record.executedCommands.splice(0, record.executedCommands.length - MAX_EXECUTED_COMMANDS);
          }
        }
        try { onProgress?.(item); } catch { /* 进度通知异常不阻塞主流程 */ }
      }
    };

    const pushRecentEvent = (evt: TaskRecord["recentEvents"][number]): void => {
      record.recentEvents.push(evt);
      if (record.recentEvents.length > MAX_RECENT_EVENTS) {
        record.recentEvents.splice(0, record.recentEvents.length - MAX_RECENT_EVENTS);
      }
    };

    execState.emitSteerEvent = async (input) => {
      if (activeEventsStream.destroyed || activeEventsStream.writableEnded) {
        const fallbackEv = appendSteerEvent(record.eventsPath, {
          round: record.roundCount,
          message: input.message,
          source: input.source,
          timestamp: input.timestamp,
        });
        try { onProgress?.(fallbackEv); } catch { /* 进度通知异常不阻塞主流程 */ }
        return fallbackEv;
      }
      const ev = eventFormatter.emitSteer(input.message, input.source, input.timestamp);
      await new Promise<void>((resolveWrite) => {
        activeEventsStream.write(`${JSON.stringify(ev)}\n`, () => resolveWrite());
      });
      try { onProgress?.(ev); } catch { /* 进度通知异常不阻塞主流程 */ }
      return ev;
    };

    // 跨候选共享：一旦任一候选产出有效工具调用或非错误回复（或处于第 2+ 轮），后续顺延保留 session 并发送续跑指令
    let hasMeaningfulProgress = record.roundCount > 1;
    let didFallbackThisRound = false;
    let roundFinished = false;

    const finishRound = async (input: {
      exitCode: number | null;
      signal: NodeJS.Signals | null;
      spawnError: Error | null;
      outcome: ReturnType<typeof readOutcomeFile>;
      lastAssistantText: string;
      lastStopReason: string | null;
      lastErrorMessage: string | null;
      sawRetryFailed: boolean;
      sawAgentAborted: boolean;
      stderrBuf: string;
      overrideError?: string;
    }): Promise<void> => {
      if (roundFinished) return;
      roundFinished = true;
      execState.finalizing = true;

      if (execState.killTimer) {
        clearTimeout(execState.killTimer);
        execState.killTimer = null;
      }

      try {
        recordFormattedEvents(eventFormatter.flush());
        await endStreamWithTimeout(activeLogStream, this.streamEndTimeoutMs);

        const endedAt = new Date().toISOString();
        record.pid = null;
        delete record.pidSignature;
        record.exitCode = input.exitCode;
        record.updatedAt = endedAt;
        record.lastActivityAt = endedAt;

        if (execState.cancelled) {
          record.status = "cancelled";
          record.error = "cancelled by user";
        } else if (input.spawnError) {
          record.status = "failed";
          record.error = `spawn error: ${input.spawnError.message}`;
        } else if (input.outcome) {
          record.status = input.outcome.status;
          record.summary = input.outcome.summary || null;
          record.question = input.outcome.question;
          record.options = input.outcome.options;
          record.verifiedCommands = input.outcome.verifiedCommands;
          record.stopReason = input.outcome.stopReason ?? input.lastStopReason;
          record.error = input.overrideError ?? input.outcome.error;
        } else if (input.exitCode !== 0) {
          record.status = "failed";
          record.stopReason = input.lastStopReason;
          const detail = truncateTail(input.stderrBuf.trim(), 4000);
          record.error = input.overrideError
            ?? (detail || (input.signal ? `terminated by ${input.signal}` : `pi exited with code ${input.exitCode}`));
        } else if (
          input.lastStopReason === "error"
          || input.lastStopReason === "aborted"
          || input.sawRetryFailed
          || input.sawAgentAborted
        ) {
          record.status = "failed";
          record.stopReason = input.lastStopReason;
          record.error = input.overrideError ?? input.lastErrorMessage ?? input.lastStopReason ?? "agent execution failed";
        } else {
          record.status = "done";
          record.stopReason = input.lastStopReason;
          record.summary = input.lastAssistantText ? truncateTail(input.lastAssistantText.trim(), 4000) : "";
          record.question = null;
          record.options = [];
          record.verifiedCommands = [];
          record.error = null;
        }

        recordFormattedEvents([
          eventFormatter.emitStatus(
            record.status,
            record.question ?? record.error ?? record.summary ?? undefined,
          ),
        ]);
        await endStreamWithTimeout(activeEventsStream, this.streamEndTimeoutMs);

        record.gitChanges = await this.collectGitChangesFn(record.cwd);
        tightenSessionPermissions(record.sessionDir, record.taskId);

        // 终态一次性原子落盘后再释放锁与 inFlight 保护，消除 orphan_process 竞态
        this.store.save(record);
      } finally {
        if (holdsWriteLock) this.store.releaseCwdLock(record.cwd, record.taskId);
        this.active.delete(record.taskId);
        this.inFlight.delete(record.taskId);

        for (const notify of execState.waiters) {
          notify(record);
        }
        execState.waiters.clear();
        resolveSettled(record);
      }
    };

    const attachAttempt = (
      child: ChildProcess,
      attemptIndex: number,
      attemptPrompt: string,
    ): void => {
      let lastAssistantText = "";
      let lastStopReason: string | null = null;
      let lastErrorMessage: string | null = null;
      let sawRetryFailed = false;
      let sawAgentAborted = false;
      let stderrBuf = "";
      let spawnError: Error | null = null;

      const lineSplitter = createLineSplitter((line) => {
        if (!line.trim()) return;
        activeLogStream.write(`${line}\n`);
        recordFormattedEvents(eventFormatter.feedRawLine(line));

        const assistant = extractAssistantMessage(line);
        if (assistant) {
          if (assistant.text) lastAssistantText = assistant.text;
          if (assistant.stopReason) lastStopReason = assistant.stopReason;
          if (assistant.errorMessage) lastErrorMessage = assistant.errorMessage;
          if (
            assistant.stopReason !== "error"
            && assistant.stopReason !== "aborted"
            && (assistant.text.trim().length > 0 || assistant.stopReason === "toolUse")
          ) {
            hasMeaningfulProgress = true;
          }
        }

        const evt = parsePiJsonLine(line);
        if (!evt) return;

        const ts = evt.timestamp;
        record.lastActivityAt = ts;
        if (evt.kind === "tool_start" || evt.kind === "tool_end") {
          hasMeaningfulProgress = true;
        }
        if (evt.kind === "tool_start" && evt.toolName) record.lastTool = evt.toolName;
        if (evt.kind === "turn_end") record.turnCount += 1;
        if (evt.kind === "retry_failed") {
          sawRetryFailed = true;
          if (evt.errorMessage) lastErrorMessage = evt.errorMessage;
        }
        if (evt.kind === "agent_aborted") sawAgentAborted = true;

        if (evt.kind !== "other") {
          pushRecentEvent(evt);
        }
      });

      child.stdout?.on("data", (chunk: Buffer) => {
        lineSplitter.push(chunk);
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        stderrBuf += chunk.toString("utf8");
        if (stderrBuf.length > MAX_STDERR_CHARS) {
          stderrBuf = stderrBuf.slice(stderrBuf.length - MAX_STDERR_CHARS);
        }
      });

      child.stdin?.on("error", () => {
        // 子进程提前退出触发 EPIPE 时忽略，由 close/exit 统一处理
      });
      try {
        child.stdin?.end(attemptPrompt, "utf8");
      } catch {
        // 忽略同步写入错误，由 close/exit 统一处理
      }

      child.on("error", (err) => {
        spawnError = err;
      });

      let attemptClosed = false;
      let drainGraceTimer: NodeJS.Timeout | null = null;

      const handleAttemptClosed = (exitCode: number | null, signal: NodeJS.Signals | null): void => {
        if (drainGraceTimer) {
          clearTimeout(drainGraceTimer);
          drainGraceTimer = null;
        }
        if (attemptClosed) return;
        attemptClosed = true;

        if (execState.killTimer) {
          clearTimeout(execState.killTimer);
          execState.killTimer = null;
        }

        lineSplitter.flush();
        const outcome = readOutcomeFile(record.outcomePath);
        const attemptError = outcome?.error
          ?? lastErrorMessage
          ?? (stderrBuf.trim() ? truncateTail(stderrBuf.trim(), 4000) : null)
          ?? (signal ? `terminated by ${signal}` : exitCode !== 0 && exitCode !== null ? `pi exited with code ${exitCode}` : lastStopReason ?? "agent execution failed");

        const classification = classifyFallbackError({
          cancelled: execState.cancelled,
          spawnError,
          outcomeStatus: outcome?.status ?? null,
          exitCode,
          signal,
          stopReason: outcome?.stopReason ?? lastStopReason,
          errorMessage: outcome?.error ?? lastErrorMessage,
          stderr: stderrBuf,
          sawRetryFailed,
        });

        const currentProfile = candidates[attemptIndex];
        const hasNextCandidate = attemptIndex + 1 < candidates.length;

        if (classification.shouldFallback && classification.category && hasNextCandidate && !execState.cancelled) {
          const fallbackTs = new Date().toISOString();
          const attemptRecord: FallbackAttemptRecord = {
            attempt: (record.fallbackAttempts?.length ?? 0) + 1,
            round: record.roundCount,
            ...(currentProfile.provider ? { provider: currentProfile.provider } : {}),
            ...(currentProfile.model ? { model: currentProfile.model } : {}),
            ...(currentProfile.thinking ? { thinking: currentProfile.thinking } : {}),
            category: classification.category,
            error: truncateTail(attemptError, 500),
            timestamp: fallbackTs,
          };
          if (!record.fallbackAttempts) record.fallbackAttempts = [];
          record.fallbackAttempts.push(attemptRecord);
          didFallbackThisRound = true;

          // 刷新上一候选残留块与未闭合工具追踪；删除失败 outcomePath，保留 steerPath 及其游标
          recordFormattedEvents(eventFormatter.flush());
          pendingBashCommands.clear();
          try { unlinkSync(record.outcomePath); } catch { /* 忽略 */ }

          const nextIndex = attemptIndex + 1;
          const nextProfile = candidates[nextIndex];
          const fromLabel = formatModelLabel(currentProfile);
          const toLabel = formatModelLabel(nextProfile);
          const totalInRound = candidates.length - startIndex;
          const attemptNoInRound = attemptIndex - startIndex + 1;

          recordFormattedEvents([
            eventFormatter.emitFallback({
              fromModel: fromLabel,
              toModel: toLabel,
              category: classification.category,
              reason: truncateTail(attemptError, 500),
              attempt: attemptNoInRound,
              total: totalInRound,
            }),
          ]);
          pushRecentEvent({
            kind: "fallback",
            text: `${fromLabel} → ${toLabel}`,
            errorMessage: truncateTail(attemptError, 500),
            timestamp: fallbackTs,
          });

          const nextPrompt = hasMeaningfulProgress
            ? buildFallbackResumePrompt({
                fromModel: fromLabel,
                toModel: toLabel,
                category: classification.category,
              })
            : promptText;
          if (!hasMeaningfulProgress) {
            cleanupTaskSessionFiles(record.sessionDir, record.taskId);
            // 零进展删 session 从头重跑时同步重置 steer 游标，防止 m1 失败前已扫过但尚未落入 session 的插话永久丢失
            try { unlinkSync(getSteerCursorPath(record.steerPath)); } catch { /* 忽略 */ }
          }

          // 再次检查取消竞态：若切换间隙被取消，绝不 spawn 下一候选
          if (execState.cancelled) {
            void finishRound({
              exitCode,
              signal,
              spawnError,
              outcome,
              lastAssistantText,
              lastStopReason,
              lastErrorMessage,
              sawRetryFailed,
              sawAgentAborted,
              stderrBuf,
            });
            return;
          }

          applyProfileToRecord(record, nextProfile, nextIndex);
          // 每候选必须重新构造 argv 与 childEnv，绝不复用上一候选模型参数
          const nextArgs = this.buildArgs(record);
          const nextChildEnv = this.buildChildEnv(record);
          let nextChild: ChildProcess;
          try {
            nextChild = spawn(piBinary, nextArgs, {
              cwd: record.cwd,
              env: nextChildEnv,
              detached: true,
              stdio: ["pipe", "pipe", "pipe"],
            });
          } catch (err) {
            void finishRound({
              exitCode: null,
              signal: null,
              spawnError: err as Error,
              outcome: null,
              lastAssistantText: "",
              lastStopReason: null,
              lastErrorMessage: null,
              sawRetryFailed: false,
              sawAgentAborted: false,
              stderrBuf: "",
            });
            return;
          }

          const switchedAt = new Date().toISOString();
          execState.child = nextChild;
          record.pid = nextChild.pid ?? null;
          const nextPidSig = nextChild.pid ? this.store.getProcessSignature(nextChild.pid) : null;
          if (nextPidSig) {
            record.pidSignature = nextPidSig;
          } else {
            delete record.pidSignature;
          }
          record.updatedAt = switchedAt;
          record.lastActivityAt = switchedAt;
          try {
            this.store.save(record);
          } catch {
            // 顺延中间态落盘失败不中断恢复，终态会再次落盘
          }

          attachAttempt(nextChild, nextIndex, nextPrompt);
          return;
        }

        // 本轮若经历过顺延且最终候选仍以可顺延错失败（候选耗尽），仅按本轮统计并汇总错误
        let overrideError: string | undefined;
        if (didFallbackThisRound && classification.shouldFallback && classification.category && !execState.cancelled) {
          const finalTs = new Date().toISOString();
          if (!record.fallbackAttempts) record.fallbackAttempts = [];
          record.fallbackAttempts.push({
            attempt: record.fallbackAttempts.length + 1,
            round: record.roundCount,
            ...(currentProfile.provider ? { provider: currentProfile.provider } : {}),
            ...(currentProfile.model ? { model: currentProfile.model } : {}),
            ...(currentProfile.thinking ? { thinking: currentProfile.thinking } : {}),
            category: classification.category,
            error: truncateTail(attemptError, 500),
            timestamp: finalTs,
          });
          const currentRoundAttempts = record.fallbackAttempts.filter((a) => a.round === record.roundCount);
          overrideError = formatExhaustedFallbackError(currentRoundAttempts, attemptError);
        }

        void finishRound({
          exitCode,
          signal,
          spawnError,
          outcome,
          lastAssistantText,
          lastStopReason,
          lastErrorMessage,
          sawRetryFailed,
          sawAgentAborted,
          stderrBuf,
          ...(overrideError ? { overrideError } : {}),
        });
      };

      child.on("exit", (code, signal) => {
        if (attemptClosed || drainGraceTimer) return;
        drainGraceTimer = setTimeout(() => {
          drainGraceTimer = null;
          if (attemptClosed) return;
          // 先清杀继承管道的残留孙进程组（防止释锁或切换候选后继续写入工作区），再销毁管道收尾
          signalProcessGroup(child, "SIGKILL");
          try { child.stdin?.destroy(); } catch { /* 忽略 */ }
          try { child.stdout?.destroy(); } catch { /* 忽略 */ }
          try { child.stderr?.destroy(); } catch { /* 忽略 */ }
          handleAttemptClosed(code, signal);
        }, this.pipeDrainGraceMs);
        drainGraceTimer.unref?.();
      });

      child.on("close", (code, signal) => {
        handleAttemptClosed(code, signal);
      });
    };

    attachAttempt(firstChild, startIndex, promptText);
    return execState;
  }

  private async waitForState(taskId: string, waitSeconds: number): Promise<TaskRecord> {
    const active = this.active.get(taskId);
    if (!active || waitSeconds <= 0) {
      return this.getSnapshot(taskId);
    }

    return await new Promise<TaskRecord>((resolveWait) => {
      const timer = setTimeout(() => {
        active.waiters.delete(onDone);
        resolveWait(this.getSnapshot(taskId));
      }, waitSeconds * 1000);
      timer.unref?.();

      const onDone = (finalRecord: TaskRecord): void => {
        clearTimeout(timer);
        resolveWait({ ...finalRecord, recentEvents: [...finalRecord.recentEvents] });
      };
      active.waiters.add(onDone);
    });
  }

  private getSnapshot(taskId: string): TaskRecord {
    const active = this.active.get(taskId);
    if (active) {
      return {
        ...active.record,
        ...(active.record.modelCandidates
          ? { modelCandidates: active.record.modelCandidates.map((c) => ({ ...c })) }
          : {}),
        ...(active.record.fallbackAttempts
          ? { fallbackAttempts: active.record.fallbackAttempts.map((a) => ({ ...a })) }
          : {}),
        options: [...active.record.options],
        verifiedCommands: [...active.record.verifiedCommands],
        executedCommands: active.record.executedCommands.map((c) => ({ ...c })),
        gitChanges: [...active.record.gitChanges],
        recentEvents: [...active.record.recentEvents],
      };
    }
    const loaded = this.store.load(taskId, { inFlightTaskIds: this.inFlight });
    if (!loaded) throw new Error(`未找到任务: ${taskId}`);
    return loaded;
  }

  async start(input: StartTaskInput): Promise<TaskRecord> {
    this.assertNotNested();
    const canonicalCwd = validateCwd(input.cwd);
    if (typeof input.prompt !== "string" || !input.prompt.trim()) {
      throw new Error("prompt 不能为空");
    }
    if (input.provider && !input.model) {
      throw new Error("指定 provider 时必须同时指定 model");
    }
    const tier = validateWorkerTier(input.tier);
    const readOnly = input.readOnly === true;
    const rawParentSession = input.parentSessionId ?? this.baseEnv.PI_WORKER_PARENT_SESSION_ID;
    const parentSessionId = typeof rawParentSession === "string" && rawParentSession.trim()
      ? rawParentSession.trim()
      : undefined;
    const title = sanitizeTaskTitle(input.title) ?? extractTitleFromPrompt(input.prompt);
    const parentSessionTitle = sanitizeTaskTitle(input.parentSessionTitle);

    let modelSelectionSource: ModelSelectionSource;
    let modelCandidates: WorkerModelProfile[];
    if (input.model !== undefined) {
      modelSelectionSource = "explicit";
      const tierDefaultThinking = this.store.resolveModelProfile(tier, this.baseEnv).thinking;
      const explicitThinking = input.thinking ?? tierDefaultThinking;
      modelCandidates = [{
        ...(input.provider ? { provider: input.provider } : {}),
        model: input.model,
        ...(explicitThinking ? { thinking: explicitThinking } : {}),
      }];
    } else {
      modelSelectionSource = "tier";
      const profiles = this.store.resolveModelProfiles(tier, this.baseEnv);
      modelCandidates = input.thinking !== undefined
        ? dedupeModelProfiles(profiles.map((p) => ({ ...p, thinking: input.thinking })))
        : profiles;
    }
    const primaryProfile = modelCandidates[0] ?? {};
    const waitSeconds = validateWaitSeconds(input.waitSeconds);
    const excludeTools = mergeExcludeTools(input.excludeTools, readOnly);

    const taskId = randomUUID();
    const paths = this.store.allocateTaskPaths(taskId);
    const now = new Date().toISOString();

    const record: TaskRecord = {
      taskId,
      cwd: canonicalCwd,
      ...(parentSessionId ? { parentSessionId } : {}),
      ...(title ? { title } : {}),
      ...(parentSessionTitle ? { parentSessionTitle } : {}),
      prompt: sanitizeStoredPrompt(input.prompt),
      sessionDir: paths.sessionDir,
      logPath: paths.logPath,
      eventsPath: paths.eventsPath,
      outcomePath: paths.outcomePath,
      steerPath: paths.steerPath,
      status: "running",
      pid: null,
      ...(tier ? { tier } : {}),
      ...(readOnly ? { readOnly: true } : {}),
      ...(primaryProfile.model ? { model: primaryProfile.model } : {}),
      ...(primaryProfile.provider ? { provider: primaryProfile.provider } : {}),
      ...(primaryProfile.thinking ? { thinking: primaryProfile.thinking } : {}),
      modelSelectionSource,
      modelCandidates,
      modelCandidateIndex: 0,
      excludeTools,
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
    };

    const execState = this.launchRound(record, input.prompt, input.onProgress);
    input.onTaskCreated?.(taskId);
    if (input.waitUntilSettled) {
      const settled = await execState.settled;
      return { ...settled, recentEvents: [...settled.recentEvents] };
    }
    return this.waitForState(taskId, waitSeconds);
  }

  async reply(input: ReplyTaskInput): Promise<TaskRecord> {
    this.assertNotNested();
    if (typeof input.reply !== "string" || !input.reply.trim()) {
      throw new Error("reply 不能为空");
    }
    const waitSeconds = validateWaitSeconds(input.waitSeconds);

    const existing = this.getSnapshot(input.taskId);
    if (existing.status === "running") {
      throw new Error(`任务 ${existing.taskId} 正在运行中，无法立即回复`);
    }

    const nextTier = validateWorkerTier(input.tier);
    const finalTier = nextTier ?? existing.tier;

    let modelSelectionSource: ModelSelectionSource;
    let modelCandidates: WorkerModelProfile[];
    let startIndex = 0;

    if (input.model !== undefined) {
      const resolvedProvider = input.provider ?? (input.model.includes("/") ? undefined : existing.provider);
      const tierThinking = nextTier ? this.store.resolveModelProfile(nextTier, this.baseEnv).thinking : undefined;
      const resolvedThinking = input.thinking ?? tierThinking ?? existing.thinking;
      modelSelectionSource = "explicit";
      modelCandidates = [{
        ...(resolvedProvider ? { provider: resolvedProvider } : {}),
        model: input.model,
        ...(resolvedThinking ? { thinking: resolvedThinking } : {}),
      }];
    } else if (input.provider !== undefined && nextTier === undefined) {
      // 兼容既有 provider-only 切换：必须已有 model，视为显式单模型锁
      if (!existing.model) {
        throw new Error("指定 provider 时必须同时指定 model");
      }
      const resolvedThinking = input.thinking ?? existing.thinking;
      modelSelectionSource = "explicit";
      modelCandidates = [{
        provider: input.provider,
        model: existing.model,
        ...(resolvedThinking ? { thinking: resolvedThinking } : {}),
      }];
    } else if (nextTier !== undefined) {
      const tierProfiles = this.store.resolveModelProfiles(nextTier, this.baseEnv);
      if (input.provider !== undefined) {
        const targetModel = tierProfiles[0]?.model ?? existing.model;
        if (!targetModel) {
          throw new Error("指定 provider 时必须同时指定 model");
        }
        const resolvedThinking = input.thinking ?? tierProfiles[0]?.thinking ?? existing.thinking;
        modelSelectionSource = "explicit";
        modelCandidates = [{
          provider: input.provider,
          model: targetModel,
          ...(resolvedThinking ? { thinking: resolvedThinking } : {}),
        }];
      } else {
        modelSelectionSource = "tier";
        modelCandidates = input.thinking !== undefined
          ? dedupeModelProfiles(tierProfiles.map((p) => ({ ...p, thinking: input.thinking })))
          : tierProfiles;
      }
    } else {
      const isExplicitLock = existing.modelSelectionSource === "explicit"
        || (existing.modelSelectionSource === undefined && existing.tier === undefined);
      if (existing.status === "failed" && !isExplicitLock) {
        // 非显式锁任务失败后 reply：从 config.json 重载对应档位完整候选链并从首项重启
        const freshProfiles = this.store.resolveModelProfiles(existing.tier, this.baseEnv);
        modelSelectionSource = "tier";
        modelCandidates = input.thinking !== undefined
          ? dedupeModelProfiles(freshProfiles.map((p) => ({ ...p, thinking: input.thinking })))
          : freshProfiles;
        startIndex = 0;
      } else if (existing.modelCandidates && existing.modelCandidates.length > 0) {
        modelSelectionSource = existing.modelSelectionSource ?? (isExplicitLock ? "explicit" : "tier");
        const existingIdx = Math.min(Math.max(0, existing.modelCandidateIndex ?? 0), existing.modelCandidates.length - 1);
        if (input.thinking !== undefined) {
          // 显式覆盖 thinking 时基于剩余候选链去重，保持从当前跑通模型起步
          modelCandidates = dedupeModelProfiles(
            existing.modelCandidates.slice(existingIdx).map((p) => ({ ...p, thinking: input.thinking })),
          );
          startIndex = 0;
        } else {
          modelCandidates = existing.modelCandidates.map((p) => ({ ...p }));
          startIndex = existingIdx;
        }
      } else {
        modelSelectionSource = existing.modelSelectionSource ?? (isExplicitLock ? "explicit" : "tier");
        const resolvedThinking = input.thinking ?? existing.thinking;
        modelCandidates = [{
          ...(existing.provider ? { provider: existing.provider } : {}),
          ...(existing.model ? { model: existing.model } : {}),
          ...(resolvedThinking ? { thinking: resolvedThinking } : {}),
        }];
        startIndex = 0;
      }
    }

    const activeProfile = modelCandidates[startIndex] ?? {};
    if (activeProfile.provider && !activeProfile.model) {
      throw new Error("指定 provider 时必须同时指定 model");
    }

    // 重置上一轮终态字段，避免新轮运行期间 status 读到旧问题/旧摘要；保留跨轮 fallbackAttempts
    const {
      model: _prevModel,
      provider: _prevProvider,
      thinking: _prevThinking,
      tier: _prevTier,
      modelSelectionSource: _prevSource,
      modelCandidates: _prevCandidates,
      modelCandidateIndex: _prevIndex,
      ...baseExisting
    } = existing;
    const nextRecord: TaskRecord = {
      ...baseExisting,
      ...(finalTier ? { tier: finalTier } : {}),
      ...(activeProfile.model ? { model: activeProfile.model } : {}),
      ...(activeProfile.provider ? { provider: activeProfile.provider } : {}),
      ...(activeProfile.thinking ? { thinking: activeProfile.thinking } : {}),
      modelSelectionSource,
      modelCandidates,
      modelCandidateIndex: startIndex,
      ...(existing.fallbackAttempts
        ? { fallbackAttempts: existing.fallbackAttempts.map((a) => ({ ...a })) }
        : {}),
      roundCount: existing.roundCount + 1,
      status: "running",
      summary: null,
      question: null,
      options: [],
      verifiedCommands: [],
      executedCommands: [],
      stopReason: null,
      exitCode: null,
      error: null,
    };

    const execState = this.launchRound(nextRecord, input.reply, input.onProgress);
    input.onTaskCreated?.(nextRecord.taskId);
    if (input.waitUntilSettled) {
      const settled = await execState.settled;
      return { ...settled, recentEvents: [...settled.recentEvents] };
    }
    return this.waitForState(nextRecord.taskId, waitSeconds);
  }

  async status(input: StatusTaskInput): Promise<TaskRecord> {
    const waitSeconds = validateWaitSeconds(input.waitSeconds);
    return this.waitForState(input.taskId, waitSeconds);
  }

  /**
   * 向运行中任务实时插话（非阻塞）：写入磁盘 steer 队列由 worker 扩展在当前 turn
   * 工具执行完、下一次 LLM 请求前注入；同时追加统一 steer 事件供监控面板展示。
   * 兼容本进程 active 与跨进程运行中的 detached 任务；非运行态拒绝并引导 pi_worker_reply。
   */
  async steer(input: SteerTaskInput): Promise<SteerTaskResult> {
    this.assertNotNested();
    if (typeof input.taskId !== "string" || !input.taskId.trim()) {
      throw new Error("taskId 不能为空");
    }
    const message = typeof input.message === "string" ? input.message.trim() : "";
    if (!message) {
      throw new Error("message 不能为空");
    }
    const source = input.source === "app" ? "app" : "agent";
    const snapshot = this.getSnapshot(input.taskId.trim());
    if (snapshot.status !== "running") {
      throw new Error(
        `任务 ${snapshot.taskId} 当前状态为 ${snapshot.status}，非运行中无法实时插话；请改用 pi_worker_reply 沿原 Session 续跑`,
      );
    }

    const steerId = randomUUID();
    const queuedAt = new Date().toISOString();
    appendSteerEntry(snapshot.steerPath, { id: steerId, message, createdAt: queuedAt, source });

    const active = this.active.get(snapshot.taskId);
    if (active && !active.finalizing && active.emitSteerEvent) {
      await active.emitSteerEvent({ message, source, timestamp: queuedAt });
      active.record.lastActivityAt = queuedAt;
      active.record.updatedAt = queuedAt;
      this.store.save(active.record);
    } else {
      appendSteerEvent(snapshot.eventsPath, {
        round: snapshot.roundCount,
        message,
        source,
        timestamp: queuedAt,
      });
    }

    return { taskId: snapshot.taskId, steerId, queued: true, status: "running", message, queuedAt, source };
  }

  async cancel(input: CancelTaskInput): Promise<{ task: TaskRecord; wasRunning: boolean }> {
    const active = this.active.get(input.taskId);
    if (active) {
      if (active.finalizing) {
        const finalRecord = await active.settled;
        return { task: finalRecord, wasRunning: false };
      }
      active.cancelled = true;
      signalProcessGroup(active.child, "SIGTERM");
      if (!active.killTimer) {
        active.killTimer = setTimeout(() => {
          signalProcessGroup(active.child, "SIGKILL");
        }, CANCEL_GRACE_MS);
        active.killTimer.unref?.();
      }
      const finalRecord = await active.settled;
      return { task: finalRecord, wasRunning: true };
    }

    const existing = this.getSnapshot(input.taskId);
    if (existing.status === "needs_input") {
      const updated: TaskRecord = {
        ...existing,
        status: "cancelled",
        error: "cancelled while awaiting input",
        updatedAt: new Date().toISOString(),
      };
      this.store.save(updated);
      this.store.releaseCwdLock(updated.cwd, updated.taskId);
      return { task: updated, wasRunning: false };
    }

    if (existing.status === "running" && existing.pid !== null) {
      // 跨进程运行的 detached 任务：若记录含 pidSignature，先核验进程启动时间防止 PID 复用误杀无关进程组
      const targetPid = existing.pid;
      if (existing.pidSignature) {
        const actualSig = this.store.getProcessSignature(targetPid);
        if (actualSig !== existing.pidSignature) {
          const updated: TaskRecord = {
            ...existing,
            status: "cancelled",
            pid: null,
            error: "cancelled by user",
            updatedAt: new Date().toISOString(),
          };
          delete updated.pidSignature;
          this.store.save(updated);
          this.store.releaseCwdLock(updated.cwd, updated.taskId);
          return { task: updated, wasRunning: false };
        }
      }
      try { process.kill(-targetPid, "SIGTERM"); } catch {
        try { process.kill(targetPid, "SIGTERM"); } catch { /* 忽略 */ }
      }
      let exited = await waitUntilPidExits(targetPid, CANCEL_GRACE_MS);
      if (!exited) {
        try { process.kill(-targetPid, "SIGKILL"); } catch {
          try { process.kill(targetPid, "SIGKILL"); } catch { /* 忽略 */ }
        }
        exited = await waitUntilPidExits(targetPid, 1000);
      }
      if (!exited) {
        throw new Error(`无法终止跨进程任务 ${existing.taskId}（pid=${targetPid}），已保留工作区写锁以防并发写入`);
      }
      const updated: TaskRecord = {
        ...existing,
        status: "cancelled",
        pid: null,
        error: "cancelled by user",
        updatedAt: new Date().toISOString(),
      };
      delete updated.pidSignature;
      this.store.save(updated);
      this.store.releaseCwdLock(updated.cwd, updated.taskId);
      return { task: updated, wasRunning: true };
    }

    // 已处于 done / blocked / failed / cancelled：保持原状态不变
    return { task: existing, wasRunning: false };
  }

  list(input: ListTasksInput = {}): TaskSummary[] {
    let canonicalCwd: string | undefined;
    if (input.cwd) {
      canonicalCwd = validateCwd(input.cwd);
    }
    const parentSessionId = input.parentSessionId?.trim() || undefined;
    const limit = input.limit === undefined ? 20 : Math.min(100, Math.max(1, Math.trunc(input.limit)));
    return this.store.list(
      {
        ...(input.status ? { status: input.status } : {}),
        ...(canonicalCwd ? { cwd: canonicalCwd } : {}),
        ...(parentSessionId ? { parentSessionId } : {}),
        limit,
      },
      { inFlightTaskIds: this.inFlight },
    );
  }

  listGroups(input: ListTasksInput = {}): TaskSessionGroup[] {
    return groupTasksByParentSession(this.list(input));
  }

  shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shutdownPromise = (async () => {
      const taskIds = [...this.active.keys()];
      await Promise.all(taskIds.map((taskId) => this.cancel({ taskId }).catch(() => undefined)));
    })();
    return this.shutdownPromise;
  }
}
