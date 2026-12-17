/**
 * output-guard 纯逻辑层：拦截进入模型上下文的顶层大输出（Pi `tool_result` 中间件）。
 * - 嵌套子调用（parentToolCallId 非空，如 codemode 内部 executeTool）原样放行，由 JS 脚本在内存中过滤汇总。
 * - 文本总量 ≤ maxChars 时零开销放行（不触碰 content/details/structuredContent）。
 * - 超阈：`read` 源文件已在磁盘，只保留完整行头部并给出分段建议；其余瞬态工具头尾截断并把完整原文落盘到 spillDir。
 * - 截断后的总文本（正文 + 尾部提示）严格 ≤ maxChars + HINT_RESERVE_CHARS，默认稳低于 12,000 字符大输出红线。
 * 本模块不依赖 Pi 包类型，便于单测直接 import。
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const DEFAULT_MAX_CHARS = 10_000;
export const MIN_MAX_CHARS = 2_000;
export const MAX_MAX_CHARS = 100_000;
export const HINT_RESERVE_CHARS = 600;
export const READ_TOOL_NAME = "read";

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
  truncated: true;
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
  /** 覆盖阈值；缺省读取 env.PI_OUTPUT_GUARD_MAX_CHARS，再回退 DEFAULT_MAX_CHARS。 */
  maxChars?: number;
  /** 完整原文落盘目录；缺省 join(tmpdir(), "pi-output-guard")。 */
  spillDir?: string;
  /** 环境变量来源，便于单测隔离；缺省 process.env。 */
  env?: Record<string, string | undefined>;
}

export function defaultSpillDir(): string {
  return join(tmpdir(), DEFAULT_SPILL_DIR_NAME);
}

/** 解析 PI_OUTPUT_GUARD_MAX_CHARS：仅接受 [MIN_MAX_CHARS, MAX_MAX_CHARS] 内的纯整数，非法值回退默认。 */
export function resolveMaxChars(env: Record<string, string | undefined> = process.env): number {
  const raw = env.PI_OUTPUT_GUARD_MAX_CHARS?.trim();
  if (!raw || !/^\d+$/.test(raw)) return DEFAULT_MAX_CHARS;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= MIN_MAX_CHARS && value <= MAX_MAX_CHARS ? value : DEFAULT_MAX_CHARS;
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
  const maxChars = options.maxChars ?? resolveMaxChars(options.env);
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

  const head = takeLines(text, Math.floor(bodyBudget * HEAD_RATIO), "start", true);
  const tail = takeLines(text, Math.floor(bodyBudget * TAIL_RATIO), "end", true);
  const omittedChars = Math.max(0, originalChars - head.chars - tail.chars);
  const omittedLines = Math.max(0, originalLines - head.lines - tail.lines);
  const marker = `\n[output-guard 已省略 ${omittedLines} 行 / ${omittedChars} 字符]\n`;
  const callId = typeof event.toolCallId === "string" ? event.toolCallId : "result";
  const spill = spillText(text, event.toolName, callId, options.spillDir ?? defaultSpillDir());
  const hint = spill.path
    ? `[output-guard 已截断：原输出 ${originalChars} 字符 / ${originalLines} 行；完整内容已保存至 ${spill.path}，可用 read(path, offset, limit) 或 rg 按需查阅]`
    : `[output-guard 已截断：原输出 ${originalChars} 字符 / ${originalLines} 行；完整内容未能落盘（磁盘写入失败），请缩小输出范围或分段执行后重试]`;
  const finalText = `${head.text}${marker}${tail.text}\n\n${capHint(hint)}`;
  return buildPatch(finalText, nonTextBlocks, event, {
    truncated: true,
    originalChars,
    originalLines,
    keptChars: head.chars + tail.chars,
    ...(spill.path ? { spillPath: spill.path } : {}),
  });
}
