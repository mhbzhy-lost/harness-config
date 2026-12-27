import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  DEFAULT_CODEMODE_MAX_CHARS,
  DEFAULT_MAX_CHARS,
  HINT_RESERVE_CHARS,
  guardToolResult,
  normalizeTerminalOutput,
  resolveCodemodeMaxChars,
  resolveMaxChars,
} from "../pi/extensions/output-guard/guard.ts";
import outputGuard, { createOutputGuardExtension } from "../pi/extensions/output-guard/output-guard.ts";

const TRANSIENT_TOOLS = ["bash", "bash_async", "mcp__deepseek_search__web_search"];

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

test("output-guard: codemode 默认 40,000 字符批处理阈值：31.5K 正常放行，超 40K 头尾截断并提示 tools.read/tools.bash", () => {
  const root = tempRoot();
  try {
    const spillDir = join(root, "spill");
    // 典型 codemode 批量读 / 原生 10k-token 截断体量（~31.5K）及恰好等于 40K 时零开销放行
    assert.equal(guardToolResult(makeEvent("codemode", "x".repeat(31_500)), { spillDir }), undefined);
    assert.equal(guardToolResult(makeEvent("codemode", "x".repeat(DEFAULT_CODEMODE_MAX_CHARS)), { spillDir }), undefined);
    assert.equal(existsSync(spillDir), false, "放行时不应创建落盘目录");

    // 超过 40,000 字符（如脚本经 @options 放宽 max_output_tokens 后吐大输出）仍被头尾截断并落盘
    const text = makeLines(800);
    assert.ok(text.length > DEFAULT_CODEMODE_MAX_CHARS);
    const patch = guardToolResult(makeEvent("codemode", text), { spillDir });
    assert.ok(patch);
    const out = patch.content[0].text;
    assert.ok(out.length <= DEFAULT_CODEMODE_MAX_CHARS + HINT_RESERVE_CHARS);
    assert.ok(out.startsWith("L0001 "));
    const hint = hintOf(out);
    const spillPath = join(spillDir, "codemode-call-1.txt");
    assert.equal(
      hint,
      `[output-guard 已截断：原输出 ${text.length} 字符 / 800 行；完整内容已保存至 ${spillPath}，可用 tools.read(path, offset, limit) 或 tools.bash(rg) 按需查阅]`,
    );
    assert.equal(readFileSync(spillPath, "utf8"), text);
    assert.equal(patch.details.outputGuard.truncated, true);
    assert.equal(patch.details.outputGuard.spillPath, spillPath);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("output-guard: 单行超长压缩 JSON 按字符硬切，头尾仍保留", () => {
  const root = tempRoot();
  try {
    const spillDir = join(root, "spill");
    const text = `{"k":"${"x".repeat(50_000)}"}`;
    const patch = guardToolResult(makeEvent("codemode", text), { spillDir });
    assert.ok(patch);
    const out = patch.content[0].text;
    assert.ok(out.length <= DEFAULT_CODEMODE_MAX_CHARS + HINT_RESERVE_CHARS);
    assert.ok(out.startsWith(text.slice(0, 24_000)), "头部应按字符保留前缀");
    assert.ok(out.includes(text.slice(-8_000)), "尾部应按字符保留后缀");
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
    assert.ok(patch.content[0].text.length <= DEFAULT_CODEMODE_MAX_CHARS + HINT_RESERVE_CHARS);
    assert.equal(patch.details.outputGuard.spillPath, join(spillDir, "codemode-call-1.txt"));
    assert.ok(existsSync(patch.details.outputGuard.spillPath));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("output-guard: PI_OUTPUT_GUARD[_CODEMODE]_MAX_CHARS 环境变量生效，非法值回退默认", () => {
  assert.equal(resolveMaxChars({}), DEFAULT_MAX_CHARS);
  assert.equal(resolveMaxChars({ PI_OUTPUT_GUARD_MAX_CHARS: undefined }), DEFAULT_MAX_CHARS);
  assert.equal(resolveMaxChars({ PI_OUTPUT_GUARD_MAX_CHARS: "5000" }), 5000);
  assert.equal(resolveMaxChars({ PI_OUTPUT_GUARD_MAX_CHARS: " 7000 " }), 7000);
  assert.equal(resolveMaxChars({ PI_OUTPUT_GUARD_MAX_CHARS: "2000" }), 2000, "下界合法");
  assert.equal(resolveMaxChars({ PI_OUTPUT_GUARD_MAX_CHARS: "100000" }), 100_000, "上界合法");
  for (const bad of ["", "abc", "100", "1999", "100001", "3000.5", "-5000", "1e4"]) {
    assert.equal(resolveMaxChars({ PI_OUTPUT_GUARD_MAX_CHARS: bad }), DEFAULT_MAX_CHARS, `非法值 ${JSON.stringify(bad)} 应回退默认`);
    assert.equal(resolveCodemodeMaxChars({ PI_OUTPUT_GUARD_CODEMODE_MAX_CHARS: bad }), DEFAULT_CODEMODE_MAX_CHARS, `非法值 ${JSON.stringify(bad)} 应回退 codemode 默认`);
  }
  assert.equal(resolveCodemodeMaxChars({}), DEFAULT_CODEMODE_MAX_CHARS);
  assert.equal(resolveCodemodeMaxChars({ PI_OUTPUT_GUARD_CODEMODE_MAX_CHARS: "25000" }), 25_000);

  const root = tempRoot();
  try {
    const spillDir = join(root, "spill");
    const text = "x".repeat(5_000);
    assert.ok(guardToolResult(makeEvent("bash", text), { spillDir, env: { PI_OUTPUT_GUARD_MAX_CHARS: "3000" } }), "合法覆盖应生效");
    assert.equal(guardToolResult(makeEvent("bash", text), { spillDir, env: { PI_OUTPUT_GUARD_MAX_CHARS: "100" } }), undefined, "非法值回退默认阈值后应放行");
    assert.ok(guardToolResult(makeEvent("bash", text), { spillDir, maxChars: 2000, env: { PI_OUTPUT_GUARD_MAX_CHARS: "9000" } }), "显式 maxChars 优先于环境变量，仍按 2000 截断");
    assert.ok(guardToolResult(makeEvent("codemode", "x".repeat(25_000)), { spillDir, env: { PI_OUTPUT_GUARD_CODEMODE_MAX_CHARS: "20000" } }), "codemode 专属环境变量覆盖应生效");
    assert.equal(guardToolResult(makeEvent("codemode", "x".repeat(25_000)), { spillDir, env: { PI_OUTPUT_GUARD_MAX_CHARS: "3000" } }), undefined, "普通工具环境变量不应误伤 codemode 批处理阈值");
    assert.ok(guardToolResult(makeEvent("codemode", "x".repeat(5_000)), { spillDir, maxChars: 2000 }), "显式 maxChars 统一覆盖含 codemode");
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

/** 断言文本中不残留任何控制字符（ESC、CR、其余 C0 与 DEL；TAB 除外）。 */
const CONTROL_CHARS = /[\x00-\x08\x0b-\x1f\x7f]/;

test("output-guard: normalizeTerminalOutput 处理 \\r\\x1b[K 短行覆写、行尾裸 \\r 与末尾未闭合 CSI/OSC", () => {
  assert.equal(normalizeTerminalOutput("Downloading 99%...\r\x1b[KDone!\nStep ok\r").text, "Done!\nStep ok");
  assert.equal(normalizeTerminalOutput("ok\x1b[31").text, "ok");
  assert.equal(normalizeTerminalOutput("ok\x1b]0;unterminated-title").text, "ok");

  // VT100 回放：\r 仅回列首不清空已输出文本；EL 0/1/2 按当前列擦除；发生过覆写/擦除的行裁去尾随填充空格
  assert.equal(normalizeTerminalOutput("Downloading 100%\rDone!").text, "Done!oading 100%", "裸 \\r 仅回列首，不替模型猜测清除");
  assert.equal(normalizeTerminalOutput("abcdef\rabc\x1b[K").text, "abc");
  assert.equal(normalizeTerminalOutput("abc\x1b[2Kdef").text, "def");
  assert.equal(normalizeTerminalOutput("abcdef\x1b[1K").text, "", "EL 1 以空格覆写行首至当前列后视为填充");
  assert.equal(normalizeTerminalOutput("-\b\\\b|\b/\b-").text, "-", "BS 退格覆写按列回放");
  assert.equal(normalizeTerminalOutput("\rProgress 100%      \r\x1b[KDone!     ").text, "Done!", "覆写行的尾随填充空格应裁去");
  assert.equal(normalizeTerminalOutput("keep trailing  spaces  ").text, "keep trailing  spaces  ", "未发生覆写的行不裁空格");

  // CRLF 归一、闭合 OSC（BEL / ST）、双字节 Fe 与孤立 ESC、其余 CSI / 8 位 CSI
  assert.deepEqual(normalizeTerminalOutput("a\r\nb\r\n"), { text: "a\nb\n", changed: true });
  assert.equal(normalizeTerminalOutput("\x1b]0;title\x07ok\x1b]1;t\x1b\\!").text, "ok!");
  assert.equal(normalizeTerminalOutput("a\x1bMb\x1b7c\x1b8d").text, "abcd");
  assert.equal(normalizeTerminalOutput("\x1b[1;31mred\x1b[0m \x1b[2J\x1b[H\x9b32mgreen").text, "red green");
  assert.equal(normalizeTerminalOutput("ok\x1b]0;title\x1b[31mred").text, "okred", "松散 OSC 以后续 CSI 隐式终止，不泄漏标题文本");

  // 纯文本零改动
  assert.deepEqual(normalizeTerminalOutput("plain text\n\tindented"), { text: "plain text\n\tindented", changed: false });
});

test("output-guard: 纯进度条刷屏（多 text 块 + image）清洗后免截断免落盘，非 text 块原样保留", () => {
  const root = tempRoot();
  try {
    const spillDir = join(root, "spill");
    // 500 帧 `\r\x1b[K` 进度帧（含颜色码与隐藏光标序列），总文本 > 15,000 chars，清洗后仅剩两行
    const frames = Array.from({ length: 500 }, (_, i) => {
      const pct = Math.round((i * 100) / 499);
      const bar = "#".repeat(Math.round((i * 40) / 499)).padEnd(40, "-");
      return `\r\x1b[K\x1b[36mDownloading ${String(pct).padStart(3)}% [${bar}]\x1b[0m`;
    });
    const mid = frames.length >> 1;
    const textA = `\x1b[?25l${frames.slice(0, mid).join("")}`;
    const textB = `${frames.slice(mid).join("")}\r\x1b[KDone!\n\x1b[?25h`;
    assert.ok(textA.length + textB.length > 15_000, `构造文本应 > 15,000 chars，实际 ${textA.length + textB.length}`);
    const image = { type: "image", data: "AAAA", mimeType: "image/png" };
    const ev = makeEvent("bash", undefined, { content: [{ type: "text", text: textA }, image, { type: "text", text: textB }] });

    const patch = guardToolResult(ev, { spillDir });
    assert.ok(patch, "超阈必须返回 patch");
    const cleaned = patch.content[0].text;
    assert.ok(cleaned.length < 200, `清洗后文本应 < 200 chars，实际 ${cleaned.length}`);
    const lastFrameText = frames[mid - 1].slice(4).replace(/\x1b\[\d+m/g, "");
    // 尾随的 `\x1b[?25h`（显示光标）独占第三行，剥离后保留为空行，行数守恒
    assert.equal(cleaned, `${lastFrameText}\nDone!\n`, "两个 text 块合并后仅保留各自行内最后一次覆写的结果");
    assert.equal(CONTROL_CHARS.test(cleaned), false, "清洗后不应残留控制字符");
    assert.equal(patch.content.length, 2, "应仅剩清洗后单 text 块 + 原 image 块");
    assert.deepEqual(patch.content[0], { type: "text", text: cleaned });
    assert.equal(patch.content[1], image, "非 text 块应原样保留同一引用");

    const meta = patch.details.outputGuard;
    assert.equal(meta.truncated, false);
    assert.equal(meta.normalized, true);
    assert.equal(meta.originalChars, textA.length + textB.length);
    assert.equal(meta.keptChars, cleaned.length);
    assert.equal("spillPath" in meta, false);
    assert.equal(existsSync(spillDir), false, "清洗免截断分支不应创建落盘目录");
    assert.equal(ev.content[0].text, textA, "不得修改原事件 content");
    assert.equal(ev.content[2].text, textB, "不得修改原事件 content");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("output-guard: 清洗后仍超阈的输出按清洗文本截断并落盘，结果与落盘均无控制字符且首尾行完整", () => {
  const root = tempRoot();
  try {
    const spillDir = join(root, "spill");
    // 60 帧 \r 进度帧 + 300 行带颜色码、CRLF 换行的真实日志（清洗后仍 > 15,000 chars）
    const progress = Array.from({ length: 60 }, (_, i) => `\r\x1b[K\x1b[33mBuilding ${String(i * 2).padStart(3)}%\x1b[0m`).join("");
    const logLines = Array.from({ length: 300 }, (_, i) => `\x1b[32mL${String(i + 1).padStart(4, "0")}\x1b[0m ${"y".repeat(54)}`);
    const text = `\x1b[?25l${progress}\r\x1b[KBuild done\n${logLines.join("\r\n")}\x1b[?25h`;
    const originalLines = text.split("\n").length;
    const ev = makeEvent("bash", text, { details: { foo: 1 } });

    const patch = guardToolResult(ev, { spillDir });
    assert.ok(patch, "超阈必须返回 patch");
    const out = patch.content[0].text;
    const meta = patch.details.outputGuard;
    const plainLines = Array.from({ length: 300 }, (_, i) => `L${String(i + 1).padStart(4, "0")} ${"y".repeat(54)}`);
    const cleaned = `Build done\n${plainLines.join("\n")}`;
    assert.equal(normalizeTerminalOutput(text).text, cleaned);
    assert.ok(cleaned.length > 15_000, `清洗后仍应超阈，实际 ${cleaned.length}`);

    assert.equal(meta.truncated, true);
    assert.equal(meta.normalized, true);
    assert.equal(meta.originalChars, text.length);
    assert.equal(meta.originalLines, originalLines);
    assert.equal(meta.spillPath, join(spillDir, "bash-call-1.txt"));
    assert.equal(patch.details.foo, 1);
    assert.equal(patch.content.length, 1);
    assert.ok(out.length <= DEFAULT_MAX_CHARS + HINT_RESERVE_CHARS);
    assert.equal(CONTROL_CHARS.test(out), false, "截断结果不应残留 ESC / \\r 等控制字符");
    assert.equal(readFileSync(meta.spillPath, "utf8"), cleaned, "落盘应为清洗后的完整纯文本");
    assert.equal(CONTROL_CHARS.test(readFileSync(meta.spillPath, "utf8")), false);

    // 首尾行完整：头部自清洗后首行起，尾部以 L0300 整行结束；保留预算全部用于真实日志而非控制码
    const hint = hintOf(out);
    assert.equal(
      hint,
      `[output-guard 已截断：原输出 ${text.length} 字符 / ${originalLines} 行；完整内容已保存至 ${meta.spillPath}，可用 read(path, offset, limit) 或 rg 按需查阅]`,
    );
    const body = out.slice(0, out.length - hint.length - 2);
    const markerIndex = body.indexOf("\n[output-guard 已省略 ");
    assert.ok(markerIndex > 0, "中间应插入省略标记");
    const head = body.slice(0, markerIndex);
    const afterMarker = body.slice(markerIndex + 1);
    const markerEnd = afterMarker.indexOf("\n");
    const marker = afterMarker.slice(0, markerEnd);
    const tail = afterMarker.slice(markerEnd + 1);
    assert.ok(head.startsWith("Build done\nL0001 "), "头部应保留清洗后首行");
    const headLogLines = head.split("\n").slice(1);
    const tailLines = tail.split("\n");
    assert.match(headLogLines.at(-1), /^L\d{4} y+$/, "头部应以完整行结束");
    assert.match(tailLines[0], /^L\d{4} y+$/, "尾部应自完整行开始");
    assert.equal(tailLines.at(-1), "L0300 ".concat("y".repeat(54)), "尾部应保留最后一整行");
    assert.equal(meta.keptChars, head.length + tail.length);
    // 预算提升：保留的 9,000 字符全部是真实日志行（按原文 70 字符/行仅能保留约 100 行）
    assert.ok(headLogLines.length + tailLines.length >= 140, `清洗后保留的真实日志行数应 >= 140，实际 ${headLogLines.length + tailLines.length}`);
    const omitted = /^\[output-guard 已省略 (\d+) 行 \/ (\d+) 字符\]$/.exec(marker);
    assert.ok(omitted, `省略标记格式不符: ${marker}`);
    assert.equal(Number(omitted[2]) + meta.keptChars, cleaned.length, "省略字符数 + 保留字符数 = 清洗后总字符数");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("output-guard: read 超阈输出不做终端清洗，字面 ANSI 与 \\r 原样保留", () => {
  const root = tempRoot();
  try {
    const spillDir = join(root, "spill");
    const text = `\x1b[31mfoo\rbar\x1b[0m\nbaz\r\n${makeLines(300)}`;
    assert.ok(text.length > 12_000, `构造文本应 > 12,000 chars，实际 ${text.length}`);
    const patch = guardToolResult(makeEvent("read", text, { input: { path: "/tmp/raw.txt" } }), { spillDir });
    assert.ok(patch);
    const out = patch.content[0].text;
    assert.ok(out.startsWith("\x1b[31mfoo\rbar\x1b[0m\nbaz\r\nL0001 "), "read 头部应原样保留字面 \\x1b[31m、foo\\rbar 与 CRLF");
    assert.ok(hintOf(out).startsWith("[output-guard 已截断 read 输出："));
    const meta = patch.details.outputGuard;
    assert.equal(meta.truncated, true);
    assert.equal(meta.originalChars, text.length);
    assert.equal("normalized" in meta, false, "read 分支不应标记 normalized");
    assert.equal("spillPath" in meta, false);
    assert.equal(existsSync(spillDir), false, "read 源文件已在磁盘，不应落盘");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("output-guard: 终端预清洗完整保留中文/非 ASCII 字符、emoji 代理对与孤立 ESC 后的汉字", () => {
  const root = tempRoot();
  try {
    const spillDir = join(root, "spill");
    const sample = "错误\n\x1b[31m失败\x1b[0m\n进度 50%\r\x1b[K完成 ✅\n😀\rX\n\x1b中文";
    const norm = normalizeTerminalOutput(sample);
    assert.equal(norm.changed, true);
    assert.equal(norm.text, "错误\n失败\n完成 ✅\nX\n中文");
    assert.doesNotMatch(norm.text, /[\uD800-\uDFFF]/, "不得残留孤立 UTF-16 代理项");

    const cnLines = Array.from({ length: 120 }, (_, i) => `\x1b[31m第${String(i + 1).padStart(3, "0")}行：中文诊断信息 café ✅\x1b[0m`).join("\n");
    const raw = `进度 10%\r进度 100%\n${cnLines}`;
    assert.ok(raw.length > 2500);
    const patch = guardToolResult(makeEvent("bash", raw), { maxChars: 2000, spillDir });
    assert.ok(patch);
    const out = patch.content[0].text;
    assert.ok(out.includes("第001行：中文诊断信息 café ✅"), "头部应保留中文与非 ASCII 诊断");
    assert.ok(out.includes("第120行：中文诊断信息 café ✅"), "尾部应保留中文与非 ASCII 诊断");
    assert.ok(patch.details.outputGuard.spillPath);
    const spilled = readFileSync(patch.details.outputGuard.spillPath, "utf8");
    assert.ok(spilled.includes("第001行：中文诊断信息 café ✅") && spilled.includes("第120行：中文诊断信息 café ✅"));
    assert.doesNotMatch(spilled, /\x1b|\r/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
