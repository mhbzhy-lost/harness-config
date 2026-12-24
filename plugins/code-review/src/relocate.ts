// 确定性行号校准：基于 `existingCode` 片段把上报行号拉回文件中的真实位置。
// 原则：只在唯一命中时生效；多处命中一律返回 ambiguous，绝不静默选一处。
import type { RelocationMeta } from "./types.ts";

/** 默认滑窗半径（上报行号上下各 N 行内优先匹配）。 */
export const DEFAULT_RELOCATE_WINDOW_LINES = 15;

export interface RelocateRequest {
  /** 文件完整内容。 */
  fileContent: string;
  /** 上报的起始行（1 起算）。 */
  reportedLine: number;
  /** 上报的结束行（可选，须 >= reportedLine）。 */
  reportedEndLine?: number;
  /** 问题处现有代码；给出时总是执行校准。 */
  existingCode?: string;
  /** 滑窗半径，默认 DEFAULT_RELOCATE_WINDOW_LINES。 */
  windowLines?: number;
}

export interface RelocateResult {
  ok: boolean;
  /** 校准后的起始行；失败时原样回传 reportedLine。 */
  line: number;
  /** 校准后的结束行（仅 ok 且可确定时给出）。 */
  endLine?: number;
  /** 仅发生偏移时给出。 */
  relocation?: RelocationMeta;
  reason?: "exact" | "out_of_range" | "not_found" | "ambiguous";
}

/** 去掉至多一个行首 diff 标记（`+` / `-`）并裁剪首尾空白。 */
function normalizeSnippetLine(line: string): string {
  const stripped = /^[+-]/.test(line) ? line.slice(1) : line;
  return stripped.trim();
}

/** 片段归一化：逐行去 diff 标记与空白，并去掉首尾空行；返回空数组表示无有效片段。 */
export function normalizeCodeSnippet(code: string | undefined): string[] {
  if (typeof code !== "string") return [];
  const lines = code.replace(/\r\n?/g, "\n").split("\n").map(normalizeSnippetLine);
  while (lines.length > 0 && lines[0] === "") lines.shift();
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function countLines(text: string): number {
  if (text === "") return 0;
  const split = text.replace(/\r\n?/g, "\n").split("\n");
  return split[split.length - 1] === "" ? split.length - 1 : split.length;
}

export function relocateLineInContent(req: RelocateRequest): RelocateResult {
  if (!req || typeof req !== "object") throw new Error("relocateLineInContent 入参不能为空");
  const fileContent = typeof req.fileContent === "string" ? req.fileContent : "";
  const reportedLine = req.reportedLine;
  if (!Number.isInteger(reportedLine)) throw new Error(`reportedLine 非法: ${String(reportedLine)}（须为整数）`);
  const totalLines = countLines(fileContent);
  const reportedEndLine = req.reportedEndLine;
  if (reportedEndLine !== undefined && (!Number.isInteger(reportedEndLine) || (reportedEndLine as number) < reportedLine)) {
    throw new Error(`reportedEndLine 非法: ${String(reportedEndLine)}（须为 >= reportedLine 的整数）`);
  }
  const snippet = normalizeCodeSnippet(req.existingCode);
  if (snippet.length === 0) {
    // 无有效片段：仅做范围校验（0 字节空文件允许以第 1 行定位）
    if (reportedLine < 1 || reportedLine > Math.max(1, totalLines)) {
      return { ok: false, line: reportedLine, reason: "out_of_range" };
    }
    return reportedEndLine === undefined
      ? { ok: true, line: reportedLine, reason: "exact" }
      : { ok: true, line: reportedLine, endLine: reportedEndLine as number, reason: "exact" };
  }

  const fileLines = fileContent.replace(/\r\n?/g, "\n").split("\n").map((line) => line.trim());
  const span = snippet.length;
  const maxStart = totalLines - span + 1;
  if (maxStart < 1) return { ok: false, line: reportedLine, reason: "not_found" };
  const matchesAt = (start: number): boolean => {
    for (let offset = 0; offset < span; offset += 1) {
      if (fileLines[start - 1 + offset] !== snippet[offset]) return false;
    }
    return true;
  };

  const clampWindow = (value: unknown): number => {
    if (value === undefined) return DEFAULT_RELOCATE_WINDOW_LINES;
    if (!Number.isInteger(value) || (value as number) < 0) throw new Error(`windowLines 非法: ${String(value)}（须为 >= 0 的整数）`);
    return value as number;
  };
  const window = clampWindow(req.windowLines);
  const windowLo = Math.max(1, reportedLine - window);
  const windowHi = Math.min(totalLines, reportedLine + window);

  let windowMatch = 0;
  let windowStart = 0;
  for (let start = windowLo; start <= Math.min(windowHi, maxStart); start += 1) {
    if (!matchesAt(start)) continue;
    windowMatch += 1;
    if (windowMatch > 1) break;
    windowStart = start;
  }
  if (windowMatch > 1) return { ok: false, line: reportedLine, reason: "ambiguous" };

  let start: number;
  let strategy: "window" | "file_unique" | undefined;
  if (windowMatch === 1) {
    start = windowStart;
    strategy = "window";
  } else {
    let total = 0;
    let found = 0;
    for (let candidate = 1; candidate <= maxStart; candidate += 1) {
      if (!matchesAt(candidate)) continue;
      total += 1;
      if (total > 1) break;
      found = candidate;
    }
    if (total === 0) return { ok: false, line: reportedLine, reason: "not_found" };
    if (total > 1) return { ok: false, line: reportedLine, reason: "ambiguous" };
    start = found;
    strategy = "file_unique";
  }

  const shifted = start !== reportedLine;
  const base = { ok: true, line: start, reason: "exact" } as const;
  if (!shifted) {
    // 未偏移：沿用上报的结束行；未给结束行时按片段跨度补齐
    return reportedEndLine === undefined
      ? { ...base, endLine: start + span - 1 }
      : { ...base, endLine: reportedEndLine as number };
  }
  const endLine = start + span - 1;
  return {
    ...base,
    endLine,
    relocation: { originalLine: reportedLine, resolvedLine: start, resolvedEndLine: start + span - 1, strategy: strategy as "window" | "file_unique" },
  };
}
