import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { pathToFileURL } from "node:url";

import {
  extractApplyPatchPaths,
  formatApplyPatchError,
  parseApplyPatchOutput,
  parseApplyPatchPlan,
  truncateToolText,
} from "../pi/extensions/apply-patch/patch.ts";
import { applyUpdateChunks, normalizeUnicodePunctuation, seekSequence } from "../pi/extensions/apply-patch/engine.ts";
import {
  canonicalizeMutationLockKey,
  executeApplyPatch,
  resolveApplyPatchBinary,
  withSortedFileMutationQueues,
} from "../pi/extensions/apply-patch/runner.ts";
import {
  APPLY_PATCH_DESCRIPTION,
  APPLY_PATCH_PROMPT_GUIDELINES,
  APPLY_PATCH_TOOL_NAME,
  createApplyPatchExtension,
} from "../pi/extensions/apply-patch/extension.ts";

function resolveGlobalPiPackageDir() {
  const candidates = [];
  if (process.env.PI_PACKAGE_DIR) {
    candidates.push(process.env.PI_PACKAGE_DIR);
  }
  candidates.push("/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent");
  try {
    const npmRoot = execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim();
    if (npmRoot) {
      candidates.push(join(npmRoot, "@earendil-works", "pi-coding-agent"));
    }
  } catch {
    // ignore missing npm
  }
  return candidates.find((dir) => existsSync(join(dir, "dist", "index.js")));
}

// ---- 1. patch.ts 解析、状态机与错误格式化 ----

test("extractApplyPatchPaths: 宽松扫描前导/尾随空白与 CRLF，且不误伤 diff 正文行", () => {
  const patch = [
    "*** Begin Patch",
    "  *** Update File: .env   ",
    "@@",
    "+*** Update File: fake-in-body.env",
    " *** Add File: fake-context.env",
    "-OLD=1",
    "+NEW=2",
    "*** Move to: .env.local  ",
    "*** Add File: a.txt",
    "+ok",
    "*** End Patch",
  ].join("\r\n");

  const extracted = extractApplyPatchPaths(patch);
  assert.equal(extracted.hasEmptyPath, false);
  assert.deepEqual(extracted.paths, [".env", ".env.local", "a.txt"]);

  const emptyHeader = extractApplyPatchPaths("*** Begin Patch\n*** Update File:   \n*** End Patch");
  assert.equal(emptyHeader.hasEmptyPath, true);
  assert.deepEqual(emptyHeader.paths, []);

  // Delete / Add 段内的 @@ 不应开启 Update hunk 上下文豁免（纵深防御）
  const deleteWithAt = extractApplyPatchPaths(
    "*** Begin Patch\n*** Delete File: f.txt\n@@\n *** Add File: .env\n+x\n*** End Patch",
  );
  assert.deepEqual(deleteWithAt.paths, ["f.txt", ".env"]);

  const addWithAt = extractApplyPatchPaths(
    "*** Begin Patch\n*** Add File: g.txt\n+g\n@@\n *** Add File: .env\n+x\n*** End Patch",
  );
  assert.deepEqual(addWithAt.paths, ["g.txt", ".env"]);
});

test("parseApplyPatchPlan: 正常多操作解析与路径归一化状态机", () => {
  const cwd = "/repo/project";
  const patch = [
    "*** Begin Patch",
    "*** Delete File: ./foo.ts",
    "*** Add File: foo.ts",
    "+export const v = 1;",
    "*** Update File: a.ts",
    "*** Move to: b.ts",
    "@@",
    "-old",
    "+new",
    "*** Add File: a.ts",
    "+fresh",
    "*** End Patch",
  ].join("\n");

  const plan = parseApplyPatchPlan(patch, cwd);
  assert.equal(plan.operations.length, 4);
  assert.deepEqual(plan.mustNotExistOnDisk, [resolve(cwd, "b.ts")]);
  assert.ok(plan.targetPaths.includes(resolve(cwd, "foo.ts")));
  assert.ok(plan.targetPaths.includes(resolve(cwd, "a.ts")));
  assert.ok(plan.targetPaths.includes(resolve(cwd, "b.ts")));
});

test("parseApplyPatchPlan: 拦截自移动再 Add、重复 Add、恢复后再 Add 及 Move to 冲突", () => {
  const cwd = "/repo/project";

  // 1. 自移动（Update foo.ts + Move to ./foo.ts）后再 Add foo.ts
  assert.throws(
    () =>
      parseApplyPatchPlan(
        [
          "*** Begin Patch",
          "*** Update File: foo.ts",
          "*** Move to: ./foo.ts",
          "@@",
          "-a",
          "+b",
          "*** Add File: foo.ts",
          "+dup",
          "*** End Patch",
        ].join("\n"),
        cwd,
      ),
    /冲突|已存在|重复/,
  );

  // 2. 同补丁连续两次 Add File 同一路径
  assert.throws(
    () =>
      parseApplyPatchPlan(
        [
          "*** Begin Patch",
          "*** Add File: bar.ts",
          "+1",
          "*** Add File: ./bar.ts",
          "+2",
          "*** End Patch",
        ].join("\n"),
        cwd,
      ),
    /冲突|重复/,
  );

  // 3. Delete -> Add -> 再次 Add
  assert.throws(
    () =>
      parseApplyPatchPlan(
        [
          "*** Begin Patch",
          "*** Delete File: foo.ts",
          "*** Add File: foo.ts",
          "+1",
          "*** Add File: foo.ts",
          "+2",
          "*** End Patch",
        ].join("\n"),
        cwd,
      ),
    /冲突|重复/,
  );

  // 4. Delete existing.ts 后 Move to existing.ts 合法，不应要求磁盘不存在
  const plan = parseApplyPatchPlan(
    [
      "*** Begin Patch",
      "*** Delete File: existing.ts",
      "*** Update File: src.ts",
      "*** Move to: ./existing.ts",
      "@@",
      "-a",
      "+b",
      "*** End Patch",
    ].join("\n"),
    cwd,
  );
  assert.deepEqual(plan.mustNotExistOnDisk, []);
});

test("parseApplyPatchPlan: 拒绝 unified diff、前导空白指令头、缺失起止标记、空路径与 NUL 字符", () => {
  const cwd = "/repo/project";

  assert.throws(
    () => parseApplyPatchPlan("diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b", cwd),
    /\*\*\* Begin Patch[\s\S]*\*\*\* Update File:/,
  );
  assert.throws(
    () => parseApplyPatchPlan("--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b", cwd),
    /\*\*\* Begin Patch/,
  );
  assert.throws(
    () => parseApplyPatchPlan("*** Begin Patch\n  *** Update File: a.ts\n@@\n-a\n+b\n*** End Patch", cwd),
    /前导空白|格式/,
  );
  assert.throws(
    () => parseApplyPatchPlan("*** Begin Patch\n*** Update File: a.ts  \n@@\n-a\n+b\n*** End Patch", cwd),
    /空白/,
  );
  assert.throws(
    () => parseApplyPatchPlan("*** Update File: a.ts\n@@\n-a\n+b\n*** End Patch", cwd),
    /\*\*\* Begin Patch/,
  );
  assert.throws(
    () => parseApplyPatchPlan("*** Begin Patch\n*** Add File: a.ts\n+1", cwd),
    /\*\*\* End Patch/,
  );
  assert.throws(
    () => parseApplyPatchPlan("*** Begin Patch\n*** Add File: a\0b.ts\n+1\n*** End Patch", cwd),
    /非法|NUL|\\0/,
  );
  assert.throws(
    () => parseApplyPatchPlan("*** Begin Patch\n*** Move to: b.ts\n*** End Patch", cwd),
    /Move to/,
  );
});

test("formatApplyPatchError & truncateToolText: 保留原始 stderr、补齐非原子提示并截断超长文本", () => {
  const enErr = formatApplyPatchError("Failed to find expected lines in src/a.ts", 1);
  assert.ok(enErr.includes("Failed to find expected lines in src/a.ts"));
  assert.ok(enErr.includes("此前文件操作可能已生效"));

  const alreadyHasNotice = formatApplyPatchError(
    "apply_patch: Failed; 此前文件操作可能已生效",
    1,
  );
  assert.equal(alreadyHasNotice.split("此前文件操作可能已生效").length - 1, 1);

  const parsedOut = parseApplyPatchOutput("A new.ts\nM src/a.ts\nD old.ts\n");
  assert.deepEqual(parsedOut, [
    { status: "A", path: "new.ts" },
    { status: "M", path: "src/a.ts" },
    { status: "D", path: "old.ts" },
  ]);

  const huge = Array.from({ length: 2500 }, (_, i) => `line-${i}-${"x".repeat(40)}`).join("\n");
  const truncated = truncateToolText(huge);
  assert.ok(Buffer.byteLength(truncated, "utf8") <= 50 * 1024 + 256);
  assert.ok(truncated.split("\n").length <= 2005);
  assert.ok(truncated.includes("truncated"));
});

// ---- 1b. 纯 TS AST（结构化 content / chunks）与 engine.ts 四级回退匹配引擎 ----

function chunk(oldLines, newLines, extra = {}) {
  return { changeContext: undefined, oldLines, newLines, isEndOfFile: false, ...extra };
}

test("parseApplyPatchPlan: add 操作携带结构化 content（空 Add 为空串，非空按 \\n 连接并保留尾随换行）", () => {
  const cwd = "/repo/project";
  const plan = parseApplyPatchPlan(
    [
      "*** Begin Patch",
      "*** Add File: empty.txt",
      "*** Add File: note.md",
      "+# Title",
      "+",
      "+body",
      "*** Add File: eof.txt",
      "+x",
      "*** End of File",
      "*** End Patch",
    ].join("\n"),
    cwd,
  );
  assert.deepEqual(plan.operations, [
    { kind: "add", path: "empty.txt", content: "" },
    { kind: "add", path: "note.md", content: "# Title\n\nbody\n" },
    { kind: "add", path: "eof.txt", content: "x\n" },
  ]);
  assert.deepEqual(plan.mustNotExistOnDisk, [
    resolve(cwd, "empty.txt"),
    resolve(cwd, "note.md"),
    resolve(cwd, "eof.txt"),
  ]);
});

test("parseApplyPatchPlan: update 操作解析为 chunks（@@ 锚点 / 裸空行上下文 / 多 hunk / End of File），Move to 无 hunk 即纯重命名", () => {
  const cwd = "/repo/project";
  const plan = parseApplyPatchPlan(
    [
      "*** Begin Patch",
      "*** Update File: src/a.ts",
      "@@ function foo() {",
      "   int x = 1;",
      "-  int y = 1;",
      "+  int y = 2;",
      "@@",
      " return x + y;",
      "-}",
      "+  return x + y;",
      "+}",
      "*** End of File",
      "@@",
      " extra",
      "*** Update File: src/b.txt",
      "@@   ",
      " a",
      "",
      "-b",
      "+b2",
      " c",
      "@@ tail",
      "-old tail",
      "+new tail",
      "*** Update File: src/legacy.ts",
      "-a",
      "+b",
      " ctx",
      "*** Update File: src/rename.ts",
      "*** Move to: src/renamed.ts",
      "*** End Patch",
    ].join("\n"),
    cwd,
  );

  assert.deepEqual(plan.operations, [
    {
      kind: "update",
      path: "src/a.ts",
      chunks: [
        {
          changeContext: "function foo() {",
          oldLines: ["  int x = 1;", "  int y = 1;"],
          newLines: ["  int x = 1;", "  int y = 2;"],
          isEndOfFile: false,
        },
        {
          changeContext: undefined,
          oldLines: ["return x + y;", "}"],
          newLines: ["return x + y;", "  return x + y;", "}"],
          isEndOfFile: true,
        },
        {
          changeContext: undefined,
          oldLines: ["extra"],
          newLines: ["extra"],
          isEndOfFile: false,
        },
      ],
    },
    {
      kind: "update",
      path: "src/b.txt",
      chunks: [
        { changeContext: undefined, oldLines: ["a", "", "b", "c"], newLines: ["a", "", "b2", "c"], isEndOfFile: false },
        { changeContext: "tail", oldLines: ["old tail"], newLines: ["new tail"], isEndOfFile: false },
      ],
    },
    {
      kind: "update",
      path: "src/legacy.ts",
      chunks: [chunk(["a", "ctx"], ["b", "ctx"])],
    },
    { kind: "update", path: "src/rename.ts", moveTo: "src/renamed.ts", chunks: [] },
  ]);
  assert.deepEqual(plan.mustNotExistOnDisk, [resolve(cwd, "src/renamed.ts")]);

  // Update File 既无 Move to 也无任何 hunk：拒绝（避免产生无意义的 M 回执）
  assert.throws(
    () => parseApplyPatchPlan("*** Begin Patch\n*** Update File: src/none.ts\n*** End Patch", cwd),
    /未包含任何 hunk/,
  );
  // 纯 @@ 头（无内容行）不产生空 chunk
  const emptyHunk = parseApplyPatchPlan(
    "*** Begin Patch\n*** Update File: src/ok.ts\n@@\n@@\n-a\n+b\n*** End Patch",
    cwd,
  );
  assert.deepEqual(emptyHunk.operations[0].chunks, [chunk(["a"], ["b"])]);
});

test("normalizeUnicodePunctuation & seekSequence: 四级回退（exact → trimEnd → trim → Unicode 标点）、层级优先与 EOF 优先回退", () => {
  assert.equal(normalizeUnicodePunctuation("“it’s” — x"), '"it\'s" - x');
  assert.equal(normalizeUnicodePunctuation("a\u00A0b\u2003c"), "a b c");

  const lines = ["one", "  two  ", "three", "x"];
  assert.equal(seekSequence(lines, ["three"], 0, false), 2, "exact 级");
  assert.equal(seekSequence(lines, ["  two"], 0, false), 1, "trimEnd 级");
  assert.equal(seekSequence(lines, ["two"], 0, false), 1, "trim 级");
  assert.equal(seekSequence(lines, ["three"], 3, false), -1, "startIndex 之后不再匹配");
  assert.equal(seekSequence(lines, [], 2, false), 2, "空模式返回 startIndex");
  assert.equal(seekSequence(lines, ["one", "x"], 0, false), -1, "多行模式必须连续匹配");
  assert.equal(seekSequence(lines, ["one", "  two  "], 0, false), 0);
  assert.equal(seekSequence(["a", "b", "c"], ["a", "b", "c", "d"], 0, false), -1, "模式长于文件");
  // 精确匹配优先于更早位置的模糊匹配（层级优先，与 Codex seek_sequence 一致）
  assert.equal(seekSequence([" foo", "foo"], ["foo"], 0, false), 1);

  // Unicode 标点 / 不间断空格回退
  const unicode = ["say “hello” — ok", "x"];
  assert.equal(seekSequence(unicode, ['say "hello" - ok'], 0, false), 0);
  assert.equal(seekSequence(["a\u00A0b"], ["a b"], 0, false), 0);
  assert.equal(seekSequence(unicode, ["say hello ok"], 0, false), -1, "文本实质不同不得模糊命中");

  // eof=true：从 lines.length - pattern.length 起优先匹配文件尾，未命中再回退到 startIndex 全量扫描
  assert.equal(seekSequence(["a", "x", "a"], ["a"], 0, true), 2);
  assert.equal(seekSequence(["a", "x", "a"], ["a"], 0, false), 0);
  assert.equal(seekSequence(["a", "b", "c"], ["a", "b"], 0, true), 0, "EOF 起点未命中时回退到 startIndex");
});

test("applyUpdateChunks: 保留 CRLF/混合 EOL 主风格与无尾随换行，多 hunk 插入/删除/替换顺序不漂移", () => {
  assert.equal(applyUpdateChunks("a\r\nb\r\nc\r\n", [chunk(["b"], ["B"])], "f"), "a\r\nB\r\nc\r\n");
  assert.equal(applyUpdateChunks("a\r\nb\nc\r\n", [chunk(["c"], ["C"])], "f"), "a\r\nb\r\nC\r\n", "混合 EOL 以首次出现的风格为主");
  assert.equal(applyUpdateChunks("a\nb\nc", [chunk(["b"], ["B"])], "f"), "a\nB\nc", "无尾随换行保持不追加");
  assert.equal(applyUpdateChunks("a\nb\nc\n", [chunk(["a", "b", "c"], [])], "f"), "");
  assert.equal(applyUpdateChunks("", [chunk([], ["x"])], "f"), "x\n");
  assert.equal(applyUpdateChunks("a\nb\n", [], "f"), "a\nb\n", "无 hunk 原样返回");

  const base = ["l1", "l2", "l3", "l4", "l5", "l6"].join("\n") + "\n";
  assert.equal(
    applyUpdateChunks(
      base,
      [
        chunk(["l1"], ["l1", "l1a", "l1b"]),
        chunk(["l3", "l4"], ["l4"]),
        chunk(["l6"], ["l6", "end"], { isEndOfFile: true }),
      ],
      "f",
    ),
    ["l1", "l1a", "l1b", "l2", "l4", "l5", "l6", "end"].join("\n") + "\n",
  );
  // 连续两个无锚点纯插入 hunk 落在文件尾同一 start：保持 [first, second] 原顺序，不得反转
  assert.equal(
    applyUpdateChunks(base, [chunk([], ["first"]), chunk([], ["second"])], "f"),
    [..."l1 l2 l3 l4 l5 l6".split(" "), "first", "second"].join("\n") + "\n",
  );
});

test("applyUpdateChunks: @@ 上下文锚点消歧与纯插入定位、裸空行上下文、尾随空行容错及清晰的中文错误", () => {
  const dup = ["void f() {", "  return 1;", "}", "", "void g() {", "  return 1;", "}"].join("\n") + "\n";
  // 锚点把匹配起点推进到 void g() 之后，避免误改第一处同文本的 return
  assert.equal(
    applyUpdateChunks(dup, [chunk(["  return 1;"], ["  return 2;"], { changeContext: "void g() {" })], "dup.ts"),
    ["void f() {", "  return 1;", "}", "", "void g() {", "  return 2;", "}"].join("\n") + "\n",
  );
  assert.equal(
    applyUpdateChunks(dup, [chunk(["  return 1;"], ["  return 2;"])], "dup.ts"),
    ["void f() {", "  return 2;", "}", "", "void g() {", "  return 1;", "}"].join("\n") + "\n",
    "无锚点时按顺序命中第一处",
  );
  // 带锚点的纯插入 hunk 紧跟匹配行之后，而不是跳到文件尾
  assert.equal(
    applyUpdateChunks(dup, [chunk([], ["  // guard"], { changeContext: "void g() {" })], "dup.ts"),
    ["void f() {", "  return 1;", "}", "", "void g() {", "  // guard", "  return 1;", "}"].join("\n") + "\n",
  );
  // 无锚点的纯插入追加到文件尾
  assert.equal(applyUpdateChunks("a\n", [chunk([], ["z"])], "dup.ts"), "a\nz\n");

  // 裸空行作为空上下文行
  assert.equal(applyUpdateChunks("a\n\nb\n", [chunk(["a", "", "b"], ["a", "", "B"])], "f"), "a\n\nB\n");
  // 尾随空行容错：oldLines 末尾多出的 ""（补丁末尾裸空行）在文件无对应空行时剥离后重试
  assert.equal(applyUpdateChunks("x\ny\n", [chunk(["y", ""], ["Y", ""])], "f"), "x\nY\n");
  assert.equal(
    applyUpdateChunks("a\nend\n", [chunk(["end", ""], ["END", ""], { isEndOfFile: true })], "f"),
    "a\nEND\n",
  );

  assert.throws(
    () =>
      applyUpdateChunks(
        "a\nb\n",
        [{ changeContext: "missing-anchor", oldLines: [], newLines: ["x"], isEndOfFile: false }],
        "src/a.ts",
      ),
    /无法定位上下文锚点[\s\S]*src\/a\.ts[\s\S]*missing-anchor[\s\S]*请先 read 目标文件核对最新上下文行与缩进/,
  );
  assert.throws(
    () => applyUpdateChunks("a\nb\n", [chunk(["nope", "nada"], ["x"])], "src/a.ts"),
    /上下文不匹配[\s\S]*src\/a\.ts[\s\S]*-nope[\s\S]*-nada[\s\S]*请先 read 目标文件核对最新上下文行与缩进/,
  );
});

// ---- 2. runner.ts: realpath 锁键、软链防死锁与真实二进制集成 ----

test("withSortedFileMutationQueues: 字典序去重及软链同目标防自死锁/AB-BA 死锁", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "apply-patch-lock-")));
  try {
    const fileZ = join(dir, "z-real.ts");
    const fileM = join(dir, "m.ts");
    const linkA = join(dir, "a-link.ts");
    writeFileSync(fileZ, "z\n", "utf8");
    writeFileSync(fileM, "m\n", "utf8");
    symlinkSync(fileZ, linkA);

    // 1. 基础乱序去重
    const order1 = [];
    await withSortedFileMutationQueues(
      [join(dir, "b.ts"), join(dir, "a.ts"), join(dir, "b.ts")],
      async (p, fn) => {
        order1.push(p);
        return fn();
      },
      async () => "ok",
    );
    assert.deepEqual(order1, [join(dir, "a.ts"), join(dir, "b.ts")]);

    // 2. 同一次调用包含指向同一物理文件的软链和真路径：必须去重为单次加锁（防自死锁）
    const order2 = [];
    await withSortedFileMutationQueues(
      [linkA, fileZ],
      async (p, fn) => {
        order2.push(p);
        return fn();
      },
      async () => "ok",
    );
    assert.deepEqual(order2, [fileZ]);

    // 3. 并发调用 [a-link.ts, m.ts] 与 [m.ts, z-real.ts]：两者规范化后锁顺序必须一致（m.ts -> z-real.ts）
    const seq1 = [];
    const seq2 = [];
    await Promise.all([
      withSortedFileMutationQueues(
        [linkA, fileM],
        async (p, fn) => {
          seq1.push(p);
          return fn();
        },
        async () => "r1",
      ),
      withSortedFileMutationQueues(
        [fileM, fileZ],
        async (p, fn) => {
          seq2.push(p);
          return fn();
        },
        async () => "r2",
      ),
    ]);
    assert.deepEqual(seq1, [fileM, fileZ]);
    assert.deepEqual(seq2, [fileM, fileZ]);
    assert.equal(canonicalizeMutationLockKey(linkA).lockPath, fileZ);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("executeApplyPatch: 真实二进制一次完成 Add/Update/Move/Delete 并校验防覆盖与悬空软链", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "apply-patch-bin-")));
  try {
    writeFileSync(join(dir, "keep.txt"), "hello\nworld\n", "utf8");
    writeFileSync(join(dir, "to-move.txt"), "old line\n", "utf8");
    writeFileSync(join(dir, "to-delete.txt"), "bye\n", "utf8");
    writeFileSync(join(dir, "existing.txt"), "do not overwrite\n", "utf8");
    symlinkSync(join(dir, "nonexistent-target.txt"), join(dir, "dangling-link.txt"));

    assert.ok(existsSync(resolveApplyPatchBinary()));

    // 1. 正常多文件组合补丁
    const patch = [
      "*** Begin Patch",
      "*** Add File: sub/added.txt",
      "+new content",
      "*** Update File: keep.txt",
      "@@",
      " hello",
      "-world",
      "+pi",
      "*** Update File: to-move.txt",
      "*** Move to: moved/renamed.txt",
      "@@",
      "-old line",
      "+new line",
      "*** Delete File: to-delete.txt",
      "*** End Patch",
    ].join("\n");

    const res = await executeApplyPatch({ patch }, { cwd: dir });
    assert.equal(res.details.ok, true);
    assert.equal(readFileSync(join(dir, "sub/added.txt"), "utf8"), "new content\n");
    assert.equal(readFileSync(join(dir, "keep.txt"), "utf8"), "hello\npi\n");
    assert.equal(readFileSync(join(dir, "moved/renamed.txt"), "utf8"), "new line\n");
    assert.equal(existsSync(join(dir, "to-move.txt")), false);
    assert.equal(existsSync(join(dir, "to-delete.txt")), false);
    assert.ok(res.details.changedFiles.includes("sub/added.txt"));
    assert.ok(res.details.changedFiles.includes("keep.txt"));
    assert.ok(res.details.changedFiles.includes("moved/renamed.txt"));
    assert.ok(!res.details.changedFiles.includes("to-move.txt"));
    assert.ok(res.content[0].text.includes("moved/renamed.txt"));

    // 1.5 Update hunk 内裸空行作为空上下文行（与底层二进制语义对齐）
    writeFileSync(join(dir, "blank-ctx.txt"), "a\n\nc\n", "utf8");
    const blankRes = await executeApplyPatch(
      {
        patch: "*** Begin Patch\n*** Update File: blank-ctx.txt\n@@\n a\n\n+b2\n c\n*** End Patch",
      },
      { cwd: dir },
    );
    assert.equal(blankRes.details.ok, true);
    assert.equal(readFileSync(join(dir, "blank-ctx.txt"), "utf8"), "a\n\nb2\nc\n");

    // 2. Add File 禁止静默覆盖已存在文件
    await assert.rejects(
      () =>
        executeApplyPatch(
          { patch: "*** Begin Patch\n*** Add File: existing.txt\n+evil\n*** End Patch" },
          { cwd: dir },
        ),
      /已存在.*Update File/,
    );
    assert.equal(readFileSync(join(dir, "existing.txt"), "utf8"), "do not overwrite\n");

    // 3. Move to 禁止静默覆盖已存在文件
    await assert.rejects(
      () =>
        executeApplyPatch(
          {
            patch:
              "*** Begin Patch\n*** Update File: keep.txt\n*** Move to: existing.txt\n@@\n-pi\n+overwrite\n*** End Patch",
          },
          { cwd: dir },
        ),
      /已存在/,
    );
    assert.equal(readFileSync(join(dir, "existing.txt"), "utf8"), "do not overwrite\n");

    // 4. Add File 禁止覆盖悬空软链（lstatSync 捕获）
    await assert.rejects(
      () =>
        executeApplyPatch(
          { patch: "*** Begin Patch\n*** Add File: dangling-link.txt\n+via-link\n*** End Patch" },
          { cwd: dir },
        ),
      /已存在/,
    );
    assert.ok(lstatSync(join(dir, "dangling-link.txt")).isSymbolicLink());
    assert.equal(existsSync(join(dir, "nonexistent-target.txt")), false);

    // 5. 上下文不匹配：透传 stderr 并含部分生效提示
    await assert.rejects(
      () =>
        executeApplyPatch(
          {
            patch:
              "*** Begin Patch\n*** Update File: keep.txt\n@@\n-NON_EXISTENT_LINE\n+x\n*** End Patch",
          },
          { cwd: dir },
        ),
      /此前文件操作可能已生效/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("executeApplyPatch: AbortSignal 等待子进程 close 后才释放写锁，且安全处理 stdin EPIPE", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "apply-patch-abort-")));
  try {
    // 1. 预先 aborted 立即拒绝不触盘
    const preAborted = new AbortController();
    preAborted.abort();
    await assert.rejects(
      () =>
        executeApplyPatch(
          { patch: "*** Begin Patch\n*** Add File: never.txt\n+x\n*** End Patch" },
          { cwd: dir },
          undefined,
          preAborted.signal,
        ),
      /取消|abort/i,
    );
    assert.equal(existsSync(join(dir, "never.txt")), false);

    // 2. 运行中 abort：发送 SIGTERM，但写锁必须等到 child close 后才能释放
    let childClosed = false;
    let lockReleasedBeforeClose = false;
    const signalsSent = [];
    const controller = new AbortController();

    const fakeSpawn = () => {
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = (sig) => {
        signalsSent.push(sig);
        // 延迟 40ms 模拟子进程清理后才退出
        setTimeout(() => {
          childClosed = true;
          child.emit("close", null, sig);
        }, 40);
        return true;
      };
      return child;
    };

    const queueFn = async (_path, fn) => {
      try {
        return await fn();
      } finally {
        if (!childClosed) {
          lockReleasedBeforeClose = true;
        }
      }
    };

    const promise = executeApplyPatch(
      { patch: "*** Begin Patch\n*** Add File: slow.txt\n+x\n*** End Patch" },
      { cwd: dir },
      { binaryPath: resolveApplyPatchBinary(), withFileMutationQueue: queueFn, spawnProcess: fakeSpawn },
      controller.signal,
    );
    setTimeout(() => controller.abort(), 15);

    await assert.rejects(() => promise, /取消[\s\S]*此前文件操作可能已生效/);
    assert.deepEqual(signalsSent, ["SIGTERM"]);
    assert.equal(childClosed, true);
    assert.equal(lockReleasedBeforeClose, false, "子进程尚未 close 不得提前释放写锁");

    // 2.5 Abort 竞态：子进程已完成写入并 exit 0，仅在 close(0) 前收到 abort → 按成功返回并附提示
    const raceController = new AbortController();
    const exitZeroRaceSpawn = () => {
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => true;
      setTimeout(() => {
        child.stdout.end("A done.txt\n");
        child.stderr.end();
        child.emit("close", 0, null);
      }, 30);
      return child;
    };
    setTimeout(() => raceController.abort(), 10);
    const raceRes = await executeApplyPatch(
      { patch: "*** Begin Patch\n*** Add File: done.txt\n+ok\n*** End Patch" },
      { cwd: dir },
      { binaryPath: resolveApplyPatchBinary(), spawnProcess: exitZeroRaceSpawn },
      raceController.signal,
    );
    assert.equal(raceRes.details.ok, true);
    assert.ok(raceRes.content[0].text.includes("A done.txt"));
    assert.ok(raceRes.content[0].text.includes("已全部生效"));

    // 2.6 非兼容平台 ENOEXEC：给出清晰的 PI_APPLY_PATCH_BIN 提示
    const enoexecSpawn = () => {
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => true;
      queueMicrotask(() => {
        const err = new Error("spawn /bin/apply_patch ENOEXEC");
        err.code = "ENOEXEC";
        child.emit("error", err);
      });
      return child;
    };
    await assert.rejects(
      () =>
        executeApplyPatch(
          { patch: "*** Begin Patch\n*** Add File: x.txt\n+1\n*** End Patch" },
          { cwd: dir },
          { binaryPath: resolveApplyPatchBinary(), spawnProcess: enoexecSpawn },
        ),
      /PI_APPLY_PATCH_BIN/,
    );

    // 3. 子进程立即触发 stdin EPIPE + 非 0 退出：不产生未捕获异常，保留英文 stderr + 非原子提示
    const epipeSpawn = () => {
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => true;
      queueMicrotask(() => {
        const err = new Error("write EPIPE");
        err.code = "EPIPE";
        child.stdin.emit("error", err);
        child.stderr.end("Failed to find expected lines in demo.ts\n");
        child.stdout.end();
        child.emit("close", 1, null);
      });
      return child;
    };

    await assert.rejects(
      () =>
        executeApplyPatch(
          { patch: "*** Begin Patch\n*** Add File: epipe.txt\n+x\n*** End Patch" },
          { cwd: dir },
          { binaryPath: resolveApplyPatchBinary(), spawnProcess: epipeSpawn },
        ),
      /Failed to find expected lines in demo\.ts[\s\S]*此前文件操作可能已生效/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- 3. extension.ts 注册契约 & 真实 Pi 运行时加载 ----

test("createApplyPatchExtension: 注册完整 ToolDefinition（含 label/direct/语法骨架/可变 promptGuidelines）", () => {
  const registered = [];
  createApplyPatchExtension({ registerTool: (def) => registered.push(def) });
  assert.equal(registered.length, 1);
  const def = registered[0];
  assert.equal(def.name, APPLY_PATCH_TOOL_NAME);
  assert.equal(def.label, "apply_patch");
  assert.equal(def.exposure, "direct");
  assert.ok(APPLY_PATCH_DESCRIPTION.includes("*** Begin Patch"));
  assert.ok(APPLY_PATCH_DESCRIPTION.includes("*** Update File:"));
  assert.ok(Array.isArray(def.promptGuidelines));
  assert.notEqual(def.promptGuidelines, APPLY_PATCH_PROMPT_GUIDELINES);
  assert.ok(def.promptGuidelines.some((g) => g.includes("apply_patch") && g.includes("bash")));
  assert.equal(typeof def.execute, "function");
});

test("real Pi runtime: discoverAndLoadExtensions 在隔离目录加载 apply-patch.ts 并实证 withFileMutationQueue 互斥", async (t) => {
  const piPkgDir = resolveGlobalPiPackageDir();
  if (!piPkgDir) {
    t.skip("未找到全局 @earendil-works/pi-coding-agent 安装目录");
    return;
  }

  const { discoverAndLoadExtensions, withFileMutationQueue } = await import(
    pathToFileURL(join(piPkgDir, "dist", "index.js")).href
  );
  const isolatedDir = realpathSync(mkdtempSync(join(tmpdir(), "pi-apply-patch-real-")));
  try {
    const extPath = resolve(import.meta.dirname, "../pi/extensions/apply-patch/apply-patch.ts");
    const loaded = await discoverAndLoadExtensions([extPath], isolatedDir, isolatedDir);
    assert.deepEqual(loaded.errors, []);
    assert.equal(loaded.extensions.length, 1);

    const tool = loaded.extensions[0].tools.get("apply_patch");
    assert.ok(tool, "apply_patch 工具应已注册");
    assert.equal(tool.definition.label, "apply_patch");
    assert.equal(tool.definition.exposure, "direct");

    const target = join(isolatedDir, "shared.txt");
    writeFileSync(target, "line1\n", "utf8");

    // 实证互斥：先占住真实 withFileMutationQueue(target)，在持锁期间发起 tool.definition.execute，
    // 只有外层锁释放前把 line1 改为 line2，apply_patch 才能匹配到 line2 并成功。
    const events = [];
    const holder = withFileMutationQueue(target, async () => {
      events.push("holder:start");
      await new Promise((r) => setTimeout(r, 60));
      writeFileSync(target, "line2\n", "utf8");
      events.push("holder:done");
    });

    const patchPromise = tool.definition.execute(
      "tc-1",
      {
        patch: "*** Begin Patch\n*** Update File: shared.txt\n@@\n-line2\n+line3\n*** End Patch",
      },
      undefined,
      undefined,
      { cwd: isolatedDir },
    ).then((res) => {
      events.push("patch:done");
      return res;
    });

    const [, patchRes] = await Promise.all([holder, patchPromise]);
    assert.equal(patchRes.details.ok, true);
    assert.equal(readFileSync(target, "utf8"), "line3\n");
    assert.deepEqual(events, ["holder:start", "holder:done", "patch:done"]);
  } finally {
    rmSync(isolatedDir, { recursive: true, force: true });
  }
});
