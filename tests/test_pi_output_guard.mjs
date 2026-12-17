import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DEFAULT_MAX_CHARS, HINT_RESERVE_CHARS, guardToolResult, resolveMaxChars } from "../pi/extensions/output-guard/guard.ts";
import outputGuard, { createOutputGuardExtension } from "../pi/extensions/output-guard/output-guard.ts";

const TRANSIENT_TOOLS = ["codemode", "bash", "bash_async", "mcp__deepseek_search__web_search"];

function tempRoot() {
  return realpathSync(mkdtempSync(join(tmpdir(), "pi-output-guard-")));
}

/** 生成 `count` 行、每行 `width` 字符的多行文本（行首 `L0001 ` 序号便于断言头尾）。 */
function makeLines(count, width = 60) {
  return Array.from({ length: count }, (_, i) => `L${String(i + 1).padStart(4, "0")} ${"x".repeat(width - 6)}`).join("\n");
}

function makeEvent(toolName, text, extra = {}) {
  return { type: "tool_result", toolCallId: "call-1", toolName, input: {}, content: [{ type: "text", text }], isError: false, ...extra };
}

function hintOf(text) {
  return text.slice(text.lastIndexOf("\n[output-guard 已截断") + 1);
}

function lineNo(line) {
  const m = /^L(\d{4}) /.exec(line);
  return m ? Number(m[1]) : undefined;
}

test("output-guard: 小输出（≤ maxChars）零开销放行，返回 undefined 且不触碰任何字段", () => {
  const root = tempRoot();
  try {
    const spillDir = join(root, "spill");
    const small = makeEvent("bash", "x".repeat(500), { details: { a: 1 }, structuredContent: { big: true } });
    assert.equal(guardToolResult(small, { maxChars: 2000, spillDir }), undefined);
    assert.equal(guardToolResult(makeEvent("bash", "x".repeat(2000)), { maxChars: 2000, spillDir }), undefined, "恰好等于阈值应放行");
    assert.equal(guardToolResult(makeEvent("bash", "a".repeat(1200) + "\n" + "b".repeat(700)), { maxChars: 2000, spillDir }), undefined, "多 text 块合并统计");
    assert.equal(guardToolResult(makeEvent("bash", undefined, { content: undefined }), { maxChars: 2000, spillDir }), undefined);
    assert.equal(guardToolResult(makeEvent("bash", undefined, { content: [] }), { maxChars: 2000, spillDir }), undefined);
    assert.equal(guardToolResult(makeEvent("bash", undefined, { content: [{ type: "image", data: "AAAA", mimeType: "image/png" }] }), { maxChars: 2000, spillDir }), undefined);
    assert.equal(existsSync(spillDir), false, "放行时不应创建落盘目录");
    assert.equal(small.content[0].text.length, 500);
    assert.deepEqual(small.details, { a: 1 });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("output-guard: codemode 内嵌套子调用（parentToolCallId 非空）放行完整结果给 JS 脚本", () => {
  const root = tempRoot();
  try {
    const spillDir = join(root, "spill");
    const huge = makeEvent("read", makeLines(600), { parentToolCallId: "call-parent", input: { path: "/tmp/x.ts" } });
    assert.equal(guardToolResult(huge, { spillDir }), undefined);
    assert.equal(huge.content[0].text.length, 60 * 600 + 599, "嵌套 read 结果不得被截断");
    assert.equal(existsSync(spillDir), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

for (const toolName of TRANSIENT_TOOLS) {
  test(`output-guard: ${toolName} 超阈时头尾截断 + 完整落盘（0o600）+ 总长严格 < 12000`, () => {
    const root = tempRoot();
    try {
      const spillDir = join(root, "spill");
      const text = makeLines(300);
      const originalChars = text.length;
      const ev = makeEvent(toolName, text, { details: { foo: 1 }, structuredContent: { blob: "y".repeat(20_000) } });
      const patch = guardToolResult(ev, { spillDir });
      assert.ok(patch, "超阈必须返回 patch");

      const out = patch.content[0].text;
      assert.equal(patch.content.length, 1, "仅保留一个合并后的 text 块");
      assert.ok(out.length <= DEFAULT_MAX_CHARS + HINT_RESERVE_CHARS, `截断后总长 ${out.length} 应 ≤ maxChars + 600`);
      assert.ok(out.length < 12_000, `截断后总长 ${out.length} 应低于大输出红线`);

      // 头尾均保留：头从第 1 行开始，尾以最后一行结束，中间存在省略标记
      assert.ok(out.startsWith("L0001 "), "头部应保留首行");
      const hint = hintOf(out);
      const body = out.slice(0, out.length - hint.length - 2);
      const markerIndex = body.indexOf("[output-guard 已省略 ");
      assert.ok(markerIndex > 0, "中间应插入省略标记");
      const headLines = body.slice(0, markerIndex).replace(/\n$/, "").split("\n");
      const tailLines = body.slice(markerIndex).split("\n").slice(1);
      assert.equal(lineNo(headLines[0]), 1);
      assert.ok(lineNo(tailLines[0]) > lineNo(headLines.at(-1)), "尾部行号应大于头部末行号");
      assert.equal(lineNo(tailLines.at(-1)), 300, "尾部应保留最后一行");
      assert.ok(headLines.join("\n").length >= 6000, "头部应占预算约 65%");
      assert.ok(tailLines.join("\n").length >= 2400, "尾部应占预算约 25%");

      // 尾部提示
      const spillPath = join(spillDir, `${toolName}-call-1.txt`);
      assert.equal(hint, `[output-guard 已截断：原输出 ${originalChars} 字符 / 300 行；完整内容已保存至 ${spillPath}，可用 read(path, offset, limit) 或 rg 按需查阅]`);

      // 落盘：文件存在、内容完整等于原文、权限受限
      assert.ok(existsSync(spillPath), `应写入落盘文件 ${spillPath}`);
      assert.equal(readFileSync(spillPath, "utf8"), text, "落盘内容应完整等于原文");
      assert.equal(statSync(spillPath).mode & 0o777, 0o600, "落盘文件权限应为 0o600");
      assert.equal(statSync(spillDir).mode & 0o777, 0o700, "落盘目录权限应为 0o700");

      // details 合并 + 元数据
      const meta = patch.details.outputGuard;
      assert.equal(patch.details.foo, 1);
      assert.equal(meta.truncated, true);
      assert.equal(meta.originalChars, originalChars);
      assert.equal(meta.originalLines, 300);
      assert.ok(meta.keptChars <= DEFAULT_MAX_CHARS, "keptChars 不应超过 maxChars");
      assert.equal(meta.spillPath, spillPath);

      // 不返回 structuredContent（防止原大体积结构化副本绕过截断）
      assert.equal("structuredContent" in patch, false);
      assert.equal(patch.isError, false);
      assert.equal(ev.content[0].text, text, "不得修改原事件 content");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("output-guard: 单行超长压缩 JSON 按字符硬切，头尾仍保留", () => {
  const root = tempRoot();
  try {
    const spillDir = join(root, "spill");
    const text = `{"k":"${"x".repeat(20_000)}"}`;
    const patch = guardToolResult(makeEvent("codemode", text), { spillDir });
    assert.ok(patch);
    const out = patch.content[0].text;
    assert.ok(out.length <= DEFAULT_MAX_CHARS + HINT_RESERVE_CHARS);
    assert.ok(out.startsWith(text.slice(0, 6_000)), "头部应按字符保留前缀");
    assert.ok(out.includes(text.slice(-2_000)), "尾部应按字符保留后缀");
    assert.ok(out.includes("[output-guard 已省略 "), "中间应插入省略标记");
    assert.equal(patch.details.outputGuard.originalLines, 1);
    assert.equal(readFileSync(patch.details.outputGuard.spillPath, "utf8"), text);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("output-guard: read 超阈时不写冗余落盘文件，保留完整行头部并给出精确 offset 分段建议", () => {
  const root = tempRoot();
  try {
    const spillDir = join(root, "spill");
    const text = makeLines(300);
    const patch = guardToolResult(makeEvent("read", text, { input: { path: join(root, "src/big.ts") } }), { spillDir });
    assert.ok(patch);
    const out = patch.content[0].text;
    assert.ok(out.length <= DEFAULT_MAX_CHARS + HINT_RESERVE_CHARS);
    assert.ok(out.length < 12_000);
    assert.equal(existsSync(spillDir), false, "read 源文件已在磁盘，不应落盘");

    const hint = hintOf(out);
    const head = out.slice(0, out.length - hint.length - 2);
    const headLines = head.split("\n");
    assert.ok(headLines.every((l) => /^L\d{4} /.test(l)), "read 头部应按完整行切分");
    assert.equal(lineNo(headLines[0]), 1);
    assert.equal(headLines.length, 163, "按预算应展示 163 行完整行");
    assert.equal(
      hint,
      `[output-guard 已截断 read 输出：原输出 ${text.length} 字符 / 300 行，本次展示前 163 行（offset 1–163）；源文件已在磁盘，请用 read(path, offset=164, limit=163) 或 rg 按需分段读取]`,
    );
    const meta = patch.details.outputGuard;
    assert.equal(meta.truncated, true);
    assert.equal(meta.originalChars, text.length);
    assert.equal(meta.originalLines, 300);
    assert.equal("spillPath" in meta, false);

    // input.offset 为正整数时基于起始行推算下一行 offset
    const patch2 = guardToolResult(makeEvent("read", text, { input: { path: "/tmp/x.ts", offset: 120 } }), { spillDir });
    assert.ok(patch2);
    assert.ok(hintOf(patch2.content[0].text).includes("本次展示前 163 行（offset 120–282）"), "起始 offset 应参与行号范围");
    assert.ok(hintOf(patch2.content[0].text).includes("read(path, offset=283, limit=163)"), "下一行 offset 应为 120 + 163");
    assert.equal(existsSync(spillDir), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("output-guard: 非 text 块（image）原样保留，isError 透传，不含 structuredContent", () => {
  const root = tempRoot();
  try {
    const spillDir = join(root, "spill");
    const image = { type: "image", data: "AAAA", mimeType: "image/png" };
    const ev = makeEvent("bash", makeLines(300), { content: [{ type: "text", text: makeLines(300) }, image], isError: true, structuredContent: { s: 1 } });
    const patch = guardToolResult(ev, { spillDir });
    assert.ok(patch);
    assert.equal(patch.content.length, 2);
    assert.equal(patch.content[0].type, "text");
    assert.equal(patch.content[1], image, "非 text 块应原样保留同一引用");
    assert.equal(patch.isError, true, "isError 应透传");
    assert.equal("structuredContent" in patch, false);

    const ev2 = makeEvent("bash", makeLines(300), { isError: undefined });
    const patch2 = guardToolResult(ev2, { spillDir });
    assert.equal("isError" in patch2, false, "原事件无 isError 时不凭空补字段");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("output-guard: 落盘失败（非法目录）不抛错仍完成截断并提示未能落盘", () => {
  const root = tempRoot();
  try {
    const blocker = join(root, "blocker");
    writeFileSync(blocker, "not a dir");
    const spillDir = join(blocker, "pi-output-guard");
    const text = makeLines(300);
    let patch;
    assert.doesNotThrow(() => {
      patch = guardToolResult(makeEvent("bash", text), { spillDir });
    });
    assert.ok(patch);
    const out = patch.content[0].text;
    assert.ok(out.length <= DEFAULT_MAX_CHARS + HINT_RESERVE_CHARS);
    assert.ok(out.startsWith("L0001 "));
    const hint = hintOf(out);
    assert.ok(hint.includes("未能落盘"), `应提示未能落盘: ${hint}`);
    assert.equal("spillPath" in patch.details.outputGuard, false);
    assert.equal(patch.details.outputGuard.originalChars, text.length);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("output-guard: 落盘失败（只读目录）同样优雅降级", { skip: process.getuid?.() === 0 && "root 不受权限位约束" }, () => {
  const root = tempRoot();
  try {
    const readOnly = join(root, "ro");
    mkdirSync(readOnly);
    chmodSync(readOnly, 0o500);
    const text = makeLines(300);
    let patch;
    assert.doesNotThrow(() => {
      patch = guardToolResult(makeEvent("bash", text), { spillDir: join(readOnly, "pi-output-guard") });
    });
    assert.ok(patch);
    assert.ok(hintOf(patch.content[0].text).includes("未能落盘"));
  } finally {
    chmodSync(join(root, "ro"), 0o700);
    rmSync(root, { recursive: true, force: true });
  }
});

test("output-guard: 超长落盘路径压缩提示，截断后总长仍 ≤ maxChars + 600", () => {
  const root = tempRoot();
  try {
    const spillDir = join(root, "a".repeat(200), "b".repeat(200), "c".repeat(200));
    mkdirSync(spillDir, { recursive: true });
    const patch = guardToolResult(makeEvent("codemode", "z".repeat(50_000)), { spillDir });
    assert.ok(patch);
    assert.ok(patch.content[0].text.length <= DEFAULT_MAX_CHARS + HINT_RESERVE_CHARS);
    assert.equal(patch.details.outputGuard.spillPath, join(spillDir, "codemode-call-1.txt"));
    assert.ok(existsSync(patch.details.outputGuard.spillPath));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("output-guard: PI_OUTPUT_GUARD_MAX_CHARS 环境变量生效，非法值回退默认", () => {
  assert.equal(resolveMaxChars({}), DEFAULT_MAX_CHARS);
  assert.equal(resolveMaxChars({ PI_OUTPUT_GUARD_MAX_CHARS: undefined }), DEFAULT_MAX_CHARS);
  assert.equal(resolveMaxChars({ PI_OUTPUT_GUARD_MAX_CHARS: "5000" }), 5000);
  assert.equal(resolveMaxChars({ PI_OUTPUT_GUARD_MAX_CHARS: " 7000 " }), 7000);
  assert.equal(resolveMaxChars({ PI_OUTPUT_GUARD_MAX_CHARS: "2000" }), 2000, "下界合法");
  assert.equal(resolveMaxChars({ PI_OUTPUT_GUARD_MAX_CHARS: "100000" }), 100_000, "上界合法");
  for (const bad of ["", "abc", "100", "1999", "100001", "3000.5", "-5000", "1e4"]) {
    assert.equal(resolveMaxChars({ PI_OUTPUT_GUARD_MAX_CHARS: bad }), DEFAULT_MAX_CHARS, `非法值 ${JSON.stringify(bad)} 应回退默认`);
  }

  const root = tempRoot();
  try {
    const spillDir = join(root, "spill");
    const text = "x".repeat(5_000);
    assert.ok(guardToolResult(makeEvent("bash", text), { spillDir, env: { PI_OUTPUT_GUARD_MAX_CHARS: "3000" } }), "合法覆盖应生效");
    assert.equal(guardToolResult(makeEvent("bash", text), { spillDir, env: { PI_OUTPUT_GUARD_MAX_CHARS: "100" } }), undefined, "非法值回退默认阈值后应放行");
    assert.ok(guardToolResult(makeEvent("bash", text), { spillDir, maxChars: 2000, env: { PI_OUTPUT_GUARD_MAX_CHARS: "9000" } }), "显式 maxChars 优先于环境变量，仍按 2000 截断");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("output-guard: 入口经 pi.on(tool_result) 注册，按选项生效且默认导出可用", () => {
  const root = tempRoot();
  try {
    const spillDir = join(root, "spill");
    const handlers = new Map();
    createOutputGuardExtension({ on: (name, handler) => handlers.set(name, handler) }, { maxChars: 2000, spillDir });
    assert.equal(handlers.size, 1);
    assert.ok(handlers.has("tool_result"), "应注册 tool_result 中间件");
    const handler = handlers.get("tool_result");
    assert.equal(handler(makeEvent("bash", "x".repeat(1_000))), undefined);
    const patch = handler(makeEvent("bash", makeLines(300)));
    assert.ok(patch?.details?.outputGuard?.truncated, "超阈应被截断");
    assert.equal(patch.details.outputGuard.spillPath, join(spillDir, "bash-call-1.txt"));

    const handlers2 = new Map();
    outputGuard({ on: (name, handler) => handlers2.set(name, handler) });
    assert.ok(handlers2.has("tool_result"), "默认导出应注册 tool_result 中间件");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
