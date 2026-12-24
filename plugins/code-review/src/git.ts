/**
 * code-review 安全 Git 差异扫描、边界处理与审计文件枚举（Plan Task 3）。
 *
 * 约定：
 * - 所有外部进程一律经 `execFileSync` 参数数组调用，不经 shell 字符串拼接；
 * - Git 引用先过白名单校验并置于 `--end-of-options` 之后，防止被解析成选项；pathspec 一律使用 `:(literal)`；
 * - 一切磁盘读取前先经 `assertPathWithinRepos` 做 realpath 边界校验，阻断 `../` 与 file/dir 软链逃逸；
 * - 文件路径统一输出为相对仓库根（repoPath）的 POSIX 路径：git 命令使用 `--relative`，blob 读取使用 `<rev>:./path`，
 *   因此 repoPath 为外层 git 仓库子目录时仍能正确限定范围；
 * - 行数统计绝不产生 NaN：numstat 为 `-`（binary）的一律记 0 并置 `isBinary`；
 * - git submodule（`--raw` mode 160000）与工作区嵌套仓标记 `isGitlink`，以目录为整体登记、不计行数，绝不当作普通文件读取目录。
 */

import { execFileSync } from "node:child_process";
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, readSync, readlinkSync, statSync, type Stats } from "node:fs";
import { isAbsolute, join, posix, relative, resolve } from "node:path";
import {
  EMPTY_TREE_HASH,
  assertPathWithinRepos,
  canonicalFileKey,
  canonicalRepoRoot,
  toPosixPath,
  type DiffHunk,
  type ExcludedFileEntry,
  type ExcludeReason,
  type FileChangeStatus,
  type FileRef,
  MAX_SNAPSHOT_BYTES,
} from "./types.ts";

// ---------------------------------------------------------------------------
// 外部进程执行
// ---------------------------------------------------------------------------

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface RunExecFileOptions {
  /** 允许的退出码（其余退出码抛错）；默认仅 0。 */
  allowExitCodes?: number[];
  /** stdout/stderr 各自允许的最大字节数，默认 64 MiB。 */
  maxBuffer?: number;
}

interface RawExecResult {
  stdout: Buffer;
  stderr: Buffer;
  exitCode: number;
}

const DEFAULT_MAX_BUFFER = 64 * 1024 * 1024;

function toBuffer(value: unknown): Buffer {
  if (Buffer.isBuffer(value)) return value;
  if (typeof value === "string") return Buffer.from(value, "utf8");
  return Buffer.alloc(0);
}

/** 经 execFileSync 参数数组执行；非零退出码不抛错而是返回 exitCode，供调用方按 allowExitCodes 裁决。 */
function execRaw(bin: string, args: readonly string[], cwd: string, maxBuffer: number): RawExecResult {
  try {
    const out = execFileSync(bin, [...args], { cwd, encoding: "buffer", maxBuffer, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    return { stdout: toBuffer(out), stderr: Buffer.alloc(0), exitCode: 0 };
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { status?: number | null; signal?: string | null; stdout?: unknown; stderr?: unknown };
    if (err.code === "ENOENT") throw new Error(`未找到可执行文件 ${bin}: ${err.message}`);
    if (err.code === "EACCES") throw new Error(`无权限执行 ${bin}: ${err.message}`);
    if (typeof err.status !== "number") {
      const detail = toBuffer(err.stderr).toString("utf8").trim();
      const reason = err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? `输出超过 maxBuffer=${maxBuffer} 字节` : `signal=${err.signal ?? "unknown"}，code=${err.code ?? "unknown"}`;
      throw new Error(`${bin} ${args.join(" ")} 未正常结束（${reason}）${detail ? `: ${detail}` : ""}`);
    }
    return { stdout: toBuffer(err.stdout), stderr: toBuffer(err.stderr), exitCode: err.status };
  }
}

function runRaw(bin: string, args: readonly string[], cwd: string, options: RunExecFileOptions): RawExecResult {
  const result = execRaw(bin, args, cwd, options.maxBuffer ?? DEFAULT_MAX_BUFFER);
  const allowed = options.allowExitCodes ?? [0];
  if (!allowed.includes(result.exitCode)) {
    const detail = result.stderr.toString("utf8").trim() || result.stdout.toString("utf8").trim();
    throw new Error(`${bin} ${args.join(" ")} 退出码 ${result.exitCode}${detail ? `: ${detail}` : ""}`);
  }
  return result;
}

/** 以参数数组同步执行外部进程（无 shell），返回文本输出；退出码不在 allowExitCodes 内则抛错。 */
export function runExecFile(bin: string, args: readonly string[], cwd: string, options: RunExecFileOptions = {}): ExecResult {
  const r = runRaw(bin, args, cwd, options);
  return { stdout: r.stdout.toString("utf8"), stderr: r.stderr.toString("utf8"), exitCode: r.exitCode };
}

function runGit(repo: string, args: readonly string[], options: RunExecFileOptions = {}): ExecResult {
  try {
    return runExecFile("git", args, repo, options);
  } catch (error) {
    throw new Error(`git ${args.join(" ")}（cwd=${repo}）失败: ${(error as Error).message}`);
  }
}

function runGitRaw(repo: string, args: readonly string[], options: RunExecFileOptions = {}): RawExecResult {
  try {
    return runRaw("git", args, repo, options);
  } catch (error) {
    throw new Error(`git ${args.join(" ")}（cwd=${repo}）失败: ${(error as Error).message}`);
  }
}

// ---------------------------------------------------------------------------
// 路径边界与 glob
// ---------------------------------------------------------------------------

/** 校验并归一相对仓库根的路径：拒绝绝对路径与任何 `..` 穿越。 */
function normalizeRepoRelPath(file: string): string {
  if (typeof file !== "string" || file.trim() === "") throw new Error("文件相对路径不能为空");
  let unified = toPosixPath(file);
  if (unified.startsWith("/")) throw new Error(`不支持绝对路径，请使用相对仓库根的路径: ${file}`);
  if (unified.endsWith("/")) unified = unified.slice(0, -1);
  const normalized = posix.normalize(unified);
  if (normalized === "" || normalized === "." || normalized === ".." || normalized.startsWith("../")) {
    throw new Error(`非法相对路径（禁止 ../ 穿越）: ${file}`);
  }
  return normalized;
}

/** 每个落盘读取前必经：解析软链后必须仍在本仓库内，否则抛出含"越界"的 Error。 */
function assertFileWithinRepo(repo: string, relPath: string): string {
  const rel = normalizeRepoRelPath(relPath);
  return assertPathWithinRepos(join(repo, rel), [repo]);
}

/** 将 includePaths（相对仓库根或绝对路径）解析为规范相对路径；任一项越界（含软链逃逸）即抛错。 */
function resolveIncludePaths(repo: string, includePaths: readonly string[] = []): string[] {
  return includePaths.map((p) => {
    if (typeof p !== "string" || p.trim() === "") throw new Error("includePaths 含空项");
    const abs = isAbsolute(p) ? resolve(p) : resolve(repo, p);
    const real = assertPathWithinRepos(abs, [repo]);
    return toPosixPath(relative(repo, real));
  });
}

function includeMatches(relPath: string, includes: readonly string[]): boolean {
  if (includes.length === 0) return true;
  return includes.some((p) => p === "" || relPath === p || relPath.startsWith(`${p}/`));
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function globBodyToRegExpSource(glob: string): string {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        let j = i + 2;
        while (glob[j] === "*") j++;
        if (glob[j] === "/") {
          out += "(?:.*/)?";
          i = j;
        } else {
          out += ".*";
          i = j - 1;
        }
      } else {
        out += "[^/]*";
      }
    } else if (c === "?") {
      out += "[^/]";
    } else if (c === "{") {
      const end = glob.indexOf("}", i + 1);
      if (end < 0) {
        out += "\\{";
        continue;
      }
      out += `(?:${glob.slice(i + 1, end).split(",").map(globBodyToRegExpSource).join("|")})`;
      i = end;
    } else if (c === "[") {
      const end = glob.indexOf("]", i + 1);
      if (end < 0) {
        out += "\\[";
        continue;
      }
      const body = glob.slice(i + 1, end);
      out += `[${body.startsWith("!") ? `^${body.slice(1)}` : body}]`;
      i = end;
    } else {
      out += escapeRegExp(c);
    }
  }
  return out;
}

/**
 * 极简 glob → RegExp：`**` 跨目录、`*` 不跨目录、`?` 单字符、`{a,b}` 分支、`[...]` 字符类。
 * 含 `/` 的模式锚定到仓库根；不含 `/` 的模式按 gitignore 语义匹配任意层级的同名文件/目录；
 * 命中目录即视为命中其下全部内容。
 */
export function globToRegExp(glob: string): RegExp {
  let g = toPosixPath(glob.trim()).replace(/^\.\//, "");
  if (g === "") throw new Error("excludeGlobs 含空模式");
  if (g.endsWith("/")) g = g.slice(0, -1);
  if (g === "") throw new Error("excludeGlobs 含空模式");
  const body = globBodyToRegExpSource(g);
  const prefix = g.includes("/") ? "" : "(?:[^/]+/)*";
  return new RegExp(`^${prefix}${body}(?:/.*)?$`);
}

function compileGlobs(globs: readonly string[]): RegExp[] {
  return globs.map(globToRegExp);
}

function excludeMatches(relPath: string, regexps: readonly RegExp[]): boolean {
  return regexps.some((r) => r.test(relPath));
}

// ---------------------------------------------------------------------------
// 排除分类（diff / audit 双模式共用）
// ---------------------------------------------------------------------------

/**
 * 凭据/密钥类文件：任何层级命中即排除，diff / audit 双模式均不可经 includePaths 绕过。
 * 含 `/` 的模式按 globToRegExp 语义锚定仓库根，因此目录型凭据同时给出根锚定与深匹配两条。
 */
export const SECRET_EXCLUDE_GLOBS: readonly string[] = [
  ".env",
  ".env.*",
  "*.env",
  "*.env.*",
  "id_rsa*",
  "id_dsa*",
  "id_ecdsa*",
  "id_ed25519*",
  "*.pem",
  "*.key",
  "*.p12",
  "*.keystore",
  "*.jks",
  "*.mobileprovision",
  "GoogleService-Info.plist",
  "*.ppk",
  "*.asc",
  "*.gpg",
  ".netrc",
  ".npmrc",
  ".pypirc",
  "credentials.json",
  "service-account*.json",
  ".aws/**",
  ".aws",
  ".ssh/**",
  ".ssh",
];

/**
 * 依赖/工具链托管目录：`target/**`、`vendor/**` 等根锚定（仅排除仓库根下同名目录，不误伤 `src/target/` 源码），
 * 形如「双星/node_modules/双星」的模式按任意层级深匹配。双模式均不可绕过。
 */
export const PROVIDER_DIRECTORY_GLOBS: readonly string[] = [
  "target/**",
  "vendor/**",
  "__pycache__/**",
  ".venv/**",
  "**/node_modules/**",
  "**/Pods/**",
  "**/oh_modules/**",
  "**/.terraform/**",
  "Pods",
  "oh_modules",
  ".terraform",
  "node_modules",
];

/**
 * 默认排除的构建产物、锁文件与生成代码：按 `default_path` 透出，可被显式 includePaths 捞回。
 * 审计枚举与差异枚举共用同一份词表，避免两处漂移。
 */
export const DEFAULT_GENERATED_EXCLUDE_GLOBS: readonly string[] = [
  "dist/",
  "build/",
  "out/",
  "coverage/",
  "venv/",
  ".next/",
  ".nuxt/",
  ".turbo/",
  ".parcel-cache/",
  "DerivedData/",
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lockb",
  "bun.lock",
  "npm-shrinkwrap.json",
  "Cargo.lock",
  "composer.lock",
  "Gemfile.lock",
  "Pipfile.lock",
  "poetry.lock",
  "go.sum",
  "*.min.js",
  "bundle.min.js",
  "*.min.css",
  "*.map",
  "*.pb.go",
  "*.pb.cc",
  "*.pb.h",
  "*.pb.swift",
  "*.pb.dart",
  "*_generated.go",
  "*.generated.*",
  "*.g.dart",
  "*.gen.ts",
  "*.d.ts.map",
  "__generated__/**",
];

/** 仓库内部元数据：始终排除（不可经 includePaths 绕过），按 `default_path` 透出。 */
const INTERNAL_EXCLUDE_GLOBS: readonly string[] = [".git/"];

const SECRET_EXCLUDE_REGEXPS = compileGlobs(SECRET_EXCLUDE_GLOBS);
const PROVIDER_DIRECTORY_REGEXPS = compileGlobs(PROVIDER_DIRECTORY_GLOBS);
const INTERNAL_EXCLUDE_REGEXPS = compileGlobs(INTERNAL_EXCLUDE_GLOBS);
const DEFAULT_GENERATED_REGEXPS = compileGlobs(DEFAULT_GENERATED_EXCLUDE_GLOBS);

export interface ClassifyExclusionOptions {
  userExcludeGlobs?: readonly string[];
  includePaths?: readonly string[];
  isBinary?: boolean;
  byteSize?: number;
  isUntracked?: boolean;
}

/**
 * 单文件排除判定，优先级严格如下：
 * 1. `secret_exclude` / `provider_directory`（双模式不可绕过，includePaths 无效）；
 * 2. `user_exclude`（用户 excludeGlobs）；
 * 3. `default_path`（构建产物/锁文件/生成代码；includePaths 显式包含时捞回）；
 * 4. `snapshot_size_limit`（untracked 且 `byteSize > MAX_SNAPSHOT_BYTES`）/ `too_large`（tracked 同条件）；
 * 5. `binary`。
 * 返回 null 表示保留。
 */
export function classifyExclusion(relPath: string, opts: ClassifyExclusionOptions = {}): ExcludeReason | null {
  const path = toPosixPath(relPath);
  if (excludeMatches(path, SECRET_EXCLUDE_REGEXPS)) return "secret_exclude";
  if (excludeMatches(path, PROVIDER_DIRECTORY_REGEXPS)) return "provider_directory";
  if (excludeMatches(path, INTERNAL_EXCLUDE_REGEXPS)) return "default_path";
  const userExcludes = compileGlobs(opts.userExcludeGlobs ?? []);
  if (excludeMatches(path, userExcludes)) return "user_exclude";
  const includes = (opts.includePaths ?? []).map((p) => toPosixPath(p).replace(/^\.\//, "").replace(/\/+$/, ""));
  // 与 includeMatches（空列表=不过滤）不同：这里要求“显式包含”才可捞回
  const explicitlyIncluded = includes.length > 0 && includeMatches(path, includes);
  if (excludeMatches(path, DEFAULT_GENERATED_REGEXPS) && !explicitlyIncluded) return "default_path";
  if (typeof opts.byteSize === "number" && opts.byteSize > MAX_SNAPSHOT_BYTES) return opts.isUntracked ? "snapshot_size_limit" : "too_large";
  if (opts.isBinary) return "binary";
  return null;
}

function makeExcluded(repo: string, path: string, reason: ExcludeReason): ExcludedFileEntry {
  return { repo, path, reason };
}

/** tracked 文件按工作区 stat 取大小；不存在（已删除/仅提交中有）或非普通文件返回 undefined。 */
function trackedByteSize(repo: string, relPath: string): number | undefined {
  try {
    const st = statSync(join(repo, relPath));
    return st.isFile() ? st.size : undefined;
  } catch {
    return undefined;
  }
}

/** committed 模式：tracked 文件按 `git cat-file -s <rev>:./path` 取 blob 字节大小；路径在该提交中不存在或非 blob 返回 undefined。 */
function blobByteSize(repo: string, relPath: string, ref: string): number | undefined {
  const r = runGitRaw(repo, ["cat-file", "-s", "--end-of-options", `${ref}:./${normalizeRepoRelPath(relPath)}`], { allowExitCodes: [0, 128] });
  if (r.exitCode !== 0) return undefined;
  const size = Number.parseInt(r.stdout.toString("utf8").trim(), 10);
  return Number.isSafeInteger(size) && size >= 0 ? size : undefined;
}

// ---------------------------------------------------------------------------
// Git 引用解析
// ---------------------------------------------------------------------------

/** 仅接受分支名/标签/SHA/HEAD~n/HEAD^/refs 路径形式；不允许以 - 开头、空白、控制字符、`:`、`{}`。 */
const SAFE_REV_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/@^~-]*$/;

function assertSafeRev(rev: string, label: string): string {
  if (typeof rev !== "string" || rev.trim() === "") throw new Error(`${label} 不能为空`);
  if (!SAFE_REV_PATTERN.test(rev)) {
    throw new Error(`${label} 含非法字符（仅允许字母、数字、. _ / @ ^ ~，且不得以 - 开头）: ${rev}`);
  }
  return rev;
}

/** 解析为提交 SHA；不存在或不是提交返回 null。 */
function revParseCommit(repo: string, rev: string): string | null {
  const r = runGit(repo, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${rev}^{commit}`], { allowExitCodes: [0, 1] });
  const sha = r.stdout.trim();
  return r.exitCode === 0 && sha !== "" ? sha : null;
}

function requireCommit(repo: string, rev: string, label: string): string {
  assertSafeRev(rev, label);
  const sha = revParseCommit(repo, rev);
  if (sha === null) throw new Error(`${label} 不是有效提交: ${rev}`);
  return sha;
}

export interface ResolveGitRefsOptions {
  /** 显式 base（分支/标签/SHA/HEAD~n，或 EMPTY_TREE_HASH）；与 sinceCommit 互斥。 */
  base?: string;
  /** 显式 head；默认 HEAD。 */
  head?: string;
  /** 增量评审：上次评审登记的 headCommit，作为显式 base。 */
  sinceCommit?: string;
}

export interface GitRefs {
  /** 工作区评审为 "HEAD"（无提交时为 EMPTY_TREE_HASH）；提交评审为显式 base 的 SHA。 */
  baseRef: string;
  /** 工作区评审为 "HEAD"；提交评审为 head 的 SHA。 */
  headRef: string;
  /** 本次评审登记的 head 提交 SHA；无提交时为 EMPTY_TREE_HASH。 */
  headCommit: string;
  /** 是否比较工作区（含 staged/unstaged/untracked）。 */
  isWorkingTree: boolean;
  /** 是否由显式 base/head/sinceCommit 指定（此时不做 clean 回退）。 */
  explicitRange: boolean;
}

/**
 * 决定评审范围：
 * - 显式传入 base / head / sinceCommit → 固定为提交范围，无变更即空增量，绝不回退 HEAD~1；
 * - 否则工作区有变更（staged、unstaged 或 untracked）→ 工作区 vs HEAD（无提交时 vs EMPTY_TREE_HASH）；
 * - 否则取最近一次提交（HEAD~1..HEAD；仅根提交时 EMPTY_TREE_HASH..HEAD）；空仓库为空增量。
 */
export function resolveGitRefs(repoPath: string, opts: ResolveGitRefsOptions = {}): GitRefs {
  const repo = canonicalRepoRoot(repoPath);
  const explicit = opts.base !== undefined || opts.head !== undefined || opts.sinceCommit !== undefined;
  if (explicit) return resolveExplicitRefs(repo, opts);
  return resolveDefaultRefs(repo);
}

function resolveExplicitRefs(repo: string, opts: ResolveGitRefsOptions): GitRefs {
  if (opts.sinceCommit !== undefined && opts.base !== undefined && opts.base !== opts.sinceCommit) {
    // base 与 sinceCommit 可能一个是短 hash / 分支名、一个是完整 SHA：先归一化为完整提交 SHA 再比较
    const baseSha = opts.base === EMPTY_TREE_HASH ? EMPTY_TREE_HASH : requireCommit(repo, opts.base, "base");
    const sinceSha = requireCommit(repo, opts.sinceCommit, "sinceCommit");
    if (baseSha !== sinceSha) {
      throw new Error(`base 与 sinceCommit 不能同时指定为不同的提交（base=${opts.base} → ${baseSha}，sinceCommit=${opts.sinceCommit} → ${sinceSha}）：增量复审请省略 base 或保持一致`);
    }
  }
  const baseOpt = opts.sinceCommit ?? opts.base ?? "HEAD";
  const baseLabel = opts.sinceCommit !== undefined ? "sinceCommit" : "base";
  const baseRef = baseOpt === EMPTY_TREE_HASH ? EMPTY_TREE_HASH : requireCommit(repo, baseOpt, baseLabel);
  const headCommit = requireCommit(repo, opts.head ?? "HEAD", "head");
  return { baseRef, headRef: headCommit, headCommit, isWorkingTree: false, explicitRange: true };
}

function resolveDefaultRefs(repo: string): GitRefs {
  let status: ExecResult;
  try {
    status = runGit(repo, ["status", "--porcelain", "--untracked-files=normal", "--", "."]);
  } catch (error) {
    throw new Error(`无法在 ${repo} 执行 git status（不是 git 仓库或 git 不可用）: ${(error as Error).message}`);
  }
  const dirty = status.stdout.length > 0;
  const headCommit = revParseCommit(repo, "HEAD");
  if (dirty) {
    // Spec 4.1：工作区评审的 baseRef 固定为字面 "HEAD"（无提交时为 EMPTY_TREE_HASH）；快照一致性由 headCommit 保证
    const baseRef = headCommit === null ? EMPTY_TREE_HASH : "HEAD";
    return { baseRef, headRef: "HEAD", headCommit: headCommit ?? EMPTY_TREE_HASH, isWorkingTree: true, explicitRange: false };
  }
  if (headCommit === null) {
    return { baseRef: EMPTY_TREE_HASH, headRef: EMPTY_TREE_HASH, headCommit: EMPTY_TREE_HASH, isWorkingTree: false, explicitRange: false };
  }
  const parent = revParseCommit(repo, "HEAD~1");
  return { baseRef: parent ?? EMPTY_TREE_HASH, headRef: headCommit, headCommit, isWorkingTree: false, explicitRange: false };
}

// ---------------------------------------------------------------------------
// 差异枚举
// ---------------------------------------------------------------------------

export interface DiffFileEntry {
  /** 相对仓库根的 POSIX 路径；rename 时为新路径。 */
  path: string;
  /** 仅 rename（含 rename+修改）时存在，为旧路径。 */
  oldPath?: string;
  status: FileChangeStatus;
  addedLines: number;
  deletedLines: number;
  isBinary: boolean;
  /** git submodule / 嵌套仓（gitlink）：以目录为整体登记，不读取内容、不计行数。 */
  isGitlink?: boolean;
}

export interface ListOptions {
  /** 仅包含这些目录/文件（相对仓库根或绝对路径）；每项都做越界校验。 */
  includePaths?: string[];
  /** 追加排除的 glob（见 globToRegExp 语义）。 */
  excludeGlobs?: string[];
}

const DIFF_COMMON_ARGS = ["--no-pager", "diff", "-M", "--no-color", "--no-ext-diff", "--no-textconv", "--relative"] as const;

function diffRevArgs(refs: GitRefs): string[] {
  const base = assertSafeRev(refs.baseRef, "baseRef");
  return refs.isWorkingTree ? ["--end-of-options", base] : ["--end-of-options", base, assertSafeRev(refs.headRef, "headRef")];
}

interface NameStatusRecord {
  statusCode: string;
  path: string;
  oldPath?: string;
}

/** 解析 `git diff --name-status -z`：普通项为 `X\0path\0`，rename/copy 为 `X<score>\0old\0new\0`。 */
function parseNameStatusZ(output: string): NameStatusRecord[] {
  const fields = output.split("\0");
  const records: NameStatusRecord[] = [];
  let i = 0;
  while (i < fields.length) {
    const status = fields[i++];
    if (status === "") continue;
    const code = status.charAt(0);
    const first = fields[i++];
    if (first === undefined) throw new Error(`无法解析 git diff --name-status 输出: ${JSON.stringify(status)}`);
    if (code === "R" || code === "C") {
      const second = fields[i++];
      if (second === undefined) throw new Error(`无法解析 git diff --name-status 输出: ${JSON.stringify(status)}`);
      records.push({ statusCode: status, path: normalizeRepoRelPath(second), oldPath: normalizeRepoRelPath(first) });
    } else {
      records.push({ statusCode: status, path: normalizeRepoRelPath(first) });
    }
  }
  return records;
}

interface NumstatRecord {
  /** 新增行数；binary 为 null。 */
  added: number | null;
  /** 删除行数；binary 为 null。 */
  deleted: number | null;
}

function parseNumstatCount(field: string): number | null {
  return /^\d+$/.test(field) ? Number(field) : null;
}

/** 解析 `git diff --numstat -z`：`added\tdeleted\tpath\0`，rename 时为 `added\tdeleted\t\0old\0new\0`（以新路径为键）。 */
function parseNumstatZ(output: string): Map<string, NumstatRecord> {
  const fields = output.split("\0");
  const map = new Map<string, NumstatRecord>();
  let i = 0;
  while (i < fields.length) {
    const head = fields[i++];
    if (head === "") continue;
    const firstTab = head.indexOf("\t");
    const secondTab = head.indexOf("\t", firstTab + 1);
    if (firstTab < 0 || secondTab < 0) throw new Error(`无法解析 git diff --numstat 输出: ${JSON.stringify(head)}`);
    let path = head.slice(secondTab + 1);
    if (path === "") {
      i++; // rename：跳过 old 路径
      path = fields[i++] ?? "";
    }
    if (path === "") throw new Error(`无法解析 git diff --numstat 输出: ${JSON.stringify(head)}`);
    map.set(normalizeRepoRelPath(path), { added: parseNumstatCount(head.slice(0, firstTab)), deleted: parseNumstatCount(head.slice(firstTab + 1, secondTab)) });
  }
  return map;
}

function mapChangeStatus(statusCode: string): FileChangeStatus {
  switch (statusCode.charAt(0)) {
    case "A":
    case "C":
      return "added";
    case "D":
      return "deleted";
    case "R":
      return "renamed";
    default:
      // M / T（类型变化）/ U（未合并）/ X / B 均按修改处理
      return "modified";
  }
}

/** git 对象 mode：gitlink（submodule）固定为 160000。 */
const GITLINK_MODE = "160000";

interface RawRecord {
  srcMode: string;
  dstMode: string;
  path: string;
  oldPath?: string;
}

/** 解析 `git diff --raw -z`：`:<srcMode> <dstMode> <srcSha> <dstSha> <status>\0path\0`，rename/copy 为 `...\0old\0new\0`。 */
function parseRawZ(output: string): RawRecord[] {
  const fields = output.split("\0");
  const records: RawRecord[] = [];
  let i = 0;
  while (i < fields.length) {
    const meta = fields[i++];
    if (meta === "") continue;
    const parts = meta.split(" ");
    if (parts.length < 5 || !parts[0].startsWith(":")) throw new Error(`无法解析 git diff --raw 输出: ${JSON.stringify(meta)}`);
    const status = parts[4];
    const first = fields[i++];
    if (first === undefined) throw new Error(`无法解析 git diff --raw 输出: ${JSON.stringify(meta)}`);
    const srcMode = parts[0].slice(1);
    const dstMode = parts[1];
    if (status.startsWith("R") || status.startsWith("C")) {
      const second = fields[i++];
      if (second === undefined) throw new Error(`无法解析 git diff --raw 输出: ${JSON.stringify(meta)}`);
      records.push({ srcMode, dstMode, path: normalizeRepoRelPath(second), oldPath: normalizeRepoRelPath(first) });
    } else {
      records.push({ srcMode, dstMode, path: normalizeRepoRelPath(first) });
    }
  }
  return records;
}

/** 本次 diff 中任一侧 mode 为 160000 的路径集合（含 rename 旧路径）。 */
function listGitlinkPaths(repo: string, revArgs: readonly string[]): Set<string> {
  const raw = runGit(repo, [...DIFF_COMMON_ARGS, "-z", "--raw", "--no-abbrev", ...revArgs]);
  const gitlinks = new Set<string>();
  for (const record of parseRawZ(raw.stdout)) {
    if (record.srcMode !== GITLINK_MODE && record.dstMode !== GITLINK_MODE) continue;
    gitlinks.add(record.path);
    if (record.oldPath !== undefined) gitlinks.add(record.oldPath);
  }
  return gitlinks;
}

/**
 * 嵌套仓根：相对路径的某个祖先目录（不含仓库根本身）含独立 `.git`（目录或 gitdir 指针文件）时返回最外层祖先；否则 undefined。
 * git 对未注册的嵌套仓按整体对待（status 显示为单个目录），此处同样不展开其内部文件。
 */
function nestedRepoRoot(repo: string, relPath: string): string | undefined {
  const segments = relPath.split("/");
  let dir = "";
  for (const segment of segments.slice(0, -1)) {
    dir = dir === "" ? segment : `${dir}/${segment}`;
    if (existsSync(join(repo, dir, ".git"))) return dir;
  }
  return undefined;
}

/**
 * 列出 `refs` 范围内的文件级差异（含 rename 检测与 untracked 文件）。
 * 工作区评审中每个文件在落盘读取前都做越界校验，遇到指向仓库外的 file/dir 软链时整体拒绝（抛出含"越界"的 Error）。
 * git submodule（`--raw` 中 mode 160000）与工作区嵌套仓标记 `isGitlink`，以目录为整体登记且不计行数，调用方绝不按普通文件读取。
 */
export function listDiffFiles(repoPath: string, refs: GitRefs, opts: ListOptions = {}): DiffFileEntry[] {
  return listDiffFilesWithExclusions(repoPath, refs, opts).included;
}

export interface ListDiffWithExclusionsResult {
  included: DiffFileEntry[];
  excluded: ExcludedFileEntry[];
}

/**
 * 带 `excludedFiles` 透出的差异枚举：
 * - `secret_exclude` / `provider_directory` 对 rename 的新旧路径（`path` 与 `oldPath`）都做判定，includePaths 显式包含也不放行；
 * - `default_path` 可被 includePaths 捞回；untracked（`statSync`）与 committed 的 tracked blob（`cat-file -s`）超过 `MAX_SNAPSHOT_BYTES` 即预检排除，不做整体读取；
 * - 不在 includePaths 范围内的文件直接跳过，不计入 `excluded`。
 */
export function listDiffFilesWithExclusions(repoPath: string, refs: GitRefs, opts: ListOptions = {}): ListDiffWithExclusionsResult {
  const repo = canonicalRepoRoot(repoPath);
  const includes = resolveIncludePaths(repo, opts.includePaths);
  const userExcludeGlobs = opts.excludeGlobs ?? [];
  const revArgs = diffRevArgs(refs);
  const nameStatus = runGit(repo, [...DIFF_COMMON_ARGS, "-z", "--name-status", ...revArgs]);
  const numstat = parseNumstatZ(runGit(repo, [...DIFF_COMMON_ARGS, "-z", "--numstat", ...revArgs]).stdout);
  const gitlinks = listGitlinkPaths(repo, revArgs);

  const entries: DiffFileEntry[] = [];
  const excluded: ExcludedFileEntry[] = [];
  for (const rec of parseNameStatusZ(nameStatus.stdout)) {
    if (!includeMatches(rec.path, includes)) continue;
    // 不可绕过的安全排除：rename 的新旧路径分别独立判定，任一命中即排除（旧路径的 secret 不得被新路径的 default_path 掩盖）
    const forcedReason = (path: string): "secret_exclude" | "provider_directory" | null => {
      const reason = classifyExclusion(path);
      return reason === "secret_exclude" || reason === "provider_directory" ? reason : null;
    };
    const forced = [rec.path, ...(rec.oldPath !== undefined ? [rec.oldPath] : [])].map(forcedReason).find((reason) => reason !== null);
    if (forced !== undefined) {
      excluded.push(makeExcluded(repo, rec.path, forced));
      continue;
    }
    const isGitlinkEntry = gitlinks.has(rec.path) || (rec.oldPath !== undefined && gitlinks.has(rec.oldPath));
    // committed 模式对 tracked 文件先经对象库预检字节大小，超过快照上限直接排除，不再进入 loadFileContents 触发 ENOBUFS
    const byteSize = isGitlinkEntry ? undefined : refs.isWorkingTree ? trackedByteSize(repo, rec.path) : blobByteSize(repo, rec.path, refs.headCommit);
    const numstatEntry = numstat.get(rec.path);
    const reason = classifyExclusion(rec.path, { userExcludeGlobs, includePaths: includes, byteSize, isBinary: numstatEntry?.added === null });
    if (reason !== null) {
      excluded.push(makeExcluded(repo, rec.path, reason));
      continue;
    }
    if (refs.isWorkingTree) {
      // 工作区模式会从磁盘读取该文件，必须先确认软链解析后仍在仓库内
      assertFileWithinRepo(repo, rec.path);
      if (rec.oldPath !== undefined) assertFileWithinRepo(repo, rec.oldPath);
    }
    const stats = numstat.get(rec.path);
    // gitlink 的 numstat 对新增子模块给出 1/0、指针变更给出 1/1（而非 -/-），不能据此当作文本
    const isGitlink = gitlinks.has(rec.path) || (rec.oldPath !== undefined && gitlinks.has(rec.oldPath));
    const isBinary = !isGitlink && stats !== undefined && (stats.added === null || stats.deleted === null);
    const entry: DiffFileEntry = {
      path: rec.path,
      status: mapChangeStatus(rec.statusCode),
      addedLines: isGitlink ? 0 : (stats?.added ?? 0),
      deletedLines: isGitlink ? 0 : (stats?.deleted ?? 0),
      isBinary,
      ...(isGitlink ? { isGitlink: true } : {}),
    };
    if (rec.oldPath !== undefined) entry.oldPath = rec.oldPath;
    entries.push(entry);
  }
  if (refs.isWorkingTree) {
    const untracked = listUntrackedFiles(repo, includes, userExcludeGlobs, repo);
    entries.push(...untracked.included);
    excluded.push(...untracked.excluded);
  }
  return { included: entries, excluded };
}

function listUntrackedFiles(repo: string, includes: readonly string[], userExcludeGlobs: readonly string[], repoKey: string): { included: DiffFileEntry[]; excluded: ExcludedFileEntry[] } {
  const others = runGit(repo, ["ls-files", "--others", "--exclude-standard", "-z"]);
  const entries: DiffFileEntry[] = [];
  const excluded: ExcludedFileEntry[] = [];
  const nestedRepos = new Set<string>();
  for (const raw of others.stdout.split("\0")) {
    if (raw === "") continue;
    const path = normalizeRepoRelPath(raw);
    if (!includeMatches(path, includes)) continue;
    const forced = classifyExclusion(path);
    if (forced === "secret_exclude" || forced === "provider_directory") {
      excluded.push(makeExcluded(repoKey, path, forced));
      continue;
    }
    // 未注册的嵌套仓：内部文件按整体跳过，仅以仓根登记一条 gitlink
    const nested = nestedRepoRoot(repo, path);
    if (nested !== undefined) {
      if (nestedRepos.has(nested)) continue;
      nestedRepos.add(nested);
      const nestedReason = classifyExclusion(nested, { userExcludeGlobs, includePaths: includes });
      if (nestedReason !== null) {
        if (nestedReason === "secret_exclude" || nestedReason === "provider_directory") excluded.push(makeExcluded(repoKey, nested, nestedReason));
        continue;
      }
      entries.push({ path: nested, status: "untracked", addedLines: 0, deletedLines: 0, isBinary: false, isGitlink: true });
      continue;
    }
    // 指向仓外的软链与 audit 路径对齐：静默跳过，不让整个 diff inventory 崩溃
    let real: string;
    try {
      real = assertFileWithinRepo(repo, path);
    } catch (error) {
      if (error instanceof Error && error.message.includes("越界")) continue;
      throw error;
    }
    const self = lstatSelf(join(repo, path));
    if (self === undefined) continue; // 列出后已消失
    if (self.isFile()) {
      // 大文件预检：超过快照上限直接排除，绝不进入 readFileSync
      const size = statSync(real).size;
      const sizeReason = classifyExclusion(path, { byteSize: size, isUntracked: true });
      if (sizeReason !== null) {
        excluded.push(makeExcluded(repoKey, path, sizeReason));
        continue;
      }
    }
    // 符号链接与 git 一致以链接文本为内容（目录软链不再 EISDIR、悬空软链不再 ENOENT）；FIFO 等非普通文件跳过
    if (self.isSymbolicLink()) {
      const linkReason = classifyExclusion(path, { userExcludeGlobs, includePaths: includes });
      if (linkReason !== null) {
        excluded.push(makeExcluded(repoKey, path, linkReason));
        continue;
      }
      entries.push({ path, status: "untracked", addedLines: countLines(Buffer.from(readlinkSync(join(repo, path)), "utf8")), deletedLines: 0, isBinary: false });
      continue;
    }
    if (!self.isFile()) continue;
    const pathReason = classifyExclusion(path, { userExcludeGlobs, includePaths: includes });
    if (pathReason !== null) {
      excluded.push(makeExcluded(repoKey, path, pathReason));
      continue;
    }
    const head = readHead(real, BINARY_SNIFF_BYTES);
    const isBinary = isBinaryBuffer(head);
    if (isBinary) {
      excluded.push(makeExcluded(repoKey, path, "binary"));
      continue;
    }
    entries.push({ path, status: "untracked", addedLines: countLines(readFileSync(real)), deletedLines: 0, isBinary });
  }
  return { included: entries, excluded };
}

// ---------------------------------------------------------------------------
// 文件级 diff 与内容读取
// ---------------------------------------------------------------------------

const HUNK_HEADER_PATTERN = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/gm;

function parseHunkHeaders(rawDiff: string): DiffHunk[] {
  const hunks: DiffHunk[] = [];
  for (const m of rawDiff.matchAll(HUNK_HEADER_PATTERN)) {
    hunks.push({
      oldStart: Number(m[1]),
      oldLines: m[2] === undefined ? 1 : Number(m[2]),
      newStart: Number(m[3]),
      newLines: m[4] === undefined ? 1 : Number(m[4]),
      header: m[0],
    });
  }
  return hunks;
}

function synthesizeAddedDiff(repo: string, path: string): { hunks: DiffHunk[]; rawDiff: string } {
  const content = readFileAtRef(repo, path, null);
  if (content === null || isBinaryBuffer(content)) return { hunks: [], rawDiff: "" };
  const total = countLines(content);
  const prefix = `--- /dev/null\n+++ b/${path}\n`;
  if (total === 0) return { hunks: [], rawDiff: prefix };
  const endsWithNewline = content[content.length - 1] === 0x0a;
  const bodyLines = content.toString("utf8").split("\n");
  if (endsWithNewline) bodyLines.pop();
  const body = `${bodyLines.map((l) => `+${l}`).join("\n")}\n${endsWithNewline ? "" : "\\ No newline at end of file\n"}`;
  const header = `@@ -0,0 +1,${total} @@`;
  return { hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: total, header }], rawDiff: `${prefix}${header}\n${body}` };
}

/**
 * 单文件 diff：tracked 文件经 `git diff -M`（rename 同时传新旧 pathspec 以保留 rename 语义），
 * untracked 文件合成 `@@ -0,0 +1,N @@` 的整文件 hunk；binary 文件返回空 hunks。
 */
export function parseFileDiffHunks(repoPath: string, file: DiffFileEntry, refs: GitRefs): { hunks: DiffHunk[]; rawDiff: string } {
  const repo = canonicalRepoRoot(repoPath);
  const path = normalizeRepoRelPath(file.path);
  const oldPath = file.oldPath === undefined ? undefined : normalizeRepoRelPath(file.oldPath);
  if (file.isBinary || file.isGitlink) return { hunks: [], rawDiff: "" };
  if (file.status === "untracked") return synthesizeAddedDiff(repo, path);
  const pathspecs = [`:(literal)${path}`];
  if (oldPath !== undefined) pathspecs.push(`:(literal)${oldPath}`);
  const rawDiff = runGit(repo, [...DIFF_COMMON_ARGS, ...diffRevArgs(refs), "--", ...pathspecs]).stdout;
  return { hunks: parseHunkHeaders(rawDiff), rawDiff };
}

/** 仅嗅探前 8192 字节：含 NUL 即视为二进制（与 git 的启发式一致）。 */
export const BINARY_SNIFF_BYTES = 8192;

export function isBinaryBuffer(buf: Buffer): boolean {
  const limit = Math.min(buf.length, BINARY_SNIFF_BYTES);
  for (let i = 0; i < limit; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function countLines(buf: Buffer): number {
  let count = 0;
  let idx = buf.indexOf(0x0a);
  while (idx !== -1) {
    count++;
    idx = buf.indexOf(0x0a, idx + 1);
  }
  if (buf.length > 0 && buf[buf.length - 1] !== 0x0a) count++;
  return count;
}

function readHead(path: string, bytes: number): Buffer {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(bytes);
    const n = readSync(fd, buf, 0, bytes, 0);
    return buf.subarray(0, n);
  } finally {
    closeSync(fd);
  }
}

/** 末端自身 lstat（不跟随软链）；不存在或祖先异常（ENOTDIR / ELOOP 等）返回 undefined。 */
function lstatSelf(absPath: string): Stats | undefined {
  try {
    return lstatSync(absPath, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
}

/**
 * 读取文件内容：
 * - `ref === null` → 读工作区文件（先做越界校验；不存在/是目录返回 null；符号链接与 git 一致返回链接目标文本，
 *   仓内目录软链不再 EISDIR、仓内悬空软链不再 ENOENT）；
 * - `ref` 为提交 → 经 `git cat-file blob <ref>:./path` 读取 blob，路径在该提交中不存在或不是 blob 返回 null；
 *   `ref` 本身不是有效提交则抛错；`EMPTY_TREE_HASH` 恒为 null。
 */
export function readFileAtRef(repoPath: string, relPath: string, ref: string | null): Buffer | null {
  const repo = canonicalRepoRoot(repoPath);
  const path = normalizeRepoRelPath(relPath);
  if (ref === null) {
    const real = assertFileWithinRepo(repo, path);
    if (lstatSelf(join(repo, path))?.isSymbolicLink()) return Buffer.from(readlinkSync(join(repo, path)), "utf8");
    try {
      return readFileSync(real);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "EISDIR" || code === "ENOTDIR") return null;
      throw error;
    }
  }
  if (ref === EMPTY_TREE_HASH) return null;
  assertSafeRev(ref, "ref");
  const r = runGitRaw(repo, ["cat-file", "blob", "--end-of-options", `${ref}:./${path}`], { allowExitCodes: [0, 128] });
  if (r.exitCode === 0) return r.stdout;
  if (revParseCommit(repo, ref) === null) throw new Error(`ref 不是有效提交: ${ref}`);
  return null;
}

// ---------------------------------------------------------------------------
// 审计枚举、上下文文件与 git 历史
// ---------------------------------------------------------------------------

/** 兼容别名：审计枚举的默认排除词表与差异枚举共用同一份，避免漂移。 */
export const DEFAULT_AUDIT_EXCLUDE_GLOBS: readonly string[] = DEFAULT_GENERATED_EXCLUDE_GLOBS;

export interface AuditFileEntry {
  /** 相对仓库根的 POSIX 路径。 */
  path: string;
  isBinary: boolean;
  /** git submodule（索引中 mode 160000，磁盘上为目录）/ 未注册嵌套仓：以目录为整体登记，不展开、不读取。 */
  isGitlink?: boolean;
}

/** git 仓库：tracked + 未忽略的 untracked；非 git 目录返回 null 以便回退到磁盘遍历。 */
function listGitCandidates(repo: string): string[] | null {
  let r: ExecResult;
  try {
    r = runGit(repo, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { allowExitCodes: [0, 128] });
  } catch {
    return null;
  }
  return r.exitCode === 0 ? r.stdout.split("\0") : null;
}

/** 非 git 目录的回退：纯 Node 递归遍历（不跟随软链，跳过 .git）。 */
function listWalkCandidates(repo: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, rel: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".git") continue;
      const childRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) walk(join(dir, entry.name), childRel);
      else if (entry.isFile()) out.push(childRel);
    }
  };
  walk(repo, "");
  return out;
}

/**
 * 审计模式枚举仓库内当前存在于磁盘的源码文件（按路径排序）：
 * 排除默认噪声与 excludeGlobs；每个候选都做 realpath 边界校验，`../`、指向仓库外的 file/dir 软链一律静默排除（不读取、不列出），
 * 工作区已删除的 tracked 文件与软链本身也跳过；git submodule 与未注册嵌套仓以 `isGitlink` 整体登记（不展开内部文件）。
 */
export function listAuditFiles(repoPath: string, opts: ListOptions = {}): AuditFileEntry[] {
  return listAuditFilesWithExclusions(repoPath, opts).included;
}

export interface ListAuditWithExclusionsResult {
  included: AuditFileEntry[];
  excluded: ExcludedFileEntry[];
}

/**
 * 带 `excludedFiles` 透出的审计枚举：`secret_exclude` / `provider_directory` 无条件排除（includePaths 请求也不放行），
 * `default_path` 可被显式 includePaths 捞回；不在 includePaths 范围内的文件不计入 `excluded`。
 */
export function listAuditFilesWithExclusions(repoPath: string, opts: ListOptions = {}): ListAuditWithExclusionsResult {
  const repo = canonicalRepoRoot(repoPath);
  const includes = resolveIncludePaths(repo, opts.includePaths);
  const userExcludeGlobs = opts.excludeGlobs ?? [];
  const candidates = listGitCandidates(repo) ?? listWalkCandidates(repo);
  const seen = new Set<string>();
  const entries: AuditFileEntry[] = [];
  const excluded: ExcludedFileEntry[] = [];
  for (const raw of candidates) {
    if (raw === "") continue;
    let path: string;
    try {
      path = normalizeRepoRelPath(raw);
    } catch {
      continue;
    }
    if (!includeMatches(path, includes)) continue;
    const forced = classifyExclusion(path);
    if (forced === "secret_exclude" || forced === "provider_directory") {
      excluded.push(makeExcluded(repo, path, forced));
      continue;
    }
    // 未注册嵌套仓：内部文件按整体跳过，仅以仓根登记一条 gitlink
    const nested = nestedRepoRoot(repo, path);
    if (nested !== undefined) {
      if (seen.has(nested)) continue;
      seen.add(nested);
      const nestedReason = classifyExclusion(nested, { userExcludeGlobs, includePaths: includes });
      if (nestedReason !== null) continue;
      entries.push({ path: nested, isBinary: false, isGitlink: true });
      continue;
    }
    let real: string;
    try {
      real = assertFileWithinRepo(repo, path);
    } catch {
      continue; // 越界或软链逃逸 → 排除
    }
    let stat;
    try {
      stat = lstatSync(join(repo, path));
    } catch {
      continue; // 工作区已删除
    }
    // tracked 条目在磁盘上是目录 → 只能是 gitlink（submodule 指针），不读取、不递归
    if (stat.isDirectory()) {
      if (seen.has(real)) continue;
      seen.add(real);
      entries.push({ path, isBinary: false, isGitlink: true });
      continue;
    }
    if (!stat.isFile() || seen.has(real)) continue;
    seen.add(real);
    const reason = classifyExclusion(path, { userExcludeGlobs, includePaths: includes });
    if (reason !== null) {
      excluded.push(makeExcluded(repo, path, reason));
      continue;
    }
    entries.push({ path, isBinary: isBinaryBuffer(readHead(real, BINARY_SNIFF_BYTES)) });
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  excluded.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { included: entries, excluded };
}

/** 各仓库根目录下的项目约束文件（按此顺序），不存在或软链逃逸的跳过。 */
const CONTEXT_FILE_NAMES: readonly string[] = ["AGENTS.md", "CLAUDE.md", "GEMINI.md", "QWEN.md", ".cursorrules", ".github/copilot-instructions.md"];

export function discoverContextFiles(repos: readonly string[]): FileRef[] {
  const out: FileRef[] = [];
  for (const input of repos) {
    const repo = canonicalRepoRoot(input);
    for (const name of CONTEXT_FILE_NAMES) {
      try {
        if (lstatSync(assertFileWithinRepo(repo, name)).isFile()) out.push({ repo, path: name });
      } catch {
        // 不存在、是目录或软链逃逸 → 跳过
      }
    }
  }
  return out;
}

const DEFAULT_HISTORY_LIMIT = 20;

/**
 * 以 `canonicalFileKey`（规范 repo + 相对路径）为键的提交历史（`<短哈希>: <主题>`，最新在前，跟随 rename）。
 * 非 git 目录或路径无历史时为空数组；`limit` 必须为正整数。
 */
export function getFileGitHistory(files: readonly FileRef[], limit: number = DEFAULT_HISTORY_LIMIT): Record<string, string[]> {
  if (!Number.isInteger(limit) || limit < 1) throw new Error(`limit 必须是正整数: ${limit}`);
  const out: Record<string, string[]> = {};
  for (const input of files) {
    const repo = canonicalRepoRoot(input.repo);
    const path = normalizeRepoRelPath(input.path);
    const key = canonicalFileKey({ repo, path });
    if (Object.hasOwn(out, key)) continue;
    const r = runGit(repo, ["--no-pager", "log", "-n", String(limit), "--format=%h: %s", "--no-color", "--follow", "--", `:(literal)${path}`], {
      allowExitCodes: [0, 128],
    });
    out[key] = r.exitCode === 0 ? r.stdout.split("\n").filter((line) => line.trim() !== "") : [];
  }
  return out;
}
