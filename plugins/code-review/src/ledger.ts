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
 *   （不要求 category 相同，解决仅类别命名不同的逐字同标题漏合并）。同 passId 重复提交幂等（状态文件字节级不变）。
 * - 三透镜投票状态机：0/1 票 → unverified；2/2 或 2/3 TP → verified 且封顶 medium；3/3 → verified high；
 *   totalVotes >= 2 且 tpVotes < 2 → rejected_false_positive。同一非空 voterId 投满多个透镜产生 `singleVoterWarnings`。
 * - 覆盖率：`skipped` 必须带 reason；`markCoverage` 后按 coverage[] 实时回写 `files[].coverageStatus`；
 *   `pending > 0` 的报告以 `INCOMPLETE_COVERAGE` 标注并给出遗漏清单；未知 target 报错附带合法 sliceId / 待覆盖 partId 样例。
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
  FileRef,
  FindingSeverity,
  InheritedResolutionStatus,
  InventoryFile,
  LedgerInit,
  LedgerState,
  RejectedSubmission,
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
  DEDUP_HIGH_SIMILARITY_JACCARD,
  DEDUP_HIGH_SIMILARITY_LINE_GAP,
  DEDUP_LINE_GAP,
  DEDUP_TITLE_JACCARD,
  EFFORT_LEVELS,
  EMPTY_TREE_HASH,
  FINDING_SEVERITIES,
  INHERITED_RESOLUTION_STATUSES,
  LEDGER_SCHEMA_VERSION,
  REVIEW_MODES,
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
}

export interface SubmitCandidatesResult {
  accepted: StoredFinding[];
  merged: string[];
  /** 被拒候选：`index` 为 findings[] 下标，`file` 为入参原文（可能为空串），`reason` 为拒因。 */
  rejected: Array<{ index: number; file: string; reason: string }>;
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
function countDiskFile(ref: FileRef): number | null {
  try {
    const real = assertPathWithinRepos(join(ref.repo, ref.path), [ref.repo]);
    if (!statSync(real).isFile()) return null;
    return countLines(readFileSync(real, "utf8"));
  } catch {
    return null;
  }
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
  if (inventory?.status === "deleted") {
    // 已删除文件：按 baseRef 旧 blob 校验；真实 buildInventory 的纯删除条目无 oldFileRef，旧路径即当前路径
    const oldPath = inventory.oldFileRef?.path ?? ref.path;
    const oldContent = gitShowBlob(ref.repo, state.baseRef, oldPath);
    if (oldContent !== null) return countLines(oldContent);
  } else {
    const commit = pinnedCommitOf(state, ref.repo);
    if (commit) {
      const content = gitShowBlob(ref.repo, commit, ref.path);
      if (content !== null) return countLines(content);
    }
  }
  if (inventory && Number.isInteger(inventory.lineCount)) return inventory.lineCount;
  // committed 快照隔离：已登记 git 仓在 blob 与 inventory 均未命中时视为不可用，绝不回退工作区磁盘；
  // 仅非 git 关联仓（无 pinned 提交）回退磁盘
  return pinnedCommitOf(state, ref.repo) === undefined ? countDiskFile(ref) : null;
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

export async function markCoverage(reviewId: string, entries: MarkCoverageEntry[]): Promise<MarkCoverageResult> {
  assertValidReviewId(reviewId);
  if (!Array.isArray(entries)) throw new Error("entries 必须是数组");
  const marks = entries.map(validateCoverageMark);
  return withReviewLock(reviewId, (state) => {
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
    if (changed) commitMutation(state);
    return { result: { summary: summarizeCoverage(state.coverage), state, changed }, persist: changed };
  });
}

// ---------------------------------------------------------------------------
// candidate 去重与入账
// ---------------------------------------------------------------------------

/** 归一化标题 token：拉丁 / 数字按词，CJK 连续段按字符二元组（兼容中英文混排标题）。 */
function titleTokens(title: string): Set<string> {
  const text = title.normalize("NFKC").toLowerCase();
  const tokens = new Set<string>();
  for (const match of text.matchAll(/[a-z0-9_]+/g)) tokens.add(match[0]);
  for (const match of text.matchAll(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu)) {
    const run = match[0];
    if (run.length === 1) tokens.add(run);
    for (let index = 0; index + 1 < run.length; index += 1) tokens.add(run.slice(index, index + 2));
  }
  return tokens;
}

function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) if (b.has(token)) intersection += 1;
  return intersection / (a.size + b.size - intersection);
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

function isDuplicateOf(existing: StoredFinding, ref: FileRef, category: string, startLine: number, endLine: number, tokens: ReadonlySet<string>): boolean {
  if (canonicalFileKey(existing.fileRef) !== canonicalFileKey(ref)) return false;
  const gap = intervalGap(existing.startLine, existing.endLine, startLine, endLine);
  const similarity = jaccard(titleTokens(existing.title), tokens);
  // 规则 1：同 category + 相邻行 + 标题相近；规则 2：标题高度相似（如逐字相同）+ 行距 <= 25，不要求 category 命名一致
  return (
    (normalizeCategory(existing.category) === normalizeCategory(category) && gap <= DEDUP_LINE_GAP && similarity >= DEDUP_TITLE_JACCARD) ||
    (gap <= DEDUP_HIGH_SIMILARITY_LINE_GAP && similarity >= DEDUP_HIGH_SIMILARITY_JACCARD)
  );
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
  | { kind: "merged"; findingId: string; changed: boolean }
  | { kind: "rejected"; reason: string; file: string };

function ingestCandidate(
  state: LedgerState,
  context: { passId: string; reviewerModel?: string },
  raw: CandidateFindingInput,
): IngestOutcome {
  const rejected = (reason: string): IngestOutcome => ({ kind: "rejected", reason, file: typeof raw?.file === "string" ? raw.file : "" });
  if (!raw || typeof raw !== "object") return rejected("finding 必须是对象");
  for (const field of ["title", "category", "description", "evidence", "file"] as const) {
    if (typeof raw[field] !== "string" || raw[field].trim() === "") return rejected(`${field} 不能为空`);
  }
  if (raw.suggestedFix !== undefined && typeof raw.suggestedFix !== "string") return rejected("suggestedFix 必须是字符串");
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

  const category = raw.category.trim();
  const tokens = titleTokens(raw.title);
  const now = nowIso();
  const match = state.findings.find((existing) => isDuplicateOf(existing, ref, category, startLine, endLine as number, tokens));
  if (match) {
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
    if (startLine < match.startLine || (endLine as number) > match.endLine) {
      match.startLine = Math.min(startLine, match.startLine);
      match.endLine = Math.max(endLine as number, match.endLine);
      changed = true;
    }
    if (!match.suggestedFix && raw.suggestedFix) {
      match.suggestedFix = raw.suggestedFix;
      changed = true;
    }
    if (changed) match.updatedAt = now;
    return { kind: "merged", findingId: match.findingId, changed };
  }

  const finding: StoredFinding = {
    findingId: allocateFindingId(state, ref, category, startLine, endLine as number, raw.title),
    reviewId: state.reviewId,
    category,
    severity: raw.severity,
    title: raw.title.trim(),
    description: raw.description,
    ...(raw.suggestedFix ? { suggestedFix: raw.suggestedFix } : {}),
    evidence: raw.evidence,
    fileRef: ref,
    startLine,
    endLine: endLine as number,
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
  const context = { passId, ...(reviewerModel ? { reviewerModel } : {}) };
  const findings = [...input.findings] as CandidateFindingInput[];
  return withReviewLock(reviewId, (state) => {
    const accepted: StoredFinding[] = [];
    const merged: string[] = [];
    const rejected: RejectionRecord[] = [];
    let changed = false;
    findings.forEach((raw, index) => {
      const outcome = ingestCandidate(state, context, raw);
      if (outcome.kind === "accepted") {
        accepted.push(outcome.finding);
        changed = true;
      } else if (outcome.kind === "merged") {
        merged.push(outcome.findingId);
        changed = changed || outcome.changed;
      } else {
        rejected.push({ index, file: outcome.file, reason: outcome.reason });
      }
    });
    changed = recordRejections(state, passId, rejected) || changed;
    if (changed) commitMutation(state);
    return { result: { accepted, merged, rejected, state }, persist: changed };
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

export async function recordVote(reviewId: string, input: RecordVoteInput): Promise<StoredFinding> {
  assertValidReviewId(reviewId);
  if (!input || typeof input !== "object") throw new Error("recordVote 入参不能为空");
  const findingId = assertNonEmptyString(input.findingId, "findingId");
  if (!VOTE_LENSES.includes(input.lens)) throw new Error(`lens 非法: ${String(input.lens)}（仅允许 ${VOTE_LENSES.join(" / ")}）`);
  if (!VOTE_VERDICTS.includes(input.verdict)) throw new Error(`verdict 非法: ${String(input.verdict)}（仅允许 ${VOTE_VERDICTS.join(" / ")}）`);
  const rationale = assertNonEmptyString(input.rationale, "rationale");
  const voterId = normalizeOptionalString(input.voterId, "voterId");
  if (!input.decisiveLocation || typeof input.decisiveLocation !== "object") throw new Error("decisiveLocation 不能为空");
  const line = input.decisiveLocation.line;
  if (!Number.isInteger(line) || (line as number) < 1) throw new Error(`decisiveLocation 行号非法: ${String(line)}（须为 >= 1 的整数）`);
  return withReviewLock(reviewId, (state) => {
    const finding = state.findings.find((item) => item.findingId === findingId);
    if (!finding) throw new Error(`finding 不存在: ${findingId}`);
    const ref = resolveRegisteredFileRef(state, { repo: input.decisiveLocation.repo, file: input.decisiveLocation.file });
    const lineCount = lookupLineCount(state, ref);
    if (lineCount === null) throw new Error(`无法确定 decisiveLocation 文件行数: ${canonicalFileKey(ref)}`);
    if ((line as number) > Math.max(1, lineCount)) {
      throw new Error(`decisiveLocation 行号越界: ${line} 超出文件行数 ${lineCount}（${canonicalFileKey(ref)}）`);
    }
    finding.votes ??= {};
    const previous = finding.votes[input.lens];
    const record: VoteRecord = {
      lens: input.lens,
      verdict: input.verdict,
      decisiveLocation: { fileRef: ref, line: line as number },
      rationale,
      ...(voterId ? { voterId } : {}),
      recordedAt: nowIso(),
      revision: (previous?.revision ?? 0) + 1,
    };
    finding.votes[input.lens] = record;
    const derived = deriveVerification(finding);
    finding.verificationStatus = derived.verificationStatus;
    finding.confidence = derived.confidence;
    finding.updatedAt = nowIso();
    commitMutation(state);
    return { result: finding, persist: true };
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
  lines.push(`### ${ordinal}. [${finding.confidence}] ${finding.title}`, "");
  lines.push(`- 定位: \`${finding.location}\``);
  lines.push(`- 分类: \`${finding.category}\` · 严重度: \`${finding.severity}\` · 状态: \`${finding.verificationStatus}\` / \`${finding.confidence}\``);
  lines.push(`- 票型: TRUE_POSITIVE ${finding.tpVotes}/${finding.totalVotes} · FALSE_POSITIVE ${finding.fpVotes}`);
  const passes = finding.reportedByPasses.map((pass) => `\`${pass}\``).join(", ") || "（无）";
  const models = finding.reviewerModels.length ? ` · 模型: ${finding.reviewerModels.join(", ")}` : "";
  lines.push(`- 上报 pass: ${passes}${models}`);
  lines.push(`- 描述: ${singleLine(finding.description)}`);
  lines.push(`- 证据:`, "", indentBlock(fence(finding.evidence), "  "), "");
  if (finding.suggestedFix) lines.push(`- 建议修复:`, "", indentBlock(fence(finding.suggestedFix), "  "), "");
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
    lines.push(`> 仍有 ${coverage.pending} 个目标未完成覆盖，本报告结论不完整，遗漏清单：`);
    for (const target of coverage.pendingTargets) lines.push(`> - \`${target}\``);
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

  lines.push(`## 覆盖率明细（${coverage.total}）`, "");
  lines.push("| target | repo | 状态 | 原因 |");
  lines.push("| --- | --- | --- | --- |");
  if (state.coverage.length === 0) lines.push("| （无） | | | |");
  for (const entry of state.coverage) {
    lines.push(`| \`${entry.target}\` | ${entry.repo ? `\`${entry.repo}\`` : ""} | ${entry.status} | ${escapeCell(entry.reason ?? "")} |`);
  }
  lines.push("");
  return lines.join("\n");
}
