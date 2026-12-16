/**
 * pi-worker 离线 System Prompt / 工具清单捕获（零网络、零 API key、零 token）。
 *
 * 以与真实 pi-worker 完全相同的启动规格（launch-spec.ts 单一事实源）拉起真实 `pi` 子进程，仅在末尾追加
 * 零网络捕获 provider（prompt-capture-ext.ts），在全部扩展加载、session_start、MCP 注册与
 * before_agent_start 清洗之后、发往 LLM 前的最后一跳截获最终 systemPrompt 与 tools。
 * 不发起任何 LLM 请求、不读取 API Key / auth.json、零 token 消耗、不写 session，临时产物在 finally 中清理。
 * 注意：Pi 进程启动期自身的包管理（如 `git:` 锁版包的 tag 校验）与版本检查与真实 worker 完全一致，
 * 不属于 LLM 请求，也不会携带任何模型凭据。
 *
 * - worker / worker-readonly：直接复用 buildWorkerLaunchArgs({ noSession: true, readOnly }) 与
 *   buildWorkerChildEnv(...)，本机 workerModeExtensions 同样经 store.loadConfig(env) 读取；
 * - interactive：对齐 pi/launcher.zsh 的交互式包注入（pi/interactive-packages.json），作为对照基线。
 */
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_REPO_ROOT,
  PROMPT_CAPTURE_OUT_ENV,
  buildPromptCaptureOverrideArgs,
  buildWorkerChildEnv,
  buildWorkerLaunchPlan,
  resolvePiBinary,
  validateWorkerCwd,
} from "./launch-spec.ts";
import type { PromptCaptureRecord, PromptCaptureSystemMessage } from "./prompt-capture-ext.ts";
import { resolveWorkerProfile } from "./profiles.ts";
import { TaskStore, resolveStateDir } from "./store.ts";

export type CapturePiPromptMode = "worker" | "worker-readonly" | "interactive";
export const CAPTURE_PI_PROMPT_MODES: readonly CapturePiPromptMode[] = ["worker", "worker-readonly", "interactive"];
export const DEFAULT_CAPTURE_USER_PROMPT = "__offline_prompt_capture__";
export const DEFAULT_CAPTURE_TIMEOUT_MS = 30000;
/** 单路 stdout / stderr 最多保留的字节数（仅用于失败诊断） */
const MAX_CAPTURED_STDIO_BYTES = 256 * 1024;
const KILL_GRACE_MS = 3000;
const PREVIEW_CHARS = 160;
/** 嵌套 worker 标记：捕获前剥离，使子进程与“顶层会话经 PiWorkerRunner 发起”的真实形态一致 */
const NESTED_WORKER_ENV_KEYS = ["PI_SUBAGENT_CHILD", "PI_WORKER_DEPTH", "PI_WORKER_OUTCOME_FILE", "PI_WORKER_STEER_FILE"] as const;

export interface CapturePiPromptOptions {
  /** 捕获形态（默认 worker） */
  mode?: CapturePiPromptMode;
  /** 目标工作区（默认 process.cwd()） */
  cwd?: string;
  /** 是否加载 MCP（默认 true，完整态） */
  includeMcp?: boolean;
  /** 子进程超时毫秒数（默认 30000） */
  timeoutMs?: number;
  /** 覆盖 pi 路径（默认 resolvePiBinary(env)） */
  piBinary?: string;
  /** 测试用户消息（默认 "__offline_prompt_capture__"） */
  userPrompt?: string;
  /** 在模式默认排除集之上额外排除的工具（对应 start_task 的 excludeTools，经 buildWorkerExcludeTools 合并） */
  extraExcludeTools?: readonly string[];
  /** 基础环境（默认 process.env）；worker 模式先剥离嵌套 worker 标记再交给共享构造器 */
  env?: NodeJS.ProcessEnv;
  /** 覆盖仓根路径（仅测试注入） */
  repoRoot?: string;
  /** 角色 profile 名（仅 worker / worker-readonly；缺省 coding，经本机 config.json 解析） */
  profile?: string;
  /** 逃生口：在角色技能面之后按名或路径追加的技能（仅 worker / worker-readonly） */
  extraSkills?: readonly string[];
}

export interface CapturedPiPromptSection {
  /** Pi 命名 section 名，或 systemPrompt 顶层标签名（如 tools / rules / skills / addendum），或 preamble */
  name: string;
  /** pi-section：来自 Pi 命名 sections；tag：按顶层标签切分；preamble：首个标签之前的文本 */
  origin: "pi-section" | "tag" | "preamble";
  chars: number;
  bytes: number;
  preview: string;
  text: string;
}

export interface CapturedPiPromptTool {
  name: string;
  description: string;
  parameters: unknown;
  /** JSON.stringify(parameters) 的 UTF-8 字节数 */
  schemaBytes: number;
}

export interface CapturedPiPromptStats {
  systemPromptChars: number;
  systemPromptBytes: number;
  /** 与 Pi 内置 estimateTokens 一致：字符数 / 4 向上取整 */
  estimatedSystemPromptTokens: number;
  toolCount: number;
  toolNames: string[];
  totalToolSchemaBytes: number;
  /** 按 name + description + parameters 序列化后估算 */
  estimatedToolsTokens: number;
  /** 经 `--skill` 显式传入的技能数（角色技能面 + extraSkills，realpath 去重后；原生发现模式下仅 extraSkills） */
  skillCount: number;
}

export interface CapturedPiPrompt {
  mode: CapturePiPromptMode;
  /** 本次捕获实际使用的角色（worker 形态缺省 coding；interactive 为 ""） */
  profile: string;
  cwd: string;
  durationMs: number;
  /** 实际传给 pi 的完整参数（共享 worker 启动参数 + 捕获覆盖参数） */
  args: string[];
  piVersion: string;
  exitCode: number | null;
  systemPrompt: string;
  sections: CapturedPiPromptSection[];
  /** transcript 中全部 system 消息快照（content 字符数、sections、工具增删） */
  systemMessages: PromptCaptureSystemMessage[];
  /** 顶层可见工具（发往模型的最终工具清单） */
  tools: CapturedPiPromptTool[];
  /** 解析不到的技能（角色白名单 / extraSkills 条目）；interactive 恒为空，历史结果可能缺省 */
  missingSkills?: string[];
  stats: CapturedPiPromptStats;
}

export interface CaptureTempPaths {
  dir: string;
  captureOutFile: string;
  outcomeFile: string;
  steerFile: string;
}

export interface CaptureLaunchPlan {
  mode: CapturePiPromptMode;
  /** 已解析的角色名（interactive 为 ""） */
  profile: string;
  cwd: string;
  piBinary: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  paths: CaptureTempPaths;
  /** 本次解析不到的技能（worker / worker-readonly 与 runner 同源；interactive 恒为空） */
  missingSkills: string[];
}

/** 估算 token 数：与 Pi 内置 estimateTokens 相同的启发式（字符数 / 4 向上取整） */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function resolveCaptureTempPaths(dir: string): CaptureTempPaths {
  return {
    dir,
    captureOutFile: join(dir, "capture.json"),
    outcomeFile: join(dir, "outcome.json"),
    steerFile: join(dir, "steer.jsonl"),
  };
}

/** 读取交互式包清单（pi/interactive-packages.json，与 launcher.zsh 相同的非空字符串数组校验；文件不存在时静默跳过） */
export function loadInteractivePackageSpecs(repoRoot: string = DEFAULT_REPO_ROOT): string[] {
  const manifest = join(repoRoot, "pi", "interactive-packages.json");
  if (!existsSync(manifest)) return [];
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(manifest, "utf8"));
  } catch (error) {
    throw new Error(`无法读取交互式包清单 ${manifest}: ${(error as Error).message}`);
  }
  const packages = (data as { packages?: unknown } | null)?.packages;
  if (!Array.isArray(packages) || !packages.every((pkg) => typeof pkg === "string" && pkg.trim().length > 0)) {
    throw new Error(`${manifest} 的 packages 必须是非空字符串组成的数组`);
  }
  return packages as string[];
}

function captureBaseEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const baseEnv: NodeJS.ProcessEnv = { ...env };
  for (const key of NESTED_WORKER_ENV_KEYS) delete baseEnv[key];
  return baseEnv;
}

function validateMode(mode: unknown): CapturePiPromptMode {
  if (mode === undefined || mode === null) return "worker";
  if (typeof mode !== "string" || !CAPTURE_PI_PROMPT_MODES.includes(mode as CapturePiPromptMode)) {
    throw new Error(`mode 必须是 ${CAPTURE_PI_PROMPT_MODES.join(" | ")}`);
  }
  return mode as CapturePiPromptMode;
}

function validateTimeoutMs(value: number | undefined): number {
  if (value === undefined) return DEFAULT_CAPTURE_TIMEOUT_MS;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error("timeoutMs 必须是正数（毫秒）");
  }
  return value;
}

/**
 * 构造一次离线捕获的完整启动计划（参数 + 环境变量），不启动进程。
 * worker / worker-readonly 模式的参数与环境变量全部由 launch-spec.ts 的共享构造器产出，
 * 这里只做 noSession: true、捕获 provider 覆盖参数与 PI_PROMPT_CAPTURE_OUT 的叠加。
 */
export function buildCaptureLaunchPlan(
  options: CapturePiPromptOptions,
  paths: CaptureTempPaths,
): CaptureLaunchPlan {
  const mode = validateMode(options.mode);
  const includeMcp = options.includeMcp !== false;
  const userPrompt = options.userPrompt ?? DEFAULT_CAPTURE_USER_PROMPT;
  if (typeof userPrompt !== "string" || !userPrompt.trim()) {
    throw new Error("userPrompt 不能为空");
  }
  const baseEnv = captureBaseEnv(options.env ?? process.env);
  const cwd = validateWorkerCwd(options.cwd ?? process.cwd());
  const piBinary = options.piBinary ?? resolvePiBinary(baseEnv);
  const repoRoot = options.repoRoot ?? DEFAULT_REPO_ROOT;
  const overrideArgs = buildPromptCaptureOverrideArgs({ userPrompt });
  // profile / 非空 extraSkills 仅适用于 worker 形态；空数组是 CLI 未传 --extra-skill 时的缺省，不视为显式指定
  if (mode === "interactive" && (options.profile !== undefined || (options.extraSkills?.length ?? 0) > 0)) {
    throw new Error("profile / extraSkills 仅适用于 worker / worker-readonly 模式");
  }

  let args: string[];
  let env: NodeJS.ProcessEnv;
  let profile = "";
  let missingSkills: string[] = [];
  if (mode === "interactive") {
    // 对齐 pi/launcher.zsh：--print + 交互式锁版包 -e 注入；--no-mcp 关闭内置 MCP
    args = [
      "--print", "--mode", "json", "--no-session",
      ...(includeMcp ? [] : ["--no-mcp"]),
      ...loadInteractivePackageSpecs(repoRoot).flatMap((spec) => ["-e", spec]),
      ...overrideArgs,
    ];
    env = { ...baseEnv };
  } else {
    // 角色经本机 config.json 解析（与 PiWorkerRunner 同源）；worker-readonly 显式叠加只读，否则取角色 defaultReadOnly
    const { profiles, workerModeExtensions } = new TaskStore(resolveStateDir(baseEnv)).loadConfig(baseEnv);
    const resolvedProfile = resolveWorkerProfile(options.profile, profiles);
    profile = resolvedProfile.name;
    const readOnly = mode === "worker-readonly" || resolvedProfile.defaultReadOnly === true;
    const launch = buildWorkerLaunchPlan(
      {
        cwd, readOnly, noSession: true, includeMcp, workerModeExtensions, excludeTools: options.extraExcludeTools,
        profile: resolvedProfile, extraSkills: normalizeExtraSkills(options.extraSkills),
      },
      { repoRoot, env: baseEnv },
    );
    args = [...launch.args, ...overrideArgs];
    missingSkills = [...launch.skillPlan.missingSkills];
    env = buildWorkerChildEnv(baseEnv, {
      outcomeFile: paths.outcomeFile,
      steerFile: paths.steerFile,
      profile: resolvedProfile,
    });
  }
  env[PROMPT_CAPTURE_OUT_ENV] = paths.captureOutFile;
  return { mode, profile, cwd, piBinary, args, env, paths, missingSkills };
}

/** 校验并规范化 extraSkills（允许 undefined / 空数组；元素必须是非空字符串，去重保序） */
function normalizeExtraSkills(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error("extraSkills 必须是字符串数组");
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !item.trim()) throw new Error("extraSkills 必须是字符串数组");
    const trimmed = item.trim();
    if (!result.includes(trimmed)) result.push(trimmed);
  }
  return result;
}

/** 统计 argv 中某个可重复选项的出现次数（如 --skill） */
function countOptionValues(argv: readonly string[], flag: string): number {
  let count = 0;
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === flag) count += 1;
  }
  return count;
}

function createCollector(): { push: (chunk: string) => void; text: () => string } {
  let text = "";
  let truncated = 0;
  return {
    push(chunk: string): void {
      const remaining = MAX_CAPTURED_STDIO_BYTES - text.length;
      if (remaining <= 0) {
        truncated += chunk.length;
        return;
      }
      text += chunk.length > remaining ? chunk.slice(0, remaining) : chunk;
      truncated += chunk.length > remaining ? chunk.length - remaining : 0;
    },
    text: (): string => (truncated > 0 ? `${text}\n…(已截断 ${truncated} 字符)` : text),
  };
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

interface CaptureProcessResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
}

/** 拉起真实 pi 子进程（独立进程组，便于超时时整体回收 MCP 等下游子进程） */
function runCaptureProcess(plan: CaptureLaunchPlan, timeoutMs: number): Promise<CaptureProcessResult> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(plan.piBinary, plan.args, {
      cwd: plan.cwd,
      env: plan.env,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdout = createCollector();
    const stderr = createCollector();
    let timedOut = false;
    let settled = false;
    let killTimer: NodeJS.Timeout | null = null;
    let timer: NodeJS.Timeout | null = null;
    const finish = (result: CaptureProcessResult): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolveRun(result);
    };
    timer = setTimeout(() => {
      timedOut = true;
      signalProcessGroup(child, "SIGTERM");
      killTimer = setTimeout(() => signalProcessGroup(child, "SIGKILL"), KILL_GRACE_MS);
      killTimer.unref?.();
    }, timeoutMs);
    child.on("error", (error) => {
      finish({ exitCode: null, signal: null, timedOut, stdout: stdout.text(), stderr: `${stderr.text()}\n${error.message}`.trim() });
    });
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => stdout.push(chunk));
    child.stderr?.on("data", (chunk: string) => stderr.push(chunk));
    child.on("exit", (exitCode, signal) => {
      // exit 后 stdio 可能还有尾部数据：最多等待 close（管道排空）一小段时间，避免被下游子进程持有的管道拖死
      const result: CaptureProcessResult = { exitCode, signal, timedOut, stdout: stdout.text(), stderr: stderr.text() };
      const drainTimer = setTimeout(() => finish({ ...result, stdout: stdout.text(), stderr: stderr.text() }), 500);
      drainTimer.unref?.();
      child.once("close", () => {
        clearTimeout(drainTimer);
        finish({ ...result, stdout: stdout.text(), stderr: stderr.text() });
      });
    });
    // 用户消息已经位置参数传入；stdin 立即 EOF，避免 --print 模式阻塞等待标准输入
    child.stdin?.on("error", () => { /* 子进程提前退出时的 EPIPE 可忽略 */ });
    child.stdin?.end();
  });
}

function tail(text: string, maxChars: number): string {
  const trimmed = text.trim();
  return trimmed.length > maxChars ? `…${trimmed.slice(-maxChars)}` : trimmed;
}

function readCaptureRecord(plan: CaptureLaunchPlan, run: CaptureProcessResult): PromptCaptureRecord {
  const outFile = plan.paths.captureOutFile;
  if (!existsSync(outFile)) {
    const details = [
      `离线捕获失败：pi 子进程未写出捕获文件（mode=${plan.mode}，exitCode=${run.exitCode}，signal=${run.signal ?? "-"}${run.timedOut ? "，已超时" : ""}）`,
      run.stderr ? `--- stderr 尾部 ---\n${tail(run.stderr, 2000)}` : "",
      run.stdout ? `--- stdout 尾部 ---\n${tail(run.stdout, 1000)}` : "",
    ].filter(Boolean);
    throw new Error(details.join("\n"));
  }
  let record: PromptCaptureRecord;
  try {
    record = JSON.parse(readFileSync(outFile, "utf8")) as PromptCaptureRecord;
  } catch (error) {
    throw new Error(`捕获文件不是合法 JSON（${outFile}）: ${(error as Error).message}`);
  }
  if (typeof record.systemPrompt !== "string" || !Array.isArray(record.tools)) {
    throw new Error(`捕获文件结构异常（${outFile}）：缺少 systemPrompt / tools`);
  }
  return record;
}

const TOP_LEVEL_OPEN_TAG_RE = /^<([\w:.-]+)(?:\s[^<>]*)?>\s*$/;
const TOP_LEVEL_CLOSE_TAG_RE = /^<\/([\w:.-]+)\s*>\s*$/;

function previewOf(text: string): string {
  const collapsed = text.trim().replace(/\s+/g, " ");
  return collapsed.length > PREVIEW_CHARS ? `${collapsed.slice(0, PREVIEW_CHARS)}…` : collapsed;
}

function makeSection(name: string, origin: CapturedPiPromptSection["origin"], text: string): CapturedPiPromptSection {
  // 首个标签之前 / 分段之间的空行只是分隔符，不计入任何一段
  const body = origin === "preamble" ? text.replace(/\s+$/, "") : text;
  return {
    name,
    origin,
    chars: body.length,
    bytes: Buffer.byteLength(body, "utf8"),
    preview: previewOf(body),
    text: body,
  };
}

/**
 * 按顶层标签切分 systemPrompt（如 <tools>…</tools>、<rules>…</rules>、<addendum>…</addendum>），
 * 用于分段字节分布；标签外的文本并入 preamble 或前一段。
 */
export function splitTopLevelPromptSections(systemPrompt: string): CapturedPiPromptSection[] {
  const sections: CapturedPiPromptSection[] = [];
  const stack: string[] = [];
  let current: { name: string; lines: string[] } | null = null;
  let loose: string[] = [];
  const flushLoose = (): void => {
    if (loose.length === 0) return;
    if (sections.length === 0) {
      const text = loose.join("\n");
      if (text.trim()) sections.push(makeSection("preamble", "preamble", text));
    } else {
      // 标签外的非空文本并入前一段；纯空行分隔符丢弃
      const extra = loose.join("\n").trim();
      if (extra) {
        const last = sections[sections.length - 1];
        sections[sections.length - 1] = makeSection(last.name, last.origin, `${last.text}\n${extra}`);
      }
    }
    loose = [];
  };
  for (const line of systemPrompt.split("\n")) {
    const close = TOP_LEVEL_CLOSE_TAG_RE.exec(line);
    if (close && stack.length > 0 && stack[stack.length - 1] === close[1]) {
      stack.pop();
      if (current) {
        current.lines.push(line);
        if (stack.length === 0) {
          sections.push(makeSection(current.name, "tag", current.lines.join("\n")));
          current = null;
        }
      } else {
        loose.push(line);
      }
      continue;
    }
    const open = TOP_LEVEL_OPEN_TAG_RE.exec(line);
    if (open) {
      if (stack.length === 0) {
        flushLoose();
        current = { name: open[1], lines: [] };
      }
      stack.push(open[1]);
      if (current) current.lines.push(line);
      else loose.push(line);
      continue;
    }
    if (current) current.lines.push(line);
    else loose.push(line);
  }
  flushLoose();
  if (current) sections.push(makeSection(current.name, "tag", current.lines.join("\n")));
  return sections;
}

/** 优先使用 Pi 命名 sections（后出现的同名段覆盖、null 表示移除）；没有命名 sections 时按顶层标签切分 */
export function deriveCapturedSections(record: Pick<PromptCaptureRecord, "systemPrompt" | "systemMessages">): CapturedPiPromptSection[] {
  const named = new Map<string, string>();
  for (const message of record.systemMessages ?? []) {
    for (const section of message.sections ?? []) {
      if (section.text === null) named.delete(section.name);
      else named.set(section.name, section.text);
    }
  }
  if (named.size > 0) {
    return [...named].map(([name, text]) => makeSection(name, "pi-section", text));
  }
  return splitTopLevelPromptSections(record.systemPrompt);
}

function buildCapturedPiPrompt(
  plan: CaptureLaunchPlan,
  record: PromptCaptureRecord,
  durationMs: number,
  exitCode: number | null,
): CapturedPiPrompt {
  const tools: CapturedPiPromptTool[] = record.tools
    .filter((tool) => tool && typeof tool.name === "string")
    .map((tool) => {
      const schema = JSON.stringify(tool.parameters ?? {});
      return {
        name: tool.name,
        description: typeof tool.description === "string" ? tool.description : "",
        parameters: tool.parameters ?? {},
        schemaBytes: Buffer.byteLength(schema, "utf8"),
      };
    });
  const systemPrompt = record.systemPrompt;
  return {
    mode: plan.mode,
    profile: plan.profile,
    cwd: plan.cwd,
    durationMs,
    args: plan.args,
    piVersion: typeof record.piVersion === "string" ? record.piVersion : "",
    exitCode,
    systemPrompt,
    sections: deriveCapturedSections(record),
    systemMessages: Array.isArray(record.systemMessages) ? record.systemMessages : [],
    tools,
    missingSkills: [...plan.missingSkills],
    stats: {
      systemPromptChars: systemPrompt.length,
      systemPromptBytes: Buffer.byteLength(systemPrompt, "utf8"),
      estimatedSystemPromptTokens: estimateTokens(systemPrompt),
      toolCount: tools.length,
      toolNames: tools.map((tool) => tool.name),
      totalToolSchemaBytes: tools.reduce((sum, tool) => sum + tool.schemaBytes, 0),
      estimatedToolsTokens: tools.reduce(
        (sum, tool) => sum + estimateTokens(JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters })),
        0,
      ),
      skillCount: countOptionValues(plan.args, "--skill"),
    },
  };
}

/**
 * 以真实 pi 进程离线捕获最终 systemPrompt 与 tools。
 * 无论成功或失败都会清理临时目录（捕获文件、outcome、steer 队列），不写入 ~/.pi/agent/pi-worker/ 或 session 目录。
 */
export async function capturePiPrompt(options: CapturePiPromptOptions = {}): Promise<CapturedPiPrompt> {
  const timeoutMs = validateTimeoutMs(options.timeoutMs);
  const tmpDir = mkdtempSync(join(tmpdir(), "pi-worker-prompt-capture-"));
  chmodSync(tmpDir, 0o700);
  try {
    const paths = resolveCaptureTempPaths(tmpDir);
    const plan = buildCaptureLaunchPlan({ ...options, timeoutMs }, paths);
    const startedAt = Date.now();
    const run = await runCaptureProcess(plan, timeoutMs);
    const record = readCaptureRecord(plan, run);
    return buildCapturedPiPrompt(plan, record, Date.now() - startedAt, run.exitCode);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}
