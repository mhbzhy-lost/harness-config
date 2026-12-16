import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import {
  extractApplyPatchPaths,
  parseApplyPatchPlan,
  truncateToolText,
} from "../pi/extensions/apply-patch/patch.ts";
import { applyUpdateChunks, normalizeUnicodePunctuation, seekSequence } from "../pi/extensions/apply-patch/engine.ts";
import {
  canonicalizeMutationLockKey,
  executeApplyPatch,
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

test("truncateToolText: 按行数与 UTF-8 字节上限截断超长回执", () => {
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

// ---- 2. runner.ts: realpath 锁键、软链防死锁与纯 TS 两阶段应用 ----

function makeWorkspace() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-apply-patch-")));
  const write = (rel, content, mode) => {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
    if (mode !== undefined) chmodSync(abs, mode);
    return abs;
  };
  return { dir, write, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** 递归记录目录树（文件内容 / 目录 / 软链目标），用于断言零磁盘写入 */
function snapshotTree(root, rel = "") {
  const out = [];
  for (const entry of readdirSync(join(root, rel), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const childRel = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(`${childRel}/`);
      out.push(...snapshotTree(root, childRel));
    } else if (entry.isSymbolicLink()) {
      out.push(`${childRel} -> ${readlinkSync(join(root, childRel))}`);
    } else {
      out.push(`${childRel} = ${readFileSync(join(root, childRel), "utf8")}`);
    }
  }
  return out;
}

/**
 * 经 node:module#syncBuiltinESMExports 为 runner.ts 对 node:fs 的具名导入注入故障 / 探针。
 * node:test 在同一文件内串行执行用例，finally 中始终恢复。
 */
async function withFsFault(method, shouldFail, run) {
  const original = fs[method];
  fs[method] = function patchedFsMethod(...args) {
    if (shouldFail(args)) {
      const error = new Error(`${method} injected failure`);
      error.code = "EIO";
      throw error;
    }
    return original.apply(this, args);
  };
  syncBuiltinESMExports();
  try {
    return await run();
  } finally {
    fs[method] = original;
    syncBuiltinESMExports();
  }
}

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

test("executeApplyPatch: 多文件组合一次完成 Add/Update/Move/Delete（新子目录、裸空行上下文、无 hunk 纯重命名）", async (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  ws.write("src/a.ts", "const a = 1;\nconst keep = true;\nconst b = 2;\n");
  ws.write("src/move.txt", "x\n");
  ws.write("src/pure.txt", "p\n");
  ws.write("gone.txt", "bye\n");
  ws.write("blank.txt", "one\n\ntwo\n");

  const lockPaths = [];
  const queue = async (lockPath, fn) => {
    lockPaths.push(lockPath);
    return fn();
  };

  const patch = [
    "*** Begin Patch",
    "*** Update File: src/a.ts",
    "@@",
    " const a = 1;",
    "-const keep = true;",
    "+const keep = false;",
    "+const added = 3;",
    "*** Add File: lib/deep/new.ts",
    "+export const n = 1;",
    "+",
    "+export const m = n + 1;",
    "*** Update File: src/move.txt",
    "*** Move to: lib/moved.txt",
    "@@",
    "-x",
    "+y",
    "*** Update File: src/pure.txt",
    "*** Move to: src/pure-renamed.txt",
    "*** Delete File: gone.txt",
    "*** Update File: blank.txt",
    "@@",
    " one",
    "",
    "-two",
    "+TWO",
    "*** End Patch",
  ].join("\n");

  const res = await executeApplyPatch({ patch }, { cwd: ws.dir }, { withFileMutationQueue: queue });

  assert.equal(readFileSync(join(ws.dir, "src/a.ts"), "utf8"), "const a = 1;\nconst keep = false;\nconst added = 3;\nconst b = 2;\n");
  assert.equal(readFileSync(join(ws.dir, "lib/deep/new.ts"), "utf8"), "export const n = 1;\n\nexport const m = n + 1;\n");
  assert.equal(readFileSync(join(ws.dir, "lib/moved.txt"), "utf8"), "y\n");
  assert.equal(readFileSync(join(ws.dir, "src/pure-renamed.txt"), "utf8"), "p\n");
  assert.equal(readFileSync(join(ws.dir, "blank.txt"), "utf8"), "one\n\nTWO\n");
  for (const gone of ["src/move.txt", "src/pure.txt", "gone.txt"]) {
    assert.ok(!existsSync(join(ws.dir, gone)), `${gone} 应已被删除或移走`);
  }

  assert.deepEqual(res.details.changes, [
    { status: "M", path: "src/a.ts" },
    { status: "A", path: "lib/deep/new.ts" },
    { status: "R", path: "lib/moved.txt", from: "src/move.txt" },
    { status: "R", path: "src/pure-renamed.txt", from: "src/pure.txt" },
    { status: "D", path: "gone.txt" },
    { status: "M", path: "blank.txt" },
  ]);
  assert.deepEqual(res.details.changedFiles, [
    "src/a.ts",
    "lib/deep/new.ts",
    "lib/moved.txt",
    "src/pure-renamed.txt",
    "gone.txt",
    "blank.txt",
  ]);
  assert.equal(res.details.rawOutput, [
    "M src/a.ts",
    "A lib/deep/new.ts",
    "R src/move.txt -> lib/moved.txt",
    "R src/pure.txt -> src/pure-renamed.txt",
    "D gone.txt",
    "M blank.txt",
  ].join("\n"));
  assert.equal(res.content[0].text, res.details.rawOutput);

  // 锁键覆盖全部源/目标路径（含被移走的源路径），且按字典序逐层嵌套获取
  const expectedLocks = [
    "blank.txt",
    "gone.txt",
    "lib/deep/new.ts",
    "lib/moved.txt",
    "src/a.ts",
    "src/move.txt",
    "src/pure-renamed.txt",
    "src/pure.txt",
  ].map((rel) => join(ws.dir, rel));
  assert.deepEqual(lockPaths, expectedLocks);
  assert.equal(res.details.ok, true);
});

test("executeApplyPatch: Stage 1 任一校验失败时零磁盘写入（目录、文件、软链均保持原样）", async (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  ws.write("a.ts", "one\ntwo\n");
  ws.write("b.ts", "untouched\n");
  ws.write("keep/dir-file.txt", "x\n");
  const snapshot = () => snapshotTree(ws.dir);
  const run = (lines) => executeApplyPatch({ patch: lines.join("\n") }, { cwd: ws.dir });

  const before = snapshot();
  // 1) 同补丁内 Add 候选 + 第二个 Update 上下文不匹配 → 第一个 Add 也不得落盘
  await assert.rejects(
    () => run(["*** Begin Patch", "*** Add File: new/ok.ts", "+ok", "*** Update File: a.ts", "@@", "-NOT_THERE", "+x", "*** End Patch"]),
    /上下文不匹配[\s\S]*a\.ts[\s\S]*-NOT_THERE/,
  );
  assert.ok(!existsSync(join(ws.dir, "new")), "失败补丁不得创建新目录");
  assert.deepEqual(snapshot(), before);

  // 2) Add 命中已存在文件 / 目录 → 零写入，并引导改用 Update File
  await assert.rejects(
    () => run(["*** Begin Patch", "*** Add File: b.ts", "+x", "*** Add File: new2.txt", "+y", "*** End Patch"]),
    /已存在路径：b\.ts[\s\S]*Update File/,
  );
  await assert.rejects(() => run(["*** Begin Patch", "*** Add File: keep", "+x", "*** End Patch"]), /已存在路径：keep/);
  // 3) Delete / Update 指向目录
  await assert.rejects(() => run(["*** Begin Patch", "*** Delete File: keep", "*** End Patch"]), /拒绝删除目录[\s\S]*keep/);
  await assert.rejects(
    () => run(["*** Begin Patch", "*** Update File: keep", "@@", "-x", "+y", "*** End Patch"]),
    /拒绝修改目录[\s\S]*keep/,
  );
  // 4) 目标父路径是普通文件
  await assert.rejects(
    () => run(["*** Begin Patch", "*** Add File: a.ts/child.txt", "+x", "*** End Patch"]),
    /不是目录[\s\S]*a\.ts\/child\.txt/,
  );
  assert.deepEqual(snapshot(), before);

  // 5) Update 不存在文件 / 悬空软链 / 非 UTF-8 二进制；Add / Delete 命中悬空软链与缺失文件
  symlinkSync(join(ws.dir, "nowhere.txt"), join(ws.dir, "dangling.txt"));
  writeFileSync(join(ws.dir, "bin.dat"), Buffer.from([0xff, 0xfe, 0x00, 0x80]));
  const before2 = snapshot();
  await assert.rejects(
    () => run(["*** Begin Patch", "*** Update File: missing.ts", "@@", "-a", "+b", "*** End Patch"]),
    /找不到目标文件[\s\S]*missing\.ts/,
  );
  await assert.rejects(
    () => run(["*** Begin Patch", "*** Update File: dangling.txt", "@@", "-a", "+b", "*** End Patch"]),
    /悬空软链[\s\S]*dangling\.txt/,
  );
  await assert.rejects(
    () => run(["*** Begin Patch", "*** Update File: bin.dat", "@@", "-a", "+b", "*** End Patch"]),
    /非 UTF-8[\s\S]*bin\.dat/,
  );
  await assert.rejects(() => run(["*** Begin Patch", "*** Add File: dangling.txt", "+x", "*** End Patch"]), /已存在路径：dangling\.txt/);
  await assert.rejects(
    () => run(["*** Begin Patch", "*** Add File: bin.dat", "+x", "*** End Patch"]),
    /已存在路径：bin\.dat/,
  );
  await assert.rejects(
    () => run(["*** Begin Patch", "*** Delete File: missing.ts", "*** End Patch"]),
    /找不到待删除文件[\s\S]*missing\.ts/,
  );
  await assert.rejects(
    () => run(["*** Begin Patch", "*** Delete File: dangling.txt", "*** Delete File: dangling.txt", "*** End Patch"]),
    /找不到待删除文件[\s\S]*dangling\.txt/,
  );
  // 纯 Move to 已存在的目标 → 拒绝静默覆盖
  await assert.rejects(
    () => run(["*** Begin Patch", "*** Update File: a.ts", "*** Move to: b.ts", "*** End Patch"]),
    /已存在路径：b\.ts/,
  );
  assert.deepEqual(snapshot(), before2, "所有拒绝场景均不得改动目录树");
});

test("executeApplyPatch: 同补丁内链式依赖（Delete→Add 同路径、Move 后原路径再 Add、Move 到本补丁 Delete 腾出的路径）", async (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  ws.write("same.txt", "v1\n");
  ws.write("src/mv.txt", "m\n");
  ws.write("occupied.txt", "o\n");

  const res = await executeApplyPatch(
    {
      patch: [
        "*** Begin Patch",
        "*** Delete File: same.txt",
        "*** Add File: same.txt",
        "+v2",
        "*** Update File: same.txt",
        "@@",
        "-v2",
        "+v3",
        "*** Delete File: occupied.txt",
        "*** Update File: src/mv.txt",
        "*** Move to: occupied.txt",
        "*** Add File: src/mv.txt",
        "+re-added",
        "*** Update File: occupied.txt",
        "@@",
        "-m",
        "+m2",
        "*** End Patch",
      ].join("\n"),
    },
    { cwd: ws.dir },
  );

  assert.equal(readFileSync(join(ws.dir, "same.txt"), "utf8"), "v3\n");
  assert.equal(readFileSync(join(ws.dir, "occupied.txt"), "utf8"), "m2\n");
  assert.equal(readFileSync(join(ws.dir, "src/mv.txt"), "utf8"), "re-added\n");
  assert.deepEqual(res.details.changes, [
    { status: "D", path: "same.txt" },
    { status: "A", path: "same.txt" },
    { status: "M", path: "same.txt" },
    { status: "D", path: "occupied.txt" },
    { status: "R", path: "occupied.txt", from: "src/mv.txt" },
    { status: "A", path: "src/mv.txt" },
    { status: "M", path: "occupied.txt" },
  ]);
  assert.deepEqual(res.details.changedFiles, ["same.txt", "occupied.txt", "src/mv.txt"]);
});

test("executeApplyPatch: 端到端保留 CRLF/无尾随换行，并以四级回退容忍尾随空白、缩进与 Unicode 标点差异", async (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  ws.write("crlf.txt", "one\r\ntwo\r\n");
  ws.write("noeol.txt", "alpha\nbeta");
  ws.write("fuzzy.txt", 'const s = "it\'s";   \nconst dash = "a—b";\n   const spaced = 2;\nconst trail = 1;  \n');

  await executeApplyPatch(
    {
      patch: [
        "*** Begin Patch",
        "*** Update File: crlf.txt",
        "@@",
        "-two",
        "+TWO",
        "*** Update File: noeol.txt",
        "@@",
        " alpha",
        "-beta",
        "+BETA",
        "*** Update File: fuzzy.txt",
        "@@",
        "-const s = “it’s”;",
        "+const s = 1;",
        "@@",
        "-const dash = \"a-b\";",
        "+const dash = 2;",
        "@@",
        "-const spaced = 2;",
        "+const spaced = 3;",
        "@@",
        "-const trail = 1;",
        "+const trail = 4;",
        "*** End Patch",
      ].join("\n"),
    },
    { cwd: ws.dir },
  );

  assert.equal(readFileSync(join(ws.dir, "crlf.txt"), "utf8"), "one\r\nTWO\r\n");
  assert.equal(readFileSync(join(ws.dir, "noeol.txt"), "utf8"), "alpha\nBETA");
  // 模糊匹配只负责定位；替换行始终按补丁中 "+" 行原样写入（与 Codex 一致），因此缩进/尾随空白以补丁为准
  assert.equal(
    readFileSync(join(ws.dir, "fuzzy.txt"), "utf8"),
    'const s = 1;\nconst dash = 2;\nconst spaced = 3;\nconst trail = 4;\n',
  );

  // 无锚点纯插入追加到文件尾（仍不补尾随换行）；带锚点纯插入紧跟锚点行
  await executeApplyPatch(
    {
      patch: [
        "*** Begin Patch",
        "*** Update File: noeol.txt",
        "@@",
        "+gamma",
        "*** Update File: crlf.txt",
        "@@ one",
        "+ONE-POINT-FIVE",
        "*** End Patch",
      ].join("\n"),
    },
    { cwd: ws.dir },
  );
  assert.equal(readFileSync(join(ws.dir, "noeol.txt"), "utf8"), "alpha\nBETA\ngamma");
  assert.equal(readFileSync(join(ws.dir, "crlf.txt"), "utf8"), "one\r\nONE-POINT-FIVE\r\nTWO\r\n");

  // 上下文确实不匹配时给出含路径、期望行与纠偏建议的中文错误，且不写入
  const before = readFileSync(join(ws.dir, "noeol.txt"), "utf8");
  await assert.rejects(
    () =>
      executeApplyPatch(
        { patch: "*** Begin Patch\n*** Update File: noeol.txt\n@@\n-nope\n+x\n*** End Patch" },
        { cwd: ws.dir },
      ),
    (err) => {
      assert.match(err.message, /上下文不匹配[\s\S]*noeol\.txt[\s\S]*-nope[\s\S]*请先 read 目标文件核对最新上下文行与缩进/);
      assert.doesNotMatch(err.message, /可能已生效/);
      return true;
    },
  );
  assert.equal(readFileSync(join(ws.dir, "noeol.txt"), "utf8"), before);
});

test("executeApplyPatch: 软链父目录别名、有效软链写入、仅大小写重命名与可执行位保留，拒绝静默覆盖别名目标", async (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  mkdirSync(join(ws.dir, "real-dir"));
  symlinkSync(join(ws.dir, "real-dir"), join(ws.dir, "dir-link"));
  ws.write("real-dir/target.txt", "content\n");
  ws.write("real-dir/existing.txt", "exists\n");
  const run = (lines) => executeApplyPatch({ patch: lines.join("\n") }, { cwd: ws.dir });

  // 同补丁经软链父目录别名与真实路径重复 Add 同一文件 → 干净拒绝且零写入
  await assert.rejects(
    () => run(["*** Begin Patch", "*** Add File: dir-link/new.txt", "+a", "*** Add File: real-dir/new.txt", "+b", "*** End Patch"]),
    /同补丁路径冲突[\s\S]*new\.txt/,
  );
  assert.ok(!existsSync(join(ws.dir, "real-dir/new.txt")));

  // Add 命中已存在文件的别名路径 → 拒绝静默覆盖
  await assert.rejects(
    () => run(["*** Begin Patch", "*** Add File: dir-link/existing.txt", "+x", "*** End Patch"]),
    /已存在路径：dir-link\/existing\.txt/,
  );
  assert.equal(readFileSync(join(ws.dir, "real-dir/existing.txt"), "utf8"), "exists\n");

  // 经软链父目录 Update 真实文件 → 写入真实目录，回执保留补丁中的路径写法
  const res = await run(["*** Begin Patch", "*** Update File: dir-link/target.txt", "@@", "-content", "+CONTENT", "*** End Patch"]);
  assert.equal(readFileSync(join(ws.dir, "real-dir/target.txt"), "utf8"), "CONTENT\n");
  assert.deepEqual(res.details.changes, [{ status: "M", path: "dir-link/target.txt" }]);

  // 文件级有效软链原地 Update：写入目标文件、保留目标 mode，且不通过软链路径 chmod
  const realSh = ws.write("real.sh", "#!/bin/sh\necho hi\n", 0o755);
  symlinkSync(realSh, join(ws.dir, "link.sh"));
  const chmodTargets = [];
  await withFsFault(
    "chmodSync",
    (args) => {
      chmodTargets.push(args[0]);
      return false;
    },
    () => run(["*** Begin Patch", "*** Update File: link.sh", "@@", "-echo hi", "+echo hello", "*** End Patch"]),
  );
  assert.ok(lstatSync(join(ws.dir, "link.sh")).isSymbolicLink(), "软链本身应保留");
  assert.equal(readFileSync(realSh, "utf8"), "#!/bin/sh\necho hello\n");
  assert.equal(statSync(realSh).mode & 0o777, 0o755, "目标文件 mode 保留");
  assert.ok(!chmodTargets.includes(join(ws.dir, "link.sh")), "不得通过软链路径 chmod");

  // 原地 Update 保留可执行位；moveWrite 继承源文件 mode，且只移走源文件本身（不触碰指向它的软链）
  ws.write("tool.sh", "run\n", 0o755);
  await run([
    "*** Begin Patch",
    "*** Update File: tool.sh",
    "@@",
    "-run",
    "+RUN",
    "*** Update File: real.sh",
    "*** Move to: moved.sh",
    "@@",
    "-echo hello",
    "+echo moved",
    "*** End Patch",
  ]);
  assert.equal(statSync(join(ws.dir, "tool.sh")).mode & 0o777, 0o755);
  assert.equal(statSync(join(ws.dir, "moved.sh")).mode & 0o777, 0o755, "moveWrite 应继承源文件 mode");
  assert.equal(readFileSync(join(ws.dir, "moved.sh"), "utf8"), "#!/bin/sh\necho moved\n");
  assert.ok(!existsSync(realSh));
  assert.ok(lstatSync(join(ws.dir, "link.sh")).isSymbolicLink(), "指向已移走文件的软链不应被 unlink");
  assert.ok(!existsSync(join(ws.dir, "link.sh")), "link.sh 现为悬空软链");

  // 仅大小写重命名：大小写不敏感 FS 上 rename 改名后写入且不得误删新文件；
  // 大小写敏感 FS 上同名不同大小写的硬链是两个真实条目，不得被误判为同一文件而静默覆盖
  const probe = join(ws.dir, "case-probe");
  mkdirSync(probe);
  writeFileSync(join(probe, "case.txt"), "x");
  const caseInsensitive = existsSync(join(probe, "CASE.TXT"));
  const casePatch = ["*** Begin Patch", "*** Update File: foo.txt", "*** Move to: Foo.txt", "@@", "-hello", "+Hello", "*** End Patch"];
  if (caseInsensitive) {
    ws.write("foo.txt", "hello\n");
    const renamed = await run(casePatch);
    assert.deepEqual(
      readdirSync(ws.dir).filter((name) => name.toLowerCase() === "foo.txt"),
      ["Foo.txt"],
      "目录中应只剩改名后的条目",
    );
    assert.equal(readFileSync(join(ws.dir, "Foo.txt"), "utf8"), "Hello\n");
    assert.deepEqual(renamed.details.changes, [{ status: "R", path: "Foo.txt", from: "foo.txt" }]);
  } else {
    ws.write("foo.txt", "hello\n");
    linkSync(join(ws.dir, "foo.txt"), join(ws.dir, "Foo.txt"));
    await assert.rejects(() => run(casePatch), /已存在路径：Foo\.txt/);
    assert.equal(readFileSync(join(ws.dir, "foo.txt"), "utf8"), "hello\n");
    assert.equal(readFileSync(join(ws.dir, "Foo.txt"), "utf8"), "hello\n");
  }
});

test("executeApplyPatch: Stage 2 中途 I/O 失败（含首个动作写到一半）返回部分写入告警，Stage 1 失败不附带告警", async (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  ws.write("src.txt", "s\n");
  ws.write("keep.txt", "k\n");
  const run = (lines) => executeApplyPatch({ patch: lines.join("\n") }, { cwd: ws.dir });
  const capture = async (fn) => {
    try {
      await fn();
      return null;
    } catch (error) {
      return error;
    }
  };

  // unlink 失败：dst 已写入、src 尚未删除 —— 磁盘已被触碰，必须如实报告部分写入
  const dst = join(ws.dir, "dst.txt");
  const err1 = await withFsFault(
    "unlinkSync",
    (args) => args[0] === join(ws.dir, "src.txt"),
    () => capture(() => run(["*** Begin Patch", "*** Update File: src.txt", "*** Move to: dst.txt", "*** End Patch"])),
  );
  assert.ok(err1 instanceof Error, "应抛错");
  assert.match(err1.message, /可能已生效[\s\S]*非原子/);
  assert.match(err1.message, /EIO[\s\S]*unlinkSync injected failure/);
  assert.equal(readFileSync(dst, "utf8"), "s\n", "dst 已落盘（部分写入如实可见）");
  assert.ok(existsSync(join(ws.dir, "src.txt")), "unlink 失败时 src 仍在");

  // chmod 失败：首个动作的 write 已完成 —— diskTouched 在首个成功的写调用后立即置位
  const err2 = await withFsFault(
    "chmodSync",
    () => true,
    () => capture(() => run(["*** Begin Patch", "*** Update File: src.txt", "@@", "-s", "+S", "*** End Patch"])),
  );
  assert.ok(err2 instanceof Error, "应抛错");
  assert.match(err2.message, /可能已生效[\s\S]*非原子/);
  assert.equal(readFileSync(join(ws.dir, "src.txt"), "utf8"), "S\n");
  assert.equal(readFileSync(join(ws.dir, "keep.txt"), "utf8"), "k\n", "后续动作不再执行");

  // Stage 1（尚未写盘）失败：不附带部分写入告警
  const err3 = await capture(() =>
    run(["*** Begin Patch", "*** Add File: fresh.txt", "+f", "*** Update File: src.txt", "@@", "-NOPE", "+x", "*** End Patch"]),
  );
  assert.ok(err3 instanceof Error);
  assert.doesNotMatch(err3.message, /可能已生效/);
  assert.ok(!existsSync(join(ws.dir, "fresh.txt")));
});

test("executeApplyPatch: 预先 abort 不触碰磁盘且不申请锁；等待锁期间 abort 在写入前拒绝", async (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  ws.write("a.txt", "a\n");
  const patch = "*** Begin Patch\n*** Add File: x.txt\n+x\n*** End Patch";

  const preAborted = new AbortController();
  preAborted.abort();
  let queueCalls = 0;
  const queue = async (_lockPath, fn) => {
    queueCalls += 1;
    return fn();
  };
  await assert.rejects(
    () => executeApplyPatch({ patch }, { cwd: ws.dir }, { withFileMutationQueue: queue }, preAborted.signal),
    /已取消/,
  );
  assert.equal(queueCalls, 0, "预先 abort 不应申请文件锁");
  assert.ok(!existsSync(join(ws.dir, "x.txt")));

  const duringLock = new AbortController();
  const abortingQueue = async (_lockPath, fn) => {
    duringLock.abort();
    return fn();
  };
  await assert.rejects(
    () => executeApplyPatch({ patch }, { cwd: ws.dir }, { withFileMutationQueue: abortingQueue }, duringLock.signal),
    /已取消/,
  );
  assert.ok(!existsSync(join(ws.dir, "x.txt")), "锁内写入前 abort 不得落盘");
  assert.equal(readFileSync(join(ws.dir, "a.txt"), "utf8"), "a\n");
});

test("canonicalizeMutationLockKey & executeApplyPatch: 不存在路径回退最深已存在祖先、归一化软链父目录；无锁函数时直接执行", async (t) => {
  const ws = makeWorkspace();
  t.after(() => ws.cleanup());
  mkdirSync(join(ws.dir, "real-dir"));
  symlinkSync(join(ws.dir, "real-dir"), join(ws.dir, "dir-link"));

  const viaLink = canonicalizeMutationLockKey(join(ws.dir, "dir-link", "new.txt"));
  const viaReal = canonicalizeMutationLockKey(join(ws.dir, "real-dir", "new.txt"));
  assert.equal(viaLink.lockPath, join(ws.dir, "real-dir", "new.txt"), "软链父目录别名应归一化到真实目录");
  assert.equal(viaLink.sortKey, viaReal.sortKey);
  assert.equal(
    canonicalizeMutationLockKey(join(ws.dir, "real-dir", "a", "b", "c.txt")).lockPath,
    join(ws.dir, "real-dir", "a", "b", "c.txt"),
    "多级不存在路径只回退到最深已存在祖先",
  );
  assert.equal(canonicalizeMutationLockKey("X:\\Dir\\File.txt", "win32").sortKey, canonicalizeMutationLockKey("X:\\Dir\\File.txt", "win32").lockPath.toLowerCase());

  const res = await executeApplyPatch(
    { patch: "*** Begin Patch\n*** Add File: direct.txt\n+ok\n*** End Patch" },
    { cwd: ws.dir },
  );
  assert.equal(res.details.ok, true);
  assert.equal(readFileSync(join(ws.dir, "direct.txt"), "utf8"), "ok\n");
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

    // 纯 TS 引擎在 Pi 加载器下同样完成新增文件（engine.ts 经类型剥离正常加载，不依赖任何二进制）
    const addRes = await tool.definition.execute(
      "tc-2",
      { patch: "*** Begin Patch\n*** Add File: added.txt\n+hello\n*** End Patch" },
      undefined,
      undefined,
      { cwd: isolatedDir },
    );
    assert.equal(readFileSync(join(isolatedDir, "added.txt"), "utf8"), "hello\n");
    assert.deepEqual(addRes.details.changes, [{ status: "A", path: "added.txt" }]);
  } finally {
    rmSync(isolatedDir, { recursive: true, force: true });
  }
});

// ---- 4. 验收审查回归测试：EOF 容错、APFS 大小写虚拟别名、软链与实体共享虚拟状态 ----

test("applyUpdateChunks: EOF 尾随空行容错不得误删 hunk 末尾非空新增行", () => {
  const out = applyUpdateChunks(
    "foo\n",
    [{ oldLines: ["foo", ""], newLines: ["bar", "", "added"], isEndOfFile: true }],
    "demo.txt",
  );
  assert.equal(out, "bar\n\nadded\n");

  // 对照：old/new 同以空行结尾时仍同步裁掉尾空行，不凭空多出一行空行
  const trimmed = applyUpdateChunks(
    "foo\n",
    [{ oldLines: ["foo", ""], newLines: ["bar", ""], isEndOfFile: true }],
    "demo.txt",
  );
  assert.equal(trimmed, "bar\n");
});

test("executeApplyPatch: 大小写不敏感 FS 下双 Add 大小写别名零写入拒绝，Add 后仅大小写重命名保留最终文件", async (t) => {
  const ws = makeWorkspace();
  try {
    writeFileSync(join(ws.dir, "probe.txt"), "p\n", "utf8");
    const caseInsensitive = existsSync(join(ws.dir, "PROBE.TXT"));
    rmSync(join(ws.dir, "probe.txt"));
    if (!caseInsensitive) {
      t.skip("当前文件系统大小写敏感，跳过大小写不敏感别名回归");
      return;
    }

    // 1. 同补丁 Add foo.txt + Add FOO.TXT 必须零写入拒绝
    await assert.rejects(
      () =>
        executeApplyPatch(
          {
            patch: [
              "*** Begin Patch",
              "*** Add File: foo.txt",
              "+first",
              "*** Add File: FOO.TXT",
              "+second",
              "*** End Patch",
            ].join("\n"),
          },
          { cwd: ws.dir },
        ),
      /冲突|已存在/,
    );
    assert.deepEqual(readdirSync(ws.dir), []);

    // 2. 同补丁 Add foo.txt 后 Update + Move to FOO.TXT 不得把新文件删掉，且最终文件名与内容正确
    const res = await executeApplyPatch(
      {
        patch: [
          "*** Begin Patch",
          "*** Add File: foo.txt",
          "+a",
          "*** Update File: foo.txt",
          "*** Move to: FOO.TXT",
          "@@",
          "-a",
          "+b",
          "*** End Patch",
        ].join("\n"),
      },
      { cwd: ws.dir },
    );
    assert.equal(res.details.ok, true);
    assert.deepEqual(readdirSync(ws.dir), ["FOO.TXT"]);
    assert.equal(readFileSync(join(ws.dir, "FOO.TXT"), "utf8"), "b\n");
  } finally {
    ws.cleanup();
  }
});

test("executeApplyPatch: 文件级软链与实体目标共享虚拟内容快照，Delete/Move 目标后拒绝经软链复活", async () => {
  const ws = makeWorkspace();
  try {
    writeFileSync(join(ws.dir, "real.txt"), "a\nb\n", "utf8");
    symlinkSync(join(ws.dir, "real.txt"), join(ws.dir, "link.txt"));

    // 1. 先经 link 改 a->A，再经 real 改 b->B：两者修改叠加，不互相覆盖
    const combo = await executeApplyPatch(
      {
        patch: [
          "*** Begin Patch",
          "*** Update File: link.txt",
          "@@",
          "-a",
          "+A",
          " b",
          "*** Update File: real.txt",
          "@@",
          " A",
          "-b",
          "+B",
          "*** End Patch",
        ].join("\n"),
      },
      { cwd: ws.dir },
    );
    assert.equal(combo.details.ok, true);
    assert.equal(readFileSync(join(ws.dir, "real.txt"), "utf8"), "A\nB\n");
    assert.ok(lstatSync(join(ws.dir, "link.txt")).isSymbolicLink());

    // 2. 先 real 改 A->A2，再经 link 按旧值 A 改：必须因共享最新虚拟快照而上下文不匹配并零写入拒绝
    await assert.rejects(
      () =>
        executeApplyPatch(
          {
            patch: [
              "*** Begin Patch",
              "*** Update File: real.txt",
              "@@",
              "-A",
              "+A2",
              "*** Update File: link.txt",
              "@@",
              "-A",
              "+STALE",
              "*** End Patch",
            ].join("\n"),
          },
          { cwd: ws.dir },
        ),
      /上下文不匹配/,
    );
    assert.equal(readFileSync(join(ws.dir, "real.txt"), "utf8"), "A\nB\n");

    // 3. 先 Move real.txt -> moved.txt，再 Update link.txt：拒绝复活已移走目标且零写入
    await assert.rejects(
      () =>
        executeApplyPatch(
          {
            patch: [
              "*** Begin Patch",
              "*** Update File: real.txt",
              "*** Move to: moved.txt",
              "@@",
              "-A",
              "+M",
              "*** Update File: link.txt",
              "@@",
              "-A",
              "+ZOMBIE",
              "*** End Patch",
            ].join("\n"),
          },
          { cwd: ws.dir },
        ),
      /已在本补丁前置步骤中被删除或移走/,
    );
    assert.equal(existsSync(join(ws.dir, "moved.txt")), false);
    assert.equal(readFileSync(join(ws.dir, "real.txt"), "utf8"), "A\nB\n");

    // 4. 先 Delete real.txt，再 Update link.txt：拒绝复活已删目标且零写入
    await assert.rejects(
      () =>
        executeApplyPatch(
          {
            patch: [
              "*** Begin Patch",
              "*** Delete File: real.txt",
              "*** Update File: link.txt",
              "@@",
              "-A",
              "+ZOMBIE",
              "*** End Patch",
            ].join("\n"),
          },
          { cwd: ws.dir },
        ),
      /已在本补丁前置步骤中被删除或移走/,
    );
    assert.equal(readFileSync(join(ws.dir, "real.txt"), "utf8"), "A\nB\n");

    // 5. 单独 Delete link.txt 不影响 real.txt，随后仍可 Update real.txt
    const delLink = await executeApplyPatch(
      {
        patch: [
          "*** Begin Patch",
          "*** Delete File: link.txt",
          "*** Update File: real.txt",
          "@@",
          "-B",
          "+B2",
          "*** End Patch",
        ].join("\n"),
      },
      { cwd: ws.dir },
    );
    assert.equal(delLink.details.ok, true);
    assert.equal(lstatSync(join(ws.dir, "link.txt"), { throwIfNoEntry: false }), undefined);
    assert.equal(readFileSync(join(ws.dir, "real.txt"), "utf8"), "A\nB2\n");
  } finally {
    ws.cleanup();
  }
});
