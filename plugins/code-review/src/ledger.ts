/**
 * `plugins/code-review/src/ledger.ts` — 并发安全确定性审查台账、三透镜投票裁判与报告渲染器（Task 4）。
 *
 * 职责与不变量：
 * - 运行态仅写入状态目录（`CODE_REVIEW_STATE_DIR`，默认 `~/.local/state/harness-code-review`），绝不向被审仓库写文件；
 *   `reviewId` 严格校验（字母 / 数字 / `-` / `_`），杜绝 `../` 状态目录穿越。
 * - dirty review 快照：`<reviewId>.snapshot/<repo>-<hash12>/<relPath>` 保存只读内容快照，并记录 SHA-256 与行数。
 * - 跨进程并发安全：per-review 进程内 promise 队列串行化同进程写；`openSync(lockPath, "wx")` 排他锁文件 + 抖动退避重试；
 *   mtime 超过 30s 的陈旧锁在 inode + mtime 守卫下回收；持锁令牌在写入前二次校验，被抢占时重新 reload 重放；
 *   锁内 reload → mutate → 写唯一临时文件（`<reviewId>.<pid>.<uuid>.tmp`）→ `renameSync` 原子替换。
 * - 行号真实性校验：dirty review 以已保存快照为准；committed review 以 `git show <headCommit>:<path>`
 *   （deleted 文件走 `baseRef` 下的 `oldFileRef`）为准；非 git 关联仓回退到经 `assertPathWithinRepos` 校验的磁盘文件。
 * - 确定性去重：同文件（canonicalFileKey）+ 行区间重叠或间距 <= DEDUP_LINE_GAP + 归一化标题 token Jaccard >= DEDUP_TITLE_JACCARD
 *   且 category 相同；或同文件 + 行区间间距 <= DEDUP_HIGH_SIMILARITY_LINE_GAP + 标题 Jaccard >= DEDUP_HIGH_SIMILARITY_JACCARD
 *   （不要求 category 相同，解决仅类别命名不同的逐字同标题漏合并）。不同 passId 的候选额外放宽：行距 <= 25 时 Jaccard 门槛降为
 *   DEDUP_CROSS_PASS_JACCARD，行距 <= DEDUP_CROSS_PASS_LINE_GAP 且共享 >= 1 个「具体」完整代码标识符（排除与文件名容器词干同名的标识符；
 *   点号链 receiver 须末段成员有交集或成员以普通词出现在另一侧）即合并；同 passId 保持严格门槛。
 *   同 passId 重复提交幂等（状态文件字节级不变）；合并以 mergedDetails 回传候选下标、命中规则与并集后的行区间。
 * - 批量接口：`record_votes` 在单次锁内逐条校验并写入全部合法票（非法票进 rejected，整批一次 revision）；`submit_candidates` 可顺带
 *   `coverageEntries` 与候选同锁写入（先候选后覆盖，任一条非法整批不落盘）。
 * - 三透镜投票状态机：0/1 票 → unverified；2/2 或 2/3 TP → verified 且封顶 medium；3/3 → verified high；
 *   totalVotes >= 2 且 tpVotes < 2 → rejected_false_positive。同一非空 voterId 投满多个透镜产生 `singleVoterWarnings`。
 * - 覆盖率：`skipped` 必须带 reason；`markCoverage` 后按 coverage[] 实时回写 `files[].coverageStatus`；
 *   `pending > 0` 的报告以 `INCOMPLETE_COVERAGE` 标注并给出遗漏清单；未知 target 报错附带合法 sliceId / 待覆盖 partId 样例；
 *   `includeCoverage: false` 时省略覆盖率明细表与逐条遗漏清单，仅保留告警与待覆盖计数。
 * - `render_report` 每条 finding 标题行显式带 `findingId`；`get_findings` 为只读增量查账（status / minSeverity 过滤 + offset / limit 分页的紧凑索引，
 *   或按 findingIds 批量取完整详情），与 render_report 共用 compareFindings 确定性排序与 revisionStamp，不改写台账。
 * - `revisionStamp` 为剔除墙钟字段后的确定性内容哈希，`renderedAt` 独立返回、不进入 markdown。
 *
 * 约束：仅使用 Node >= 22.18.0 可直接剥离的 erasable TypeScript 语法；仅依赖 `node:*` 与 `./types.ts`；
 * 外部命令一律 `execFileSync` 参数数组，不拼接 shell 字符串。
 */

import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Stats } from "node:fs";

import type {
  CandidateFindingInput,
  ConfidenceLevel,
  CoverageEntry,
  CoverageStatus,
  CoverageSummary,
  CoverageTargetKind,
  DecisiveLocationInput,
  DedupMatchRule,
  FileRef,
  FindingSeverity,
  InheritedResolutionStatus,
  InventoryFile,
  LedgerInit,
  LedgerState,
  MergedFindingDetail,
  RejectedSubmission,
  RelocationMeta,
  RenderedFinding,
  SlicePartRef,
  SnapshotFileMeta,
  StoredFinding,
  VerificationStatus,
  VoteLens,
  VoteRecord,
  VoteVerdict,
} from "./types.ts";
import {
  DEDUP_CROSS_PASS_JACCARD,
  DEDUP_CROSS_PASS_LINE_GAP,
  DEDUP_HIGH_SIMILARITY_JACCARD,
  DEDUP_HIGH_SIMILARITY_LINE_GAP,
  DEDUP_LINE_GAP,
  DEDUP_TITLE_JACCARD,
  DEFAULT_GET_FINDINGS_LIMIT,
  EFFORT_LEVELS,
  EMPTY_TREE_HASH,
  FINDING_SEVERITIES,
  INHERITED_RESOLUTION_STATUSES,
  LEDGER_SCHEMA_VERSION,
  MAX_GET_FINDINGS_IDS,
  MAX_GET_FINDINGS_LIMIT,
  MAX_EXISTING_CODE_CHARS,
  MAX_RECORD_VOTES,
  MAX_SUGGESTION_CODE_CHARS,
  REVIEW_MODES,
  VERIFICATION_STATUSES,
  VOTE_LENSES,
  VOTE_VERDICTS,
  assertPathWithinRepos,
  canonicalFileKey,
  canonicalRepoRoot,
  isPathWithin,
  locationKey,
  meetsMinSeverity,
  parsePartId,
  resolveFileRef,
  severityRank,
} from "./types.ts";
import { normalizeCodeSnippet, relocateLineInContent, type RelocateResult } from "./relocate.ts";

// ---------------------------------------------------------------------------
// 常量与对外类型
// ---------------------------------------------------------------------------

/** 锁文件 mtime 超过该时长即视为陈旧锁（持有进程异常退出遗留），允许回收。 */
export const STALE_LOCK_MS = 30_000;
/** 获取锁的最长等待时间；超时抛错而不是覆盖他人的锁。 */
export const LOCK_TIMEOUT_MS = 10_000;
const LOCK_BASE_BACKOFF_MS = 5;
const LOCK_MAX_BACKOFF_MS = 50;
/** 持锁令牌在写入前校验失败时的最大重试次数（重新 reload 后重放）。 */
const MAX_LOCK_LOST_RETRIES = 1;
const MAX_REJECTED_SUBMISSIONS = 1000;
const GIT_SHOW_MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const BLOB_CACHE_MAX_ENTRIES = 512;

const REVIEW_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
/** git ref / commit：不允许前导 `-`（防选项注入）与 `:`（与 `<rev>:<path>` 分隔符冲突）。 */
const GIT_REF_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_./~^-]*$/;
const COVERAGE_KINDS: readonly CoverageTargetKind[] = ["slice", "part", "file"];
const COVERAGE_STATUSES: readonly CoverageStatus[] = ["pending", "scanned", "skipped"];
/** 未知 coverage target 报错中列出的合法 sliceId / 待覆盖 partId 样例上限。 */
const COVERAGE_HINT_SAMPLES = 10;
/** 墙钟字段：参与持久化但不参与确定性内容哈希。 */
const VOLATILE_STATE_KEYS: ReadonlySet<string> = new Set(["createdAt", "updatedAt", "recordedAt", "receivedAt"]);
const STATUS_ORDER: Readonly<Record<VerificationStatus, number>> = { verified: 0, unverified: 1, rejected_false_positive: 2 };

export interface MarkCoverageEntry {
  target: string;
  repo?: string;
  status: "scanned" | "skipped";
  reason?: string;
}

export interface MarkCoverageResult {
  summary: CoverageSummary;
  state: LedgerState;
  /** 是否产生了实际变更（未变更则不写盘、不递增 revision）。 */
  changed: boolean;
}

export interface SubmitCandidatesInput {
  passId: string;
  reviewerModel?: string;
  findings: CandidateFindingInput[];
  /** 可选：与候选在同一次锁内顺带标记的 coverage 条目（与 mark_coverage 的 entries 同形）；任意一条非法则整批报错且不落盘。 */
  coverageEntries?: MarkCoverageEntry[];
}

export interface SubmitCandidatesResult {
  accepted: StoredFinding[];
  merged: string[];
  /** 被拒候选：`index` 为 findings[] 下标，`file` 为入参原文（可能为空串），`reason` 为拒因。 */
  rejected: Array<{ index: number; file: string; reason: string }>;
  /**
   * 合并摘要：按被并入的 findingId 去重（顺序与 merged 首次出现顺序一致），聚合全部并入候选的 findings[] 原始下标与命中规则；
   * startLine / endLine / title / category 为合并完成后的最终值（行区间取并集）。
   */
  mergedDetails: MergedFindingDetail[];
  /** 仅当入参提供了非空 coverageEntries 时附带的覆盖率汇总。 */
  coverageSummary?: CoverageSummary;
  state: LedgerState;
}

export interface RecordVoteInput {
  findingId: string;
  lens: VoteLens;
  verdict: VoteVerdict;
  decisiveLocation: DecisiveLocationInput;
  rationale: string;
  voterId?: string;
}

/** record_votes 的单条投票：字段与 record_vote 一致，`voterId` 缺省时继承顶层默认。 */
export type RecordVotesEntry = RecordVoteInput;

export interface RecordVotesInput {
  /** 1..MAX_RECORD_VOTES 项。 */
  votes: RecordVotesEntry[];
  /** 顶层默认投票者标识，票级 voterId 缺省时继承。 */
  voterId?: string;
}

/** 单条投票入账后的紧凑摘要（record_vote 与 record_votes 共用）。 */
export interface RecordVoteSummary {
  findingId: string;
  lens: VoteLens;
  verdict: VoteVerdict;
  revision: number;
  totalVotes: number;
  tpVotes: number;
  fpVotes: number;
  verificationStatus: VerificationStatus;
  confidence: ConfidenceLevel;
}

export interface RecordVotesResult {
  /** 已入账的投票（按入参顺序）。 */
  recorded: RecordVoteSummary[];
  /** 非法票：`index` 为 votes[] 下标，不阻断同批其他合法票。 */
  rejected: Array<{ index: number; findingId: string; lens: string; reason: string }>;
}

export interface InheritedResolutionInput {
  findingId: string;
  status: InheritedResolutionStatus;
  reason?: string;
}

export interface RenderReportOptions {
  /** 默认 true：被否决（rejected_false_positive）的 finding 不进入任何列表，仅计数。 */
  requireVerification?: boolean;
  /** 默认 "info"：低于该严重度的 finding 不进入报告列表（仍保留在台账）。 */
  minSeverity?: FindingSeverity;
  /** 默认 true：输出「覆盖率明细」表与逐条 pendingTargets 遗漏清单；false 仅保留 INCOMPLETE_COVERAGE 告警与待覆盖计数。 */
  includeCoverage?: boolean;
  /** 对 inheritedFindings 的处理结论，渲染时原子写入台账。 */
  markResolvedInherited?: InheritedResolutionInput[];
}

export interface RenderReportResult {
  revisionStamp: string;
  renderedAt: string;
  coverage: CoverageSummary;
  verifiedFindings: RenderedFinding[];
  unverifiedFindings: RenderedFinding[];
  filteredFalsePositives: number;
  singleVoterWarnings: string[];
  markdown: string;
  state: LedgerState;
}

interface LockedOutcome<T> {
  result: T;
  persist: boolean;
}

// ---------------------------------------------------------------------------
// 状态目录与路径
// ---------------------------------------------------------------------------

export function getStateDir(): string {
  const override = process.env.CODE_REVIEW_STATE_DIR;
  const dir = override !== undefined && override.trim() !== "" ? override : join(homedir(), ".local/state/harness-code-review");
  return resolve(dir);
}

export function assertValidReviewId(reviewId: unknown): string {
  if (typeof reviewId !== "string" || !REVIEW_ID_PATTERN.test(reviewId)) {
    throw new Error(`非法 reviewId: ${String(reviewId)}（仅允许字母、数字、-、_，以字母或数字开头，长度 1-128）`);
  }
  return reviewId;
}

export function getLedgerPath(reviewId: string): string {
  return join(getStateDir(), `${assertValidReviewId(reviewId)}.json`);
}

export function getLockPath(reviewId: string): string {
  return join(getStateDir(), `${assertValidReviewId(reviewId)}.lock`);
}

function ensureStateDir(): void {
  mkdirSync(getStateDir(), { recursive: true });
}

function temporaryPathFor(targetPath: string): string {
  return `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

/** 唯一临时文件 + fsync + rename 原子替换；任何失败都清理临时文件。 */
function writeAtomic(targetPath: string, data: string, mode: number): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmpPath = temporaryPathFor(targetPath);
  const fd = openSync(tmpPath, "wx", mode);
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmpPath, targetPath);
  } catch (error) {
    rmSync(tmpPath, { force: true });
    throw error;
  }
}

function nowIso(): string {
  return new Date().toISOString();
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function assertNonEmptyString(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${name} 必须是非空字符串`);
  }
  return value;
}

function normalizeOptionalString(value: unknown, name: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new Error(`${name} 必须是字符串`);
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

// ---------------------------------------------------------------------------
// 快照
// ---------------------------------------------------------------------------

/** 校验并归一化快照相对路径：拒绝绝对路径、`..` 穿透与超长分段。 */
function assertSafeRelativePath(path: unknown): string {
  if (typeof path !== "string" || path === "") throw new Error("file 不能为空");
  const unified = path.replace(/\\/g, "/");
  if (isAbsolute(path) || posix.isAbsolute(unified)) throw new Error(`不支持绝对路径作为快照相对路径: ${path}`);
  const segments = posix.normalize(unified).split("/");
  if (segments.includes("..")) throw new Error(`非法相对路径（禁止 ../ 穿越）: ${path}`);
  const normalized = segments.filter((segment) => segment !== "" && segment !== ".").join("/");
  if (normalized === "") throw new Error(`非法相对路径: ${path}`);
  for (const segment of normalized.split("/")) {
    if (Buffer.byteLength(segment) > 255) throw new Error(`路径分段过长（> 255 字节）: ${path}`);
  }
  return normalized;
}

function snapshotRepoDirName(repo: string): string {
  const safe = basename(repo).replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 32) || "repo";
  return `${safe}-${sha256Hex(repo).slice(0, 12)}`;
}

export function getSnapshotPath(reviewId: string, ref: FileRef): string {
  assertValidReviewId(reviewId);
  if (!ref || typeof ref.repo !== "string" || ref.repo === "") throw new Error("快照 FileRef.repo 不能为空");
  const relative = assertSafeRelativePath(ref.path);
  const root = join(getStateDir(), `${reviewId}.snapshot`);
  const target = join(root, snapshotRepoDirName(ref.repo), relative);
  if (!isPathWithin(root, target)) throw new Error(`快照路径越界: ${ref.path}`);
  return target;
}

export function countLines(text: string): number {
  if (text.length === 0) return 0;
  const parts = text.split("\n");
  if (parts[parts.length - 1] === "") parts.pop();
  return parts.length;
}

export function saveSnapshotFile(reviewId: string, ref: FileRef, content: string): SnapshotFileMeta {
  if (typeof content !== "string") throw new Error("快照内容必须是字符串");
  const relative = assertSafeRelativePath(ref.path);
  const fileRef: FileRef = { repo: ref.repo, path: relative };
  const target = getSnapshotPath(reviewId, fileRef);
  writeAtomic(target, content, 0o444);
  return {
    fileRef,
    sha256: sha256Hex(content),
    lineCount: countLines(content),
    byteLength: Buffer.byteLength(content, "utf8"),
    snapshotPath: target,
  };
}

export function readSnapshotFile(reviewId: string, ref: FileRef): string | null {
  const target = getSnapshotPath(reviewId, { repo: ref.repo, path: assertSafeRelativePath(ref.path) });
  if (!existsSync(target)) return null;
  return readFileSync(target, "utf8");
}

// ---------------------------------------------------------------------------
// 进程内 per-review 队列与跨进程排他锁
// ---------------------------------------------------------------------------

const reviewQueues = new Map<string, Promise<unknown>>();

/** 所有异步操作（markCoverage / submitCandidates / recordVote / renderReport）的入参校验错误均以 rejection 返回。 */
function queueKey(reviewId: string): string {
  return `${getStateDir()}\n${reviewId}`;
}

function enqueue<T>(reviewId: string, task: () => Promise<T>): Promise<T> {
  const key = queueKey(reviewId);
  const previous = reviewQueues.get(key) ?? Promise.resolve();
  const result = previous.then(() => task());
  const tail = result.catch(() => undefined);
  reviewQueues.set(key, tail);
  tail.then(() => {
    if (reviewQueues.get(key) === tail) reviewQueues.delete(key);
  });
  return result;
}

interface LockOwner {
  reviewId: string;
  pid: number;
  token: string;
  createdAt: string;
}

function readLockOwner(lockPath: string): LockOwner | undefined {
  try {
    const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as Partial<LockOwner> | null;
    if (parsed && typeof parsed.token === "string") return parsed as LockOwner;
  } catch {
    // 锁文件缺失或损坏：按无持有者处理
  }
  return undefined;
}

/** 锁是否陈旧（持有者进程已死或异常退出遗留）：返回陈旧锁当前的 Stats，供 `breakStaleLock` 做 TOCTOU 守卫；非陈旧 / 不存在返回 undefined。 */
export function lockIsStale(lockPath: string): Stats | undefined {
  const stats = statSync(lockPath, { throwIfNoEntry: false });
  return stats !== undefined && Date.now() - stats.mtimeMs > STALE_LOCK_MS ? stats : undefined;
}

/**
 * 回收陈旧锁。`staleStats` 必须是 `lockIsStale` 当时看到的 Stats：unlink 前再次 stat，仅当锁仍存在、仍陈旧且
 * inode + mtime 均与当时一致时才删除，避免在 `lockIsStale` → `breakStaleLock` 之间其他进程已回收重建的新锁被误删。
 */
export function breakStaleLock(lockPath: string, staleStats: Stats | undefined): void {
  if (staleStats === undefined) return;
  const current = statSync(lockPath, { throwIfNoEntry: false });
  if (current === undefined) return;
  if (Date.now() - current.mtimeMs <= STALE_LOCK_MS) return;
  if (current.ino !== staleStats.ino || current.mtimeMs !== staleStats.mtimeMs) return;
  try {
    unlinkSync(lockPath);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
}

function backoffDelayMs(attempt: number): number {
  const growth = Math.min(attempt * LOCK_BASE_BACKOFF_MS, LOCK_MAX_BACKOFF_MS);
  const jitter = Math.floor(Math.random() * LOCK_BASE_BACKOFF_MS * 2);
  return Math.min(growth + jitter, LOCK_MAX_BACKOFF_MS * 2);
}

async function acquireLock(reviewId: string): Promise<{ lockPath: string; token: string }> {
  ensureStateDir();
  const lockPath = getLockPath(reviewId);
  const token = randomUUID();
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (let attempt = 0; ; attempt += 1) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      try {
        const owner: LockOwner = { reviewId, pid: process.pid, token, createdAt: nowIso() };
        writeSync(fd, JSON.stringify(owner));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      if (readLockOwner(lockPath)?.token === token) return { lockPath, token };
      // 创建后即被其他进程回收重建：路径已不属于自己，不删除，直接重试
      continue;
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
      const staleStats = lockIsStale(lockPath);
      if (staleStats !== undefined) breakStaleLock(lockPath, staleStats);
    }
    if (Date.now() >= deadline) {
      throw new Error(`获取审查台账锁超时（${LOCK_TIMEOUT_MS}ms）: ${lockPath}（其他进程持有或异常退出遗留）`);
    }
    await sleep(backoffDelayMs(attempt));
  }
}

function releaseLock(lockPath: string, token: string): void {
  if (readLockOwner(lockPath)?.token !== token) return;
  try {
    unlinkSync(lockPath);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
}

function persistState(state: LedgerState): void {
  ensureStateDir();
  writeAtomic(getLedgerPath(state.reviewId), `${JSON.stringify(state, null, 2)}\n`, 0o600);
}

function commitMutation(state: LedgerState): void {
  state.revision += 1;
  state.updatedAt = nowIso();
}

/**
 * 在 per-review 进程内队列 + 跨进程排他锁内执行：reload → fn(state) 原地变更 → 按 persist 决定是否写回。
 * `fn` 必须是状态的纯函数（可基于重新 reload 的状态安全重放）。
 */
export function withReviewLock<T>(
  reviewId: string,
  fn: (state: LedgerState) => LockedOutcome<T> | Promise<LockedOutcome<T>>,
): Promise<T> {
  assertValidReviewId(reviewId);
  return enqueue(reviewId, async () => {
    for (let attempt = 0; ; attempt += 1) {
      const { lockPath, token } = await acquireLock(reviewId);
      try {
        const state = loadLedger(reviewId);
        const outcome = await fn(state);
        if (outcome.persist) {
          if (readLockOwner(lockPath)?.token !== token) {
            if (attempt < MAX_LOCK_LOST_RETRIES) continue;
            throw new Error(`审查台账锁在写入前被其他进程回收，放弃本次写入: ${reviewId}`);
          }
          persistState(state);
        }
        return outcome.result;
      } finally {
        releaseLock(lockPath, token);
      }
    }
  });
}

// ---------------------------------------------------------------------------
// 台账创建与读取
// ---------------------------------------------------------------------------

const COVERAGE_STATUS_SET: ReadonlySet<string> = new Set(COVERAGE_STATUSES);

function normalizeCoverageEntry(entry: CoverageEntry): CoverageEntry {
  if (!entry || typeof entry !== "object") throw new Error("coverage 条目必须是对象");
  const target = assertNonEmptyString(entry.target, "coverage.target");
  if (!COVERAGE_KINDS.includes(entry.kind)) throw new Error(`coverage.kind 非法: ${String(entry.kind)}`);
  if (!COVERAGE_STATUS_SET.has(entry.status)) throw new Error(`coverage.status 非法: ${String(entry.status)}`);
  const reason = normalizeOptionalString(entry.reason, "coverage.reason");
  if (entry.status === "skipped" && !reason) throw new Error(`coverage 条目 ${target} 为 skipped 但缺少 reason`);
  const normalized: CoverageEntry = {
    target,
    ...(entry.repo !== undefined ? { repo: canonicalRepoRoot(entry.repo) } : {}),
    kind: entry.kind,
    status: entry.status,
  };
  if (entry.status === "skipped" && reason) normalized.reason = reason;
  return normalized;
}

function normalizeRelatedRepos(repos: readonly string[] | undefined, repoPath: string): string[] {
  const result: string[] = [];
  for (const repo of repos ?? []) {
    const canonical = canonicalRepoRoot(assertNonEmptyString(repo, "relatedRepos[]"));
    if (canonical === repoPath || result.includes(canonical)) continue;
    result.push(canonical);
  }
  return result;
}

function normalizeHeadCommits(repoHeadCommits: Record<string, string> | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [repo, commit] of Object.entries(repoHeadCommits ?? {})) {
    result[canonicalRepoRoot(assertNonEmptyString(repo, "repoHeadCommits 键"))] = assertNonEmptyString(commit, "repoHeadCommits 值");
  }
  return result;
}

function existingLedgerError(path: string): Error {
  return new Error(`审查台账已存在: ${path}（reviewId 冲突，请发起新的 review）`);
}

/** 独占创建：已存在非原始台账时拒绝覆盖；原始台账（revision 0 且无 finding）允许被重建替换。 */
function createStateFileExclusive(state: LedgerState): void {
  ensureStateDir();
  const finalPath = getLedgerPath(state.reviewId);
  const tmpPath = join(getStateDir(), `${state.reviewId}.${process.pid}.${randomUUID()}.tmp`);
  const fd = openSync(tmpPath, "wx", 0o600);
  try {
    writeSync(fd, `${JSON.stringify(state, null, 2)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    try {
      linkSync(tmpPath, finalPath);
    } catch (error) {
      if (errorCode(error) !== "EEXIST") {
        // 文件系统不支持硬链接：退化为存在性检查 + 原子 rename
        if (existsSync(finalPath)) throw existingLedgerError(finalPath);
        renameSync(tmpPath, finalPath);
        return;
      }
      let existing: LedgerState | undefined;
      try {
        existing = loadLedger(state.reviewId);
      } catch {
        existing = undefined;
      }
      const pristine = existing && existing.revision === 0 && existing.findings.length === 0 && existing.rejectedSubmissions.length === 0;
      if (!pristine) throw existingLedgerError(finalPath);
      renameSync(tmpPath, finalPath);
    }
  } finally {
    rmSync(tmpPath, { force: true });
  }
}

export function createLedger(init: LedgerInit): LedgerState {
  if (!init || typeof init !== "object") throw new Error("createLedger 入参不能为空");
  assertValidReviewId(init.reviewId);
  if (!REVIEW_MODES.includes(init.mode)) throw new Error(`mode 非法: ${String(init.mode)}`);
  if (!EFFORT_LEVELS.includes(init.effort)) throw new Error(`effort 非法: ${String(init.effort)}`);
  const repoPath = canonicalRepoRoot(assertNonEmptyString(init.repoPath, "repoPath"));
  const now = nowIso();
  const state: LedgerState = {
    schemaVersion: LEDGER_SCHEMA_VERSION,
    reviewId: init.reviewId,
    mode: init.mode,
    effort: init.effort,
    repoPath,
    relatedRepos: normalizeRelatedRepos(init.relatedRepos, repoPath),
    baseRef: init.baseRef,
    headCommit: init.headCommit,
    isWorkingTree: Boolean(init.isWorkingTree),
    ...(init.sinceReviewId !== undefined ? { sinceReviewId: init.sinceReviewId } : {}),
    maxSliceTokens: init.maxSliceTokens,
    repoHeadCommits: normalizeHeadCommits(init.repoHeadCommits),
    repoSnapshots: { ...(init.repoSnapshots ?? {}) },
    files: [...(init.files ?? [])],
    slices: [...(init.slices ?? [])],
    coverage: (init.coverage ?? []).map(normalizeCoverageEntry),
    findings: [],
    inheritedFindings: [...(init.inheritedFindings ?? [])],
    rejectedSubmissions: [],
    revision: 0,
    createdAt: now,
    updatedAt: now,
  };
  createStateFileExclusive(state);
  return state;
}

export function loadLedger(reviewId: string): LedgerState {
  assertValidReviewId(reviewId);
  const path = getLedgerPath(reviewId);
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") throw new Error(`审查台账不存在: ${reviewId}（请先执行 code_review_inventory）`);
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`审查台账损坏（JSON 解析失败）: ${path}: ${(error as Error).message}`);
  }
  const state = parsed as Partial<LedgerState> | null;
  if (!state || typeof state !== "object") throw new Error(`审查台账损坏（非对象）: ${path}`);
  if (state.schemaVersion !== LEDGER_SCHEMA_VERSION) {
    throw new Error(`审查台账 schemaVersion 不支持: ${String(state.schemaVersion)}（期望 ${LEDGER_SCHEMA_VERSION}）`);
  }
  if (state.reviewId !== reviewId) throw new Error(`审查台账 reviewId 不匹配: 文件 ${String(state.reviewId)} ≠ 请求 ${reviewId}`);
  const loaded = state as LedgerState;
  loaded.findings ??= [];
  loaded.inheritedFindings ??= [];
  loaded.rejectedSubmissions ??= [];
  loaded.coverage ??= [];
  loaded.files ??= [];
  loaded.slices ??= [];
  loaded.relatedRepos ??= [];
  loaded.repoHeadCommits ??= {};
  loaded.repoSnapshots ??= {};
  return loaded;
}

// ---------------------------------------------------------------------------
// 文件内容与行数查找
// ---------------------------------------------------------------------------

const blobCache = new Map<string, string | null>();

function allowedRepos(state: LedgerState): string[] {
  return [state.repoPath, ...state.relatedRepos];
}

function findInventoryFile(state: LedgerState, ref: FileRef): InventoryFile | undefined {
  const key = canonicalFileKey(ref);
  return state.files.find((file) => file?.fileRef && canonicalFileKey(file.fileRef) === key);
}

function assertGitRefSafe(gitRef: string): void {
  if (!GIT_REF_PATTERN.test(gitRef)) throw new Error(`非法 git ref: ${gitRef}`);
}

/**
 * `git cat-file blob --end-of-options <gitRef>:./<relativePath>`：路径以 `./` 相对 cwd 解析，兼容 repoPath 为 monorepo 子目录；
 * 失败返回 null（非 git 仓、ref 不存在、路径不在该提交中）；`EMPTY_TREE_HASH` 恒为 null。
 */
function gitShowBlob(repo: string, gitRef: string, relativePath: string): string | null {
  assertGitRefSafe(gitRef);
  if (gitRef === EMPTY_TREE_HASH) return null;
  const cacheable = /^[0-9a-f]{40}$/.test(gitRef);
  const cacheKey = `${repo}\n${gitRef}\n${relativePath}`;
  if (cacheable && blobCache.has(cacheKey)) return blobCache.get(cacheKey) ?? null;
  let text: string | null = null;
  try {
    text = execFileSync("git", ["cat-file", "blob", "--end-of-options", `${gitRef}:./${relativePath}`], {
      cwd: repo,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: GIT_SHOW_MAX_BUFFER_BYTES,
    });
  } catch {
    text = null;
  }
  if (cacheable) {
    if (blobCache.size >= BLOB_CACHE_MAX_ENTRIES) blobCache.clear();
    blobCache.set(cacheKey, text);
  }
  return text;
}

/** 非 git 关联仓回退：经边界校验后读取磁盘文件（符号链接逃逸会被 assertPathWithinRepos 拒绝）。 */
function readDiskFile(ref: FileRef): string | null {
  try {
    const real = assertPathWithinRepos(join(ref.repo, ref.path), [ref.repo]);
    if (!statSync(real).isFile()) return null;
    return readFileSync(real, "utf8");
  } catch {
    return null;
  }
}

function countDiskFile(ref: FileRef): number | null {
  const content = readDiskFile(ref);
  return content === null ? null : countLines(content);
}

/** committed review 的 pinned 提交（关联仓取 repoHeadCommits，主仓回退 headCommit）；非 git 关联仓为 undefined。 */
function pinnedCommitOf(state: LedgerState, repo: string): string | undefined {
  return state.repoHeadCommits[repo] ?? (repo === state.repoPath ? state.headCommit : undefined);
}

function lookupLineCount(state: LedgerState, ref: FileRef): number | null {
  const key = canonicalFileKey(ref);
  const inventory = findInventoryFile(state, ref);
  if (state.isWorkingTree) {
    const snapshot = state.repoSnapshots[key];
    if (snapshot && Number.isInteger(snapshot.lineCount)) return snapshot.lineCount;
    if (inventory && Number.isInteger(inventory.lineCount)) return inventory.lineCount;
    return countDiskFile(ref);
  }
  const content = lookupFileContent(state, ref);
  if (content !== null) return countLines(content);
  if (inventory && Number.isInteger(inventory.lineCount)) return inventory.lineCount;
  // committed 快照隔离：已登记 git 仓在 blob 与 inventory 均未命中时视为不可用，绝不回退工作区磁盘；
  // 仅非 git 关联仓（无 pinned 提交）回退磁盘
  return pinnedCommitOf(state, ref.repo) === undefined ? countDiskFile(ref) : null;
}

/**
 * 解析文件完整内容（行号校准用）：working tree 取快照文件、缺失时读磁盘；committed 取 pinned 提交 blob（已删除文件取 baseRef 旧 blob）。
 * 无法解析返回 null，调用方据此决定跳过校准或拒绝。
 */
function lookupFileContent(state: LedgerState, ref: FileRef): string | null {
  if (state.isWorkingTree) {
    const snapshot = readSnapshotFile(state.reviewId, ref);
    if (snapshot !== null) return snapshot;
    return readDiskFile(ref);
  }
  const inventory = findInventoryFile(state, ref);
  if (inventory?.status === "deleted") {
    return gitShowBlob(ref.repo, state.baseRef, inventory.oldFileRef?.path ?? ref.path);
  }
  const commit = pinnedCommitOf(state, ref.repo);
  if (commit) {
    const content = gitShowBlob(ref.repo, commit, ref.path);
    if (content !== null) return content;
  }
  // 与 lookupLineCount 的 committed 快照隔离一致：仅非 git 关联仓回退磁盘
  return commit === undefined ? readDiskFile(ref) : null;
}

function resolveRegisteredFileRef(state: LedgerState, input: { repo?: string; file: string }): FileRef {
  return resolveFileRef({ repo: input.repo, file: input.file }, allowedRepos(state));
}

// ---------------------------------------------------------------------------
// 覆盖率
// ---------------------------------------------------------------------------

export function summarizeCoverage(entries: readonly CoverageEntry[]): CoverageSummary {
  let scanned = 0;
  let skipped = 0;
  const pendingTargets: string[] = [];
  for (const entry of entries) {
    if (entry.status === "scanned") scanned += 1;
    else if (entry.status === "skipped") skipped += 1;
    else pendingTargets.push(entry.repo ? `${entry.repo}:${entry.target}` : entry.target);
  }
  return { total: entries.length, scanned, skipped, pending: pendingTargets.length, pendingTargets };
}

interface NormalizedCoverageMark {
  target: string;
  repo?: string;
  status: "scanned" | "skipped";
  reason?: string;
}

function validateCoverageMark(mark: MarkCoverageEntry): NormalizedCoverageMark {
  if (!mark || typeof mark !== "object") throw new Error("coverage 条目必须是对象");
  const target = assertNonEmptyString(mark.target, "target");
  if (mark.status !== "scanned" && mark.status !== "skipped") throw new Error(`status 非法: ${String(mark.status)}（仅允许 scanned / skipped）`);
  const repo = normalizeOptionalString(mark.repo, "repo");
  const reason = normalizeOptionalString(mark.reason, "reason");
  if (mark.status === "skipped" && !reason) throw new Error(`coverage target ${target} 为 skipped 但缺少 reason`);
  return { target, ...(repo ? { repo } : {}), status: mark.status, ...(mark.status === "skipped" && reason ? { reason } : {}) };
}

function tryResolveRegisteredFile(state: LedgerState, target: string, repo: string | undefined): FileRef | undefined {
  const path = parsePartId(target).path;
  try {
    const ref = resolveRegisteredFileRef(state, { repo, file: path });
    return findInventoryFile(state, ref) ? ref : undefined;
  } catch {
    return undefined;
  }
}

/** 解析 coverage target：精确命中（sliceId / partId / 文件路径）；文件路径与 sliceId 均联动其全部 partId 条目，不额外膨胀条目。 */
function resolveCoverageTargets(state: LedgerState, mark: NormalizedCoverageMark): CoverageEntry[] {
  const repo = mark.repo ? canonicalRepoRoot(mark.repo) : undefined;
  if (repo && !allowedRepos(state).includes(repo)) throw new Error(`repo 未登记: ${mark.repo}`);
  const direct = state.coverage.filter(
    (entry) => entry.target === mark.target && (repo === undefined || entry.repo === undefined || entry.repo === repo),
  );
  if (direct.length > 0) {
    if (repo === undefined && new Set(direct.map((entry) => entry.repo)).size > 1) {
      throw new Error(`coverage target 歧义: "${mark.target}" 在多个已登记仓库中存在，请显式指定 repo`);
    }
    return direct;
  }
  // 显式 partId（path#partN）必须精确命中：不存在的分片不得回退为整文件联动而误标全部 part
  if (parsePartId(mark.target).part !== undefined) throw new Error(unknownCoverageTargetMessage(state, mark.target, repo));
  const fileRef = tryResolveRegisteredFile(state, mark.target, repo);
  if (fileRef) {
    const partPrefix = `${fileRef.path}#part`;
    const related = state.coverage.filter(
      (entry) =>
        (entry.repo === undefined || entry.repo === fileRef.repo) &&
        (entry.target === fileRef.path || (entry.kind === "part" && entry.target.startsWith(partPrefix))),
    );
    // 真实 buildInventory 的 coverage 仅含 kind=part 条目：命中即联动全部 partId，不再额外新增 kind=file 条目
    if (related.length > 0) return related;
    const fileEntry: CoverageEntry = { target: fileRef.path, repo: fileRef.repo, kind: "file", status: "pending" };
    state.coverage.push(fileEntry);
    return [fileEntry];
  }
  const slice = state.slices.find((item) => item.sliceId === mark.target);
  if (slice) {
    const parts: SlicePartRef[] = Array.isArray(slice.parts) ? slice.parts : [];
    const linked = state.coverage.filter(
      (entry) =>
        entry.target === slice.sliceId ||
        parts.some((part) => entry.target === part.partId && (entry.repo === undefined || entry.repo === part.fileRef.repo)),
    );
    // 已有 slice 或其分片条目：联动更新，不新建；两者皆空（纯合成台账）才回退创建 kind=slice 条目
    if (linked.length > 0) return linked;
    const entry: CoverageEntry = { target: slice.sliceId, kind: "slice", status: "pending" };
    state.coverage.push(entry);
    return [entry];
  }
  throw new Error(unknownCoverageTargetMessage(state, mark.target, repo));
}

/** 未知 target 的报错：附带全部 sliceId 与最多 COVERAGE_HINT_SAMPLES 个待覆盖 partId 样例，减少模型盲试轮次。 */
function unknownCoverageTargetMessage(state: LedgerState, target: string, repo: string | undefined): string {
  const multiRepo = allowedRepos(state).length > 1;
  const label = (entry: CoverageEntry): string => (multiRepo && entry.repo ? `${entry.target} @${entry.repo}` : entry.target);
  const sliceIds = state.slices.map((item) => item.sliceId).slice(0, COVERAGE_HINT_SAMPLES);
  const pendingParts = state.coverage.filter((entry) => entry.kind === "part" && entry.status === "pending");
  const parts = pendingParts.slice(0, COVERAGE_HINT_SAMPLES).map(label);
  const samples: string[] = [];
  if (sliceIds.length > 0) samples.push(`合法 sliceId: ${sliceIds.join(", ")}`);
  if (parts.length > 0) samples.push(`待覆盖 partId 样例（${parts.length}/${pendingParts.length}）: ${parts.join(", ")}`);
  samples.push("也可直接传已登记文件相对路径以联动其全部分片；多仓同名路径时显式指定 repo");
  return `未知 coverage target: ${target}${repo ? `@${repo}` : ""}（不在切片 / 分片 / 已登记文件中）。${samples.join("；")}`;
}

/**
 * 依据 coverage[] 重算每个登记文件的 coverageStatus：关联条目全 skipped → skipped；无 pending 且含 scanned → scanned；
 * 存在 pending → pending。没有关联条目的文件保持原状。返回是否有变更。
 */
function syncFileCoverageStatus(state: LedgerState): boolean {
  let changed = false;
  for (const file of state.files) {
    const partIds = new Set(Array.isArray(file.partIds) ? file.partIds : []);
    const related = state.coverage.filter(
      (entry) => (entry.repo === undefined || entry.repo === file.fileRef.repo) && (partIds.has(entry.target) || entry.target === file.fileRef.path),
    );
    if (related.length === 0) continue;
    const next: CoverageStatus = related.every((entry) => entry.status === "skipped")
      ? "skipped"
      : related.some((entry) => entry.status === "pending")
        ? "pending"
        : "scanned";
    if (file.coverageStatus !== next) {
      file.coverageStatus = next;
      changed = true;
    }
  }
  return changed;
}

/** 在已持锁的 state 上应用一组 coverage 标记（不 commit、不 persist）；任一 target 未知即抛错，调用方据此放弃整批写入。 */
function applyCoverageMarks(state: LedgerState, marks: readonly NormalizedCoverageMark[]): boolean {
  const now = nowIso();
  let changed = false;
  const touched = new Set<CoverageEntry>();
  for (const mark of marks) {
    for (const entry of resolveCoverageTargets(state, mark)) {
      if (touched.has(entry)) continue;
      touched.add(entry);
      const nextReason = mark.status === "skipped" ? mark.reason : undefined;
      if (entry.status === mark.status && (entry.reason ?? undefined) === nextReason) continue;
      entry.status = mark.status;
      if (nextReason) entry.reason = nextReason;
      else delete entry.reason;
      entry.updatedAt = now;
      changed = true;
    }
  }
  if (changed && syncFileCoverageStatus(state)) changed = true;
  return changed;
}

export async function markCoverage(reviewId: string, entries: MarkCoverageEntry[]): Promise<MarkCoverageResult> {
  assertValidReviewId(reviewId);
  if (!Array.isArray(entries)) throw new Error("entries 必须是数组");
  const marks = entries.map(validateCoverageMark);
  return withReviewLock(reviewId, (state) => {
    const changed = applyCoverageMarks(state, marks);
    if (changed) commitMutation(state);
    return { result: { summary: summarizeCoverage(state.coverage), state, changed }, persist: changed };
  });
}

// ---------------------------------------------------------------------------
// candidate 去重与入账
// ---------------------------------------------------------------------------

/** 归一化标题 token：CJK 连续段按字符二元组；拉丁 / 数字 / 下划线 / 点号组成的运行同时保留完整标识符与拆词。 */
interface TitleTokens {
  /** 参与 Jaccard 的全部 token（完整标识符 + 拆词 + CJK bigram）。 */
  tokens: Set<string>;
  /** >= 4 字符且含驼峰边界 / 下划线 / 点号的完整代码标识符（小写），用于跨 pass 共享标识符判定。 */
  identifiers: Set<string>;
  /** 以完整原文形态（不含点号的复合标识符，或整条点号链）出现在标题中的标识符（小写），是 identifiers 的子集。 */
  standaloneIdentifiers: Set<string>;
  /** 点号链 receiver（去掉透明单例段后的非末段前缀链，小写）→ 末段成员名（小写）集合。 */
  dottedTerminalMembers: Map<string, Set<string>>;
}

const IDENTIFIER_PATTERN = /[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)*/g;
const LOWER_DIGIT = /[a-z0-9]/;
const UPPER = /[A-Z]/;
const LOWER = /[a-z]/;
/** 点号链中仅作单例访问用途、不承载具体成员语义的透明段：推导 receiver → 末段成员时跳过（如 FileEnv.shared.download 的 shared）。 */
const TRANSPARENT_CHAIN_SEGMENTS: ReadonlySet<string> = new Set(["shared", "default", "instance", "current", "singleton", "global", "companion"]);
/** 容器 / 类型命名风格的文件名词干后缀（长的在前，保证 Tests 先于 Test、Utils 先于 Util 匹配）。 */
const CONTAINER_NAME_SUFFIXES = ["Manager", "Service", "Controller", "Handler", "Ability", "Utils", "Util", "Helper", "Cleaner", "Storage", "Tests", "Test", "Spec"];
const CONTAINER_NAME_SUFFIX_PATTERN = new RegExp(`(?:${CONTAINER_NAME_SUFFIXES.join("|")})$`);
const NO_IDENTIFIERS: ReadonlySet<string> = new Set();

/** 按下划线 / 点号与驼峰边界（aB、HTTPServer、a2）拆分标识符，保留原始大小写。 */
function splitIdentifierWords(raw: string): string[] {
  const words: string[] = [];
  for (const segment of raw.split(/[._]/)) {
    let start = 0;
    for (let index = 1; index < segment.length; index += 1) {
      const prev = segment[index - 1];
      const cur = segment[index];
      const next = segment[index + 1] ?? "";
      const boundary = (LOWER_DIGIT.test(prev) && UPPER.test(cur)) || (UPPER.test(prev) && UPPER.test(cur) && LOWER.test(next));
      if (boundary) {
        words.push(segment.slice(start, index));
        start = index;
      }
    }
    if (start < segment.length) words.push(segment.slice(start));
  }
  return words.filter((word) => word !== "");
}

function titleTokens(title: string): TitleTokens {
  const text = title.normalize("NFKC");
  const tokens = new Set<string>();
  const identifiers = new Set<string>();
  const standaloneIdentifiers = new Set<string>();
  const dottedTerminalMembers = new Map<string, Set<string>>();
  const markIdentifier = (raw: string): boolean => {
    const words = splitIdentifierWords(raw);
    const compound = words.length > 1 || raw.includes("_") || raw.includes(".");
    const whole = raw.toLowerCase();
    if (compound && whole.length >= 4) identifiers.add(whole);
    for (const word of words) {
      const lower = word.toLowerCase();
      if (lower !== whole) tokens.add(lower);
    }
    return compound;
  };
  /** 点号链 x.y.z 记为 receiver x → 末段 z 与 x.y → 末段 z（透明段跳过），用于同 receiver 成员交集判定。 */
  const recordDottedChain = (raw: string): void => {
    const segments = raw.toLowerCase().split(".");
    const terminal = segments[segments.length - 1];
    const receivers: string[] = [];
    for (const segment of segments.slice(0, -1)) {
      if (TRANSPARENT_CHAIN_SEGMENTS.has(segment)) continue;
      receivers.push(segment);
      const key = receivers.join(".");
      const members = dottedTerminalMembers.get(key);
      if (members) members.add(terminal);
      else dottedTerminalMembers.set(key, new Set([terminal]));
    }
  };
  for (const match of text.matchAll(IDENTIFIER_PATTERN)) {
    const raw = match[0];
    const whole = raw.toLowerCase();
    tokens.add(whole);
    if (!markIdentifier(raw)) continue;
    // 整条点号链 / 不含点号的复合标识符以完整原文形态出现 → standalone
    if (identifiers.has(whole)) standaloneIdentifiers.add(whole);
    if (!raw.includes(".")) continue;
    recordDottedChain(raw);
    // 点号分段（如 LAYOUT_SPECS.starter 中的 LAYOUT_SPECS）也视为可共享的完整标识符
    for (const segment of raw.split(".")) if (segment !== raw) markIdentifier(segment);
  }
  for (const match of text.matchAll(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu)) {
    const run = match[0];
    if (run.length === 1) tokens.add(run);
    for (let index = 0; index + 1 < run.length; index += 1) tokens.add(run.slice(index, index + 2));
  }
  return { tokens, identifiers, standaloneIdentifiers, dottedTerminalMembers };
}

function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) if (b.has(token)) intersection += 1;
  return intersection / (a.size + b.size - intersection);
}

function sharesIdentifier(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  for (const identifier of a) if (b.has(identifier)) return true;
  return false;
}

/**
 * 文件名推导出的「泛容器标识符」集合（小写）：仅 basename 去扩展名后以大写字母开头（类型 / 容器命名风格，如 FileEnvManager.swift、
 * Modules/KVStorage.swift）时生成，含原词干与去掉容器后缀后仍非空的词干；
 * 小驼峰动词函数同名文件（如 buildMultiGraph.ts）不生成任何泛标识符，避免误杀同名函数。
 */
function fileGenericContainerIdentifiers(filePath: string): Set<string> {
  const generic = new Set<string>();
  const stem = (filePath.split(/[\\/]/).pop() ?? filePath).replace(/(?:\.[^.]+)+$/, "");
  if (!/^[A-Z]/.test(stem)) return generic;
  generic.add(stem.toLowerCase());
  const stripped = stem.replace(CONTAINER_NAME_SUFFIX_PATTERN, "");
  if (stripped !== "") generic.add(stripped.toLowerCase());
  return generic;
}

/**
 * 规则 3 的「具体标识符」共享判定：共享标识符不在文件名泛容器集合内，且满足其一：
 * - 至少一侧以完整形态 standalone 出现（如 KVStorage.setItem、buildMultiGraph、SHIFTED_LAYOUT_PREFIXES）；
 * - 两侧均仅作点号链 receiver：末段成员有交集（KVStorage.setItem vs KVStorage.setItem），
 *   或一侧末段成员以普通词出现在另一侧 tokens 中（LAYOUT_SPECS.starter vs LAYOUT_SPECS.top_bottom 的 starter）。
 * 仅共享类名词干（FileEnv.useDownloader vs FileEnv.deinit、裸 KVStorage）或同 receiver 互斥成员（CacheStore.read vs CacheStore.evict）时不合并。
 */
function sharesSpecificCrossPassIdentifier(existing: TitleTokens, incoming: TitleTokens, generic: ReadonlySet<string>): boolean {
  for (const identifier of incoming.identifiers) {
    if (!existing.identifiers.has(identifier) || generic.has(identifier)) continue;
    if (existing.standaloneIdentifiers.has(identifier) || incoming.standaloneIdentifiers.has(identifier)) return true;
    const existingMembers = existing.dottedTerminalMembers.get(identifier) ?? NO_IDENTIFIERS;
    const incomingMembers = incoming.dottedTerminalMembers.get(identifier) ?? NO_IDENTIFIERS;
    if (sharesIdentifier(existingMembers, incomingMembers)) return true;
    for (const member of existingMembers) if (incoming.tokens.has(member)) return true;
    for (const member of incomingMembers) if (existing.tokens.has(member)) return true;
  }
  return false;
}

/** 两个闭区间的行间距：重叠或相邻为 0。 */
function intervalGap(aStart: number, aEnd: number, bStart: number, bEnd: number): number {
  if (aStart > bEnd) return aStart - bEnd - 1;
  if (bStart > aEnd) return bStart - aEnd - 1;
  return 0;
}

function normalizeCategory(category: string): string {
  return category.trim().toLowerCase();
}

/**
 * 确定性去重，返回命中的规则（无命中为 null）：
 * - 规则 1（所有 pass，严格）：同文件 + 同 category + 行距 <= DEDUP_LINE_GAP + 标题 Jaccard >= DEDUP_TITLE_JACCARD；
 * - 规则 2（所有 pass）：行距 <= DEDUP_HIGH_SIMILARITY_LINE_GAP + 标题高度相似（不要求 category）；跨 pass 门槛放宽到 DEDUP_CROSS_PASS_JACCARD；
 * - 规则 3（仅不同 passId）：行距 <= DEDUP_CROSS_PASS_LINE_GAP 且共享至少 1 个具体完整代码标识符（见 sharesSpecificCrossPassIdentifier）。
 * 同 pass 保留严格门槛，避免同一 pass 故意报的同位置不同缺陷被误合并。
 */
function matchDuplicateRule(
  existing: StoredFinding,
  ref: FileRef,
  category: string,
  startLine: number,
  endLine: number,
  tokens: TitleTokens,
  crossPass: boolean,
): DedupMatchRule | null {
  if (canonicalFileKey(existing.fileRef) !== canonicalFileKey(ref)) return null;
  const gap = intervalGap(existing.startLine, existing.endLine, startLine, endLine);
  const existingTokens = titleTokens(existing.title);
  const similarity = jaccard(existingTokens.tokens, tokens.tokens);
  if (normalizeCategory(existing.category) === normalizeCategory(category) && gap <= DEDUP_LINE_GAP && similarity >= DEDUP_TITLE_JACCARD) return "rule1_same_category";
  if (gap <= DEDUP_HIGH_SIMILARITY_LINE_GAP && similarity >= (crossPass ? DEDUP_CROSS_PASS_JACCARD : DEDUP_HIGH_SIMILARITY_JACCARD)) return "rule2_high_similarity";
  if (crossPass && gap <= DEDUP_CROSS_PASS_LINE_GAP && sharesSpecificCrossPassIdentifier(existingTokens, tokens, fileGenericContainerIdentifiers(ref.path))) {
    return "rule3_cross_pass_identifier";
  }
  return null;
}

function allocateFindingId(state: LedgerState, ref: FileRef, category: string, startLine: number, endLine: number, title: string): string {
  const base = sha256Hex(
    [state.reviewId, canonicalFileKey(ref), normalizeCategory(category), String(startLine), String(endLine), title.normalize("NFKC").toLowerCase()].join("\n"),
  ).slice(0, 12);
  let findingId = `F-${base}`;
  for (let suffix = 2; state.findings.some((finding) => finding.findingId === findingId); suffix += 1) {
    findingId = `F-${base}-${suffix}`;
  }
  return findingId;
}

type IngestOutcome =
  | { kind: "accepted"; finding: StoredFinding }
  | { kind: "merged"; findingId: string; changed: boolean; matchRule: DedupMatchRule }
  | { kind: "rejected"; reason: string; file: string };

/** ingestCandidate 的提交上下文：`resubmittedFindingIds` 为本次调用开始前已含该 passId 的 finding，`crossPassCandidateIds` 为本次调用开始前由其他 pass 报过、尚未含该 passId 的 finding（避免同批首次合并后剥夺同批后续候选的跨 pass 去重资格）。 */
interface IngestContext {
  passId: string;
  reviewerModel?: string;
  resubmittedFindingIds: ReadonlySet<string>;
  crossPassCandidateIds: ReadonlySet<string>;
}

function ingestCandidate(
  state: LedgerState,
  context: IngestContext,
  raw: CandidateFindingInput,
): IngestOutcome {
  const rejected = (reason: string): IngestOutcome => ({ kind: "rejected", reason, file: typeof raw?.file === "string" ? raw.file : "" });
  if (!raw || typeof raw !== "object") return rejected("finding 必须是对象");
  for (const field of ["title", "category", "description", "evidence", "file"] as const) {
    if (typeof raw[field] !== "string" || raw[field].trim() === "") return rejected(`${field} 不能为空`);
  }
  if (raw.suggestedFix !== undefined && typeof raw.suggestedFix !== "string") return rejected("suggestedFix 必须是字符串");
  if (raw.existingCode !== undefined && typeof raw.existingCode !== "string") return rejected("existingCode 必须是字符串");
  if (raw.suggestionCode !== undefined && typeof raw.suggestionCode !== "string") return rejected("suggestionCode 必须是字符串");
  if (raw.existingCode !== undefined && raw.existingCode.length > MAX_EXISTING_CODE_CHARS) {
    return rejected(`existingCode 超长: ${raw.existingCode.length} 字符（上限 ${MAX_EXISTING_CODE_CHARS}），请仅保留问题处最关键的代码行`);
  }
  if (raw.suggestionCode !== undefined && raw.suggestionCode.length > MAX_SUGGESTION_CODE_CHARS) {
    return rejected(`suggestionCode 超长: ${raw.suggestionCode.length} 字符（上限 ${MAX_SUGGESTION_CODE_CHARS}），请仅保留修复后的最关键代码行`);
  }
  if (!FINDING_SEVERITIES.includes(raw.severity)) return rejected(`severity 非法: ${String(raw.severity)}`);
  if (!Number.isInteger(raw.startLine) || (raw.startLine as number) < 1) return rejected(`startLine 非法: ${String(raw.startLine)}`);
  const startLine = raw.startLine as number;
  const endLine = raw.endLine === undefined ? startLine : raw.endLine;
  if (!Number.isInteger(endLine) || (endLine as number) < startLine) {
    return rejected(`endLine 非法: ${String(raw.endLine)}（须为 >= startLine 的整数）`);
  }

  let ref: FileRef;
  try {
    ref = resolveRegisteredFileRef(state, { repo: raw.repo, file: raw.file });
  } catch (error) {
    return rejected(`文件身份非法: ${(error as Error).message}`);
  }
  const lineCount = lookupLineCount(state, ref);
  if (lineCount === null) {
    return rejected(`无法确定文件内容与行数（不在快照 / 已登记 git blob / 仓库磁盘文件中）: ${canonicalFileKey(ref)}`);
  }
  // 0 字节空文件允许以第 1 行定位，避免把空文件判为无处可报
  const maxLine = Math.max(1, lineCount);
  if ((endLine as number) > maxLine) {
    return rejected(`行号越界: ${startLine}-${String(endLine)} 超出文件行数 ${lineCount}（${canonicalFileKey(ref)}）`);
  }

  // 确定性行号校准：给出 existingCode 且文件内容可解析时，先校准再去重；歧义 / 未命中一律拒收，绝不静默选一处
  const existingCode = normalizeCodeSnippet(raw.existingCode).length > 0 ? (raw.existingCode as string) : undefined;
  let relocation: RelocationMeta | undefined;
  let resolvedStart = startLine;
  let resolvedEnd = endLine as number;
  if (existingCode) {
    const content = lookupFileContent(state, ref);
    if (content !== null) {
      const relocated = relocateLineInContent({ fileContent: content, reportedLine: startLine, reportedEndLine: resolvedEnd, existingCode });
      if (!relocated.ok) {
        return rejected(
          `existingCode 行号校准失败（${relocated.reason}）: ${startLine}-${String(endLine)} ${describeRelocationFailure(relocated.reason, canonicalFileKey(ref))}`,
        );
      }
      resolvedStart = relocated.line;
      resolvedEnd = relocated.endLine ?? resolvedEnd;
      relocation = relocated.relocation;
    }
  }

  const category = raw.category.trim();
  const tokens = titleTokens(raw.title);
  const now = nowIso();
  let match: StoredFinding | undefined;
  let matchRule: DedupMatchRule | null = null;
  for (const existing of state.findings) {
    matchRule = matchDuplicateRule(existing, ref, category, resolvedStart, resolvedEnd, tokens, context.crossPassCandidateIds.has(existing.findingId));
    if (matchRule) {
      match = existing;
      break;
    }
  }
  if (match && matchRule) {
    // 既有 finding 在本次调用前已由同一 pass 报过 → 幂等重提（不再按规则 1/2 标注）
    if (context.resubmittedFindingIds.has(match.findingId)) matchRule = "idempotent";
    let changed = false;
    if (!match.reportedByPasses.includes(context.passId)) {
      match.reportedByPasses.push(context.passId);
      changed = true;
    }
    if (context.reviewerModel && !match.reviewerModels.includes(context.reviewerModel)) {
      match.reviewerModels.push(context.reviewerModel);
      changed = true;
    }
    if (severityRank(raw.severity) > severityRank(match.severity)) {
      match.severity = raw.severity;
      changed = true;
    }
    if (resolvedStart < match.startLine || resolvedEnd > match.endLine) {
      match.startLine = Math.min(resolvedStart, match.startLine);
      match.endLine = Math.max(resolvedEnd, match.endLine);
      changed = true;
    }
    if (!match.suggestedFix && raw.suggestedFix) {
      match.suggestedFix = raw.suggestedFix;
      changed = true;
    }
    if (!match.existingCode && existingCode) {
      match.existingCode = existingCode;
      changed = true;
    }
    if (!match.suggestionCode && raw.suggestionCode) {
      match.suggestionCode = raw.suggestionCode;
      changed = true;
    }
    if (!match.relocation && relocation) {
      match.relocation = relocation;
      changed = true;
    }
    if (changed) match.updatedAt = now;
    return { kind: "merged", findingId: match.findingId, changed, matchRule };
  }

  const finding: StoredFinding = {
    findingId: allocateFindingId(state, ref, category, resolvedStart, resolvedEnd, raw.title),
    reviewId: state.reviewId,
    category,
    severity: raw.severity,
    title: raw.title.trim(),
    description: raw.description,
    ...(raw.suggestedFix ? { suggestedFix: raw.suggestedFix } : {}),
    ...(existingCode ? { existingCode } : {}),
    ...(raw.suggestionCode ? { suggestionCode: raw.suggestionCode } : {}),
    ...(relocation ? { relocation } : {}),
    evidence: raw.evidence,
    fileRef: ref,
    startLine: resolvedStart,
    endLine: resolvedEnd,
    reportedByPasses: [context.passId],
    reviewerModels: context.reviewerModel ? [context.reviewerModel] : [],
    votes: {},
    verificationStatus: "unverified",
    confidence: "unverified",
    createdAt: now,
    updatedAt: now,
  };
  state.findings.push(finding);
  return { kind: "accepted", finding };
}

type RejectionRecord = { index: number; file: string; reason: string };

/** 行号校准失败的可操作提示。 */
function describeRelocationFailure(reason: RelocateResult["reason"], where: string): string {
  switch (reason) {
    case "ambiguous":
      return `existingCode 在 ${where} 中多处出现，无法唯一定位；请补充前后文使片段唯一，或去掉 existingCode 仅按行号提交`;
    case "not_found":
      return `existingCode 在 ${where} 中未找到；请原样粘贴问题处现有代码（不含 diff 标记亦可）后重试`;
    case "out_of_range":
      return `行号超出 ${where} 文件范围；请核对文件与行号`;
    default:
      return `无法在 ${where} 中定位（${String(reason)}）`;
  }
}

/**
 * 投票 / 候选共用：给出 existingCode 时总是校准。content 为 null 表示文件内容不可解析，调用方自行决定跳过或拒绝。
 */
function relocateAgainstContent(
  content: string,
  where: string,
  location: { line: number; existingCode?: string },
): { line: number; relocation?: RelocationMeta } {
  const existingCode = location.existingCode;
  if (existingCode === undefined || normalizeCodeSnippet(existingCode).length === 0) return { line: location.line };
  const result = relocateLineInContent({ fileContent: content, reportedLine: location.line, existingCode });
  if (!result.ok) throw new Error(describeRelocationFailure(result.reason, where));
  return result.relocation ? { line: result.line, relocation: result.relocation } : { line: result.line };
}

function recordRejections(state: LedgerState, passId: string, rejections: RejectionRecord[]): boolean {
  const now = nowIso();
  let changed = false;
  for (const rejection of rejections) {
    const duplicate = state.rejectedSubmissions.some(
      (item) => item.passId === passId && item.index === rejection.index && item.file === rejection.file && item.reason === rejection.reason,
    );
    if (duplicate) continue;
    const record: RejectedSubmission = { passId, index: rejection.index, file: rejection.file, reason: rejection.reason, receivedAt: now };
    state.rejectedSubmissions.push(record);
    changed = true;
  }
  if (changed && state.rejectedSubmissions.length > MAX_REJECTED_SUBMISSIONS) {
    state.rejectedSubmissions.splice(0, state.rejectedSubmissions.length - MAX_REJECTED_SUBMISSIONS);
  }
  return changed;
}

export async function submitCandidates(reviewId: string, input: SubmitCandidatesInput): Promise<SubmitCandidatesResult> {
  assertValidReviewId(reviewId);
  if (!input || typeof input !== "object") throw new Error("submitCandidates 入参不能为空");
  const passId = assertNonEmptyString(input.passId, "passId");
  if (!Array.isArray(input.findings)) throw new Error("findings 必须是数组");
  const reviewerModel = normalizeOptionalString(input.reviewerModel, "reviewerModel");
  const findings = [...input.findings] as CandidateFindingInput[];
  // coverageEntries 形态校验在锁外完成；target 解析在锁内进行，任一条未知即抛错 → 整批（含候选）不落盘
  if (input.coverageEntries !== undefined && !Array.isArray(input.coverageEntries)) throw new Error("coverageEntries 必须是数组");
  const coverageMarks = ((input.coverageEntries ?? []) as MarkCoverageEntry[]).map(validateCoverageMark);
  return withReviewLock(reviewId, (state) => {
    const context: IngestContext = {
      passId,
      ...(reviewerModel ? { reviewerModel } : {}),
      resubmittedFindingIds: new Set(
        state.findings.filter((finding) => finding.reportedByPasses.includes(passId)).map((finding) => finding.findingId),
      ),
      crossPassCandidateIds: new Set(
        state.findings.filter((finding) => !finding.reportedByPasses.includes(passId)).map((finding) => finding.findingId),
      ),
    };
    const accepted: StoredFinding[] = [];
    const merged: string[] = [];
    const mergedByFindingId = new Map<string, { candidateIndices: number[]; matchRule: DedupMatchRule }>();
    const rejected: RejectionRecord[] = [];
    let changed = false;
    findings.forEach((raw, index) => {
      const outcome = ingestCandidate(state, context, raw);
      if (outcome.kind === "accepted") {
        accepted.push(outcome.finding);
        changed = true;
      } else if (outcome.kind === "merged") {
        merged.push(outcome.findingId);
        const aggregated = mergedByFindingId.get(outcome.findingId);
        if (aggregated) {
          aggregated.candidateIndices.push(index);
          // 同一 finding 被多条候选并入时优先保留实际命中的去重规则，仅全部为幂等重提才标 idempotent
          if (aggregated.matchRule === "idempotent" && outcome.matchRule !== "idempotent") aggregated.matchRule = outcome.matchRule;
        } else {
          mergedByFindingId.set(outcome.findingId, { candidateIndices: [index], matchRule: outcome.matchRule });
        }
        changed = changed || outcome.changed;
      } else {
        rejected.push({ index, file: outcome.file, reason: outcome.reason });
      }
    });
    // 全部候选入账后回读最终 finding，确保 startLine / endLine 为并集后的值
    const mergedDetails: MergedFindingDetail[] = [];
    for (const [findingId, aggregated] of mergedByFindingId) {
      const finding = state.findings.find((item) => item.findingId === findingId);
      if (!finding) continue;
      mergedDetails.push({
        candidateIndices: aggregated.candidateIndices,
        findingId,
        matchRule: aggregated.matchRule,
        title: finding.title,
        fileRef: finding.fileRef,
        startLine: finding.startLine,
        endLine: finding.endLine,
        category: finding.category,
      });
    }
    changed = recordRejections(state, passId, rejected) || changed;
    let coverageChanged = false;
    if (coverageMarks.length > 0) coverageChanged = applyCoverageMarks(state, coverageMarks);
    changed = changed || coverageChanged;
    if (changed) commitMutation(state);
    return {
      result: { accepted, merged, mergedDetails, rejected, ...(coverageMarks.length > 0 ? { coverageSummary: summarizeCoverage(state.coverage) } : {}), state },
      persist: changed,
    };
  });
}

// ---------------------------------------------------------------------------
// 三透镜投票状态机
// ---------------------------------------------------------------------------

function voteTotals(finding: StoredFinding): { totalVotes: number; tpVotes: number; fpVotes: number } {
  let tpVotes = 0;
  let fpVotes = 0;
  let totalVotes = 0;
  for (const lens of VOTE_LENSES) {
    const record = finding.votes?.[lens];
    if (!record) continue;
    totalVotes += 1;
    if (record.verdict === "TRUE_POSITIVE") tpVotes += 1;
    else if (record.verdict === "FALSE_POSITIVE") fpVotes += 1;
  }
  return { totalVotes, tpVotes, fpVotes };
}

function deriveVerification(finding: StoredFinding): { verificationStatus: VerificationStatus; confidence: ConfidenceLevel } {
  const { totalVotes, tpVotes } = voteTotals(finding);
  if (totalVotes <= 1) return { verificationStatus: "unverified", confidence: "unverified" };
  if (tpVotes >= 2) return { verificationStatus: "verified", confidence: tpVotes === 3 ? "high" : "medium" };
  return { verificationStatus: "rejected_false_positive", confidence: "low" };
}

/** 投票入参的形态校验（不触碰台账）：任何字段非法都抛错，record_vote 直接外抛，record_votes 转为 rejected。 */
interface NormalizedVote {
  findingId: string;
  lens: VoteLens;
  verdict: VoteVerdict;
  decisiveLocation: DecisiveLocationInput;
  rationale: string;
  voterId?: string;
}

function validateVoteInput(input: RecordVoteInput, defaultVoterId?: string): NormalizedVote {
  if (!input || typeof input !== "object") throw new Error("vote 必须是对象");
  const findingId = assertNonEmptyString(input.findingId, "findingId");
  if (!VOTE_LENSES.includes(input.lens)) throw new Error(`lens 非法: ${String(input.lens)}（仅允许 ${VOTE_LENSES.join(" / ")}）`);
  if (!VOTE_VERDICTS.includes(input.verdict)) throw new Error(`verdict 非法: ${String(input.verdict)}（仅允许 ${VOTE_VERDICTS.join(" / ")}）`);
  const rationale = assertNonEmptyString(input.rationale, "rationale");
  if (!input.decisiveLocation || typeof input.decisiveLocation !== "object") throw new Error("decisiveLocation 不能为空");
  if (input.decisiveLocation.existingCode !== undefined) {
    const existingCode = input.decisiveLocation.existingCode;
    if (typeof existingCode !== "string") throw new Error("decisiveLocation.existingCode 必须是字符串");
    if (existingCode.length > MAX_EXISTING_CODE_CHARS) {
      throw new Error(`decisiveLocation.existingCode 超长: ${existingCode.length} 字符（上限 ${MAX_EXISTING_CODE_CHARS}）`);
    }
  }
  const voterId = normalizeOptionalString(input.voterId, "voterId") ?? defaultVoterId;
  const line = input.decisiveLocation.line;
  if (!Number.isInteger(line) || (line as number) < 1) throw new Error(`decisiveLocation 行号非法: ${String(line)}（须为 >= 1 的整数）`);
  return {
    findingId,
    lens: input.lens,
    verdict: input.verdict,
    decisiveLocation: input.decisiveLocation,
    rationale,
    ...(voterId ? { voterId } : {}),
  };
}

/** 在已持锁的 state 上写入一票（finding 不存在 / 行号越界抛错）；不 commit，由调用方决定提交次数。返回更新后的 finding。 */
function applyVoteToState(state: LedgerState, vote: NormalizedVote): StoredFinding {
  const finding = state.findings.find((item) => item.findingId === vote.findingId);
  if (!finding) throw new Error(`finding 不存在: ${vote.findingId}`);
  const ref = resolveRegisteredFileRef(state, { repo: vote.decisiveLocation.repo, file: vote.decisiveLocation.file });
  const lineCount = lookupLineCount(state, ref);
  if (lineCount === null) throw new Error(`无法确定 decisiveLocation 文件行数: ${canonicalFileKey(ref)}`);
  const line = vote.decisiveLocation.line as number;
  if (line > Math.max(1, lineCount)) {
    throw new Error(`decisiveLocation 行号越界: ${line} 超出文件行数 ${lineCount}（${canonicalFileKey(ref)}）`);
  }
  // 给出 existingCode 时总是校准（即使行号在范围内）；歧义 / 未命中直接拒票
  let resolvedLine = line;
  let relocation: RelocationMeta | undefined;
  if (vote.decisiveLocation.existingCode !== undefined) {
    const content = lookupFileContent(state, ref);
    if (content === null) throw new Error(`无法读取 decisiveLocation 文件内容以校准 existingCode: ${canonicalFileKey(ref)}`);
    const relocated = relocateAgainstContent(content, canonicalFileKey(ref), { line, existingCode: vote.decisiveLocation.existingCode });
    resolvedLine = relocated.line;
    relocation = relocated.relocation;
  }
  finding.votes ??= {};
  const previous = finding.votes[vote.lens];
  const record: VoteRecord = {
    lens: vote.lens,
    verdict: vote.verdict,
    decisiveLocation: { fileRef: ref, line: resolvedLine, ...(relocation ? { relocation } : {}) },
    rationale: vote.rationale,
    ...(vote.voterId ? { voterId: vote.voterId } : {}),
    recordedAt: nowIso(),
    revision: (previous?.revision ?? 0) + 1,
  };
  finding.votes[vote.lens] = record;
  const derived = deriveVerification(finding);
  finding.verificationStatus = derived.verificationStatus;
  finding.confidence = derived.confidence;
  finding.updatedAt = nowIso();
  return finding;
}

/** 投票后的紧凑摘要：与 record_vote 的 MCP 响应同形；仅可在该 lens 已有投票记录后调用。 */
export function voteSummary(finding: StoredFinding, lens: VoteLens): RecordVoteSummary {
  const record = finding.votes?.[lens];
  if (!record) throw new Error(`voteSummary: finding ${finding.findingId} 在透镜 ${lens} 下没有投票记录`);
  const { totalVotes, tpVotes, fpVotes } = voteTotals(finding);
  return {
    findingId: finding.findingId,
    lens,
    verdict: record.verdict,
    revision: record?.revision ?? 0,
    totalVotes,
    tpVotes,
    fpVotes,
    verificationStatus: finding.verificationStatus,
    confidence: finding.confidence,
  };
}

export async function recordVote(reviewId: string, input: RecordVoteInput): Promise<StoredFinding> {
  assertValidReviewId(reviewId);
  const vote = validateVoteInput(input);
  return withReviewLock(reviewId, (state) => {
    const finding = applyVoteToState(state, vote);
    commitMutation(state);
    return { result: finding, persist: true };
  });
}

/**
 * 批量投票：单次 withReviewLock 内逐条校验并写入全部合法票；单条非法（finding 不存在 / 行号越界 / 字段非法）记入 rejected，
 * 不阻断同批其他票。整批只提交一次 revision；全部非法时不写盘。入参 votes 必须为 1..MAX_RECORD_VOTES 项数组。
 */
export async function recordVotes(reviewId: string, input: RecordVotesInput): Promise<RecordVotesResult> {
  assertValidReviewId(reviewId);
  if (!input || typeof input !== "object") throw new Error("recordVotes 入参不能为空");
  if (!Array.isArray(input.votes) || input.votes.length < 1 || input.votes.length > MAX_RECORD_VOTES) {
    throw new Error(`votes 必须为 1..${MAX_RECORD_VOTES} 项的非空数组（实际 ${Array.isArray(input.votes) ? input.votes.length : typeof input.votes}）`);
  }
  const defaultVoterId = normalizeOptionalString(input.voterId, "voterId");
  const votes = [...input.votes] as RecordVotesEntry[];
  return withReviewLock(reviewId, (state) => {
    const recorded: RecordVoteSummary[] = [];
    const rejected: RecordVotesResult["rejected"] = [];
    votes.forEach((raw, index) => {
      const label = { findingId: typeof raw?.findingId === "string" ? raw.findingId : "", lens: typeof raw?.lens === "string" ? raw.lens : "" };
      try {
        const vote = validateVoteInput(raw, defaultVoterId);
        recorded.push(voteSummary(applyVoteToState(state, vote), vote.lens));
      } catch (error) {
        rejected.push({ index, ...label, reason: (error as Error).message });
      }
    });
    if (recorded.length > 0) commitMutation(state);
    return { result: { recorded, rejected }, persist: recorded.length > 0 };
  });
}

// ---------------------------------------------------------------------------
// 确定性 revisionStamp 与报告渲染
// ---------------------------------------------------------------------------

/** 递归规范化：按键排序、剔除墙钟字段，得到与写入顺序无关的确定性内容投影。 */
function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    const output: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      if (VOLATILE_STATE_KEYS.has(key)) continue;
      output[key] = canonicalize((value as Record<string, unknown>)[key]);
    }
    return output;
  }
  return value;
}

export function computeRevisionStamp(state: LedgerState): string {
  const digest = sha256Hex(JSON.stringify(canonicalize(state))).slice(0, 8);
  return `${state.reviewId.slice(0, 8)}@${state.headCommit.slice(0, 7)}#r${state.revision}:${digest}`;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareFindings(a: StoredFinding, b: StoredFinding): number {
  return (
    severityRank(b.severity) - severityRank(a.severity) ||
    STATUS_ORDER[a.verificationStatus] - STATUS_ORDER[b.verificationStatus] ||
    compareStrings(locationKey(a.fileRef, a.startLine, a.endLine), locationKey(b.fileRef, b.startLine, b.endLine)) ||
    compareStrings(a.findingId, b.findingId)
  );
}

function toRenderedFinding(finding: StoredFinding): RenderedFinding {
  const { totalVotes, tpVotes, fpVotes } = voteTotals(finding);
  return {
    ...finding,
    totalVotes,
    tpVotes,
    fpVotes,
    location: locationKey(finding.fileRef, finding.startLine, finding.endLine),
  };
}

/** render_report / get_findings 的 finding 紧凑摘要：只含定位与状态所需字段，描述 / 证据 / 投票详情留在台账，按需以 findingIds 批量取详情。 */
export interface RenderedFindingSummary {
  findingId: string;
  category: string;
  severity: FindingSeverity;
  title: string;
  fileRef: FileRef;
  startLine: number;
  endLine: number;
  location: string;
  verificationStatus: VerificationStatus;
  confidence: ConfidenceLevel;
  totalVotes: number;
  tpVotes: number;
  fpVotes: number;
}

export function renderedFindingSummary(finding: RenderedFinding): RenderedFindingSummary {
  return {
    findingId: finding.findingId,
    category: finding.category,
    severity: finding.severity,
    title: finding.title,
    fileRef: finding.fileRef,
    startLine: finding.startLine,
    endLine: finding.endLine,
    location: finding.location,
    verificationStatus: finding.verificationStatus,
    confidence: finding.confidence,
    totalVotes: finding.totalVotes,
    tpVotes: finding.tpVotes,
    fpVotes: finding.fpVotes,
  };
}

function collectSingleVoterWarnings(findings: readonly StoredFinding[]): string[] {
  const warnings: string[] = [];
  for (const finding of [...findings].sort(compareFindings)) {
    const lensesByVoter = new Map<string, VoteLens[]>();
    for (const lens of VOTE_LENSES) {
      const voterId = finding.votes?.[lens]?.voterId;
      if (!voterId) continue;
      const list = lensesByVoter.get(voterId) ?? [];
      list.push(lens);
      lensesByVoter.set(voterId, list);
    }
    for (const [voterId, lenses] of [...lensesByVoter.entries()].sort((a, b) => compareStrings(a[0], b[0]))) {
      if (lenses.length < 2) continue;
      warnings.push(
        `finding ${finding.findingId}（${finding.title}）：voterId "${voterId}" 同时投了 ${lenses.length} 个透镜（${lenses.join(" / ")}），透镜独立性不足，建议由不同验证者分别复核`,
      );
    }
  }
  return warnings;
}

function singleLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function escapeCell(text: string): string {
  return singleLine(text).replace(/\|/g, "\\|");
}

function fence(text: string): string {
  let maxRun = 0;
  let run = 0;
  for (const char of text) {
    if (char === "~") {
      run += 1;
      if (run > maxRun) maxRun = run;
    } else {
      run = 0;
    }
  }
  const marker = "~".repeat(Math.max(3, maxRun + 1));
  return `${marker}\n${text.replace(/\s+$/, "")}\n${marker}`;
}

function indentBlock(text: string, indent: string): string {
  return text
    .split("\n")
    .map((line) => `${indent}${line}`)
    .join("\n");
}

function renderFindingBlock(finding: RenderedFinding, ordinal: number): string[] {
  const lines: string[] = [];
  lines.push(`### ${ordinal}. [${finding.confidence}] \`${finding.findingId}\` ${finding.title}`, "");
  lines.push(`- 定位: \`${finding.location}\``);
  lines.push(`- 分类: \`${finding.category}\` · 严重度: \`${finding.severity}\` · 状态: \`${finding.verificationStatus}\` / \`${finding.confidence}\``);
  lines.push(`- 票型: TRUE_POSITIVE ${finding.tpVotes}/${finding.totalVotes} · FALSE_POSITIVE ${finding.fpVotes}`);
  const passes = finding.reportedByPasses.map((pass) => `\`${pass}\``).join(", ") || "（无）";
  const models = finding.reviewerModels.length ? ` · 模型: ${finding.reviewerModels.join(", ")}` : "";
  lines.push(`- 上报 pass: ${passes}${models}`);
  lines.push(`- 描述: ${singleLine(finding.description)}`);
  lines.push(`- 证据:`, "", indentBlock(fence(finding.evidence), "  "), "");
  if (finding.suggestedFix || finding.suggestionCode) {
    lines.push(`- 建议修复:`);
    if (finding.suggestedFix) lines.push("", indentBlock(fence(finding.suggestedFix), "  "));
    // suggestionCode 嵌套在同一列表项下（子列表项 + 缩进围栏），不插入 #### 等跳级标题
    if (finding.suggestionCode) lines.push("", "  - 建议代码:", "", indentBlock(fence(finding.suggestionCode), "    "));
    lines.push("");
  }
  if (finding.totalVotes > 0) {
    lines.push(`- 投票明细:`);
    for (const lens of VOTE_LENSES) {
      const record = finding.votes?.[lens];
      if (!record) continue;
      const where = locationKey(record.decisiveLocation.fileRef, record.decisiveLocation.line);
      const voter = record.voterId ? `（voter: ${record.voterId}）` : "";
      lines.push(`  - ${lens}: \`${record.verdict}\` @ \`${where}\`${voter} — ${singleLine(record.rationale)}`);
    }
  }
  lines.push("");
  return lines;
}

function applyInheritedResolutions(state: LedgerState, resolutions: InheritedResolutionInput[]): boolean {
  for (const resolution of resolutions) {
    if (!resolution || typeof resolution !== "object") throw new Error("markResolvedInherited 条目必须是对象");
    const findingId = assertNonEmptyString(resolution.findingId, "markResolvedInherited.findingId");
    if (!INHERITED_RESOLUTION_STATUSES.includes(resolution.status)) {
      throw new Error(`markResolvedInherited.status 非法: ${String(resolution.status)}（仅允许 ${INHERITED_RESOLUTION_STATUSES.join(" / ")}）`);
    }
    if (!state.inheritedFindings.some((item) => item.findingId === findingId)) throw new Error(`继承 finding 不存在: ${findingId}`);
  }
  let changed = false;
  for (const resolution of resolutions) {
    const target = state.inheritedFindings.find((item) => item.findingId === resolution.findingId);
    const reason = normalizeOptionalString(resolution.reason, "reason");
    if (target.inheritedStatus === resolution.status && (target.resolutionReason ?? undefined) === reason) continue;
    target.inheritedStatus = resolution.status;
    if (reason) target.resolutionReason = reason;
    else delete target.resolutionReason;
    target.updatedAt = nowIso();
    changed = true;
  }
  return changed;
}

export async function renderReport(reviewId: string, options: RenderReportOptions = {}): Promise<RenderReportResult> {
  assertValidReviewId(reviewId);
  const requireVerification = options.requireVerification !== false;
  const minSeverity = options.minSeverity ?? "info";
  if (!FINDING_SEVERITIES.includes(minSeverity)) throw new Error(`minSeverity 非法: ${String(minSeverity)}（仅允许 ${FINDING_SEVERITIES.join(" / ")}）`);
  const resolutions = [...(options.markResolvedInherited ?? [])];
  return withReviewLock(reviewId, (state) => {
    let persist = false;
    if (resolutions.length && applyInheritedResolutions(state, resolutions)) {
      commitMutation(state);
      persist = true;
    }

    const revisionStamp = computeRevisionStamp(state);
    const coverage = summarizeCoverage(state.coverage);
    const visible = state.findings.filter((finding) => meetsMinSeverity(finding.severity, minSeverity));
    const verifiedFindings = visible.filter((finding) => finding.verificationStatus === "verified").map(toRenderedFinding).sort(compareFindings);
    const unverifiedFindings = visible
      .filter(
        (finding) =>
          finding.verificationStatus === "unverified" ||
          (finding.verificationStatus === "rejected_false_positive" && !requireVerification),
      )
      .map(toRenderedFinding)
      .sort(compareFindings);
    const filteredFalsePositives = state.findings.filter((finding) => finding.verificationStatus === "rejected_false_positive").length;
    const singleVoterWarnings = collectSingleVoterWarnings(state.findings);
    const markdown = renderMarkdown({
      state,
      revisionStamp,
      coverage,
      verifiedFindings,
      unverifiedFindings,
      filteredFalsePositives,
      singleVoterWarnings,
      requireVerification,
      minSeverity,
      includeCoverage: options.includeCoverage !== false,
    });
    return {
      result: { revisionStamp, renderedAt: nowIso(), coverage, verifiedFindings, unverifiedFindings, filteredFalsePositives, singleVoterWarnings, markdown, state },
      persist,
    };
  });
}

interface RenderContext {
  state: LedgerState;
  revisionStamp: string;
  coverage: CoverageSummary;
  verifiedFindings: RenderedFinding[];
  unverifiedFindings: RenderedFinding[];
  filteredFalsePositives: number;
  singleVoterWarnings: string[];
  requireVerification: boolean;
  minSeverity: FindingSeverity;
  /** false：省略「覆盖率明细」表与逐条 pendingTargets，仅保留 INCOMPLETE_COVERAGE 告警与待覆盖计数。 */
  includeCoverage: boolean;
}

/** 纯函数：同一台账状态（含相同选项）必然产出完全一致的 markdown，不包含任何渲染时间戳。 */
function renderMarkdown(context: RenderContext): string {
  const { state, revisionStamp, coverage, verifiedFindings, unverifiedFindings, filteredFalsePositives, singleVoterWarnings } = context;
  const lines: string[] = [];
  lines.push(`# 代码审查报告 \`${state.reviewId}\``, "");
  lines.push(`- revisionStamp: \`${revisionStamp}\``);
  lines.push(`- 模式 / Effort: \`${state.mode}\` / \`${state.effort}\``);
  lines.push(`- 主仓: \`${state.repoPath}\` · 关联仓: ${state.relatedRepos.length} 个`);
  lines.push(`- 基准: \`${state.baseRef}\` → \`${state.headCommit}\`（${state.isWorkingTree ? "工作区 dirty，按快照校验" : "已提交，按 git blob 校验"}）`);
  lines.push(`- 覆盖率: 共 ${coverage.total} · 已扫描 ${coverage.scanned} · 跳过 ${coverage.skipped} · 待覆盖 ${coverage.pending}`);
  const severityNote = context.minSeverity !== "info" ? `（minSeverity=${context.minSeverity}）` : "";
  lines.push(
    `- 结论: 已验证 ${verifiedFindings.length} · 待验证 ${unverifiedFindings.length} · 已过滤误报 ${filteredFalsePositives}${severityNote}`,
  );
  lines.push("");
  if (coverage.pending > 0) {
    lines.push(`> [!WARNING] INCOMPLETE_COVERAGE`);
    if (context.includeCoverage) {
      lines.push(`> 仍有 ${coverage.pending} 个目标未完成覆盖，本报告结论不完整，遗漏清单：`);
      for (const target of coverage.pendingTargets) lines.push(`> - \`${target}\``);
    } else {
      lines.push(
        `> 仍有 ${coverage.pending} 个目标未完成覆盖，本报告结论不完整（includeCoverage=false：已省略逐条遗漏清单与覆盖率明细，传 includeCoverage: true 查看完整 pendingTargets）。`,
      );
    }
    lines.push("");
  }

  lines.push(`## 已验证问题（${verifiedFindings.length}）`, "");
  if (verifiedFindings.length === 0) lines.push("（无）", "");
  verifiedFindings.forEach((finding, index) => lines.push(...renderFindingBlock(finding, index + 1)));

  lines.push(`## 待验证问题（${unverifiedFindings.length}）`, "");
  if (unverifiedFindings.length === 0) lines.push("（无）", "");
  unverifiedFindings.forEach((finding, index) => lines.push(...renderFindingBlock(finding, index + 1)));

  lines.push(`## 投票独立性提示（${singleVoterWarnings.length}）`, "");
  if (singleVoterWarnings.length === 0) lines.push("（无）", "");
  for (const warning of singleVoterWarnings) lines.push(`- ${warning}`);
  lines.push("");

  lines.push(`## 继承 finding（${state.inheritedFindings.length}）`, "");
  lines.push("| findingId | 来源 review | 状态 | 说明 |");
  lines.push("| --- | --- | --- | --- |");
  if (state.inheritedFindings.length === 0) lines.push("| （无） | | | |");
  for (const inherited of [...state.inheritedFindings].sort((a, b) => compareStrings(a.findingId, b.findingId))) {
    lines.push(
      `| \`${inherited.findingId}\` | \`${inherited.sourceReviewId}\` | ${inherited.inheritedStatus} | ${escapeCell(inherited.resolutionReason ?? "")} |`,
    );
  }
  lines.push("");

  if (context.includeCoverage) {
    lines.push(`## 覆盖率明细（${coverage.total}）`, "");
    lines.push("| target | repo | 状态 | 原因 |");
    lines.push("| --- | --- | --- | --- |");
    if (state.coverage.length === 0) lines.push("| （无） | | | |");
    for (const entry of state.coverage) {
      lines.push(`| \`${entry.target}\` | ${entry.repo ? `\`${entry.repo}\`` : ""} | ${entry.status} | ${escapeCell(entry.reason ?? "")} |`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// get_findings：Verifier 增量查账（只读，不取锁）
// ---------------------------------------------------------------------------

export interface GetFindingsOptions {
  /** 精确取这些 finding（去重后 1..MAX_GET_FINDINGS_IDS 条）；任何缺失 ID 抛错并列出（命中 inheritedFindings 另给提示）。 */
  findingIds?: string[];
  /** 按验证状态过滤；缺省不过滤。 */
  status?: VerificationStatus;
  /** 默认 "info"：低于该严重度的 finding 不进入结果。 */
  minSeverity?: FindingSeverity;
  /** 缺省：传了 findingIds 为 true（完整 RenderedFinding），否则 false（紧凑索引）。 */
  includeDetails?: boolean;
  /** 分页起点（默认 0，非负整数）；越界返回空页而不报错。 */
  offset?: number;
  /** 每页条数（默认 DEFAULT_GET_FINDINGS_LIMIT，1..MAX_GET_FINDINGS_LIMIT）。 */
  limit?: number;
}

export interface GetFindingsResult {
  reviewId: string;
  revisionStamp: string;
  /** 过滤（status / minSeverity / findingIds）后命中的总数，不受分页影响。 */
  totalMatched: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  includeDetails: boolean;
  findings: RenderedFindingSummary[] | RenderedFinding[];
  /** 索引模式为紧凑多行表格（每行带 `findingId`）；详情模式复用 renderFindingBlock。 */
  markdown: string;
}

/**
 * 只读增量查账：与 render_report 共用 compareFindings 确定性排序与 revisionStamp，不改写台账。
 * 两步用法：先 `getFindings({ status: "unverified" })` 取紧凑索引并分页，再按 `findingIds` 批量取完整详情。
 */
export function getFindings(reviewId: string, options: GetFindingsOptions = {}): GetFindingsResult {
  assertValidReviewId(reviewId);
  if (!options || typeof options !== "object") throw new Error("getFindings 入参必须是对象");
  const includeDetails = options.includeDetails ?? (options.findingIds !== undefined);
  const offset = options.offset ?? 0;
  const limit = options.limit ?? DEFAULT_GET_FINDINGS_LIMIT;
  const minSeverity = options.minSeverity ?? "info";
  if (!FINDING_SEVERITIES.includes(minSeverity)) {
    throw new Error(`minSeverity 非法: ${String(minSeverity)}（仅允许 ${FINDING_SEVERITIES.join(" / ")}）`);
  }
  if (options.status !== undefined && !VERIFICATION_STATUSES.includes(options.status)) {
    throw new Error(`status 非法: ${String(options.status)}（仅允许 ${VERIFICATION_STATUSES.join(" / ")}）`);
  }
  if (!Number.isInteger(offset) || offset < 0) throw new Error(`offset 必须是非负整数: ${offset}`);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_GET_FINDINGS_LIMIT) {
    throw new Error(`limit 必须是 1..${MAX_GET_FINDINGS_LIMIT} 的整数: ${limit}`);
  }
  let wanted: string[] | undefined;
  if (options.findingIds !== undefined) {
    if (!Array.isArray(options.findingIds) || options.findingIds.length === 0) throw new Error("findingIds 必须是非空字符串数组");
    wanted = [];
    for (const id of options.findingIds) {
      if (typeof id !== "string" || id === "") throw new Error(`findingIds 含非法 findingId: ${String(id)}`);
      if (!wanted.includes(id)) wanted.push(id);
    }
    if (wanted.length > MAX_GET_FINDINGS_IDS) throw new Error(`findingIds 去重后最多 ${MAX_GET_FINDINGS_IDS} 个（实际 ${wanted.length}）`);
  }
  const state = loadLedger(reviewId);
  if (wanted !== undefined) {
    const missing = wanted.filter((id) => !state.findings.some((finding) => finding.findingId === id));
    if (missing.length > 0) {
      const inheritedIds = new Set(state.inheritedFindings.map((finding) => finding.findingId));
      const described = missing.map((id) => (inheritedIds.has(id) ? `${id}（属于 inheritedFindings，请用 render_report 查看）` : id));
      throw new Error(`findingIds 不存在: ${described.join(", ")}（review ${reviewId} 共 ${state.findings.length} 条 finding）`);
    }
  }

  const matched = state.findings
    .filter((finding) => meetsMinSeverity(finding.severity, minSeverity))
    .filter((finding) => options.status === undefined || finding.verificationStatus === options.status)
    .filter((finding) => wanted === undefined || wanted.includes(finding.findingId))
    .sort(compareFindings);
  const totalMatched = matched.length;
  const sliced = matched.slice(offset, offset + limit);
  const hasMore = offset + sliced.length < totalMatched;
  const rendered = sliced.map(toRenderedFinding);
  const findings: RenderedFindingSummary[] | RenderedFinding[] = includeDetails ? rendered : rendered.map(renderedFindingSummary);
  const revisionStamp = computeRevisionStamp(state);
  return {
    reviewId: state.reviewId,
    revisionStamp,
    totalMatched,
    offset,
    limit,
    hasMore,
    includeDetails,
    findings,
    markdown: renderGetFindingsMarkdown({
      state,
      revisionStamp,
      totalMatched,
      offset,
      limit,
      hasMore,
      includeDetails,
      findings,
      wanted,
      status: options.status,
      minSeverity,
    }),
  };
}

interface GetFindingsRenderContext {
  state: LedgerState;
  revisionStamp: string;
  totalMatched: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  includeDetails: boolean;
  findings: RenderedFindingSummary[] | RenderedFinding[];
  wanted: string[] | undefined;
  status: VerificationStatus | undefined;
  minSeverity: FindingSeverity;
}

/** 纯函数：索引模式为紧凑表格（每行带 `findingId`），详情模式复用 renderFindingBlock；不含墙钟字段。 */
function renderGetFindingsMarkdown(context: GetFindingsRenderContext): string {
  const { state, revisionStamp, totalMatched, offset, limit, hasMore, includeDetails, findings, wanted, status, minSeverity } = context;
  const lines: string[] = [];
  lines.push(`# code_review_get_findings \`${state.reviewId}\``, "");
  lines.push(`- revisionStamp: \`${revisionStamp}\``);
  const filters: string[] = [];
  if (wanted !== undefined) filters.push(`findingIds=${wanted.length}`);
  if (status !== undefined) filters.push(`status=${status}`);
  if (minSeverity !== "info") filters.push(`minSeverity=${minSeverity}`);
  filters.push(`offset=${offset}`, `limit=${limit}`);
  lines.push(`- 筛选: ${filters.join(" · ")}`);
  lines.push(`- 命中 ${totalMatched} 条 · 本页 ${findings.length} 条${hasMore ? ` · 还有更多（下一页 offset=${offset + findings.length}）` : ""}`);
  if (!includeDetails) lines.push("- 紧凑索引（不含描述 / 证据 / 投票明细）：取详情请传 findingIds（缺省 includeDetails=true）");
  lines.push("");
  if (findings.length === 0) {
    lines.push("（无）", "");
  } else if (includeDetails) {
    (findings as RenderedFinding[]).forEach((finding, index) => lines.push(...renderFindingBlock(finding, offset + index + 1)));
  } else {
    // 单仓时省去 repo 绝对路径前缀以压缩每行体积；多仓时保留完整 locationKey 以消除同名路径歧义
    const multiRepo = state.relatedRepos.length > 0;
    lines.push("| # | findingId | 严重度 | 状态 / 置信度 | 位置 | 标题 |");
    lines.push("| --- | --- | --- | --- | --- | --- |");
    for (const [index, summary] of (findings as RenderedFindingSummary[]).entries()) {
      const where = multiRepo ? summary.location : summary.location.slice(summary.fileRef.repo.length + 1);
      lines.push(
        `| ${offset + index + 1} | \`${summary.findingId}\` | ${summary.severity} | ${summary.verificationStatus} / ${summary.confidence} | \`${where}\` | ${escapeCell(summary.title)} |`,
      );
    }
    lines.push("");
  }
  return lines.join("\n");
}
