/**
 * `plugins/code-review/src/blast-radius.ts` — 跨仓影响面分析（Task 5）。
 *
 * 流程：`loadLedger` → 校验 `repos` 为已登记 `[repoPath, ...relatedRepos]` 的规范子集 → 以 `rg --json` 在各仓搜索符号名
 * （退出码 1 视为 0 命中，返回空 `callers`）→ 每个命中文件读取前经 `assertPathWithinRepos` 拦截软链逃逸 →
 * `filterReferencesWithAst` 剔除注释 / 字符串误匹配 → 每文件封顶 `DEFAULT_MAX_MATCHES_PER_FILE` 处典型调用点 →
 * 按 `maxMatchesPerSymbol` 截断 → 全部 callers 按 `DEFAULT_BLAST_RADIUS_MAX_TOKENS` 总预算封顶（顶层 `truncatedOutput` /
 * `omittedCallersCount`）→ 可选 `getFileGitHistory`（键为 `canonicalFileKey`）。
 *
 * 约束：外部进程只经 git.ts 的 `runExecFile`（execFileSync 参数数组，无 shell）；
 * 不重复实现 types / ast / git / ledger 已有能力，只做编排。
 */

import { accessSync, constants as fsConstants, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";

import {
  DEFAULT_BLAST_RADIUS_MAX_TOKENS,
  DEFAULT_MAX_MATCHES_PER_FILE,
  assertPathWithinRepos,
  canonicalFileKey,
  canonicalRepoRoot,
  clampMaxMatchesPerSymbol,
  estimateTokens,
  findOwnerRepo,
  toPosixPath,
  type AstRuntimeStatus,
  type BlastRadiusCaller,
  type BlastRadiusResult,
  type BlastRadiusSymbol,
  type ChangedSymbolInfo,
  type FileRef,
  type LedgerState,
} from "./types.ts";
import { filterReferencesWithAst, getAstRuntimeStatus } from "./ast.ts";
import { getFileGitHistory, listAuditFiles, runExecFile } from "./git.ts";
import { loadLedger } from "./ledger.ts";

export interface BlastRadiusParams {
  reviewId: string;
  /** 与 `symbols` 至少提供一个；按切片内变更符号派生待查符号。 */
  sliceId?: string;
  /** 符号名数组（精确、整词匹配）。 */
  symbols?: string[];
  /** 必须是已登记 `[repoPath, ...relatedRepos]` 的规范子集；缺省搜索全部已登记仓库。 */
  repos?: string[];
  maxMatchesPerSymbol?: number;
  includeGitHistory?: boolean;
}

/** 由 sliceId 派生符号时的数量上限：优先 signature_change / deleted 符号，其次全部变更符号，去重后截取。 */
const MAX_SLICE_DERIVED_SYMBOLS = 50;
const RG_MAX_BUFFER_BYTES = 256 * 1024 * 1024;

interface RgMatchEvent {
  type?: string;
  data?: { path?: { text?: string }; line_number?: number };
}

function allowedRepos(state: LedgerState): string[] {
  return [state.repoPath, ...state.relatedRepos];
}

/** `repos` 缺省为全部已登记仓库；显式传入时每项经 realpath 归一后必须命中已登记仓库，否则直接拒绝。 */
function resolveRepos(state: LedgerState, repos: readonly string[] | undefined): string[] {
  const allowed = allowedRepos(state);
  if (repos === undefined) return allowed;
  if (!Array.isArray(repos) || repos.length === 0) {
    throw new Error("repos 必须是非空数组，且为已登记仓库 [repoPath, ...relatedRepos] 的规范子集");
  }
  const resolved: string[] = [];
  for (const input of repos) {
    if (typeof input !== "string" || input.trim() === "") throw new Error("repos 含空项");
    let canonical: string;
    try {
      canonical = canonicalRepoRoot(input);
    } catch (error) {
      throw new Error(`repos 含未登记或不可访问的路径: ${input}（${(error as Error).message}）`);
    }
    if (!allowed.includes(canonical)) {
      throw new Error(`repos 含未登记的路径，已拒绝以避免越界搜索: ${input}（解析为 ${canonical}；仅允许 ${allowed.join(", ")}）`);
    }
    if (!resolved.includes(canonical)) resolved.push(canonical);
  }
  return resolved;
}

/** 待查符号：显式 `symbols` + （可选）切片内变更符号；去重并保持首次出现顺序。 */
function collectSymbolNames(state: LedgerState, params: BlastRadiusParams): string[] {
  const names: string[] = [];
  const push = (name: unknown) => {
    if (typeof name !== "string" || name.trim() === "") throw new Error(`symbols 含非法符号名: ${String(name)}`);
    const trimmed = name.trim();
    if (!names.includes(trimmed)) names.push(trimmed);
  };

  if (params.symbols !== undefined) {
    if (!Array.isArray(params.symbols)) throw new Error("symbols 必须是字符串数组");
    if (params.symbols.length === 0) throw new Error("symbols 不能为空数组");
    for (const name of params.symbols) push(name);
  }

  if (params.sliceId !== undefined) {
    if (typeof params.sliceId !== "string" || params.sliceId === "") throw new Error("sliceId 不能为空");
    const slice = state.slices.find((item) => item.sliceId === params.sliceId);
    if (!slice) throw new Error(`sliceId 不存在: ${params.sliceId}（review ${state.reviewId} 共 ${state.slices.length} 个切片）`);
    const sliceFileKeys = new Set(slice.parts.map((part) => canonicalFileKey(part.fileRef)));
    const changed = state.files.filter((file) => sliceFileKeys.has(canonicalFileKey(file.fileRef))).flatMap((file) => file.changedSymbols);
    // 触发规则：signature_change / deleted 符号必查；都没有时退回该切片的全部变更符号
    const priority = changed.filter((symbol) => symbol.signatureChanged || symbol.change === "deleted");
    const candidates = priority.length > 0 ? priority : changed;
    for (const symbol of candidates) {
      if (names.length >= MAX_SLICE_DERIVED_SYMBOLS) break;
      push(symbol.name);
    }
  }
  return names;
}

/** 符号的来源文件与签名变化：优先 signatureChanged 的符号；未在本次审查登记的符号来源记为主仓空路径。 */
function findSymbolSource(state: LedgerState, name: string): { fileRef: FileRef; symbol?: ChangedSymbolInfo } {
  let best: { fileRef: FileRef; symbol: ChangedSymbolInfo } | undefined;
  for (const file of state.files) {
    for (const symbol of file.changedSymbols) {
      if (symbol.name !== name) continue;
      if (!best || (symbol.signatureChanged && !best.symbol.signatureChanged)) best = { fileRef: file.fileRef, symbol };
    }
  }
  return best ?? { fileRef: { repo: state.repoPath, path: "" } };
}

function isExecutableFile(filePath: string): boolean {
  try {
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

let cachedRgBin: string | null | undefined;

/** 优先使用 PATH 中的 rg，找不到时探测常见安装路径（含 ~/.pi/agent/bin/rg），全无则返回 null 走纯 Node 降级扫描。 */
function resolveRgBinary(cwd: string): string | null {
  if (cachedRgBin !== undefined) return cachedRgBin;
  const candidates = [
    "rg",
    join(homedir(), ".pi", "agent", "bin", "rg"),
    "/opt/homebrew/bin/rg",
    "/usr/local/bin/rg",
  ];
  for (const candidate of candidates) {
    if (candidate !== "rg" && !isExecutableFile(candidate)) continue;
    try {
      runExecFile(candidate, ["--version"], cwd, { allowExitCodes: [0] });
      cachedRgBin = candidate;
      return candidate;
    } catch {
      continue;
    }
  }
  cachedRgBin = null;
  return null;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 无 rg 时的纯 Node 整词扫描兜底：复用 listAuditFiles（天然排除 .git/node_modules/binary/软链逃逸）。 */
function searchSymbolFallbackNode(name: string, repos: readonly string[]): Map<string, number[]> {
  const hits = new Map<string, number[]>();
  const pattern = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(name)}(?![A-Za-z0-9_])`);
  for (const repo of repos) {
    const entries = listAuditFiles(repo);
    for (const entry of entries) {
      if (entry.isBinary) continue;
      const absPath = join(repo, entry.path);
      let text: string;
      try {
        text = readFileSync(absPath, "utf8");
      } catch {
        continue;
      }
      if (!text.includes(name)) continue;
      const lines = text.split(/\r?\n/);
      const matched: number[] = [];
      for (let idx = 0; idx < lines.length; idx += 1) {
        if (pattern.test(lines[idx])) matched.push(idx + 1);
      }
      if (matched.length > 0) hits.set(absPath, matched);
    }
  }
  return hits;
}

/** `rg --json` 整词精确搜索（无 rg 时自动降级纯 Node 扫描）；退出码 1 = 0 命中。返回 绝对路径 → 命中行号列表（文件内按行号升序）。 */
function searchSymbol(name: string, repos: readonly string[], cwd: string): Map<string, number[]> {
  const rgBin = resolveRgBinary(cwd);
  if (rgBin === null) return searchSymbolFallbackNode(name, repos);
  const args = ["--json", "--no-config", "--no-messages", "--color", "never", "--fixed-strings", "--word-regexp", "--", name, ...repos];
  const result = runExecFile(rgBin, args, cwd, { allowExitCodes: [0, 1], maxBuffer: RG_MAX_BUFFER_BYTES });
  const hits = new Map<string, number[]>();
  if (result.exitCode === 1) return hits;
  for (const line of result.stdout.split("\n")) {
    if (line === "") continue;
    let event: RgMatchEvent | undefined;
    try {
      event = JSON.parse(line) as RgMatchEvent;
    } catch {
      continue;
    }
    const path = event?.data?.path?.text;
    const lineNumber = event?.data?.line_number;
    if (event?.type !== "match" || typeof path !== "string" || !Number.isInteger(lineNumber) || (lineNumber as number) < 1) continue;
    const list = hits.get(path) ?? [];
    list.push(lineNumber as number);
    hits.set(path, list);
  }
  for (const list of hits.values()) list.sort((a, b) => a - b);
  return hits;
}

function compareCallers(a: BlastRadiusCaller, b: BlastRadiusCaller): number {
  return a.fileRef.repo.localeCompare(b.fileRef.repo) || a.fileRef.path.localeCompare(b.fileRef.path) || a.line - b.line;
}

/**
 * 跨仓影响面分析：对每个符号在已登记仓库内搜索引用，经 AST 过滤注释 / 字符串噪声后返回调用方。
 * - `repos` 必须是已登记仓库的规范子集（传 `"/"` 或未登记目录直接抛错）；
 * - 每个命中文件读取前经 `assertPathWithinRepos` 拦截软链逃逸；
 * - 0 命中返回 `callers: []`，不抛错；`astFiltered: false` 表示退化为纯文本匹配。
 */
export async function analyzeBlastRadius(params: BlastRadiusParams): Promise<BlastRadiusResult> {
  if (!params || typeof params !== "object") throw new Error("analyzeBlastRadius 入参不能为空");
  if (params.reviewId === undefined || params.reviewId === null) throw new Error("reviewId 不能为空");
  const state = loadLedger(params.reviewId);
  if (params.sliceId === undefined && params.symbols === undefined) throw new Error("sliceId 与 symbols 至少提供一个");
  const names = collectSymbolNames(state, params);
  const repos = resolveRepos(state, params.repos);
  const maxMatches = clampMaxMatchesPerSymbol(params.maxMatchesPerSymbol);
  const runtime = await getAstRuntimeStatus();

  const symbols: BlastRadiusSymbol[] = [];
  let allAstFiltered = runtime.astMode === "wasm";
  let fallbackStatus: AstRuntimeStatus | undefined = runtime.astMode === "wasm" ? undefined : runtime;

  for (const name of names) {
    const hits = searchSymbol(name, repos, state.repoPath);
    let totalRawMatches = 0;
    let filteredOutNoiseCount = 0;
    const callers: BlastRadiusCaller[] = [];
    for (const [absolutePath, lines] of hits) {
      totalRawMatches += lines.length;
      // 每个落盘读取前必经：解析软链后必须仍在已登记仓库内
      const real = assertPathWithinRepos(absolutePath, repos);
      const owner = findOwnerRepo(real, repos);
      if (owner === undefined) throw new Error(`路径越界，拒绝访问: ${absolutePath}（解析为 ${real}，不在任何已登记仓库内）`);
      const fileRef: FileRef = { repo: owner, path: toPosixPath(relative(owner, real)) };
      const filtered = await filterReferencesWithAst(real, readFileSync(real, "utf8"), name, lines);
      filteredOutNoiseCount += filtered.filteredOutCount;
      // 单文件 unsupported_language（如 Markdown / 配置文件 / shell 脚本）属预期降级，命中原样保留，不污染全局 astFiltered / astRuntimeStatus；
      // 仅运行时缺失、加载失败或遍历异常才标记全局降级
      if (
        filtered.astMode !== "wasm" &&
        (filtered.fallbackReason === "missing_runtime" || filtered.fallbackReason === "load_error" || filtered.fallbackReason === "traversal_error")
      ) {
        allAstFiltered = false;
        fallbackStatus ??= {
          astMode: filtered.astMode,
          ...(filtered.fallbackReason ? { fallbackReason: filtered.fallbackReason } : {}),
          ...(filtered.setupHint ? { setupHint: filtered.setupHint } : {}),
          ...(filtered.detail ? { detail: filtered.detail } : {}),
        };
      }
      // 单文件封顶：每个文件最多保留 DEFAULT_MAX_MATCHES_PER_FILE 处行号最小的典型调用点，避免单文件密集调用淹没输出
      const keptInFile = [...filtered.matches].sort((a, b) => a.line - b.line).slice(0, DEFAULT_MAX_MATCHES_PER_FILE);
      for (const match of keptInFile) {
        callers.push({ fileRef, line: match.line, ...(match.enclosingSymbol !== undefined ? { enclosingSymbol: match.enclosingSymbol } : {}), snippet: match.snippet });
      }
    }
    callers.sort(compareCallers);
    const source = findSymbolSource(state, name);
    symbols.push({
      name,
      sourceFile: source.fileRef,
      signatureChanged: source.symbol?.signatureChanged ?? false,
      ...(source.symbol?.oldSignature ? { oldSignature: source.symbol.oldSignature } : {}),
      ...(source.symbol?.newSignature ? { newSignature: source.symbol.newSignature } : {}),
      totalRawMatches,
      truncatedMatches: false,
      filteredOutNoiseCount,
      omittedCallersCount: 0,
      callers: callers.slice(0, maxMatches),
    });
  }

  // 总输出预算：全部 callers 按 DEFAULT_BLAST_RADIUS_MAX_TOKENS 封顶（按剩余符号数公平分配额度，前序符号用不完的部分顺延给后续符号），
  // 彻底杜绝单个符号数百处调用把响应撑到十万 token；每个符号至少保留 1 处调用点
  let remaining = DEFAULT_BLAST_RADIUS_MAX_TOKENS;
  let omittedByBudget = 0;
  for (const [index, symbol] of symbols.entries()) {
    const share = Math.floor(remaining / (symbols.length - index));
    const kept: BlastRadiusCaller[] = [];
    let used = 0;
    for (const caller of symbol.callers) {
      const tokens = estimateTokens(JSON.stringify(caller));
      if (kept.length > 0 && used + tokens > share) break;
      kept.push(caller);
      used += tokens;
    }
    omittedByBudget += symbol.callers.length - kept.length;
    remaining -= used;
    symbol.callers = kept;
    symbol.omittedCallersCount = symbol.totalRawMatches - symbol.filteredOutNoiseCount - kept.length;
    symbol.truncatedMatches = symbol.omittedCallersCount > 0;
  }

  const historyFiles: FileRef[] = [];
  for (const symbol of symbols) {
    for (const caller of symbol.callers) {
      if (!historyFiles.some((ref) => canonicalFileKey(ref) === canonicalFileKey(caller.fileRef))) historyFiles.push(caller.fileRef);
    }
    if (symbol.sourceFile.path !== "" && !historyFiles.some((ref) => canonicalFileKey(ref) === canonicalFileKey(symbol.sourceFile))) {
      historyFiles.push(symbol.sourceFile);
    }
  }

  return {
    reviewId: state.reviewId,
    astFiltered: allAstFiltered,
    ...(fallbackStatus ? { astRuntimeStatus: fallbackStatus } : {}),
    reposSearched: repos,
    symbols,
    ...(omittedByBudget > 0 ? { truncatedOutput: true, omittedCallersCount: omittedByBudget } : {}),
    ...(params.includeGitHistory ? { gitHistory: getFileGitHistory(historyFiles) } : {}),
  };
}
