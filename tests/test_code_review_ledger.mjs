/**
 * tests/test_code_review_ledger.mjs — Task 4：并发安全审查台账、三透镜裁判状态机与报告渲染器测试。
 *
 * 覆盖 Review Focus #3 & #4：
 * - 跨仓同名相对路径（repoA / repoB 均含 src/index.ts）在去重 / 投票 / 覆盖率上严格隔离，`../` 与软链逃逸被拒绝；
 * - committed review 按 pinned headCommit 的 git blob 校验行号（deleted 文件走 baseRef 旧路径），
 *   dirty review 按已保存快照校验，工作区后续修改不影响；
 * - 去重正反例（同文件 + 同 category + 行距 <= 5 + 标题 Jaccard >= 0.4）与同 passId 幂等；
 * - 0/1/2/3 票完备状态机（2 票封顶 medium、3/3 high、tp < 2 rejected_false_positive）与单投票者提示；
 * - `skipped` 无 reason 报错、`pending > 0` 标 INCOMPLETE_COVERAGE、revisionStamp 确定性；
 * - 6 路真实子进程 + 进程内并发 submitCandidates / recordVote 零丢更新、无 ENOENT rename、陈旧锁回收。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import * as ledger from "../plugins/code-review/src/ledger.ts";
import {
  DEDUP_CROSS_PASS_JACCARD,
  DEDUP_CROSS_PASS_LINE_GAP,
  DEDUP_HIGH_SIMILARITY_JACCARD,
  DEDUP_HIGH_SIMILARITY_LINE_GAP,
  DEFAULT_GET_FINDINGS_LIMIT,
  MAX_GET_FINDINGS_IDS,
  MAX_GET_FINDINGS_LIMIT,
  VERIFICATION_STATUSES,
  canonicalFileKey,
  DEFAULT_SLICE_TOKENS,
  EMPTY_TREE_HASH,
  locationKey,
} from "../plugins/code-review/src/types.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LEDGER_URL = pathToFileURL(join(ROOT, "plugins", "code-review", "src", "ledger.ts")).href;

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

function runGit(cwd, args) {
  return execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();
}

function writeFileAt(path, content) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function initGitRepo(dir, files) {
  for (const [rel, content] of Object.entries(files)) writeFileAt(join(dir, rel), content);
  runGit(dir, ["init", "-q"]);
  runGit(dir, ["add", "-A"]);
  runGit(dir, ["commit", "-q", "-m", "init"]);
  return runGit(dir, ["rev-parse", "HEAD"]);
}

function sourceLines(count, prefix) {
  return Array.from({ length: count }, (_, index) => `export const ${prefix}${index + 1} = ${index + 1};`).join("\n") + "\n";
}

function listDir(dir) {
  return readdirSync(dir, { recursive: true }).map(String).sort();
}

function makeInit(reviewId, repoPath, overrides = {}) {
  const headCommit = overrides.headCommit ?? "HEAD";
  return {
    reviewId,
    mode: "diff",
    effort: "medium",
    repoPath,
    relatedRepos: [],
    baseRef: EMPTY_TREE_HASH,
    headCommit,
    isWorkingTree: false,
    maxSliceTokens: DEFAULT_SLICE_TOKENS,
    repoHeadCommits: { [repoPath]: headCommit },
    repoSnapshots: {},
    files: [],
    slices: [],
    coverage: [],
    inheritedFindings: [],
    ...overrides,
  };
}

function invFile(fileRef, status, lineCount, extra = {}) {
  return {
    fileRef,
    status,
    addedLines: 0,
    deletedLines: 0,
    isBinary: false,
    lineCount,
    astMode: "fallback",
    riskTags: [],
    changedSymbols: [],
    symbolCount: 0,
    partIds: [fileRef.path],
    coverageStatus: "pending",
    autoContracted: false,
    ...extra,
  };
}

function candidate(file, startLine, extra = {}) {
  return {
    file,
    startLine,
    endLine: startLine,
    title: `Finding at ${file}:${startLine}`,
    category: "logic",
    severity: "medium",
    description: `desc ${startLine}`,
    evidence: `evidence ${startLine}`,
    ...extra,
  };
}

function vote(findingId, lens, verdict, voterId, line = 1) {
  return {
    findingId,
    lens,
    verdict,
    decisiveLocation: { file: "src/a.ts", line },
    rationale: `${lens} says ${verdict}`,
    voterId,
  };
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function withStateDir(fn) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "cr-ledger-")));
  const stateDir = join(base, "state");
  const previous = process.env.CODE_REVIEW_STATE_DIR;
  process.env.CODE_REVIEW_STATE_DIR = stateDir;
  try {
    return await fn({ base, stateDir });
  } finally {
    if (previous === undefined) delete process.env.CODE_REVIEW_STATE_DIR;
    else process.env.CODE_REVIEW_STATE_DIR = previous;
    rmSync(base, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 1. 跨仓同名路径隔离与软链逃逸阻断
// ---------------------------------------------------------------------------

test("test_cross_repo_same_relative_path_isolation_and_symlink_blocking", async () =>
  withStateDir(async ({ base, stateDir }) => {
    assert.equal(ledger.getStateDir(), stateDir, "CODE_REVIEW_STATE_DIR 必须覆盖默认状态目录");

    const repoA = join(base, "repoA");
    const repoB = join(base, "repoB");
    const outside = join(base, "outside");
    const headA = initGitRepo(repoA, { "src/index.ts": sourceLines(10, "a") });
    const headB = initGitRepo(repoB, { "src/index.ts": sourceLines(40, "b") });
    mkdirSync(outside);
    writeFileSync(join(outside, "secret.ts"), sourceLines(100, "s"));
    symlinkSync(join(outside, "secret.ts"), join(repoA, "escape.ts"));
    symlinkSync(outside, join(repoA, "escape-dir"));

    const reviewId = "review-xrepo";
    const init = makeInit(reviewId, repoA, {
      headCommit: headA,
      relatedRepos: [repoB],
      repoHeadCommits: { [repoA]: headA, [repoB]: headB },
      coverage: [
        { target: "src/index.ts", repo: repoA, kind: "file", status: "pending" },
        { target: "src/index.ts", repo: repoB, kind: "file", status: "pending" },
      ],
    });
    const state = ledger.createLedger(init);
    assert.equal(state.schemaVersion, 1);
    assert.equal(state.revision, 0);
    assert.deepEqual(state.relatedRepos, [repoB]);
    assert.deepEqual(state.findings, []);
    assert.ok(existsSync(join(stateDir, `${reviewId}.json`)), "台账必须落在状态目录");

    const repoListingBefore = [listDir(repoA), listDir(repoB)];
    const result = await ledger.submitCandidates(reviewId, {
      passId: "p1",
      findings: [
        candidate("src/index.ts", 3), // 0：多仓同名且未指定 repo → 歧义拒绝
        candidate("src/index.ts", 30, { repo: repoB }), // 1：repoB 有 40 行 → 接受
        candidate("src/index.ts", 30, { repo: repoA }), // 2：repoA 仅 10 行 → 行号越界
        candidate("../outside/secret.ts", 3), // 3：../ 穿越
        candidate("escape.ts", 3, { repo: repoA }), // 4：文件软链逃逸
        candidate("escape-dir/secret.ts", 3, { repo: repoA }), // 5：目录软链逃逸
        candidate(join(outside, "secret.ts"), 3), // 6：绝对路径指向仓外
        candidate("secret.ts", 3, { repo: outside }), // 7：未登记仓库
      ],
    });
    assert.equal(result.accepted.length, 1);
    assert.deepEqual(result.merged, []);
    const reasons = Object.fromEntries(result.rejected.map((entry) => [entry.index, entry.reason]));
    assert.deepEqual(Object.keys(reasons).map(Number).sort(), [0, 2, 3, 4, 5, 6, 7]);
    assert.match(reasons[0], /显式指定 repo/);
    assert.match(reasons[2], /行号越界/);
    assert.match(reasons[3], /\.\.|穿越/);
    assert.match(reasons[4], /越界/);
    assert.match(reasons[5], /越界/);
    assert.match(reasons[6], /越界/);
    assert.match(reasons[7], /未登记/);
    assert.equal(result.accepted[0].fileRef.repo, repoB);
    assert.equal(result.accepted[0].fileRef.path, "src/index.ts");
    assert.deepEqual([listDir(repoA), listDir(repoB)], repoListingBefore, "绝不向被审仓库写入任何文件");
    assert.equal(ledger.loadLedger(reviewId).rejectedSubmissions.length, 7, "非法项必须进 rejectedSubmissions");

    // 同名相对路径 + 同标题 + 同 category：跨仓绝不合并
    const isolated = await ledger.submitCandidates(reviewId, {
      passId: "p2",
      findings: [
        candidate("src/index.ts", 3, { repo: repoA, title: "Shared title", category: "security" }),
        candidate("src/index.ts", 3, { repo: repoB, title: "Shared title", category: "security" }),
      ],
    });
    assert.equal(isolated.accepted.length, 2);
    assert.deepEqual(isolated.merged, []);
    const [findingA, findingB] = isolated.accepted;
    assert.notEqual(findingA.findingId, findingB.findingId);
    assert.notEqual(canonicalFileKey(findingA.fileRef), canonicalFileKey(findingB.fileRef));

    // 投票：歧义相对路径拒绝；repoA 行号按 repoA 校验；repoB 投票不影响 repoA finding
    const ambiguousVote = { ...vote(findingB.findingId, "REACHABILITY", "TRUE_POSITIVE", "v0", 35), decisiveLocation: { file: "src/index.ts", line: 35 } };
    await assert.rejects(ledger.recordVote(reviewId, ambiguousVote), /显式指定 repo/);
    await assert.rejects(
      ledger.recordVote(reviewId, { ...vote(findingA.findingId, "REACHABILITY", "TRUE_POSITIVE", "v1", 35), decisiveLocation: { repo: repoA, file: "src/index.ts", line: 35 } }),
      /行号/,
    );
    const voted = await ledger.recordVote(reviewId, {
      ...vote(findingB.findingId, "REACHABILITY", "TRUE_POSITIVE", "v2", 35),
      decisiveLocation: { repo: repoB, file: "src/index.ts", line: 35 },
    });
    assert.equal(voted.votes.REACHABILITY.decisiveLocation.fileRef.repo, repoB);
    assert.equal(voted.votes.REACHABILITY.decisiveLocation.line, 35);
    assert.equal(ledger.loadLedger(reviewId).findings.find((f) => f.findingId === findingA.findingId).votes.REACHABILITY, undefined);

    // 覆盖率：多仓同名 target 必须显式 repo
    await assert.rejects(ledger.markCoverage(reviewId, [{ target: "src/index.ts", status: "scanned" }]), /歧义|显式指定 repo/);
    const coverage = await ledger.markCoverage(reviewId, [{ target: "src/index.ts", repo: repoB, status: "scanned" }]);
    assert.deepEqual([coverage.summary.total, coverage.summary.scanned, coverage.summary.pending], [2, 1, 1]);

    // reviewId 严格校验：禁止状态目录穿越
    assert.throws(() => ledger.createLedger({ ...init, reviewId: "../evil" }), /reviewId/);
    assert.throws(() => ledger.createLedger({ ...init, reviewId: "a/b" }), /reviewId/);
    assert.throws(() => ledger.loadLedger("../../etc/passwd"), /reviewId/);
    assert.throws(() => ledger.getSnapshotPath("..", { repo: repoA, path: "src/index.ts" }), /reviewId/);
    assert.throws(() => ledger.getSnapshotPath("ok-review", { repo: repoA, path: "../escape.ts" }), /\.\.|穿越/);
    await assert.rejects(ledger.submitCandidates("a/b", { passId: "p", findings: [] }), /reviewId/);
    await assert.rejects(ledger.recordVote("..", vote("F-x", "IMPACT", "TRUE_POSITIVE", "v")), /reviewId/);
    assert.equal(existsSync(join(base, "evil.json")), false, "不得在状态目录之外产生文件");
    assert.deepEqual(readdirSync(base).sort(), ["outside", "repoA", "repoB", "state"]);

    // 已有台账不可被覆盖；原始台账（无 finding / revision 0）允许重建；不存在的台账给出明确错误
    assert.throws(() => ledger.createLedger(init), /已存在/);
    const pristineInit = makeInit("review-pristine", repoA, { headCommit: headA, repoHeadCommits: { [repoA]: headA } });
    ledger.createLedger(pristineInit);
    ledger.createLedger(pristineInit);
    assert.equal(existsSync(join(stateDir, "review-pristine.json")), true);
    await assert.rejects(ledger.submitCandidates("no-such-review", { passId: "p", findings: [] }), /不存在/);

    // 默认状态目录
    const saved = process.env.CODE_REVIEW_STATE_DIR;
    delete process.env.CODE_REVIEW_STATE_DIR;
    try {
      assert.equal(ledger.getStateDir(), resolve(join(homedir(), ".local/state/harness-code-review")));
    } finally {
      process.env.CODE_REVIEW_STATE_DIR = saved;
    }
  }));

// ---------------------------------------------------------------------------
// 2. committed head blob 与 dirty 快照校验
// ---------------------------------------------------------------------------

test("test_snapshot_validation_for_committed_head_and_dirty_snapshot", async () =>
  withStateDir(async ({ base, stateDir }) => {
    const repo = join(base, "repo");
    const a30 = sourceLines(30, "a");
    const gone20 = sourceLines(20, "g");
    initGitRepo(repo, { "src/a.ts": a30, "src/gone.ts": gone20 });
    runGit(repo, ["rm", "-q", "src/gone.ts"]);
    runGit(repo, ["commit", "-q", "-m", "remove gone"]);
    const head2 = runGit(repo, ["rev-parse", "HEAD"]);
    const aRef = { repo, path: "src/a.ts" };
    const goneRef = { repo, path: "src/gone.ts" };

    // committed review：HEAD~1..HEAD，行号按 pinned headCommit 的 blob 校验
    ledger.createLedger(
      makeInit("review-committed", repo, {
        baseRef: "HEAD~1",
        headCommit: head2,
        repoHeadCommits: { [repo]: head2 },
        files: [invFile(aRef, "modified", 30), invFile(goneRef, "deleted", 20, { oldFileRef: goneRef })],
      }),
    );
    writeFileSync(join(repo, "src/a.ts"), sourceLines(3, "x")); // 工作区随后缩短（未提交）
    let result = await ledger.submitCandidates("review-committed", {
      passId: "p1",
      findings: [
        candidate("src/a.ts", 25, { title: "committed line 25" }),
        candidate("src/a.ts", 31, { title: "committed line 31" }),
        candidate("src/gone.ts", 15, { title: "deleted line 15 from baseRef" }),
        candidate("src/gone.ts", 25, { title: "deleted line 25 beyond old blob" }),
      ],
    });
    assert.deepEqual(result.rejected.map((entry) => entry.index), [1, 3], JSON.stringify(result.rejected));
    assert.equal(result.accepted.length, 2);
    assert.match(result.rejected[0].reason, /行号越界/);

    // 提交缩短后仍按登记的 head2 校验，不受后续提交影响
    runGit(repo, ["add", "-A"]);
    runGit(repo, ["commit", "-q", "-m", "shrink"]);
    result = await ledger.submitCandidates("review-committed", {
      passId: "p2",
      findings: [candidate("src/a.ts", 25, { title: "still valid against pinned head" })],
    });
    assert.deepEqual(result.rejected, []);
    assert.equal(result.accepted.length, 1);

    // dirty review：以保存的快照为基准
    const dirty = makeInit("review-dirty", repo, { isWorkingTree: true, baseRef: "HEAD", headCommit: head2, repoHeadCommits: { [repo]: head2 } });
    const meta = ledger.saveSnapshotFile("review-dirty", aRef, a30);
    assert.equal(meta.lineCount, 30);
    assert.equal(meta.byteLength, Buffer.byteLength(a30));
    assert.equal(meta.sha256, createHash("sha256").update(a30).digest("hex"));
    assert.deepEqual(meta.fileRef, aRef);
    assert.ok(meta.snapshotPath.startsWith(stateDir), "快照必须位于状态目录内");
    assert.ok(existsSync(meta.snapshotPath));
    assert.equal(ledger.readSnapshotFile("review-dirty", aRef), a30);
    assert.equal(ledger.readSnapshotFile("review-dirty", goneRef), null);
    dirty.repoSnapshots = { [canonicalFileKey(aRef)]: meta };
    ledger.createLedger(dirty);

    writeFileSync(join(repo, "src/a.ts"), sourceLines(3, "y"));
    result = await ledger.submitCandidates("review-dirty", {
      passId: "p1",
      findings: [candidate("src/a.ts", 25, { title: "dirty 25 within snapshot" }), candidate("src/a.ts", 31, { title: "dirty 31 beyond snapshot" })],
    });
    assert.deepEqual(result.rejected.map((entry) => entry.index), [1]);
    writeFileSync(join(repo, "src/a.ts"), sourceLines(60, "z")); // 工作区变长也不能越过快照
    result = await ledger.submitCandidates("review-dirty", {
      passId: "p2",
      findings: [candidate("src/a.ts", 45, { title: "dirty 45 beyond snapshot" })],
    });
    assert.equal(result.rejected.length, 1);
    assert.match(result.rejected[0].reason, /行号越界.*30/);

    // 非 git 关联仓：committed review 回退到经边界校验的磁盘文件；目录软链逃逸被拒绝
    const plain = join(base, "plain");
    writeFileAt(join(plain, "src/b.ts"), sourceLines(20, "b"));
    symlinkSync(repo, join(plain, "repo-link"));
    ledger.createLedger(
      makeInit("review-plain", repo, { headCommit: head2, baseRef: "HEAD~1", repoHeadCommits: { [repo]: head2 }, relatedRepos: [plain] }),
    );
    result = await ledger.submitCandidates("review-plain", {
      passId: "p1",
      findings: [
        candidate("src/b.ts", 12, { repo: plain, title: "plain 12" }),
        candidate("src/b.ts", 25, { repo: plain, title: "plain 25 beyond" }),
        candidate("repo-link/src/a.ts", 3, { repo: plain, title: "symlinked repo dir escape" }),
      ],
    });
    assert.deepEqual(result.rejected.map((entry) => entry.index), [1, 2], JSON.stringify(result.rejected));
    assert.match(result.rejected[1].reason, /越界/);
    assert.equal(result.accepted.length, 1);
  }));

// ---------------------------------------------------------------------------
// 3. 去重正反例与同 pass 幂等
// ---------------------------------------------------------------------------

test("test_dedup_positive_negative_and_same_pass_idempotency", async () =>
  withStateDir(async ({ base, stateDir }) => {
    const repo = join(base, "repo");
    const head = initGitRepo(repo, {
      "src/a.ts": sourceLines(100, "a"),
      "src/c.ts": sourceLines(100, "c"),
      "src/d.ts": sourceLines(100, "d"),
    });
    const reviewId = "review-dedup";
    ledger.createLedger(makeInit(reviewId, repo, { headCommit: head, repoHeadCommits: { [repo]: head } }));
    const sameAsA = () =>
      candidate("src/a.ts", 10, { endLine: 12, title: "SQL injection via string concatenation", category: "security", severity: "high" });

    const first = await ledger.submitCandidates(reviewId, { passId: "p1", reviewerModel: "model-a", findings: [sameAsA()] });
    const idA = first.accepted[0].findingId;
    assert.match(idA, /^F-[0-9a-f]{12}$/, "findingId 为确定性短哈希");

    // 同 passId 立即重投：幂等且 reportedByPasses 去重（长度 1），状态文件字节级不变
    const bytesAfterFirst = readFileSync(join(stateDir, `${reviewId}.json`), "utf8");
    const resubmitted = await ledger.submitCandidates(reviewId, { passId: "p1", reviewerModel: "model-a", findings: [sameAsA()] });
    assert.deepEqual(resubmitted.merged, [idA]);
    assert.deepEqual(ledger.loadLedger(reviewId).findings[0].reportedByPasses, ["p1"]);
    assert.equal(readFileSync(join(stateDir, `${reviewId}.json`), "utf8"), bytesAfterFirst);

    const second = await ledger.submitCandidates(reviewId, {
      passId: "p2",
      reviewerModel: "model-b",
      findings: [
        // 0：同文件 + 同 category + 行距 1 + 标题相近（Jaccard 0.5 < 0.8）→ 按旧规则合并进 A
        candidate("src/a.ts", 14, { endLine: 16, title: "SQL injection via concatenated string query", category: "security", severity: "medium" }),
        // 1：category 不同但逐字同标题 + 行距 0 → 按高相似度规则合并进 A（旧版漏合并的三胞胎形态）
        candidate("src/a.ts", 10, { endLine: 12, title: "SQL injection via string concatenation", category: "performance" }),
        // 2：category 与 A 相同但标题无关 → 不合并（新 finding X）
        candidate("src/a.ts", 10, { endLine: 12, title: "Unused import left behind", category: "security" }),
        // 3：标题归一化后相同但行距 28 > 25 → 不合并（新 finding Z）
        candidate("src/a.ts", 45, { endLine: 47, title: "SQL INJECTION VIA STRING CONCATENATION", category: "security" }),
        // 4：大小写 / 连字符归一化后同标题 + 行距 0 → 合并进 A
        candidate("src/a.ts", 11, { endLine: 11, title: "SQL INJECTION via string-concatenation", category: "Security" }),
        // 5 / 6：边界用例的种子（标题 Jaccard 0.6，仅连规则 1 可合并，用于区隔规则 2）
        candidate("src/c.ts", 18, { endLine: 19, title: "Boundary gap five tokens here", category: "gap" }),
        candidate("src/d.ts", 19, { endLine: 20, title: "Boundary gap six tokens here", category: "gap" }),
      ],
    });
    assert.deepEqual(second.rejected, []);
    assert.equal(second.accepted.length, 4, JSON.stringify(second.accepted.map((f) => f.title)));
    assert.equal(second.merged.filter((id) => id === idA).length, 3);

    let state = ledger.loadLedger(reviewId);
    assert.equal(state.findings.length, 5);
    const mergedA = state.findings.find((f) => f.findingId === idA);
    assert.deepEqual(mergedA.reportedByPasses, ["p1", "p2"]);
    assert.deepEqual(mergedA.reviewerModels, ["model-a", "model-b"]);
    assert.equal(mergedA.startLine, 10);
    assert.equal(mergedA.endLine, 16);
    assert.equal(mergedA.severity, "high", "合并取更高严重度");

    // 边界（规则 1）：行距恰好 5 → 合并；行距 6 且标题 Jaccard 0.6 < 0.8 → 不合并
    const third = await ledger.submitCandidates(reviewId, {
      passId: "p3",
      findings: [
        candidate("src/c.ts", 12, { endLine: 12, title: "Boundary gap five", category: "gap" }),
        candidate("src/d.ts", 12, { endLine: 12, title: "Boundary gap six", category: "gap" }),
      ],
    });
    assert.equal(third.merged.length, 1);
    assert.equal(third.accepted.length, 1);

    // 同 passId 重复提交：幂等（reportedByPasses 去重，revision 不变）
    const idempotentA = await ledger.submitCandidates(reviewId, { passId: "p1", reviewerModel: "model-a", findings: [sameAsA()] });
    assert.deepEqual(idempotentA.merged, [idA]);
    assert.equal(idempotentA.accepted.length, 0);
    state = ledger.loadLedger(reviewId);
    assert.deepEqual(state.findings.find((f) => f.findingId === idA).reportedByPasses, ["p1", "p2"]);
    const revisionBefore = state.revision;

    // 非法项入账一次后，同样的非法提交不再重复记录（字节级幂等）
    const invalidBatch = () => [sameAsA(), candidate("nope/unknown.ts", 1, { title: "file missing everywhere" })];
    const rejectedOnce = await ledger.submitCandidates(reviewId, { passId: "p1", findings: invalidBatch() });
    assert.equal(rejectedOnce.rejected.length, 1);
    const bytesAfterReject = readFileSync(join(stateDir, `${reviewId}.json`), "utf8");
    const rejectedTwice = await ledger.submitCandidates(reviewId, { passId: "p1", findings: invalidBatch() });
    assert.equal(rejectedTwice.rejected.length, 1);
    assert.equal(readFileSync(join(stateDir, `${reviewId}.json`), "utf8"), bytesAfterReject, "重复提交不得改变状态文件");
    assert.equal(ledger.loadLedger(reviewId).revision, revisionBefore + 1);
    assert.equal(ledger.loadLedger(reviewId).rejectedSubmissions.length, 1);
  }));

// ---------------------------------------------------------------------------
// 3b. 高相似度跨 category 合并（真实台账 r-mx96rf1m-fcbb58 逐字同标题三胞胎漏合并）
// ---------------------------------------------------------------------------

test("test_high_similarity_dedup_merges_identical_title_triplets_across_categories", async () =>
  withStateDir(async ({ base }) => {
    const repo = join(base, "repo");
    const head = initGitRepo(repo, {
      "src/a.ts": sourceLines(100, "a"),
      "src/b.ts": sourceLines(100, "b"),
      "src/c.ts": sourceLines(100, "c"),
    });
    assert.equal(DEDUP_HIGH_SIMILARITY_JACCARD, 0.8);
    assert.equal(DEDUP_HIGH_SIMILARITY_LINE_GAP, 25);
    const reviewId = "review-dedup-similar";
    ledger.createLedger(makeInit(reviewId, repo, { headCommit: head, repoHeadCommits: { [repo]: head } }));

    // 逐字同标题、仅 category 命名不同、行距 <= 25 → 三条全部合并为一条（取更高严重度，行区间取并集）
    const triplet = await ledger.submitCandidates(reviewId, {
      passId: "p1",
      findings: [
        candidate("src/a.ts", 10, { endLine: 12, title: "Missing null check on user input", category: "correctness", severity: "high" }),
        candidate("src/a.ts", 14, { endLine: 16, title: "Missing null check on user input", category: "logic", severity: "medium" }),
        candidate("src/a.ts", 30, { endLine: 32, title: "Missing null check on user input", category: "style", severity: "low" }),
      ],
    });
    assert.equal(triplet.accepted.length, 1, JSON.stringify(triplet.accepted.map((f) => f.findingId)));
    assert.equal(triplet.merged.length, 2);
    let state = ledger.loadLedger(reviewId);
    assert.equal(state.findings.length, 1);
    assert.deepEqual(
      [state.findings[0].startLine, state.findings[0].endLine, state.findings[0].severity, state.findings[0].category],
      [10, 32, "high", "correctness"],
      "合并保留首条 category，行区间取并集，严重度取更高",
    );

    // 高相似但非逐字（Jaccard 5/6 ≈ 0.83）且 category 不同、行距 20 → 仍合并；
    // Jaccard 4/6 ≈ 0.67 且 category 不同 → 不合并；不同 category + 不同标题 → 不误合并
    const similar = await ledger.submitCandidates(reviewId, {
      passId: "p2",
      findings: [
        candidate("src/a.ts", 53, { title: "Missing null check on user", category: "performance" }),
        candidate("src/a.ts", 10, { title: "Missing null check on", category: "performance" }),
        candidate("src/a.ts", 10, { endLine: 12, title: "Unused variable never read", category: "style" }),
      ],
    });
    assert.equal(similar.merged.length, 1, JSON.stringify(similar));
    assert.equal(similar.accepted.length, 2, JSON.stringify(similar.accepted.map((f) => f.title)));
    state = ledger.loadLedger(reviewId);
    assert.equal(state.findings.length, 3);
    assert.deepEqual(
      state.findings.map((f) => [f.title, f.startLine, f.endLine]).sort((a, b) => a[1] - b[1] || a[2] - b[2]),
      [
        ["Missing null check on", 10, 10],
        ["Unused variable never read", 10, 12],
        ["Missing null check on user input", 10, 53],
      ],
    );

    // 行距边界：恰好 25 合并，26 不合并
    const boundaryReview = "review-dedup-gap";
    ledger.createLedger(makeInit(boundaryReview, repo, { headCommit: head, repoHeadCommits: { [repo]: head } }));
    const seeded = await ledger.submitCandidates(boundaryReview, {
      passId: "p1",
      findings: [
        candidate("src/b.ts", 10, { endLine: 12, title: "Same title here", category: "a" }),
        candidate("src/c.ts", 10, { endLine: 12, title: "Same title here", category: "a" }),
      ],
    });
    assert.equal(seeded.accepted.length, 2);
    const boundary = await ledger.submitCandidates(boundaryReview, {
      passId: "p2",
      findings: [
        candidate("src/b.ts", 38, { title: "Same title here", category: "b" }),
        candidate("src/c.ts", 39, { title: "Same title here", category: "b" }),
      ],
    });
    assert.equal(boundary.merged.length, 1, JSON.stringify(boundary));
    assert.equal(boundary.accepted.length, 1);
    assert.equal(boundary.merged[0], seeded.accepted[0].findingId, "行距 25 的 b.ts 合并，行距 26 的 c.ts 保持独立");

    // 同 passId 重提三条三胞胎：幂等（不再新增 finding）
    const idempotent = await ledger.submitCandidates(reviewId, {
      passId: "p1",
      findings: [
        candidate("src/a.ts", 10, { endLine: 12, title: "Missing null check on user input", category: "correctness", severity: "high" }),
        candidate("src/a.ts", 14, { endLine: 16, title: "Missing null check on user input", category: "logic", severity: "medium" }),
        candidate("src/a.ts", 30, { endLine: 32, title: "Missing null check on user input", category: "style", severity: "low" }),
      ],
    });
    assert.equal(idempotent.accepted.length, 0);
    assert.equal(idempotent.merged.length, 3);
    assert.equal(ledger.loadLedger(reviewId).findings.length, 3);
  }));

// ---------------------------------------------------------------------------
// 4. 0/1/2/3 票状态机与单投票者提示
// ---------------------------------------------------------------------------

test("test_complete_vote_state_machine_0_1_2_3_votes_and_single_voter_warning", async () =>
  withStateDir(async ({ base }) => {
    const repo = join(base, "repo");
    const head = initGitRepo(repo, { "src/a.ts": sourceLines(100, "a") });
    const reviewId = "review-votes";
    ledger.createLedger(makeInit(reviewId, repo, { headCommit: head, repoHeadCommits: { [repo]: head } }));
    const submitted = await ledger.submitCandidates(reviewId, {
      passId: "p0",
      findings: [1, 11, 21, 31, 41, 51, 61].map((line, i) =>
        candidate("src/a.ts", line, { title: `Distinct finding number ${i}`, category: `cat-${i}`, severity: i === 5 ? "high" : "medium" }),
      ),
    });
    assert.equal(submitted.accepted.length, 7);
    const [f0, f1, f2, f3, f4, f5, f6] = submitted.accepted.map((f) => f.findingId);

    const cast = (findingId, lens, verdict, voterId) =>
      ledger.recordVote(reviewId, vote(findingId, lens, verdict, voterId, 5));

    // f1: 1/1 TP；f2: 0/1 FP → 均 unverified
    let finding = await cast(f1, "REACHABILITY", "TRUE_POSITIVE", "v1");
    assert.deepEqual([finding.verificationStatus, finding.confidence, Object.keys(finding.votes).length], ["unverified", "unverified", 1]);
    finding = await cast(f2, "REACHABILITY", "FALSE_POSITIVE", "v2");
    assert.deepEqual([finding.verificationStatus, finding.confidence], ["unverified", "unverified"]);

    // f3: 2/2 TP → verified 且封顶 medium
    await cast(f3, "REACHABILITY", "TRUE_POSITIVE", "v3a");
    finding = await cast(f3, "IMPACT", "TRUE_POSITIVE", "v3b");
    assert.deepEqual([finding.verificationStatus, finding.confidence], ["verified", "medium"]);
    // f4: 2/3（1 FP）→ verified medium
    await cast(f4, "REACHABILITY", "TRUE_POSITIVE", "v4a");
    await cast(f4, "IMPACT", "TRUE_POSITIVE", "v4b");
    finding = await cast(f4, "DEFENSES", "FALSE_POSITIVE", "v4c");
    assert.deepEqual([finding.verificationStatus, finding.confidence], ["verified", "medium"]);
    // f5: 3/3 TP，同一 voterId → verified high + singleVoterWarning
    await cast(f5, "REACHABILITY", "TRUE_POSITIVE", "voter-x");
    await cast(f5, "IMPACT", "TRUE_POSITIVE", "voter-x");
    finding = await cast(f5, "DEFENSES", "TRUE_POSITIVE", "voter-x");
    assert.deepEqual([finding.verificationStatus, finding.confidence], ["verified", "high"]);
    // f6: 1/3 TP + 2 FP → rejected_false_positive
    await cast(f6, "REACHABILITY", "TRUE_POSITIVE", "v6a");
    await cast(f6, "IMPACT", "FALSE_POSITIVE", "v6b");
    finding = await cast(f6, "DEFENSES", "FALSE_POSITIVE", "v6c");
    assert.deepEqual([finding.verificationStatus, finding.confidence], ["rejected_false_positive", "low"]);

    let report = await ledger.renderReport(reviewId);
    assert.deepEqual(report.verifiedFindings.map((f) => f.findingId), [f5, f3, f4], "high 在前，其余按定位排序");
    assert.deepEqual(report.unverifiedFindings.map((f) => f.findingId), [f0, f1, f2]);
    assert.equal(report.filteredFalsePositives, 1);
    assert.equal(report.singleVoterWarnings.length, 1);
    assert.match(report.singleVoterWarnings[0], new RegExp(f5));
    assert.match(report.singleVoterWarnings[0], /voter-x/);
    assert.match(report.singleVoterWarnings[0], /REACHABILITY[\s\S]*IMPACT[\s\S]*DEFENSES/);
    const rendered5 = report.verifiedFindings.find((f) => f.findingId === f5);
    assert.deepEqual([rendered5.totalVotes, rendered5.tpVotes, rendered5.fpVotes], [3, 3, 0]);
    assert.match(rendered5.location, new RegExp(`^${repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:src/a\\.ts:51$`));

    // 覆盖投票：透镜去重、VoteRecord.revision 递增、状态机按最新投票重算
    finding = await cast(f3, "DEFENSES", "TRUE_POSITIVE", "v3c");
    assert.deepEqual([finding.verificationStatus, finding.confidence], ["verified", "high"]);
    assert.equal(finding.votes.DEFENSES.revision, 1);
    finding = await cast(f3, "DEFENSES", "FALSE_POSITIVE", "v3d");
    assert.deepEqual([finding.verificationStatus, finding.confidence], ["verified", "medium"]);
    assert.equal(finding.votes.DEFENSES.revision, 2);
    assert.equal(Object.keys(finding.votes).length, 3, "同透镜覆盖不新增票");
    finding = await cast(f3, "IMPACT", "FALSE_POSITIVE", "v3e");
    assert.deepEqual([finding.verificationStatus, finding.confidence], ["rejected_false_positive", "low"]);
    assert.equal(finding.votes.IMPACT.revision, 2);
    assert.equal(finding.votes.REACHABILITY.revision, 1);

    report = await ledger.renderReport(reviewId);
    assert.deepEqual(report.verifiedFindings.map((f) => f.findingId), [f5, f4]);
    assert.deepEqual(report.unverifiedFindings.map((f) => f.findingId), [f0, f1, f2]);
    assert.equal(report.filteredFalsePositives, 2);
    assert.ok(!report.markdown.includes(f3), "requireVerification=true 时被否决的 finding 不出现在报告正文");

    // requireVerification=false：被否决 finding 以带状态的形式出现在待验证列表
    const lenient = await ledger.renderReport(reviewId, { requireVerification: false });
    assert.deepEqual(lenient.unverifiedFindings.map((f) => f.findingId), [f0, f1, f2, f3, f6]);
    assert.equal(lenient.revisionStamp, report.revisionStamp, "渲染选项不影响 revisionStamp");

    // 非法投票
    await assert.rejects(ledger.recordVote(reviewId, vote("F-missing", "IMPACT", "TRUE_POSITIVE", "v")), /不存在/);
    await assert.rejects(ledger.recordVote(reviewId, vote(f0, "STYLE", "TRUE_POSITIVE", "v")), /lens/);
    await assert.rejects(ledger.recordVote(reviewId, vote(f0, "IMPACT", "MAYBE", "v")), /verdict/);
    await assert.rejects(ledger.recordVote(reviewId, vote(f0, "IMPACT", "TRUE_POSITIVE", "v", 0)), /行号/);
    await assert.rejects(ledger.recordVote(reviewId, vote(f0, "IMPACT", "TRUE_POSITIVE", "v", 101)), /行号/);
    await assert.rejects(ledger.recordVote(reviewId, { ...vote(f0, "IMPACT", "TRUE_POSITIVE", "v"), rationale: "   " }), /rationale/);
  }));

// ---------------------------------------------------------------------------
// 5. 覆盖率完备性与确定性 revisionStamp
// ---------------------------------------------------------------------------

test("test_coverage_completeness_and_deterministic_revision_stamp", async () =>
  withStateDir(async ({ base }) => {
    const repo = join(base, "repo");
    const head = initGitRepo(repo, { "src/a.ts": sourceLines(30, "a"), "src/b.ts": sourceLines(30, "b") });
    const reviewId = "review-coverage";
    const inherited = {
      findingId: "F-inh-000001",
      reviewId,
      category: "security",
      severity: "medium",
      title: "Inherited issue from previous review",
      description: "inherited",
      evidence: "inherited evidence",
      fileRef: { repo, path: "src/a.ts" },
      startLine: 2,
      endLine: 2,
      reportedByPasses: ["old-pass"],
      reviewerModels: [],
      votes: {},
      verificationStatus: "unverified",
      confidence: "unverified",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      sourceReviewId: "review-old",
      inheritedStatus: "open",
    };
    ledger.createLedger(
      makeInit(reviewId, repo, {
        headCommit: head,
        repoHeadCommits: { [repo]: head },
        slices: [{ reviewId, sliceId: "slice-1", format: "diff_ast", shuffleSeed: 1, estimatedTokens: 10, truncated: false, items: [], coverageTargets: ["slice-1"] }],
        coverage: [
          { target: "slice-1", kind: "slice", status: "pending" },
          { target: "src/a.ts", repo, kind: "file", status: "pending" },
          { target: "src/a.ts#part1", repo, kind: "part", status: "pending" },
          { target: "src/b.ts", repo, kind: "file", status: "pending" },
        ],
        inheritedFindings: [inherited],
      }),
    );

    await assert.rejects(ledger.markCoverage(reviewId, [{ target: "slice-1", status: "skipped" }]), /reason/);
    // 未知 target：错误信息附带合法 sliceId / 待覆盖 partId 样例，减少模型重试轮次（完整格式见 5b）
    await assert.rejects(
      ledger.markCoverage(reviewId, [{ target: "not-a-target", status: "scanned" }]),
      (error) => /未知 coverage target: not-a-target/.test(error.message) && /slice-1/.test(error.message) && /src\/a\.ts#part1/.test(error.message),
    );
    await assert.rejects(ledger.markCoverage(reviewId, [{ target: "slice-1", status: "done" }]), /status/);
    assert.equal(ledger.loadLedger(reviewId).revision, 0, "失败的 mark_coverage 不得产生任何写入");

    // 分片级标记：文件级条目仍 pending → INCOMPLETE_COVERAGE
    let marked = await ledger.markCoverage(reviewId, [{ target: "src/a.ts#part1", repo, status: "scanned" }]);
    assert.deepEqual([marked.summary.total, marked.summary.scanned, marked.summary.pending], [4, 1, 3]);
    let report = await ledger.renderReport(reviewId);
    assert.equal(report.coverage.pending, 3);
    assert.match(report.markdown, /INCOMPLETE_COVERAGE/);
    assert.ok(report.coverage.pendingTargets.some((t) => t.endsWith(":src/a.ts")), "遗漏清单包含文件级 target");
    assert.ok(report.coverage.pendingTargets.includes("slice-1"));
    assert.match(report.markdown, /slice-1/);
    assert.equal(report.revisionStamp, `${reviewId.slice(0, 8)}@${head.slice(0, 7)}#r1:${report.revisionStamp.split(":").pop()}`);
    assert.match(report.markdown, new RegExp(`revisionStamp: \`${reviewId.slice(0, 8)}@${head.slice(0, 7)}#r1:[0-9a-f]{8}\``));

    // 同状态重复 render：revisionStamp 与 markdown 完全一致；renderedAt 为独立 ISO 元数据
    const again = await ledger.renderReport(reviewId);
    assert.equal(again.revisionStamp, report.revisionStamp);
    assert.equal(again.markdown, report.markdown);
    assert.ok(!Number.isNaN(Date.parse(again.renderedAt)));
    assert.ok(!again.markdown.includes(again.renderedAt), "markdown 不得包含渲染时间戳");

    // 文件级标记联动其全部分片；全部覆盖后不再出现 INCOMPLETE_COVERAGE，且 revisionStamp 改变
    marked = await ledger.markCoverage(reviewId, [
      { target: "src/a.ts", repo, status: "scanned" },
      { target: "slice-1", status: "scanned" },
      { target: "src/b.ts", repo, status: "skipped", reason: "generated code" },
    ]);
    assert.deepEqual([marked.summary.scanned, marked.summary.skipped, marked.summary.pending], [3, 1, 0]);
    assert.ok(marked.state.coverage.every((entry) => entry.status !== "pending"));
    const complete = await ledger.renderReport(reviewId);
    assert.notEqual(complete.revisionStamp, report.revisionStamp, "mutation 必须改变 revisionStamp");
    assert.ok(!complete.markdown.includes("INCOMPLETE_COVERAGE"));
    assert.equal(ledger.loadLedger(reviewId).revision, 2);

    // markResolvedInherited：状态写入台账、revision 递增、重复标记幂等
    const resolved = await ledger.renderReport(reviewId, { markResolvedInherited: [{ findingId: "F-inh-000001", status: "resolved", reason: "fix landed" }] });
    assert.notEqual(resolved.revisionStamp, complete.revisionStamp);
    assert.match(resolved.markdown, /resolved/);
    assert.match(resolved.markdown, /fix landed/);
    assert.equal(ledger.loadLedger(reviewId).inheritedFindings[0].inheritedStatus, "resolved");
    const resolvedAgain = await ledger.renderReport(reviewId, { markResolvedInherited: [{ findingId: "F-inh-000001", status: "resolved", reason: "fix landed" }] });
    assert.equal(resolvedAgain.revisionStamp, resolved.revisionStamp);
    await assert.rejects(
      ledger.renderReport(reviewId, { markResolvedInherited: [{ findingId: "F-missing", status: "resolved" }] }),
      /不存在/,
    );
    await assert.rejects(
      ledger.renderReport(reviewId, { markResolvedInherited: [{ findingId: "F-inh-000001", status: "open" }] }),
      /status/,
    );

    // minSeverity 过滤
    await ledger.submitCandidates(reviewId, {
      passId: "p1",
      findings: [
        candidate("src/a.ts", 3, { title: "Low severity note", severity: "low" }),
        candidate("src/a.ts", 9, { title: "Critical severity issue", severity: "critical" }),
      ],
    });
    const all = await ledger.renderReport(reviewId);
    assert.equal(all.unverifiedFindings.length, 2);
    const onlyHigh = await ledger.renderReport(reviewId, { minSeverity: "high" });
    assert.deepEqual(onlyHigh.unverifiedFindings.map((f) => f.severity), ["critical"]);
    await assert.rejects(ledger.renderReport(reviewId, { minSeverity: "severe" }), /minSeverity/);
  }));

// ---------------------------------------------------------------------------
// 5b. files[].coverageStatus 实时回写 与 未知 target 报错样例封顶
// ---------------------------------------------------------------------------

test("test_mark_coverage_rewrites_file_coverage_status_and_unknown_target_hint_is_capped", async () =>
  withStateDir(async ({ base }) => {
    const repo = join(base, "repo");
    const head = initGitRepo(repo, { "src/big.ts": sourceLines(40, "big"), "src/small.ts": sourceLines(5, "small") });
    const reviewId = "review-file-status";
    const bigRef = { repo, path: "src/big.ts" };
    const smallRef = { repo, path: "src/small.ts" };
    const partIds = Array.from({ length: 12 }, (_, index) => `src/big.ts#part${index + 1}`);
    ledger.createLedger(
      makeInit(reviewId, repo, {
        headCommit: head,
        repoHeadCommits: { [repo]: head },
        files: [
          invFile(bigRef, "modified", 40, { partIds }),
          invFile(smallRef, "modified", 5, { partIds: ["src/small.ts"] }),
        ],
        slices: [
          { reviewId, sliceId: "slice-1", format: "diff_ast", shuffleSeed: 1, estimatedTokens: 10, truncated: false, items: [], coverageTargets: ["slice-1"] },
          { reviewId, sliceId: "slice-2", format: "diff_ast", shuffleSeed: 2, estimatedTokens: 10, truncated: false, items: [], coverageTargets: ["slice-2"] },
        ],
        coverage: [
          ...partIds.map((target) => ({ target, repo, kind: "part", status: "pending" })),
          { target: "src/small.ts", repo, kind: "part", status: "pending" },
        ],
      }),
    );

    // 未知 target 报错：列出全部 sliceId 与最多 10 个待覆盖 partId 样例，并给出改法提示
    await assert.rejects(ledger.markCoverage(reviewId, [{ target: "src/big.ts#part99", status: "scanned" }]), (error) => {
      assert.match(error.message, /未知 coverage target: src\/big\.ts#part99/);
      assert.match(error.message, /slice-1, slice-2|slice-2, slice-1/);
      assert.match(error.message, /partId 样例/);
      const samples = error.message.slice(error.message.indexOf("partId 样例"));
      assert.equal((samples.match(/src\/big\.ts#part\d+|src\/small\.ts/g) ?? []).length, 10, "partId 样例最多 10 个");
      assert.ok(!samples.includes("#part11") && !samples.includes("#part12") && !samples.includes("src/small.ts"), "按顺序截取前 10 个");
      assert.match(error.message, /repo/);
      return true;
    });
    assert.equal(ledger.loadLedger(reviewId).revision, 0);

    // 初始 pending；部分 part scanned → 仍 pending
    const fileStatus = () => Object.fromEntries(ledger.loadLedger(reviewId).files.map((file) => [file.fileRef.path, file.coverageStatus]));
    assert.deepEqual(fileStatus(), { "src/big.ts": "pending", "src/small.ts": "pending" });
    let marked = await ledger.markCoverage(reviewId, [{ target: "src/big.ts#part1", status: "scanned" }, { target: "src/big.ts#part2", status: "scanned" }]);
    assert.equal(marked.summary.scanned, 2);
    assert.deepEqual(fileStatus(), { "src/big.ts": "pending", "src/small.ts": "pending" });

    // 经 sliceId 标记不涉及这些文件 → 其状态不变；全 skipped → skipped
    await ledger.markCoverage(reviewId, [{ target: "src/small.ts", status: "skipped", reason: "generated" }]);
    assert.deepEqual(fileStatus(), { "src/big.ts": "pending", "src/small.ts": "skipped" });

    // 全部 part 均 scanned / skipped 且无 pending → scanned；回写后 revision 递增且持久化
    marked = await ledger.markCoverage(reviewId, partIds.slice(2).map((target) => ({ target, status: "scanned" })));
    assert.equal(marked.summary.pending, 0);
    assert.deepEqual(fileStatus(), { "src/big.ts": "scanned", "src/small.ts": "skipped" });
    const persisted = JSON.parse(readFileSync(join(base, "state", `${reviewId}.json`), "utf8"));
    assert.deepEqual(persisted.files.map((file) => [file.fileRef.path, file.coverageStatus]), [["src/big.ts", "scanned"], ["src/small.ts", "skipped"]]);
    assert.equal(persisted.revision, 3, "三次有效标记各递增一次 revision");

    // 同状态重复标记不写入：回写也不改变 revision（字节级幂等）
    const before = readFileSync(join(base, "state", `${reviewId}.json`), "utf8");
    await ledger.markCoverage(reviewId, [{ target: "src/big.ts#part3", status: "scanned" }]);
    assert.equal(readFileSync(join(base, "state", `${reviewId}.json`), "utf8"), before);

    // 没有 coverage 条目的文件（未入清单切片）保持 pending，不因其他文件回写而误变
    assert.equal(ledger.loadLedger(reviewId).files.find((file) => file.fileRef.path === "src/small.ts").coverageStatus, "skipped");
  }));

// ---------------------------------------------------------------------------
// 6. 并发 submit / vote 零丢更新（真实多子进程）
// ---------------------------------------------------------------------------

const WORKER_SOURCE = `
import * as ledger from ${JSON.stringify(LEDGER_URL)};

const [role, reviewId, ...rest] = process.argv.slice(2);
process.stdout.write("ready\\n");
// 父进程以 stdin.end("go\\n") 同时放行全部 worker；收到数据后立即关闭 stdin，避免残留句柄阻塞退出
const chunk = await new Promise((resolve) => process.stdin.once("data", resolve));
process.stdin.destroy();
if (String(chunk).trim() !== "go") throw new Error("unexpected go signal: " + chunk);

try {
  let payload;
  if (role === "submit") {
    const [passId, findingsJson] = rest;
    const result = await ledger.submitCandidates(reviewId, { passId, findings: JSON.parse(findingsJson) });
    payload = { ok: true, accepted: result.accepted.map((f) => f.findingId), merged: result.merged, rejected: result.rejected };
  } else if (role === "vote") {
    const [findingId, lens, voterId, line] = rest;
    const finding = await ledger.recordVote(reviewId, {
      findingId,
      lens,
      verdict: "TRUE_POSITIVE",
      decisiveLocation: { file: "src/a.ts", line: Number(line) },
      rationale: "worker vote",
      voterId,
    });
    payload = { ok: true, votes: Object.keys(finding.votes).sort(), status: finding.verificationStatus, confidence: finding.confidence };
  } else {
    throw new Error("unknown role: " + role);
  }
  process.stdout.write(JSON.stringify(payload) + "\\n");
} catch (error) {
  process.stdout.write(JSON.stringify({ ok: false, error: String(error?.message ?? error) }) + "\\n");
  process.exitCode = 1;
}
`;

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 超时（${ms}ms）`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** 过滤 Node 版本相关的实验特性告警等无关 stderr 噪声，保留真实错误。 */
function meaningfulStderr(stderr) {
  return stderr
    .split("\n")
    .filter((line) => line.trim() !== "" && !/ExperimentalWarning|trace-warnings|Type Stripping/i.test(line))
    .join("\n");
}

function spawnWorker(scriptPath, args, env) {
  const child = spawn(process.execPath, [scriptPath, ...args], { env, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  let markReady;
  const ready = withTimeout(
    new Promise((resolveReady) => {
      markReady = resolveReady;
    }),
    30_000,
    "worker 就绪",
  );
  child.stderr.on("data", (chunk) => {    stderr += chunk;
  });
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
    if (stdout.includes("ready\n")) markReady();
  });
  const done = withTimeout(
    new Promise((resolveDone) =>
      child.on("close", (code) => {
        resolveDone({ code, stdout, stderr: meaningfulStderr(stderr), exit: child.exitCode });
      }),
    ),
    120_000,
    "worker 退出",
  );
  return { child, ready, done };
}

function parseWorkerResult(worker, output) {
  assert.equal(output.code, 0, `worker 异常退出: ${output.stderr}`);
  assert.equal(output.stderr, "", `worker 不得输出 stderr（尤其 ENOENT rename）: ${output.stderr}`);
  const lines = output.stdout.trim().split("\n");
  assert.equal(lines[0], "ready");
  const payload = JSON.parse(lines[lines.length - 1]);
  assert.equal(payload.ok, true, JSON.stringify(payload));
  return payload;
}

test("test_concurrent_submit_and_votes_no_lost_updates", async () =>
  withStateDir(async ({ base, stateDir }) => {
    const repo = join(base, "repo");
    const head = initGitRepo(repo, { "src/a.ts": sourceLines(200, "a") });
    const reviewId = "review-concurrent";
    ledger.createLedger(
      makeInit(reviewId, repo, {
        headCommit: head,
        repoHeadCommits: { [repo]: head },
        coverage: [{ target: "slice-1", kind: "slice", status: "pending" }],
      }),
    );
    const seeded = await ledger.submitCandidates(reviewId, {
      passId: "seed",
      findings: [
        candidate("src/a.ts", 1, { title: "Vote target one", category: "target-one" }),
        candidate("src/a.ts", 5, { title: "Vote target two", category: "target-two" }),
      ],
    });
    const [targetOne, targetTwo] = seeded.accepted.map((f) => f.findingId);
    const revisionAfterSeed = ledger.loadLedger(reviewId).revision;
    assert.equal(revisionAfterSeed, 1);

    // 6 个真实子进程：3 路 submit_candidates + 3 路对同一 finding 的不同透镜投票
    const scriptPath = join(base, "ledger-worker.mjs");
    writeFileSync(scriptPath, WORKER_SOURCE);
    const env = { ...process.env, CODE_REVIEW_STATE_DIR: stateDir };
    const childFindings = {
      "pass-a": [20, 30],
      "pass-b": [40, 50],
      "pass-c": [60, 70],
    };
    const childArgs = [
      ...Object.entries(childFindings).map(([passId, lines]) => [
        "submit",
        reviewId,
        passId,
        JSON.stringify(lines.map((line) => candidate("src/a.ts", line, { title: `Child finding ${passId} line ${line}`, category: `child-${line}` }))),
      ]),
      ...["REACHABILITY", "IMPACT", "DEFENSES"].map((lens, index) => ["vote", reviewId, targetOne, lens, `child-voter-${index}`, String(1 + index)]),
    ];
    const workers = childArgs.map((args) => spawnWorker(scriptPath, args, env));
    await Promise.all(workers.map((worker) => worker.ready));
    for (const worker of workers) worker.child.stdin.end("go\n");

    // 进程内 6 路并发：3 路 submit_candidates + 3 路对另一 finding 的不同透镜投票
    const inProcess = [
      ...[
        ["pass-d", 80],
        ["pass-e", 90],
        ["pass-f", 100],
      ].map(([passId, line]) =>
        ledger
          .submitCandidates(reviewId, {
            passId,
            findings: [candidate("src/a.ts", line, { title: `In-process finding ${passId}`, category: `inproc-${line}` })],
          })
          .then((result) => ({ kind: "submit", passId, ...result })),
      ),
      ...["REACHABILITY", "IMPACT", "DEFENSES"].map((lens, index) =>
        ledger
          .recordVote(reviewId, vote(targetTwo, lens, "TRUE_POSITIVE", `parent-voter-${index}`, 6 + index))
          .then((finding) => ({ kind: "vote", lens, findingId: finding.findingId })),
      ),
    ];

    const outputs = await Promise.all([...workers.map((worker) => worker.done), ...inProcess]);
    const childOutputs = outputs.slice(0, workers.length);
    const parentResults = outputs.slice(workers.length);
    const childPayloads = childOutputs.map((output, index) => parseWorkerResult(workers[index], output));
    for (const [index, payload] of childPayloads.entries()) {
      if (index < 3) {
        assert.deepEqual(payload.rejected, []);
        assert.deepEqual(payload.merged, []);
        assert.equal(payload.accepted.length, 2, `子进程 ${index} 的两个 finding 均应入账`);
      } else {
        assert.ok(payload.votes.includes(childArgs[index][3]), "子进程返回的 finding 必须包含自己刚投的透镜");
        assert.ok(payload.votes.length <= 3);
      }
    }
    assert.deepEqual(parentResults.filter((r) => r.kind === "submit").flatMap((r) => r.accepted.map((f) => f.findingId)).length, 3);
    assert.equal(parentResults.filter((r) => r.kind === "vote").length, 3);

    // 零丢更新：全部 6 + 3 个新 finding 与 6 张票都在最终权威台账中
    const finalState = ledger.loadLedger(reviewId);
    assert.equal(finalState.findings.length, 11, JSON.stringify(finalState.findings.map((f) => f.title)));
    assert.equal(finalState.revision, revisionAfterSeed + 12, "每次成功 mutation 恰好递增一次 revision");
    assert.deepEqual(finalState.rejectedSubmissions, []);
    const expectedLines = [1, 5, 20, 30, 40, 50, 60, 70, 80, 90, 100];
    assert.deepEqual(
      finalState.findings.map((f) => f.startLine).sort((a, b) => a - b),
      expectedLines,
    );
    for (const [passId, lines] of Object.entries(childFindings)) {
      for (const line of lines) {
        const finding = finalState.findings.find((f) => f.startLine === line);
        assert.deepEqual(finding.reportedByPasses, [passId]);
      }
    }
    for (const id of [targetOne, targetTwo]) {
      const finding = finalState.findings.find((f) => f.findingId === id);
      assert.deepEqual(Object.keys(finding.votes).sort(), ["DEFENSES", "IMPACT", "REACHABILITY"]);
      assert.deepEqual([finding.verificationStatus, finding.confidence], ["verified", "high"]);
    }
    assert.equal(
      readdirSync(stateDir).filter((name) => name.endsWith(".tmp") || name.endsWith(".lock")).length,
      0,
      "不得残留临时文件或锁文件",
    );

    // 陈旧锁（> 30s）被回收：后续操作正常执行
    const lockPath = ledger.getLockPath(reviewId);
    writeFileSync(lockPath, JSON.stringify({ reviewId, pid: 999999, token: "stale", createdAt: "2000-01-01T00:00:00.000Z" }));
    const stale = new Date(Date.now() - 60_000);
    utimesSync(lockPath, stale, stale);
    const recovered = await ledger.markCoverage(reviewId, [{ target: "slice-1", status: "scanned" }]);
    assert.equal(recovered.summary.pending, 0);
    assert.equal(existsSync(lockPath), false);

    // 新鲜锁：等待而非覆盖；锁释放后继续执行
    writeFileSync(lockPath, JSON.stringify({ reviewId, pid: 999999, token: "fresh", createdAt: new Date().toISOString() }));
    let settled = false;
    const waiting = ledger.markCoverage(reviewId, [{ target: "slice-1", status: "skipped", reason: "not applicable" }]).finally(() => {
      settled = true;
    });
    await sleep(300);
    assert.equal(settled, false, "他人持有的新鲜锁必须等待");
    assert.ok(existsSync(lockPath), "等待期间不得删除他人的锁");
    unlinkSync(lockPath);
    await waiting;
    assert.equal(existsSync(lockPath), false);
    assert.equal(ledger.loadLedger(reviewId).coverage[0].reason, "not applicable");
  }));

// ---------------------------------------------------------------------------
// 7. 多仓省略 repo 的逃逸软链、悬空软链与循环软链
// ---------------------------------------------------------------------------

test("test_symlink_escape_with_omitted_repo_dangling_targets_and_loops", async () =>
  withStateDir(async ({ base }) => {
    const repoA = join(base, "repoA");
    const repoB = join(base, "repoB");
    const outside = join(base, "outside");
    const headA = initGitRepo(repoA, { "src/index.ts": sourceLines(30, "a"), "src/tracked.ts": sourceLines(5, "t") });
    const headB = initGitRepo(repoB, { "src/index.ts": sourceLines(40, "b") });
    mkdirSync(outside);
    writeFileSync(join(outside, "secret.ts"), sourceLines(100, "s"));
    // 多仓省略 repo：仅 repoA 存在该路径（软链目标存在）→ owners 唯一命中，仍须边界校验
    symlinkSync(join(outside, "secret.ts"), join(repoA, "escape.ts"));
    // 悬空软链：目标不存在且位于仓外
    symlinkSync(join(outside, "missing.ts"), join(repoA, "dangling-outside.ts"));
    // 仓内悬空软链：目标仅不存在，落点仍在仓内，应通过边界校验
    symlinkSync("./src/missing-inside.ts", join(repoA, "dangling-inside.ts"));
    // 循环软链
    symlinkSync("loop-b.ts", join(repoA, "loop-a.ts"));
    symlinkSync("loop-a.ts", join(repoA, "loop-b.ts"));

    const reviewId = "review-symlink-escape";
    ledger.createLedger(
      makeInit(reviewId, repoA, { headCommit: headA, relatedRepos: [repoB], repoHeadCommits: { [repoA]: headA, [repoB]: headB } }),
    );
    const result = await ledger.submitCandidates(reviewId, {
      passId: "p1",
      findings: [
        candidate("escape.ts", 3), // 0：多仓省略 repo 的文件软链逃逸
        candidate("dangling-outside.ts", 3, { repo: repoA }), // 1：悬空软链指向仓外不存在文件
        candidate("loop-a.ts", 3, { repo: repoA }), // 2：循环软链必须终止并拒绝
        candidate("dangling-inside.ts", 3, { repo: repoA }), // 3：仓内悬空软链通过边界校验，仅因无内容可用被拒
        candidate("src/tracked.ts", 5, { repo: repoA }), // 4：正常文件
      ],
    });
    const reasons = Object.fromEntries(result.rejected.map((entry) => [entry.index, entry.reason]));
    assert.match(reasons[0], /越界/, "多仓省略 repo 时唯一命中的软链逃逸必须在身份解析阶段拒绝");
    assert.match(reasons[1], /越界/, "指向仓外不存在文件的悬空软链必须按越界拒绝");
    assert.match(reasons[2], /软链|symbolic/, "循环软链必须终止并给出明确错误");
    assert.match(reasons[3], /无法确定文件内容/, "仓内悬空软链通过边界校验，仅因无内容可用被拒");
    assert.deepEqual(result.accepted.map((f) => f.fileRef.path), ["src/tracked.ts"]);
  }));

// ---------------------------------------------------------------------------
// 8. committed 快照隔离：未跟踪新文件拒收、monorepo 子目录 blob、deleted 无 oldFileRef
// ---------------------------------------------------------------------------

test("test_committed_snapshot_isolation_subdir_blob_and_deleted_without_old_file_ref", async () =>
  withStateDir(async ({ base }) => {
    // (a) committed review：建账后工作区新增的未跟踪文件不得经磁盘回退被收下
    const repo = join(base, "repo");
    const head = initGitRepo(repo, { "src/a.ts": sourceLines(30, "a") });
    ledger.createLedger(
      makeInit("review-untracked", repo, {
        headCommit: head,
        repoHeadCommits: { [repo]: head },
        files: [invFile({ repo, path: "src/a.ts" }, "modified", 30)],
      }),
    );
    writeFileSync(join(repo, "sneaky.ts"), sourceLines(50, "s")); // 建账后才出现的未跟踪文件
    let result = await ledger.submitCandidates("review-untracked", {
      passId: "p1",
      findings: [candidate("sneaky.ts", 10, { title: "untracked after inventory" }), candidate("src/a.ts", 30, { title: "tracked line 30" })],
    });
    assert.deepEqual(result.rejected.map((entry) => entry.index), [0], JSON.stringify(result.rejected));
    assert.match(result.rejected[0].reason, /无法确定文件内容/);
    assert.deepEqual(result.accepted.map((f) => f.fileRef.path), ["src/a.ts"]);

    // (b) monorepo 子目录 repoPath：blob 以 `./` 相对 cwd 解析，按提交内容校验而非工作区未提交修改
    const mono = join(base, "monorepo");
    initGitRepo(mono, { "packages/app/src/a.ts": sourceLines(30, "m") });
    const monoHead = runGit(mono, ["rev-parse", "HEAD"]);
    const sub = join(mono, "packages", "app");
    writeFileSync(join(sub, "src", "a.ts"), sourceLines(60, "w")); // 工作区未提交修改
    ledger.createLedger(
      makeInit("review-subdir", sub, {
        headCommit: monoHead,
        repoHeadCommits: { [sub]: monoHead },
        files: [invFile({ repo: sub, path: "src/a.ts" }, "modified", 30)],
      }),
    );
    result = await ledger.submitCandidates("review-subdir", {
      passId: "p1",
      findings: [candidate("src/a.ts", 30, { title: "subdir 30 in commit" }), candidate("src/a.ts", 45, { title: "subdir 45 only on disk" })],
    });
    assert.deepEqual(result.rejected.map((entry) => entry.index), [1], JSON.stringify(result.rejected));
    assert.match(result.rejected[0].reason, /行号越界.*30/);

    // (c) deleted 且 oldFileRef 未定义（真实 buildInventory 形态）：行数取 baseRef 旧 blob，而非 inventory 行数
    const del = join(base, "deleted");
    initGitRepo(del, { "src/gone.ts": sourceLines(20, "g"), "src/keep.ts": sourceLines(5, "k") });
    runGit(del, ["rm", "-q", "src/gone.ts"]);
    runGit(del, ["commit", "-q", "-m", "remove gone"]);
    const delHead = runGit(del, ["rev-parse", "HEAD"]);
    ledger.createLedger(
      makeInit("review-deleted", del, {
        baseRef: "HEAD~1",
        headCommit: delHead,
        repoHeadCommits: { [del]: delHead },
        files: [invFile({ repo: del, path: "src/gone.ts" }, "deleted", 5)], // 行数故意失真
      }),
    );
    result = await ledger.submitCandidates("review-deleted", {
      passId: "p1",
      findings: [
        candidate("src/gone.ts", 15, { title: "deleted 15 from baseRef blob" }),
        candidate("src/gone.ts", 25, { title: "deleted 25 beyond baseRef blob" }),
      ],
    });
    assert.deepEqual(result.rejected.map((entry) => entry.index), [1], JSON.stringify(result.rejected));
    assert.match(result.rejected[0].reason, /行号越界.*20/);
    assert.deepEqual(result.accepted.map((f) => f.startLine), [15]);
  }));

// ---------------------------------------------------------------------------
// 9. 陈旧锁回收 TOCTOU：锁已被替换时绝不误删
// ---------------------------------------------------------------------------

test("test_break_stale_lock_spares_replacement_lock", async () =>
  withStateDir(async ({ base }) => {
    const repo = join(base, "repo");
    const head = initGitRepo(repo, { "src/a.ts": sourceLines(10, "a") });
    const reviewId = "review-lock-toctou";
    ledger.createLedger(
      makeInit(reviewId, repo, {
        headCommit: head,
        repoHeadCommits: { [repo]: head },
        coverage: [{ target: "slice-1", kind: "slice", status: "pending" }],
      }),
    );
    const lockPath = ledger.getLockPath(reviewId);
    const staleOwner = JSON.stringify({ reviewId, pid: 999999, token: "stale", createdAt: "2000-01-01T00:00:00.000Z" });
    const backdate = (path) => {
      const stale = new Date(Date.now() - 60_000);
      utimesSync(path, stale, stale);
    };

    writeFileSync(lockPath, staleOwner);
    backdate(lockPath);
    const staleStats = ledger.lockIsStale(lockPath);
    assert.ok(staleStats && typeof staleStats.ino === "number", "陈旧锁应返回其 Stats");

    // 场景 A：lockIsStale 与 breakStaleLock 之间，其他进程回收旧锁并以同 inode 覆盖写入新锁（mtime 新鲜）
    writeFileSync(lockPath, JSON.stringify({ reviewId, pid: 999998, token: "replacement-a", createdAt: new Date().toISOString() }));
    ledger.breakStaleLock(lockPath, staleStats);
    assert.ok(existsSync(lockPath), "不得误删已替换的新锁（mtime 已更新）");
    assert.equal(JSON.parse(readFileSync(lockPath, "utf8")).token, "replacement-a");

    // 场景 B：新锁为 unlink 后重建（inode 不同），即便 mtime 看起来陈旧（时钟回拨）也不得删除
    unlinkSync(lockPath);
    writeFileSync(lockPath, JSON.stringify({ reviewId, pid: 999997, token: "replacement-b", createdAt: new Date().toISOString() }));
    backdate(lockPath);
    ledger.breakStaleLock(lockPath, staleStats);
    assert.ok(existsSync(lockPath), "inode 不同即视为新锁，不得删除");
    assert.equal(JSON.parse(readFileSync(lockPath, "utf8")).token, "replacement-b");

    // 未被替换的真正陈旧锁：以 lockIsStale 的 Stats 回收；锁已消失或无 Stats 时为 no-op
    unlinkSync(lockPath);
    writeFileSync(lockPath, staleOwner);
    backdate(lockPath);
    ledger.breakStaleLock(lockPath, ledger.lockIsStale(lockPath));
    assert.equal(existsSync(lockPath), false, "未被替换的陈旧锁应被回收");
    ledger.breakStaleLock(lockPath, undefined);
    ledger.breakStaleLock(lockPath, staleStats);
    assert.equal(existsSync(lockPath), false);

    // 并发恢复路径：acquireLock 内部同样以 lockIsStale 的 Stats 为准回收未被替换的陈旧锁
    writeFileSync(lockPath, staleOwner);
    backdate(lockPath);
    const recovered = await ledger.markCoverage(reviewId, [{ target: "slice-1", status: "scanned" }]);
    assert.equal(recovered.summary.pending, 0);
    assert.equal(existsSync(lockPath), false);
  }));

// ---------------------------------------------------------------------------
// 12. 跨 pass 同行 / 近行去重：anima 会话真实漏合并样本（共享代码标识符）
// ---------------------------------------------------------------------------

test("test_cross_pass_dedup_merges_anima_samples_sharing_code_identifiers_and_keeps_same_pass_strict", async () =>
  withStateDir(async ({ base }) => {
    const repo = join(base, "repo");
    const head = initGitRepo(repo, {
      "src/regional-multi.ts": sourceLines(400, "rm"),
      "src/index.ts": sourceLines(600, "ix"),
      "src/other.ts": sourceLines(100, "o"),
    });
    assert.equal(DEDUP_CROSS_PASS_LINE_GAP, 3);
    assert.equal(DEDUP_CROSS_PASS_JACCARD, 0.75);
    const reviewId = "review-anima-dedup";
    ledger.createLedger(makeInit(reviewId, repo, { headCommit: head, repoHeadCommits: { [repo]: head } }));

    // pass 1：三条真实样本的第一份报告（category 各不相同，模拟两路 Detector 命名不一致）
    const pass1 = await ledger.submitCandidates(reviewId, {
      passId: "p1",
      findings: [
        candidate("src/regional-multi.ts", 317, { category: "correctness", severity: "high", title: "buildDualBasePrompt 在 top_bottom / foreground_background 偏置落点错位" }),
        candidate("src/regional-multi.ts", 96, { category: "correctness", severity: "high", title: "SHIFTED_LAYOUT_PREFIXES 新增的上下前缀及偏置侧起手词未被 LAYOUT_SPECS.starter 匹配" }),
        candidate("src/index.ts", 528, { category: "correctness", severity: "medium", title: "InteractionDraw / buildMultiGraph 将 framing 放宽为 DrawMultiFraming" }),
      ],
    });
    assert.equal(pass1.accepted.length, 3, JSON.stringify(pass1.rejected));
    const [biasId, starterId, framingId] = pass1.accepted.map((f) => f.findingId);

    // pass 2：同一位置的第二份报告（标题措辞不同、category 不同、Jaccard 低于旧门槛 0.4）→ 必须合并
    const pass2 = await ledger.submitCandidates(reviewId, {
      passId: "p2",
      findings: [
        candidate("src/regional-multi.ts", 317, { category: "logic", severity: "medium", title: "buildDualBasePrompt 在 placement 为 left/right 时仍对 top_bottom 做偏置" }),
        candidate("src/regional-multi.ts", 96, { category: "performance", severity: "low", title: "LAYOUT_SPECS.top_bottom 的 starter 正则截断 SHIFTED_LAYOUT_PREFIXES" }),
        candidate("src/index.ts", 531, { category: "style", severity: "low", title: "InteractionDraw/buildMultiGraph 放宽 framing 为 very_wide 但上游未同步" }),
      ],
    });
    assert.deepEqual(pass2.accepted, [], JSON.stringify(pass2.accepted.map((f) => f.title)));
    assert.deepEqual([...pass2.merged].sort(), [biasId, starterId, framingId].sort(), "三组样本全部合并进 pass 1 的 finding");
    let state = ledger.loadLedger(reviewId);
    assert.equal(state.findings.length, 3);
    for (const finding of state.findings) assert.deepEqual(finding.reportedByPasses, ["p1", "p2"]);
    assert.deepEqual(
      state.findings.map((f) => [f.findingId, f.startLine, f.endLine, f.severity]).sort(),
      [
        [biasId, 317, 317, "high"],
        [starterId, 96, 96, "high"],
        [framingId, 528, 531, "medium"],
      ].sort(),
      "合并保留更高严重度，行区间取并集",
    );

    // 对照 1：跨 pass、同行、但无共享代码标识符且 Jaccard 为 0 → 不合并
    assert.equal((await ledger.submitCandidates(reviewId, { passId: "p3", findings: [candidate("src/other.ts", 10, { category: "a", title: "Missing null check on user input" })] })).accepted.length, 1);
    const control = await ledger.submitCandidates(reviewId, {
      passId: "p4",
      findings: [
        candidate("src/other.ts", 10, { category: "b", title: "Unused import left behind" }),
        // 对照 2：跨 pass、同行、仅自然语言相近（Jaccard 4/6 ≈ 0.67 < 0.75）且 category 不同 → 仍不合并（保留既有边界语义）
        candidate("src/other.ts", 11, { category: "b", title: "Missing null check on" }),
        // 对照 3：跨 pass、行距 4 > 3 且 Jaccard 低（仅共享普通词 on / user / input）→ 不合并
        candidate("src/other.ts", 15, { category: "b", title: "Missing guard on user input again" }),
      ],
    });
    assert.equal(control.accepted.length, 3, JSON.stringify(control.merged));
    assert.deepEqual(control.merged, []);

    // 对照 4：跨 pass 远距（行距 20）且 Jaccard 恰为 0.75（6/8）、category 不同 → 按跨 pass 门槛合并（旧门槛 0.8 不会合并）
    const far = await ledger.submitCandidates(reviewId, {
      passId: "p5",
      findings: [candidate("src/other.ts", 31, { category: "z", title: "Missing null check on user input extra tokens" })],
    });
    assert.equal(far.merged.length, 1, JSON.stringify(far));
    assert.equal(far.accepted.length, 0);
    assert.equal(ledger.loadLedger(reviewId).findings.length, 3 + 1 + 3, "三组样本 + 对照 1（含并入的对照 4）+ 对照 2/3 各一条");

    // 同 pass：同行、共享 buildDualBasePrompt 但措辞不同 → 严格门槛，不合并（同一 pass 故意报的不同缺陷）
    const samePassReview = "review-anima-same-pass";
    ledger.createLedger(makeInit(samePassReview, repo, { headCommit: head, repoHeadCommits: { [repo]: head } }));
    const samePass = await ledger.submitCandidates(samePassReview, {
      passId: "p1",
      findings: [
        candidate("src/regional-multi.ts", 317, { category: "correctness", title: "buildDualBasePrompt 偏置落点错位" }),
        candidate("src/regional-multi.ts", 317, { category: "performance", title: "buildDualBasePrompt 未校验 placement 取值" }),
      ],
    });
    assert.equal(samePass.accepted.length, 2, JSON.stringify(samePass.merged));
    assert.equal(ledger.loadLedger(samePassReview).findings.length, 2);
  }));

// 12b. 跨 pass 去重规则 3 收紧：文件名容器词干 / 同 receiver 互斥成员不得误合并，同成员与小驼峰函数名仍正常合并
test("test_cross_pass_dedup_prevents_class_stem_and_disjoint_member_false_merge", async () =>
  withStateDir(async ({ base }) => {
    const repo = join(base, "repo");
    const head = initGitRepo(repo, {
      "FileEnvManager.swift": sourceLines(300, "fem"),
      "Modules/KVStorage.swift": sourceLines(200, "kvs"),
      "src/storage.ts": sourceLines(100, "st"),
      "src/buildMultiGraph.ts": sourceLines(100, "bmg"),
      "src/regional-multi.ts": sourceLines(100, "rm"),
      "src/CacheStore.test.ts": sourceLines(100, "ct"),
    });
    // 反例统一使用不同 category，避免规则 1（同 category + Jaccard >= 0.4）干扰对规则 3 的判定
    const createReview = (reviewId) => ledger.createLedger(makeInit(reviewId, repo, { headCommit: head, repoHeadCommits: { [repo]: head } }));
    const assertNotMerged = (label, second) => {
      assert.equal(second.accepted.length, 1, `${label}: 第二份报告应作为独立 finding 入账（merged=${JSON.stringify(second.merged)}）`);
      assert.deepEqual(second.merged, [], label);
      assert.deepEqual(second.mergedDetails, [], label);
    };

    // 反例 1（真实 MR2 样本）：FileEnvManager.swift 中 FileEnv.useDownloader vs FileEnv.deinit —— 仅共享类名词干 FileEnv
    createReview("review-dedup-fileenv-manager");
    const femFirst = await ledger.submitCandidates("review-dedup-fileenv-manager", {
      passId: "p1",
      findings: [
        candidate("FileEnvManager.swift", 210, {
          endLine: 223,
          category: "concurrency",
          severity: "high",
          title: "共享 FileEnv.useDownloader 无同步读写，下载策略存在新的数据竞争",
        }),
      ],
    });
    assert.equal(femFirst.accepted.length, 1, JSON.stringify(femFirst.rejected));
    assert.deepEqual(femFirst.mergedDetails, []);
    const femSecond = await ledger.submitCandidates("review-dedup-fileenv-manager", {
      passId: "p2",
      findings: [
        candidate("FileEnvManager.swift", 210, {
          endLine: 212,
          category: "correctness",
          title: "旧代 FileEnv.deinit 会跨代删除新实例正在使用的 tmpPath",
        }),
      ],
    });
    assertNotMerged("FileEnv.useDownloader vs FileEnv.deinit", femSecond);
    assert.equal(ledger.loadLedger("review-dedup-fileenv-manager").findings.length, 2);

    // 反例 2：裸容器类名 KVStorage（与文件名同名）
    createReview("review-dedup-kvstorage-bare");
    await ledger.submitCandidates("review-dedup-kvstorage-bare", {
      passId: "p1",
      findings: [candidate("Modules/KVStorage.swift", 30, { category: "concurrency", title: "KVStorage 写操作未加锁" })],
    });
    const kvsBare = await ledger.submitCandidates("review-dedup-kvstorage-bare", {
      passId: "p2",
      findings: [candidate("Modules/KVStorage.swift", 30, { category: "correctness", title: "KVStorage 配额阈值下限缺失" })],
    });
    assertNotMerged("裸 KVStorage vs KVStorage", kvsBare);

    // 反例 3：同 receiver 不同成员 CacheStore.read vs CacheStore.evict（receiver 并非文件名）
    createReview("review-dedup-cachestore-members");
    await ledger.submitCandidates("review-dedup-cachestore-members", {
      passId: "p1",
      findings: [candidate("src/storage.ts", 40, { category: "concurrency", title: "CacheStore.read 存在竞态" })],
    });
    const cacheStore = await ledger.submitCandidates("review-dedup-cachestore-members", {
      passId: "p2",
      findings: [candidate("src/storage.ts", 40, { category: "resource", title: "CacheStore.evict 导致泄漏" })],
    });
    assertNotMerged("CacheStore.read vs CacheStore.evict", cacheStore);

    // 反例 4：透明单例段 FileEnv.shared.download vs FileEnv.shared.deinit（末段互斥）
    createReview("review-dedup-fileenv-shared");
    await ledger.submitCandidates("review-dedup-fileenv-shared", {
      passId: "p1",
      findings: [candidate("src/storage.ts", 60, { category: "concurrency", title: "FileEnv.shared.download 竞态" })],
    });
    const fileEnvShared = await ledger.submitCandidates("review-dedup-fileenv-shared", {
      passId: "p2",
      findings: [candidate("src/storage.ts", 60, { category: "performance", title: "FileEnv.shared.deinit 阻塞" })],
    });
    assertNotMerged("FileEnv.shared.download vs FileEnv.shared.deinit", fileEnvShared);

    // 正例 1：同文件同成员 KVStorage.setItem → 合并，并返回并集行区间与合并摘要
    createReview("review-dedup-kvstorage-member");
    const kvsFirst = await ledger.submitCandidates("review-dedup-kvstorage-member", {
      passId: "p1",
      findings: [candidate("Modules/KVStorage.swift", 120, { endLine: 125, category: "concurrency", title: "KVStorage.setItem 并发丢更新" })],
    });
    assert.equal(kvsFirst.accepted.length, 1, JSON.stringify(kvsFirst.rejected));
    const kvsSecond = await ledger.submitCandidates("review-dedup-kvstorage-member", {
      passId: "p2",
      findings: [
        candidate("Modules/KVStorage.swift", 121, { endLine: 126, category: "correctness", title: "KVStorage.setItem 写入路径缺校验" }),
        // 同批混入一条独立候选，验证 candidateIndices 取 findings[] 原始下标而非合并序号
        candidate("Modules/KVStorage.swift", 180, { category: "logic", title: "persist throttle window drift" }),
      ],
    });
    assert.equal(kvsSecond.accepted.length, 1, JSON.stringify(kvsSecond.rejected));
    assert.deepEqual(kvsSecond.merged, [kvsFirst.accepted[0].findingId]);
    assert.equal(kvsSecond.mergedDetails.length, 1);
    assert.deepEqual(
      {
        candidateIndices: kvsSecond.mergedDetails[0].candidateIndices,
        findingId: kvsSecond.mergedDetails[0].findingId,
        matchRule: kvsSecond.mergedDetails[0].matchRule,
        title: kvsSecond.mergedDetails[0].title,
        startLine: kvsSecond.mergedDetails[0].startLine,
        endLine: kvsSecond.mergedDetails[0].endLine,
        category: kvsSecond.mergedDetails[0].category,
      },
      {
        candidateIndices: [0],
        findingId: kvsFirst.accepted[0].findingId,
        matchRule: "rule3_cross_pass_identifier",
        title: "KVStorage.setItem 并发丢更新",
        startLine: 120,
        endLine: 126,
        category: "concurrency",
      },
      "mergedDetails 聚合 candidateIndices / matchRule 与合并后的并集行区间",
    );
    assert.deepEqual(kvsSecond.mergedDetails[0].fileRef, kvsFirst.accepted[0].fileRef);

    // 正例 2：小驼峰函数同名文件 buildMultiGraph.ts 中的 buildMultiGraph 不被文件名泛化误杀
    createReview("review-dedup-buildmultigraph");
    const bmgFirst = await ledger.submitCandidates("review-dedup-buildmultigraph", {
      passId: "p1",
      findings: [candidate("src/buildMultiGraph.ts", 20, { category: "correctness", title: "buildMultiGraph 放宽 framing" })],
    });
    const bmgSecond = await ledger.submitCandidates("review-dedup-buildmultigraph", {
      passId: "p2",
      findings: [candidate("src/buildMultiGraph.ts", 22, { category: "logic", title: "buildMultiGraph 上游未同步" })],
    });
    assert.deepEqual([bmgSecond.accepted.length, bmgSecond.merged], [0, [bmgFirst.accepted[0].findingId]], JSON.stringify(bmgSecond));
    assert.equal(bmgSecond.mergedDetails[0].matchRule, "rule3_cross_pass_identifier");

    // 正例 3：成员以普通词出现在另一侧：LAYOUT_SPECS.starter vs LAYOUT_SPECS.top_bottom 的 starter
    createReview("review-dedup-layout-specs");
    const specsFirst = await ledger.submitCandidates("review-dedup-layout-specs", {
      passId: "p1",
      findings: [candidate("src/regional-multi.ts", 50, { category: "correctness", title: "LAYOUT_SPECS.starter 正则未匹配" })],
    });
    const specsSecond = await ledger.submitCandidates("review-dedup-layout-specs", {
      passId: "p2",
      findings: [candidate("src/regional-multi.ts", 52, { category: "performance", title: "LAYOUT_SPECS.top_bottom 的 starter 截断前缀" })],
    });
    assert.deepEqual([specsSecond.accepted.length, specsSecond.merged], [0, [specsFirst.accepted[0].findingId]], JSON.stringify(specsSecond));
    assert.equal(specsSecond.mergedDetails[0].matchRule, "rule3_cross_pass_identifier");

    // 同 pass 重提（既有 finding 在调用前已含该 passId）→ 合并摘要标记 idempotent，而非命中的规则 1
    const kvsResubmit = await ledger.submitCandidates("review-dedup-kvstorage-member", {
      passId: "p1",
      findings: [candidate("Modules/KVStorage.swift", 120, { endLine: 125, category: "concurrency", title: "KVStorage.setItem 并发丢更新" })],
    });
    assert.deepEqual([kvsResubmit.accepted.length, kvsResubmit.merged.length, kvsResubmit.mergedDetails.length], [0, 1, 1]);
    assert.equal(kvsResubmit.mergedDetails[0].matchRule, "idempotent");
    assert.deepEqual(kvsResubmit.mergedDetails[0].candidateIndices, [0]);
    const samePassBatchReview = "review-dedup-same-pass-batch";
    createReview(samePassBatchReview);
    const samePassBatch = await ledger.submitCandidates(samePassBatchReview, {
      passId: "p1",
      findings: [
        candidate("src/storage.ts", 70, { category: "logic", title: "flush buffer without bounds check" }),
        candidate("src/storage.ts", 72, { category: "logic", title: "flush buffer without any bounds check" }),
      ],
    });
    assert.equal(samePassBatch.accepted.length, 1, JSON.stringify(samePassBatch.rejected));
    assert.deepEqual([samePassBatch.merged.length, samePassBatch.mergedDetails[0].matchRule, samePassBatch.mergedDetails[0].candidateIndices], [1, "rule1_same_category", [1]]);

    // 回归 F-fb55771909c9：双扩展文件名（CacheStore.test.ts）同样识别容器类名词干，防裸类名误合并
    createReview("review-dedup-double-ext");
    await ledger.submitCandidates("review-dedup-double-ext", {
      passId: "p1",
      findings: [candidate("src/CacheStore.test.ts", 20, { category: "correctness", title: "CacheStore 初始化泄漏" })],
    });
    const doubleExtSecond = await ledger.submitCandidates("review-dedup-double-ext", {
      passId: "p2",
      findings: [candidate("src/CacheStore.test.ts", 20, { category: "concurrency", title: "CacheStore.read 缓存污染" })],
    });
    assertNotMerged("双扩展文件 CacheStore.test.ts 裸类名不误合并", doubleExtSecond);

    // 回归 F-d9e8cc8bf42b：跨 pass 单批提交两条仅依赖 rule3 的重复项，首次合并后不得剥夺同批第二条的 crossPass 资格
    createReview("review-dedup-cross-pass-batch");
    const crossSeed = await ledger.submitCandidates("review-dedup-cross-pass-batch", {
      passId: "p1",
      findings: [candidate("src/buildMultiGraph.ts", 20, { category: "correctness", title: "buildMultiGraph 放宽 framing" })],
    });
    const crossBatch = await ledger.submitCandidates("review-dedup-cross-pass-batch", {
      passId: "p2",
      findings: [
        candidate("src/buildMultiGraph.ts", 21, { category: "logic", title: "buildMultiGraph 上游未同步" }),
        candidate("src/buildMultiGraph.ts", 22, { category: "performance", title: "buildMultiGraph 缺少边界守卫" }),
      ],
    });
    assert.equal(crossBatch.accepted.length, 0, `同批第二条不应新入账: ${JSON.stringify(crossBatch)}`);
    assert.deepEqual(crossBatch.merged, [crossSeed.accepted[0].findingId, crossSeed.accepted[0].findingId]);
    assert.equal(crossBatch.mergedDetails.length, 1);
    assert.deepEqual(crossBatch.mergedDetails[0].candidateIndices, [0, 1]);
    assert.equal(crossBatch.mergedDetails[0].matchRule, "rule3_cross_pass_identifier");
  }));

// ---------------------------------------------------------------------------
// 13. record_votes 批量投票：单次锁、逐条校验、部分拒绝、voterId 继承
// ---------------------------------------------------------------------------

test("test_record_votes_batch_single_lock_partial_rejects_voter_inheritance_and_compat_with_record_vote", async () =>
  withStateDir(async ({ base, stateDir }) => {
    const repo = join(base, "repo");
    const head = initGitRepo(repo, { "src/a.ts": sourceLines(100, "a") });
    const reviewId = "review-votes-batch";
    ledger.createLedger(makeInit(reviewId, repo, { headCommit: head, repoHeadCommits: { [repo]: head } }));
    const seeded = await ledger.submitCandidates(reviewId, {
      passId: "p1",
      findings: [candidate("src/a.ts", 10), candidate("src/a.ts", 20)],
    });
    const [f1, f2] = seeded.accepted.map((f) => f.findingId);
    const revisionAfterSeed = ledger.loadLedger(reviewId).revision;

    // 入参形态：votes 必须是 1..100 项数组
    await assert.rejects(ledger.recordVotes(reviewId, { votes: [] }), /votes/);
    await assert.rejects(ledger.recordVotes(reviewId, { votes: "REACHABILITY" }), /votes/);
    await assert.rejects(
      ledger.recordVotes(reviewId, { votes: Array.from({ length: 101 }, () => vote(f1, "IMPACT", "TRUE_POSITIVE", "v")) }),
      /votes.*100|100.*votes/,
    );
    await assert.rejects(ledger.recordVotes(reviewId, null), /入参/);

    // 5 票一批：2 合法、3 非法（行号越界 / finding 不存在 / lens 非法）→ 合法票全部入账，非法票逐条进 rejected
    const batch = await ledger.recordVotes(reviewId, {
      voterId: "verifier-batch",
      votes: [
        { ...vote(f1, "REACHABILITY", "TRUE_POSITIVE", undefined, 10), voterId: undefined },
        vote(f1, "IMPACT", "TRUE_POSITIVE", "override-voter", 12),
        vote(f1, "DEFENSES", "FALSE_POSITIVE", "verifier-batch", 999),
        vote("F-nope", "DEFENSES", "FALSE_POSITIVE", "verifier-batch", 1),
        vote(f1, "STYLE", "TRUE_POSITIVE", "verifier-batch", 1),
      ],
    });
    assert.deepEqual(
      batch.recorded.map((v) => [v.findingId, v.lens, v.verdict, v.revision, v.totalVotes, v.tpVotes, v.fpVotes, v.verificationStatus, v.confidence]),
      [
        [f1, "REACHABILITY", "TRUE_POSITIVE", 1, 1, 1, 0, "unverified", "unverified"],
        [f1, "IMPACT", "TRUE_POSITIVE", 1, 2, 2, 0, "verified", "medium"],
      ],
    );
    assert.equal(batch.recorded.length, 2);
    assert.deepEqual(
      batch.rejected.map((r) => [r.index, r.findingId, r.lens]),
      [
        [2, f1, "DEFENSES"],
        [3, "F-nope", "DEFENSES"],
        [4, f1, "STYLE"],
      ],
    );
    assert.match(batch.rejected[0].reason, /行号越界/);
    assert.match(batch.rejected[1].reason, /不存在/);
    assert.match(batch.rejected[2].reason, /lens 非法/);
    assert.equal("state" in batch, false, "record_votes 不回传 state");

    let state = ledger.loadLedger(reviewId);
    assert.equal(state.revision, revisionAfterSeed + 1, "整批只提交一次（单次锁、单次 revision）");
    const voted = state.findings.find((f) => f.findingId === f1);
    assert.equal(voted.votes.REACHABILITY.voterId, "verifier-batch", "未带 voterId 的票继承顶层默认 voterId");
    assert.equal(voted.votes.IMPACT.voterId, "override-voter", "票级 voterId 覆盖顶层默认");
    assert.equal(voted.votes.DEFENSES, undefined, "非法票不得写入");
    assert.deepEqual([voted.verificationStatus, voted.confidence], ["verified", "medium"]);
    assert.deepEqual(state.findings.find((f) => f.findingId === f2).votes, {});

    // 全部非法：recorded 为空、rejected 全量返回，台账字节级不变
    const bytesBefore = readFileSync(join(stateDir, `${reviewId}.json`), "utf8");
    const allRejected = await ledger.recordVotes(reviewId, { votes: [vote("F-nope", "IMPACT", "TRUE_POSITIVE", "v"), "not-an-object"] });
    assert.deepEqual(allRejected.recorded, []);
    assert.equal(allRejected.rejected.length, 2);
    assert.equal(allRejected.rejected[1].index, 1);
    assert.match(allRejected.rejected[1].reason, /对象/);
    assert.equal(readFileSync(join(stateDir, `${reviewId}.json`), "utf8"), bytesBefore);

    // 与单票 record_vote 互通：对同 (findingId, lens) 覆盖投票 → revision 递增到 2，结论由代码重算
    const third = await ledger.recordVotes(reviewId, {
      votes: [
        vote(f1, "DEFENSES", "FALSE_POSITIVE", "v3", 10),
        vote(f2, "REACHABILITY", "TRUE_POSITIVE", "v1", 20),
        vote(f2, "IMPACT", "FALSE_POSITIVE", "v2", 20),
        vote(f2, "DEFENSES", "FALSE_POSITIVE", "v3", 20),
      ],
    });
    assert.equal(third.recorded.length, 4);
    assert.deepEqual(
      third.recorded.map((v) => [v.lens, v.totalVotes, v.tpVotes, v.verificationStatus, v.confidence]),
      [
        ["DEFENSES", 3, 2, "verified", "medium"], // f1：2 TP + 1 FP → verified 但封顶 medium（与单票状态机一致）
        ["REACHABILITY", 1, 1, "unverified", "unverified"],
        ["IMPACT", 2, 1, "rejected_false_positive", "low"], // f2：2 票仅 1 TP → 否决
        ["DEFENSES", 3, 1, "rejected_false_positive", "low"],
      ],
    );
    state = ledger.loadLedger(reviewId);
    assert.equal(state.findings.find((f) => f.findingId === f1).votes.IMPACT.revision, 1);
    const overwritten = await ledger.recordVote(reviewId, vote(f1, "IMPACT", "TRUE_POSITIVE", "v9", 11));
    assert.equal(overwritten.votes.IMPACT.revision, 2);
    assert.equal(overwritten.votes.IMPACT.voterId, "v9");
  }));

// ---------------------------------------------------------------------------
// 14. submit_candidates 顺带 coverageEntries：同锁先候选后覆盖，非法条目整体报错不留半写状态
// ---------------------------------------------------------------------------

test("test_submit_candidates_with_coverage_entries_is_atomic_and_reports_coverage_summary", async () =>
  withStateDir(async ({ base, stateDir }) => {
    const repo = join(base, "repo");
    const head = initGitRepo(repo, { "src/a.ts": sourceLines(100, "a"), "src/b.ts": sourceLines(100, "b") });
    const aRef = { repo, path: "src/a.ts" };
    const bRef = { repo, path: "src/b.ts" };
    const reviewId = "review-submit-coverage";
    ledger.createLedger(
      makeInit(reviewId, repo, {
        headCommit: head,
        repoHeadCommits: { [repo]: head },
        files: [invFile(aRef, "modified", 100, { partIds: ["src/a.ts"] }), invFile(bRef, "modified", 100, { partIds: ["src/b.ts"] })],
        slices: [
          { sliceId: "slice-1", parts: [{ sliceId: "slice-1", fileRef: aRef, partId: "src/a.ts" }], format: "diff_ast", estimatedTokens: 100, lineCount: 100, riskTags: [], truncated: false },
          { sliceId: "slice-2", parts: [{ sliceId: "slice-2", fileRef: bRef, partId: "src/b.ts" }], format: "diff_ast", estimatedTokens: 100, lineCount: 100, riskTags: [], truncated: false },
        ],
        coverage: [
          { target: "src/a.ts", repo, kind: "part", status: "pending" },
          { target: "src/b.ts", repo, kind: "part", status: "pending" },
        ],
      }),
    );

    // 一次调用：候选 + 覆盖率同锁写入，响应附 coverageSummary
    const combined = await ledger.submitCandidates(reviewId, {
      passId: "p1",
      findings: [candidate("src/a.ts", 10)],
      coverageEntries: [
        { target: "slice-1", status: "scanned" },
        { target: "slice-2", status: "skipped", reason: "generated" },
      ],
    });
    assert.equal(combined.accepted.length, 1);
    assert.deepEqual(combined.coverageSummary, { total: 2, scanned: 1, skipped: 1, pending: 0, pendingTargets: [] });
    let state = ledger.loadLedger(reviewId);
    assert.deepEqual(
      state.coverage.map((entry) => [entry.target, entry.status, entry.reason]),
      [
        ["src/a.ts", "scanned", undefined],
        ["src/b.ts", "skipped", "generated"],
      ],
    );
    assert.deepEqual([state.files[0].coverageStatus, state.files[1].coverageStatus], ["scanned", "skipped"], "文件级 coverageStatus 同步回写");
    const revisionAfterCombined = state.revision;

    // 非法 coverageEntries（未知 target）：整体报错，且同批候选不落盘（字节级不变，不留半写状态）
    const bytesBefore = readFileSync(join(stateDir, `${reviewId}.json`), "utf8");
    await assert.rejects(
      ledger.submitCandidates(reviewId, {
        passId: "p2",
        findings: [candidate("src/a.ts", 30, { title: "must not be persisted" })],
        coverageEntries: [
          { target: "slice-1", status: "scanned" },
          { target: "no-such-target", status: "scanned" },
        ],
      }),
      /未知 coverage target: no-such-target/,
    );
    assert.equal(readFileSync(join(stateDir, `${reviewId}.json`), "utf8"), bytesBefore, "非法 coverageEntries 导致整批回滚");
    await assert.rejects(
      ledger.submitCandidates(reviewId, { passId: "p2", findings: [candidate("src/a.ts", 30)], coverageEntries: [{ target: "slice-1", status: "skipped" }] }),
      /skipped.*reason|reason/,
    );
    await assert.rejects(ledger.submitCandidates(reviewId, { passId: "p2", findings: [], coverageEntries: "slice-1" }), /coverageEntries/);
    assert.equal(ledger.loadLedger(reviewId).revision, revisionAfterCombined);

    // 不传 coverageEntries：响应结构 100% 兼容（不含 coverageSummary 键）
    const plain = await ledger.submitCandidates(reviewId, { passId: "p3", findings: [candidate("src/a.ts", 40)] });
    assert.equal("coverageSummary" in plain, false);
    // 传空数组：视为未提供，不报错也不附 summary
    const emptyCoverage = await ledger.submitCandidates(reviewId, { passId: "p4", findings: [candidate("src/a.ts", 80)], coverageEntries: [] });
    assert.equal("coverageSummary" in emptyCoverage, false);
    state = ledger.loadLedger(reviewId);
    assert.equal(state.findings.length, 3);
  }));

// ---------------------------------------------------------------------------
// 15. render_report 必打 findingId + includeCoverage + get_findings 增量查询（Verifier 两步查账）
// ---------------------------------------------------------------------------

test("test_render_report_includes_finding_id_and_get_findings_supports_index_and_batch_details", async () =>
  withStateDir(async ({ base }) => {
    assert.deepEqual([...VERIFICATION_STATUSES], ["unverified", "verified", "rejected_false_positive"]);
    assert.deepEqual([MAX_GET_FINDINGS_IDS, DEFAULT_GET_FINDINGS_LIMIT, MAX_GET_FINDINGS_LIMIT], [20, 50, 200]);
    const repo = join(base, "repo");
    const head = initGitRepo(repo, { "src/a.ts": sourceLines(100, "a"), "src/b.ts": sourceLines(100, "b") });
    const reviewId = "review-get-findings";
    const inherited = {
      findingId: "F-inherited0001",
      reviewId,
      category: "security",
      severity: "medium",
      title: "Inherited issue from previous review",
      description: "inherited",
      evidence: "inherited evidence",
      fileRef: { repo, path: "src/b.ts" },
      startLine: 40,
      endLine: 40,
      reportedByPasses: ["old-pass"],
      reviewerModels: [],
      votes: {},
      verificationStatus: "unverified",
      confidence: "unverified",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      sourceReviewId: "review-old",
      inheritedStatus: "open",
    };
    ledger.createLedger(
      makeInit(reviewId, repo, {
        headCommit: head,
        repoHeadCommits: { [repo]: head },
        coverage: [
          { target: "slice-1", kind: "slice", status: "pending" },
          { target: "src/a.ts#part1", repo, kind: "part", status: "pending" },
        ],
        inheritedFindings: [inherited],
      }),
    );
    // 3 条不同严重度 / 状态的 finding：critical 经 3 票 verified，medium / low 保持 unverified
    const submitted = await ledger.submitCandidates(reviewId, {
      passId: "p1",
      findings: [
        candidate("src/a.ts", 10, { title: "Critical race on shared counter", category: "correctness", severity: "critical", description: "critical desc", evidence: "critical evidence" }),
        candidate("src/a.ts", 50, { title: "Medium unchecked input flows into query", category: "logic", severity: "medium", description: "medium desc", evidence: "medium evidence" }),
        candidate("src/b.ts", 20, { title: "Low unused variable left behind", category: "style", severity: "low", description: "low desc", evidence: "low evidence" }),
      ],
    });
    assert.equal(submitted.accepted.length, 3, JSON.stringify(submitted.rejected));
    const [criticalId, mediumId, lowId] = submitted.accepted.map((f) => f.findingId);
    for (const [index, lens] of ["REACHABILITY", "IMPACT", "DEFENSES"].entries()) {
      await ledger.recordVote(reviewId, { ...vote(criticalId, lens, "TRUE_POSITIVE", `voter-${index}`, 10), rationale: `${lens} confirmed` });
    }
    assert.equal(ledger.loadLedger(reviewId).findings.find((f) => f.findingId === criticalId).verificationStatus, "verified");
    const revisionBefore = ledger.loadLedger(reviewId).revision;

    // ① render_report：每条 finding 的标题行显式带 `findingId`（verified / unverified 两个列表都带）
    const report = await ledger.renderReport(reviewId, { requireVerification: false });
    assert.match(report.markdown, new RegExp(`^### 1\\. \\[high\\] \`${criticalId}\` Critical race on shared counter$`, "m"));
    assert.match(report.markdown, new RegExp(`^### 1\\. \\[unverified\\] \`${mediumId}\` Medium unchecked input flows into query$`, "m"));
    assert.match(report.markdown, new RegExp(`^### 2\\. \\[unverified\\] \`${lowId}\` Low unused variable left behind$`, "m"));
    assert.equal((report.markdown.match(new RegExp(`^### \\d+\\. \\[\\w+\\] \`${"F-"}`, "gm")) ?? []).length, 3, "恰好 3 个 finding 标题均以 `findingId` 起头");

    // ② includeCoverage: false：省略「覆盖率明细」表与逐条遗漏清单，但保留 INCOMPLETE_COVERAGE 告警、待覆盖计数与查询提示；revisionStamp 不变
    const slim = await ledger.renderReport(reviewId, { requireVerification: false, includeCoverage: false });
    assert.equal(slim.revisionStamp, report.revisionStamp, "includeCoverage 不影响 revisionStamp");
    assert.deepEqual(slim.coverage, report.coverage, "结构化 coverage 摘要不受 includeCoverage 影响");
    assert.equal(slim.coverage.pending, 2);
    assert.match(report.markdown, /## 覆盖率明细（2）/);
    assert.match(report.markdown, /> - `slice-1`/);
    assert.match(report.markdown, /> - `[^`]*src\/a\.ts#part1`/);
    assert.doesNotMatch(slim.markdown, /## 覆盖率明细/);
    assert.doesNotMatch(slim.markdown, /> - `/, "不再逐条展开 pendingTargets");
    assert.match(slim.markdown, /> \[!WARNING\] INCOMPLETE_COVERAGE/);
    assert.match(slim.markdown, /仍有 2 个目标未完成覆盖/);
    assert.match(slim.markdown, /includeCoverage/);
    assert.ok(slim.markdown.length < report.markdown.length, "省略后报告应更短");
    for (const id of [criticalId, mediumId, lowId]) assert.ok(slim.markdown.includes(`\`${id}\``), "省略覆盖率不应影响 finding 标题");

    // ③ get_findings：status 过滤，默认 includeDetails=false → 紧凑索引（无 description / evidence）+ 多行 Markdown，每行带 `findingId`
    const unverified = ledger.getFindings(reviewId, { status: "unverified" });
    assert.equal(unverified.reviewId, reviewId);
    assert.equal(unverified.revisionStamp, report.revisionStamp);
    assert.equal(unverified.totalMatched, 2);
    assert.equal(unverified.includeDetails, false);
    assert.deepEqual([unverified.offset, unverified.limit, unverified.hasMore], [0, DEFAULT_GET_FINDINGS_LIMIT, false]);
    assert.deepEqual(unverified.findings.map((f) => f.findingId), [mediumId, lowId], "compareFindings 确定性顺序");
    for (const summary of unverified.findings) {
      assert.equal(summary.description, undefined);
      assert.equal(summary.evidence, undefined);
      assert.equal(summary.votes, undefined);
      assert.equal(summary.location, locationKey(summary.fileRef, summary.startLine, summary.endLine));
      assert.equal(summary.verificationStatus, "unverified");
    }
    assert.match(unverified.markdown, /^# code_review_get_findings `review-get-findings`$/m);
    assert.match(unverified.markdown, /\| # \| findingId \|/);
    for (const summary of unverified.findings) assert.ok(unverified.markdown.includes(`| \`${summary.findingId}\` |`), "索引每行带 `findingId`");
    assert.doesNotMatch(unverified.markdown, /### /, "索引模式不展开 renderFindingBlock");

    // ④ 分页：offset / limit 切片，hasMore 由 offset + 本页条数 < totalMatched 决定
    const page = ledger.getFindings(reviewId, { status: "unverified", offset: 1, limit: 1 });
    assert.deepEqual([page.totalMatched, page.offset, page.limit, page.hasMore, page.findings.length], [2, 1, 1, false, 1]);
    assert.equal(page.findings[0].findingId, lowId);
    const firstPage = ledger.getFindings(reviewId, { status: "unverified", offset: 0, limit: 1 });
    assert.deepEqual([firstPage.hasMore, firstPage.findings[0].findingId], [true, mediumId]);
    const beyond = ledger.getFindings(reviewId, { offset: 999 });
    assert.deepEqual([beyond.totalMatched, beyond.offset, beyond.hasMore, beyond.findings.length], [3, 999, false, 0], "越界 offset 返回空页而不抛错");

    // ⑤ findingIds 批量详情：默认 includeDetails=true，按 compareFindings 顺序返回完整 RenderedFinding，markdown 复用 renderFindingBlock
    const details = ledger.getFindings(reviewId, { findingIds: [lowId, mediumId] });
    assert.equal(details.includeDetails, true);
    assert.deepEqual([details.totalMatched, details.offset, details.limit, details.hasMore], [2, 0, DEFAULT_GET_FINDINGS_LIMIT, false]);
    assert.deepEqual(details.findings.map((f) => f.findingId), [mediumId, lowId]);
    const descriptions = { [mediumId]: "medium desc", [lowId]: "low desc" };
    for (const finding of details.findings) {
      assert.equal(finding.description, descriptions[finding.findingId]);
      assert.equal(finding.evidence, `${finding.findingId === mediumId ? "medium" : "low"} evidence`);
      assert.ok(details.markdown.includes(`\`${finding.findingId}\` ${finding.title}`));
    }
    assert.match(details.markdown, new RegExp(`^### 1\\. \\[unverified\\] \`${mediumId}\` Medium unchecked input flows into query$`, "m"));
    assert.match(details.markdown, /^# code_review_get_findings `review-get-findings`$/m);
    // findingIds 去重、可与 status / minSeverity 叠加
    assert.deepEqual(ledger.getFindings(reviewId, { findingIds: [mediumId, mediumId] }).findings.map((f) => f.findingId), [mediumId]);
    const onlyMedium = ledger.getFindings(reviewId, { findingIds: [mediumId, lowId], minSeverity: "medium", status: "unverified" });
    assert.deepEqual([onlyMedium.totalMatched, ...onlyMedium.findings.map((f) => f.findingId)], [1, mediumId], "minSeverity 与 status 可与 findingIds 叠加");

    // ⑥ 未知 / 继承 findingId：不得静默忽略，抛错并列出缺失 ID；命中 inheritedFindings 另给提示
    assert.throws(
      () => ledger.getFindings(reviewId, { findingIds: [mediumId, "F-000000000000"] }),
      (error) => /F-000000000000/.test(error.message) && !/inheritedFindings/.test(error.message) && !/F-000000000000.*F-000000000000/.test(error.message),
    );
    assert.throws(
      () => ledger.getFindings(reviewId, { findingIds: [inherited.findingId] }),
      (error) => /F-inherited0001/.test(error.message) && /inheritedFindings/.test(error.message) && /render_report/.test(error.message),
    );
    // 非法入参
    assert.throws(() => ledger.getFindings(reviewId, { findingIds: [] }), /findingIds/);
    assert.throws(() => ledger.getFindings(reviewId, { findingIds: ["", mediumId] }), /findingIds/);
    assert.throws(() => ledger.getFindings(reviewId, { findingIds: Array.from({ length: MAX_GET_FINDINGS_IDS + 1 }, (_, index) => `F-${index}`) }), /findingIds/);
    assert.throws(
      () => ledger.getFindings(reviewId, { findingIds: Array.from({ length: MAX_GET_FINDINGS_IDS }, (_, index) => `F-${index}`) }),
      /不存在/,
      "恰好 20 个 id 不触发上限（此处因全部缺失而报不存在）",
    );
    assert.throws(() => ledger.getFindings(reviewId, { offset: -1 }), /offset/);
    assert.throws(() => ledger.getFindings(reviewId, { offset: 1.5 }), /offset/);
    assert.throws(() => ledger.getFindings(reviewId, { limit: 0 }), /limit/);
    assert.throws(() => ledger.getFindings(reviewId, { limit: MAX_GET_FINDINGS_LIMIT + 1 }), /limit/);
    assert.throws(() => ledger.getFindings(reviewId, { status: "maybe" }), /status/);
    assert.throws(() => ledger.getFindings(reviewId, { minSeverity: "severe" }), /minSeverity/);
    assert.throws(() => ledger.getFindings("r-no-such-review", {}), /台账|review/);
    assert.equal(ledger.loadLedger(reviewId).revision, revisionBefore, "get_findings 为只读查询，不得改写台账");

    // ⑦ minSeverity 过滤：low 被滤掉；verified 状态可单独取（含投票详情）
    const mediumPlus = ledger.getFindings(reviewId, { minSeverity: "medium" });
    assert.deepEqual([mediumPlus.totalMatched, ...mediumPlus.findings.map((f) => f.findingId)], [2, criticalId, mediumId]);
    const verifiedOnly = ledger.getFindings(reviewId, { status: "verified" });
    assert.deepEqual(verifiedOnly.findings.map((f) => f.findingId), [criticalId]);
    assert.equal(verifiedOnly.findings[0].confidence, "high");
    const verifiedDetail = ledger.getFindings(reviewId, { status: "verified", includeDetails: true });
    assert.deepEqual(Object.keys(verifiedDetail.findings[0].votes).sort(), ["DEFENSES", "IMPACT", "REACHABILITY"]);
    assert.equal(verifiedDetail.findings[0].tpVotes, 3);
    assert.match(verifiedDetail.markdown, /- 投票明细:/);
  }));
