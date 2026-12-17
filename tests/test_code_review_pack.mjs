import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  DEFAULT_BLAST_RADIUS_MAX_TOKENS,
  DEFAULT_MAX_MATCHES_PER_FILE,
  DEFAULT_SLICE_TOKENS,
  MAX_BATCH_SLICE_IDS,
  MAX_BATCH_SLICE_TOKENS,
  MAX_MATCHES_PER_SYMBOL,
  MAX_PARTS_PER_FILE,
  MAX_SLICE_TOKENS,
  MIN_SLICE_TOKENS,
  buildPartId,
  canonicalFileKey,
  deriveShuffleSeeds,
  estimateTokens,
  isDocFilePath,
  isTestFilePath,
} from "../plugins/code-review/src/types.ts";
import { loadLedger, markCoverage, recordVote, renderReport, submitCandidates } from "../plugins/code-review/src/ledger.ts";
import { buildInventory, deterministicShuffle, readSlice, readSlices } from "../plugins/code-review/src/slicer.ts";
import { analyzeBlastRadius } from "../plugins/code-review/src/blast-radius.ts";
import { renderBatchSliceMarkdown } from "../plugins/code-review/src/server.ts";

// ---- 测试辅助（测试内直接用 execFileSync 参数数组驱动 git，不经 shell）----

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function makeTempDir(t, prefix) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return realpathSync(dir);
}

/** 独立临时 git 仓库：屏蔽机器全局 hooks，固定提交身份，返回规范（realpath）路径。 */
function initRepo(dir) {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const emptyHooks = join(dir, ".git", "empty-hooks");
  mkdirSync(emptyHooks, { recursive: true });
  git(dir, "config", "core.hooksPath", emptyHooks);
  git(dir, "config", "user.name", "cr-test");
  git(dir, "config", "user.email", "cr-test@example.com");
  git(dir, "config", "commit.gpgsign", "false");
  return realpathSync(dir);
}

function write(repo, rel, content) {
  const abs = join(repo, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content);
}

function commitAll(repo, message) {
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", message);
  return git(repo, "rev-parse", "HEAD");
}

/** 每个测试独占的状态目录（ledger 在调用时读取 CODE_REVIEW_STATE_DIR）。 */
function useStateDir(t) {
  const dir = makeTempDir(t, "cr-pack-state-");
  const previous = process.env.CODE_REVIEW_STATE_DIR;
  process.env.CODE_REVIEW_STATE_DIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.CODE_REVIEW_STATE_DIR;
    else process.env.CODE_REVIEW_STATE_DIR = previous;
  });
  return dir;
}

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

function itemOrder(slice) {
  return slice.items.map((item) => item.partId);
}

function renderedText(slice) {
  return slice.items.flatMap((item) => item.blocks.map((block) => block.content)).join("\n");
}

function ledgerFiles(stateDir) {
  return readdirSync(stateDir).filter((name) => name.endsWith(".json") && !name.endsWith(".plan.json")).sort();
}

async function sliceContaining(inventory, relPath) {
  const summary = inventory.slices.find((slice) => slice.parts.some((part) => part.fileRef.path === relPath));
  assert.ok(summary, `没有切片包含 ${relPath}`);
  const slice = await readSlice({ reviewId: inventory.reviewId, sliceId: summary.sliceId });
  return { summary, slice, items: slice.items.filter((item) => item.fileRef.path === relPath) };
}

// ---- 1. post-AST token 预算装箱与超大文件 partId 拆分 ----

test("inventory: post-AST token 预算装箱，超大文件拆分为 partId 且每个切片实际输出不超过 maxSliceTokens", async (t) => {
  useStateDir(t);
  const repo = initRepo(makeTempDir(t, "cr-pack-budget-"));
  write(repo, "pricing.ts", "export function computeDiscount(price: number): number {\n  return price;\n}\n");
  write(repo, "util.ts", "export const util = 1;\n");
  commitAll(repo, "chore: 基线提交");

  // dirty review：签名变更 + 一个 1200 行的新增文件（合法下限 4000 token 预算下必然需要拆分）
  write(repo, "pricing.ts", "export function computeDiscount(price: number, rate: number): number {\n  return price * rate;\n}\n");
  write(repo, "util.ts", "export const util = 2;\n");
  write(repo, "big.ts", `${Array.from({ length: 1200 }, (_, index) => `export const big${index + 1} = ${index + 1};`).join("\n")}\n`);

  const inventory = await buildInventory({ repoPath: repo, mode: "diff", maxSliceTokens: MIN_SLICE_TOKENS });
  assert.equal(inventory.maxSliceTokens, MIN_SLICE_TOKENS);
  assert.equal(inventory.isWorkingTree, true);
  assert.equal(inventory.baseRef, "HEAD");
  assert.equal(inventory.repoPath, repo);
  assert.deepEqual(inventory.relatedRepos, []);

  const byPath = new Map(inventory.files.map((file) => [file.fileRef.path, file]));
  assert.deepEqual([...byPath.keys()].sort(), ["big.ts", "pricing.ts", "util.ts"]);

  const big = byPath.get("big.ts");
  assert.ok(big.partIds.length >= 2, `big.ts 应被拆分为多个 partId，实际 ${JSON.stringify(big.partIds)}`);
  assert.deepEqual(big.partIds, big.partIds.map((_, index) => buildPartId("big.ts", index + 1)));
  assert.deepEqual(big.partIds.map((id) => /^big\.ts#part(\d+)$/.exec(id)?.[1]), big.partIds.map((_, index) => String(index + 1)));
  assert.equal(big.status, "untracked");
  assert.equal(big.lineCount, 1200);
  assert.equal(big.coverageStatus, "pending");
  assert.ok(big.riskTags.includes("new_file"));

  const pricing = byPath.get("pricing.ts");
  assert.deepEqual(pricing.partIds, ["pricing.ts"], "小文件不拆分，partId 即相对路径本身");
  assert.ok(pricing.riskTags.includes("signature_change"), `pricing.ts 应带 signature_change，实际 ${JSON.stringify(pricing.riskTags)}`);
  const changed = pricing.changedSymbols.find((symbol) => symbol.name === "computeDiscount");
  assert.ok(changed?.signatureChanged, "computeDiscount 签名变化应被检测为 signatureChanged");
  assert.match(changed.oldSignature ?? "", /price: number\)/);
  assert.match(changed.newSignature ?? "", /rate: number/);

  // coverage：每个非二进制文件的每个 partId 一条独立条目，初始全部 pending
  const expectedTargets = inventory.files.flatMap((file) => file.partIds).sort();
  assert.equal(inventory.coverage.total, expectedTargets.length);
  assert.equal(inventory.coverage.pending, expectedTargets.length);
  assert.equal(inventory.coverage.pendingTargets.length, expectedTargets.length);

  // 每个切片：readSlice 的 estimatedTokens 字段与按 block 内容重算的实际输出都必须 <= 4000
  assert.ok(inventory.slices.length >= big.partIds.length, "big.ts 的每个 part 至少需要独立装箱空间");
  for (const summary of inventory.slices) {
    const slice = await readSlice({ reviewId: inventory.reviewId, sliceId: summary.sliceId });
    assert.equal(slice.sliceId, summary.sliceId);
    assert.equal(slice.format, summary.format);
    assert.ok(slice.estimatedTokens <= MIN_SLICE_TOKENS, `${summary.sliceId} estimatedTokens=${slice.estimatedTokens}`);
    assert.ok(estimateTokens(renderedText(slice)) <= MIN_SLICE_TOKENS, `${summary.sliceId} 实际渲染文本超出预算`);
    assert.equal(slice.truncated, false, "装箱正确时 readSlice 不应触发截断");
    assert.deepEqual([...slice.coverageTargets].sort(), [summary.sliceId, ...summary.parts.map((part) => part.partId)].sort());
    assert.ok(summary.estimatedTokens <= MIN_SLICE_TOKENS);
  }

  // big.ts 的全部 part 都进入切片且在切片间有序；所有 source 块拼起来恰好覆盖 1..1200 行
  const bigPartsInSlices = inventory.slices.flatMap((slice) => slice.parts.filter((part) => part.fileRef.path === "big.ts").map((part) => part.partId));
  assert.deepEqual(bigPartsInSlices, big.partIds);
  const covered = [];
  for (const summary of inventory.slices) {
    const slice = await readSlice({ reviewId: inventory.reviewId, sliceId: summary.sliceId });
    for (const item of slice.items.filter((candidate) => candidate.fileRef.path === "big.ts")) {
      assert.equal(item.status, "untracked");
      assert.equal(item.coordinateSpace, "new");
      assert.equal(item.lineCount, 1200);
      for (const block of item.blocks.filter((candidate) => candidate.kind === "source")) covered.push([block.startLine, block.endLine]);
    }
  }
  covered.sort((a, b) => a[0] - b[0]);
  assert.equal(covered[0][0], 1);
  assert.equal(covered.at(-1)[1], 1200);
  for (let index = 1; index < covered.length; index += 1) assert.equal(covered[index][0], covered[index - 1][1] + 1, "part 之间行号应连续无重叠");

  // 策略：1200+ 行变更不收缩
  assert.equal(inventory.recommendedStrategy.autoContracted, false);
  assert.equal(inventory.recommendedStrategy.passes, 2);
  assert.deepEqual(inventory.recommendedStrategy.shuffleSeeds, deriveShuffleSeeds(inventory.reviewId, 2));
  assert.ok(inventory.totalChangedLines >= 1200);
  assert.equal(inventory.totalEstimatedTokens, inventory.slices.reduce((sum, slice) => sum + slice.estimatedTokens, 0));

  // 台账与 inventory 一致
  const state = loadLedger(inventory.reviewId);
  assert.deepEqual(state.files.map((file) => file.fileRef.path).sort(), ["big.ts", "pricing.ts", "util.ts"]);
  assert.equal(Object.keys(state.repoSnapshots).length, 3);
  assert.ok(Object.hasOwn(state.repoSnapshots, canonicalFileKey({ repo, path: "big.ts" })));

  // 预算校验：低于下限直接报错
  await assert.rejects(buildInventory({ repoPath: repo, mode: "diff", maxSliceTokens: 3999 }), /maxSliceTokens/);
  await assert.rejects(buildInventory({ repoPath: repo, mode: "diff", maxSliceTokens: 48001 }), /maxSliceTokens/);
});

// ---- 1b. 单文件分片数封顶 MAX_PARTS_PER_FILE，尾部 note 提示剩余行范围 ----

test("inventory: 单文件分片数封顶 MAX_PARTS_PER_FILE=16，末尾 part 附 note 提示剩余行范围可按需 read_file，plan.json 不膨胀", async (t) => {
  const stateDir = useStateDir(t);
  assert.equal(MAX_PARTS_PER_FILE, 16);
  assert.equal(DEFAULT_SLICE_TOKENS, 9000, "默认切片预算下调为 9000");
  const repo = initRepo(makeTempDir(t, "cr-pack-parts-cap-"));
  write(repo, "a.ts", "export const a = 1;\n");
  commitAll(repo, "chore: 基线提交");
  // ~7200 行大页面：4000 token 预算下每 part 约 300 行，不封顶将拆出 ~24 个 part（真实台账中 monitor.html 曾拆出 60 个）
  const lineCount = 7200;
  write(
    repo,
    "monitor.html",
    `${Array.from({ length: lineCount }, (_, index) => `  <div class="row" data-index="${index + 1}">${index + 1}</div>`).join("\n")}\n`,
  );

  const inventory = await buildInventory({ repoPath: repo, mode: "diff", maxSliceTokens: MIN_SLICE_TOKENS });
  const monitor = inventory.files.find((file) => file.fileRef.path === "monitor.html");
  assert.ok(monitor, "monitor.html 应进入清单");
  assert.equal(monitor.lineCount, lineCount);
  assert.equal(monitor.fallbackReason, "unsupported_language", ".html 不在语言映射内，按文本行号兜底");
  assert.equal(monitor.partIds.length, MAX_PARTS_PER_FILE, `分片数应封顶为 ${MAX_PARTS_PER_FILE}，实际 ${monitor.partIds.length}`);
  assert.deepEqual(monitor.partIds, Array.from({ length: MAX_PARTS_PER_FILE }, (_, index) => buildPartId("monitor.html", index + 1)));
  assert.equal(inventory.coverage.total, MAX_PARTS_PER_FILE, "coverage 仅登记封顶后的 partId（diff 模式下未变更的 a.ts 不入清单）");

  // 各 part 按 partId 顺序连续覆盖 1..X；第 16 个 part 携带自身内容 + note，标明 [X+1..lineCount] 可按需 read_file
  // （MIN_SLICE_TOKENS 预算下每个 part 几乎占满一个切片，需逐切片读取后按 partId 汇总）
  const items = [];
  for (const summary of inventory.slices) {
    const slice = await readSlice({ reviewId: inventory.reviewId, sliceId: summary.sliceId });
    assert.equal(slice.truncated, false, `${summary.sliceId} 封顶后装箱仍在预算内，不应触发截断`);
    assert.ok(estimateTokens(renderedText(slice)) <= MIN_SLICE_TOKENS, `${summary.sliceId} 实际渲染文本超出预算`);
    items.push(...slice.items.filter((item) => item.fileRef.path === "monitor.html"));
  }
  items.sort((a, b) => a.partId.localeCompare(b.partId, undefined, { numeric: true }));
  assert.equal(items.length, MAX_PARTS_PER_FILE);
  assert.deepEqual(items.map((item) => item.partId), monitor.partIds);
  // 前导 AST 降级 note 并入 part1，不单独占用一个 partId
  assert.equal(items[0].blocks.filter((block) => block.kind === "note").length, 1, "part1 应携带 AST 降级 note");
  assert.ok(items[0].blocks.some((block) => block.kind === "source"), "part1 应同时包含源码内容");
  const sourceRanges = items.flatMap((item) => item.blocks.filter((block) => block.kind === "source").map((block) => [block.startLine, block.endLine]));
  sourceRanges.sort((a, b) => a[0] - b[0]);
  assert.equal(sourceRanges[0][0], 1);
  const coveredThrough = sourceRanges.at(-1)[1];
  assert.ok(coveredThrough < lineCount, `封顶后不应覆盖全文（已覆盖至 ${coveredThrough}/${lineCount}）`);
  for (let index = 1; index < sourceRanges.length; index += 1) {
    assert.equal(sourceRanges[index][0], sourceRanges[index - 1][1] + 1, "part 之间行号应连续无重叠");
  }
  const lastItem = items.at(-1);
  assert.equal(lastItem.partId, buildPartId("monitor.html", MAX_PARTS_PER_FILE));
  const notes = lastItem.blocks.filter((block) => block.kind === "note").map((block) => block.content);
  const remainderNote = notes.find((content) => /MAX_PARTS_PER_FILE/.test(content));
  assert.ok(remainderNote, `末尾 part 应附分片封顶提示，实际 notes: ${JSON.stringify(notes)}`);
  assert.match(remainderNote, new RegExp(`\\[${coveredThrough + 1}\\.\\.${lineCount}\\]`), "note 应给出剩余行范围 [nextLine..lineCount]");
  assert.match(remainderNote, /read_file/);
  assert.ok(items.slice(0, -1).every((item) => !item.blocks.some((block) => block.kind === "note" && /MAX_PARTS_PER_FILE/.test(block.content))), "仅末尾 part 附封顶提示");

  // plan.json 体积受控（不封顶时可达 MB 级）
  const planSize = statSync(join(stateDir, `${inventory.reviewId}.plan.json`)).size;
  assert.ok(planSize < 256 * 1024, `plan.json 应受控（实际 ${planSize} 字节）`);

  // 封顶不影响后续按 partId 标记覆盖与提交 finding
  const marked = await markCoverage(inventory.reviewId, [{ target: lastItem.partId, status: "scanned" }]);
  assert.equal(marked.summary.pending, MAX_PARTS_PER_FILE - 1);
  assert.equal(loadLedger(inventory.reviewId).files.find((file) => file.fileRef.path === "monitor.html").coverageStatus, "pending");
});

// ---- 1c. audit 叠加层：未变更文件的 astMode / fallbackReason 以实际符号提取结果为准 ----

test("inventory(audit): 未变更的 .sh 文件按真实 wasm 解析并提取函数，.md 仍按 unsupported_language 降级且切片 note 说明原因", async (t) => {
  useStateDir(t);
  const repo = initRepo(makeTempDir(t, "cr-pack-audit-shell-"));
  write(repo, "app.ts", "class Service {\n  run(): number {\n    // ok\n    return 1;\n  }\n}\n");
  write(
    repo,
    "scripts/deploy.sh",
    [
      "#!/usr/bin/env bash",
      "# deploy is documented here",
      "deploy() {",
      '  if [[ "$FORCE" == 0 ]] && ready; then',
      '    echo "$FORCE"  # deploy',
      "  fi",
      "}",
      "",
      'case "$1" in',
      "  --help) deploy ;;",
      "esac",
    ].join("\n") + "\n",
  );
  write(repo, "README.md", "# docs\n");
  commitAll(repo, "chore: 基线提交");
  // 第二次提交只动新文件，使 app.ts / deploy.sh / README.md 成为 audit 叠加层的未变更文件
  write(repo, "new-file.ts", "export const added = 1;\n");
  commitAll(repo, "feat: 新增文件");

  const inventory = await buildInventory({ repoPath: repo, mode: "audit" });
  const byPath = (path) => inventory.files.find((file) => file.fileRef.path === path);
  assert.equal(byPath("scripts/deploy.sh").status, "modified");
  assert.equal(byPath("scripts/deploy.sh").addedLines + byPath("scripts/deploy.sh").deletedLines, 0, "deploy.sh 为未变更文件");
  assert.equal(byPath("app.ts").astMode, "wasm");
  assert.equal(byPath("app.ts").symbolCount, 2, "类方法内注释不再导致降级");
  // 历史：tree-sitter-wasms@0.1.13 的 bash 文法在 web-tree-sitter@0.24.2 下解析 `[[ ]]` 会抛错，曾按 unsupported_language 降级；
  // 锁定的 web-tree-sitter@0.27.3 + tree-sitter-wasm@2.0.5 已修复，shell 脚本按真实 wasm 处理
  assert.equal(byPath("scripts/deploy.sh").astMode, "wasm", "deploy.sh 应按 bash 文法真实解析");
  assert.equal(byPath("scripts/deploy.sh").fallbackReason, undefined);
  assert.equal(byPath("scripts/deploy.sh").symbolCount, 1, "应提取到 deploy 函数");
  assert.equal(byPath("README.md").astMode, "fallback");
  assert.equal(byPath("README.md").fallbackReason, "unsupported_language");
  assert.equal(byPath("README.md").symbolCount, 0);
  assert.equal(inventory.astRuntimeStatus.astMode, "wasm", "文件级降级不影响全局状态");

  // shell 切片：wasm 模式下不附降级 note
  const shell = await sliceContaining(inventory, "scripts/deploy.sh");
  const shellNotes = shell.items.flatMap((item) => item.blocks.filter((block) => block.kind === "note").map((block) => block.content));
  assert.ok(shellNotes.every((note) => !/AST 降级/.test(note)), JSON.stringify(shellNotes));

  // .md 切片 note 如实说明降级原因，且不提示 setup.sh
  const { items } = await sliceContaining(inventory, "README.md");
  const notes = items.flatMap((item) => item.blocks.filter((block) => block.kind === "note").map((block) => block.content));
  assert.ok(notes.some((note) => /AST 降级（unsupported_language）/.test(note)), JSON.stringify(notes));
  assert.ok(notes.every((note) => !/setup\.sh/.test(note)), "unsupported_language 不附 setup.sh 提示");
  assert.ok(!notes.some((note) => /astMode=wasm/.test(note)), "不得再说“无可提取的符号（astMode=wasm）”");
});

// ---- 2. deleted / rename / binary 全链路 + audit skeleton/full ----

test("inventory: deleted 使用 old 坐标空间、binary 自动 skipped、rename+修改检测 signatureChanged；audit 支持 skeleton 与 full", async (t) => {
  useStateDir(t);
  const repo = initRepo(makeTempDir(t, "cr-pack-statuses-"));
  const oldHelper = [
    "export function helper(a: number): number {",
    "  const scaled = a * 2;",
    "  const offset = 3;",
    "  const result = scaled + offset;",
    "  return result;",
    "}",
    "",
    "export function helperTwice(a: number): number {",
    "  return helper(a) + helper(a);",
    "}",
    "",
    "export const HELPER_VERSION = 1;",
    "",
  ].join("\n");
  const newHelper = oldHelper
    .replace("helper(a: number)", "helper(a: number, b: number)")
    .replace("const offset = 3;", "const offset = b;");
  write(repo, "src/old-name.ts", oldHelper);
  write(repo, "src/doomed.ts", "export function doomed(): void {\n  // 即将删除\n}\n");
  write(repo, "src/keep.ts", "export const keep = 1;\n");
  write(repo, "src/large-unchanged.ts", `${Array.from({ length: 40 }, (_, index) => `export function fn${index + 1}(x: number): number {\n  return x + ${index + 1};\n}\n`).join("\n")}\n`);
  write(repo, "assets/logo.bin", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
  commitAll(repo, "chore: 基线提交");

  // dirty review：rename + 修改签名、删除、修改已跟踪二进制、新增未跟踪二进制
  git(repo, "mv", "src/old-name.ts", "src/new-name.ts");
  write(repo, "src/new-name.ts", newHelper);
  rmSync(join(repo, "src/doomed.ts"));
  write(repo, "assets/logo.bin", Buffer.from([0x00, 0x01, 0x02, 0xff]));
  write(repo, "assets/new.bin", Buffer.from([0x42, 0x4f, 0x00, 0x1b]));

  const inventory = await buildInventory({ repoPath: repo, mode: "diff" });
  assert.equal(inventory.maxSliceTokens, DEFAULT_SLICE_TOKENS);
  const byPath = new Map(inventory.files.map((file) => [file.fileRef.path, file]));
  assert.deepEqual([...byPath.keys()].sort(), ["assets/logo.bin", "assets/new.bin", "src/doomed.ts", "src/new-name.ts"]);

  // rename + 修改：oldFileRef / oldPath 透传，signatureChanged = true
  const renamed = byPath.get("src/new-name.ts");
  assert.equal(renamed.status, "renamed");
  assert.equal(byPath.has("src/old-name.ts"), false, "rename 的旧路径不应再作为独立文件出现");
  assert.equal(renamed.oldFileRef?.repo, repo);
  assert.equal(renamed.oldFileRef?.path, "src/old-name.ts");
  assert.equal(renamed.oldPath, "src/old-name.ts");
  assert.equal(renamed.signatureChanged, true);
  assert.ok(renamed.riskTags.includes("renamed"));
  assert.ok(renamed.riskTags.includes("signature_change"));
  const helper = renamed.changedSymbols.find((symbol) => symbol.name === "helper");
  assert.ok(helper?.signatureChanged);
  assert.match(helper.oldSignature ?? "", /a: number\)/);
  assert.match(helper.newSignature ?? "", /b: number/);
  const renamedSlice = await sliceContaining(inventory, "src/new-name.ts");
  assert.equal(renamedSlice.items.length, 1);
  assert.equal(renamedSlice.items[0].coordinateSpace, "new");
  assert.equal(renamedSlice.items[0].oldFileRef?.path, "src/old-name.ts");
  assert.equal(renamedSlice.items[0].status, "renamed");
  const diffBlocks = renamedSlice.items[0].blocks.filter((block) => block.kind === "diff");
  assert.ok(diffBlocks.some((block) => block.content.includes("-export function helper(a: number): number {")));
  assert.ok(diffBlocks.some((block) => block.content.includes("+export function helper(a: number, b: number): number {")));
  assert.ok(renamedSlice.items[0].blocks.some((block) => block.kind === "source" && block.content.includes("const offset = b;")));

  // deleted：old 坐标空间，内容来自 baseRef 旧 blob
  const deleted = byPath.get("src/doomed.ts");
  assert.equal(deleted.status, "deleted");
  assert.equal(deleted.lineCount, 3);
  assert.equal(deleted.deletedLines, 3);
  assert.ok(deleted.riskTags.includes("deleted_file"));
  assert.equal(deleted.coverageStatus, "pending");
  const deletedSlice = await sliceContaining(inventory, "src/doomed.ts");
  assert.equal(deletedSlice.items.length, 1);
  assert.equal(deletedSlice.items[0].coordinateSpace, "old");
  assert.equal(deletedSlice.items[0].status, "deleted");
  assert.ok(deletedSlice.items[0].blocks.some((block) => block.kind === "source" && block.content.includes("export function doomed()")));

  // binary：自动 skipped(binary)，不进入任何切片
  const binaries = inventory.files.filter((file) => file.isBinary);
  assert.deepEqual(binaries.map((file) => file.fileRef.path).sort(), ["assets/logo.bin", "assets/new.bin"]);
  for (const binary of binaries) {
    assert.equal(binary.coverageStatus, "skipped");
    assert.equal(binary.skipReason, "binary");
    assert.deepEqual(binary.partIds, [binary.fileRef.path]);
    assert.ok(binary.riskTags.includes("binary"));
    assert.deepEqual(binary.changedSymbols, []);
  }
  assert.equal(inventory.coverage.skipped, 2);
  const slicePaths = inventory.slices.flatMap((slice) => slice.parts.map((part) => part.fileRef.path));
  assert.ok(!slicePaths.includes("assets/logo.bin") && !slicePaths.includes("assets/new.bin"));

  // 提交全部变更后做 audit：枚举全部目标文件，同时包含 diff 叠加层
  const head = commitAll(repo, "feat: rename/delete/binary");
  const audit = await buildInventory({ repoPath: repo, mode: "audit", effort: "high" });
  assert.equal(audit.mode, "audit");
  assert.equal(audit.isWorkingTree, false);
  assert.equal(audit.headCommit, head);
  assert.equal(audit.recommendedStrategy.auditOverlay, true);
  assert.equal(audit.recommendedStrategy.requireBlastRadius, true);
  const auditPaths = audit.files.map((file) => file.fileRef.path);
  for (const path of ["src/keep.ts", "src/new-name.ts", "src/large-unchanged.ts", "src/doomed.ts", "assets/logo.bin", "assets/new.bin"]) {
    assert.ok(auditPaths.includes(path), `audit 应枚举 ${path}`);
  }
  const formats = new Set(audit.slices.map((slice) => slice.format));
  assert.ok(formats.has("skeleton"), `应存在 skeleton 切片（> 150 行的未变更文件），实际 ${[...formats].join(",")}`);
  assert.ok(formats.has("diff_ast"), `应存在 diff_ast 切片（HEAD~1..HEAD 的变更文件），实际 ${[...formats].join(",")}`);
  assert.ok(formats.has("full"), `应存在 full 切片（<= 150 行的未变更文件 / deleted），实际 ${[...formats].join(",")}`);

  const skeletonSummary = audit.slices.find((slice) => slice.format === "skeleton");
  const skeleton = await readSlice({ reviewId: audit.reviewId, sliceId: skeletonSummary.sliceId, format: "skeleton" });
  assert.equal(skeleton.format, "skeleton");
  assert.ok(skeleton.items.length >= 1);
  const skeletonBlocks = skeleton.items.flatMap((item) => item.blocks);
  assert.ok(skeletonBlocks.every((block) => ["heading", "skeleton", "note"].includes(block.kind)));
  assert.ok(skeletonBlocks.some((block) => block.kind === "skeleton" && block.content.includes("fn1(")));
  assert.ok(skeleton.estimatedTokens <= audit.maxSliceTokens);

  const full = await readSlice({ reviewId: audit.reviewId, sliceId: skeletonSummary.sliceId, format: "full" });
  assert.equal(full.format, "full");
  const fullSources = full.items.flatMap((item) => item.blocks.filter((block) => block.kind === "source"));
  assert.ok(fullSources.length >= 1);
  assert.equal(fullSources[0].startLine, 1);
  assert.match(fullSources[0].content.split("\n")[0], /1\s*\|\s*export function fn1\(/);
  assert.ok(full.estimatedTokens > skeleton.estimatedTokens, "full 格式应比 skeleton 携带更多内容");
  assert.ok(full.estimatedTokens <= audit.maxSliceTokens);
});

// ---- 3. shuffleSeed 确定性与快照稳定 ----

test("slice: shuffleSeed 决定 items 顺序且同 seed 可复现；dirty review 的 readSlice 读快照，不受后续工作区编辑影响", async (t) => {
  const stateDir = useStateDir(t);
  const repo = initRepo(makeTempDir(t, "cr-pack-shuffle-"));
  const names = ["alpha", "bravo", "charlie", "delta", "echo"];
  for (const name of names) write(repo, `${name}.ts`, `export const ${name} = 1;\n`);
  commitAll(repo, "chore: 基线提交");
  for (const name of names) write(repo, `${name}.ts`, `export const ${name} = 2;\n`);

  // deterministicShuffle：同 seed 结果一致、是排列、不改输入、不同 seed 顺序不同
  const base = ["a", "b", "c", "d", "e", "f"];
  assert.deepEqual(deterministicShuffle(base, 7), deterministicShuffle([...base], 7));
  assert.notDeepEqual(deterministicShuffle(base, 7), deterministicShuffle(base, 99));
  assert.deepEqual([...deterministicShuffle(base, 7)].sort(), [...base].sort());
  assert.deepEqual(deterministicShuffle([], 7), []);
  assert.deepEqual(deterministicShuffle(["only"], 7), ["only"]);
  assert.deepEqual(base, ["a", "b", "c", "d", "e", "f"], "shuffle 不得修改入参");
  assert.throws(() => deterministicShuffle(base, -1), /shuffleSeed/);
  assert.throws(() => deterministicShuffle(base, 1.5), /shuffleSeed/);

  const inventory = await buildInventory({ repoPath: repo, mode: "diff" });
  assert.equal(inventory.slices.length, 1, "5 个小文件应装进同一切片");
  const sliceId = inventory.slices[0].sliceId;
  assert.equal(inventory.slices[0].parts.length, 5);
  assert.equal(inventory.recommendedStrategy.autoContracted, false, "5 个核心源码文件超过 SMALL_DIFF_FILES=4，不收缩");
  assert.equal(inventory.recommendedStrategy.passes, 2);

  const first = await readSlice({ reviewId: inventory.reviewId, sliceId, shuffleSeed: 7 });
  const again = await readSlice({ reviewId: inventory.reviewId, sliceId, shuffleSeed: 7 });
  assert.equal(first.shuffleSeed, 7);
  assert.equal(first.reviewId, inventory.reviewId);
  assert.deepEqual(itemOrder(first), itemOrder(again));
  assert.deepEqual(first, again, "同 seed 重复读取结果完全一致");
  assert.equal(first.items.length, 5);

  const other = await readSlice({ reviewId: inventory.reviewId, sliceId, shuffleSeed: 99 });
  assert.notDeepEqual(itemOrder(first), itemOrder(other), "不同 seed 应得到不同顺序");
  assert.deepEqual([...itemOrder(other)].sort(), [...itemOrder(first)].sort(), "不同 seed 只改顺序，不改集合");
  assert.deepEqual([...itemOrder(first)].sort(), names.map((name) => `${name}.ts`).sort());

  const byDefault = await readSlice({ reviewId: inventory.reviewId, sliceId });
  assert.equal(byDefault.shuffleSeed, deriveShuffleSeeds(inventory.reviewId, 1)[0]);
  assert.deepEqual(itemOrder(byDefault), itemOrder(await readSlice({ reviewId: inventory.reviewId, sliceId, shuffleSeed: byDefault.shuffleSeed })));
  assert.equal(byDefault.format, "diff_ast");
  assert.ok(byDefault.items.every((item) => item.blocks[0].kind === "heading"));
  assert.ok(byDefault.items.every((item) => item.blocks.some((block) => block.kind === "source" && block.content.includes("= 2;"))));

  await assert.rejects(readSlice({ reviewId: inventory.reviewId, sliceId: "slice-999" }), /slice-999/);
  await assert.rejects(readSlice({ reviewId: inventory.reviewId, sliceId, shuffleSeed: -5 }), /shuffleSeed/);

  // 快照稳定：改写 / 删除 / 新增工作区文件后，readSlice 输出不变
  write(repo, "alpha.ts", `${"export const alpha = 999;\n".repeat(50)}`);
  rmSync(join(repo, "bravo.ts"));
  write(repo, "charlie.ts", "totally different content\n");
  write(repo, "latecomer.ts", "export const latecomer = 1;\n");
  const afterEdit = await readSlice({ reviewId: inventory.reviewId, sliceId, shuffleSeed: 7 });
  assert.deepEqual(afterEdit, first, "工作区后续编辑不得污染已建账的切片");

  // 快照确实落盘、只读，且登记在台账 repoSnapshots 中
  const snapshotRoot = join(stateDir, `${inventory.reviewId}.snapshot`);
  const snapshotFiles = walk(snapshotRoot);
  assert.equal(snapshotFiles.length, 5);
  for (const file of snapshotFiles) assert.equal(statSync(file).mode & 0o222, 0, `${file} 应为只读`);
  const state = loadLedger(inventory.reviewId);
  assert.equal(Object.keys(state.repoSnapshots).length, 5);
  for (const name of names) {
    const meta = state.repoSnapshots[canonicalFileKey({ repo, path: `${name}.ts` })];
    assert.equal(meta?.lineCount, 1);
    assert.ok(meta?.snapshotPath?.startsWith(snapshotRoot));
  }
});

// ---- 4. 跨仓 blast radius：AST 过滤、零命中、repos 守卫、截断 ----

test("blast_radius: 跨仓 rg 命中经 AST 剔除注释/字符串噪声，零命中返回空 callers，未登记 repos 抛错，maxMatchesPerSymbol 截断", async (t) => {
  useStateDir(t);
  const repoA = initRepo(makeTempDir(t, "cr-pack-repo-a-"));
  const repoB = initRepo(makeTempDir(t, "cr-pack-repo-b-"));
  write(repoA, "pricing.ts", "export function computeDiscount(price: number): number {\n  return price;\n}\n");
  commitAll(repoA, "chore: repoA 基线");
  write(repoB, "src/checkout.ts", [
    "// TODO: 迁移完成后改为 computeDiscount(price, rate)", // 注释噪声
    'export const label = "computeDiscount(price, rate)";', // 字符串噪声
    "export function checkout(price: number): number {",
    "  return computeDiscount(price, 1);", // 真实调用
    "}",
    "",
  ].join("\n"));
  write(repoB, "AGENTS.md", "# repoB\n");
  commitAll(repoB, "chore: repoB 基线");

  // repoA：签名变更（dirty）
  write(repoA, "pricing.ts", "export function computeDiscount(price: number, rate: number): number {\n  return price * rate;\n}\n");
  const inventory = await buildInventory({ repoPath: repoA, mode: "diff", relatedRepos: [repoB] });
  assert.deepEqual(inventory.relatedRepos, [repoB]);
  assert.ok(inventory.contextFiles.some((ref) => ref.repo === repoB && ref.path === "AGENTS.md"), "干净的关联仓应提供上下文文件");

  const result = await analyzeBlastRadius({ reviewId: inventory.reviewId, symbols: ["computeDiscount"] });
  assert.equal(result.reviewId, inventory.reviewId);
  assert.deepEqual(result.reposSearched, [repoA, repoB]);
  assert.equal(result.astFiltered, true);
  assert.equal(result.symbols.length, 1);
  const [symbol] = result.symbols;
  assert.equal(symbol.name, "computeDiscount");
  assert.deepEqual(symbol.sourceFile, { repo: repoA, path: "pricing.ts" });
  assert.equal(symbol.signatureChanged, true);
  assert.match(symbol.oldSignature ?? "", /price: number\)/);
  assert.match(symbol.newSignature ?? "", /rate: number/);
  assert.equal(symbol.totalRawMatches, 4, "repoA 定义 1 处 + repoB 注释/字符串/调用 3 处");
  assert.ok(symbol.filteredOutNoiseCount >= 2, `应剔除注释与字符串噪声，实际 ${symbol.filteredOutNoiseCount}`);
  assert.equal(symbol.filteredOutNoiseCount, 2);
  assert.equal(symbol.truncatedMatches, false);
  assert.equal(symbol.callers.length, 2);
  const crossRepoCaller = symbol.callers.find((caller) => caller.fileRef.repo === repoB);
  assert.deepEqual(crossRepoCaller?.fileRef, { repo: repoB, path: "src/checkout.ts" });
  assert.equal(crossRepoCaller?.line, 4);
  assert.match(crossRepoCaller?.enclosingSymbol ?? "", /checkout/);
  assert.match(crossRepoCaller?.snippet, /computeDiscount\(price, 1\)/);
  const definition = symbol.callers.find((caller) => caller.fileRef.repo === repoA);
  assert.equal(definition?.fileRef.path, "pricing.ts");
  assert.equal(definition?.line, 1);

  // 以 sliceId 为符号来源：从切片内变更符号派生
  const bySlice = await analyzeBlastRadius({ reviewId: inventory.reviewId, sliceId: inventory.slices[0].sliceId });
  assert.ok(bySlice.symbols.some((item) => item.name === "computeDiscount" && item.signatureChanged));

  // 零命中：rg 退出码 1 → 空 callers，不抛错
  const zero = await analyzeBlastRadius({ reviewId: inventory.reviewId, symbols: ["noSuchSymbolAnywhere"] });
  assert.equal(zero.symbols.length, 1);
  assert.deepEqual(zero.symbols[0].callers, []);
  assert.equal(zero.symbols[0].totalRawMatches, 0);
  assert.equal(zero.symbols[0].filteredOutNoiseCount, 0);
  assert.equal(zero.symbols[0].truncatedMatches, false);

  // repos 守卫：未登记路径（包括 "/"）直接抛错
  await assert.rejects(analyzeBlastRadius({ reviewId: inventory.reviewId, symbols: ["computeDiscount"], repos: ["/"] }), /未登记|越界/);
  await assert.rejects(analyzeBlastRadius({ reviewId: inventory.reviewId, symbols: ["computeDiscount"], repos: [repoA, "/tmp"] }), /未登记|越界/);
  await assert.rejects(analyzeBlastRadius({ reviewId: inventory.reviewId, symbols: ["computeDiscount"], repos: [] }), /repos/);
  await assert.rejects(analyzeBlastRadius({ reviewId: inventory.reviewId }), /sliceId|symbols/);
  await assert.rejects(analyzeBlastRadius({ reviewId: inventory.reviewId, symbols: ["computeDiscount"], maxMatchesPerSymbol: 0 }), /maxMatchesPerSymbol/);

  // 规范子集：只搜 repoB
  const onlyB = await analyzeBlastRadius({ reviewId: inventory.reviewId, symbols: ["computeDiscount"], repos: [repoB], includeGitHistory: true });
  assert.deepEqual(onlyB.reposSearched, [repoB]);
  assert.equal(onlyB.symbols[0].totalRawMatches, 3);
  assert.equal(onlyB.symbols[0].callers.length, 1);
  assert.ok(onlyB.gitHistory);
  const historyKey = canonicalFileKey({ repo: repoB, path: "src/checkout.ts" });
  assert.ok(Array.isArray(onlyB.gitHistory[historyKey]) && onlyB.gitHistory[historyKey].length >= 1, "includeGitHistory 应以 canonicalFileKey 为键");
  assert.match(onlyB.gitHistory[historyKey][0], /^[0-9a-f]{7,}: /);

  // 截断：maxMatchesPerSymbol: 1 → truncatedMatches 且 totalRawMatches 仍准确
  const truncated = await analyzeBlastRadius({ reviewId: inventory.reviewId, symbols: ["computeDiscount"], maxMatchesPerSymbol: 1 });
  assert.equal(truncated.symbols[0].truncatedMatches, true);
  assert.equal(truncated.symbols[0].totalRawMatches, 4);
  assert.equal(truncated.symbols[0].callers.length, 1);

  await assert.rejects(analyzeBlastRadius({ reviewId: "r-no-such-review", symbols: ["computeDiscount"] }), /台账|review/);
});

// ---- 4b. blast_radius：单文件命中封顶 DEFAULT_MAX_MATCHES_PER_FILE，总输出按 DEFAULT_BLAST_RADIUS_MAX_TOKENS 封顶 ----

test("blast_radius: 每文件最多保留 DEFAULT_MAX_MATCHES_PER_FILE 处调用点，总 callers 按 DEFAULT_BLAST_RADIUS_MAX_TOKENS 封顶并返回 truncatedOutput / omittedCallersCount", async (t) => {
  useStateDir(t);
  assert.equal(DEFAULT_MAX_MATCHES_PER_FILE, 5);
  assert.equal(DEFAULT_BLAST_RADIUS_MAX_TOKENS, 8000);
  const repo = initRepo(makeTempDir(t, "cr-pack-blast-cap-"));
  // 同一文件内 40 处调用：未封顶时 41 处命中（定义 + 调用）全部进入 callers
  write(
    repo,
    "dense.ts",
    [
      "export function hot(): number {",
      "  return 1;",
      "}",
      ...Array.from({ length: 40 }, (_, index) => `export const call${index + 1} = (): number => hot() + ${index + 1};`),
    ].join("\n") + "\n",
  );
  // 50 个文件各 1 处调用，行长 ~600 字符使 snippet 足够大：每处 caller 约 200+ token，50 处远超 8000 token
  const longTail = "x".repeat(600);
  for (let index = 1; index <= 50; index += 1) {
    write(repo, `src/c${String(index).padStart(2, "0")}.ts`, `export const c${index} = (): number => hot() + ${index}; // ${longTail}\n`);
  }
  write(repo, "AGENTS.md", "# repo\n");
  commitAll(repo, "chore: 基线提交");

  const inventory = await buildInventory({ repoPath: repo, mode: "audit" });

  // 单文件封顶 + 总输出封顶：maxMatchesPerSymbol 取上限以免先行截断，仅观察两道新封顶
  const capped = await analyzeBlastRadius({ reviewId: inventory.reviewId, symbols: ["hot"], repos: [repo], maxMatchesPerSymbol: MAX_MATCHES_PER_SYMBOL });
  assert.equal(capped.symbols.length, 1);
  const symbol = capped.symbols[0];
  assert.equal(symbol.totalRawMatches, 41 + 50, "原始命中数不受封顶影响");
  assert.equal(symbol.truncatedMatches, true);
  const perFile = new Map();
  for (const caller of symbol.callers) perFile.set(caller.fileRef.path, (perFile.get(caller.fileRef.path) ?? 0) + 1);
  assert.equal(perFile.get("dense.ts"), DEFAULT_MAX_MATCHES_PER_FILE, `dense.ts 最多保留 ${DEFAULT_MAX_MATCHES_PER_FILE} 处，实际 ${perFile.get("dense.ts")}`);
  assert.ok([...perFile.values()].every((count) => count <= DEFAULT_MAX_MATCHES_PER_FILE), "任何文件均不超过单文件封顶");
  // 保留的是文件内行号最小的典型调用点：定义 + 前 4 处调用
  assert.deepEqual(symbol.callers.filter((caller) => caller.fileRef.path === "dense.ts").map((caller) => caller.line), [1, 4, 5, 6, 7]);

  // 总输出封顶：callers 合计 token 不超过预算，顶层标记 truncatedOutput 与全局省略数
  assert.equal(capped.truncatedOutput, true, "callers 总 token 超预算时应标记 truncatedOutput");
  assert.ok(symbol.callers.length < 50, `总 token 封顶应截断部分 caller，实际 ${symbol.callers.length}`);
  assert.ok(typeof capped.omittedCallersCount === "number" && capped.omittedCallersCount > 0);
  assert.ok(estimateTokens(JSON.stringify(symbol.callers)) <= DEFAULT_BLAST_RADIUS_MAX_TOKENS, "callers 合计 token 不得超预算");
  assert.equal(symbol.callers.length + capped.omittedCallersCount, 50, "返回数 + 全局省略数 = 单符号 maxMatches 封顶后的 caller 数");
  assert.equal(symbol.omittedCallersCount, symbol.totalRawMatches - symbol.filteredOutNoiseCount - symbol.callers.length, "符号级省略数包含单文件 / 单符号 / 全局三道封顶");

  // 多符号共享同一全局预算：按剩余符号数公平分配额度，不为每个符号重置 8000
  write(
    repo,
    "second.ts",
    [
      "export function cold(): number {",
      "  return hot() + 2;",
      "}",
      ...Array.from({ length: 40 }, (_, index) => `export const k${index + 1} = (): number => cold() + ${index + 1};`),
    ].join("\n") + "\n",
  );
  commitAll(repo, "chore: second symbol");
  const second = await buildInventory({ repoPath: repo, mode: "audit" });
  const twoSymbols = await analyzeBlastRadius({ reviewId: second.reviewId, symbols: ["hot", "cold"], repos: [repo], maxMatchesPerSymbol: MAX_MATCHES_PER_SYMBOL });
  assert.equal(twoSymbols.symbols.length, 2);
  assert.equal(twoSymbols.truncatedOutput, true);
  const [hotSymbol, coldSymbol] = twoSymbols.symbols;
  assert.ok(hotSymbol.callers.length < 50, "hot 只能使用一半左右额度");
  assert.equal(coldSymbol.callers.length, 5, "cold 的小体量命中在公平份额内全部保留（单文件封顶 5 处）");
  assert.equal(coldSymbol.omittedCallersCount, 41 - 5);
  assert.ok(estimateTokens(JSON.stringify(twoSymbols.symbols.flatMap((item) => item.callers))) <= DEFAULT_BLAST_RADIUS_MAX_TOKENS);

  // 未超总预算时不携带 truncatedOutput；单文件封顶仍生效并计入 truncatedMatches / omittedCallersCount
  const small = await analyzeBlastRadius({ reviewId: second.reviewId, symbols: ["cold"], repos: [repo] });
  assert.equal(small.truncatedOutput, undefined);
  assert.equal(small.omittedCallersCount, undefined);
  assert.equal(small.symbols[0].callers.length, 5);
  assert.equal(small.symbols[0].omittedCallersCount, 41 - 5);
  assert.equal(small.symbols[0].truncatedMatches, true, "单文件封顶省略的命中同样标记 truncatedMatches");
  // 每个符号至少保留 1 处：maxMatchesPerSymbol=1 时仅剩定义行
  const onlyOne = await analyzeBlastRadius({ reviewId: second.reviewId, symbols: ["cold"], repos: [repo], maxMatchesPerSymbol: 1 });
  assert.equal(onlyOne.symbols[0].callers.length, 1);
  assert.equal(onlyOne.symbols[0].omittedCallersCount, 40);
});

// ---- 5. 增量复审：sinceReviewId 仅基于 committed review ----

test("inventory: sinceReviewId 以上次 headCommit 为 base、仅含新变更并继承 finding；无新变更返回空清单；dirty review 明确报错", async (t) => {
  const stateDir = useStateDir(t);
  const repo = initRepo(makeTempDir(t, "cr-pack-incremental-"));
  write(repo, "a.ts", "export function alpha(): number {\n  return 1;\n}\n");
  const commit1 = commitAll(repo, "chore: 第一个提交");

  // 第一次：committed review（根提交 → 对空树 diff）
  const first = await buildInventory({ repoPath: repo, mode: "diff" });
  assert.equal(first.isWorkingTree, false);
  assert.equal(first.headCommit, commit1);
  assert.deepEqual(first.files.map((file) => file.fileRef.path), ["a.ts"]);
  const submitted = await submitCandidates(first.reviewId, {
    passId: "pass-1",
    findings: [{ file: "a.ts", startLine: 1, endLine: 1, title: "alpha 返回值可疑", category: "logic", severity: "medium", description: "固定返回 1", evidence: "return 1;" }],
  });
  assert.equal(submitted.accepted.length, 1);
  const findingId = submitted.accepted[0].findingId;

  // 第二次：commit 2 之后基于 sinceReviewId 增量复审
  write(repo, "a.ts", "export function alpha(): number {\n  return 2;\n}\n");
  write(repo, "b.ts", "export const beta = 1;\n");
  const commit2 = commitAll(repo, "feat: 第二个提交");
  const second = await buildInventory({ repoPath: repo, mode: "diff", sinceReviewId: first.reviewId });
  assert.equal(second.sinceReviewId, first.reviewId);
  assert.equal(second.baseRef, commit1, "增量复审的 base 必须是上次登记的 headCommit");
  assert.equal(second.headCommit, commit2);
  assert.equal(second.isWorkingTree, false);
  assert.deepEqual(second.files.map((file) => file.fileRef.path), ["a.ts", "b.ts"]);
  assert.equal(second.coverage.total, 2);
  assert.equal(second.inheritedFindings?.length, 1);
  assert.equal(second.inheritedFindings[0].findingId, findingId, "继承保留原 findingId");
  assert.equal(second.inheritedFindings[0].reviewId, second.reviewId);
  assert.equal(second.inheritedFindings[0].sourceReviewId, first.reviewId);
  assert.equal(second.inheritedFindings[0].inheritedStatus, "open");
  assert.deepEqual(loadLedger(second.reviewId).inheritedFindings, second.inheritedFindings);
  const secondSlice = await readSlice({ reviewId: second.reviewId, sliceId: second.slices[0].sliceId });
  assert.ok(secondSlice.items.some((item) => item.fileRef.path === "a.ts" && item.blocks.some((block) => block.content.includes("return 2;"))));
  assert.equal(loadLedger(second.reviewId).repoHeadCommits[repo], commit2);

  // 第三次：没有新提交 → 空清单（不做 clean 回退），仍继承未解决 finding
  const third = await buildInventory({ repoPath: repo, mode: "diff", sinceReviewId: second.reviewId });
  assert.equal(third.baseRef, commit2);
  assert.equal(third.headCommit, commit2);
  assert.deepEqual(third.files, []);
  assert.deepEqual(third.slices, []);
  assert.deepEqual(third.coverage, { total: 0, scanned: 0, skipped: 0, pending: 0, pendingTargets: [] });
  assert.equal(third.totalChangedLines, 0);
  assert.equal(third.totalEstimatedTokens, 0);
  assert.equal(third.recommendedStrategy.autoContracted, true);
  assert.equal(third.inheritedFindings?.length, 1);
  assert.equal(third.inheritedFindings[0].findingId, findingId);
  assert.equal(third.inheritedFindings[0].sourceReviewId, second.reviewId);
  assert.deepEqual(third.contextFiles, second.contextFiles);
  await assert.rejects(readSlice({ reviewId: third.reviewId, sliceId: "slice-1" }), /slice-1/);

  // dirty review 作为 sinceReviewId → 明确报错，且不产生新台账
  write(repo, "a.ts", "export function alpha(): number {\n  return 3;\n}\n");
  const dirty = await buildInventory({ repoPath: repo, mode: "diff" });
  assert.equal(dirty.isWorkingTree, true);
  assert.equal(dirty.baseRef, "HEAD");
  const before = ledgerFiles(stateDir);
  await assert.rejects(buildInventory({ repoPath: repo, mode: "diff", sinceReviewId: dirty.reviewId }), /提交|工作区|dirty/);
  assert.deepEqual(ledgerFiles(stateDir), before, "被拒绝的增量复审不得落盘新台账");
  await assert.rejects(buildInventory({ repoPath: repo, mode: "diff", sinceReviewId: "r-missing" }), /台账|r-missing/);
  await assert.rejects(buildInventory({ repoPath: repo, mode: "nope" }), /mode/);
  await assert.rejects(buildInventory({ repoPath: repo, mode: "diff", effort: "ultra" }), /effort/);
});

// ---- 6. mark_coverage 联动 partId 且不膨胀 coverage.total ----

test("coverage: 真实 buildInventory 台账按 sliceId / 文件路径标记时联动全部 partId，coverage.total 不膨胀且不残留 INCOMPLETE_COVERAGE", async (t) => {
  useStateDir(t);
  const repo = initRepo(makeTempDir(t, "cr-pack-coverage-"));
  write(repo, "pricing.ts", "export function computeDiscount(price: number): number {\n  return price;\n}\n");
  commitAll(repo, "chore: 基线提交");
  write(repo, "pricing.ts", "export function computeDiscount(price: number, rate: number): number {\n  return price * rate;\n}\n");
  write(repo, "big.ts", `${Array.from({ length: 1200 }, (_, index) => `export const big${index + 1} = ${index + 1};`).join("\n")}\n`);

  // 按 sliceId 标记：联动切片内全部 partId，不新建 kind=slice 条目
  const bySlice = await buildInventory({ repoPath: repo, mode: "diff", maxSliceTokens: MIN_SLICE_TOKENS });
  const partTargets = bySlice.files.flatMap((file) => file.partIds);
  assert.ok(bySlice.files.find((file) => file.fileRef.path === "big.ts").partIds.length >= 2, "big.ts 应有多个 partId");
  assert.equal(bySlice.coverage.total, partTargets.length);
  assert.ok(bySlice.slices.length >= 2);
  const partial = bySlice.slices.slice(1);
  const partialParts = partial.flatMap((slice) => slice.parts.map((part) => part.partId));
  let marked = await markCoverage(bySlice.reviewId, partial.map((slice) => ({ target: slice.sliceId, status: "scanned" })));
  assert.equal(marked.summary.total, partTargets.length, "按 sliceId 标记不得新建 slice 条目膨胀 total");
  assert.equal(marked.summary.scanned, partialParts.length);
  assert.equal(marked.summary.pending, partTargets.length - partialParts.length);
  let state = loadLedger(bySlice.reviewId);
  assert.ok(state.coverage.every((entry) => entry.kind === "part"), "不得新增 kind=slice 条目");
  assert.deepEqual(
    state.coverage.filter((entry) => entry.status === "scanned").map((entry) => entry.target).sort(),
    [...partialParts].sort(),
  );

  marked = await markCoverage(bySlice.reviewId, [{ target: bySlice.slices[0].sliceId, status: "scanned" }]);
  assert.deepEqual([marked.summary.total, marked.summary.scanned, marked.summary.pending], [partTargets.length, partTargets.length, 0]);
  let report = await renderReport(bySlice.reviewId);
  assert.equal(report.coverage.total, partTargets.length);
  assert.equal(report.coverage.pending, 0);
  assert.ok(!report.markdown.includes("INCOMPLETE_COVERAGE"), JSON.stringify(report.coverage));

  // 按文件路径标记多 part 大文件：联动其全部 partId，不额外新增 kind=file 条目
  const byFile = await buildInventory({ repoPath: repo, mode: "diff", maxSliceTokens: MIN_SLICE_TOKENS });
  const filePartTargets = byFile.files.flatMap((file) => file.partIds);
  assert.notEqual(byFile.reviewId, bySlice.reviewId);
  marked = await markCoverage(byFile.reviewId, [
    { target: "big.ts", status: "scanned" },
    { target: "pricing.ts", status: "scanned" },
  ]);
  assert.deepEqual([marked.summary.total, marked.summary.scanned, marked.summary.pending], [filePartTargets.length, filePartTargets.length, 0], JSON.stringify(marked.summary));
  state = loadLedger(byFile.reviewId);
  assert.ok(state.coverage.every((entry) => entry.kind === "part"), "不得新增 kind=file 条目");
  report = await renderReport(byFile.reviewId);
  assert.equal(report.coverage.pending, 0);
  assert.equal(report.coverage.total, filePartTargets.length);
  assert.ok(!report.markdown.includes("INCOMPLETE_COVERAGE"));
});

// ---- 7. 0 字节空文件：切片区间不倒置，可对第 1 行提交 finding 与投票 ----

test("inventory: 0 字节空文件切片区间不倒置（endLine >= startLine）且可对第 1 行提交 finding 与投票，第 2 行仍越界", async (t) => {
  useStateDir(t);
  const repo = initRepo(makeTempDir(t, "cr-pack-empty-"));
  write(repo, "src/empty.ts", "export const empty = 1;\n");
  write(repo, "src/gone.ts", ""); // 提交时即为 0 字节，随后删除
  write(repo, "src/keep.ts", "export const keep = 1;\n");
  commitAll(repo, "chore: 基线提交");
  write(repo, "src/empty.ts", ""); // 修改为 0 字节
  rmSync(join(repo, "src/gone.ts")); // 删除的 0 字节文件

  const inventory = await buildInventory({ repoPath: repo, mode: "diff" });
  const byPath = new Map(inventory.files.map((file) => [file.fileRef.path, file]));
  assert.equal(byPath.get("src/empty.ts").status, "modified");
  assert.equal(byPath.get("src/empty.ts").lineCount, 0);
  assert.equal(byPath.get("src/gone.ts").status, "deleted");
  assert.equal(byPath.get("src/gone.ts").lineCount, 0);
  assert.ok(inventory.slices.some((slice) => slice.parts.some((part) => part.partId === "src/gone.ts")), "被删除的空文件应进入切片");

  let blockCount = 0;
  for (const summary of inventory.slices) {
    const slice = await readSlice({ reviewId: inventory.reviewId, sliceId: summary.sliceId });
    for (const item of slice.items) {
      for (const block of item.blocks) {
        blockCount += 1;
        assert.ok(block.endLine >= block.startLine, `${item.partId} ${block.kind} ${block.startLine}-${block.endLine} 区间倒置`);
      }
    }
  }
  assert.ok(blockCount > 0);

  const finding = (file, startLine, title) => ({ file, startLine, endLine: startLine, title, category: "logic", severity: "low", description: "d", evidence: "e" });
  const submitted = await submitCandidates(inventory.reviewId, {
    passId: "p1",
    findings: [
      finding("src/empty.ts", 1, "Empty file is suspicious"),
      finding("src/gone.ts", 1, "Removed file was empty"),
      finding("src/empty.ts", 2, "Beyond empty file"),
    ],
  });
  assert.deepEqual(submitted.rejected.map((entry) => entry.index), [2], JSON.stringify(submitted.rejected));
  assert.match(submitted.rejected[0].reason, /行号越界.*0/);
  assert.deepEqual(submitted.accepted.map((item) => item.fileRef.path).sort(), ["src/empty.ts", "src/gone.ts"]);
  for (const accepted of submitted.accepted) {
    const voted = await recordVote(inventory.reviewId, {
      findingId: accepted.findingId,
      lens: "REACHABILITY",
      verdict: "TRUE_POSITIVE",
      decisiveLocation: { file: accepted.fileRef.path, line: 1 },
      rationale: "line 1 of an empty file",
      voterId: "voter-1",
    });
    assert.equal(voted.votes.REACHABILITY.decisiveLocation.line, 1);
  }
});

// ---- 8. committed review：真实 deleted 文件（无 oldFileRef）按 baseRef 旧行号校验 ----

test("inventory: committed review 中真实 buildInventory 产出的 deleted 文件（oldFileRef 未定义）可按旧行号提交 finding，越界旧行号被拒", async (t) => {
  useStateDir(t);
  const repo = initRepo(makeTempDir(t, "cr-pack-deleted-"));
  write(repo, "src/doomed.ts", `${Array.from({ length: 20 }, (_, index) => `export const g${index + 1} = ${index + 1};`).join("\n")}\n`);
  write(repo, "src/keep.ts", "export const keep = 1;\n");
  commitAll(repo, "chore: 基线提交");
  rmSync(join(repo, "src/doomed.ts"));
  commitAll(repo, "chore: remove doomed");

  const inventory = await buildInventory({ repoPath: repo, mode: "diff", base: "HEAD~1", head: "HEAD" });
  assert.equal(inventory.isWorkingTree, false);
  const doomed = inventory.files.find((file) => file.fileRef.path === "src/doomed.ts");
  assert.equal(doomed.status, "deleted");
  assert.equal(doomed.oldFileRef, undefined, "纯删除文件的 oldFileRef 应未定义");
  assert.equal(doomed.lineCount, 20);

  const submitted = await submitCandidates(inventory.reviewId, {
    passId: "p1",
    findings: [
      { file: "src/doomed.ts", startLine: 20, endLine: 20, title: "Last line of removed file", category: "logic", severity: "low", description: "d", evidence: "e" },
      { file: "src/doomed.ts", startLine: 21, endLine: 21, title: "Beyond removed file", category: "logic", severity: "low", description: "d", evidence: "e" },
    ],
  });
  assert.deepEqual(submitted.rejected.map((entry) => entry.index), [1], JSON.stringify(submitted.rejected));
  assert.match(submitted.rejected[0].reason, /行号越界.*20/);
  assert.equal(submitted.accepted.length, 1);
});

// ---- 9. blast radius：单文件 unsupported_language 不污染全局 ----

test("blast_radius: 关联仓 README.md 等不支持语言的命中（unsupported_language）不拉低全局 astFiltered，也不写入顶层 astRuntimeStatus", async (t) => {
  useStateDir(t);
  const repoA = initRepo(makeTempDir(t, "cr-pack-bl-lang-a-"));
  const repoB = initRepo(makeTempDir(t, "cr-pack-bl-lang-b-"));
  write(repoA, "pricing.ts", "export function computeDiscount(price: number): number {\n  return price;\n}\n");
  commitAll(repoA, "chore: repoA 基线");
  write(repoB, "src/checkout.ts", "export function checkout(price: number): number {\n  return computeDiscount(price, 1);\n}\n");
  write(repoB, "README.md", "# repoB\n\n折扣入口：`computeDiscount(price, rate)`。\n");
  commitAll(repoB, "chore: repoB 基线");
  write(repoA, "pricing.ts", "export function computeDiscount(price: number, rate: number): number {\n  return price * rate;\n}\n");

  const inventory = await buildInventory({ repoPath: repoA, mode: "diff", relatedRepos: [repoB] });
  const result = await analyzeBlastRadius({ reviewId: inventory.reviewId, symbols: ["computeDiscount"] });
  const [symbol] = result.symbols;
  const hitPaths = symbol.callers.filter((caller) => caller.fileRef.repo === repoB).map((caller) => caller.fileRef.path);
  assert.ok(hitPaths.includes("README.md"), `README.md 命中应保留（不支持语言不做 AST 过滤），实际 ${JSON.stringify(hitPaths)}`);
  assert.ok(hitPaths.includes("src/checkout.ts"));
  assert.equal(result.astFiltered, true, "单文件 unsupported_language 不得拉低全局 astFiltered");
  assert.equal(result.astRuntimeStatus, undefined, "单文件 unsupported_language 不得写入顶层 astRuntimeStatus");
});

// ---- 9. 测试 / 文档降权：autoContracted 以核心源码口径判定；diff 模式测试文件不整文件展开 ----

function numberedSource(count, prefix) {
  return Array.from({ length: count }, (_, index) => `export const ${prefix}${index + 1} = ${index + 1};`).join("\n") + "\n";
}

/** 真实子模块：独立源仓 + `git submodule add`（file 协议需显式放行），返回子模块在主仓内的相对路径。 */
function addSubmodule(t, repo, relPath) {
  const source = initRepo(makeTempDir(t, "cr-pack-sub-src-"));
  write(source, "x.txt", "x\n");
  commitAll(source, "chore: 子模块源仓基线");
  execFileSync("git", ["-c", "protocol.file.allow=always", "submodule", "add", "-q", source, relPath], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  return relPath;
}

test("inventory: 测试 / 文档降权——autoContracted 以核心源码口径（coreChangedLines / coreChangedFileCount）判定，diff 模式测试文件不整文件展开", async (t) => {
  useStateDir(t);
  const repo = initRepo(makeTempDir(t, "cr-pack-core-"));
  write(repo, "src/a.ts", numberedSource(40, "a"));
  write(repo, "src/b.ts", numberedSource(40, "b"));
  write(repo, "tests/a.test.ts", numberedSource(60, "ta"));
  write(repo, "docs/README.md", "# a\n");
  write(repo, "docs/guide.txt", "guide\n");
  commitAll(repo, "chore: 基线");

  // 改动：2 个源码文件各改 3 行 + 3 个测试文件 + 2 个文档 → 非二进制 7 个文件（旧口径 > 3 不收缩），核心源码仅 2 个 / 6 行 → 收缩
  write(repo, "src/a.ts", numberedSource(40, "a").replace("a1 = 1;", "a1 = 100;").replace("a2 = 2;", "a2 = 200;").replace("a3 = 3;", "a3 = 300;"));
  write(repo, "src/b.ts", numberedSource(40, "b").replace("b1 = 1;", "b1 = 100;").replace("b2 = 2;", "b2 = 200;").replace("b3 = 3;", "b3 = 300;"));
  write(repo, "tests/a.test.ts", numberedSource(60, "ta").replace("ta1 = 1;", "ta1 = 100;"));
  write(repo, "tests/b.spec.ts", numberedSource(80, "tb"));
  write(repo, "src/__tests__/c.ts", numberedSource(50, "tc"));
  write(repo, "docs/README.md", "# a\n\nmore\n");
  write(repo, "docs/guide.txt", "guide\nmore\n");
  const inventory = await buildInventory({ repoPath: repo, mode: "diff" });
  assert.equal(inventory.files.length, 7);
  assert.equal(isTestFilePath("tests/a.test.ts"), true);
  assert.equal(isTestFilePath("src/__tests__/c.ts"), true);
  assert.equal(isDocFilePath("docs/README.md"), true);
  assert.equal(inventory.coreChangedFileCount, 2, "只有 src/a.ts 与 src/b.ts 计入核心源码");
  assert.equal(inventory.coreChangedLines, 12, "核心源码变更行数为 added + deleted（2 个文件各改 3 行）");
  assert.equal(inventory.totalChangedLines, inventory.files.reduce((sum, file) => sum + file.addedLines + file.deletedLines, 0), "totalChangedLines 仍统计全部非二进制文件");
  assert.ok(inventory.totalChangedLines > 140 && inventory.totalChangedLines > inventory.coreChangedLines, JSON.stringify(inventory.files.map((file) => [file.fileRef.path, file.addedLines, file.deletedLines])));
  assert.equal(inventory.recommendedStrategy.autoContracted, true, "核心源码 < 200 行且 <= 4 个文件 → 收缩为单路");
  assert.equal(inventory.recommendedStrategy.passes, 1);
  assert.match(inventory.recommendedStrategy.note ?? "", /核心源码/);

  // diff 模式下被修改的小测试文件：仅保留 hunk + AST 扩展块，不再整文件展开；非测试小文件仍整文件展开
  const testSlice = await sliceContaining(inventory, "tests/a.test.ts");
  assert.ok(testSlice.items.length > 0);
  for (const item of testSlice.items) {
    assert.ok(item.blocks.some((block) => block.kind === "diff"), "测试文件应保留 diff hunk");
    assert.ok(
      !item.blocks.some((block) => block.kind === "source" && block.startLine === 1 && block.endLine === item.lineCount),
      `测试文件 ${item.partId} 不得整文件展开（${item.lineCount} 行）`,
    );
  }
  assert.ok(!renderedText(testSlice.slice).includes("ta60 = 60;"), "未变更的测试尾部不应进入切片");
  const srcSlice = await sliceContaining(inventory, "src/a.ts");
  const srcItem = srcSlice.items.find((item) => item.fileRef.path === "src/a.ts");
  assert.ok(srcItem.blocks.some((block) => block.kind === "source" && block.startLine === 1 && block.endLine === srcItem.lineCount), "非测试小文件仍整文件展开");
  // 新增的测试文件全部内容都是审查对象，仍为 full 整文件输出
  const addedTest = await sliceContaining(inventory, "tests/b.spec.ts");
  assert.ok(addedTest.items.every((item) => item.blocks.some((block) => block.kind === "source" && block.startLine === 1 && block.endLine === item.lineCount)));

  // 纯测试 / 文档改动：核心源码 0 个文件，非二进制 <= 6 → 收缩；7 个 → 不收缩
  const docsOnly = initRepo(makeTempDir(t, "cr-pack-docs-only-"));
  write(docsOnly, "src/app.ts", numberedSource(10, "app"));
  commitAll(docsOnly, "chore: 基线");
  for (let index = 1; index <= 6; index += 1) write(docsOnly, `tests/t${index}.test.ts`, numberedSource(10, `t${index}`));
  const six = await buildInventory({ repoPath: docsOnly, mode: "diff" });
  assert.equal([six.files.length, six.coreChangedFileCount, six.coreChangedLines, six.recommendedStrategy.autoContracted, six.recommendedStrategy.passes].join(","), "6,0,0,true,1");
  write(docsOnly, "tests/t7.test.ts", numberedSource(10, "t7"));
  const seven = await buildInventory({ repoPath: docsOnly, mode: "diff" });
  assert.equal([seven.files.length, seven.coreChangedFileCount, seven.recommendedStrategy.autoContracted].join(","), "7,0,false", "纯测试改动超过 6 个文件不再收缩");
  // 核心源码 5 个文件（行数 < 200）→ 不收缩
  const fiveCore = initRepo(makeTempDir(t, "cr-pack-five-core-"));
  write(fiveCore, "a.ts", numberedSource(5, "a"));
  commitAll(fiveCore, "chore: 基线");
  for (const name of ["b", "c", "d", "e", "f"]) write(fiveCore, `${name}.ts`, numberedSource(3, name));
  const five = await buildInventory({ repoPath: fiveCore, mode: "diff" });
  assert.equal([five.coreChangedFileCount, five.totalChangedLines, five.recommendedStrategy.autoContracted, five.recommendedStrategy.passes].join(","), "5,15,false,2");
});

// ---- 10. sliceIds 批量读取：分节 Markdown、总预算保护、单 sliceId 兼容 ----

test("slice: sliceIds 批量读取多个切片，按切片拼接并施加总 token 预算（默认 min(MAX_SLICE_TOKENS, maxSliceTokens*2, 18000)），单 sliceId 行为不变", async (t) => {
  useStateDir(t);
  const repo = initRepo(makeTempDir(t, "cr-pack-batch-"));
  const names = ["alpha", "bravo", "charlie", "delta"];
  // 每 5 行改 1 行：AST 扩展块覆盖整个 400 行文件，单个文件即超过 MIN_SLICE_TOKENS 预算 → 每个文件各成一个切片
  const mutateEvery = (source, step) => source.replace(/= (\d+);/g, (match, value) => (Number(value) % step === 0 ? `= ${Number(value) * 10};` : match));
  for (const name of names) write(repo, `${name}.ts`, numberedSource(400, name));
  commitAll(repo, "chore: 基线");
  for (const name of names) write(repo, `${name}.ts`, mutateEvery(numberedSource(400, name), 5));
  const inventory = await buildInventory({ repoPath: repo, mode: "diff", maxSliceTokens: MIN_SLICE_TOKENS });
  assert.ok(inventory.slices.length >= 3, `应装成多个切片（实际 ${inventory.slices.length}）`);
  const ids = inventory.slices.slice(0, 3).map((slice) => slice.sliceId);

  // 默认预算：min(48000, 4000*2, 18000) = 8000，足以容纳两个 MIN 切片
  const batch = await readSlices({ reviewId: inventory.reviewId, sliceIds: ids.slice(0, 2), shuffleSeed: 7 });
  assert.equal(batch.reviewId, inventory.reviewId);
  assert.deepEqual(batch.sliceIds, ids.slice(0, 2));
  assert.equal(batch.slices.length, 2);
  assert.equal(batch.maxTokens, Math.min(MAX_SLICE_TOKENS, MIN_SLICE_TOKENS * 2, MAX_BATCH_SLICE_TOKENS));
  assert.equal(batch.maxTokens, 8000);
  assert.equal(batch.estimatedTokens, batch.slices.reduce((sum, slice) => sum + slice.estimatedTokens, 0));
  assert.ok(batch.estimatedTokens <= batch.maxTokens);
  assert.deepEqual(batch.slices.map((slice) => slice.sliceId), ids.slice(0, 2));
  for (const slice of batch.slices) assert.ok(slice.coverageTargets.includes(slice.sliceId), "每个切片附自己的 coverageTargets");
  // 未截断时，批量中的每个切片与单独读取完全一致
  assert.equal(batch.truncated, false);
  for (const [index, slice] of batch.slices.entries()) assert.deepEqual(slice, await readSlice({ reviewId: inventory.reviewId, sliceId: ids[index], shuffleSeed: 7 }));

  // 预算保护：3 个切片超过默认 8000 → 截断并标记，总 estimatedTokens 不超过预算；显式 maxTokens 放宽后不再截断
  const capped = await readSlices({ reviewId: inventory.reviewId, sliceIds: ids, shuffleSeed: 7 });
  assert.equal(capped.truncated, true);
  assert.ok(capped.estimatedTokens <= capped.maxTokens);
  assert.ok(capped.slices.some((slice) => slice.truncated), "至少一个切片被截断");
  assert.deepEqual(capped.slices.map((slice) => slice.sliceId), ids, "截断不改变切片顺序与数量");
  const wide = await readSlices({ reviewId: inventory.reviewId, sliceIds: ids, shuffleSeed: 7, maxTokens: MAX_SLICE_TOKENS });
  assert.equal(wide.maxTokens, MAX_SLICE_TOKENS);
  assert.equal(wide.truncated, false);
  assert.equal(wide.slices.length, 3);
  // sliceIds 去重且保持顺序
  const deduped = await readSlices({ reviewId: inventory.reviewId, sliceIds: [ids[0], ids[1], ids[0]] });
  assert.deepEqual(deduped.sliceIds, [ids[0], ids[1]]);
  // Markdown 分节：每个切片都有自己的 sliceId 与 coverageTargets
  const markdown = renderBatchSliceMarkdown(capped);
  assert.match(markdown, /^# code_review_slice/m);
  for (const slice of capped.slices) {
    assert.ok(markdown.includes(`\`${slice.sliceId}\``), `Markdown 应提及 ${slice.sliceId}`);
    for (const target of slice.coverageTargets.slice(0, 1)) assert.ok(markdown.includes(target));
  }
  assert.equal((markdown.match(/^## /gm) ?? []).length, capped.slices.length + (capped.truncated ? 1 : 0), "每个切片一个分节，截断时追加一节说明");

  // 非法入参
  await assert.rejects(readSlices({ reviewId: inventory.reviewId, sliceIds: [] }), /sliceIds/);
  await assert.rejects(readSlices({ reviewId: inventory.reviewId, sliceIds: "slice-1" }), /sliceIds/);
  await assert.rejects(readSlices({ reviewId: inventory.reviewId, sliceIds: Array.from({ length: MAX_BATCH_SLICE_IDS + 1 }, (_, index) => `slice-${index}`) }), /sliceIds/);
  await assert.rejects(readSlices({ reviewId: inventory.reviewId, sliceIds: ["slice-999"] }), /slice-999/);
  await assert.rejects(readSlices({ reviewId: inventory.reviewId, sliceIds: [ids[0], "slice-999"] }), /slice-999/);
  await assert.rejects(readSlices({ reviewId: inventory.reviewId, sliceId: ids[0], sliceIds: [ids[0]] }), /sliceId 与 sliceIds|只能提供一个/);
  await assert.rejects(readSlices({ reviewId: inventory.reviewId }), /sliceId|sliceIds/);
  await assert.rejects(readSlices({ reviewId: inventory.reviewId, sliceIds: [ids[0]], shuffleSeed: -1 }), /shuffleSeed/);
  await assert.rejects(readSlices({ reviewId: inventory.reviewId, sliceIds: [ids[0]], maxTokens: MIN_SLICE_TOKENS - 1 }), /maxTokens/);
  // 单 sliceId 路径 100% 兼容：默认 maxTokens 不影响单切片
  const single = await readSlice({ reviewId: inventory.reviewId, sliceId: ids[0], shuffleSeed: 7, maxTokens: MAX_SLICE_TOKENS });
  assert.equal(single.sliceId, ids[0]);
  assert.deepEqual(single, await readSlice({ reviewId: inventory.reviewId, sliceId: ids[0], shuffleSeed: 7 }));
});

// ---- 11. gitlink（submodule）安全跳过 ----

test("inventory: gitlink（submodule / 嵌套仓）在 diff 与 audit 模式下自动跳过并记 skipReason=gitlink，不因读取目录崩溃", async (t) => {
  useStateDir(t);
  const repo = initRepo(makeTempDir(t, "cr-pack-gitlink-"));
  write(repo, "a.ts", "export const a = 1;\n");
  commitAll(repo, "chore: 基线");
  addSubmodule(t, repo, "libs/sub");
  commitAll(repo, "chore: 添加子模块");

  // 工作区：子模块指针变更（已暂存）+ 未注册的嵌套仓副本
  write(repo, "libs/sub/x.txt", "x\ny\n");
  git(join(repo, "libs/sub"), "add", "x.txt");
  git(join(repo, "libs/sub"), "commit", "-q", "-m", "chore: 子模块内提交");
  git(repo, "add", "libs/sub");
  cpSync(join(repo, "libs/sub"), join(repo, "vendor-copy"), { recursive: true });
  write(repo, "a.ts", "export const a = 2;\n");

  const dirty = await buildInventory({ repoPath: repo, mode: "diff" });
  const paths = dirty.files.map((file) => file.fileRef.path).sort();
  assert.deepEqual(paths, ["a.ts", "libs/sub", "vendor-copy"], "gitlink 与嵌套仓以目录为整体登记，不展开其内部文件");
  for (const path of ["libs/sub", "vendor-copy"]) {
    const file = dirty.files.find((item) => item.fileRef.path === path);
    assert.equal(file.isGitlink, true);
    assert.equal(file.isBinary, false, "gitlink 不是二进制文件");
    assert.equal(file.lineCount, 0);
    assert.equal(file.addedLines + file.deletedLines, 0, "gitlink 不计入变更行数");
    assert.equal(file.coverageStatus, "skipped");
    assert.equal(file.skipReason, "gitlink");
    assert.deepEqual(file.partIds, [path]);
  }
  assert.ok(!dirty.slices.some((slice) => slice.parts.some((part) => part.fileRef.path !== "a.ts")), "gitlink 不进入任何切片");
  const dirtyState = loadLedger(dirty.reviewId);
  for (const path of ["libs/sub", "vendor-copy"]) {
    const entry = dirtyState.coverage.find((item) => item.target === path);
    assert.deepEqual([entry.kind, entry.status, entry.reason], ["file", "skipped", "gitlink"]);
  }
  assert.equal(dirty.coverage.pending, 1, "仅 a.ts 待覆盖");
  assert.equal(dirty.totalChangedLines, 2);
  assert.equal(dirty.coreChangedLines, 2);

  // 已提交：HEAD~1..HEAD 为子模块指针变更提交 → 同样跳过
  commitAll(repo, "chore: 更新子模块指针");
  const committed = await buildInventory({ repoPath: repo, mode: "diff" });
  const committedGitlink = committed.files.find((file) => file.fileRef.path === "libs/sub");
  assert.ok(committedGitlink, JSON.stringify(committed.files.map((file) => file.fileRef.path)));
  assert.equal(committedGitlink.skipReason, "gitlink");
  assert.equal(committedGitlink.status, "modified");
  assert.equal(committed.isWorkingTree, false);

  // audit 模式：gitlink 跳过且不崩溃；嵌套仓内部文件也不被当作源码审计
  write(repo, "a.ts", "export const a = 3;\n");
  const audit = await buildInventory({ repoPath: repo, mode: "audit" });
  assert.ok(audit.files.some((file) => file.fileRef.path === "libs/sub" && file.skipReason === "gitlink"));
  assert.ok(audit.files.some((file) => file.fileRef.path === "vendor-copy" && file.skipReason === "gitlink"));
  assert.ok(!audit.files.some((file) => file.fileRef.path.startsWith("vendor-copy/") || file.fileRef.path.startsWith("libs/sub/")));
  assert.ok(audit.files.some((file) => file.fileRef.path === ".gitmodules"));
  // 全部切片标 scanned 后：gitlink 均已 skipped，报告不残留 INCOMPLETE_COVERAGE
  await markCoverage(audit.reviewId, audit.slices.map((slice) => ({ target: slice.sliceId, status: "scanned" })));
  const report = await renderReport(audit.reviewId);
  assert.equal(report.coverage.skipped >= 2, true);
  assert.ok(!report.markdown.includes("INCOMPLETE_COVERAGE"), JSON.stringify(report.coverage));
});
