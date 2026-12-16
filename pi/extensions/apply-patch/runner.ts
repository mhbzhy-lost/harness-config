import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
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

/**
 * Stage 1 双层虚拟文件系统：
 * - `entryState` 跟踪目录项自身身份（普通文件 / 指向目标的软链 / 已被本补丁删除或移走），
 *   保证 Delete/Move 软链只影响链接条目本身；
 * - `contentState` 跟踪实体目标文件内容快照（null 表示目标已被本补丁删除或移走），
 *   保证软链与实体路径共享同一份内容快照，且目标被删/移走后拒绝经软链复活。
 */
type EntryState =
  | { kind: "file"; contentKey: string; mode?: number }
  | { kind: "symlink"; targetContentKey: string; targetAbs: string }
  | { kind: "absent" };
type ContentEntry = { content: string; mode?: number };
type EntryStateMap = Map<string, EntryState>;
type ContentStateMap = Map<string, ContentEntry | null>;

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

function flipFirstAsciiLetter(name: string): string | undefined {
  for (let i = 0; i < name.length; i += 1) {
    const ch = name[i]!;
    if (ch >= "a" && ch <= "z") return `${name.slice(0, i)}${ch.toUpperCase()}${name.slice(i + 1)}`;
    if (ch >= "A" && ch <= "Z") return `${name.slice(0, i)}${ch.toLowerCase()}${name.slice(i + 1)}`;
  }
  return undefined;
}

function probeSamePathCaseInsensitive(existingPath: string): boolean | undefined {
  const name = basename(existingPath);
  const flipped = flipFirstAsciiLetter(name);
  if (!flipped) return undefined;
  const altPath = join(dirname(existingPath), flipped);
  try {
    const origStat = lstatSync(existingPath, { throwIfNoEntry: false });
    if (!origStat || origStat.isSymbolicLink()) return undefined;
    const altStat = lstatSync(altPath, { throwIfNoEntry: false });
    if (!altStat) return false;
    if (altStat.isSymbolicLink()) return undefined;
    return realpathSync.native(existingPath) === realpathSync.native(altPath);
  } catch {
    return undefined;
  }
}

/**
 * 纯只读探测目标目录所在卷是否大小写不敏感（结果按目录缓存）：
 * 沿最深已存在祖先向上查找首个含 ASCII 字母的非软链条目，用 `realpathSync.native` 对比大小写翻转路径，
 * 不创建临时文件，也不会在大小写敏感 FS 上误判硬链。
 */
function isDirectoryCaseInsensitive(
  dirPath: string,
  cache: Map<string, boolean>,
  platform: NodeJS.Platform = process.platform,
): boolean {
  let current = resolve(dirPath);
  while (true) {
    const cached = cache.get(current);
    if (cached !== undefined) return cached;
    const st = lstatSync(current, { throwIfNoEntry: false });
    if (st && st.isDirectory()) break;
    const parent = dirname(current);
    if (parent === current) return platform === "win32";
    current = parent;
  }

  let probeDir = current;
  let detected: boolean | undefined;
  while (true) {
    const cached = cache.get(probeDir);
    if (cached !== undefined) {
      detected = cached;
      break;
    }
    detected = probeSamePathCaseInsensitive(probeDir);
    if (detected !== undefined) break;
    try {
      for (const name of readdirSync(probeDir)) {
        const res = probeSamePathCaseInsensitive(join(probeDir, name));
        if (res !== undefined) {
          detected = res;
          break;
        }
      }
    } catch {
      // ignore unreadable dir and continue climbing
    }
    if (detected !== undefined) break;
    const parent = dirname(probeDir);
    if (parent === probeDir) break;
    probeDir = parent;
  }

  const result = detected ?? platform === "win32";
  cache.set(current, result);
  cache.set(probeDir, result);
  return result;
}

/**
 * 计算与 Pi 1.10.0 `withFileMutationQueue` 一致的规范化锁键：
 * 已存在路径取 `realpathSync.native`（自动归一化软链与大小写不敏感 FS 真实大小写），
 * 不存在路径回退最深已存在祖先；在大小写不敏感目录或 `win32` 上比较键转小写。
 */
export function canonicalizeMutationLockKey(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
  caseCache?: Map<string, boolean>,
): { lockPath: string; sortKey: string } {
  const lockPath = canonicalizeExistingAncestor(filePath);
  const foldCase =
    platform === "win32" ||
    isDirectoryCaseInsensitive(dirname(lockPath), caseCache ?? new Map<string, boolean>(), platform);
  const sortKey = foldCase ? lockPath.toLowerCase() : lockPath;
  return { lockPath, sortKey };
}

/**
 * Stage 1 目录项键：保留软链自身目录项身份（不解引用叶子软链），
 * 归一化其父目录；在大小写不敏感卷上折叠整条键的大小写，使新建别名（foo.txt / FOO.TXT）共享同一键。
 */
function canonicalizeEntryKey(
  absPath: string,
  caseCache: Map<string, boolean>,
  platform: NodeJS.Platform,
): string {
  const parentCanonical = canonicalizeExistingAncestor(dirname(absPath));
  const entryPath = join(parentCanonical, basename(absPath));
  const entryStat = lstatEntry(entryPath, absPath);
  let keyPath = entryPath;
  if (entryStat !== undefined && !entryStat.isSymbolicLink()) {
    try {
      keyPath = realpathSync.native(entryPath);
    } catch {
      keyPath = entryPath;
    }
  }
  return isDirectoryCaseInsensitive(parentCanonical, caseCache, platform) ? keyPath.toLowerCase() : keyPath;
}

/**
 * Stage 1 内容键：解析到实体目标文件的规范化路径，并在大小写不敏感卷上折叠大小写。
 */
function canonicalizeContentKey(
  absPath: string,
  caseCache: Map<string, boolean>,
  platform: NodeJS.Platform,
): string {
  const canonical = canonicalizeExistingAncestor(absPath);
  return isDirectoryCaseInsensitive(dirname(canonical), caseCache, platform) ? canonical.toLowerCase() : canonical;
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

function assertEntryVacant(
  absPath: string,
  entryKey: string,
  displayPath: string,
  entryState: EntryStateMap,
): void {
  if (entryState.has(entryKey)) {
    if (entryState.get(entryKey)!.kind !== "absent") {
      throw new Error(`apply_patch 补丁存在同补丁路径冲突：重复写入或覆盖目标 ${displayPath}`);
    }
    return;
  }
  const onDisk = lstatEntry(absPath, displayPath);
  if (onDisk !== undefined) {
    throw new Error(
      `apply_patch 拒绝静默覆盖已存在路径：${displayPath}（若需修改已有文件请改用 *** Update File:，若需整文件覆盖请改用 write，或先在本补丁中显式 *** Delete File:）`,
    );
  }
}

function resolveExistingEntry(
  absPath: string,
  entryKey: string,
  displayPath: string,
  forDelete: boolean,
  entryState: EntryStateMap,
  caseCache: Map<string, boolean>,
  platform: NodeJS.Platform,
): Exclude<EntryState, { kind: "absent" }> {
  if (entryState.has(entryKey)) {
    const existing = entryState.get(entryKey)!;
    if (existing.kind === "absent") {
      throw new Error(
        forDelete
          ? `apply_patch 找不到待删除文件：${displayPath}（已在本补丁中被删除或移走）`
          : `apply_patch 目标文件已在本补丁前置步骤中被删除或移走：${displayPath}`,
      );
    }
    return existing;
  }

  const lstat = lstatEntry(absPath, displayPath);
  if (lstat === undefined) {
    throw new Error(forDelete ? `apply_patch 找不到待删除文件：${displayPath}` : `apply_patch 找不到目标文件：${displayPath}`);
  }
  if (lstat.isDirectory()) {
    throw new Error(forDelete ? `apply_patch 拒绝删除目录：${displayPath}` : `apply_patch 拒绝修改目录：${displayPath}`);
  }

  if (lstat.isSymbolicLink()) {
    if (forDelete) {
      // 删除软链只移除链接目录项本身，允许删除悬空软链
      return { kind: "symlink", targetContentKey: "", targetAbs: "" };
    }
    let targetStat: Stats;
    try {
      targetStat = statSync(absPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        throw new Error(`apply_patch 目标为悬空软链，无法读取：${displayPath}`);
      }
      throw error;
    }
    if (targetStat.isDirectory()) throw new Error(`apply_patch 拒绝修改目录：${displayPath}`);
    if (!targetStat.isFile()) throw new Error(`apply_patch 拒绝修改非常规文件：${displayPath}`);
    const targetAbs = realpathSync.native(absPath);
    const targetContentKey = canonicalizeContentKey(targetAbs, caseCache, platform);
    const entry: EntryState = { kind: "symlink", targetContentKey, targetAbs };
    entryState.set(entryKey, entry);
    return entry;
  }

  if (!forDelete && !lstat.isFile()) {
    throw new Error(`apply_patch 拒绝修改非常规文件：${displayPath}`);
  }
  const contentKey = canonicalizeContentKey(absPath, caseCache, platform);
  const entry: EntryState = { kind: "file", contentKey, mode: lstat.mode & 0o777 };
  entryState.set(entryKey, entry);
  return entry;
}

function readTargetContent(
  contentKey: string,
  targetAbs: string,
  displayPath: string,
  contentState: ContentStateMap,
): ContentEntry {
  if (contentState.has(contentKey)) {
    const entry = contentState.get(contentKey);
    if (entry === null || entry === undefined) {
      throw new Error(`apply_patch 目标文件已在本补丁前置步骤中被删除或移走：${displayPath}`);
    }
    return entry;
  }

  const stat = statSync(targetAbs);
  if (stat.isDirectory()) throw new Error(`apply_patch 拒绝修改目录：${displayPath}`);
  if (!stat.isFile()) throw new Error(`apply_patch 拒绝修改非常规文件：${displayPath}`);

  let content: string;
  try {
    // fatal: 非法 UTF-8 直接报错；ignoreBOM: 保留 BOM 字符以保证字节级往返一致
    content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(targetAbs));
  } catch (error) {
    if (error instanceof TypeError) {
      throw new Error(`apply_patch 拒绝修改非 UTF-8 或二进制文件：${displayPath}`);
    }
    throw error;
  }
  const loaded: ContentEntry = { content, mode: stat.mode & 0o777 };
  contentState.set(contentKey, loaded);
  return loaded;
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

  const caseCache = new Map<string, boolean>();
  const bySortKey = new Map<string, string>();
  for (const path of paths) {
    const { lockPath, sortKey } = canonicalizeMutationLockKey(path, platform, caseCache);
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
 * - Stage 1（持锁后、写盘前）：解析并在双层虚拟文件系统（目录项层 + 实体内容层）上完整校验与试算，任何失败零磁盘写入；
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
  const platform = deps.platform ?? process.platform;
  const plan = parseApplyPatchPlan(input?.patch, cwd);

  return withSortedFileMutationQueues(
    plan.targetPaths,
    deps.withFileMutationQueue,
    async () => {
      throwIfAborted(signal);

      // ---- Stage 1：双层虚拟文件系统试算 ----
      const caseCache = new Map<string, boolean>();
      const entryState: EntryStateMap = new Map();
      const contentState: ContentStateMap = new Map();
      const actions: DiskAction[] = [];
      const changes: ApplyPatchChange[] = [];

      for (const op of plan.operations) {
        const absPath = resolve(cwd, op.path);
        const entryKey = canonicalizeEntryKey(absPath, caseCache, platform);

        if (op.kind === "add") {
          assertEntryVacant(absPath, entryKey, op.path, entryState);
          entryState.set(entryKey, { kind: "file", contentKey: entryKey });
          contentState.set(entryKey, { content: op.content });
          actions.push({ kind: "write", absPath, content: op.content, mode: undefined });
          changes.push({ status: "A", path: op.path });
          continue;
        }

        if (op.kind === "delete") {
          const existing = resolveExistingEntry(absPath, entryKey, op.path, true, entryState, caseCache, platform);
          entryState.set(entryKey, { kind: "absent" });
          if (existing.kind === "file") {
            contentState.set(existing.contentKey, null);
          }
          actions.push({ kind: "delete", absPath });
          changes.push({ status: "D", path: op.path });
          continue;
        }

        const existing = resolveExistingEntry(absPath, entryKey, op.path, false, entryState, caseCache, platform);
        const isSymlink = existing.kind === "symlink";
        const targetContentKey = isSymlink ? existing.targetContentKey : existing.contentKey;
        const targetAbs = isSymlink ? existing.targetAbs : absPath;
        const current = readTargetContent(targetContentKey, targetAbs, op.path, contentState);
        const nextContent = applyUpdateChunks(current.content, op.chunks, op.path);
        const writeMode = isSymlink ? undefined : current.mode;

        if (op.moveTo === undefined || resolve(cwd, op.moveTo) === absPath) {
          contentState.set(targetContentKey, { content: nextContent, mode: current.mode });
          actions.push({ kind: "write", absPath, content: nextContent, mode: writeMode });
          changes.push({ status: "M", path: op.path });
          continue;
        }

        const dstAbs = resolve(cwd, op.moveTo);
        const dstEntryKey = canonicalizeEntryKey(dstAbs, caseCache, platform);
        const caseOnlyRename = !isSymlink && dstEntryKey === entryKey;

        if (!caseOnlyRename) {
          assertEntryVacant(dstAbs, dstEntryKey, op.moveTo, entryState);
        }

        entryState.set(entryKey, { kind: "absent" });
        if (!isSymlink && !caseOnlyRename) {
          contentState.set(existing.contentKey, null);
        }
        entryState.set(dstEntryKey, { kind: "file", contentKey: dstEntryKey, mode: current.mode });
        contentState.set(dstEntryKey, { content: nextContent, mode: current.mode });
        actions.push({
          kind: "moveWrite",
          srcAbs: absPath,
          dstAbs,
          content: nextContent,
          mode: current.mode,
          caseOnlyRename,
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
    platform,
  );
}
