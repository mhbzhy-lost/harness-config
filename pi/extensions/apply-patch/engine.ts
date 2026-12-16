import { normalizePatchNewlines, type UpdateFileChunk } from "./patch.ts";

/**
 * 纯 TS 匹配引擎：对齐 Codex `apply_patch` 的 seek_sequence 语义，
 * 以四级逐级放宽的匹配器定位上下文，兼容模型输出的尾随空白、缩进漂移与 Unicode 标点差异。
 */

/** 弯引号/长横线/各种宽度空格归一为 ASCII，用于最宽松一级的上下文匹配 */
export function normalizeUnicodePunctuation(line: string): string {
  return line
    .replaceAll(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replaceAll(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replaceAll(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, "-")
    .replaceAll(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, " ");
}

function linesEqualExact(a: string, b: string): boolean {
  return a === b;
}

function linesEqualTrimEnd(a: string, b: string): boolean {
  return a.trimEnd() === b.trimEnd();
}

function linesEqualTrim(a: string, b: string): boolean {
  return a.trim() === b.trim();
}

function linesEqualPunct(a: string, b: string): boolean {
  return normalizeUnicodePunctuation(a.trim()) === normalizeUnicodePunctuation(b.trim());
}

/**
 * 在 `lines` 中自 `startIndex` 起查找首个匹配 `pattern` 的位置；未找到返回 -1。
 * 匹配器按 exact → trimEnd → trim → Unicode 标点 四级依次全量扫描（层级优先于位置）；
 * `eof` 为 true 时优先自 `lines.length - pattern.length` 起匹配文件尾，未命中再回退到 `startIndex`。
 */
export function seekSequence(
  lines: readonly string[],
  pattern: readonly string[],
  startIndex: number,
  eof: boolean,
): number {
  if (pattern.length === 0) return startIndex;
  if (pattern.length > lines.length) return -1;
  const lastStart = lines.length - pattern.length;
  const searchStart = eof ? Math.max(startIndex, lastStart) : startIndex;
  const matchesAt = (start: number, equals: (a: string, b: string) => boolean): boolean => {
    for (let offset = 0; offset < pattern.length; offset += 1) {
      if (!equals(lines[start + offset]!, pattern[offset]!)) return false;
    }
    return true;
  };
  const matchers = [linesEqualExact, linesEqualTrimEnd, linesEqualTrim, linesEqualPunct];
  for (const equals of matchers) {
    for (let start = searchStart; start <= lastStart; start += 1) {
      if (matchesAt(start, equals)) return start;
    }
  }
  if (eof && searchStart > startIndex) {
    for (const equals of matchers) {
      for (let start = startIndex; start < searchStart; start += 1) {
        if (matchesAt(start, equals)) return start;
      }
    }
  }
  return -1;
}

interface LineReplacement {
  start: number;
  deleteCount: number;
  insertLines: string[];
}

/**
 * 对 `originalContent` 顺序应用 `chunks`（Codex hunk 语义）：
 * - `@@ <context>` 锚点先定位一行上下文并把匹配起点推进到其后，用于消歧与锚定纯插入位置；
 * - 无锚点的纯插入（oldLines 为空）追加到文件尾，纯删除允许清空文件；
 * - 保留文件主 EOL 风格（以首次出现的换行为准）与尾随换行有无；
 * - 补丁末尾裸空行带来的尾部 "" 上下文在文件无对应空行时自动剥离重试。
 */
export function applyUpdateChunks(
  originalContent: string,
  chunks: readonly UpdateFileChunk[],
  displayPath: string,
): string {
  if (chunks.length === 0) return originalContent;

  const firstLf = originalContent.indexOf("\n");
  const eol = firstLf > 0 && originalContent[firstLf - 1] === "\r" ? "\r\n" : "\n";
  const hadTrailingNewline = originalContent.endsWith("\n");
  const lines = originalContent === "" ? [] : normalizePatchNewlines(originalContent).split("\n");
  if (lines.length > 0 && hadTrailingNewline) lines.pop();

  const replacements: LineReplacement[] = [];
  let lineIndex = 0;

  for (const chunk of chunks) {
    if (chunk.changeContext !== undefined) {
      const contextIndex = seekSequence(lines, [chunk.changeContext], lineIndex, false);
      if (contextIndex === -1) {
        throw new Error(
          `apply_patch 无法定位上下文锚点（${displayPath}）：未找到 "${chunk.changeContext}"\n` +
            "纠偏建议：请先 read 目标文件核对最新上下文行与缩进，再重新提交补丁。",
        );
      }
      lineIndex = contextIndex + 1;
    }

    if (chunk.oldLines.length === 0) {
      const insertAt = chunk.changeContext !== undefined ? lineIndex : lines.length;
      replacements.push({ start: insertAt, deleteCount: 0, insertLines: [...chunk.newLines] });
      lineIndex = insertAt;
      continue;
    }

    let oldPattern = [...chunk.oldLines];
    let replacementLines = [...chunk.newLines];
    let found = seekSequence(lines, oldPattern, lineIndex, chunk.isEndOfFile);
    if (found === -1 && oldPattern.length > 0 && oldPattern[oldPattern.length - 1] === "") {
      oldPattern = oldPattern.slice(0, -1);
      if (replacementLines.length > 0 && replacementLines[replacementLines.length - 1] === "") {
        replacementLines = replacementLines.slice(0, -1);
      }
      found = seekSequence(lines, oldPattern, lineIndex, chunk.isEndOfFile);
    }
    if (found === -1) {
      const snippet = oldPattern
        .slice(0, 6)
        .map((line) => `-${line}`)
        .join("\n");
      const more = oldPattern.length > 6 ? `\n…（共 ${oldPattern.length} 行）` : "";
      throw new Error(
        `apply_patch 上下文不匹配（${displayPath}）：未找到期望行：\n${snippet}${more}\n` +
          "纠偏建议：请先 read 目标文件核对最新上下文行与缩进，再重新提交补丁。",
      );
    }
    replacements.push({ start: found, deleteCount: oldPattern.length, insertLines: replacementLines });
    lineIndex = found + oldPattern.length;
  }

  // 正向装配：按 start 升序消费原始行，保证落在同一 start 的多个纯插入保持 [first, second] 原顺序
  const resultLines: string[] = [];
  let cursor = 0;
  for (const { start, deleteCount, insertLines } of replacements) {
    const from = Math.min(cursor, lines.length);
    const to = Math.min(start, lines.length);
    if (to > from) resultLines.push(...lines.slice(from, to));
    resultLines.push(...insertLines);
    cursor = Math.max(cursor, to + deleteCount);
  }
  if (cursor < lines.length) resultLines.push(...lines.slice(cursor));

  if (resultLines.length === 0) return "";
  const text = resultLines.join(eol);
  return hadTrailingNewline || originalContent === "" ? `${text}${eol}` : text;
}
