import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { EMPTY_TREE_HASH, canonicalFileKey } from "../plugins/code-review/src/types.ts";
import {
  discoverContextFiles,
  getFileGitHistory,
  isBinaryBuffer,
  listAuditFiles,
  listDiffFiles,
  parseFileDiffHunks,
  readFileAtRef,
  resolveGitRefs,
  runExecFile,
} from "../plugins/code-review/src/git.ts";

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

function hunkCoords(hunks) {
  return hunks.map(({ oldStart, oldLines, newStart, newLines }) => [oldStart, oldLines, newStart, newLines]);
}

// ---- 1. staged-only / unstaged / untracked ----

test("git: 工作区差异同时覆盖 staged-only、unstaged 与 untracked 文件，且不做 clean 回退", (t) => {
  const repo = initRepo(makeTempDir(t, "cr-git-dirty-"));

  // runExecFile：参数数组直传（不经 shell 解释），非允许退出码抛错
  assert.equal(runExecFile("echo", ["a; echo b"], repo).stdout, "a; echo b\n");
  const allowed = runExecFile("git", ["rev-parse", "--verify", "--quiet", "nope-ref"], repo, { allowExitCodes: [0, 1] });
  assert.equal(allowed.exitCode, 1);
  assert.throws(() => runExecFile("git", ["rev-parse", "--verify", "--quiet", "nope-ref"], repo), /退出码 1/);
  assert.throws(() => runExecFile("git-definitely-missing-bin", ["--version"], repo), /未找到可执行文件/);

  write(repo, "base.ts", "export const base = 1;\n");
  write(repo, "staged.ts", "export const staged = 1;\n");
  write(repo, "unstaged.ts", "export const unstaged = 1;\n");
  git(repo, "add", "base.ts", "staged.ts", "unstaged.ts");
  git(repo, "commit", "-q", "-m", "chore: 基线提交");
  const headCommit = git(repo, "rev-parse", "HEAD");

  // staged-only：改动已加入索引
  write(repo, "staged.ts", "export const staged = 1;\nexport const stagedExtra = 2;\n");
  git(repo, "add", "staged.ts");
  // unstaged：仅工作区改动
  write(repo, "unstaged.ts", "export const unstaged = 1; // 改动\n");
  // untracked：未加入索引
  write(repo, "untracked.ts", "export const untracked = 1;\nexport const untracked2 = 2;\n");

  const refs = resolveGitRefs(repo, {});
  assert.equal(refs.isWorkingTree, true);
  assert.equal(refs.explicitRange, false);
  assert.equal(refs.baseRef, "HEAD");
  assert.equal(refs.headRef, "HEAD");
  assert.equal(refs.headCommit, headCommit);

  const files = listDiffFiles(repo, refs);
  const byPath = new Map(files.map((f) => [f.path, f]));
  assert.deepEqual([...byPath.keys()].sort(), ["staged.ts", "unstaged.ts", "untracked.ts"]);
  assert.equal(byPath.get("staged.ts").status, "modified");
  assert.equal(byPath.get("staged.ts").addedLines, 1);
  assert.equal(byPath.get("staged.ts").deletedLines, 0);
  assert.equal(byPath.get("unstaged.ts").status, "modified");
  assert.equal(byPath.get("unstaged.ts").addedLines, 1);
  assert.equal(byPath.get("unstaged.ts").deletedLines, 1);
  assert.equal(byPath.get("untracked.ts").status, "untracked");
  assert.equal(byPath.get("untracked.ts").addedLines, 2);
  assert.equal(byPath.get("untracked.ts").deletedLines, 0);
  for (const f of files) {
    assert.equal(f.isBinary, false, f.path);
    assert.ok(Number.isFinite(f.addedLines) && Number.isFinite(f.deletedLines), `${f.path} 行数不得为 NaN`);
  }
  assert.equal(byPath.has("base.ts"), false, "未改动文件不得出现在差异中");

  // hunk：staged 文件来自 git diff；untracked 文件合成覆盖整个文件的单个 hunk
  assert.deepEqual(hunkCoords(parseFileDiffHunks(repo, byPath.get("staged.ts"), refs).hunks), [[1, 1, 1, 2]]);
  const untrackedDiff = parseFileDiffHunks(repo, byPath.get("untracked.ts"), refs);
  assert.deepEqual(untrackedDiff.hunks, [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 2, header: "@@ -0,0 +1,2 @@" }]);
  assert.match(untrackedDiff.rawDiff, /^\+\+\+ b\/untracked\.ts$/m);
  assert.match(untrackedDiff.rawDiff, /^\+export const untracked = 1;$/m);

  // includePaths 只保留子目录内的文件；越界的 includePaths 直接报错
  write(repo, "src/inner.ts", "export const inner = 1;\n");
  const onlySrc = listDiffFiles(repo, resolveGitRefs(repo, {}), { includePaths: ["src"] });
  assert.deepEqual(onlySrc.map((f) => f.path), ["src/inner.ts"]);
  assert.throws(() => listDiffFiles(repo, refs, { includePaths: ["../outside"] }), /越界/);
});

// ---- 2. 单提交干净仓库 / 显式 base === head / 空仓库 / 子目录 ----

test("git: 单提交干净仓库以 EMPTY_TREE_HASH 为 base，显式 base===head 得到空增量而不回退 HEAD~1", (t) => {
  const repo = initRepo(makeTempDir(t, "cr-git-clean-"));
  write(repo, "a.ts", "export const a = 1;\nexport const a2 = 2;\n");
  git(repo, "add", "a.ts");
  git(repo, "commit", "-q", "-m", "chore: 根提交");
  const headCommit = git(repo, "rev-parse", "HEAD");

  const refs = resolveGitRefs(repo, {});
  assert.equal(refs.isWorkingTree, false);
  assert.equal(refs.explicitRange, false);
  assert.equal(refs.baseRef, EMPTY_TREE_HASH);
  assert.equal(refs.headRef, headCommit);
  assert.equal(refs.headCommit, headCommit);

  const files = listDiffFiles(repo, refs);
  assert.equal(files.length, 1);
  assert.equal(files[0].path, "a.ts");
  assert.equal(files[0].status, "added");
  assert.equal(files[0].addedLines, 2);
  assert.equal(files[0].deletedLines, 0);
  assert.equal(files[0].isBinary, false);
  assert.deepEqual(hunkCoords(parseFileDiffHunks(repo, files[0], refs).hunks), [[0, 0, 1, 2]]);

  // 显式 base === head：空增量，不得回退到 HEAD~1
  const explicit = resolveGitRefs(repo, { base: "HEAD", head: "HEAD" });
  assert.equal(explicit.explicitRange, true);
  assert.equal(explicit.isWorkingTree, false);
  assert.equal(explicit.baseRef, headCommit);
  assert.equal(explicit.headRef, headCommit);
  assert.equal(explicit.headCommit, headCommit);
  assert.deepEqual(listDiffFiles(repo, explicit), []);

  // sinceCommit 同样走显式范围
  const since = resolveGitRefs(repo, { sinceCommit: headCommit });
  assert.equal(since.explicitRange, true);
  assert.equal(since.baseRef, headCommit);
  assert.equal(since.headRef, headCommit);
  assert.throws(() => resolveGitRefs(repo, { base: "no-such-ref" }), /no-such-ref/);
  assert.throws(() => resolveGitRefs(repo, { base: "--output=/tmp/x" }), /非法/);

  // 两提交干净仓库：base 为 HEAD~1
  write(repo, "b.ts", "export const b = 1;\n");
  git(repo, "add", "b.ts");
  git(repo, "commit", "-q", "-m", "feat: 第二次提交");
  const head2 = git(repo, "rev-parse", "HEAD");
  const refs2 = resolveGitRefs(repo, {});
  assert.equal(refs2.isWorkingTree, false);
  assert.equal(refs2.baseRef, headCommit);
  assert.equal(refs2.headRef, head2);
  assert.equal(refs2.headCommit, head2);
  assert.deepEqual(listDiffFiles(repo, refs2).map((f) => f.path), ["b.ts"]);

  // 无提交仓库：干净时为空增量；仅 staged 时以 EMPTY_TREE_HASH 为 base 且不依赖 HEAD
  const empty = initRepo(makeTempDir(t, "cr-git-empty-"));
  const emptyRefs = resolveGitRefs(empty, {});
  assert.equal(emptyRefs.isWorkingTree, false);
  assert.equal(emptyRefs.baseRef, EMPTY_TREE_HASH);
  assert.equal(emptyRefs.headRef, EMPTY_TREE_HASH);
  assert.equal(emptyRefs.headCommit, EMPTY_TREE_HASH);
  assert.deepEqual(listDiffFiles(empty, emptyRefs), []);

  write(empty, "only.ts", "export const only = 1;\n");
  git(empty, "add", "only.ts");
  const emptyDirtyRefs = resolveGitRefs(empty, {});
  assert.equal(emptyDirtyRefs.isWorkingTree, true);
  assert.equal(emptyDirtyRefs.baseRef, EMPTY_TREE_HASH);
  assert.equal(emptyDirtyRefs.headCommit, EMPTY_TREE_HASH);
  const emptyFiles = listDiffFiles(empty, emptyDirtyRefs);
  assert.equal(emptyFiles.length, 1);
  assert.equal(emptyFiles[0].path, "only.ts");
  assert.equal(emptyFiles[0].status, "added");
  assert.equal(emptyFiles[0].addedLines, 1);
  assert.deepEqual(hunkCoords(parseFileDiffHunks(empty, emptyFiles[0], emptyDirtyRefs).hunks), [[0, 0, 1, 1]]);

  // repoPath 为外层 git 仓库的子目录：路径相对于该子目录，且不包含子目录之外的文件
  const outer = initRepo(makeTempDir(t, "cr-git-nested-"));
  write(outer, "packages/app/src/x.ts", "export const x = 1;\n");
  write(outer, "packages/app/README.md", "# app\n");
  write(outer, "other.txt", "other\n");
  git(outer, "add", "packages/app/src/x.ts", "packages/app/README.md", "other.txt");
  git(outer, "commit", "-q", "-m", "chore: 外层提交");
  const app = join(outer, "packages", "app");
  const appRefs = resolveGitRefs(app, {});
  assert.equal(appRefs.isWorkingTree, false);
  assert.deepEqual(listDiffFiles(app, appRefs).map((f) => f.path), ["README.md", "src/x.ts"]);
  assert.equal(readFileAtRef(app, "src/x.ts", appRefs.headCommit)?.toString("utf8"), "export const x = 1;\n");
  assert.equal(readFileAtRef(app, "other.txt", appRefs.headCommit), null, "子目录之外的文件不可读");
});

// ---- 3. rename / deleted / binary ----

test("git: 纯 rename 与 rename+修改透传 oldPath，deleted 读 baseRef 旧 blob，binary 检测不产生 NaN", (t) => {
  const repo = initRepo(makeTempDir(t, "cr-git-rename-"));
  const oldTs = Array.from({ length: 20 }, (_, i) => `export const line${i} = ${i};\n`).join("");
  const keepTs = Array.from({ length: 10 }, (_, i) => `export const keep${i} = ${i};\n`).join("");
  const goneTs = "export const gone1 = 1;\nexport const gone2 = 2;\nexport const gone3 = 3;\n";
  write(repo, "old.ts", oldTs);
  write(repo, "keep.ts", keepTs);
  write(repo, "gone.ts", goneTs);
  write(repo, "bin-old.bin", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
  write(repo, "data.dat", "plain text\nsecond line\n");
  git(repo, "add", "old.ts", "keep.ts", "gone.ts", "bin-old.bin", "data.dat");
  git(repo, "commit", "-q", "-m", "chore: 基线");
  const baseCommit = git(repo, "rev-parse", "HEAD");

  // 第二次提交：rename+修改、纯 rename、删除、二进制修改、文本→二进制、新增二进制
  git(repo, "mv", "old.ts", "new.ts");
  write(repo, "new.ts", oldTs.replace("line5 = 5", "line5 = 55"));
  git(repo, "mv", "keep.ts", "kept.ts");
  git(repo, "rm", "-q", "gone.ts");
  write(repo, "bin-old.bin", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x02]));
  write(repo, "data.dat", Buffer.from("plain text\n\x00binary now\n"));
  write(repo, "fresh.bin", Buffer.from([0x00, 0x01, 0x02]));
  git(repo, "add", "new.ts", "bin-old.bin", "data.dat", "fresh.bin");
  git(repo, "commit", "-q", "-m", "feat: 重命名与二进制");
  const headCommit = git(repo, "rev-parse", "HEAD");

  const refs = resolveGitRefs(repo, {});
  assert.equal(refs.baseRef, baseCommit);
  assert.equal(refs.headRef, headCommit);
  const files = listDiffFiles(repo, refs);
  const byPath = new Map(files.map((f) => [f.path, f]));
  assert.deepEqual([...byPath.keys()].sort(), ["bin-old.bin", "data.dat", "fresh.bin", "gone.ts", "kept.ts", "new.ts"]);

  // rename + 修改：oldPath 透传，行数为真实改动
  const renamed = byPath.get("new.ts");
  assert.equal(renamed.status, "renamed");
  assert.equal(renamed.oldPath, "old.ts");
  assert.equal(renamed.addedLines, 1);
  assert.equal(renamed.deletedLines, 1);
  assert.equal(renamed.isBinary, false);
  // 纯 rename：oldPath 透传，0/0
  const pure = byPath.get("kept.ts");
  assert.equal(pure.status, "renamed");
  assert.equal(pure.oldPath, "keep.ts");
  assert.equal(pure.addedLines, 0);
  assert.equal(pure.deletedLines, 0);
  // deleted：按旧内容计数，无 oldPath
  assert.equal(byPath.get("gone.ts").status, "deleted");
  assert.equal(byPath.get("gone.ts").addedLines, 0);
  assert.equal(byPath.get("gone.ts").deletedLines, 3);
  assert.equal(byPath.get("gone.ts").oldPath, undefined);
  // binary：numstat 为 `-` 的两侧一律 0 且 isBinary，绝不产生 NaN
  for (const p of ["bin-old.bin", "data.dat", "fresh.bin"]) {
    assert.equal(byPath.get(p).isBinary, true, p);
    assert.equal(byPath.get(p).addedLines, 0, p);
    assert.equal(byPath.get(p).deletedLines, 0, p);
  }
  assert.equal(byPath.get("bin-old.bin").status, "modified");
  assert.equal(byPath.get("data.dat").status, "modified");
  assert.equal(byPath.get("fresh.bin").status, "added");
  for (const f of files) assert.ok(Number.isFinite(f.addedLines) && Number.isFinite(f.deletedLines), `${f.path} 行数不得为 NaN`);

  // rename+修改的 hunk 带上下文；rename 补丁保留 rename from/to；纯 rename 与 binary 无 hunk
  const renamedDiff = parseFileDiffHunks(repo, renamed, refs);
  assert.deepEqual(hunkCoords(renamedDiff.hunks), [[3, 7, 3, 7]]);
  assert.match(renamedDiff.hunks[0].header, /^@@ -3,7 \+3,7 @@/);
  assert.match(renamedDiff.rawDiff, /^rename from old\.ts$/m);
  assert.match(renamedDiff.rawDiff, /^rename to new\.ts$/m);
  assert.equal(parseFileDiffHunks(repo, pure, refs).hunks.length, 0);
  assert.equal(parseFileDiffHunks(repo, byPath.get("fresh.bin"), refs).hunks.length, 0);
  assert.equal(parseFileDiffHunks(repo, byPath.get("gone.ts"), refs).hunks.length, 1);

  // deleted 文件：从 baseRef 读旧内容；headRef 与工作区均为 null
  assert.equal(readFileAtRef(repo, "gone.ts", refs.baseRef)?.toString("utf8"), goneTs);
  assert.equal(readFileAtRef(repo, "gone.ts", refs.headRef), null);
  assert.equal(readFileAtRef(repo, "gone.ts", null), null);
  assert.equal(readFileAtRef(repo, "old.ts", refs.baseRef)?.toString("utf8"), oldTs);
  assert.equal(readFileAtRef(repo, "new.ts", refs.baseRef), null);
  assert.equal(readFileAtRef(repo, "nope.ts", refs.headRef), null);
  assert.equal(readFileAtRef(repo, "gone.ts", EMPTY_TREE_HASH), null);
  assert.throws(() => readFileAtRef(repo, "../outside.ts", null), /越界|\.\./);
  assert.throws(() => readFileAtRef(repo, "gone.ts", "no-such-ref"), /no-such-ref/);
  // binary blob 可按字节读取；工作区读取与 blob 读取一致
  assert.deepEqual(readFileAtRef(repo, "bin-old.bin", refs.headRef), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x02]));
  assert.equal(readFileAtRef(repo, "new.ts", null)?.toString("utf8"), oldTs.replace("line5 = 5", "line5 = 55"));

  // isBinaryBuffer：仅前 8192 字节内的 NUL 视为二进制
  assert.equal(isBinaryBuffer(Buffer.from("abc\ndef")), false);
  assert.equal(isBinaryBuffer(Buffer.from("a\x00b")), true);
  assert.equal(isBinaryBuffer(Buffer.alloc(0)), false);
  assert.equal(isBinaryBuffer(Buffer.concat([Buffer.alloc(8191, 0x61), Buffer.from("\x00")])), true);
  assert.equal(isBinaryBuffer(Buffer.concat([Buffer.alloc(8192, 0x61), Buffer.from("\x00")])), false);
});

// ---- 4. 审计枚举 / 穿越 / 软链逃逸 ----

test("git: 审计枚举排除噪声目录与锁文件并标记二进制，../ 与 file/dir 软链逃逸被拒绝或排除", (t) => {
  const outside = makeTempDir(t, "cr-git-outside-");
  write(outside, "secret.ts", "export const outside = 'OUTSIDE_SECRET';\n");
  write(outside, "pkg/hidden.ts", "export const hidden = 'OUTSIDE_SECRET';\n");

  const repo = initRepo(makeTempDir(t, "cr-git-audit-"));
  write(repo, "src/app.ts", "export const app = 1;\n");
  write(repo, "src/logo.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]));
  write(repo, "node_modules/dep/index.js", "module.exports = 1;\n");
  write(repo, "dist/bundle.js", "console.log('bundle');\n");
  write(repo, "package-lock.json", "{ \"lockfileVersion\": 3 }\n");
  write(repo, "docs/guide.md", "# 指南\n");
  write(repo, "notes.txt", "notes\n");
  git(repo, "add", "src/app.ts", "src/logo.png", "node_modules/dep/index.js", "dist/bundle.js", "package-lock.json", "docs/guide.md", "notes.txt");
  git(repo, "commit", "-q", "-m", "chore: 审计基线");

  const audit = listAuditFiles(repo);
  const auditPaths = audit.map((f) => f.path);
  assert.ok(auditPaths.includes("src/app.ts"), auditPaths.join(","));
  assert.ok(auditPaths.includes("src/logo.png"), auditPaths.join(","));
  assert.ok(auditPaths.includes("docs/guide.md"), auditPaths.join(","));
  assert.ok(auditPaths.includes("notes.txt"), auditPaths.join(","));
  assert.ok(!auditPaths.some((p) => p.startsWith("node_modules/")), "node_modules 应被排除");
  assert.ok(!auditPaths.some((p) => p.startsWith("dist/")), "dist 应被排除");
  assert.ok(!auditPaths.includes("package-lock.json"), "package-lock.json 应被排除");
  assert.equal(audit.find((f) => f.path === "src/logo.png").isBinary, true);
  assert.equal(audit.find((f) => f.path === "src/app.ts").isBinary, false);

  // includePaths 限定子目录；excludeGlobs 追加排除（无 / 的模式按 gitignore 语义匹配任意层级）
  assert.deepEqual(listAuditFiles(repo, { includePaths: ["src"] }).map((f) => f.path), ["src/app.ts", "src/logo.png"]);
  assert.ok(!listAuditFiles(repo, { excludeGlobs: ["docs/**"] }).some((f) => f.path.startsWith("docs/")));
  assert.ok(!listAuditFiles(repo, { excludeGlobs: ["*.md"] }).some((f) => f.path.endsWith(".md")));
  assert.ok(!listAuditFiles(repo, { excludeGlobs: ["src/*.png"] }).some((f) => f.path.endsWith(".png")));

  // ../ 穿越：includePaths 越界即报错（无论目标是否存在）
  const refs = resolveGitRefs(repo, {});
  assert.throws(() => listDiffFiles(repo, refs, { includePaths: ["../outside"] }), /越界/);
  assert.throws(() => listAuditFiles(repo, { includePaths: [outside] }), /越界/);

  // 软链逃逸：文件软链 + 目录软链指向仓库外的真实目录
  symlinkSync(join(outside, "secret.ts"), join(repo, "escape-file.ts"));
  symlinkSync(outside, join(repo, "escape-dir"));
  assert.equal(readFileSync(join(repo, "escape-dir", "secret.ts"), "utf8"), "export const outside = 'OUTSIDE_SECRET';\n", "前置：目录软链在磁盘层面确实可达");

  // 审计枚举：两者都被排除，不泄露外部内容
  const auditAfter = listAuditFiles(repo);
  assert.ok(!auditAfter.some((f) => f.path === "escape-file.ts" || f.path.startsWith("escape-dir")));
  assert.ok(auditAfter.some((f) => f.path === "src/app.ts"), "排除软链不得影响正常文件");
  // 直接读取：两者都被拒绝
  assert.throws(() => readFileAtRef(repo, "escape-file.ts", null), /越界/);
  assert.throws(() => readFileAtRef(repo, "escape-dir/secret.ts", null), /越界/);
  assert.throws(() => readFileAtRef(repo, "escape-dir", null), /越界/);
  assert.throws(() => listAuditFiles(repo, { includePaths: ["escape-dir"] }), /越界/);
  assert.throws(() => listAuditFiles(repo, { includePaths: ["escape-file.ts"] }), /越界/);
  // 差异枚举：含逃逸软链时整体拒绝，而不是静默读取
  assert.throws(() => listDiffFiles(repo, resolveGitRefs(repo, {})), /越界/);
  // 外部内容确实存在（证明以上拒绝并非因为目标缺失）
  assert.equal(readFileSync(join(outside, "secret.ts"), "utf8"), "export const outside = 'OUTSIDE_SECRET';\n");
});

// ---- 5. contextFiles 与 gitHistory ----

test("git: 跨仓发现 AGENTS.md/CLAUDE.md，gitHistory 以 canonicalFileKey 为键且同名文件不冲突", (t) => {
  const repoA = initRepo(makeTempDir(t, "cr-git-repoA-"));
  const repoB = initRepo(makeTempDir(t, "cr-git-repoB-"));
  write(repoA, "AGENTS.md", "# A\n");
  write(repoA, "CLAUDE.md", "# C\n");
  write(repoA, "src/index.ts", "export const a = 1;\n");
  git(repoA, "add", "AGENTS.md", "CLAUDE.md", "src/index.ts");
  git(repoA, "commit", "-q", "-m", "chore: 仓库A 初始化");
  write(repoA, "src/index.ts", "export const a = 1;\nexport const a2 = 2;\n");
  git(repoA, "add", "src/index.ts");
  git(repoA, "commit", "-q", "-m", "feat(a): 仓库A 新增导出");
  write(repoB, "AGENTS.md", "# B\n");
  write(repoB, "src/index.ts", "export const b = 1;\n");
  git(repoB, "add", "AGENTS.md", "src/index.ts");
  git(repoB, "commit", "-q", "-m", "chore: 仓库B 初始化");

  const contextFiles = discoverContextFiles([repoA, repoB]);
  assert.deepEqual(contextFiles, [
    { repo: repoA, path: "AGENTS.md" },
    { repo: repoA, path: "CLAUDE.md" },
    { repo: repoB, path: "AGENTS.md" },
  ]);
  assert.deepEqual(discoverContextFiles([]), []);

  const fileA = { repo: repoA, path: "src/index.ts" };
  const fileB = { repo: repoB, path: "src/index.ts" };
  const keyA = canonicalFileKey(fileA);
  const keyB = canonicalFileKey(fileB);
  assert.notEqual(keyA, keyB);

  const history = getFileGitHistory([fileA, fileB]);
  assert.deepEqual(Object.keys(history).sort(), [keyA, keyB].sort());
  assert.equal(history[keyA].length, 2);
  assert.equal(history[keyB].length, 1);
  assert.match(history[keyA][0], /^[0-9a-f]{7,}: feat\(a\): 仓库A 新增导出$/);
  assert.match(history[keyA][1], /^[0-9a-f]{7,}: chore: 仓库A 初始化$/);
  assert.match(history[keyB][0], /^[0-9a-f]{7,}: chore: 仓库B 初始化$/);

  assert.equal(getFileGitHistory([fileA], 1)[keyA].length, 1);
  assert.deepEqual(getFileGitHistory([]), {});
  assert.deepEqual(getFileGitHistory([{ repo: repoA, path: "nope.ts" }]), { [canonicalFileKey({ repo: repoA, path: "nope.ts" })]: [] });
  assert.throws(() => getFileGitHistory([fileA], 0), /limit/);

  // 非规范 repo 路径（含 /./ 与软链形式）也归一到同一键
  const nonCanonical = { repo: `${repoA}/./`, path: "./src/index.ts" };
  assert.notEqual(nonCanonical.repo, repoA);
  assert.deepEqual(getFileGitHistory([nonCanonical]), { [keyA]: history[keyA] });
});

// ---- 6. 仓内目录软链 / 仓内悬空软链：dirty review 不崩 ----

test("git: 工作区含仓内目录软链与仓内悬空软链时 listDiffFiles / readFileAtRef 以链接文本为内容，不抛 EISDIR / ENOENT；仓外软链（含悬空）仍整体拒绝", (t) => {
  const repo = initRepo(makeTempDir(t, "cr-git-symlink-"));
  write(repo, "src/index.ts", "export const index = 1;\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "chore: 根提交");
  symlinkSync("src", join(repo, "src-alias")); // 仓内目录软链
  symlinkSync("./missing.ts", join(repo, "broken.ts")); // 仓内悬空软链
  const refs = resolveGitRefs(repo, {});
  assert.equal(refs.isWorkingTree, true);

  const entries = listDiffFiles(repo, refs);
  const byPath = new Map(entries.map((entry) => [entry.path, entry]));
  assert.deepEqual([...byPath.keys()].sort(), ["broken.ts", "src-alias"]);
  for (const path of ["broken.ts", "src-alias"]) {
    assert.equal(byPath.get(path).status, "untracked");
    assert.equal(byPath.get(path).isBinary, false, `${path} 软链按文本计，非二进制`);
    assert.equal(byPath.get(path).addedLines, 1);
    assert.equal(byPath.get(path).deletedLines, 0);
  }
  assert.equal(readFileAtRef(repo, "src-alias", null)?.toString("utf8"), "src", "目录软链以链接文本为内容");
  assert.equal(readFileAtRef(repo, "broken.ts", null)?.toString("utf8"), "./missing.ts", "悬空软链以链接文本为内容");
  assert.equal(readFileAtRef(repo, "src-alias/index.ts", null)?.toString("utf8"), "export const index = 1;\n", "经目录软链访问的普通文件照常读取");
  const added = parseFileDiffHunks(repo, byPath.get("src-alias"), refs);
  assert.deepEqual(hunkCoords(added.hunks), [[0, 0, 1, 1]]);
  assert.match(added.rawDiff, /\+src/);

  // 对照：指向仓外的软链（含悬空）仍在边界校验处整体拒绝
  const outside = makeTempDir(t, "cr-git-outside-");
  symlinkSync(outside, join(repo, "escape-dir"));
  assert.throws(() => listDiffFiles(repo, refs), /越界/);
  assert.throws(() => readFileAtRef(repo, "escape-dir/x.ts", null), /越界/);
  unlinkSync(join(repo, "escape-dir"));
  symlinkSync(join(outside, "missing.ts"), join(repo, "escape-dangling.ts"));
  assert.throws(() => listDiffFiles(repo, refs), /越界/, "指向仓外不存在文件的悬空软链必须按越界拒绝");
});

// ---- 7. base / sinceCommit 短 hash 归一化 + gitlink（submodule / 嵌套仓）安全跳过 ----

/** 真实子模块：独立源仓 + `git submodule add`（file 协议需显式放行）。 */
function addSubmodule(t, repo, relPath) {
  const source = initRepo(makeTempDir(t, "cr-git-sub-src-"));
  write(source, "x.txt", "x\n");
  git(source, "add", "x.txt");
  git(source, "commit", "-q", "-m", "chore: 子模块源仓基线");
  execFileSync("git", ["-c", "protocol.file.allow=always", "submodule", "add", "-q", source, relPath], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  return relPath;
}

test("git: base 与 sinceCommit 经 rev-parse 归一化后同 commit 放行、不同 commit 才报错；gitlink（160000 / 嵌套仓）标记 isGitlink 且审计枚举跳过", (t) => {
  const repo = initRepo(makeTempDir(t, "cr-git-refs-"));
  write(repo, "a.ts", "export const a = 1;\n");
  git(repo, "add", "a.ts");
  git(repo, "commit", "-q", "-m", "chore: 根提交");
  const head = git(repo, "rev-parse", "HEAD");
  const short = git(repo, "rev-parse", "--short=7", "HEAD");

  // 短 hash 与长 hash 指向同一 commit：放行并落为完整 SHA
  for (const [base, sinceCommit] of [
    [short, head],
    [head, short],
    [head, head],
    ["HEAD", head],
  ]) {
    const refs = resolveGitRefs(repo, { base, sinceCommit });
    assert.equal(refs.baseRef, head);
    assert.equal(refs.headRef, head);
    assert.equal(refs.explicitRange, true);
  }
  // 指向不同 commit：报错并给出两边解析结果
  write(repo, "b.ts", "export const b = 1;\n");
  git(repo, "add", "b.ts");
  git(repo, "commit", "-q", "-m", "feat: 第二次提交");
  const head2 = git(repo, "rev-parse", "HEAD");
  assert.throws(() => resolveGitRefs(repo, { base: head, sinceCommit: head2 }), /不同提交[\s\S]*head[\s\S]*sinceCommit|base 与 sinceCommit[\s\S]*不同/);
  assert.throws(() => resolveGitRefs(repo, { base: short, sinceCommit: head2 }), /不同/);
  assert.throws(() => resolveGitRefs(repo, { base: "no-such", sinceCommit: head2 }), /no-such/);
  assert.throws(() => resolveGitRefs(repo, { base: head, sinceCommit: "no-such" }), /no-such/);
  // 一致时仍以 sinceCommit 为 base
  const same = resolveGitRefs(repo, { base: head2, sinceCommit: head2, head: "HEAD" });
  assert.equal([same.baseRef, same.headCommit, same.isWorkingTree].join(","), `${head2},${head2},false`);
  assert.deepEqual(listDiffFiles(repo, same), [], "同一 commit 的增量评审为空清单");

  // ---- gitlink ----
  addSubmodule(t, repo, "libs/sub");
  git(repo, "commit", "-q", "-m", "chore: 添加子模块");
  write(repo, "libs/sub/x.txt", "x\ny\n");
  git(join(repo, "libs/sub"), "add", "x.txt");
  git(join(repo, "libs/sub"), "commit", "-q", "-m", "chore: 子模块内提交");
  git(repo, "add", "libs/sub");
  // 未注册的嵌套仓副本（含独立 .git 文件）
  cpSync(join(repo, "libs/sub"), join(repo, "vendor-copy"), { recursive: true });
  write(repo, "a.ts", "export const a = 2;\n");

  // 工作区差异：gitlink 与嵌套仓以目录为整体登记，isGitlink 标记，不按普通文件读取
  const dirty = resolveGitRefs(repo, {});
  assert.equal(dirty.isWorkingTree, true);
  const files = listDiffFiles(repo, dirty);
  assert.deepEqual(files.map((file) => [file.path, file.status, file.isGitlink ?? false, file.isBinary]).sort(), [
    ["a.ts", "modified", false, false],
    ["libs/sub", "modified", true, false],
    ["vendor-copy", "untracked", true, false],
  ]);
  assert.equal(readFileAtRef(repo, "libs/sub", null), null, "读取 gitlink 目录返回 null 而不抛 EISDIR");
  assert.equal(readFileAtRef(repo, "libs/sub", "HEAD"), null, "gitlink 在提交中不是 blob，返回 null");
  assert.deepEqual(parseFileDiffHunks(repo, files.find((file) => file.path === "libs/sub"), dirty).hunks, []);

  // 已提交范围：`--raw` 中任一侧 mode 为 160000 即为 gitlink
  git(repo, "commit", "-q", "-m", "chore: 更新子模块指针");
  const committed = resolveGitRefs(repo, { base: "HEAD~1", head: "HEAD" });
  const committedFiles = listDiffFiles(repo, committed);
  assert.deepEqual(committedFiles.map((file) => [file.path, file.isGitlink ?? false]), [["libs/sub", true]]);

  // 新增子模块的提交（numstat 对 gitlink 给出 1/0 而非 -/-，不能误当文本）
  const added = resolveGitRefs(repo, { base: "HEAD~2", head: "HEAD~1" });
  const addedFiles = listDiffFiles(repo, added);
  assert.deepEqual(addedFiles.map((file) => [file.path, file.isGitlink ?? false, file.isBinary]).sort(), [
    [".gitmodules", false, false],
    ["libs/sub", true, false],
  ]);

  // 审计枚举：gitlink 单独标记，嵌套仓内部文件不作为源码候选
  const audit = listAuditFiles(repo);
  assert.deepEqual(
    audit.filter((file) => file.isGitlink).map((file) => file.path).sort(),
    ["libs/sub", "vendor-copy"],
  );
  assert.ok(!audit.some((file) => file.path.startsWith("vendor-copy/") || file.path.startsWith("libs/sub/")));
  assert.ok(audit.some((file) => file.path === ".gitmodules" && !file.isGitlink));
  assert.ok(audit.some((file) => file.path === "a.ts"));
});
