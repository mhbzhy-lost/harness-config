import { resolve } from "node:path";

export type PatchOpKind = "add" | "update" | "delete";

export interface UpdateFileChunk {
  /** `@@ <context>` 锚点行（已 trim）；裸 `@@` 为 undefined */
  changeContext?: string;
  oldLines: string[];
  newLines: string[];
  /** hunk 以 `*** End of File` 结束：匹配时优先对齐文件尾 */
  isEndOfFile: boolean;
}

export type PatchOperation =
  | { kind: "add"; path: string; content: string }
  | { kind: "delete"; path: string }
  | { kind: "update"; path: string; moveTo?: string; chunks: UpdateFileChunk[] };

export interface ExtractedPatchPaths {
  paths: string[];
  hasEmptyPath: boolean;
}

export interface ParsedPatchPlan {
  operations: PatchOperation[];
  targetPaths: string[];
  mustNotExistOnDisk: string[];
}

export interface ApplyPatchChange {
  status: "A" | "M" | "D" | "R";
  path: string;
  from?: string;
}

const BEGIN_MARKER = "*** Begin Patch";
const END_MARKER = "*** End Patch";
const EOF_MARKER = "*** End of File";
export const NON_ATOMIC_NOTICE =
  "注意：`apply_patch` 非原子事务，此前文件操作可能已生效，重试前请先检查目标文件状态";

const LOOSE_HEADER_RE = /^(\s*)\*\*\* (Add File|Update File|Delete File|Move to):(.*)$/;
const STRICT_HEADER_RE = /^\*\*\* (Add File|Update File|Delete File|Move to):(.*)$/;
const INDENTED_DIRECTIVE_RE = /^\s+\*\*\* (?:Begin Patch|End Patch|Add File:|Update File:|Delete File:|Move to:)/;
const UNIFIED_DIFF_RE = /^(?:diff --git |--- a\/|\+\+\+ b\/)/;

export function normalizePatchNewlines(text: string): string {
  return text.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
}

/**
 * 宽松扫描补丁内所有文件头路径（供 security-gates 敏感路径门禁使用）。
 * 跳过 diff hunk 内以单个空格开头的合法上下文行，同时捕获非 hunk 区或异常缩进的指令头。
 */
export function extractApplyPatchPaths(patch: string): ExtractedPatchPaths {
  const normalized = normalizePatchNewlines(patch);
  const lines = normalized.split("\n");
  const seen = new Set<string>();
  const paths: string[] = [];
  let hasEmptyPath = false;
  let inHunk = false;
  let inUpdateSection = false;

  for (const line of lines) {
    if (line.startsWith("@@")) {
      if (inUpdateSection) {
        inHunk = true;
      }
      continue;
    }
    const match = LOOSE_HEADER_RE.exec(line);
    if (!match) continue;
    const [, indent, directive, rawTarget] = match;
    if (inHunk && indent === " ") {
      // diff hunk 内单空格前导为合法上下文行，非操作头
      continue;
    }
    inHunk = false;
    inUpdateSection = directive === "Update File" || directive === "Move to";
    const trimmed = rawTarget.trim();
    if (!trimmed) {
      hasEmptyPath = true;
      continue;
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      paths.push(trimmed);
    }
  }

  return { paths, hasEmptyPath };
}

function parseStrictHeaderPath(rawSegment: string, headerLabel: string): string {
  // 允许冒号后紧跟 0 或 1 个分隔空格，拒绝额外前导/尾随空白保证路径解析确定性
  const afterDelimiter = rawSegment.startsWith(" ") ? rawSegment.slice(1) : rawSegment;
  const trimmed = afterDelimiter.trim();
  if (!trimmed) {
    throw new Error(`apply_patch 补丁格式错误：${headerLabel} 缺少目标文件路径`);
  }
  if (afterDelimiter !== trimmed) {
    throw new Error(`apply_patch 补丁格式错误：${headerLabel} 路径包含多余首尾空白（"${afterDelimiter}"）`);
  }
  if (trimmed.includes("\0")) {
    throw new Error(`apply_patch 补丁路径非法：包含 NUL (\\0) 字符`);
  }
  return trimmed;
}

/**
 * 严格行级状态机：解析为结构化 AST（add 携带 content、update 携带 chunks / moveTo），
 * 并基于 resolve(cwd, path) 归一化同补丁目标冲突与防覆盖集合。
 */
export function parseApplyPatchPlan(patch: string, cwd: string): ParsedPatchPlan {
  if (typeof patch !== "string" || patch.trim() === "") {
    throw new Error("apply_patch 补丁不能为空，请传入完整的 *** Begin Patch ... *** End Patch 文本");
  }

  const normalized = normalizePatchNewlines(patch);
  const rawLines = normalized.split("\n");
  while (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }
  while (rawLines.length > 0 && rawLines[0] === "") {
    rawLines.shift();
  }

  const firstLine = rawLines[0] ?? "";
  const lastLine = rawLines[rawLines.length - 1] ?? "";

  if (rawLines.some((line) => UNIFIED_DIFF_RE.test(line)) && firstLine !== BEGIN_MARKER) {
    throw new Error(
      "apply_patch 补丁格式错误：检测到标准 unified diff 头（diff --git / --- a/ / +++ b/）。" +
        "请改用 Codex 风格补丁语法：以 `*** Begin Patch` 开头，使用 `*** Update File: <path>` / `*** Add File: <path>` / `*** Delete File: <path>`，并以 `*** End Patch` 结尾。",
    );
  }

  if (firstLine !== BEGIN_MARKER) {
    throw new Error(
      `apply_patch 补丁格式错误：首行必须为 \`${BEGIN_MARKER}\`（当前为 "${firstLine.slice(0, 80)}"）`,
    );
  }
  if (lastLine !== END_MARKER || rawLines.length < 2) {
    throw new Error(
      `apply_patch 补丁格式错误：末行必须为 \`${END_MARKER}\``,
    );
  }

  // 解析阶段先累积为草稿（add 行 / update chunks），结束时映射为可辨识联合 PatchOperation
  interface DraftOperation {
    kind: PatchOpKind;
    path: string;
    moveTo?: string;
    addLines: string[];
    chunks: UpdateFileChunk[];
  }
  const drafts: DraftOperation[] = [];
  let current: DraftOperation | null = null;
  let inHunk = false;
  let openChunk: UpdateFileChunk | null = null;

  const isMeaningfulChunk = (chunk: UpdateFileChunk): boolean =>
    chunk.oldLines.length > 0 || chunk.newLines.length > 0 || chunk.changeContext !== undefined;

  for (let i = 1; i < rawLines.length - 1; i += 1) {
    const line = rawLines[i];

    // 先检查带前导空白的非法指令头（仅放行 hunk 内单空格前导上下文行）
    if (INDENTED_DIRECTIVE_RE.test(line)) {
      if (!(inHunk && line.startsWith(" ") && !line.startsWith("  "))) {
        throw new Error(`apply_patch 补丁格式错误：指令头不允许带前导空白（第 ${i + 1} 行："${line}"）`);
      }
    }

    const strictMatch = STRICT_HEADER_RE.exec(line);
    if (strictMatch) {
      const [, directive, rawRest] = strictMatch;
      const targetPath = parseStrictHeaderPath(rawRest, `*** ${directive}:`);

      if (directive === "Move to") {
        if (!current || current.kind !== "update" || inHunk || current.moveTo !== undefined) {
          throw new Error("apply_patch 补丁格式错误：`*** Move to:` 必须紧跟在 `*** Update File:` 之后、hunk 内容之前");
        }
        current.moveTo = targetPath;
        continue;
      }

      const kind: PatchOpKind =
        directive === "Add File" ? "add" : directive === "Update File" ? "update" : "delete";
      // 切换文件前先收束上一个 update 的尾随 chunk
      if (openChunk && current?.kind === "update" && isMeaningfulChunk(openChunk)) {
        current.chunks.push(openChunk);
      }
      openChunk = null;
      current = { kind, path: targetPath, addLines: [], chunks: [] };
      drafts.push(current);
      inHunk = false;
      continue;
    }

    if (!current) {
      if (line === "") continue;
      if (UNIFIED_DIFF_RE.test(line)) {
        throw new Error(
          "apply_patch 补丁格式错误：检测到 unified diff 头，请改用 `*** Begin Patch` / `*** Update File:` 语法",
        );
      }
      throw new Error(`apply_patch 补丁格式错误：文件操作头之外出现无法识别的行（第 ${i + 1} 行）`);
    }

    if (current.kind === "delete") {
      if (line === "") continue;
      throw new Error(`apply_patch 补丁格式错误：\`*** Delete File: ${current.path}\` 后不允许包含 hunk 内容`);
    }

    if (current.kind === "add") {
      if (line.startsWith("+") || line === EOF_MARKER) {
        inHunk = true;
        if (line !== EOF_MARKER) current.addLines.push(line.slice(1));
        continue;
      }
      throw new Error(`apply_patch 补丁格式错误：\`*** Add File: ${current.path}\` 的内容行必须以 "+" 开头`);
    }

    // update hunk：`@@ [context]` 开启新 chunk，裸空行视为空上下文行，`*** End of File` 标记并关闭当前 chunk；
    // 缺少 `@@` 时直接遇到 -/+/空格行则开启隐式 chunk（changeContext 为 undefined），兼容模型输出
    if (line.startsWith("@@")) {
      if (openChunk && isMeaningfulChunk(openChunk)) current.chunks.push(openChunk);
      const context = line.slice(2).trim();
      openChunk = { changeContext: context === "" ? undefined : context, oldLines: [], newLines: [], isEndOfFile: false };
      inHunk = true;
      continue;
    }
    if (line === EOF_MARKER) {
      if (openChunk) {
        openChunk.isEndOfFile = true;
        if (isMeaningfulChunk(openChunk)) current.chunks.push(openChunk);
        openChunk = null;
      }
      inHunk = true;
      continue;
    }
    if (line === "" || line.startsWith(" ") || line.startsWith("+") || line.startsWith("-")) {
      if (!openChunk) openChunk = { changeContext: undefined, oldLines: [], newLines: [], isEndOfFile: false };
      if (line.startsWith("+")) {
        openChunk.newLines.push(line.slice(1));
      } else if (line.startsWith("-")) {
        openChunk.oldLines.push(line.slice(1));
      } else {
        const contextLine = line === "" ? "" : line.slice(1);
        openChunk.oldLines.push(contextLine);
        openChunk.newLines.push(contextLine);
      }
      inHunk = true;
      continue;
    }

    throw new Error(
      `apply_patch 补丁格式错误：\`*** Update File: ${current.path}\` 中存在非法 hunk 行（第 ${i + 1} 行）`,
    );
  }
  if (openChunk && current?.kind === "update" && isMeaningfulChunk(openChunk)) {
    current.chunks.push(openChunk);
  }

  const operations: PatchOperation[] = drafts.map((draft) => {
    if (draft.kind === "add") {
      return {
        kind: draft.kind,
        path: draft.path,
        content: draft.addLines.length > 0 ? `${draft.addLines.join("\n")}\n` : "",
      };
    }
    if (draft.kind === "update") {
      return {
        kind: draft.kind,
        path: draft.path,
        ...(draft.moveTo !== undefined ? { moveTo: draft.moveTo } : {}),
        chunks: draft.chunks,
      };
    }
    return { kind: draft.kind, path: draft.path };
  });

  if (operations.length === 0) {
    throw new Error("apply_patch 补丁未包含任何文件操作（至少需要一个 Add / Update / Delete File）");
  }

  for (const op of operations) {
    if (op.kind === "update" && op.moveTo === undefined && op.chunks.length === 0) {
      throw new Error(
        `apply_patch 补丁格式错误：\`*** Update File: ${op.path}\` 未包含任何 hunk（@@）或 \`*** Move to:\`，没有实际修改`,
      );
    }
  }

  // 基于 resolve(cwd, path) 的顺序状态机，校验同补丁目标冲突与防覆盖集合
  const vacatedOnDisk = new Set<string>();
  const occupiedInPatch = new Set<string>();
  const mustNotExistOnDisk = new Set<string>();
  const targetPaths = new Set<string>();

  for (const op of operations) {
    const srcAbs = resolve(cwd, op.path);
    targetPaths.add(srcAbs);

    if (op.kind === "add") {
      if (occupiedInPatch.has(srcAbs)) {
        throw new Error(`apply_patch 补丁存在同补丁路径冲突：重复写入或覆盖目标 ${op.path}`);
      }
      if (!vacatedOnDisk.has(srcAbs)) {
        mustNotExistOnDisk.add(srcAbs);
      }
      vacatedOnDisk.delete(srcAbs);
      occupiedInPatch.add(srcAbs);
      continue;
    }

    if (op.kind === "delete") {
      occupiedInPatch.delete(srcAbs);
      vacatedOnDisk.add(srcAbs);
      continue;
    }

    // update (with optional moveTo)
    if (op.moveTo !== undefined) {
      const dstAbs = resolve(cwd, op.moveTo);
      targetPaths.add(dstAbs);
      if (dstAbs === srcAbs) {
        // 自移动：文件仍在原地，不得标记为 vacatedOnDisk
        occupiedInPatch.add(srcAbs);
      } else {
        if (occupiedInPatch.has(dstAbs)) {
          throw new Error(`apply_patch 补丁存在同补丁移动冲突：目标路径 ${op.moveTo} 已被本补丁占用`);
        }
        if (!vacatedOnDisk.has(dstAbs)) {
          mustNotExistOnDisk.add(dstAbs);
        }
        occupiedInPatch.delete(srcAbs);
        vacatedOnDisk.add(srcAbs);
        vacatedOnDisk.delete(dstAbs);
        occupiedInPatch.add(dstAbs);
      }
    } else {
      occupiedInPatch.add(srcAbs);
    }
  }

  return {
    operations,
    targetPaths: [...targetPaths],
    mustNotExistOnDisk: [...mustNotExistOnDisk],
  };
}

export function formatApplyPatchChanges(changes: readonly ApplyPatchChange[]): {
  changedFiles: string[];
  summaryLines: string[];
} {
  const changedFiles = [...new Set(changes.map((change) => change.path))];
  const summaryLines = changes.map((change) =>
    change.status === "R" && change.from !== undefined ? `R ${change.from} -> ${change.path}` : `${change.status} ${change.path}`,
  );
  return { changedFiles, summaryLines };
}

export function parseApplyPatchOutput(stdout: string): ApplyPatchChange[] {
  const changes: ApplyPatchChange[] = [];
  for (const line of normalizePatchNewlines(stdout).split("\n")) {
    const match = /^([AMD])\s+(.+)$/.exec(line.trim());
    if (!match) continue;
    changes.push({
      status: match[1] as "A" | "M" | "D",
      path: match[2],
    });
  }
  return changes;
}

/**
 * 底层 apply_patch 二进制对 Move to 仅输出 `M <源路径>`，在此结合已解析的 operations
 * 将对应移动条目校正为 `R <源路径> -> <目标路径>`，使 summaryText 与 changedFiles 准确反映磁盘现状。
 */
export function reconcileApplyPatchChanges(
  rawChanges: readonly ApplyPatchChange[],
  operations: readonly PatchOperation[],
): { changes: ApplyPatchChange[]; changedFiles: string[]; summaryLines: string[] } {
  const pendingMoves = new Map<string, string[]>();
  for (const op of operations) {
    if (op.kind === "update" && op.moveTo !== undefined && op.moveTo !== op.path) {
      const queue = pendingMoves.get(op.path) ?? [];
      queue.push(op.moveTo);
      pendingMoves.set(op.path, queue);
    }
  }

  const changes: ApplyPatchChange[] = rawChanges.map((item) => {
    if (item.status === "M") {
      const queue = pendingMoves.get(item.path);
      if (queue && queue.length > 0) {
        const moveTo = queue.shift()!;
        return { status: "R", path: moveTo, from: item.path };
      }
    }
    return { ...item };
  });

  const changedFiles = [...new Set(changes.map((c) => c.path))];
  const summaryLines = changes.map((c) =>
    c.status === "R" && c.from ? `R ${c.from} -> ${c.path}` : `${c.status} ${c.path}`,
  );
  return { changes, changedFiles, summaryLines };
}

export function formatApplyPatchError(stderr: string, exitCode: number | null): string {
  const trimmed = stderr.trim();
  const base = trimmed || `apply_patch 执行失败（exitCode=${exitCode ?? "null"}）`;
  const parts: string[] = [base];

  if (!base.includes("此前文件操作可能已生效")) {
    parts.push(NON_ATOMIC_NOTICE);
  }

  if (/Failed to find expected lines/i.test(base)) {
    parts.push("纠偏建议：请先 read 目标文件核对最新上下文行与缩进，再重新提交补丁。");
  } else if (/Invalid patch|Invalid hunk header|Added lines must start/i.test(base)) {
    parts.push(
      "纠偏建议：确认使用 `*** Begin Patch` / `*** Update File:` / `*** Add File:` / `*** Delete File:` / `*** End Patch` 格式，勿使用标准 unified diff 头。",
    );
  }

  return parts.join("\n");
}

export function truncateToolText(
  text: string,
  maxBytes = 50 * 1024,
  maxLines = 2000,
): string {
  const normalized = normalizePatchNewlines(text);
  const lines = normalized.split("\n");
  let truncated = false;
  let resultLines = lines;

  if (resultLines.length > maxLines) {
    resultLines = resultLines.slice(0, maxLines);
    truncated = true;
  }

  let output = resultLines.join("\n");
  if (Buffer.byteLength(output, "utf8") > maxBytes) {
    const buf = Buffer.from(output, "utf8");
    let end = maxBytes;
    // 避免截断在多字节 UTF-8 字符中间
    while (end > 0 && (buf[end] & 0xc0) === 0x80) {
      end -= 1;
    }
    output = buf.subarray(0, end).toString("utf8");
    truncated = true;
  }

  if (!truncated) return output;
  return `${output}\n...(truncated to fit tool output budget)`;
}
