/**
 * `plugins/code-review/src/slicer.ts` — AST 短窗口切片器（Task 5）。
 *
 * 职责：
 * - `buildInventory`：解析评审范围（diff / audit 叠加层）、读取新旧内容并做 AST 分析（变更符号、风险标签、
 *   hunk → 完整语法单元扩展），把每个文件展开为可独立渲染的原子块，按**实际待输出文本**估算 token 做预算装箱；
 *   单文件超出 `maxSliceTokens` 时拆分为有序 `partId`（`${path}#part${k}`），每个 partId 在 coverage 中独立登记，
 *   分片数封顶 `MAX_PARTS_PER_FILE`（末尾 part 附 note 提示剩余行范围可按需 read_file）；
 * - `readSlice`：按 `shuffleSeed`（Mulberry32 + Fisher-Yates）确定性重排切片条目，从 dirty 快照 / committed git blob
 *   渲染内容，返回前再次执行 token 上限保护（单块超限截断并标 `truncated: true`）；
 * - `deterministicShuffle`：可复现洗牌，供多路 Detector 以不同阅读顺序覆盖同一批切片。
 *
 * 快照一致性：
 * - dirty review（`isWorkingTree`）：`buildInventory` 时把每个受审文件的内容经 `saveSnapshotFile` 落为只读快照，
 *   `readSlice` 只读快照，不受后续工作区编辑影响；
 * - committed review：从登记的 `headCommit`（deleted 文件为 `baseRef`）blob 读取；
 * - 切片的渲染计划（hunk 扩展区间、分片、各块行号）落在 `<stateDir>/<reviewId>.plan.json`，与台账同生命周期。
 *
 * 约束：仅使用 Node >= 22.18.0 erasable TypeScript；外部进程只经 git.ts 的 `runExecFile`（execFileSync 参数数组）；
 * 不重复实现 types / ast / git / ledger 已有能力，只做编排。
 */

import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

import {
  DEFAULT_MAX_LINES_PER_HUNK,
  EFFORT_LEVELS,
  MAX_BATCH_SLICE_IDS,
  MAX_BATCH_SLICE_TOKENS,
  MAX_PARTS_PER_FILE,
  MAX_SLICE_TOKENS,
  MIN_SLICE_TOKENS,
  REVIEW_MODES,
  SLICE_FORMATS,
  SMALL_FILE_FULL_LINES,
  buildPartId,
  canonicalFileKey,
  canonicalRepoRoot,
  clampMaxSliceTokens,
  deriveShuffleSeeds,
  estimateTokens,
  isCoreSourceFilePath,
  isTestFilePath,
  planRecommendedStrategy,
  setupHintFor,
  type AstMode,
  type AstRuntimeStatus,
  type ChangedSymbolInfo,
  type CoordinateSpace,
  type CoverageEntry,
  type DiffHunk,
  type EffortLevel,
  type ExpandedRange,
  type FallbackReason,
  type FileChangeStatus,
  type FileRef,
  type InheritedFinding,
  type InventoryParams,
  type InventoryResult,
  type LedgerState,
  type ReviewFileGroup,
  type RiskTag,
  type RuleGroup,
  type SliceBlock,
  type SliceBlockKind,
  type SliceFormat,
  type SliceItem,
  type SlicePartRef,
  type SliceResult,
  type SliceSummary,
  type SnapshotFileMeta,
  type StoredFinding,
  type SymbolInfo,
} from "./types.ts";
import { analyzeChangedSymbols, expandHunksToAstRanges, extractSymbols, getAstRuntimeStatus } from "./ast.ts";
import {
  discoverContextFiles,
  isBinaryBuffer,
  listAuditFilesWithExclusions,
  listDiffFilesWithExclusions,
  parseFileDiffHunks,
  readFileAtRef,
  resolveGitRefs,
  runExecFile,
  type DiffFileEntry,
  type ExcludedFileEntry,
  type GitRefs,
  type ListOptions,
} from "./git.ts";
import { buildSemanticGroups } from "./grouping.ts";
import { resolveRulesForFiles, type RuleTargetFile } from "./rules.ts";
import { assertValidReviewId, createLedger, getStateDir, loadLedger, readSnapshotFile, saveSnapshotFile, summarizeCoverage } from "./ledger.ts";

// ---------------------------------------------------------------------------
// 常量与类型
// ---------------------------------------------------------------------------

/** 装箱时为 heading 预留的 token 上限估计（分组后再按实际 heading 精确校验）。 */
const HEADING_TOKEN_RESERVE = 64;
/** 单文件变更行数（added + deleted）达到该值即标 `large_change`（= 两倍 hunk 扩展上限，此时单 hunk 的 AST 扩展必被截断）。 */
const LARGE_CHANGE_LINES = DEFAULT_MAX_LINES_PER_HUNK * 2;
const PLAN_SCHEMA_VERSION = 1;
/** `inventory` 响应中 `excludedFiles` 的封顶条数（`excludedTotal` 始终记全量）。 */
export const MAX_EXCLUDED_FILES_IN_RESPONSE = 200;
/** 单次 `code_review_slice` 响应（单读或批量读的每个切片）中附带 `ruleGroups` 的总字符上限。 */
export const MAX_SLICE_RULE_CHARS = 8000;
/** 供系统层 `.m` / `.h` 嗅探的文件头部字符数。 */
const RULE_SNIFF_HEAD_CHARS = 4096;
const RISK_TAG_ORDER: readonly RiskTag[] = ["signature_change", "new_file", "deleted_file", "renamed", "binary", "large_change"];

export interface ReadSliceParams {
  reviewId: string;
  /** 单切片读取；与 sliceIds 互斥（同时提供报错）。 */
  sliceId?: string;
  /** 批量读取：1..MAX_BATCH_SLICE_IDS 个 sliceId，去重保序；总输出受 maxTokens 预算保护。 */
  sliceIds?: string[];
  /** 32 位非负整数；缺省为 `deriveShuffleSeeds(reviewId, 1)[0]`。 */
  shuffleSeed?: number;
  /** 默认 true：文件 <= SMALL_FILE_FULL_LINES 时以整文件带行号源码替代 hunk 扩展块。 */
  includeFullFileIfSmall?: boolean;
  /** 默认使用切片原生格式；"skeleton" / "full" 按需覆盖渲染（在各 part 的行范围内）。 */
  format?: SliceFormat;
  /** 仅批量读取（sliceIds）生效：整份输出的总 token 预算，缺省 min(MAX_SLICE_TOKENS, maxSliceTokens * 2, MAX_BATCH_SLICE_TOKENS)。 */
  maxTokens?: number;
}

/** code_review_slice 批量读取（sliceIds）的结果：各切片按入参顺序拼接，总输出已按 maxTokens 截断保护。 */
export interface BatchSliceResult {
  reviewId: string;
  /** 去重保序后的 sliceId 列表。 */
  sliceIds: string[];
  shuffleSeed: number;
  /** 全部切片实际输出的 token 估算之和（<= maxTokens）。 */
  estimatedTokens: number;
  /** 任一切片被总预算截断（含后续切片整体被省略）。 */
  truncated: boolean;
  /** 本次施加的总预算。 */
  maxTokens: number;
  /** 各切片（已按总预算截断），顺序与 sliceIds 一致。 */
  slices: SliceResult[];
}

/** `buildInventory` 的 files[] 实际形态：在 InventoryFile 之上透传 rename 旧路径与文件级 signatureChanged。 */
export interface InventoryFileDetails extends InventoryFile {
  /** rename（含 rename+修改）的旧路径，与 `oldFileRef.path` 一致。 */
  oldPath?: string;
  /** 文件级汇总：任一 changedSymbol 的签名发生变化。 */
  signatureChanged: boolean;
}

export interface InventoryDetails extends InventoryResult {
  files: InventoryFileDetails[];
}

/** 可独立渲染的最小块：source 块按行从内容渲染，其余块自带完整文本。 */
interface Atom {
  kind: SliceBlockKind;
  /** 所在 coordinateSpace 下的 1-based 闭区间行号。 */
  startLine: number;
  endLine: number;
  text: string;
  /** 可按行切分的块（source / diff）：text 各行对应的源码行号；缺省表示不可切分。 */
  lineMap?: number[];
  signature?: string;
  truncated?: boolean;
}

interface PlanBlock {
  kind: SliceBlockKind;
  startLine: number;
  endLine: number;
  /** diff / skeleton / note / heading 的完整文本；source 块缺省（读取时按行渲染）。 */
  text?: string;
  signature?: string;
  truncated?: boolean;
}

interface PlanPart {
  partId: string;
  sliceId: string;
  startLine: number;
  endLine: number;
  /** heading + 正文块的 token 估算之和（装箱依据）。 */
  tokens: number;
  blocks: PlanBlock[];
}

interface PlanFile {
  fileRef: FileRef;
  oldFileRef?: FileRef;
  status: FileChangeStatus;
  coordinateSpace: CoordinateSpace;
  nativeFormat: SliceFormat;
  astMode: AstMode;
  fallbackReason?: FallbackReason;
  lineCount: number;
  sha256: string;
  /** 变更文件的 hunk → AST 区间（`includeFullFileIfSmall: false` 时替代整文件块）。 */
  ranges: ExpandedRange[];
  /** 原子块已按整文件渲染（文件 <= SMALL_FILE_FULL_LINES 或无 hunk 可扩展）。 */
  wholeFile: boolean;
  parts: PlanPart[];
}

/** 切片渲染计划（`<stateDir>/<reviewId>.plan.json`），readSlice 据此确定性重放。 */
interface SlicePlan {
  schemaVersion: typeof PLAN_SCHEMA_VERSION;
  reviewId: string;
  repoPath: string;
  maxSliceTokens: number;
  files: PlanFile[];
  /** 建账时解析的完整规则组（不受 slice 响应预算影响）；`includeRules: false` 或无可解析文件时为 []。 */
  ruleGroups: RuleGroup[];
  /** `canonicalFileKey(fileRef)` → ruleGroups[].id；切片读取据此按相交文件去重投递。 */
  fileToRuleGroupId: Record<string, string>;
}

/** `code_review_slice` 结果：在 SliceResult 之上附带本切片涉及文件相交的去重规则组（总字符 <= MAX_SLICE_RULE_CHARS）。 */
export interface SliceResultWithRules extends SliceResult {
  ruleGroups?: RuleGroup[];
}

/** `code_review_slice` 批量读取结果：各切片附各自的 `ruleGroups`。 */
export interface BatchSliceResultWithRules extends Omit<BatchSliceResult, "slices"> {
  slices: SliceResultWithRules[];
}

type InventoryEntry = DiffFileEntry & { changed: boolean };

interface FileContents {
  newContent: string | null;
  oldContent: string | null;
  newSha256?: string;
  oldSha256?: string;
}

/** 建账阶段的文件视图：PlanFile 之外附带到账字段与渲染所需的临时数据。 */
interface PreparedFile {
  plan: PlanFile;
  entry: InventoryEntry;
  isBinary: boolean;
  /** git submodule / 嵌套仓：不读取内容、不切片，覆盖率直接 skipped。 */
  isGitlink: boolean;
  /** 切片坐标空间下的内容（deleted → 旧内容）。 */
  content: string | null;
  changedSymbols: ChangedSymbolInfo[];
  symbolCount: number;
  riskTags: RiskTag[];
  hunks: DiffHunk[];
  hunkBodies: string[];
  symbols: SymbolInfo[];
  atoms: Atom[];
}

// ---------------------------------------------------------------------------
// 确定性洗牌：Mulberry32 + Fisher-Yates
// ---------------------------------------------------------------------------

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function assertShuffleSeed(seed: number): number {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) {
    throw new Error(`shuffleSeed 必须是 32 位非负整数: ${seed}`);
  }
  return seed >>> 0;
}

/** 以 seed 确定性地洗牌（返回副本，不修改入参）；同 seed 永远得到同一排列。 */
export function deterministicShuffle<T>(items: readonly T[], seed: number): T[] {
  const result = [...items];
  const random = mulberry32(assertShuffleSeed(seed));
  for (let i = result.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function newReviewId(): string {
  return `r-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
}

function splitLines(text: string): string[] {
  const lines = text.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function sortTags(tags: Iterable<RiskTag>): RiskTag[] {
  const present = new Set(tags);
  return RISK_TAG_ORDER.filter((tag) => present.has(tag));
}

function gutterWidth(lineCount: number): number {
  return String(Math.max(1, lineCount)).length;
}

/** 带行号前缀渲染 `[from, to]` 闭区间。 */
function renderNumbered(lines: string[], from: number, to: number, width: number): string {
  const out: string[] = [];
  for (let n = from; n <= to && n <= lines.length; n += 1) out.push(`${String(n).padStart(width)}| ${lines[n - 1] ?? ""}`);
  return out.join("\n");
}

function headingText(file: Pick<PlanFile, "fileRef" | "status">, partId: string, startLine: number, endLine: number): string {
  return `### ${basename(file.fileRef.repo)}/${partId} [${file.status}] L${startLine}-L${endLine}`;
}

function normalizeRelatedRepos(repos: readonly string[] | undefined, repoPath: string): string[] {
  const out: string[] = [];
  for (const repo of repos ?? []) {
    if (typeof repo !== "string" || repo.trim() === "") throw new Error("relatedRepos 含空项");
    const canonical = canonicalRepoRoot(repo);
    if (canonical !== repoPath && !out.includes(canonical)) out.push(canonical);
  }
  return out;
}

function intersects(startA: number, endA: number, startB: number, endB: number): boolean {
  return startA <= endB && startB <= endA;
}

/** hunk 在新侧的变更行区间（无新侧行时退化为 newStart 单点）。 */
function hunkNewRange(hunk: DiffHunk): [number, number] {
  return hunk.newLines === 0 ? [hunk.newStart, hunk.newStart] : [hunk.newStart, hunk.newStart + hunk.newLines - 1];
}

function atomTokens(atom: Atom): number {
  return estimateTokens(atom.text);
}

// ---------------------------------------------------------------------------
// 原子块构造与预算切分
// ---------------------------------------------------------------------------

function sourceAtom(lines: string[], from: number, to: number, width: number, signature?: string, truncated?: boolean): Atom {
  const lineMap: number[] = [];
  for (let n = from; n <= to; n += 1) lineMap.push(n);
  return {
    kind: "source",
    startLine: from,
    endLine: Math.max(from, to),
    text: renderNumbered(lines, from, to, width),
    lineMap,
    ...(signature !== undefined ? { signature } : {}),
    ...(truncated ? { truncated: true } : {}),
  };
}

function textAtom(kind: SliceBlockKind, startLine: number, endLine: number, text: string, signature?: string): Atom {
  return { kind, startLine, endLine, text, ...(signature !== undefined ? { signature } : {}) };
}

/** 把 rawDiff 按 `@@` 头切成与 hunks 一一对应的 hunk 正文（含 @@ 行）；数量不一致时返回空以退化为仅源码块。 */
function splitHunkBodies(rawDiff: string, hunks: DiffHunk[]): string[] {
  const groups: string[][] = [];
  for (const line of splitLines(rawDiff)) {
    if (line.startsWith("@@")) groups.push([line]);
    else if (groups.length > 0) groups[groups.length - 1].push(line);
  }
  return groups.length === hunks.length ? groups.map((group) => group.join("\n")) : [];
}

/** unified hunk 正文各行的 new 侧行号（`-` 行映射到其所在位置，并夹在 hunk 新侧范围内）。 */
function diffLineMap(body: string, hunk: DiffHunk): number[] {
  const first = hunk.newStart;
  const last = Math.max(first, hunkNewRange(hunk)[1]);
  let newLine = first;
  return splitLines(body).map((line) => {
    if (line.startsWith("+") || line.startsWith(" ")) {
      const mapped = Math.min(Math.max(newLine, first), last);
      newLine += 1;
      return mapped;
    }
    return Math.min(Math.max(newLine, first), last);
  });
}

/** 超出预算的可切分原子块按行切成若干块（每块 <= budget；单行本身超限时独立成块，交由 readSlice 上限保护截断）。 */
function chunkAtom(atom: Atom, budget: number): Atom[] {
  if (estimateTokens(atom.text) <= budget || !atom.lineMap) return [atom];
  const textLines = atom.text.split("\n");
  const chunks: Atom[] = [];
  let currentLines: string[] = [];
  let currentMap: number[] = [];
  let currentTokens = 0;
  const flush = () => {
    if (currentLines.length === 0) return;
    const startLine = currentMap[0];
    chunks.push({ ...atom, startLine, endLine: Math.max(startLine, currentMap[currentMap.length - 1]), text: currentLines.join("\n"), lineMap: currentMap });
    currentLines = [];
    currentMap = [];
    currentTokens = 0;
  };
  for (let index = 0; index < textLines.length; index += 1) {
    const tokens = estimateTokens(textLines[index]);
    if (currentLines.length > 0 && currentTokens + tokens > budget) flush();
    currentLines.push(textLines[index]);
    currentMap.push(atom.lineMap[index]);
    currentTokens += tokens;
  }
  flush();
  return chunks;
}

/** source 块只存行号（读取时按内容渲染），其余块落完整文本。 */
function toPlanBlock(atom: Atom): PlanBlock {
  const common = { kind: atom.kind, startLine: atom.startLine, endLine: atom.endLine };
  const extras = {
    ...(atom.signature !== undefined ? { signature: atom.signature } : {}),
    ...(atom.truncated ? { truncated: true } : {}),
  };
  return atom.kind === "source" ? { ...common, ...extras } : { ...common, text: atom.text, ...extras };
}

// ---------------------------------------------------------------------------
// buildInventory：范围收集与内容读取
// ---------------------------------------------------------------------------

/**
 * 收集评审范围内的文件：diff 文件 + （audit 模式）磁盘上其余未变更文件（status 记为 "modified"、0/0 行）。
 * 同时合并两种枚举透出的 `excludedFiles`（secret_exclude / provider_directory 不可绕过），按 `(repo, path)` 确定性排序。
 */
function collectEntries(
  repoPath: string,
  refs: GitRefs,
  mode: InventoryParams["mode"],
  listOptions: ListOptions,
): { entries: InventoryEntry[]; excluded: ExcludedFileEntry[] } {
  const entries: InventoryEntry[] = [];
  const seen = new Set<string>();
  const diff = listDiffFilesWithExclusions(repoPath, refs, listOptions);
  const excluded: ExcludedFileEntry[] = [...diff.excluded];
  for (const entry of diff.included) {
    seen.add(entry.path);
    entries.push({ ...entry, changed: true });
  }
  if (mode === "audit") {
    const audit = listAuditFilesWithExclusions(repoPath, listOptions);
    excluded.push(...audit.excluded);
    for (const file of audit.included) {
      if (seen.has(file.path)) continue;
      entries.push({
        path: file.path,
        status: "modified",
        addedLines: 0,
        deletedLines: 0,
        isBinary: file.isBinary,
        ...(file.isGitlink ? { isGitlink: true } : {}),
        changed: false,
      });
    }
    entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }
  // 同一 (repo, path) 可能同时出现在 diff 与 audit 两侧：按首个出现的 reason 去重
  const merged = new Map<string, ExcludedFileEntry>();
  for (const item of excluded) {
    const key = `${item.repo}\u0000${item.path}`;
    if (!merged.has(key)) merged.set(key, { repo: item.repo, path: item.path, reason: item.reason });
  }
  const sorted = [...merged.values()].sort(
    (a, b) => (a.repo < b.repo ? -1 : a.repo > b.repo ? 1 : a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
  );
  return { entries, excluded: sorted };
}

/** 读取新旧两侧内容：dirty 读磁盘 / HEAD blob，committed 读 headCommit / baseRef blob；任一侧含 NUL 即按 binary 处理。 */
function loadFileContents(repoPath: string, refs: GitRefs, entry: InventoryEntry): FileContents & { isBinary: boolean } {
  if (entry.isBinary) return { newContent: null, oldContent: null, isBinary: true };
  const newBuffer = readFileAtRef(repoPath, entry.path, refs.isWorkingTree ? null : refs.headCommit);
  const oldBuffer = entry.changed ? readFileAtRef(repoPath, entry.oldPath ?? entry.path, refs.baseRef) : null;
  if ((newBuffer !== null && isBinaryBuffer(newBuffer)) || (oldBuffer !== null && isBinaryBuffer(oldBuffer))) {
    return { newContent: null, oldContent: null, isBinary: true };
  }
  const newContent = newBuffer?.toString("utf8") ?? null;
  const oldContent = oldBuffer?.toString("utf8") ?? null;
  return {
    newContent,
    oldContent,
    isBinary: false,
    ...(newContent !== null ? { newSha256: sha256Hex(newContent) } : {}),
    ...(oldContent !== null ? { oldSha256: sha256Hex(oldContent) } : {}),
  };
}

async function prepareFile(
  repoPath: string,
  refs: GitRefs,
  entry: InventoryEntry,
  contents: FileContents & { isBinary: boolean },
  astRuntimeStatus: AstRuntimeStatus,
): Promise<PreparedFile> {
  const fileRef: FileRef = { repo: repoPath, path: entry.path };
  const oldFileRef = entry.oldPath !== undefined ? { repo: repoPath, path: entry.oldPath } : undefined;
  const deleted = entry.changed && entry.status === "deleted";
  const coordinateSpace: CoordinateSpace = deleted ? "old" : "new";
  const riskTags: RiskTag[] = [];
  if (entry.status === "added" || entry.status === "untracked") riskTags.push("new_file");
  if (deleted) riskTags.push("deleted_file");
  if (entry.status === "renamed") riskTags.push("renamed");
  if (entry.addedLines + entry.deletedLines >= LARGE_CHANGE_LINES) riskTags.push("large_change");

  if (contents.isBinary) {
    const blob = readFileAtRef(repoPath, entry.path, refs.isWorkingTree ? null : refs.headCommit);
    const runtime = { astMode: astRuntimeStatus.astMode, ...(astRuntimeStatus.fallbackReason ? { fallbackReason: astRuntimeStatus.fallbackReason } : {}) };
    return {
      plan: {
        fileRef,
        ...(oldFileRef ? { oldFileRef } : {}),
        status: entry.status,
        coordinateSpace,
        nativeFormat: "full",
        ...runtime,
        lineCount: 0,
        sha256: blob ? sha256Hex(blob) : "",
        ranges: [],
        wholeFile: false,
        parts: [],
      },
      entry,
      isBinary: true,
      isGitlink: false,
      content: null,
      changedSymbols: [],
      symbolCount: 0,
      riskTags: sortTags([...riskTags, "binary"]),
      hunks: [],
      hunkBodies: [],
      symbols: [],
      atoms: [],
    };
  }

  const content = deleted ? contents.oldContent : contents.newContent;
  if (content === null) {
    throw new Error(`无法读取文件内容: ${canonicalFileKey(fileRef)}（${deleted ? "baseRef 旧 blob 缺失" : "head / 工作区内容缺失"}）`);
  }
  const lineCount = splitLines(content).length;
  const path = entry.path;

  const changed = entry.changed
    ? await analyzeChangedSymbols(path, contents.oldContent, deleted ? null : contents.newContent, [])
    : { astMode: astRuntimeStatus.astMode, ...(astRuntimeStatus.fallbackReason ? { fallbackReason: astRuntimeStatus.fallbackReason } : {}), changedSymbols: [] };
  const changedSymbols = changed.changedSymbols;
  if (changedSymbols.some((symbol) => symbol.signatureChanged)) riskTags.push("signature_change");

  // 变更文件：hunk → 完整 AST 节点扩展（added / untracked / deleted 直接输出整文件，无需 hunk）
  const needsHunks = entry.changed && !deleted && entry.status !== "added" && entry.status !== "untracked";
  let hunks: DiffHunk[] = [];
  let hunkBodies: string[] = [];
  let ranges: ExpandedRange[] = [];
  if (needsHunks) {
    const parsed = parseFileDiffHunks(repoPath, entry, refs);
    hunks = parsed.hunks;
    hunkBodies = splitHunkBodies(parsed.rawDiff, hunks);
    if (hunks.length > 0) ranges = (await expandHunksToAstRanges(path, content, hunks)).ranges;
  }

  const small = lineCount <= SMALL_FILE_FULL_LINES;
  // diff 模式下被修改的测试文件：不整文件展开（仅保留 hunk + AST 扩展块），避免单测文件撑爆切片；新增 / 删除文件全部内容都是审查对象，仍整文件输出
  const suppressWholeFile = entry.changed && isTestFilePath(path);
  // added / untracked / deleted 的 changedSymbols 已枚举全部符号，无需再解析一遍；未变更文件与带 hunk 的变更文件需要完整符号表
  const needsSymbols = !entry.changed || hunks.length > 0;
  const extracted = needsSymbols ? await extractSymbols(path, content) : null;
  const symbols = extracted?.symbols ?? [];
  const symbolCount = needsSymbols ? symbols.length : changedSymbols.length;
  // 未变更文件（audit 叠加层）没有变更分析，astMode / fallbackReason 以实际符号提取结果为准（如 Markdown / 配置文件按 unsupported_language 降级）
  const astStatus = entry.changed ? changed : (extracted ?? changed);

  let nativeFormat: SliceFormat;
  let wholeFile: boolean;
  if (hunks.length > 0) {
    // 修改 / rename+修改：diff hunk + AST 扩展块；小文件直接以整文件源码替代扩展块（测试文件除外）
    nativeFormat = "diff_ast";
    wholeFile = small && !suppressWholeFile;
  } else if (!entry.changed || entry.status === "renamed") {
    // 未变更文件 / 纯 rename：小文件整文件，大文件签名级摘要
    nativeFormat = small ? "full" : "skeleton";
    wholeFile = small;
  } else {
    // added / untracked / deleted：全部内容都是审查对象，整文件输出
    nativeFormat = "full";
    wholeFile = true;
  }

  return {
    plan: {
      fileRef,
      ...(oldFileRef ? { oldFileRef } : {}),
      status: entry.status,
      coordinateSpace,
      nativeFormat,
      astMode: astStatus.astMode,
      ...(astStatus.fallbackReason ? { fallbackReason: astStatus.fallbackReason } : {}),
      lineCount,
      sha256: deleted ? contents.oldSha256 ?? "" : contents.newSha256 ?? "",
      ranges,
      wholeFile,
      parts: [],
    },
    entry,
    isBinary: false,
    content,
    changedSymbols,
    symbolCount,
    riskTags: sortTags(riskTags),
    hunks,
    hunkBodies,
    symbols,
    atoms: [],
    isGitlink: false,
  };
}

/** git submodule / 嵌套仓：不读内容、不做 AST、不切片，到账字段与 binary 同样直接 skipped（reason: gitlink）。 */
function prepareGitlink(repoPath: string, entry: InventoryEntry, astRuntimeStatus: AstRuntimeStatus): PreparedFile {
  const fileRef: FileRef = { repo: repoPath, path: entry.path };
  const oldFileRef = entry.oldPath !== undefined ? { repo: repoPath, path: entry.oldPath } : undefined;
  const runtime = { astMode: astRuntimeStatus.astMode, ...(astRuntimeStatus.fallbackReason ? { fallbackReason: astRuntimeStatus.fallbackReason } : {}) };
  return {
    plan: {
      fileRef,
      ...(oldFileRef ? { oldFileRef } : {}),
      status: entry.status,
      coordinateSpace: "new",
      nativeFormat: "full",
      ...runtime,
      lineCount: 0,
      sha256: "",
      ranges: [],
      wholeFile: false,
      parts: [],
    },
    entry,
    isBinary: false,
    isGitlink: true,
    content: null,
    changedSymbols: [],
    symbolCount: 0,
    riskTags: [],
    hunks: [],
    hunkBodies: [],
    symbols: [],
    atoms: [],
  };
}

// ---------------------------------------------------------------------------
// buildInventory：原子块、分片与装箱
// ---------------------------------------------------------------------------

/** 按文件原生格式生成原子块：说明性 note → diff hunk + AST 扩展源码 / 整文件 / 签名级骨架。 */
function buildAtoms(file: PreparedFile): Atom[] {
  const { plan } = file;
  const atoms: Atom[] = [];
  const lines = splitLines(file.content ?? "");
  const width = gutterWidth(plan.lineCount);
  const whole = () => sourceAtom(lines, 1, plan.lineCount, width);
  // 0 字节文件 lineCount=0：note 块统一落到 1..1，不产出 1..0 倒置区间
  const noteEnd = Math.max(1, plan.lineCount);

  if (plan.status === "deleted") atoms.push(textAtom("note", 1, noteEnd, `文件已删除：以下为 baseRef 旧内容（old 坐标空间，共 ${plan.lineCount} 行）`));
  if (plan.oldFileRef) atoms.push(textAtom("note", 1, noteEnd, `renamed from ${plan.oldFileRef.path}`));
  if (!file.entry.changed) atoms.push(textAtom("note", 1, noteEnd, "audit 叠加层：未变更文件，仅输出整文件 / 签名级摘要"));
  if (plan.fallbackReason) {
    const hint = setupHintFor(plan.fallbackReason);
    atoms.push(textAtom("note", 1, noteEnd, `AST 降级（${plan.fallbackReason}）${hint ? `：${hint}` : ""}`));
  }

  if (plan.nativeFormat === "full") {
    atoms.push(whole());
    return atoms;
  }

  if (plan.nativeFormat === "skeleton") {
    if (file.symbols.length === 0) atoms.push(textAtom("note", 1, noteEnd, `无可提取的符号（${plan.fallbackReason ?? `astMode=${plan.astMode}`}）`));
    for (const symbol of file.symbols) {
      atoms.push(textAtom("skeleton", symbol.startLine, symbol.endLine, `L${symbol.startLine}-L${symbol.endLine} ${symbol.signature}`));
    }
    return atoms;
  }

  // diff_ast：按 hunk 顺序输出 diff 块，并紧跟其覆盖的 AST 扩展块；未与任何 hunk 相交的扩展块最后补齐
  const emitted = new Set<number>();
  const emitRangesFor = (hunk: DiffHunk) => {
    const [start, end] = hunkNewRange(hunk);
    plan.ranges.forEach((range, index) => {
      if (emitted.has(index) || !intersects(range.startLine, range.endLine, start, end)) return;
      emitted.add(index);
      atoms.push(sourceAtom(lines, range.startLine, range.endLine, width, range.signature, range.truncated));
    });
  };
  file.hunks.forEach((hunk, index) => {
    const body = file.hunkBodies[index];
    if (body !== undefined) {
      const lineMap = diffLineMap(body, hunk);
      const startLine = Math.min(...lineMap);
      atoms.push({ kind: "diff", startLine, endLine: Math.max(startLine, lineMap[lineMap.length - 1]), text: body, lineMap });
    }
    emitRangesFor(hunk);
  });
  plan.ranges.forEach((range, index) => {
    if (emitted.has(index)) return;
    emitted.add(index);
    atoms.push(sourceAtom(lines, range.startLine, range.endLine, width, range.signature, range.truncated));
  });
  if (plan.wholeFile) atoms.push(whole());
  return atoms;
}

/**
 * 单文件分片：原子块先按 `partBudget` 切成行有界的块，再贪心分组为有序 part；
 * 分组后用实际 heading 精确校验，超出 `maxSliceTokens` 时把末尾块让给下一个 part。多于一个 part 时编号为 `${path}#part${k}`。
 */
function buildParts(file: PreparedFile, partBudget: number, maxSliceTokens: number): PlanPart[] {
  // 前导 note（文件已删除 / renamed / AST 降级等）固定并入首个 part，不单独占用一个 partId 也不参与分组预算；溢出由下方拟合循环让出内容块处理
  const leadingNotes: Atom[] = [];
  let firstContent = 0;
  while (firstContent < file.atoms.length && file.atoms[firstContent].kind === "note") leadingNotes.push(file.atoms[firstContent++]);
  const chunks = file.atoms.slice(firstContent).flatMap((atom) => chunkAtom(atom, partBudget));
  const groups: Atom[][] = [];
  let current: Atom[] = [];
  let currentTokens = 0;
  for (const chunk of chunks) {
    const tokens = atomTokens(chunk);
    if (current.length > 0 && currentTokens + tokens > partBudget) {
      groups.push(current);
      current = [];
      currentTokens = 0;
    }
    current.push(chunk);
    currentTokens += tokens;
  }
  if (current.length > 0 || groups.length === 0) groups.push(current);
  groups[0] = [...leadingNotes, ...groups[0]];

  const headingFor = (index: number, group: readonly Atom[]): { text: string; tokens: number; startLine: number; endLine: number } => {
    // partId 形态取决于最终分组数：拆分循环内按当前分组数估算，最终 map 时再按最终分组数精确重算
    const partId = groups.length > 1 ? buildPartId(file.plan.fileRef.path, index + 1) : file.plan.fileRef.path;
    const startLine = Math.min(...group.map((atom) => atom.startLine));
    const endLine = Math.max(...group.map((atom) => atom.endLine));
    const text = headingText(file.plan, partId, startLine, endLine);
    return { text, tokens: estimateTokens(text), startLine, endLine };
  };
  for (let index = 0; index < groups.length; index += 1) {
    const group = groups[index];
    while (group.length > 1 && headingFor(index, group).tokens + group.reduce((sum, atom) => sum + atomTokens(atom), 0) > maxSliceTokens) {
      const moved = group.pop() as Atom;
      groups[index + 1] = [moved, ...(groups[index + 1] ?? [])];
    }
  }

  // 分片数封顶：超出 MAX_PARTS_PER_FILE 时丢弃尾部分组，并在末尾 part 附 note 提示剩余行范围可按需 read_file；
  // note 计入末尾 part 预算，放不下时把末尾内容块也归入剩余范围（保证 readSlice 不会把 note 截掉）
  if (groups.length > MAX_PARTS_PER_FILE) {
    const dropped: Atom[] = groups.slice(MAX_PARTS_PER_FILE).flat();
    groups.length = MAX_PARTS_PER_FILE;
    const lastIndex = groups.length - 1;
    const last = groups[lastIndex];
    const lastLine = Math.max(1, file.plan.lineCount);
    const remainderNote = () => {
      const contentStarts = dropped.filter((atom) => atom.kind !== "note").map((atom) => atom.startLine);
      const nextLine = Math.min(contentStarts.length > 0 ? Math.min(...contentStarts) : lastLine, lastLine);
      return textAtom(
        "note",
        nextLine,
        lastLine,
        `分片封顶：文件共 ${file.plan.lineCount} 行，受 MAX_PARTS_PER_FILE=${MAX_PARTS_PER_FILE} 限制，[${nextLine}..${lastLine}] 未纳入切片；`
          + `请按需 read_file 该范围（或缩小范围重新 code_review_inventory），审查完后把本 part 标记为 scanned / skipped`,
      );
    };
    let note = remainderNote();
    const overflow = () => headingFor(lastIndex, [...last, note]).tokens + [...last, note].reduce((sum, atom) => sum + atomTokens(atom), 0) > maxSliceTokens;
    // 末尾 part 仅剩单个可切分内容块且放不下 note 时，按剩余额度重新切块（前半段保留、后半段归入剩余范围），避免末尾 part 退化为纯 note
    if (overflow() && last.length === 1 && last[0].lineMap) {
      const room = maxSliceTokens - headingFor(lastIndex, [last[0], note]).tokens - atomTokens(note);
      const [head, ...rest] = room > 0 ? chunkAtom(last[0], room) : [];
      if (head && rest.length > 0) {
        dropped.unshift(...rest);
        last[0] = head;
        note = remainderNote();
      }
    }
    while (last.some((atom) => atom.kind !== "note") && overflow()) {
      dropped.unshift(last.pop() as Atom);
      note = remainderNote();
    }
    last.push(note);
  }

  const multi = groups.length > 1;
  return groups.map((group, index) => {
    const partId = multi ? buildPartId(file.plan.fileRef.path, index + 1) : file.plan.fileRef.path;
    const { text, tokens, startLine, endLine } = headingFor(index, group);
    const heading: PlanBlock = { kind: "heading", startLine, endLine, text };
    return { partId, sliceId: "", startLine, endLine, tokens: tokens + group.reduce((sum, atom) => sum + atomTokens(atom), 0), blocks: [heading, ...group.map(toPlanBlock)] };
  });
}

interface SliceBin {
  format: SliceFormat;
  parts: PlanPart[];
  owners: PreparedFile[];
  tokens: number;
  riskTags: RiskTag[];
  truncated: boolean;
}

/** 跨文件 first-fit 装箱（按原生格式分组）：part 按文件顺序进入首个有余量的切片，同文件 part 的切片序单调不减。 */
function packSlices(files: readonly PreparedFile[], maxSliceTokens: number): SliceSummary[] {
  const bins: SliceBin[] = [];
  for (const file of files) {
    for (const part of file.plan.parts) {
      let bin = bins.find((candidate) => candidate.format === file.plan.nativeFormat && candidate.tokens + part.tokens <= maxSliceTokens);
      if (!bin) {
        bin = { format: file.plan.nativeFormat, parts: [], owners: [], tokens: 0, riskTags: [], truncated: false };
        bins.push(bin);
      }
      bin.parts.push(part);
      bin.owners.push(file);
      bin.tokens += part.tokens;
      for (const tag of file.riskTags) if (!bin.riskTags.includes(tag)) bin.riskTags.push(tag);
      if (part.blocks.some((block) => block.truncated)) bin.truncated = true;
    }
  }
  return bins.map((bin, index) => {
    const sliceId = `slice-${index + 1}`;
    const parts: SlicePartRef[] = [];
    let lineCount = 0;
    bin.parts.forEach((part, partIndex) => {
      part.sliceId = sliceId;
      parts.push({ sliceId, fileRef: bin.owners[partIndex].plan.fileRef, partId: part.partId });
      lineCount += part.endLine - part.startLine + 1;
    });
    return { sliceId, parts, format: bin.format, estimatedTokens: bin.tokens, lineCount, riskTags: sortTags(bin.riskTags), truncated: bin.truncated };
  });
}

// ---------------------------------------------------------------------------
// buildInventory：继承、上下文与计划落盘
// ---------------------------------------------------------------------------

function inheritFindings(previous: LedgerState, reviewId: string): InheritedFinding[] {
  const inherited: InheritedFinding[] = [];
  const seen = new Set<string>();
  const carry = (finding: StoredFinding) => {
    if (seen.has(finding.findingId)) return;
    seen.add(finding.findingId);
    inherited.push({ ...finding, reviewId, sourceReviewId: previous.reviewId, inheritedStatus: "open" });
  };
  for (const finding of previous.findings) if (finding.verificationStatus !== "rejected_false_positive") carry(finding);
  for (const item of previous.inheritedFindings) {
    if (item.inheritedStatus !== "open") continue;
    const { sourceReviewId: _source, inheritedStatus: _status, resolutionReason: _reason, ...base } = item;
    carry(base as StoredFinding);
  }
  return inherited;
}

/** 关联仓仅在全部变更已提交（或非 git 目录）时才提供上下文文件，避免把未提交的约束文本当作基线。 */
function isCleanOrNonGit(repo: string): boolean {
  const result = runExecFile("git", ["status", "--porcelain", "--untracked-files=normal", "--", "."], repo, { allowExitCodes: [0, 128] });
  return result.exitCode !== 0 || result.stdout.length === 0;
}

function recordRepoHeadCommits(repoPath: string, refs: GitRefs, relatedRepos: readonly string[]): Record<string, string> {
  const heads: Record<string, string> = { [repoPath]: refs.headCommit };
  for (const repo of relatedRepos) {
    const result = runExecFile("git", ["rev-parse", "--verify", "--quiet", "--end-of-options", "HEAD^{commit}"], repo, { allowExitCodes: [0, 1, 128] });
    const sha = result.stdout.trim();
    if (result.exitCode === 0 && /^[0-9a-f]{40}$/.test(sha)) heads[repo] = sha;
  }
  return heads;
}

function planPath(reviewId: string): string {
  return join(getStateDir(), `${reviewId}.plan.json`);
}

function savePlan(plan: SlicePlan): void {
  const target = planPath(plan.reviewId);
  mkdirSync(getStateDir(), { recursive: true });
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(plan)}\n`, { mode: 0o600 });
  renameSync(tmp, target);
}

function loadPlan(reviewId: string): SlicePlan {
  const path = planPath(reviewId);
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`切片计划不存在: ${path}（请重新执行 code_review_inventory）`);
    throw error;
  }
  let plan: SlicePlan;
  try {
    plan = JSON.parse(raw) as SlicePlan;
  } catch (error) {
    throw new Error(`切片计划损坏（JSON 解析失败）: ${path}: ${(error as Error).message}`);
  }
  if (!plan || plan.schemaVersion !== PLAN_SCHEMA_VERSION || plan.reviewId !== reviewId || !Array.isArray(plan.files)) {
    throw new Error(`切片计划损坏或版本不支持: ${path}`);
  }
  // Task 7 之前落盘的 plan 没有 ruleGroups / fileToRuleGroupId：按“无规则”降级，不因升级而使旧 reviewId 失效
  if (!Array.isArray(plan.ruleGroups)) plan.ruleGroups = [];
  if (plan.fileToRuleGroupId === null || typeof plan.fileToRuleGroupId !== "object") plan.fileToRuleGroupId = {};
  return plan;
}

/**
 * 建账与切片：解析评审范围 → 读取内容（dirty 落只读快照 / committed 读 blob）→ AST 分析 → 原子块 → 预算装箱 → 台账。
 * - `sinceReviewId` 仅接受 committed review；无新变更时返回空清单（`files: []`, `slices: []`, `coverage.total === 0`），不做 clean 回退，
 *   并把上次未解决（非 rejected_false_positive）的 finding 与仍 open 的继承 finding 继承到 `inheritedFindings`；
 * - binary 文件直接记 `coverageStatus: "skipped", skipReason: "binary"`，绝不进入 AST 或切片；
 * - git submodule / 嵌套仓（gitlink）同样直接记 `coverageStatus: "skipped", skipReason: "gitlink"`（`isBinary: false`, `lineCount: 0`），绝不尝试把目录当普通文件读取。
 */
export async function buildInventory(params: InventoryParams): Promise<InventoryDetails> {
  if (!params || typeof params !== "object") throw new Error("buildInventory 入参不能为空");
  if (!REVIEW_MODES.includes(params.mode)) throw new Error(`mode 非法: ${String(params.mode)}（仅允许 ${REVIEW_MODES.join(" / ")}）`);
  const effort: EffortLevel = params.effort ?? "medium";
  if (!EFFORT_LEVELS.includes(effort)) throw new Error(`effort 非法: ${String(effort)}（仅允许 ${EFFORT_LEVELS.join(" / ")}）`);
  const maxSliceTokens = clampMaxSliceTokens(params.maxSliceTokens);
  const repoPath = canonicalRepoRoot(params.repoPath);
  const relatedRepos = normalizeRelatedRepos(params.relatedRepos, repoPath);
  const listOptions: ListOptions = { includePaths: params.includePaths, excludeGlobs: params.excludeGlobs };

  let sinceCommit: string | undefined;
  let previous: LedgerState | undefined;
  if (params.sinceReviewId !== undefined) {
    previous = loadLedger(assertValidReviewId(params.sinceReviewId));
    if (previous.isWorkingTree) {
      throw new Error(
        `sinceReviewId 指向的是 dirty（工作区）审查 ${previous.reviewId}：增量复审仅支持已提交的审查，请先提交变更或发起新审查（旧 reviewId 作废）`,
      );
    }
    if (previous.repoPath !== repoPath) {
      throw new Error(`sinceReviewId ${previous.reviewId} 所属仓库 ${previous.repoPath} 与 repoPath ${repoPath} 不一致`);
    }
    sinceCommit = previous.headCommit;
  }

  const reviewId = newReviewId();
  const inherited = previous ? inheritFindings(previous, reviewId) : [];
  const astRuntimeStatus = await getAstRuntimeStatus();
  const refs = resolveGitRefs(repoPath, { base: params.base, head: params.head, sinceCommit });
  const partBudget = maxSliceTokens - HEADING_TOKEN_RESERVE;

  const prepared: PreparedFile[] = [];
  const repoSnapshots: Record<string, SnapshotFileMeta> = {};
  const collected = collectEntries(repoPath, refs, params.mode, listOptions);
  for (const entry of collected.entries) {
    if (entry.isGitlink) {
      prepared.push(prepareGitlink(repoPath, entry, astRuntimeStatus));
      continue;
    }
    const contents = loadFileContents(repoPath, refs, entry);
    const file = await prepareFile(repoPath, refs, entry, contents, astRuntimeStatus);
    if (!file.isBinary) {
      if (refs.isWorkingTree) {
        // dirty review：新旧内容均落只读快照，readSlice / ledger 校验一律对照快照
        repoSnapshots[canonicalFileKey(file.plan.fileRef)] = saveSnapshotFile(reviewId, file.plan.fileRef, file.content ?? "");
        if (file.plan.oldFileRef && contents.oldContent !== null) {
          repoSnapshots[canonicalFileKey(file.plan.oldFileRef)] = saveSnapshotFile(reviewId, file.plan.oldFileRef, contents.oldContent);
        }
      }
      file.atoms = buildAtoms(file);
      file.plan.parts = buildParts(file, partBudget, maxSliceTokens);
    }
    prepared.push(file);
  }

  const textFiles = prepared.filter((file) => !file.isBinary && !file.isGitlink);
  const slices = packSlices(textFiles, maxSliceTokens);

  const files: InventoryFileDetails[] = prepared.map((file) => ({
    fileRef: file.plan.fileRef,
    ...(file.plan.oldFileRef ? { oldFileRef: file.plan.oldFileRef, oldPath: file.plan.oldFileRef.path } : {}),
    status: file.entry.status,
    addedLines: file.entry.addedLines,
    deletedLines: file.entry.deletedLines,
    isBinary: file.isBinary,
    ...(file.isGitlink ? { isGitlink: true } : {}),
    lineCount: file.plan.lineCount,
    ...(file.plan.sha256 ? { sha256: file.plan.sha256 } : {}),
    astMode: file.plan.astMode,
    ...(file.plan.fallbackReason ? { fallbackReason: file.plan.fallbackReason } : {}),
    riskTags: file.riskTags,
    changedSymbols: file.changedSymbols,
    symbolCount: file.symbolCount,
    partIds: file.isBinary || file.isGitlink ? [file.plan.fileRef.path] : file.plan.parts.map((part) => part.partId),
    coverageStatus: file.isBinary || file.isGitlink ? "skipped" : "pending",
    ...(file.isBinary ? { skipReason: "binary" } : file.isGitlink ? { skipReason: "gitlink" } : {}),
    signatureChanged: file.changedSymbols.some((symbol) => symbol.signatureChanged),
  }));

  const coverage: CoverageEntry[] = [];
  for (const file of prepared) {
    if (file.isBinary) {
      coverage.push({ target: file.plan.fileRef.path, repo: file.plan.fileRef.repo, kind: "file", status: "skipped", reason: "binary" });
      continue;
    }
    if (file.isGitlink) {
      coverage.push({ target: file.plan.fileRef.path, repo: file.plan.fileRef.repo, kind: "file", status: "skipped", reason: "gitlink" });
      continue;
    }
    for (const part of file.plan.parts) coverage.push({ target: part.partId, repo: file.plan.fileRef.repo, kind: "part", status: "pending" });
  }

  // 规则解析：复用上面已加载的内容（committed 为 headCommit blob、dirty 为建账时刻的磁盘内容），deleted 跳过，绝不额外读取
  const ruleGroups: RuleGroup[] = [];
  const fileToRuleGroupId: Record<string, string> = {};
  const warnings: string[] = [];
  if (params.includeRules !== false) {
    const targets: RuleTargetFile[] = textFiles
      .filter((file) => file.entry.status !== "deleted" && file.content !== null)
      .map((file) => ({
        repo: repoPath,
        path: file.plan.fileRef.path,
        contentHead: (file.content as string).slice(0, RULE_SNIFF_HEAD_CHARS),
        status: file.entry.status,
      }));
    if (targets.length > 0) {
      const resolved = resolveRulesForFiles(targets, {
        repoPath,
        ...(relatedRepos.length > 0 ? { relatedRepos } : {}),
        ...(params.ruleConfigPath !== undefined ? { ruleConfigPath: params.ruleConfigPath } : {}),
      });
      ruleGroups.push(...resolved.ruleGroups);
      warnings.push(...resolved.warnings);
      for (const [path, id] of Object.entries(resolved.fileToRuleGroupId)) fileToRuleGroupId[canonicalFileKey({ repo: repoPath, path })] = id;
    }
  }

  // 大变更语义亲和分组：仅分组器给出结果时附带到 inventory
  const recommendedGroups: ReviewFileGroup[] = buildSemanticGroups(
    textFiles.map((file) => ({
      key: canonicalFileKey(file.plan.fileRef),
      repo: file.plan.fileRef.repo,
      path: file.plan.fileRef.path,
      sliceIds: [...new Set(file.plan.parts.map((part) => part.sliceId))],
      estimatedTokens: file.plan.parts.reduce((sum, part) => sum + part.tokens, 0),
      changedSymbols: file.changedSymbols.map((symbol) => symbol.name),
    })),
  );

  const plan: SlicePlan = {
    schemaVersion: PLAN_SCHEMA_VERSION,
    reviewId,
    repoPath,
    maxSliceTokens,
    files: textFiles.map((file) => file.plan),
    ruleGroups,
    fileToRuleGroupId,
  };
  const totalChangedLines = textFiles.reduce((sum, file) => sum + file.entry.addedLines + file.entry.deletedLines, 0);
  // autoContracted 以核心源码（非测试 / 非文档）口径判定：大量测试 / 文档改动不应阻止小变更收缩
  const coreFiles = textFiles.filter((file) => isCoreSourceFilePath(file.plan.fileRef.path));
  const coreChangedLines = coreFiles.reduce((sum, file) => sum + file.entry.addedLines + file.entry.deletedLines, 0);
  const coreChangedFileCount = coreFiles.length;
  const sinceReviewId = params.sinceReviewId;

  savePlan(plan);
  let state: LedgerState;
  try {
    state = createLedger({
      reviewId,
      mode: params.mode,
      effort,
      repoPath,
      relatedRepos,
      baseRef: refs.baseRef,
      headCommit: refs.headCommit,
      isWorkingTree: refs.isWorkingTree,
      ...(sinceReviewId !== undefined ? { sinceReviewId } : {}),
      maxSliceTokens,
      repoHeadCommits: recordRepoHeadCommits(repoPath, refs, relatedRepos),
      repoSnapshots,
      files,
      slices,
      coverage,
      inheritedFindings: inherited,
    });
  } catch (error) {
    rmSync(planPath(reviewId), { force: true });
    throw error;
  }

  return {
    reviewId,
    mode: params.mode,
    effort,
    repoPath,
    relatedRepos,
    baseRef: refs.baseRef,
    headCommit: refs.headCommit,
    isWorkingTree: refs.isWorkingTree,
    ...(sinceReviewId !== undefined ? { sinceReviewId } : {}),
    maxSliceTokens,
    astRuntimeStatus,
    ruleGroups,
    excludedFiles: collected.excluded.slice(0, MAX_EXCLUDED_FILES_IN_RESPONSE),
    excludedTotal: collected.excluded.length,
    ...(recommendedGroups.length > 0 ? { recommendedGroups } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
    contextFiles: discoverContextFiles([repoPath, ...relatedRepos.filter((repo) => isCleanOrNonGit(repo))]),
    files,
    slices,
    coverage: summarizeCoverage(state.coverage),
    ...(inherited.length > 0 ? { inheritedFindings: inherited } : {}),
    recommendedStrategy: planRecommendedStrategy({
      mode: params.mode,
      effort,
      reviewId,
      totalChangedLines,
      changedFileCount: textFiles.length,
      coreChangedLines,
      coreChangedFileCount,
    }),
    totalChangedLines,
    coreChangedLines,
    coreChangedFileCount,
    totalEstimatedTokens: slices.reduce((sum, slice) => sum + slice.estimatedTokens, 0),
  };
}

// ---------------------------------------------------------------------------
// readSlice
// ---------------------------------------------------------------------------

interface RenderOptions {
  format: SliceFormat;
  native: boolean;
  includeFullFileIfSmall: boolean;
  budget: number;
}

/** dirty 读只读快照、committed 读登记 blob（deleted 为 baseRef），并对照 plan 记录的 SHA-256 防漂移。 */
function readPlanContent(state: LedgerState, file: PlanFile, cache: Map<string, string>): string {
  const key = canonicalFileKey(file.fileRef);
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  let content: string | null;
  if (state.isWorkingTree) {
    content = readSnapshotFile(state.reviewId, file.fileRef);
  } else {
    const ref = file.coordinateSpace === "old" ? state.baseRef : (state.repoHeadCommits[file.fileRef.repo] ?? state.headCommit);
    content = readFileAtRef(file.fileRef.repo, file.fileRef.path, ref)?.toString("utf8") ?? null;
  }
  if (content === null) {
    throw new Error(`无法读取切片内容: ${key}（${state.isWorkingTree ? "只读快照缺失" : "git blob 缺失"}），请重新执行 code_review_inventory`);
  }
  const digest = sha256Hex(content);
  if (file.sha256 && digest !== file.sha256) {
    throw new Error(`切片内容哈希不一致（${digest.slice(0, 8)} ≠ ${file.sha256.slice(0, 8)}）: ${key}，审查基准已漂移，请重新执行 code_review_inventory`);
  }
  cache.set(key, content);
  return content;
}

function clipRanges(ranges: readonly ExpandedRange[], startLine: number, endLine: number): ExpandedRange[] {
  return ranges
    .filter((range) => intersects(range.startLine, range.endLine, startLine, endLine))
    .map((range) => ({ ...range, startLine: Math.max(range.startLine, startLine), endLine: Math.min(range.endLine, endLine) }));
}

async function renderItem(state: LedgerState, file: PlanFile, part: PlanPart, options: RenderOptions, cache: Map<string, string>): Promise<SliceItem> {
  const content = readPlanContent(state, file, cache);
  const lines = splitLines(content);
  const width = gutterWidth(file.lineCount);
  const atoms: Atom[] = [];
  let astMode = file.astMode;
  let fallbackReason = file.fallbackReason;

  if (options.native) {
    const replaceWholeFile = file.wholeFile && !options.includeFullFileIfSmall && file.ranges.length > 0;
    for (const block of part.blocks) {
      if (block.kind === "heading") continue;
      if (block.kind === "source") {
        if (replaceWholeFile) continue;
        atoms.push(sourceAtom(lines, block.startLine, block.endLine, width, block.signature, block.truncated));
      } else {
        atoms.push(textAtom(block.kind, block.startLine, block.endLine, block.text ?? "", block.signature));
      }
    }
    if (replaceWholeFile) {
      for (const range of clipRanges(file.ranges, part.startLine, part.endLine)) {
        atoms.push(sourceAtom(lines, range.startLine, range.endLine, width, range.signature, range.truncated));
      }
    }
  } else if (options.format === "skeleton") {
    const extracted = await extractSymbols(file.fileRef.path, content);
    astMode = extracted.astMode;
    fallbackReason = extracted.fallbackReason;
    const symbols = extracted.symbols.filter((symbol) => intersects(symbol.startLine, symbol.endLine, part.startLine, part.endLine));
    if (symbols.length === 0) atoms.push(textAtom("note", part.startLine, part.endLine, `无可提取的符号（${fallbackReason ?? `astMode=${astMode}`}）`));
    for (const symbol of symbols) atoms.push(textAtom("skeleton", symbol.startLine, symbol.endLine, `L${symbol.startLine}-L${symbol.endLine} ${symbol.signature}`));
  } else {
    atoms.push(sourceAtom(lines, part.startLine, part.endLine, width));
  }

  const chunks = atoms.flatMap((atom) => chunkAtom(atom, options.budget));
  const blocks: SliceBlock[] = [
    { kind: "heading", startLine: part.startLine, endLine: part.endLine, content: headingText(file, part.partId, part.startLine, part.endLine) },
    ...chunks.map((atom) => ({
      kind: atom.kind,
      startLine: atom.startLine,
      endLine: atom.endLine,
      content: atom.text,
      ...(atom.truncated ? { truncated: true } : {}),
      ...(atom.signature !== undefined ? { signature: atom.signature } : {}),
    })),
  ];
  return {
    fileRef: file.fileRef,
    ...(file.oldFileRef ? { oldFileRef: file.oldFileRef } : {}),
    partId: part.partId,
    coordinateSpace: file.coordinateSpace,
    status: file.status,
    astMode,
    ...(fallbackReason ? { fallbackReason } : {}),
    lineCount: file.lineCount,
    truncated: blocks.some((block) => block.truncated),
    blocks,
  };
}

/** 返回前的 token 上限保护：按顺序累计，超出预算的块按行截断并标 truncated，其后块全部丢弃。 */
function applyTokenCap(items: SliceItem[], budget: number): { items: SliceItem[]; truncated: boolean } {
  let used = 0;
  let truncated = false;
  let exhausted = false;
  const output = items.map((item) => {
    const blocks: SliceBlock[] = [];
    for (const block of item.blocks) {
      if (exhausted) {
        truncated = true;
        continue;
      }
      const tokens = estimateTokens(block.content);
      if (used + tokens <= budget) {
        blocks.push(block);
        used += tokens;
        continue;
      }
      const lines = block.content.split("\n");
      const room = budget - used;
      let low = 0;
      let high = lines.length;
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        if (estimateTokens(lines.slice(0, mid).join("\n")) <= room) low = mid;
        else high = mid - 1;
      }
      if (low > 0) {
        const content = lines.slice(0, low).join("\n");
        blocks.push({ ...block, content, truncated: true });
        used += estimateTokens(content);
      }
      truncated = true;
      exhausted = true;
    }
    return { ...item, blocks, truncated: item.truncated || blocks.length < item.blocks.length || blocks.some((block) => block.truncated) };
  });
  return { items: output, truncated };
}

/** 批量读取（sliceIds）的默认总预算：两个单切片预算、切片上限与宿主截断安全线三者取小。 */
export function defaultBatchSliceBudget(maxSliceTokens: number): number {
  return Math.min(MAX_SLICE_TOKENS, maxSliceTokens * 2, MAX_BATCH_SLICE_TOKENS);
}

interface SliceContext {
  state: LedgerState;
  planFiles: Map<string, PlanFile>;
  cache: Map<string, string>;
  plan: SlicePlan;
}

function loadSliceContext(reviewId: string): SliceContext {
  const state = loadLedger(reviewId);
  const plan = loadPlan(reviewId);
  return { state, planFiles: new Map(plan.files.map((file) => [canonicalFileKey(file.fileRef), file])), cache: new Map<string, string>(), plan };
}

/**
 * 按本次返回切片涉及的文件，经 `plan.fileToRuleGroupId` 提取相交的去重规则组（保持 plan 中的优先顺序），
 * 并施加响应级总字符上限 MAX_SLICE_RULE_CHARS：放不下的组按剩余预算截断文本并标 `truncated: true` / `originalChars`，预算耗尽后的组整体省略。
 * 返回副本，不修改 plan 中的组。
 */
export function collectSliceRuleGroups(plan: Pick<SlicePlan, "ruleGroups" | "fileToRuleGroupId">, fileRefs: readonly FileRef[]): RuleGroup[] {
  const wanted = new Set<string>();
  for (const ref of fileRefs) {
    const id = plan.fileToRuleGroupId[canonicalFileKey(ref)];
    if (id !== undefined) wanted.add(id);
  }
  if (wanted.size === 0) return [];
  const out: RuleGroup[] = [];
  let used = 0;
  for (const group of plan.ruleGroups) {
    if (!wanted.has(group.id)) continue;
    if (used >= MAX_SLICE_RULE_CHARS) break;
    if (group.charCount <= MAX_SLICE_RULE_CHARS - used) {
      out.push({ ...group });
      used += group.charCount;
      continue;
    }
    const text = group.text.slice(0, MAX_SLICE_RULE_CHARS - used);
    out.push({ ...group, text, charCount: text.length, truncated: true, originalChars: group.originalChars ?? group.charCount });
    used += text.length;
    break;
  }
  return out;
}

function resolveRequestedSlice(state: LedgerState, sliceId: string): SliceSummary {
  const summary = state.slices.find((slice) => slice.sliceId === sliceId);
  if (!summary) throw new Error(`sliceId 不存在: ${sliceId}（review ${state.reviewId} 共 ${state.slices.length} 个切片）`);
  return summary;
}

function assertSliceFormat(requested: SliceFormat | undefined): SliceFormat {
  const asked = requested ?? "diff_ast";
  if (!SLICE_FORMATS.includes(asked)) throw new Error(`format 非法: ${String(requested)}（仅允许 ${SLICE_FORMATS.join(" / ")}）`);
  return asked;
}

/** 渲染单个切片（按 seed 重排 + 单切片预算封顶），供单读与批量读共用。 */
async function renderSingleSlice(
  context: SliceContext,
  summary: SliceSummary,
  seed: number,
  includeFullFileIfSmall: boolean,
  requested: SliceFormat | undefined,
): Promise<SliceResultWithRules> {
  const { state, planFiles, cache } = context;
  const asked = assertSliceFormat(requested);
  const format: SliceFormat = asked === "diff_ast" ? summary.format : asked;
  const options: RenderOptions = { format, native: format === summary.format, includeFullFileIfSmall, budget: state.maxSliceTokens };
  const items: SliceItem[] = [];
  for (const partRef of summary.parts) {
    const file = planFiles.get(canonicalFileKey(partRef.fileRef));
    const part = file?.parts.find((candidate) => candidate.partId === partRef.partId);
    if (!file || !part) throw new Error(`切片计划缺少 ${canonicalFileKey(partRef.fileRef)} ${partRef.partId}，请重新执行 code_review_inventory`);
    items.push(await renderItem(state, file, part, options, cache));
  }
  const capped = applyTokenCap(deterministicShuffle(items, seed), state.maxSliceTokens);
  return {
    reviewId: state.reviewId,
    sliceId: summary.sliceId,
    format,
    shuffleSeed: seed,
    estimatedTokens: sumSliceTokens(capped.items),
    truncated: capped.truncated,
    items: capped.items,
    coverageTargets: [summary.sliceId, ...summary.parts.map((part) => part.partId)],
  };
}

/** 为渲染完成的切片附带相交规则组（仅实际返回了条目的文件参与；无相交规则时不加字段）。 */
function attachSliceRuleGroups(context: SliceContext, slice: SliceResultWithRules): SliceResultWithRules {
  const ruleGroups = collectSliceRuleGroups(context.plan, slice.items.map((item) => item.fileRef));
  if (ruleGroups.length === 0) return slice;
  // 附加的规则文本同样是模型要读的输出：计入估算 token，使批量读的预算判断覆盖规则开销
  return { ...slice, ruleGroups, estimatedTokens: slice.estimatedTokens + ruleGroupsTokens(ruleGroups) };
}

/** 规则组的估算 token（组头 + 规则正文），口径与 renderRuleGroupsMarkdown 投递的内容一致。 */
function ruleGroupsTokens(ruleGroups: readonly RuleGroup[]): number {
  return estimateTokens(ruleGroups.map((g) => `### ${g.id} source: ${g.source} pattern: ${g.pattern}\n${g.text}`).join("\n\n"));
}

function sumSliceTokens(items: readonly SliceItem[]): number {
  return items.reduce((sum, item) => sum + item.blocks.reduce((inner, block) => inner + estimateTokens(block.content), 0), 0);
}

function assertNoSliceIdConflict(params: ReadSliceParams): void {
  if (params.sliceId !== undefined && params.sliceIds !== undefined) throw new Error("sliceId 与 sliceIds 只能提供一个");
}

/**
 * 读取切片：按 shuffleSeed 确定性重排条目并渲染内容（dirty 读快照、committed 读登记 blob）。
 * `format` 缺省为切片原生格式；显式 "skeleton" / "full" 在各 part 的行范围内覆盖渲染。
 * 单切片路径与批量路径（sliceIds）互斥：同时提供报错。
 */
export async function readSlice(params: ReadSliceParams): Promise<SliceResultWithRules> {
  if (!params || typeof params !== "object") throw new Error("readSlice 入参不能为空");
  const reviewId = assertValidReviewId(params.reviewId);
  assertNoSliceIdConflict(params);
  if (typeof params.sliceId !== "string" || params.sliceId.trim() === "") throw new Error("sliceId 不能为空（或改用 sliceIds 批量读取）");
  assertSliceFormat(params.format);
  const includeFullFileIfSmall = params.includeFullFileIfSmall !== false;
  const context = loadSliceContext(reviewId);
  const summary = resolveRequestedSlice(context.state, params.sliceId);
  const seed = assertShuffleSeed(params.shuffleSeed ?? deriveShuffleSeeds(reviewId, 1)[0]);
  return attachSliceRuleGroups(context, await renderSingleSlice(context, summary, seed, includeFullFileIfSmall, params.format));
}

/**
 * 批量读取多个切片：一次调用取回 `sliceIds`（1..MAX_BATCH_SLICE_IDS，去重保序）对应的全部切片，各切片按 shuffleSeed 重排与单切片预算渲染，
 * 再在拼接后的总输出上施加 `maxTokens` 预算保护（缺省 defaultBatchSliceBudget），超出部分按顺序截断 / 省略并标记 truncated，
 * 避免一次返回体过大重新触发宿主截断。任一 sliceId 不存在时整体报错，不输出半份结果。
 */
export async function readSlices(params: ReadSliceParams): Promise<BatchSliceResultWithRules> {
  if (!params || typeof params !== "object") throw new Error("readSlices 入参不能为空");
  const reviewId = assertValidReviewId(params.reviewId);
  assertNoSliceIdConflict(params);
  const ids = params.sliceIds;
  if (ids === undefined || !Array.isArray(ids) || ids.length < 1 || ids.length > MAX_BATCH_SLICE_IDS) {
    throw new Error(`sliceIds 必须为 1..${MAX_BATCH_SLICE_IDS} 个 sliceId 的非空数组（实际 ${Array.isArray(ids) ? ids.length : typeof ids}）`);
  }
  for (const sliceId of ids) {
    if (typeof sliceId !== "string" || sliceId.trim() === "") throw new Error("sliceIds 含空 sliceId");
  }
  assertSliceFormat(params.format);
  const includeFullFileIfSmall = params.includeFullFileIfSmall !== false;
  const context = loadSliceContext(reviewId);
  const maxTokens = params.maxTokens ?? defaultBatchSliceBudget(context.state.maxSliceTokens);
  if (!Number.isInteger(maxTokens) || maxTokens < MIN_SLICE_TOKENS || maxTokens > MAX_SLICE_TOKENS) {
    throw new Error(`maxTokens 必须是 ${MIN_SLICE_TOKENS}-${MAX_SLICE_TOKENS} 的整数: ${String(params.maxTokens)}`);
  }
  const seed = assertShuffleSeed(params.shuffleSeed ?? deriveShuffleSeeds(reviewId, 1)[0]);
  const sliceIds = [...new Set(ids as string[])];
  const summaries = sliceIds.map((sliceId) => resolveRequestedSlice(context.state, sliceId));
  const slices: SliceResultWithRules[] = [];
  for (const summary of summaries) {
    slices.push(attachSliceRuleGroups(context, await renderSingleSlice(context, summary, seed, includeFullFileIfSmall, params.format)));
  }
  const uncapped = slices.reduce((sum, slice) => sum + slice.estimatedTokens, 0);
  if (uncapped <= maxTokens) return { reviewId, sliceIds, shuffleSeed: seed, estimatedTokens: uncapped, truncated: false, maxTokens, slices };

  // 总预算保护：把各切片的条目按顺序拼接后统一封顶；被截 / 被省略的块不回传，对应切片标记 truncated
  const capped = applyTokenCap(slices.flatMap((slice) => slice.items), maxTokens);
  // applyTokenCap 与拼接顺序一一对应：按各切片条目数切回，丢弃预算耗尽后的空条目
  let cursor = 0;
  const cappedSlices = slices.map((slice) => {
    const items = capped.items.slice(cursor, cursor + slice.items.length).filter((item) => item.blocks.length > 0);
    cursor += slice.items.length;
    const ruleGroups = slice.ruleGroups ? collectSliceRuleGroups(context.plan, items.map((item) => item.fileRef)) : undefined;
    return {
      ...slice,
      items,
      estimatedTokens: sumSliceTokens(items) + ruleGroupsTokens(ruleGroups ?? []),
      truncated: slice.truncated || items.length < slice.items.length || items.some((item) => item.truncated),
      // 条目被总预算省略后，只按仍返回的文件重新收集规则组
      ...(ruleGroups && ruleGroups.length > 0 ? { ruleGroups } : {}),
    };
  });
  return {
    reviewId,
    sliceIds,
    shuffleSeed: seed,
    estimatedTokens: cappedSlices.reduce((sum, slice) => sum + slice.estimatedTokens, 0),
    truncated: true,
    maxTokens,
    slices: cappedSlices,
  };
}
