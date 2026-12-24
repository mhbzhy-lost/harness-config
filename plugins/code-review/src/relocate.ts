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

/** 裁剪首尾空白；`stripDiffMarker` 为 true 时再去掉至多一个行首 diff 标记（`+` / `-`）。 */
function normalizeSnippetLine(line: string, stripDiffMarker: boolean): string {
  const stripped = stripDiffMarker && /^[+-]/.test(line) ? line.slice(1) : line;
  return stripped.trim();
}

/**
 * 片段归一化：逐行裁剪空白（默认再去 diff 标记），并去掉首尾空行；返回空数组表示无有效片段。
 * `stripDiffMarker: false` 保留 `- name: build` 这类 YAML/Markdown 列表项的行首 `-`。
 */
export function normalizeCodeSnippet(code: string | undefined, opts: { stripDiffMarker?: boolean } = {}): string[] {
  if (typeof code !== "string") return [];
  const stripDiffMarker = opts.stripDiffMarker !== false;
  const lines = code.replace(/\r\n?/g, "\n").split("\n").map((line) => normalizeSnippetLine(line, stripDiffMarker));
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
  const clampWindow = (value: unknown): number => {
    if (value === undefined) return DEFAULT_RELOCATE_WINDOW_LINES;
    if (!Number.isInteger(value) || (value as number) < 0) throw new Error(`windowLines 非法: ${String(value)}（须为 >= 0 的整数）`);
    return value as number;
  };
  const window = clampWindow(req.windowLines);

  // 先按不剥 +/- 的原文匹配（保护 YAML/Markdown 列表项），未命中再回退到剥离 diff 标记后的匹配
  const raw = normalizeCodeSnippet(req.existingCode, { stripDiffMarker: false });
  const stripped = normalizeCodeSnippet(req.existingCode);
  const snippets = raw.length > 0 ? (stripped.every((l, i) => l === raw[i]) && stripped.length === raw.length ? [raw] : [raw, stripped]) : [];

  if (snippets.length === 0) {
    // 无有效片段：仅做范围校验（0 字节空文件允许以第 1 行定位）
    if (reportedLine < 1 || reportedLine > Math.max(1, totalLines)) {
      return { ok: false, line: reportedLine, reason: "out_of_range" };
    }
    return reportedEndLine === undefined
      ? { ok: true, line: reportedLine, reason: "exact" }
      : { ok: true, line: reportedLine, endLine: reportedEndLine as number, reason: "exact" };
  }

  const fileLines = fileContent.replace(/\r\n?/g, "\n").split("\n").map((line) => line.trim());
  const windowLo = Math.max(1, reportedLine - window);
  const windowHi = Math.min(totalLines, reportedLine + window);

  /** 在窗口与全文中定位片段；返回 null 表示全文未命中，否则为校准结果（含 ambiguous）。 */
  const locate = (snippet: readonly string[], allowExactShortCircuit: boolean): RelocateResult | null => {
    const span = snippet.length;
    const maxStart = totalLines - span + 1;
    if (maxStart < 1) return null;
    const matchesAt = (start: number): boolean => {
      for (let offset = 0; offset < span; offset += 1) {
        if (fileLines[start - 1 + offset] !== snippet[offset]) return false;
      }
      return true;
    };

    // 报告行精确匹配短路：即使窗口内其他行有重复语句也直接采用，不误判 ambiguous
    if (allowExactShortCircuit && reportedLine >= 1 && reportedLine <= maxStart && matchesAt(reportedLine)) {
      return { ok: true, line: reportedLine, endLine: reportedEndLine ?? reportedLine + span - 1, reason: "exact" };
    }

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
    let strategy: "window" | "file_unique";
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
      if (total === 0) return null;
      if (total > 1) return { ok: false, line: reportedLine, reason: "ambiguous" };
      start = found;
      strategy = "file_unique";
    }

    const shifted = start !== reportedLine;
    const base = { ok: true, line: start, reason: "exact" } as const;
    if (!shifted) {
      // 未偏移：沿用上报的结束行；未给结束行时按片段跨度补齐
      return reportedEndLine === undefined ? { ...base, endLine: start + span - 1 } : { ...base, endLine: reportedEndLine as number };
    }
    return {
      ...base,
      endLine: start + span - 1,
      relocation: { originalLine: reportedLine, resolvedLine: start, resolvedEndLine: start + span - 1, strategy },
    };
  };

  // 精确短路只在首轮（原文）启用：剥掉 +/- 后与原文不同时，报告行处的字面内容并不等于片段
  for (const [index, snippet] of snippets.entries()) {
    const hit = locate(snippet, index === 0);
    if (hit !== null) return hit;
  }
  return { ok: false, line: reportedLine, reason: "not_found" };
}
