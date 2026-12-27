/**
 * output-guard 纯逻辑层：拦截进入模型上下文的顶层大输出（Pi `tool_result` 中间件）。
 * - 嵌套子调用（parentToolCallId 非空，如 codemode 内部 executeTool）原样放行，由 JS 脚本在内存中过滤汇总。
 * - 文本总量 ≤ maxChars 时零开销放行（不触碰 content/details/structuredContent）。
 * - 超阈：`read` 源文件已在磁盘，只保留完整行头部并给出分段建议（不做终端清洗，保证字节保真）；
 *   其余瞬态工具先做终端预清洗（`\r` 进度帧覆写 + ANSI 控制序列），清洗后回到阈值内则直接放行清洗文本，
 *   仍超阈才头尾截断并把清洗后的完整文本落盘到 spillDir。
 * - 截断后的总文本（正文 + 尾部提示）严格 ≤ maxChars + HINT_RESERVE_CHARS，默认稳低于 12,000 字符大输出红线。
 * 本模块不依赖 Pi 包类型，便于单测直接 import。
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const DEFAULT_MAX_CHARS = 10_000;
/** codemode 为多工具并发批处理聚合出口，默认对齐 Pi 原生 10,000 tokens（40,000 字符）预算，避免二次腰斩。 */
export const DEFAULT_CODEMODE_MAX_CHARS = 40_000;
export const MIN_MAX_CHARS = 2_000;
export const MAX_MAX_CHARS = 100_000;
export const HINT_RESERVE_CHARS = 600;
export const READ_TOOL_NAME = "read";
export const CODEMODE_TOOL_NAME = "codemode";

/** 头部 ~65% + 尾部 ~25%，剩余约 10% 留给省略标记。 */
const HEAD_RATIO = 0.65;
const TAIL_RATIO = 0.25;
/** 正文与尾部提示之间的分隔符长度。 */
const HINT_SEPARATOR_CHARS = 2;
/** 下一条完整行放不下时，剩余空间至少达到该值才按字符硬切，避免产生无意义的碎片。 */
const MIN_PARTIAL_LINE_CHARS = 200;
const DEFAULT_SPILL_DIR_NAME = "pi-output-guard";
const MAX_SAFE_NAME_TOOL = 48;
const MAX_SAFE_NAME_CALL = 64;

/** OSC（如设置终端标题）：以 BEL 或 ST 闭合，输入末尾未闭合亦剥离；ESC 后接非 `\` 字节视为隐式终止（兼容松散的 `\x1b]0;t\x1b[0m`）。 */
const OSC_SEQUENCE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|(?=\x1b)|$)/g;
/** 除 TAB / LF 以外的 C0 控制字符、DEL 与 C1 控制字符：出现时才进入逐行回放。 */
const CONTROL_CHARS = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/;
/**
 * 行内控制 token（sticky，逐位置匹配）：
 * 1. CSI（`\x1b[` 或 8 位 `\x9b`）：params、intermediate 字节、final byte；输入末尾未闭合时 final 为空串；
 * 2. 双字节 Fe：`\x1b` + `[@-Z\\-_]`；
 * 3. 孤立 ESC：连同后一字节一并剥离（后一字节非 ESC / CR / LF），覆盖 ESC 7/8、ESC c、字符集选择等；
 * 4. 其余 C0 控制字符与 DEL（CR、BS、TAB 另行处理）。
 */
const CONTROL_TOKEN = /(?:\x1b\[|\x9b)([0-?]*)([ -/]*)([@-~]|$)|\x1b[@-Z\\-_]|\x1b[\x20-\x7e]?|[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f]/y;

export interface ToolResultEventLike {
  toolName: string;
  toolCallId: string;
  parentToolCallId?: string | undefined;
  input?: Record<string, unknown> | undefined;
  content?: ReadonlyArray<unknown> | undefined;
  details?: Record<string, unknown> | undefined;
  isError?: boolean | undefined;
}

export interface OutputGuardMeta {
  /** true：已头尾截断；false：仅经终端预清洗即回到阈值内（此时 normalized 必为 true）。 */
  truncated: boolean;
  /** 文本经过终端控制序列 / 进度帧清洗时为 true。 */
  normalized?: boolean;
  originalChars: number;
  originalLines: number;
  keptChars: number;
  spillPath?: string;
}

export interface ToolResultPatch {
  content: Array<{ type: "text"; text: string } | unknown>;
  details: Record<string, unknown> & { outputGuard: OutputGuardMeta };
  isError?: boolean;
}

export interface GuardOptions {
  /** 覆盖所有工具阈值；缺省按工具类型读取 env.PI_OUTPUT_GUARD[_CODEMODE]_MAX_CHARS 或默认值。 */
  maxChars?: number;
  /** 覆盖 codemode 专属阈值；缺省读取 env.PI_OUTPUT_GUARD_CODEMODE_MAX_CHARS，再回退 DEFAULT_CODEMODE_MAX_CHARS。 */
  codemodeMaxChars?: number;
  /** 完整原文落盘目录；缺省 join(tmpdir(), "pi-output-guard")。 */
  spillDir?: string;
  /** 环境变量来源，便于单测隔离；缺省 process.env。 */
  env?: Record<string, string | undefined>;
}

export function defaultSpillDir(): string {
  return join(tmpdir(), DEFAULT_SPILL_DIR_NAME);
}

function parseBoundedChars(raw: string | undefined, fallback: number): number {
  const trimmed = raw?.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return fallback;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) && value >= MIN_MAX_CHARS && value <= MAX_MAX_CHARS ? value : fallback;
}

/** 解析 PI_OUTPUT_GUARD_MAX_CHARS：仅接受 [MIN_MAX_CHARS, MAX_MAX_CHARS] 内的纯整数，非法值回退默认。 */
export function resolveMaxChars(env: Record<string, string | undefined> = process.env): number {
  return parseBoundedChars(env.PI_OUTPUT_GUARD_MAX_CHARS, DEFAULT_MAX_CHARS);
}

/** 解析 PI_OUTPUT_GUARD_CODEMODE_MAX_CHARS：仅接受 [MIN_MAX_CHARS, MAX_MAX_CHARS] 内的纯整数，非法值回退 DEFAULT_CODEMODE_MAX_CHARS。 */
export function resolveCodemodeMaxChars(env: Record<string, string | undefined> = process.env): number {
  return parseBoundedChars(env.PI_OUTPUT_GUARD_CODEMODE_MAX_CHARS, DEFAULT_CODEMODE_MAX_CHARS);
}

interface TextSlice {
  text: string;
  chars: number;
  /** 完整行数（不含按字符硬切的残行）。 */
  lines: number;
  partialChars: number;
}

/**
 * 从文本一端按完整行取用不超过 budget 字符的内容。
 * allowPartial 为真且下一条完整行放不下时，若剩余空间充足则按字符硬切该行（避免超长单行如压缩 JSON 失效）。
 */
function takeLines(text: string, budget: number, from: "start" | "end", allowPartial: boolean): TextSlice {
  const lines = text.split("\n");
  const total = lines.length;
  const index = (i: number): string => lines[from === "start" ? i : total - 1 - i]!;
  const picked: string[] = [];
  let used = 0;
  while (picked.length < total) {
    const line = index(picked.length);
    const cost = line.length + (picked.length > 0 ? 1 : 0);
    if (used + cost > budget) break;
    picked.push(line);
    used += cost;
  }
  let partial: string | undefined;
  if (allowPartial && picked.length < total) {
    const next = index(picked.length);
    const separator = picked.length > 0 ? 1 : 0;
    const room = budget - used - separator;
    if (next.length > room && room >= MIN_PARTIAL_LINE_CHARS) {
      partial = from === "start" ? next.slice(0, room) : next.slice(next.length - room);
      used += room + separator;
    }
  }
  if (from === "end") picked.reverse();
  const body = partial === undefined ? picked.join("\n") : from === "start" ? [...picked, partial].join("\n") : [partial, ...picked].join("\n");
  return { text: body, chars: body.length, lines: picked.length, partialChars: partial?.length ?? 0 };
}

function countLines(text: string): number {
  return text.split("\n").length;
}

function capHint(hint: string): string {
  return hint.length <= HINT_RESERVE_CHARS ? hint : `${hint.slice(0, HINT_RESERVE_CHARS - 1)}…`;
}

function safeName(value: string, max: number): string {
  const cleaned = value.replace(/^\.+/, "").replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, max);
  return cleaned || "x";
}

/** 把完整原文写入 spillDir/<tool>-<call>.txt；任何失败都降级为未落盘，绝不抛出。 */
function spillText(text: string, toolName: string, toolCallId: string, spillDir: string): { path?: string } {
  try {
    mkdirSync(spillDir, { recursive: true, mode: 0o700 });
    const path = join(spillDir, `${safeName(toolName, MAX_SAFE_NAME_TOOL)}-${safeName(toolCallId, MAX_SAFE_NAME_CALL)}.txt`);
    writeFileSync(path, text, { mode: 0o600 });
    return { path };
  } catch {
    return {};
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 单行 VT100 回放：`\r` 光标回列首（不清空已输出文本）、`\b` 左移一列、EL（`\x1b[([012]?)K`）按当前列擦除
 * （`0`/缺省 截断至当前列、`2` 清空整行并归零列、`1` 以空格覆写行首至当前列），
 * 其余 CSI / Fe / 孤立 ESC / 控制噪声直接剥离；发生过覆写或擦除的行裁去尾随填充空格。
 */
function replayLine(line: string): string {
  const cells: string[] = [];
  let col = 0;
  let cursor = 0;
  let textStart = 0;
  let touched = false;
  const write = (end: number): void => {
    for (const ch of line.slice(textStart, end)) cells[col++] = ch;
  };
  while (cursor < line.length) {
    const code = line.charCodeAt(cursor);
    // 可打印 ASCII、非 C1 的 Unicode 码元与 TAB 直接落列；C0 / DEL / C1 一律进入控制处理（含 8 位 CSI `\x9b`）
    if ((code >= 0x20 && code < 0x7f) || code >= 0xa0 || code === 0x09) {
      cursor++;
      continue;
    }
    write(cursor);
    if (code === 0x0d) {
      col = 0;
      touched = true;
      cursor++;
    } else if (code === 0x08) {
      col = Math.max(0, col - 1);
      touched = true;
      cursor++;
    } else {
      CONTROL_TOKEN.lastIndex = cursor;
      const token = CONTROL_TOKEN.exec(line);
      if (!token) {
        // ESC 紧接 CR / BS 等未成序列：仅剥离该控制字符，下一字符按常规处理
        cursor++;
      } else {
        const [, params, intermediates, final] = token;
        if (final === "K" && intermediates === "" && (params === "" || params === "0" || params === "1" || params === "2")) {
          if (params === "2") {
            cells.length = 0;
            col = 0;
          } else if (params === "1") {
            for (let p = 0; p < col; p++) cells[p] = " ";
          } else {
            cells.length = col;
          }
          touched = true;
        }
        cursor = CONTROL_TOKEN.lastIndex;
      }
    }
    textStart = cursor;
  }
  write(line.length);
  const text = cells.join("");
  return touched ? text.replace(/ +$/, "") : text;
}

/**
 * 终端输出预清洗（纯函数）：`\r\n` 归一为 `\n`、剥离 OSC（含末尾未闭合），再逐行按 VT100 语义回放
 * `\r` / `\b` / EL 覆写并剥离其余 CSI（含末尾未闭合）、双字节 Fe 与控制噪声。
 * `changed` 表示结果与原文不同；不含控制字符的纯文本输入原样返回。
 */
export function normalizeTerminalOutput(raw: string): { text: string; changed: boolean } {
  const stripped = raw.replace(/\r\n/g, "\n").replace(OSC_SEQUENCE, "");
  if (!CONTROL_CHARS.test(stripped)) return { text: stripped, changed: stripped !== raw };
  const lines = stripped.split("\n");
  const out = lines.map((line) => replayLine(line)).join("\n");
  return { text: out, changed: out !== raw };
}

function buildPatch(text: string, nonTextBlocks: unknown[], event: ToolResultEventLike, meta: OutputGuardMeta): ToolResultPatch {
  const details = isPlainRecord(event.details) ? { ...event.details } : {};
  return {
    content: [{ type: "text", text }, ...nonTextBlocks],
    details: { ...details, outputGuard: meta },
    ...(typeof event.isError === "boolean" ? { isError: event.isError } : {}),
  };
}

/** 仅保护进入模型上下文的顶层 tool_result；返回 undefined 表示原样放行。 */
export function guardToolResult(event: ToolResultEventLike, options: GuardOptions = {}): ToolResultPatch | undefined {
  if (!event || typeof event !== "object") return undefined;
  if (typeof event.parentToolCallId === "string" && event.parentToolCallId !== "") return undefined;
  const content = event.content;
  if (!Array.isArray(content)) return undefined;

  const textParts: string[] = [];
  const nonTextBlocks: unknown[] = [];
  for (const block of content) {
    const candidate = block as { type?: unknown; text?: unknown } | null | undefined;
    if (candidate && typeof candidate === "object" && candidate.type === "text" && typeof candidate.text === "string") textParts.push(candidate.text);
    else nonTextBlocks.push(block);
  }
  const originalChars = textParts.reduce((sum, part) => sum + part.length, 0);
  const isCodemode = event.toolName === CODEMODE_TOOL_NAME;
  const maxChars =
    options.maxChars ??
    (isCodemode ? (options.codemodeMaxChars ?? resolveCodemodeMaxChars(options.env)) : resolveMaxChars(options.env));
  if (originalChars <= maxChars) return undefined;

  const text = textParts.join("\n");
  const originalLines = countLines(text);
  const bodyBudget = maxChars - HINT_SEPARATOR_CHARS;
  const readPath = event.input?.path;
  const isRead = event.toolName === READ_TOOL_NAME && typeof readPath === "string" && readPath.trim() !== "";

  if (isRead) {
    let head = takeLines(text, bodyBudget, "start", false);
    let partialNote = "";
    if (head.lines === 0) {
      // 单行即超预算的文件：退化为按字符硬切首行，保证仍可展示
      head = { text: text.slice(0, bodyBudget), chars: bodyBudget, lines: 0, partialChars: bodyBudget };
    }
    if (head.partialChars > 0) partialNote = `，末行仅展示前 ${head.partialChars} 字符`;
    const input = event.input as Record<string, unknown>;
    const start = typeof input.offset === "number" && Number.isInteger(input.offset) && input.offset > 0 ? input.offset : 1;
    const shown = head.lines + (head.partialChars > 0 ? 1 : 0);
    const hint = `[output-guard 已截断 read 输出：原输出 ${originalChars} 字符 / ${originalLines} 行，本次展示前 ${shown} 行（offset ${start}–${start + shown - 1}）${partialNote}；源文件已在磁盘，请用 read(path, offset=${start + shown}, limit=${shown}) 或 rg 按需分段读取]`;
    const finalText = `${head.text}\n\n${capHint(hint)}`;
    return buildPatch(finalText, nonTextBlocks, event, { truncated: true, originalChars, originalLines, keptChars: head.chars });
  }

  // 瞬态工具：先做终端预清洗；清洗后回到阈值内则免截断免落盘，仍超阈才按清洗文本头尾截断并落盘
  // （纯文本 norm.text === text，与既有截断 / 落盘契约完全一致）
  const norm = normalizeTerminalOutput(text);
  if (norm.text.length <= maxChars) {
    return buildPatch(norm.text, nonTextBlocks, event, {
      truncated: false,
      normalized: true,
      originalChars,
      originalLines,
      keptChars: norm.text.length,
    });
  }

  const normLines = countLines(norm.text);
  const head = takeLines(norm.text, Math.floor(bodyBudget * HEAD_RATIO), "start", true);
  const tail = takeLines(norm.text, Math.floor(bodyBudget * TAIL_RATIO), "end", true);
  const omittedChars = Math.max(0, norm.text.length - head.chars - tail.chars);
  const omittedLines = Math.max(0, normLines - head.lines - tail.lines);
  const marker = `\n[output-guard 已省略 ${omittedLines} 行 / ${omittedChars} 字符]\n`;
  const callId = typeof event.toolCallId === "string" ? event.toolCallId : "result";
  const spill = spillText(norm.text, event.toolName, callId, options.spillDir ?? defaultSpillDir());
  const readBackHint = isCodemode
    ? "可用 tools.read(path, offset, limit) 或 tools.bash(rg) 按需查阅"
    : "可用 read(path, offset, limit) 或 rg 按需查阅";
  const hint = spill.path
    ? `[output-guard 已截断：原输出 ${originalChars} 字符 / ${originalLines} 行；完整内容已保存至 ${spill.path}，${readBackHint}]`
    : `[output-guard 已截断：原输出 ${originalChars} 字符 / ${originalLines} 行；完整内容未能落盘（磁盘写入失败），请缩小输出范围或分段执行后重试]`;
  const finalText = `${head.text}${marker}${tail.text}\n\n${capHint(hint)}`;
  return buildPatch(finalText, nonTextBlocks, event, {
    truncated: true,
    ...(norm.changed ? { normalized: true } : {}),
    originalChars,
    originalLines,
    keptChars: head.chars + tail.chars,
    ...(spill.path ? { spillPath: spill.path } : {}),
  });
}
