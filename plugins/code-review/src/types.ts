/**
 * `plugins/code-review/src/types.ts` — 跨模块唯一类型所有者（Task 1）。
 *
 * 职责：
 * - 导出全部跨模块共享的字面量联合、枚举值元组、常量与数据结构（Task 2–7 一律从这里导入，不得各自重复定义）；
 * - 提供与运行环境 / 文件身份相关的纯函数：Node 版本下限校验、token 估算、`FileRef` 规范化与路径边界校验、
 *   partId 构造、审查策略推导；
 * - 自带 `runTypesSelfCheck()`：直接执行 `node src/types.ts` 时对关键纯函数做静态导入与断言检查。
 *
 * 约束：
 * - 仅使用 Node >= 22.18.0 可直接剥离的 erasable TypeScript 语法（禁止 enum / parameter properties / namespace）；
 * - 只依赖 `node:*` 内建模块，保证被复制到无 node_modules 的目录后仍可导入（Task 2 的降级测试依赖这一点）；
 * - `FileRef.repo` 一律为 `realpathSync` 规范化后的绝对路径（macOS 上 /tmp → /private/tmp、/var → /private/var），
 *   调用方传入的 repoPath / relatedRepos / repo 必须先经 `canonicalRepoRoot()` 归一。
 */

import { strict as assert } from "node:assert";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------------------
// 字面量联合（Literal unions）
// ---------------------------------------------------------------------------

/** 审查模式：diff（增量差异审查）/ audit（全量模块审计叠加层）。 */
export type ReviewMode = "diff" | "audit";
/** Effort 四档：决定并行检测路数、深挖上限与是否强制 blast_radius。 */
export type EffortLevel = "low" | "medium" | "high" | "max";
/** AST 处理方式：wasm（tree-sitter 真实解析）/ fallback（按文本行号兜底）。 */
export type AstMode = "wasm" | "fallback";
/** 降级原因；仅 missing_runtime / load_error 附带 setupHint。 */
/**
 * AST 降级原因：
 * - `missing_runtime`：web-tree-sitter / 语法 wasm 未安装（附 setupHint 指引 setup.sh）；
 * - `unsupported_language`：文件类型不在语言映射内（描述性 / 数据 / 纯配置语言，如 .md / .yaml / .json / .html）；锁版的 web-tree-sitter@0.27.3 + tree-sitter-wasm@2.0.5 已无已知不兼容语法；
 * - `load_error`：运行时 / 语法 wasm 加载阶段失败（附 setupHint 指引 setup.sh --force）；
 * - `traversal_error`：语法已加载，但 parser.parse 或树遍历 / 规则执行阶段抛错，属插件缺陷或语法运行时不兼容，不引导重装依赖。
 */
export type FallbackReason = "missing_runtime" | "unsupported_language" | "load_error" | "traversal_error";
/** readSlice 输出格式：diff_ast（diff hunk 扩展到完整 AST 节点）/ skeleton（签名级摘要）/ full（整文件）。 */
export type SliceFormat = "diff_ast" | "skeleton" | "full";
/** 文件在本次审查范围内的变更类型。 */
export type FileChangeStatus = "added" | "modified" | "deleted" | "renamed" | "untracked";
/** 行号坐标空间：new = head / 工作区内容；old = baseRef 下的旧 blob（deleted 文件）。 */
export type CoordinateSpace = "new" | "old";
export type SymbolKind = "function" | "method" | "class" | "interface" | "struct" | "enum" | "type_alias" | "constant";
export type SymbolChange = "added" | "deleted" | "modified";
/** 风险标签；signature_change 为 blast_radius 必跑信号。 */
export type RiskTag = "signature_change" | "new_file" | "deleted_file" | "renamed" | "binary" | "large_change";
export type SliceBlockKind = "heading" | "diff" | "source" | "skeleton" | "note";
/** 三透镜：REACHABILITY（可达性）/ IMPACT（影响）/ DEFENSES（防御）。 */
export type VoteLens = "REACHABILITY" | "IMPACT" | "DEFENSES";
export type VoteVerdict = "TRUE_POSITIVE" | "FALSE_POSITIVE";
/** 由低到高排序：info < low < medium < high < critical（顺序见 FINDING_SEVERITIES）。 */
export type FindingSeverity = "info" | "low" | "medium" | "high" | "critical";
/**
 * 结论置信度。规则状态机产出：3/3 TRUE_POSITIVE → high；2/3 或 2/2 → medium；
 * totalVotes <= 1 → unverified；low 预留给 rejected_false_positive 等弱证据场景。
 */
export type ConfidenceLevel = "high" | "medium" | "low" | "unverified";
export type VerificationStatus = "unverified" | "verified" | "rejected_false_positive";
export type CoverageStatus = "pending" | "scanned" | "skipped";
/** 覆盖率条目粒度：slice（整个切片）/ part（分片 partId 或单文件）/ file（整文件路径）。 */
export type CoverageTargetKind = "slice" | "part" | "file";
/** 继承 finding 的状态：open（继承后未处理）/ resolved / still_present / dismissed。 */
export type InheritedStatus = "open" | "resolved" | "still_present" | "dismissed";
/** markResolvedInherited 可写入的状态（不含 open）。 */
export type InheritedResolutionStatus = "resolved" | "still_present" | "dismissed";
/** code_review_ledger 的六个 action（`record_vote` 保留给补票 / 覆盖同 lens，`record_votes` 为批量投票，`get_findings` 为 Verifier 增量查账）。 */
export type LedgerAction = "mark_coverage" | "submit_candidates" | "record_vote" | "record_votes" | "render_report" | "get_findings";

// ---------------------------------------------------------------------------
// 枚举值元组（供 MCP inputSchema.enum 与运行时校验复用，顺序即展示顺序）
// ---------------------------------------------------------------------------

export const REVIEW_MODES: readonly ReviewMode[] = ["diff", "audit"];
export const EFFORT_LEVELS: readonly EffortLevel[] = ["low", "medium", "high", "max"];
export const FALLBACK_REASONS: readonly FallbackReason[] = ["missing_runtime", "unsupported_language", "load_error", "traversal_error"];
export const SLICE_FORMATS: readonly SliceFormat[] = ["diff_ast", "skeleton", "full"];
export const FILE_CHANGE_STATUSES: readonly FileChangeStatus[] = ["added", "modified", "deleted", "renamed", "untracked"];
export const VOTE_LENSES: readonly VoteLens[] = ["REACHABILITY", "IMPACT", "DEFENSES"];
export const VOTE_VERDICTS: readonly VoteVerdict[] = ["TRUE_POSITIVE", "FALSE_POSITIVE"];
export const FINDING_SEVERITIES: readonly FindingSeverity[] = ["info", "low", "medium", "high", "critical"];
export const VERIFICATION_STATUSES: readonly VerificationStatus[] = ["unverified", "verified", "rejected_false_positive"];
// get_findings 必须位于末尾：既有测试以 /mark_coverage \/ submit_candidates \/ ... \/ render_report/ 匹配 enum 报错文案
export const LEDGER_ACTIONS: readonly LedgerAction[] = ["mark_coverage", "submit_candidates", "record_vote", "record_votes", "render_report", "get_findings"];
export const INHERITED_RESOLUTION_STATUSES: readonly InheritedResolutionStatus[] = ["resolved", "still_present", "dismissed"];

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

/** Node 版本下限：22.18.0 起默认启用 type stripping（与 package.json engines.node、scripts/setup.sh 保持一致）。 */
export const MIN_NODE_VERSION: readonly [number, number, number] = [22, 18, 0];
/** git 空树哈希（`git hash-object -t tree /dev/null`），无提交的仓库与"全部为新增"场景的 diff 基准。 */
export const EMPTY_TREE_HASH = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
export const MIN_SLICE_TOKENS = 4000;
/** 默认切片 token 预算：兼顾单次阅读窗口与宿主返回体截断风险（真实台账中 18000 曾触发 MCP 响应被宿主裁剪）。 */
export const DEFAULT_SLICE_TOKENS = 9000;
export const MAX_SLICE_TOKENS = 48000;
/** 单文件最多拆分出的 partId 数：封顶后末尾 part 附 note 提示剩余行范围可按需 read_file（避免 60 个 part 与 MB 级 plan.json）。 */
export const MAX_PARTS_PER_FILE = 16;
/** diff hunk 扩展为完整 AST 节点时的单块行数上限（超出则以 hunk 为中心截断并标注 truncated）。 */
export const DEFAULT_MAX_LINES_PER_HUNK = 200;
/** filterReferencesWithAst 默认上下文行数。 */
export const DEFAULT_CONTEXT_LINES = 3;
export const MIN_MATCHES_PER_SYMBOL = 1;
export const DEFAULT_MAX_MATCHES_PER_SYMBOL = 20;
export const MAX_MATCHES_PER_SYMBOL = 50;
/** 影响面分析中每个符号在每个文件内最多保留的典型调用点数（剩余计入 omittedCallersCount）。 */
export const DEFAULT_MAX_MATCHES_PER_FILE = 5;
/** 影响面分析全部 callers 的总输出 token 预算：超限时按剩余符号数公平分配并截断，顶层标记 truncatedOutput。 */
export const DEFAULT_BLAST_RADIUS_MAX_TOKENS = 8000;
/** 影响面 omittedByFile 省略分布每个符号最多列出的文件数（其余折叠进 omittedFilesOverflowCount / omittedFilesOverflowCallers）。 */
export const MAX_OMITTED_FILES_PER_SYMBOL = 20;

/** 单文件快照读取上限（8 MiB）；`statSync` 阶段预检，超限记入 `too_large`，不触发全量读取。 */
export const MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024;
/** 候选 finding / 投票携带的 `existingCode` 字符上限。 */
export const MAX_EXISTING_CODE_CHARS = 2000;
/** 候选 finding 携带的 `suggestionCode` 字符上限。 */
export const MAX_SUGGESTION_CODE_CHARS = 4000;

/** 规则来源四层，索引即优先级：custom > project > global > system。 */
export const RULE_SOURCES = ["custom", "project", "global", "system"] as const;
export type RuleSource = (typeof RULE_SOURCES)[number];

/** 按规则聚合的文件组（inventory 摘要与 slice 按相交文件投递）。 */
export interface RuleGroup {
  id: string;
  source: RuleSource;
  pattern: string;
  ruleFile?: string;
  text: string;
  files: string[];
  fileCount: number;
  charCount: number;
  truncated?: boolean;
  originalChars?: number;
}

/** 文件被排除的封闭原因词表；`secret_exclude` 与 `provider_directory` 在 diff / audit 双模式均不可绕过。 */
export const EXCLUDE_REASONS = [
  "user_exclude",
  "default_path",
  "provider_directory",
  "secret_exclude",
  "binary",
  "too_large",
  "snapshot_size_limit",
] as const;
export type ExcludeReason = (typeof EXCLUDE_REASONS)[number];

export interface ExcludedFileEntry {
  repo: string;
  path: string;
  reason: ExcludeReason;
}

/** 大变更语义亲和分组的封闭原因词表。 */
export const AFFINITY_REASONS = ["header_source", "test_source", "i18n_variant", "shared_symbol", "same_directory"] as const;
export type AffinityReason = (typeof AFFINITY_REASONS)[number];

export interface ReviewFileGroup {
  groupId: string;
  files: string[];
  sliceIds: string[];
  estimatedTokens: number;
  affinityReasons: AffinityReason[];
}

/** 基于 `existingCode` 的确定性行号校准结果（仅唯一命中时生效）。 */
export interface RelocationMeta {
  originalLine: number;
  resolvedLine: number;
  resolvedEndLine?: number;
  strategy: "window" | "file_unique";
}

/** 影响面 snippet（与 Markdown 签名行）的单行字符上限：超出截断并加 …[truncated]，杜绝 minified 单行撑爆响应。 */
export const MAX_BLAST_SNIPPET_LINE_CHARS = 500;
/** diff 模式小变更阈值：核心源码（非测试 / 非文档 / 非二进制）变更 < SMALL_DIFF_LINES 行且 <= SMALL_DIFF_FILES 个文件时自动收缩为单路。 */
export const SMALL_DIFF_LINES = 200;
export const SMALL_DIFF_FILES = 4;
/** 无核心源码变更（纯测试 / 文档 / 配置）时，非二进制文件数不超过该值同样收缩为单路。 */
export const SMALL_DIFF_NONCORE_FILES = 6;
/** 非变更文件 <= 150 行时整文件输出，超过则只输出签名级摘要。 */
export const SMALL_FILE_FULL_LINES = 150;
/** submit_candidates 去重：同文件起始行差 <= 5 且标题 4-gram Jaccard >= 0.4 视为同一问题。 */
/** 去重规则 1：同 category + 行区间间距 <= 5 + 标题 Jaccard >= 0.4。 */
export const DEDUP_LINE_GAP = 5;
export const DEDUP_TITLE_JACCARD = 0.4;
/** 去重规则 2（不要求 category 相同）：行区间间距 <= 25 + 标题 Jaccard >= 0.8（如逐字同标题、仅类别命名不同）。 */
export const DEDUP_HIGH_SIMILARITY_LINE_GAP = 25;
export const DEDUP_HIGH_SIMILARITY_JACCARD = 0.8;
/**
 * 去重规则 3（仅跨 passId）：行区间间距 <= 3 且共享至少 1 个「具体」完整代码标识符——排除与文件名容器词干同名的大写开头标识符（如 KVStorage.swift 中的 KVStorage），
 * 点号链 receiver 仅在末段成员有交集或成员以普通词出现在另一侧时才算共享（FileEnv.useDownloader vs FileEnv.deinit 不合并）；或行距 <= 25 且 Jaccard >= 0.75。
 */
export const DEDUP_CROSS_PASS_LINE_GAP = 3;
export const DEDUP_CROSS_PASS_JACCARD = 0.75;
/**
 * submit_candidates 候选并入既有 finding 时命中的去重规则：
 * `idempotent`（同 pass 对已含该 passId 的 finding 重提）/ `rule1_same_category` / `rule2_high_similarity` / `rule3_cross_pass_identifier`。
 */
export type DedupMatchRule = "idempotent" | "rule1_same_category" | "rule2_high_similarity" | "rule3_cross_pass_identifier";
/** code_review_slice 批量读取（sliceIds）的上限与整份输出默认 token 预算上限（防宿主截断）。 */
export const MAX_BATCH_SLICE_IDS = 8;
export const MAX_BATCH_SLICE_TOKENS = 18000;
/** code_review_ledger record_votes 单批投票上限。 */
export const MAX_RECORD_VOTES = 100;
/** code_review_ledger get_findings：单批 findingIds 上限（去重后），以及索引模式分页的默认 / 最大每页条数。 */
export const MAX_GET_FINDINGS_IDS = 20;
export const DEFAULT_GET_FINDINGS_LIMIT = 50;
export const MAX_GET_FINDINGS_LIMIT = 200;
export const LEDGER_SCHEMA_VERSION = 1;
/** 各 effort 档的并行检测路数（high 为 2 路 + 强制 blast_radius，max 为 3 路 + Sweep 补盲）。 */
export const EFFORT_PASSES: Readonly<Record<EffortLevel, number>> = { low: 1, medium: 2, high: 2, max: 3 };
export const SETUP_SCRIPT = "scripts/setup.sh";

/** 降级原因对应的 setupHint；unsupported_language / traversal_error 不附带提示（重装依赖无济于事）。 */
export function setupHintFor(reason: FallbackReason): string | undefined {
  switch (reason) {
    case "missing_runtime":
      return `AST 运行时未安装：请在插件目录执行 bash ${SETUP_SCRIPT}（安装 web-tree-sitter@0.27.3 + tree-sitter-wasm@2.0.5）`;
    case "load_error":
      return `AST 运行时加载失败：请在插件目录重新执行 bash ${SETUP_SCRIPT} --force 修复依赖`;
    default:
      return undefined;
  }
}

// ---------------------------------------------------------------------------
// Node 版本校验
// ---------------------------------------------------------------------------

export function parseNodeVersion(version: string): [number, number, number] {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(version).trim());
  if (!match) throw new Error(`无法解析 Node 版本号: ${version}`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** 仅比较 major.minor.patch，忽略预发布后缀；默认检查当前进程。 */
export function isSupportedNodeVersion(version: string = process.versions.node): boolean {
  const current = parseNodeVersion(version);
  for (let index = 0; index < MIN_NODE_VERSION.length; index += 1) {
    if (current[index] > MIN_NODE_VERSION[index]) return true;
    if (current[index] < MIN_NODE_VERSION[index]) return false;
  }
  return true;
}

/** 低于下限时抛出带版本信息的 Error；server 启动与 setup 共用。 */
export function assertSupportedNodeVersion(version: string = process.versions.node): void {
  if (!isSupportedNodeVersion(version)) {
    throw new Error(`code-review 需要 Node.js >= ${MIN_NODE_VERSION.join(".")}（type stripping 下限），当前 ${version}`);
  }
}

// ---------------------------------------------------------------------------
// Token 估算
// ---------------------------------------------------------------------------

function isDenseCodePoint(code: number): boolean {
  return (
    (code >= 0x1100 && code <= 0x11ff) ||
    (code >= 0x2e80 && code <= 0x30ff) ||
    (code >= 0x3130 && code <= 0x318f) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe4f) ||
    (code >= 0xff00 && code <= 0xffef) ||
    (code >= 0x1f000 && code <= 0x1faff) ||
    code >= 0x20000
  );
}

function isWhitespaceCode(code: number): boolean {
  return code <= 0x20 || code === 0xa0 || code === 0xfeff || code === 0x2028 || code === 0x2029 || code === 0x3000;
}

/**
 * 确定性启发式 token 估算：CJK / 全角 / emoji 等密集字符按 1 token/字，其余非空白字符按 1 token/3 字，空白不计。
 * 结果偏保守（略高估），用于切片打包与 readSlice 输出预算；同一输入永远得到同一结果。
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let dense = 0;
  let sparse = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      // 高代理项：与其后的低代理项合并为 1 个码点，按密集字符计
      index += 1;
      dense += 1;
      continue;
    }
    if (isDenseCodePoint(code)) dense += 1;
    else if (!isWhitespaceCode(code)) sparse += 1;
  }
  return Math.ceil(dense + sparse / 3);
}

export function clampMaxSliceTokens(value: number | undefined): number {
  if (value === undefined) return DEFAULT_SLICE_TOKENS;
  if (!Number.isInteger(value) || value < MIN_SLICE_TOKENS || value > MAX_SLICE_TOKENS) {
    throw new Error(`maxSliceTokens 必须是 ${MIN_SLICE_TOKENS}-${MAX_SLICE_TOKENS} 的整数: ${value}`);
  }
  return value;
}

export function clampMaxMatchesPerSymbol(value: number | undefined): number {
  if (value === undefined) return DEFAULT_MAX_MATCHES_PER_SYMBOL;
  if (!Number.isInteger(value) || value < MIN_MATCHES_PER_SYMBOL || value > MAX_MATCHES_PER_SYMBOL) {
    throw new Error(`maxMatchesPerSymbol 必须是 ${MIN_MATCHES_PER_SYMBOL}-${MAX_MATCHES_PER_SYMBOL} 的整数: ${value}`);
  }
  return value;
}

// ---------------------------------------------------------------------------
// 文件身份与路径边界
// ---------------------------------------------------------------------------

/**
 * 跨仓文件身份。`repo` 为 realpathSync 规范化后的绝对路径；`path` 为 POSIX 风格相对路径（无 ./ 前缀、无 ../）。
 */
export interface FileRef {
  repo: string;
  path: string;
}

export function toPosixPath(path: string): string {
  return sep === "/" ? path : path.split(sep).join("/");
}

/** 规范仓路径：解析 ~ 以外的相对形式与软链，校验存在且为目录；所有 repo 输入必须先经此归一。 */
export function canonicalRepoRoot(repo: string): string {
  if (typeof repo !== "string" || repo.trim() === "") throw new Error("仓库路径不能为空");
  let real: string;
  try {
    real = realpathSync(resolve(repo));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") throw new Error(`仓库路径不存在或不是目录: ${repo}`);
    throw error;
  }
  if (!statSync(real).isDirectory()) throw new Error(`仓库路径不是目录: ${repo}`);
  return real;
}

/** 稳定文件键：`${repo}:${path}`，用于 repoSnapshots / gitHistory 等映射的键。 */
export function canonicalFileKey(ref: FileRef): string {
  return `${ref.repo}:${ref.path}`;
}

/** 报告用定位串：`${repo}:${path}:${startLine}[-${endLine}]`。 */
export function locationKey(ref: FileRef, startLine: number, endLine: number = startLine): string {
  return `${canonicalFileKey(ref)}:${startLine}${endLine === startLine ? "" : `-${endLine}`}`;
}

/** `child` 是否等于 `parent` 或位于其目录树内（纯字符串比较，调用前双方都应为 realpath）。 */
export function isPathWithin(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** `resolveRealPath` 允许的最大软链跳转层数（与常见操作系统 / Node realpath 内置上限一致），超出即视为循环软链。 */
const MAX_SYMLINK_HOPS = 40;

/**
 * 解析到真实绝对路径：已存在的路径直接 realpathSync（软链展开）；
 * 不存在的路径取最近存在的祖先 realpath 后拼回剩余段，保证"删除的文件"与"尚未落盘的快照"也能参与边界判断。
 * 末端自身是符号链接但目标不存在（悬空软链）时，沿链接目标继续解析真实落点，避免把悬空软链误判为仓内普通缺失文件；
 * 跳转总深度受 `MAX_SYMLINK_HOPS` 限制，循环软链有限步内报错而非死循环。
 */
export function resolveRealPath(targetPath: string): string {
  let current = resolve(targetPath);
  const trailing: string[] = [];
  let hops = 0;
  for (;;) {
    try {
      const real = realpathSync(current);
      return trailing.length === 0 ? real : join(real, ...trailing);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // ENOENT：目标不存在；ELOOP：路径中存在软链环。两者均需继续判断末端自身是否为软链
      if (code !== "ENOENT" && code !== "ELOOP") throw error;
    }
    let selfIsSymlink = false;
    try {
      selfIsSymlink = lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink() === true;
    } catch {
      selfIsSymlink = false;
    }
    if (selfIsSymlink) {
      hops += 1;
      if (hops > MAX_SYMLINK_HOPS) {
        throw new Error(`符号链接跳转层数超过 ${MAX_SYMLINK_HOPS}（疑似循环软链），拒绝解析: ${targetPath}`);
      }
      // 链接目标相对于软链所在目录解析；不记入 trailing，继续向下解析真实落点
      current = resolve(dirname(current), readlinkSync(current));
      continue;
    }
    const parent = dirname(current);
    if (parent === current) throw new Error(`无法解析路径（不存在且无可解析的父目录）: ${targetPath}`);
    trailing.unshift(basename(current));
    current = parent;
  }
}

/** 在已规范化的仓库列表中找出包含 `realPath` 的最具体（最长前缀）仓库；无则返回 undefined。 */
export function findOwnerRepo(realPath: string, canonicalRepos: readonly string[]): string | undefined {
  let owner: string | undefined;
  for (const repo of canonicalRepos) {
    if (isPathWithin(repo, realPath) && (owner === undefined || repo.length > owner.length)) owner = repo;
  }
  return owner;
}

/**
 * 断言 `targetPath`（解析软链后）落在 `allowedRepos` 至少一个仓库目录内，返回解析后的真实绝对路径；
 * 任一仓库不存在即抛错；越界（../ 或软链逃逸到所有仓库之外）抛出含"越界"字样的 Error。
 */
export function assertPathWithinRepos(targetPath: string, allowedRepos: string[]): string {
  const repos = allowedRepos.map(canonicalRepoRoot);
  if (repos.length === 0) throw new Error("allowedRepos 不能为空：请先登记 repoPath 与 relatedRepos");
  const real = resolveRealPath(targetPath);
  if (findOwnerRepo(real, repos) === undefined) {
    throw new Error(`路径越界，拒绝访问: ${targetPath}（解析为 ${real}，不在任何已登记仓库内）`);
  }
  return real;
}

function normalizeRelativePath(file: string): string {
  const unified = file.replace(/\\/g, "/");
  if (posix.isAbsolute(unified)) throw new Error(`不支持该绝对路径形式: ${file}`);
  const normalized = posix.normalize(unified);
  if (normalized === "" || normalized === "." || normalized === ".." || normalized.startsWith("../")) {
    throw new Error(`非法相对路径（禁止 ../ 穿越）: ${file}`);
  }
  return normalized;
}

/**
 * 将工具入参中的 `{ repo?, file }` 解析为规范 `FileRef`：
 * - `file` 为绝对路径 → 映射到包含它的已登记仓库（软链逃逸或无归属仓库则抛错）；
 * - `file` 为相对路径且给出 `repo` → `repo` 必须是已登记仓库的规范路径（或其软链），且 file 不得越出该仓库；
 * - 相对路径、未给 `repo`、仅一个已登记仓库 → 直接归属该仓库；
 * - 相对路径、未给 `repo`、多个已登记仓库 → 路径在恰好一个仓库存在时归属之，否则抛出要求显式指定 repo 的错误。
 */
export function resolveFileRef(input: { repo?: string; file: string }, allowedRepos: string[]): FileRef {
  if (!input || typeof input.file !== "string" || input.file === "") throw new Error("file 不能为空");
  const repos = Array.from(new Set(allowedRepos.map(canonicalRepoRoot)));
  if (repos.length === 0) throw new Error("allowedRepos 不能为空：请先登记 repoPath 与 relatedRepos");
  let registered: string | undefined;
  if (input.repo !== undefined) {
    registered = canonicalRepoRoot(input.repo);
    if (!repos.includes(registered)) {
      throw new Error(`repo 未登记: ${input.repo}（须是 repoPath 或 relatedRepos 之一）`);
    }
  }

  if (isAbsolute(input.file) || isAbsolute(input.file.replace(/\\/g, "/"))) {
    const real = assertPathWithinRepos(input.file, repos);
    const owner = findOwnerRepo(real, repos);
    if (owner === undefined) throw new Error(`路径越界，拒绝访问: ${input.file}`);
    if (registered !== undefined && owner !== registered) {
      throw new Error(`文件 ${input.file} 不属于指定的 repo ${registered}（实际属于 ${owner}）`);
    }
    return { repo: owner, path: toPosixPath(relative(owner, real)) };
  }

  const rel = normalizeRelativePath(input.file);
  if (registered !== undefined) {
    assertPathWithinRepos(join(registered, rel), [registered]);
    return { repo: registered, path: rel };
  }
  if (repos.length === 1) {
    assertPathWithinRepos(join(repos[0], rel), [repos[0]]);
    return { repo: repos[0], path: rel };
  }
  const owners = repos.filter((repo) => existsSync(join(repo, rel)));
  if (owners.length === 1) {
    // 唯一存在的命中也必须经软链边界校验：存在性判断跟随软链，仓外目标同样 exists
    assertPathWithinRepos(join(owners[0], rel), [owners[0]]);
    return { repo: owners[0], path: rel };
  }
  if (owners.length === 0) {
    throw new Error(
      `无法归属文件 "${rel}"：未指定 repo，且该相对路径在 ${repos.length} 个已登记仓库中均不存在；多仓模式必须显式传 repo`,
    );
  }
  throw new Error(
    `无法归属文件 "${rel}"：该相对路径同时存在于多个已登记仓库（${owners.join(", ")}），请显式指定 repo 以消除歧义`,
  );
}

/** 分片 id：未分片文件即相对路径本身；分片为 `${path}#part${n}`（n 从 1 开始）。 */
export function buildPartId(path: string, part?: number): string {
  return part === undefined ? path : `${path}#part${part}`;
}

export function parsePartId(partId: string): { path: string; part?: number } {
  const match = /^(.*?)#part(\d+)$/.exec(partId);
  return match ? { path: match[1], part: Number(match[2]) } : { path: partId };
}

// ---------------------------------------------------------------------------
// 严重度与策略
// ---------------------------------------------------------------------------

export function severityRank(severity: FindingSeverity): number {
  const index = FINDING_SEVERITIES.indexOf(severity);
  if (index < 0) throw new Error(`未知 severity: ${String(severity)}`);
  return index;
}

/** `severity` 是否达到 `minSeverity`（report 的 minSeverity 过滤）。 */
export function meetsMinSeverity(severity: FindingSeverity, minSeverity: FindingSeverity): boolean {
  return severityRank(severity) >= severityRank(minSeverity);
}

/** FNV-1a 32 位哈希，用于由 reviewId 确定性派生 shuffleSeed。 */
export function fnv1a32(text: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/** 由 reviewId 确定性派生各路互异的 shuffleSeed（32 位非负整数）。 */
export function deriveShuffleSeeds(reviewId: string, passes: number): number[] {
  if (!Number.isInteger(passes) || passes < 1) throw new Error(`passes 必须是 >= 1 的整数: ${passes}`);
  const base = fnv1a32(reviewId) || 1;
  return Array.from({ length: passes }, (_, index) => (base + index) >>> 0);
}

export interface StrategyInput {
  mode: ReviewMode;
  effort: EffortLevel;
  reviewId: string;
  /** 本次审查范围内非二进制文件的总变更行数（added + deleted）。 */
  totalChangedLines: number;
  /** 本次审查范围内非二进制文件数。 */
  changedFileCount: number;
  /** 核心源码文件（非测试、非文档、非二进制）的变更行数；缺省按 totalChangedLines 计。 */
  coreChangedLines?: number;
  /** 核心源码文件数；缺省按 changedFileCount 计。 */
  coreChangedFileCount?: number;
}

/**
 * 推荐审查策略：diff 模式小变更自动收缩为单路；high / max 强制 blast_radius；max 追加 Sweep 补盲轮。
 * 收缩判定以核心源码口径为准：核心源码 < SMALL_DIFF_LINES 行且 <= SMALL_DIFF_FILES 个文件；
 * 或没有任何核心源码变更（纯测试 / 文档 / 配置）且非二进制文件 <= SMALL_DIFF_NONCORE_FILES。
 * 各路 shuffleSeed 由 reviewId 确定性派生。
 */
export function planRecommendedStrategy(input: StrategyInput): RecommendedStrategy {
  if (!EFFORT_LEVELS.includes(input.effort)) throw new Error(`未知 effort: ${String(input.effort)}`);
  if (!REVIEW_MODES.includes(input.mode)) throw new Error(`未知 mode: ${String(input.mode)}`);
  const coreChangedLines = input.coreChangedLines ?? input.totalChangedLines;
  const coreChangedFileCount = input.coreChangedFileCount ?? input.changedFileCount;
  const coreContracted =
    coreChangedFileCount > 0 && coreChangedLines < SMALL_DIFF_LINES && coreChangedFileCount <= SMALL_DIFF_FILES;
  const nonCoreContracted = coreChangedFileCount === 0 && input.changedFileCount <= SMALL_DIFF_NONCORE_FILES;
  const autoContracted = input.mode === "diff" && (coreContracted || nonCoreContracted);
  const passes = autoContracted ? 1 : EFFORT_PASSES[input.effort];
  const notes: string[] = [];
  if (coreContracted) {
    notes.push(`diff 模式小变更（核心源码 < ${SMALL_DIFF_LINES} 行且 <= ${SMALL_DIFF_FILES} 个文件）：自动收缩为单路 + 单次读窗口`);
  } else if (nonCoreContracted) {
    notes.push(`diff 模式无核心源码变更（纯测试 / 文档且非二进制文件 <= ${SMALL_DIFF_NONCORE_FILES} 个）：自动收缩为单路 + 单次读窗口`);
  }
  if (input.mode === "audit") notes.push("audit 模式：以 skeleton 切片叠加层覆盖未变更文件");
  if (input.effort === "max") notes.push("max 档：各路互异 shuffle 顺序，追加 Sweep 补盲轮");
  return {
    mode: input.mode,
    effort: input.effort,
    passes,
    shuffleSeeds: deriveShuffleSeeds(input.reviewId, passes),
    requireBlastRadius: input.effort === "high" || input.effort === "max",
    sweepPass: input.effort === "max",
    auditOverlay: input.mode === "audit",
    autoContracted,
    ...(notes.length > 0 ? { note: notes.join("；") } : {}),
  };
}

// ---------------------------------------------------------------------------
// 测试 / 文档文件识别
// ---------------------------------------------------------------------------

const TEST_FILE_PATTERNS: readonly RegExp[] = [
  /(^|\/)__tests__\//,
  /(^|\/)tests?\//,
  /\.(test|spec)\.[^./]+$/,
  /(Tests?|Spec)\.(swift|kt|java|m|mm|cs|go|rs|py)$/,
];
const DOC_FILE_PATTERN = /\.(md|mdx|txt|rst)$/;

/** 测试文件：`__tests__/`、`test(s)/` 目录、`*.test.*` / `*.spec.*`、平台语言测试后缀。 */
export function isTestFilePath(path: string): boolean {
  const normalized = String(path ?? "").replaceAll("\\", "/");
  return TEST_FILE_PATTERNS.some((pattern) => pattern.test(normalized));
}

/** 文档文件：Markdown / 纯文本 / reStructuredText。 */
export function isDocFilePath(path: string): boolean {
  return DOC_FILE_PATTERN.test(String(path ?? ""));
}

/** 核心源码文件：既不是测试也不是文档（二进制由调用方另行排除）。 */
export function isCoreSourceFilePath(path: string): boolean {
  return !isTestFilePath(path) && !isDocFilePath(path);
}

// ---------------------------------------------------------------------------
// 共享数据结构
// ---------------------------------------------------------------------------

export interface AstRuntimeStatus {
  astMode: AstMode;
  fallbackReason?: FallbackReason;
  setupHint?: string;
  /** load_error 时的具体错误信息（脱敏）。 */
  detail?: string;
}

/** 旧 blob（baseRef）中的符号；bodyHash 用于区分"签名未变但函数体已改"。 */
export interface SymbolInfo {
  name: string;
  kind: SymbolKind;
  qualifiedName: string;
  /** 1-based 闭区间行号。 */
  startLine: number;
  endLine: number;
  signature: string;
  exported: boolean;
  bodyHash: string;
}

export interface ChangedSymbolInfo {
  name: string;
  kind: SymbolKind;
  qualifiedName: string;
  change: SymbolChange;
  signatureChanged: boolean;
  oldSignature?: string;
  newSignature?: string;
  /** 所在 coordinateSpace 下的 1-based 闭区间行号（added / modified 取新内容，deleted 取旧内容）。 */
  startLine: number;
  endLine: number;
  coordinateSpace: CoordinateSpace;
}

/** unified diff 的单个 hunk 头（`@@ -oldStart,oldLines +newStart,newLines @@`）。 */
export interface DiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  /** 原始 @@ 行（含上下文函数名），便于回溯。 */
  header?: string;
}

/** diff hunk 扩展到的最小完整外层语法单元（已合并重叠区间）。 */
export interface ExpandedRange {
  startLine: number;
  endLine: number;
  truncated: boolean;
  /** 外层单元签名；truncated 时仍保留在输出头部。 */
  signature?: string;
  enclosingSymbol?: string;
}

export interface SnapshotFileMeta {
  fileRef: FileRef;
  /** 工作区内容的 SHA-256（hex）。 */
  sha256: string;
  lineCount: number;
  byteLength: number;
  /** committed review 不落盘快照，此时缺省。 */
  snapshotPath?: string;
}

export interface InventoryFile {
  fileRef: FileRef;
  /** rename / deleted 文件的旧路径身份。 */
  oldFileRef?: FileRef;
  status: FileChangeStatus;
  addedLines: number;
  deletedLines: number;
  isBinary: boolean;
  /** git submodule / 嵌套仓（gitlink）：不读取内容，覆盖率直接 skipped（reason: gitlink）。 */
  isGitlink?: boolean;
  /** 新内容行数（deleted 文件取旧内容行数）。 */
  lineCount: number;
  /** 新内容 SHA-256（binary 文件为 blob 内容哈希）。 */
  sha256?: string;
  astMode: AstMode;
  fallbackReason?: FallbackReason;
  riskTags: RiskTag[];
  changedSymbols: ChangedSymbolInfo[];
  symbolCount: number;
  /** 至少一项：未分片为相对路径本身，分片为 `${path}#part${n}`。 */
  partIds: string[];
  coverageStatus: CoverageStatus;
  skipReason?: string;
}

export interface SlicePartRef {
  sliceId: string;
  fileRef: FileRef;
  partId: string;
}

/** inventory 结果中的切片摘要；完整内容经 readSlice 获取。 */
export interface SliceSummary {
  sliceId: string;
  parts: SlicePartRef[];
  format: SliceFormat;
  estimatedTokens: number;
  lineCount: number;
  riskTags: RiskTag[];
  truncated: boolean;
}

export interface RecommendedStrategy {
  mode: ReviewMode;
  effort: EffortLevel;
  /** 并行检测路数（各路使用不同的独立审查上下文）。 */
  passes: number;
  /** 与 passes 对应的确定性 shuffleSeed。 */
  shuffleSeeds: number[];
  requireBlastRadius: boolean;
  sweepPass: boolean;
  auditOverlay: boolean;
  autoContracted: boolean;
  note?: string;
}

/** 从 `sinceReviewId` 继承的 finding：保留原 findingId 以便 markResolvedInherited 引用，reviewId 指向新审查。 */
export interface InheritedFinding extends StoredFinding {
  sourceReviewId: string;
  inheritedStatus: InheritedStatus;
  resolutionReason?: string;
}

/** code_review_inventory 的入参（slicer 内部使用规范路径，但本类型保持工具层原样字段）。 */
export interface InventoryParams {
  repoPath: string;
  mode: ReviewMode;
  relatedRepos?: string[];
  base?: string;
  head?: string;
  sinceReviewId?: string;
  includePaths?: string[];
  excludeGlobs?: string[];
  maxSliceTokens?: number;
  effort?: EffortLevel;
  /** 项目级规则配置路径（须位于 [repoPath, ...relatedRepos] 根目录内）。 */
  ruleConfigPath?: string;
  /** 是否解析并透出 `ruleGroups`。 */
  includeRules?: boolean;
}

export interface InventoryResult {
  reviewId: string;
  mode: ReviewMode;
  effort: EffortLevel;
  repoPath: string;
  relatedRepos: string[];
  /** dirty review 为 "HEAD"；committed review 为显式 base。 */
  baseRef: string;
  /** 当前 HEAD 提交哈希；无提交时为 EMPTY_TREE_HASH。 */
  headCommit: string;
  isWorkingTree: boolean;
  sinceReviewId?: string;
  maxSliceTokens: number;
  astRuntimeStatus: AstRuntimeStatus;
  /** relatedRepos 中的未变更文件（仅在全部 relatedRepos 已提交时给出）。 */
  contextFiles: FileRef[];
  files: InventoryFile[];
  slices: SliceSummary[];
  /** 初始覆盖率汇总（无变更时为 `{ total: 0, ... }`）。 */
  coverage: CoverageSummary;
  inheritedFindings?: InheritedFinding[];
  recommendedStrategy: RecommendedStrategy;
  /** 全部非二进制文件（含测试 / 文档 / gitlink 以外的全部文件）的变更行数（added + deleted）。 */
  totalChangedLines: number;
  /** 核心源码文件（非测试、非文档）的变更行数与文件数，autoContracted 以此为准。 */
  coreChangedLines: number;
  coreChangedFileCount: number;
  totalEstimatedTokens: number;
  /** 规则组（按命中文件数降序，确定性排序）；仅在 includeRules 时给出。 */
  ruleGroups?: RuleGroup[];
  /** 被排除文件明细（确定性排序）。 */
  excludedFiles?: ExcludedFileEntry[];
  excludedTotal?: number;
  /** 大变更时的语义亲和分组建议。 */
  recommendedGroups?: ReviewFileGroup[];
  /** 非致命告警（如规则配置解析失败）。 */
  warnings?: string[];
}

export interface SliceBlock {
  kind: SliceBlockKind;
  /** 所在 coordinateSpace 下的 1-based 闭区间行号。 */
  startLine: number;
  endLine: number;
  content: string;
  truncated?: boolean;
  signature?: string;
}

export interface SliceItem {
  fileRef: FileRef;
  oldFileRef?: FileRef;
  partId: string;
  coordinateSpace: CoordinateSpace;
  status: FileChangeStatus;
  astMode: AstMode;
  fallbackReason?: FallbackReason;
  lineCount: number;
  truncated: boolean;
  blocks: SliceBlock[];
}

export interface SliceResult {
  reviewId: string;
  sliceId: string;
  format: SliceFormat;
  shuffleSeed: number;
  estimatedTokens: number;
  truncated: boolean;
  items: SliceItem[];
  /** 本切片对应的 coverage target（sliceId 与各 partId），供 mark_coverage 直接使用。 */
  coverageTargets: string[];
}

export interface BlastRadiusCaller {
  fileRef: FileRef;
  line: number;
  enclosingSymbol?: string;
  snippet: string;
}

/** 省略分布条目：某文件因单文件封顶 / 单符号上限 / 总预算而未返回的 caller 数与其中最小行号。 */
export interface BlastRadiusOmittedFile {
  fileRef: FileRef;
  omittedCount: number;
  firstOmittedLine: number;
}

export interface BlastRadiusSymbol {
  name: string;
  sourceFile: FileRef;
  signatureChanged: boolean;
  oldSignature?: string;
  newSignature?: string;
  totalRawMatches: number;
  truncatedMatches: boolean;
  filteredOutNoiseCount: number;
  callers: BlastRadiusCaller[];
  /**
   * 因 offset 分页跳过、单文件封顶、maxMatchesPerSymbol 与总 token 预算而未返回的 caller 总数
   * （= totalRawMatches - filteredOutNoiseCount - skippedByOffset - callers.length，offset 为 0 时即全部省略数）。
   */
  omittedCallersCount: number;
  /** 省略分布（按文件聚合，最多 MAX_OMITTED_FILES_PER_SYMBOL 项）；仅在存在省略时给出。 */
  omittedByFile?: BlastRadiusOmittedFile[];
  /** omittedByFile 超出上限的文件数及其 caller 合计；严格满足 sum(omittedByFile.omittedCount) + omittedFilesOverflowCallers === omittedCallersCount。 */
  omittedFilesOverflowCount?: number;
  omittedFilesOverflowCallers?: number;
  /** 当前页未取完时给出，作为下一次调用的 offset（单符号分页；配合 omittedByFile 下钻）。 */
  nextOffset?: number;
}

export interface BlastRadiusResult {
  reviewId: string;
  /** true = 调用点经 AST 过滤；false = 仅文本匹配（降级）。 */
  astFiltered: boolean;
  astRuntimeStatus?: AstRuntimeStatus;
  reposSearched: string[];
  symbols: BlastRadiusSymbol[];
  /** 全部 callers 超出总 token 预算被截断时为 true（可缩小 symbols / repos 或调低 maxMatchesPerSymbol 分批查询）。 */
  truncatedOutput?: boolean;
  /** 仅因总 token 预算而被省略的 caller 数（不含单文件 / 单符号封顶部分）。 */
  omittedCallersCount?: number;
  /** canonicalFileKey → 历史提交列表（如 `["abc1234: fix: ..."]`）。 */
  gitHistory?: Record<string, string[]>;
}

/** 候选 finding 的位置输入（工具入参形态，`repo` 可省略）。 */
export interface CandidateFindingInput {
  repo?: string;
  file: string;
  startLine: number;
  endLine?: number;
  title: string;
  category: string;
  severity: FindingSeverity;
  description: string;
  evidence: string;
  suggestedFix?: string;
  /** 问题处现有代码（≤ MAX_EXISTING_CODE_CHARS），用于确定性行号校准。 */
  existingCode?: string;
  /** 建议修复代码（≤ MAX_SUGGESTION_CODE_CHARS）。 */
  suggestionCode?: string;
  relocation?: RelocationMeta;
}

/** 投票的决定性位置（工具入参形态）。 */
export interface DecisiveLocationInput {
  repo?: string;
  file: string;
  line: number;
  /** ≤ MAX_EXISTING_CODE_CHARS；给出时总是执行行号校准，失败则拒票。 */
  existingCode?: string;
}

export interface DecisiveLocation {
  fileRef: FileRef;
  line: number;
  relocation?: RelocationMeta;
}

export interface VoteRecord {
  lens: VoteLens;
  verdict: VoteVerdict;
  decisiveLocation: DecisiveLocation;
  rationale: string;
  voterId?: string;
  recordedAt: string;
  /** 同一 (findingId, lens) 覆盖投票时递增，从 1 开始。 */
  revision: number;
}

export interface StoredFinding {
  findingId: string;
  reviewId: string;
  category: string;
  severity: FindingSeverity;
  title: string;
  description: string;
  evidence: string;
  suggestedFix?: string;
  fileRef: FileRef;
  startLine: number;
  endLine: number;
  reportedByPasses: string[];
  existingCode?: string;
  suggestionCode?: string;
  relocation?: RelocationMeta;
  reviewerModels: string[];
  /** 每个透镜至多一条（最新投票）。 */
  votes: Partial<Record<VoteLens, VoteRecord>>;
  verificationStatus: VerificationStatus;
  confidence: ConfidenceLevel;
  createdAt: string;
  updatedAt: string;
}

/** submit_candidates 的合并摘要：哪些候选（findings[] 原始下标）因哪条规则并入了哪个 finding。 */
export interface MergedFindingDetail {
  candidateIndices: number[];
  findingId: string;
  matchRule: DedupMatchRule;
  /** 被并入的既有 finding 标题（合并不改写标题）。 */
  title: string;
  fileRef: FileRef;
  /** 合并后行区间起止（并集）。 */
  startLine: number;
  endLine: number;
  category: string;
}

export interface InheritedResolution {
  findingId: string;
  status: InheritedResolutionStatus;
  reason?: string;
}

export interface RejectedSubmission {
  passId: string;
  /** 本次 submit_candidates 候选数组中的下标。 */
  index: number;
  file: string;
  reason: string;
  receivedAt: string;
}

export interface CoverageEntry {
  /** sliceId / partId / 文件相对路径。 */
  target: string;
  /** 多仓同名路径消歧；slice 级条目可省略。 */
  repo?: string;
  kind: CoverageTargetKind;
  status: CoverageStatus;
  reason?: string;
  updatedAt?: string;
}

export interface CoverageSummary {
  total: number;
  scanned: number;
  skipped: number;
  pending: number;
  /** 仍为 pending 的 target 清单（报告"遗漏清单"）。 */
  pendingTargets: string[];
}

export interface RenderedFinding extends StoredFinding {
  totalVotes: number;
  tpVotes: number;
  fpVotes: number;
  /** `locationKey()` 形式的定位串。 */
  location: string;
}

/** 台账持久化状态（state.json），schemaVersion 为 1。 */
export interface LedgerState {
  schemaVersion: 1;
  reviewId: string;
  mode: ReviewMode;
  effort: EffortLevel;
  repoPath: string;
  relatedRepos: string[];
  baseRef: string;
  headCommit: string;
  isWorkingTree: boolean;
  sinceReviewId?: string;
  maxSliceTokens: number;
  /** repo → head commit（committed review 校验行号 / 读取 blob 的基准）。 */
  repoHeadCommits: Record<string, string>;
  /** canonicalFileKey → 快照元数据（dirty review 校验行号 / 读取内容的基准）。 */
  repoSnapshots: Record<string, SnapshotFileMeta>;
  files: InventoryFile[];
  slices: SliceSummary[];
  coverage: CoverageEntry[];
  findings: StoredFinding[];
  inheritedFindings: InheritedFinding[];
  rejectedSubmissions: RejectedSubmission[];
  revision: number;
  createdAt: string;
  updatedAt: string;
}

/** `createLedger(init)` 的入参：LedgerState 中除系统维护字段以外的全部内容。 */
export type LedgerInit = Omit<
  LedgerState,
  "schemaVersion" | "revision" | "createdAt" | "updatedAt" | "findings" | "rejectedSubmissions"
>;

// ---------------------------------------------------------------------------
// 自检：直接执行 `node src/types.ts` 时运行（import 时无副作用）
// ---------------------------------------------------------------------------

/** 对关键纯函数做断言检查；任何失败抛出 AssertionError。 */
export function runTypesSelfCheck(): void {
  // Node 版本下限
  assert.doesNotThrow(() => assertSupportedNodeVersion());
  assert.equal(isSupportedNodeVersion("22.18.0"), true);
  assert.equal(isSupportedNodeVersion("22.17.9"), false);
  assert.equal(isSupportedNodeVersion("v26.13.1"), true);
  assert.throws(() => assertSupportedNodeVersion("20.11.1"), /Node\.js >= 22\.18\.0/);

  // 常量、键与 partId
  assert.equal(EMPTY_TREE_HASH.length, 40);
  // Task 1 新增常量：精确值、封闭词表、无重复
  assert.equal(MAX_SNAPSHOT_BYTES, 8 * 1024 * 1024);
  assert.equal(MAX_EXISTING_CODE_CHARS, 2000);
  assert.equal(MAX_SUGGESTION_CODE_CHARS, 4000);
  assert.deepEqual(RULE_SOURCES, ["custom", "project", "global", "system"]);
  assert.deepEqual(EXCLUDE_REASONS, ["user_exclude", "default_path", "provider_directory", "secret_exclude", "binary", "too_large", "snapshot_size_limit"]);
  assert.deepEqual(AFFINITY_REASONS, ["header_source", "test_source", "i18n_variant", "shared_symbol", "same_directory"]);
  for (const vocab of [RULE_SOURCES, EXCLUDE_REASONS, AFFINITY_REASONS]) assert.equal(new Set(vocab).size, vocab.length);
  for (const reason of ["secret_exclude", "provider_directory"]) assert.ok(EXCLUDE_REASONS.includes(reason as ExcludeReason));
  // 行号校准策略为封闭二元集
  const relocationStrategies: RelocationMeta["strategy"][] = ["window", "file_unique"];
  assert.equal(new Set(relocationStrategies).size, 2);
  assert.equal(canonicalFileKey({ repo: "/r", path: "src/a.ts" }), "/r:src/a.ts");
  assert.equal(locationKey({ repo: "/r", path: "src/a.ts" }, 3, 9), "/r:src/a.ts:3-9");
  assert.equal(buildPartId("src/a.ts"), "src/a.ts");
  assert.deepEqual(parsePartId(buildPartId("src/big.ts", 2)), { path: "src/big.ts", part: 2 });
  assert.deepEqual(parsePartId("src/big.ts"), { path: "src/big.ts" });
  assert.equal(clampMaxSliceTokens(undefined), DEFAULT_SLICE_TOKENS);
  assert.throws(() => clampMaxSliceTokens(3999), /4000-48000/);
  assert.equal(clampMaxMatchesPerSymbol(undefined), DEFAULT_MAX_MATCHES_PER_SYMBOL);
  assert.equal(meetsMinSeverity("high", "medium"), true);
  assert.equal(meetsMinSeverity("low", "medium"), false);
  assert.match(setupHintFor("missing_runtime") ?? "", /scripts\/setup\.sh/);
  assert.equal(setupHintFor("unsupported_language"), undefined);
  assert.equal(setupHintFor("traversal_error"), undefined);
  assert.equal(FALLBACK_REASONS.length, 4);

  // token 估算：确定性、CJK 更重、空白不计
  assert.equal(estimateTokens(""), 0);
  assert.equal(estimateTokens("   \n\t\r\n"), 0);
  assert.equal(estimateTokens("a".repeat(300)), 100);
  assert.ok(estimateTokens("审".repeat(300)) > estimateTokens("a".repeat(300)));
  assert.equal(estimateTokens("const x = 1;\n"), estimateTokens("const x = 1;\n"));

  // 审查策略
  const small = planRecommendedStrategy({
    mode: "diff",
    effort: "medium",
    reviewId: "review-1",
    totalChangedLines: 120,
    changedFileCount: 2,
  });
  assert.equal(small.autoContracted, true);
  assert.equal(small.passes, 1);
  assert.equal(small.requireBlastRadius, false);
  const big = planRecommendedStrategy({
    mode: "diff",
    effort: "high",
    reviewId: "review-1",
    totalChangedLines: 5000,
    changedFileCount: 40,
  });
  assert.equal(big.autoContracted, false);
  assert.equal(big.requireBlastRadius, true);
  assert.equal(big.passes, EFFORT_PASSES.high);
  // 核心源码口径：大量测试 / 文档改动不阻止收缩；核心源码超 4 个文件或 >= 200 行则不收缩；纯非核心 <= 6 个文件收缩
  const testHeavy = planRecommendedStrategy({
    mode: "diff",
    effort: "medium",
    reviewId: "review-2",
    totalChangedLines: 1500,
    changedFileCount: 9,
    coreChangedLines: 12,
    coreChangedFileCount: 2,
  });
  assert.equal(testHeavy.autoContracted, true);
  assert.match(testHeavy.note ?? "", /核心源码/);
  assert.equal(
    planRecommendedStrategy({ mode: "diff", effort: "low", reviewId: "review-3", totalChangedLines: 15, changedFileCount: 5, coreChangedLines: 15, coreChangedFileCount: 5 })
      .autoContracted,
    false,
  );
  assert.equal(
    planRecommendedStrategy({ mode: "diff", effort: "low", reviewId: "review-4", totalChangedLines: 200, changedFileCount: 1, coreChangedLines: 200, coreChangedFileCount: 1 })
      .autoContracted,
    false,
  );
  const docsOnly = planRecommendedStrategy({ mode: "diff", effort: "max", reviewId: "review-5", totalChangedLines: 300, changedFileCount: 6, coreChangedLines: 0, coreChangedFileCount: 0 });
  assert.equal([docsOnly.autoContracted, docsOnly.passes].join(","), "true,1", "纯非核心改动且 <= 6 个文件同样收缩为单路");
  assert.equal(
    planRecommendedStrategy({ mode: "diff", effort: "low", reviewId: "review-6", totalChangedLines: 300, changedFileCount: 7, coreChangedLines: 0, coreChangedFileCount: 0 })
      .autoContracted,
    false,
  );
  assert.equal(
    planRecommendedStrategy({ mode: "audit", effort: "low", reviewId: "review-7", totalChangedLines: 0, changedFileCount: 0, coreChangedLines: 0, coreChangedFileCount: 0 })
      .autoContracted,
    false,
    "audit 模式永不收缩",
  );
  // 测试 / 文档文件识别
  for (const path of ["__tests__/a.ts", "src/__tests__/a.ts", "test/a.ts", "tests/a.ts", "a/b/tests/x/a.ts", "a.test.ts", "src/x.spec.js", "FooTests.swift", "BarSpec.kt", "BazTests.java", "QuxSpec.m", "QuuxTests.mm", "CoralTests.cs", "DillSpec.go", "EveTests.rs", "FaySpec.py"]) {
    assert.equal(isTestFilePath(path), true, `应识别为测试文件: ${path}`);
  }
  for (const path of ["src/a.ts", "src/contest.ts", "src/latest/a.ts", "test.ts", "a.testable.ts", "x.cpp"]) {
    assert.equal(isTestFilePath(path), false, `不应识别为测试文件: ${path}`);
  }
  for (const path of ["README.md", "docs/a.mdx", "notes.txt", "guide.rst"]) assert.equal(isDocFilePath(path), true, `应识别为文档: ${path}`);
  for (const path of ["a.ts", "markdown.ts", "a.md5", "x.m"]) assert.equal(isDocFilePath(path), false, `不应识别为文档: ${path}`);
  assert.equal(isCoreSourceFilePath("src/a.ts"), true);
  assert.equal(isCoreSourceFilePath("tests/a.ts"), false);
  assert.equal(isCoreSourceFilePath("README.md"), false);
  assert.deepEqual(deriveShuffleSeeds("review-1", 3), deriveShuffleSeeds("review-1", 3));
  assert.equal(new Set(deriveShuffleSeeds("review-1", 3)).size, 3);

  // 文件身份与路径边界（真实临时目录 + 软链逃逸）
  const base = realpathSync(mkdtempSync(join(tmpdir(), "code-review-types-")));
  try {
    const repoA = join(base, "repoA");
    const repoB = join(base, "repoB");
    const outside = join(base, "outside");
    for (const dir of [join(repoA, "src"), join(repoB, "src"), outside]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(repoA, "src", "a.ts"), "export {};\n");
    writeFileSync(join(repoA, "only.ts"), "export {};\n");
    writeFileSync(join(repoB, "src", "a.ts"), "export {};\n");
    writeFileSync(join(outside, "secret.ts"), "export {};\n");
    symlinkSync(join(outside, "secret.ts"), join(repoA, "escape.ts"));
    symlinkSync(outside, join(repoA, "escape-dir"));
    // 悬空软链（目标不存在）、仓内悬空软链、循环软链、多跳悬空软链链
    symlinkSync(join(outside, "missing.ts"), join(repoA, "dangling-outside.ts"));
    symlinkSync("./src/missing-inside.ts", join(repoA, "dangling-inside.ts"));
    symlinkSync("loop-b.ts", join(repoA, "loop-a.ts"));
    symlinkSync("loop-a.ts", join(repoA, "loop-b.ts"));
    let chainTarget = join(outside, "missing-deep.ts");
    for (let index = 1; index <= 10; index += 1) {
      symlinkSync(chainTarget, join(repoA, `chain-${index}.ts`));
      chainTarget = join(repoA, `chain-${index}.ts`);
    }
    let longTarget = join(outside, "missing-long.ts");
    for (let index = 1; index <= 45; index += 1) {
      symlinkSync(longTarget, join(repoA, `long-${index}.ts`));
      longTarget = join(repoA, `long-${index}.ts`);
    }
    const repos = [repoA, repoB];

    assert.equal(canonicalRepoRoot(join(base, "..", basename(base), "repoA")), repoA);
    assert.deepEqual(resolveFileRef({ file: "only.ts" }, repos), { repo: repoA, path: "only.ts" });
    assert.deepEqual(resolveFileRef({ repo: repoB, file: "./src/a.ts" }, repos), { repo: repoB, path: "src/a.ts" });
    assert.deepEqual(resolveFileRef({ file: "src/a.ts" }, [repoA]), { repo: repoA, path: "src/a.ts" });
    assert.deepEqual(resolveFileRef({ file: join(repoA, "src", "a.ts") }, repos), { repo: repoA, path: "src/a.ts" });
    assert.deepEqual(resolveFileRef({ file: "src/missing.ts" }, [repoA]), { repo: repoA, path: "src/missing.ts" });
    assert.throws(() => resolveFileRef({ file: "src/a.ts" }, repos), /显式指定 repo/);
    assert.throws(() => resolveFileRef({ file: "src/none.ts" }, repos), /显式传 repo/);
    assert.throws(() => resolveFileRef({ repo: outside, file: "secret.ts" }, repos), /未登记/);
    assert.throws(() => resolveFileRef({ repo: repoA, file: "../outside/secret.ts" }, repos), /\.\./);
    assert.throws(() => resolveFileRef({ file: "escape.ts" }, [repoA]), /越界/);
    // 多仓省略 repo：owners 唯一命中（软链目标存在）时仍须边界校验
    assert.throws(() => resolveFileRef({ file: "escape.ts" }, repos), /越界/);
    // 悬空软链：沿链接目标解析真实落点——落在仓外即越界；落在仓内则放行到落点
    assert.throws(() => resolveFileRef({ file: "dangling-outside.ts" }, [repoA]), /越界/);
    // 多仓省略 repo 时悬空软链无法归属（存在性判断跟随软链）：按“须显式传 repo”拒绝，显式指定 repo 后按越界拒绝
    assert.throws(() => resolveFileRef({ file: "dangling-outside.ts" }, repos), /显式传 repo/);
    assert.throws(() => resolveFileRef({ repo: repoA, file: "dangling-outside.ts" }, repos), /越界/);
    assert.throws(() => assertPathWithinRepos(join(repoA, "dangling-outside.ts"), [repoA]), /越界/);
    assert.equal(resolveRealPath(join(repoA, "dangling-outside.ts")), join(outside, "missing.ts"));
    assert.equal(assertPathWithinRepos(join(repoA, "dangling-inside.ts"), [repoA]), join(repoA, "src", "missing-inside.ts"));
    assert.deepEqual(resolveFileRef({ file: "dangling-inside.ts" }, [repoA]), { repo: repoA, path: "dangling-inside.ts" });
    assert.throws(() => resolveFileRef({ file: "chain-10.ts" }, [repoA]), /越界/, "多跳悬空软链链应解析到最终落点");
    // 循环 / 超长软链链：有限步内终止并报错，不死循环
    assert.throws(() => resolveFileRef({ file: "loop-a.ts" }, [repoA]), /软链|symbolic/);
    assert.throws(() => resolveFileRef({ file: "long-45.ts" }, [repoA]), /软链|symbolic/);
    assert.equal(resolveRealPath(join(repoA, "chain-10.ts")), join(outside, "missing-deep.ts"));
    assert.throws(() => resolveFileRef({ file: "escape-dir/secret.ts" }, [repoA]), /越界/);
    assert.throws(() => assertPathWithinRepos(join(outside, "secret.ts"), repos), /越界/);
    assert.throws(() => assertPathWithinRepos(join(repoB, "src", "a.ts"), [repoA]), /越界/);
    assert.throws(() => assertPathWithinRepos(join(repoA, "escape-dir"), [repoA]), /越界/);
    assert.equal(assertPathWithinRepos(join(repoA, "src", "missing.ts"), [repoA]), join(repoA, "src", "missing.ts"));
    assert.equal(findOwnerRepo(join(repoA, "src", "a.ts"), repos), repoA);
    assert.equal(findOwnerRepo(join(outside, "secret.ts"), repos), undefined);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

const executedDirectly = (() => {
  try {
    const entry = process.argv[1];
    return typeof entry === "string" && entry !== "" && realpathSync(resolve(entry)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (executedDirectly) {
  runTypesSelfCheck();
  process.stdout.write(`types.ts 自检通过（Node ${process.versions.node}）\n`);
}
