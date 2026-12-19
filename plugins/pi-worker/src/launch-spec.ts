/**
 * pi-worker 子进程启动规格（单一事实源）。
 *
 * 真实运行（runner.ts 的 PiWorkerRunner）与离线 System Prompt / 工具清单捕获（prompt-capture.ts）
 * 共用同一套构造器：pi 可执行文件解析、cwd 校验、扩展白名单、excludeTools、append-system-prompt、
 * 项目上下文文件发现、完整 CLI 参数与子进程环境变量。任何对 prompt / 扩展 / excludeTools /
 * contextFiles / env 的改动都只需改这里，即 100% 同步体现在真实 runtime 与离线捕获 / 回归测试中。
 *
 * 本文件只含纯函数：不启动进程、不写盘、不读取模型凭据。
 */
import {
  accessSync,
  constants,
  existsSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PROTOCOL_APPEND_PROMPT } from "./protocol.ts";

const SRC_DIR = dirname(fileURLToPath(import.meta.url));
/** 仓根路径（由本文件位置推导；测试可经 repoRoot 选项覆盖） */
export const DEFAULT_REPO_ROOT = resolve(SRC_DIR, "../../..");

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
  "output-guard",
] as const;
const WORKER_DCP_PACKAGE_NAME = "pi-dcp";

export const WORKER_EXTENSION_PATH = join(SRC_DIR, "worker-ext.ts");
export const CODEMODE_ON_EXTENSION_PATH = join(SRC_DIR, "codemode-on-ext.ts");
export const CODEMODE_ONLY_EXTENSION_PATH = join(SRC_DIR, "codemode-only-ext.ts");

/** 离线捕获 provider / 模型标识与输出文件环境变量（prompt-capture-ext.ts 与 prompt-capture.ts 共用） */
export const PROMPT_CAPTURE_PROVIDER_ID = "__prompt-capture__";
export const PROMPT_CAPTURE_API_ID = "__prompt-capture__";
export const PROMPT_CAPTURE_MODEL_ID = "__capture__";
export const PROMPT_CAPTURE_OUT_ENV = "PI_PROMPT_CAPTURE_OUT";
export const PROMPT_CAPTURE_EXTENSION_PATH = join(SRC_DIR, "prompt-capture-ext.ts");

// ---------------------------------------------------------------------------
// pi 可执行文件与 cwd
// ---------------------------------------------------------------------------

function isLauncherZsh(pathStr: string): boolean {
  const normalized = pathStr.replace(/\\/g, "/");
  if (normalized.endsWith("/pi/launcher.zsh")) return true;
  try {
    const resolvedPath = realpathSync(pathStr).replace(/\\/g, "/");
    return resolvedPath.endsWith("/pi/launcher.zsh");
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

export function validateWorkerCwd(cwd: string): string {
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

// ---------------------------------------------------------------------------
// excludeTools / append-system-prompt / 扩展白名单 / 项目上下文文件
// ---------------------------------------------------------------------------

/**
 * 合并子进程排除工具集：默认排除集 + 只读模式追加排除集 + 调用方额外排除项，按首次出现顺序去重。
 */
export function buildWorkerExcludeTools(
  options: { readOnly?: boolean; extraExcludeTools?: readonly string[] } = {},
): string[] {
  const merged = new Set<string>(DEFAULT_EXCLUDE_TOOLS);
  if (options.readOnly) {
    for (const tool of READONLY_EXCLUDE_TOOLS) merged.add(tool);
  }
  const extra = options.extraExcludeTools;
  if (Array.isArray(extra)) {
    for (const item of extra) {
      if (typeof item === "string" && item.trim()) merged.add(item.trim());
    }
  }
  return [...merged];
}

/** 最后一条 `--append-system-prompt`：worker 协议 prompt，只读模式再追加只读约束 */
export function buildWorkerAppendSystemPrompt(options: { readOnly?: boolean } = {}): string {
  return options.readOnly
    ? `${PROTOCOL_APPEND_PROMPT}\n${READONLY_APPEND_PROMPT}`
    : PROTOCOL_APPEND_PROMPT;
}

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

export interface WorkerExtensionOptions {
  readOnly?: boolean;
  /** 是否加载 `builtin:mcp`（默认 true，完整态）；false 便于纯本地快速调试 */
  includeMcp?: boolean;
}

/**
 * 构造子进程扩展参数：`--no-extensions` 关闭自动发现，再按白名单显式 `-e` 注入，
 * 避免本机 settings.json / 交互式包（pi-subagents 等）与纯交互扩展泄漏到无头 worker。
 * 支持通过本机 `config.json` 的 `workerModeExtensions` 声明在 worker 模式下也会被加载的本机扩展名单。
 */
export function resolveWorkerExtensionArgs(
  repoRoot: string = DEFAULT_REPO_ROOT,
  workerModeExtensions: readonly string[] = [],
  options: WorkerExtensionOptions = {},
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
    if (builtin === "builtin:mcp" && options.includeMcp === false) continue;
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

// ---------------------------------------------------------------------------
// 完整 CLI 参数
// ---------------------------------------------------------------------------

export interface WorkerLaunchSpec {
  /** 目标工作区（用于发现项目自身的 AGENTS.md / CLAUDE.md） */
  cwd: string;
  readOnly?: boolean;
  /** 会话目录与任务 ID；未设置 `noSession` 时两者必填 */
  sessionDir?: string;
  sessionId?: string;
  /** 为 true 时以 `--no-session` 代替 `--session-dir` / `--session-id`（临时会话，不写 session 文件） */
  noSession?: boolean;
  /** 在模式默认排除集之上额外排除的工具（经 buildWorkerExcludeTools 合并去重） */
  excludeTools?: readonly string[];
  /** 本机 `config.json` 的 workerModeExtensions（调用方经 store.loadConfig(env) 读取） */
  workerModeExtensions?: readonly string[];
  provider?: string;
  model?: string;
  thinking?: string;
  /** 是否加载 `builtin:mcp`（默认 true，完整态）；false 便于纯本地快速调试 */
  includeMcp?: boolean;
}

export interface WorkerLaunchOptions {
  /** 覆盖仓根路径（仅测试注入；默认由本文件位置推导） */
  repoRoot?: string;
  /** 覆盖 agent 目录（仅测试注入；默认 PI_CODING_AGENT_DIR 或 ~/.pi/agent） */
  agentDir?: string;
}

/**
 * 产出 worker 子进程的完整 CLI 参数（参数顺序即协议：最后一个 `-e` 为 worker-ext.ts，
 * 最后一条 `--append-system-prompt` 为 worker 协议 prompt）。
 */
export function buildWorkerLaunchArgs(spec: WorkerLaunchSpec, options: WorkerLaunchOptions = {}): string[] {
  const args: string[] = ["--mode", "json", "--print"];
  if (spec.noSession) {
    args.push("--no-session");
  } else {
    if (!spec.sessionDir || !spec.sessionId) {
      throw new Error("worker 启动必须提供 sessionDir 与 sessionId，或显式设置 noSession: true");
    }
    args.push("--session-dir", spec.sessionDir, "--session-id", spec.sessionId);
  }
  args.push(...resolveWorkerExtensionArgs(options.repoRoot, spec.workerModeExtensions, {
    readOnly: spec.readOnly,
    includeMcp: spec.includeMcp,
  }));
  args.push(
    "--tools", "+codemode",
    "--exclude-tools", buildWorkerExcludeTools({
      readOnly: spec.readOnly,
      extraExcludeTools: spec.excludeTools,
    }).join(","),
    "--no-prompt-templates",
    "--no-context-files",
  );
  for (const contextFile of discoverProjectContextFiles(spec.cwd, { agentDir: options.agentDir })) {
    args.push("--append-system-prompt", contextFile);
  }
  args.push("--append-system-prompt", buildWorkerAppendSystemPrompt({ readOnly: spec.readOnly }));
  if (spec.provider) args.push("--provider", spec.provider);
  if (spec.model) args.push("--model", spec.model);
  if (spec.thinking) args.push("--thinking", spec.thinking);
  return args;
}

/**
 * 离线捕获覆盖参数：追加在共享 worker 启动参数之后，用零网络本地 provider 取代真实模型
 * （`userPrompt` 作为本次用户消息，缺省由调用方给出占位提示词）。
 */
export function buildPromptCaptureOverrideArgs(options: { userPrompt?: string } = {}): string[] {
  const args = [
    "-e", PROMPT_CAPTURE_EXTENSION_PATH,
    "--provider", PROMPT_CAPTURE_PROVIDER_ID,
    "--model", PROMPT_CAPTURE_MODEL_ID,
  ];
  if (options.userPrompt !== undefined) args.push("--", options.userPrompt);
  return args;
}

// ---------------------------------------------------------------------------
// 子进程环境变量
// ---------------------------------------------------------------------------

export interface WorkerChildEnvOptions {
  /** worker-ext 写出终态结果的文件（必填；缺省时 worker-ext 不会启用协议工具） */
  outcomeFile: string;
  /**
   * worker-ext 消费插话队列的文件。缺省时从子进程环境中删除该变量，
   * 避免嵌套调用场景把上层 worker 的真实队列泄漏给子进程。
   */
  steerFile?: string;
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

/**
 * 产出 worker 子进程环境变量：在基础环境上标记嵌套层级（PI_SUBAGENT_CHILD=1、PI_WORKER_DEPTH+1）、
 * 指定 outcome / steer 文件，剥离会话归属与 AGY 标记，并剔除 NODE_OPTIONS 中的堆诊断参数
 * （避免经 NODE_OPTIONS 泄漏给下游子进程）。
 */
export function buildWorkerChildEnv(
  baseEnv: NodeJS.ProcessEnv,
  options: WorkerChildEnvOptions,
): NodeJS.ProcessEnv {
  const currentDepth = Number(baseEnv.PI_WORKER_DEPTH ?? "0");
  const nextDepth = Number.isFinite(currentDepth) && currentDepth >= 0 ? currentDepth + 1 : 1;
  const childEnv: NodeJS.ProcessEnv = {
    ...baseEnv,
    PI_SUBAGENT_CHILD: "1",
    PI_WORKER_DEPTH: String(nextDepth),
    PI_WORKER_OUTCOME_FILE: options.outcomeFile,
  };
  if (options.steerFile) {
    childEnv.PI_WORKER_STEER_FILE = options.steerFile;
  } else {
    delete childEnv.PI_WORKER_STEER_FILE;
  }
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
