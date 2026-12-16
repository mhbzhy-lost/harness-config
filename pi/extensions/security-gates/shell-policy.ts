import { realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
import { extractApplyPatchPaths } from "../apply-patch/patch.ts";

const COMMIT_TYPES = new Set(["feat", "fix", "docs", "style", "refactor", "perf", "test", "build", "ci", "chore", "revert"]);
const WRAPPERS = new Set(["sudo", "command", "env"]);
const MAX_WRAPPER_DEPTH = 8;

function isGitExecutable(value: string | undefined): boolean {
  return value === "git" || value === "git1" || Boolean(value?.endsWith("/git")) || Boolean(value?.endsWith("/git1"));
}

function isApplyPatchExecutable(value: string | undefined): boolean {
  if (!value) return false;
  const cleaned = value
    .replace(/^[({]+/, "")
    .replace(/(?:<<?.*|[&});]+)$/, "");
  return cleaned === "apply_patch" || cleaned.endsWith("/apply_patch");
}

const APPLY_PATCH_WRAPPERS = new Set(["env", "sudo", "command", "exec", "eval", "time", "nohup", "nice", "xargs"]);
const APPLY_PATCH_WRAPPER_VALUE_FLAGS = new Set(["-u", "-C", "-n", "-g", "-h", "-p", "-I", "-L", "-P", "-S"]);

function checkApplyPatchCommand(tokens: string[]) {
  if (tokens.length === 0) return undefined;
  let index = 0;
  // 剥离行首分组符 `{` / `(`
  while (index < tokens.length && (tokens[index] === "{" || tokens[index] === "(")) {
    index += 1;
  }
  // 跳过 env/sudo/command/exec/time/nohup/nice/xargs 等包装器及其选项/环境变量赋值
  for (let steps = 0; steps < MAX_WRAPPER_DEPTH && index < tokens.length; steps += 1) {
    const raw = tokens[index]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(raw)) {
      index += 1;
      continue;
    }
    if (isApplyPatchExecutable(raw)) {
      return violation("SHELL_APPLY_PATCH_FORBIDDEN", "禁止在 bash 中直接调用 apply_patch 二进制，请改用一等 apply_patch 工具");
    }
    const base = raw.replace(/^[({]+/, "").split("/").pop();
    if (!base || !APPLY_PATCH_WRAPPERS.has(base)) break;
    index += 1;
    while (index < tokens.length) {
      const opt = tokens[index]!;
      if (opt === "--") {
        index += 1;
        break;
      }
      if (!opt.startsWith("-") || opt === "-") break;
      index += 1;
      // 跳过带值的单参数选项（如 env -u PATH / sudo -u root / nice -n 5）
      if (APPLY_PATCH_WRAPPER_VALUE_FLAGS.has(opt) && index < tokens.length && !isApplyPatchExecutable(tokens[index])) {
        index += 1;
      }
    }
  }
  if (index < tokens.length && isApplyPatchExecutable(tokens[index])) {
    return violation("SHELL_APPLY_PATCH_FORBIDDEN", "禁止在 bash 中直接调用 apply_patch 二进制，请改用一等 apply_patch 工具");
  }
  return undefined;
}

const APPLY_PATCH_SUBSHELL_RE = /(?:\$\(\s*|`)([^\s)`"]*\/)?apply_patch(?=$|[\s<)&};`])/;

function violation(code: string, reason: string) {
  return { block: true as const, code, reason };
}

function shellSegments(command: string): string[] {
  const segments: string[] = [];
  let quote: string | undefined;
  let start = 0;
  const text = String(command);
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === "\\") {
      index += 1;
      continue;
    }
    if (quote) {
      if (char === quote) quote = undefined;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    const two = text.slice(index, index + 2);
    const separatorLength =
      two === "&&" || two === "||" ? 2
      : char === ";" || char === "\n" || char === "|" ? 1
      : 0;
    if (separatorLength) {
      const segment = text.slice(start, index).trim();
      if (segment) segments.push(segment);
      index += separatorLength - 1;
      start = index + 1;
    }
  }
  const segment = text.slice(start).trim();
  if (segment) segments.push(segment);
  return segments;
}

function expandTilde(token: string): string {
  const home = homedir();
  if (token === "~") return home;
  if (token.startsWith("~/")) return home + token.slice(1);
  return token;
}

function unwrap(segment: string) {
  let tokens = segment.trim().match(/(?:\$'[^']*'|"[^"\\]*(?:\\.[^"\\]*)*"|'[^']*'|[^\s])+/g) ?? [];
  tokens = tokens.map((token) => {
    if (token.startsWith('"') && token.endsWith('"') && token.length >= 2) {
      return token.slice(1, -1).replace(/\\(["\\])/g, "$1");
    }
    return token.replace(/^(?:\$')?['"]|['"]$/g, "");
  });
  tokens = tokens.map(expandTilde);
  const environment: string[] = [];
  while (tokens[0] && (WRAPPERS.has(tokens[0]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0]))) {
    if (tokens[0] === "env") {
      tokens = tokens.slice(1);
      while (tokens[0]) {
        if (tokens[0] === "--") {
          tokens = tokens.slice(1);
          break;
        }
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])) {
          environment.push(tokens[0]!);
          tokens = tokens.slice(1);
          continue;
        }
        if (tokens[0].startsWith("-") && tokens[0] !== "-") {
          const opt = tokens[0];
          tokens = tokens.slice(1);
          if ((opt === "-u" || opt === "-C" || opt === "-S") && tokens[0]) {
            tokens = tokens.slice(1);
          }
          continue;
        }
        break;
      }
    } else if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])) {
      environment.push(tokens[0]);
      tokens = tokens.slice(1);
    } else {
      const wrapper = tokens[0];
      tokens = tokens.slice(1);
      while (tokens[0]) {
        if (tokens[0] === "--") {
          tokens = tokens.slice(1);
          break;
        }
        if (!tokens[0].startsWith("-") || tokens[0] === "-") break;
        const opt = tokens[0];
        tokens = tokens.slice(1);
        if (wrapper === "sudo" && (opt === "-u" || opt === "-g" || opt === "-h" || opt === "-C" || opt === "-p") && tokens[0]) {
          tokens = tokens.slice(1);
        }
      }
    }
  }
  return { tokens, environment };
}

function commandContext(command: string, cwd: string) {
  let current = resolve(cwd);
  const commands: Array<{ tokens: string[]; environment: string[]; cwd: string; cd?: boolean }> = [];
  for (const segment of shellSegments(command)) {
    const { tokens, environment } = unwrap(segment);
    if (tokens[0] === "cd" && tokens[1]) {
      current = resolve(current, tokens[1]);
      commands.push({ tokens, environment, cwd: current, cd: true });
      continue;
    }
    commands.push({ tokens, environment, cwd: current });
  }
  return commands;
}

function isSleepExecutable(value: string | undefined): boolean {
  return value === "sleep" || Boolean(value?.endsWith("/sleep"));
}

function containsSleepCommand(command: string, cwd: string, depth = 0): boolean {
  if (depth >= MAX_WRAPPER_DEPTH) return true;
  for (const { tokens } of commandContext(command, cwd)) {
    if (isSleepExecutable(tokens[0])) return true;
    const executable = tokens[0]?.split("/").pop();
    if (!executable || !new Set(["sh", "bash", "zsh"]).has(executable)) continue;
    for (let index = 1; index < tokens.length; index += 1) {
      const token = tokens[index]!;
      if ((token === "-c" || (token.startsWith("-") && !token.startsWith("--") && token.endsWith("c"))) && tokens[index + 1]) {
        if (containsSleepCommand(tokens[index + 1]!, cwd, depth + 1)) return true;
      }
    }
  }
  return false;
}

export function checkSynchronousBash(command: string, cwd: string) {
  return containsSleepCommand(command, cwd)
    ? violation("SYNC_BASH_SLEEP", "禁止执行 sleep；需要等待操作时请使用 bash_async")
    : undefined;
}

function hasExpansion(target: string): boolean {
  return /[$*?\[\]{}~`]|\$\(|<\(|>\(/.test(target);
}

function isWithin(path: string, root: string): boolean {
  const delta = relative(resolve(root), resolve(path));
  return delta === "" || (!delta.startsWith("..") && !isAbsolute(delta));
}

function existingAncestor(path: string): { path: string; realpath: string } | undefined {
  let current = path;
  while (true) {
    try {
      return { path: current, realpath: realpathSync(current) };
    } catch {
      const parent = dirname(current);
      if (parent === current) return undefined;
      current = parent;
    }
  }
}

function canonicalCandidate(path: string): string | undefined {
  const ancestor = existingAncestor(path);
  if (!ancestor) return undefined;
  return resolve(ancestor.realpath, relative(ancestor.path, path));
}

function canonicalRoots(paths: string[]): string[] {
  return [...new Set(paths.map((path) => canonicalCandidate(path) ?? resolve(path)))];
}

function protectedDirs(env: Record<string, string | undefined>): string[] {
  const configuredAgentDir = env.PI_CODING_AGENT_DIR?.trim();
  const agentDir = configuredAgentDir ? resolve(expandTilde(configuredAgentDir)) : join(homedir(), ".pi", "agent");
  return canonicalRoots([agentDir]);
}

function checkRm(tokens: string[], cwd: string, workspaceRoot: string, env: Record<string, string | undefined>) {
  if (tokens[0] !== "rm" && !tokens[0]?.endsWith("/rm")) return undefined;
  const targets = tokens.slice(1).filter((token) => token !== "--" && !token.startsWith("-"));
  if (targets.length === 0 || targets.some(hasExpansion)) {
    return violation("RM_TARGET_UNCERTAIN", "无法确定 rm 目标，已按 fail-closed 阻断");
  }
  const guarded = protectedDirs(env);
  for (const target of targets) {
    const path = resolve(cwd, target);
    const candidate = canonicalCandidate(path);
    if (!candidate) return violation("RM_TARGET_UNCERTAIN", "无法确定 rm 目标，已按 fail-closed 阻断");
    if (guarded.some((root) => isWithin(candidate, root))) {
      return violation("RM_PROTECTED_DIR", "禁止删除受保护的 Pi 配置目录");
    }
    const workspace = canonicalCandidate(workspaceRoot);
    const temporary = canonicalRoots([tmpdir(), "/tmp", "/private/tmp"]);
    if (workspace && isWithin(candidate, workspace)) continue;
    if (temporary.some((root) => isWithin(candidate, root))) continue;
    if (!isWithin(candidate, workspaceRoot)) {
      return violation("RM_OUTSIDE_WORKSPACE", "禁止 workspace 外 rm");
    }
  }
  return undefined;
}

function gitSubcommand(tokens: string[]): string | undefined {
  // Skip flags and their value arguments (e.g. -C <path>, --git-dir <path>)
  const VALUE_FLAGS = new Set(["-C", "--git-dir", "--work-tree", "--namespace", "-c"]);
  let i = 1;
  while (i < tokens.length) {
    if (VALUE_FLAGS.has(tokens[i]!)) { i += 2; continue; }
    if (tokens[i]!.startsWith("-")) { i++; continue; }
    return tokens[i];
  }
  return undefined;
}

function checkBroadGitStaging(tokens: string[]) {
  if (!isGitExecutable(tokens[0])) return undefined;
  const subcommand = gitSubcommand(tokens);
  if (!subcommand) return undefined;
  const subcommandIndex = tokens.findIndex((token, index) => index > 0 && token === subcommand);
  const args = tokens.slice(subcommandIndex + 1);

  if (subcommand === "add" && args.some((arg) =>
    arg === "-A" || arg === "--all" || arg.startsWith("--all=") || arg === "." || arg === "./"
  )) {
    return violation("GIT_BROAD_STAGING", "Agent 必须使用显式路径暂存，禁止宽泛 git add");
  }

  if (subcommand === "commit") {
    for (let index = 0; index < args.length; index += 1) {
      const arg = args[index]!;
      if (arg === "--") break;
      if (["-m", "--message", "-F", "--file"].includes(arg)) {
        index += 1;
        continue;
      }
      if (arg.startsWith("--message=") || arg.startsWith("--file=")) continue;
      if (arg === "--all" || /^-[^-]*a/.test(arg)) {
        return violation("GIT_BROAD_STAGING", "Agent 必须使用显式路径暂存，禁止 git commit 自动暂存");
      }
    }
  }
  return undefined;
}

function checkDestructiveGit(tokens: string[]) {
  if (!isGitExecutable(tokens[0])) return undefined;
  const subcommand = gitSubcommand(tokens);
  if (!subcommand) return undefined;

  if (subcommand === "reset" && tokens.includes("--hard")) {
    return violation("GIT_DESTRUCTIVE", "禁止不可逆 Git 操作: git reset --hard");
  }
  if (subcommand === "clean") {
    // Allow dry-run variants: -n, --dry-run, or combined like -nfd
    const isDryRun = tokens.includes("--dry-run") || tokens.some((t) => t.startsWith("-") && !t.startsWith("--") && t.includes("n"));
    if (isDryRun) return undefined;
    if (tokens.some((t) => t.startsWith("-") && !t.startsWith("--") && t.includes("f"))) {
      return violation("GIT_DESTRUCTIVE", "禁止不可逆 Git 操作: git clean -f");
    }
  }
  if (subcommand === "checkout" && tokens.includes("--")) {
    return violation("GIT_DESTRUCTIVE", "禁止不可逆 Git 操作: git checkout -- file");
  }
  if (subcommand === "restore" && tokens.includes("--worktree")) {
    return violation("GIT_DESTRUCTIVE", "禁止不可逆 Git 操作: git restore --worktree");
  }
  return undefined;
}

function checkShellWrapper(tokens: string[], cwd: string, workspaceRoot: string, env: Record<string, string | undefined>, skipCommitValidation: boolean, depth = 0): ReturnType<typeof violation> | undefined {
  const shells = new Set(["sh", "bash", "zsh"]);
  const cmd = tokens[0]?.split("/").pop();
  if (!cmd || !shells.has(cmd)) return undefined;
  // Find -c as standalone or as combined short flag (e.g. -lc, -xc)
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t === "-c" && tokens[i + 1]) return checkCommands(tokens[i + 1]!, cwd, workspaceRoot, env, skipCommitValidation, depth + 1);
    if (t.startsWith("-") && !t.startsWith("--") && t.endsWith("c") && tokens[i + 1]) {
      return checkCommands(tokens[i + 1]!, cwd, workspaceRoot, env, skipCommitValidation, depth + 1);
    }
  }
  return undefined;
}

function commitMessage(tokens: string[]): string | undefined {
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token === "-m" || token === "--message") return tokens[index + 1];
    if (token.startsWith("--message=")) return token.slice("--message=".length);
    if (token.startsWith("-m") && token.length > 2) return token.slice(2);
  }
  return undefined;
}

function validateCommit(tokens: string[]) {
  if (!isGitExecutable(tokens[0]) || gitSubcommand(tokens) !== "commit") return undefined;
  if (tokens.some((token) => token === "-F" || token === "--file" || token.startsWith("--file="))) {
    return violation("COMMIT_MESSAGE_REQUIRED", "提交必须使用明确的 -m/--message message");
  }
  const message = commitMessage(tokens);
  if (!message) return violation("COMMIT_MESSAGE_REQUIRED", "提交必须使用明确的 -m/--message message");
  if (/^\$'/.test(message)) return violation("COMMIT_MESSAGE_INVALID", "commit message 不得使用 shell $'...' 形式");
  const normalized = message.replace(/^\$'|'$/g, "");
  const match = normalized.match(/^([a-z]+)(?:\([^\n)]+\))?:\s*(.+)$/s);
  if (!match || !COMMIT_TYPES.has(match[1]!)) return violation("COMMIT_MESSAGE_INVALID", "commit type 不符合 Conventional Commit 规则");
  const subject = match[2]!.split("\n")[0]!.trim();
  if (!/[\u4e00-\u9fff]/.test(subject)) return violation("COMMIT_MESSAGE_INVALID", "commit subject 必须包含中文");
  if (/[。.]$/.test(subject)) return violation("COMMIT_MESSAGE_INVALID", "commit subject 不得以句号结尾");
  if (/^(?:已修复|实现了|修复了|增加了)/.test(subject)) return violation("COMMIT_MESSAGE_INVALID", "commit subject 不得使用过去时");
  if (/^(?:fix|update|bugfix|wip|修改|更新)$/i.test(subject)) return violation("COMMIT_MESSAGE_INVALID", "commit subject 信息量不足");
  if (/(?:^|\n)Co-Authored-By:\s*(?:Claude|Copilot|Cursor|AI\b)/i.test(normalized) || /Generated with\s+\S+/i.test(normalized) || /AI-assisted/i.test(normalized)) {
    return violation("COMMIT_MESSAGE_INVALID", "commit message 不得包含 AI 署名");
  }
  return undefined;
}

function checkCommands(command: string, cwd: string, workspaceRoot: string, env: Record<string, string | undefined>, skipCommitValidation: boolean, depth = 0): ReturnType<typeof violation> | undefined {
  if (depth >= MAX_WRAPPER_DEPTH) {
    return violation("SHELL_WRAPPER_DEPTH_EXCEEDED", "嵌套 shell 包装层数超过安全上限");
  }
  if (APPLY_PATCH_SUBSHELL_RE.test(command)) {
    return violation("SHELL_APPLY_PATCH_FORBIDDEN", "禁止在 bash 中直接调用 apply_patch 二进制，请改用一等 apply_patch 工具");
  }
  const commands = commandContext(command, cwd);
  for (const { tokens, cwd: commandCwd } of commands) {
    const applyPatchViolation = checkApplyPatchCommand(tokens);
    if (applyPatchViolation) return applyPatchViolation;
    const rmViolation = checkRm(tokens, commandCwd, workspaceRoot, env);
    if (rmViolation) return rmViolation;
    const gitViolation = checkDestructiveGit(tokens);
    if (gitViolation) return gitViolation;
    const broadStagingViolation = checkBroadGitStaging(tokens);
    if (broadStagingViolation) return broadStagingViolation;
    const wrapperViolation = checkShellWrapper(tokens, commandCwd, workspaceRoot, env, skipCommitValidation, depth);
    if (wrapperViolation) return wrapperViolation;
    const commitViolation = skipCommitValidation ? undefined : validateCommit(tokens);
    if (commitViolation) return commitViolation;
  }
  return undefined;
}

const SAFE_ENV_SUFFIX = /\.env\.(?:example|sample|template)$/i;
const SENSITIVE_BASENAME = /^(?:auth|mcp-auth)\.json$/i;

function checkSingleSensitivePath(raw: string, cwd: string) {
  const expanded = expandTilde(raw);
  const path = isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
  const candidate = canonicalCandidate(path);
  const normalized = (candidate ?? path).replaceAll("\\", "/");
  if (SAFE_ENV_SUFFIX.test(normalized)) return undefined;
  if (/(?:^|\/)\.env(?:\.[^/]+)?$/i.test(normalized)) {
    return violation("SENSITIVE_ENV_FILE", "禁止 Agent 访问环境凭据文件");
  }
  const base = normalized.split("/").at(-1) ?? "";
  if (SENSITIVE_BASENAME.test(base) && /(?:^|\/)(?:\.?pi|opencode)(?:\/|$)/i.test(normalized)) {
    return violation("SENSITIVE_AUTH_FILE", "禁止 Agent 访问认证凭据文件");
  }
  return undefined;
}

export function checkSensitivePath({ toolName, input, cwd }: { toolName: string; input: any; cwd: string }) {
  if (toolName === "apply_patch") {
    if (typeof input?.patch !== "string" || input.patch.trim() === "") {
      return violation("SENSITIVE_PATH_UNCERTAIN", "apply_patch 缺少有效的补丁文本");
    }
    const { paths, hasEmptyPath } = extractApplyPatchPaths(input.patch);
    if (hasEmptyPath || paths.length === 0) {
      return violation("SENSITIVE_PATH_UNCERTAIN", "apply_patch 补丁包含空路径或缺少可信目标路径");
    }
    for (const raw of paths) {
      const hit = checkSingleSensitivePath(raw, cwd);
      if (hit) return hit;
    }
    return undefined;
  }
  if (!["read", "write", "edit"].includes(toolName)) return undefined;
  const pathFields = [input?.path, input?.filePath, input?.file_path, input?.filename];
  if (pathFields.some((value) => value !== undefined && value !== null && typeof value !== "string")) {
    return violation("SENSITIVE_PATH_UNCERTAIN", "敏感文件工具调用路径参数非法");
  }
  const raw = pathFields.find((value): value is string => typeof value === "string" && value.trim() !== "");
  if (!raw) return violation("SENSITIVE_PATH_UNCERTAIN", "敏感文件工具调用缺少可信路径");
  return checkSingleSensitivePath(raw, cwd);
}

export function checkShellPolicy({ command, cwd, workspaceRoot, env = {} }: { command: string; cwd: string; workspaceRoot: string; env?: Record<string, string | undefined> }) {
  const skipCommitValidation = env.GIT_COMMIT_HOOK_SKIP === "1" || /(?:^|\s)GIT_COMMIT_HOOK_SKIP=1(?:\s|$)/.test(command);
  return checkCommands(command, cwd, workspaceRoot, env, skipCommitValidation);
}
