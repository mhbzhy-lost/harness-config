import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  type Stats,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { applyUpdateChunks } from "./engine.ts";
import {
  formatApplyPatchChanges,
  parseApplyPatchPlan,
  truncateToolText,
  type ApplyPatchChange,
} from "./patch.ts";

export type FileMutationQueueFn = <T>(filePath: string, fn: () => Promise<T>) => Promise<T>;

export interface ApplyPatchRunnerDeps {
  withFileMutationQueue?: FileMutationQueueFn;
  platform?: NodeJS.Platform;
}

export interface ApplyPatchToolResult {
  content: Array<{ type: "text"; text: string }>;
  details: {
    ok: true;
    changes: ApplyPatchChange[];
    changedFiles: string[];
    rawOutput: string;
  };
}

const PARTIAL_WRITE_NOTICE =
  "注意：此前已完成的文件操作可能已生效（补丁非原子应用），请检查工作区后重试。";

type WriteAction = { kind: "write"; absPath: string; content: string; mode: number | undefined };
type DeleteAction = { kind: "delete"; absPath: string };
type MoveWriteAction = {
  kind: "moveWrite";
  srcAbs: string;
  dstAbs: string;
  content: string;
  mode: number | undefined;
  /** 仅大小写不同的重命名（大小写不敏感 FS）：先 rename 再写，避免写完后又 unlink 掉新文件 */
  caseOnlyRename: boolean;
};
type DiskAction = WriteAction | DeleteAction | MoveWriteAction;

/** Stage 1 中按规范键维护的补丁内虚拟文件系统；null 表示该路径已被本补丁删除或移走 */
type VirtualState = Map<string, { content: string; mode?: number; isSymlink?: boolean } | null>;

/**
 * 取 `filePath` 的真实绝对路径；路径（或其祖先）不存在时回退到最深已存在祖先的
 * `realpathSync.native` 并拼回剩余段，保证 `dir-link/new.txt` 与 `real-dir/new.txt` 得到同一键。
 */
export function canonicalizeExistingAncestor(filePath: string): string {
  const resolved = resolve(filePath);
  try {
    return realpathSync.native(resolved);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
  }
  const parent = dirname(resolved);
  if (parent === resolved) return resolved;
  return join(canonicalizeExistingAncestor(parent), basename(resolved));
}

/**
 * 计算与 Pi 1.10.0 `withFileMutationQueue` 一致的规范化锁键：
 * 已存在路径取 `realpathSync.native`（自动归一化软链与大小写不敏感 FS 真实大小写），
 * 不存在路径回退最深已存在祖先，`win32` 比较键转小写。
 */
export function canonicalizeMutationLockKey(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): { lockPath: string; sortKey: string } {
  const lockPath = canonicalizeExistingAncestor(filePath);
  const sortKey = platform === "win32" ? lockPath.toLowerCase() : lockPath;
  return { lockPath, sortKey };
}

/**
 * Stage 1 虚拟文件系统键：保留软链自身身份（不解析到目标，原地写入应落在软链上），
 * 但归一化其父目录（含软链父目录别名与大小写不敏感 FS 的真实大小写）。
 */
function canonicalizeVirtualKey(absPath: string): string {
  const entryPath = join(canonicalizeExistingAncestor(dirname(absPath)), basename(absPath));
  const entryStat = lstatEntry(entryPath, absPath);
  if (entryStat === undefined || entryStat.isSymbolicLink()) return entryPath;
  try {
    return realpathSync.native(entryPath);
  } catch {
    return entryPath;
  }
}

function lstatEntry(absPath: string, displayPath: string): Stats | undefined {
  try {
    return lstatSync(absPath, { throwIfNoEntry: false });
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOTDIR") {
      throw new Error(`apply_patch 目标父路径不是目录：${displayPath}`);
    }
    throw error;
  }
}

/**
 * 判断 `srcAbs` 与 `dstAbs` 是否指向同一目录项且仅大小写不同（大小写不敏感文件系统上的纯改名）。
 * 两侧都必须真实存在、都不是软链，且 `realpathSync.native` 完全一致；
 * 大小写敏感 FS 上同名硬链是两个条目，绝不会被误判。
 */
function isCaseOnlySameEntry(srcAbs: string, dstAbs: string): boolean {
  if (srcAbs === dstAbs || srcAbs.toLowerCase() !== dstAbs.toLowerCase()) return false;
  let srcStat: Stats | undefined;
  let dstStat: Stats | undefined;
  try {
    srcStat = lstatSync(srcAbs, { throwIfNoEntry: false });
    dstStat = lstatSync(dstAbs, { throwIfNoEntry: false });
  } catch {
    return false;
  }
  if (srcStat === undefined || dstStat === undefined) return false;
  if (srcStat.isSymbolicLink() || dstStat.isSymbolicLink()) return false;
  try {
    return realpathSync.native(srcAbs) === realpathSync.native(dstAbs);
  } catch {
    return false;
  }
}

function assertPathVacant(
  absPath: string,
  vKey: string,
  displayPath: string,
  sameFileSrcAbs: string | undefined,
  virtualState: VirtualState,
): void {
  const onDisk = lstatEntry(absPath, displayPath);
  if (onDisk !== undefined && sameFileSrcAbs !== undefined && isCaseOnlySameEntry(sameFileSrcAbs, absPath)) {
    return;
  }
  if (virtualState.has(vKey)) {
    if (virtualState.get(vKey) !== null) {
      throw new Error(`apply_patch 补丁存在同补丁路径冲突：重复写入或覆盖目标 ${displayPath}`);
    }
    return;
  }
  if (onDisk !== undefined) {
    throw new Error(
      `apply_patch 拒绝静默覆盖已存在路径：${displayPath}（若需修改已有文件请改用 *** Update File:，若需整文件覆盖请改用 write，或先在本补丁中显式 *** Delete File:）`,
    );
  }
}

function assertRemovable(
  absPath: string,
  vKey: string,
  displayPath: string,
  virtualState: VirtualState,
): void {
  if (virtualState.has(vKey)) {
    if (virtualState.get(vKey) === null) {
      throw new Error(`apply_patch 找不到待删除文件：${displayPath}（已在本补丁中被删除或移走）`);
    }
    return;
  }
  const onDisk = lstatEntry(absPath, displayPath);
  if (onDisk === undefined) throw new Error(`apply_patch 找不到待删除文件：${displayPath}`);
  if (onDisk.isDirectory()) throw new Error(`apply_patch 拒绝删除目录：${displayPath}`);
}

function readCurrentFile(
  absPath: string,
  vKey: string,
  displayPath: string,
  virtualState: VirtualState,
): { content: string; mode: number | undefined; isSymlink: boolean } {
  if (virtualState.has(vKey)) {
    const entry = virtualState.get(vKey);
    if (entry === null || entry === undefined) {
      throw new Error(`apply_patch 目标文件已在本补丁前置步骤中被删除或移走：${displayPath}`);
    }
    return { content: entry.content, mode: entry.mode, isSymlink: entry.isSymlink === true };
  }

  const lstat = lstatEntry(absPath, displayPath);
  if (lstat === undefined) throw new Error(`apply_patch 找不到目标文件：${displayPath}`);
  if (lstat.isDirectory()) throw new Error(`apply_patch 拒绝修改目录：${displayPath}`);

  let mode: number;
  if (lstat.isSymbolicLink()) {
    let target: Stats;
    try {
      target = statSync(absPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        throw new Error(`apply_patch 目标为悬空软链，无法读取：${displayPath}`);
      }
      throw error;
    }
    if (target.isDirectory()) throw new Error(`apply_patch 拒绝修改目录：${displayPath}`);
    if (!target.isFile()) throw new Error(`apply_patch 拒绝修改非常规文件：${displayPath}`);
    mode = target.mode & 0o777;
  } else {
    if (!lstat.isFile()) throw new Error(`apply_patch 拒绝修改非常规文件：${displayPath}`);
    mode = lstat.mode & 0o777;
  }

  let content: string;
  try {
    // fatal: 非法 UTF-8 直接报错；ignoreBOM: 保留 BOM 字符以保证字节级往返一致
    content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(absPath));
  } catch (error) {
    if (error instanceof TypeError) {
      throw new Error(`apply_patch 拒绝修改非 UTF-8 或二进制文件：${displayPath}`);
    }
    throw error;
  }
  return { content, mode, isSymlink: lstat.isSymbolicLink() };
}

function describeIoError(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code ? `apply_patch 应用失败（${code}: ${error.message}）` : `apply_patch 应用失败（${error.message}）`;
  }
  return `apply_patch 应用失败（${String(error)}）`;
}

export async function withSortedFileMutationQueues<T>(
  paths: readonly string[],
  queueFn: FileMutationQueueFn | undefined,
  fn: () => Promise<T>,
  platform: NodeJS.Platform = process.platform,
): Promise<T> {
  if (!queueFn || paths.length === 0) {
    return fn();
  }

  const bySortKey = new Map<string, string>();
  for (const path of paths) {
    const { lockPath, sortKey } = canonicalizeMutationLockKey(path, platform);
    if (!bySortKey.has(sortKey)) {
      bySortKey.set(sortKey, lockPath);
    }
  }

  const orderedLockPaths = [...bySortKey.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, lockPath]) => lockPath);

  const runAt = (index: number): Promise<T> => {
    if (index >= orderedLockPaths.length) {
      return fn();
    }
    return queueFn(orderedLockPaths[index], () => runAt(index + 1));
  };

  return runAt(0);
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new Error("apply_patch 已取消（AbortSignal）");
  }
}

/**
 * 纯 TS 两阶段应用：
 * - Stage 1（持锁后、写盘前）：解析并在补丁内虚拟文件系统上完整校验与试算，任何失败零磁盘写入；
 * - Stage 2：按补丁顺序执行磁盘动作；首个成功的写调用后即视为磁盘已触碰，中途失败附带非原子告警。
 */
export async function executeApplyPatch(
  input: { patch: string },
  ctx: { cwd: string },
  deps: ApplyPatchRunnerDeps = {},
  signal?: AbortSignal,
): Promise<ApplyPatchToolResult> {
  throwIfAborted(signal);

  const cwd = ctx?.cwd || process.cwd();
  const plan = parseApplyPatchPlan(input?.patch, cwd);

  return withSortedFileMutationQueues(
    plan.targetPaths,
    deps.withFileMutationQueue,
    async () => {
      throwIfAborted(signal);

      // ---- Stage 1：虚拟文件系统试算 ----
      const virtualState: VirtualState = new Map();
      const actions: DiskAction[] = [];
      const changes: ApplyPatchChange[] = [];

      for (const op of plan.operations) {
        const absPath = resolve(cwd, op.path);
        const vKey = canonicalizeVirtualKey(absPath);

        if (op.kind === "add") {
          assertPathVacant(absPath, vKey, op.path, undefined, virtualState);
          virtualState.set(vKey, { content: op.content });
          actions.push({ kind: "write", absPath, content: op.content, mode: undefined });
          changes.push({ status: "A", path: op.path });
          continue;
        }

        if (op.kind === "delete") {
          assertRemovable(absPath, vKey, op.path, virtualState);
          virtualState.set(vKey, null);
          actions.push({ kind: "delete", absPath });
          changes.push({ status: "D", path: op.path });
          continue;
        }

        const current = readCurrentFile(absPath, vKey, op.path, virtualState);
        const nextContent = applyUpdateChunks(current.content, op.chunks, op.path);
        const writeMode = current.isSymlink ? undefined : current.mode;

        if (op.moveTo === undefined || resolve(cwd, op.moveTo) === absPath) {
          virtualState.set(vKey, { content: nextContent, mode: current.mode, isSymlink: current.isSymlink });
          actions.push({ kind: "write", absPath, content: nextContent, mode: writeMode });
          changes.push({ status: "M", path: op.path });
          continue;
        }

        const dstAbs = resolve(cwd, op.moveTo);
        const dstKey = canonicalizeVirtualKey(dstAbs);
        assertPathVacant(dstAbs, dstKey, op.moveTo, absPath, virtualState);
        virtualState.set(vKey, null);
        virtualState.set(dstKey, { content: nextContent, mode: current.mode, isSymlink: false });
        actions.push({
          kind: "moveWrite",
          srcAbs: absPath,
          dstAbs,
          content: nextContent,
          mode: current.mode,
          caseOnlyRename: isCaseOnlySameEntry(absPath, dstAbs),
        });
        changes.push({ status: "R", path: op.moveTo, from: op.path });
      }
      throwIfAborted(signal);

      // ---- Stage 2：磁盘提交 ----
      let diskTouched = false;
      const markTouched = () => {
        diskTouched = true;
      };
      const ensureParentDir = (dirPath: string) => {
        if (existsSync(dirPath)) return;
        mkdirSync(dirPath, { recursive: true });
        markTouched();
      };
      try {
        for (const action of actions) {
          if (action.kind === "delete") {
            unlinkSync(action.absPath);
            markTouched();
          } else if (action.kind === "write") {
            ensureParentDir(dirname(action.absPath));
            writeFileSync(action.absPath, action.content);
            markTouched();
            if (action.mode !== undefined) chmodSync(action.absPath, action.mode);
          } else {
            ensureParentDir(dirname(action.dstAbs));
            if (action.caseOnlyRename) {
              renameSync(action.srcAbs, action.dstAbs);
              markTouched();
              writeFileSync(action.dstAbs, action.content);
            } else {
              writeFileSync(action.dstAbs, action.content);
              markTouched();
              unlinkSync(action.srcAbs);
            }
            if (action.mode !== undefined) chmodSync(action.dstAbs, action.mode);
          }
        }
      } catch (error) {
        if (diskTouched) {
          throw new Error(`${describeIoError(error)}\n${PARTIAL_WRITE_NOTICE}`, { cause: error });
        }
        throw error;
      }

      const { changedFiles, summaryLines } = formatApplyPatchChanges(changes);
      const summaryText = summaryLines.join("\n");
      return {
        content: [{ type: "text", text: truncateToolText(summaryText) }],
        details: {
          ok: true,
          changes,
          changedFiles,
          rawOutput: summaryText,
        },
      };
    },
    deps.platform,
  );
}
