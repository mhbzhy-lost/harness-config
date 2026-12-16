import { spawn } from "node:child_process";
import { accessSync, constants, lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  NON_ATOMIC_NOTICE,
  formatApplyPatchError,
  parseApplyPatchOutput,
  parseApplyPatchPlan,
  reconcileApplyPatchChanges,
  truncateToolText,
  type ApplyPatchChange,
} from "./patch.ts";

export type FileMutationQueueFn = <T>(filePath: string, fn: () => Promise<T>) => Promise<T>;

export interface ApplyPatchRunnerDeps {
  binaryPath?: string;
  env?: NodeJS.ProcessEnv;
  withFileMutationQueue?: FileMutationQueueFn;
  spawnProcess?: typeof spawn;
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

const ABORT_KILL_GRACE_MS = 2000;

/**
 * 计算与 Pi 1.10.0 `withFileMutationQueue` 一致的规范化锁键：
 * 已存在路径取 `realpathSync.native`（自动归一化软链与大小写不敏感 FS 真实大小写），
 * `ENOENT`/`ENOTDIR` 回退到 `resolve(filePath)`，`win32` 比较键转小写。
 */
export function canonicalizeMutationLockKey(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): { lockPath: string; sortKey: string } {
  const resolved = resolve(filePath);
  let lockPath = resolved;
  try {
    lockPath = realpathSync.native(resolved);
  } catch (error: any) {
    if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") {
      throw error;
    }
  }
  const sortKey = platform === "win32" ? lockPath.toLowerCase() : lockPath;
  return { lockPath, sortKey };
}

export function resolveApplyPatchBinary(options: { binaryPath?: string; env?: NodeJS.ProcessEnv } = {}): string {
  const env = options.env ?? process.env;
  const repoBin = resolve(dirname(fileURLToPath(import.meta.url)), "../../bin/apply_patch");
  const agentDir = env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  const agentBin = join(agentDir, "bin", "apply_patch");

  const candidates = [options.binaryPath, env.PI_APPLY_PATCH_BIN, repoBin, agentBin].filter(
    (item): item is string => typeof item === "string" && item.trim() !== "",
  );

  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // try next candidate
    }
  }

  throw new Error(`找不到可执行的 apply_patch 二进制（已检查：${candidates.join(", ")}）`);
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

function runBinaryWithStdin(
  binaryPath: string,
  patch: string,
  cwd: string,
  spawnProcess: typeof spawn,
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string; exitCode: number | null; aborted: boolean }> {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(new Error("apply_patch 已取消（AbortSignal）"));
      return;
    }

    const child = spawnProcess(binaryPath, [], {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;
    let aborted = false;
    let killTimer: NodeJS.Timeout | undefined;

    const cleanup = () => {
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
    };

    const onAbort = () => {
      aborted = true;
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore if already exited
      }
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }, ABORT_KILL_GRACE_MS);
      killTimer.unref?.();
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });

    // 防止子进程提前退出导致 stdin EPIPE 触发未捕获异常
    child.stdin?.on("error", () => {});

    child.on("error", (err: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err?.code === "ENOEXEC") {
        rejectPromise(
          new Error(
            `apply_patch 启动失败（ENOEXEC，二进制与当前平台/架构不兼容；请设置 PI_APPLY_PATCH_BIN 指向本机构建）：${err.message}`,
          ),
        );
        return;
      }
      rejectPromise(new Error(`apply_patch 启动失败：${err.message}`));
    });

    child.on("close", (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise({
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        exitCode,
        aborted,
      });
    });

    const payload = patch.endsWith("\n") ? patch : `${patch}\n`;
    child.stdin?.end(payload, "utf8");
  });
}

export async function executeApplyPatch(
  input: { patch: string },
  ctx: { cwd: string },
  deps: ApplyPatchRunnerDeps = {},
  signal?: AbortSignal,
): Promise<ApplyPatchToolResult> {
  if (signal?.aborted) {
    throw new Error("apply_patch 已取消（AbortSignal）");
  }

  const cwd = ctx?.cwd || process.cwd();
  const plan = parseApplyPatchPlan(input?.patch, cwd);
  const binaryPath = resolveApplyPatchBinary({ binaryPath: deps.binaryPath, env: deps.env });
  const spawnProcess = deps.spawnProcess ?? spawn;

  return withSortedFileMutationQueues(
    plan.targetPaths,
    deps.withFileMutationQueue,
    async () => {
      if (signal?.aborted) {
        throw new Error("apply_patch 已取消（AbortSignal）");
      }

      // 在持有文件写锁后、调用二进制前做磁盘防覆盖预检（lstatSync 同时拦截悬空软链）
      for (const absPath of plan.mustNotExistOnDisk) {
        if (lstatSync(absPath, { throwIfNoEntry: false }) !== undefined) {
          const displayPath = relative(cwd, absPath) || absPath;
          throw new Error(
            `apply_patch 拒绝静默覆盖已存在路径：${displayPath}（若需修改已有文件请改用 *** Update File:，若需整文件覆盖请改用 write，或先在本补丁中显式 *** Delete File:）`,
          );
        }
      }

      const result = await runBinaryWithStdin(binaryPath, input.patch, cwd, spawnProcess, signal);
      if (result.aborted && result.exitCode !== 0) {
        throw new Error(`apply_patch 已取消（子进程已终止）\n${NON_ATOMIC_NOTICE}`);
      }
      if (result.exitCode !== 0) {
        throw new Error(formatApplyPatchError(result.stderr, result.exitCode));
      }

      const rawOutput = result.stdout.trim();
      const rawChanges = parseApplyPatchOutput(rawOutput);
      const { changes, changedFiles, summaryLines } = reconcileApplyPatchChanges(
        rawChanges,
        plan.operations,
      );
      const baseSummary =
        summaryLines.length > 0
          ? summaryLines.join("\n")
          : rawOutput || `已应用补丁（共 ${plan.operations.length} 项文件操作）`;
      const summaryText = result.aborted
        ? `${baseSummary}\n（注：取消信号在子进程完成后到达，以上变更已全部生效）`
        : baseSummary;

      return {
        content: [{ type: "text", text: truncateToolText(summaryText) }],
        details: {
          ok: true,
          changes,
          changedFiles,
          rawOutput,
        },
      };
    },
    deps.platform,
  );
}
