/**
 * 监控快照字段级相等比较（纯函数，无 React/DOM 依赖，便于 node --test 单测）。
 *
 * 轮询返回的 payload 每轮都是全新 JSON 对象引用；若内容无变化仍无脑 setState，
 * 会导致整棵组件树每轮空转重渲染。这里对 tasks / groups / currentTask 做轻量
 * 字段级比较：内容相等返回 true（调用方跳过 setState），任一字段变化返回 false。
 */

import type { ScopeGroupLike, ScopeTaskLike } from "./scope.ts";

/** 任务摘要（服务端 TaskSummary 的 UI 侧最小结构，含可选扩展字段） */
export interface TaskSummaryLike extends ScopeTaskLike {
  lastTool?: string | null;
  createdAt?: string;
  question?: string | null;
  error?: string | null;
}

export interface TaskGroupLike extends Omit<ScopeGroupLike, "tasks"> {
  tasks: TaskSummaryLike[];
}

export interface ExecutedCommandLike {
  round: number;
  startSeq: number;
  endSeq: number;
  command: string;
  isError: boolean;
  durationMs?: number;
}

export interface FallbackAttemptLike {
  attempt: number;
  round: number;
  provider?: string;
  model?: string;
  thinking?: string;
  category: string;
  error: string;
  timestamp: string;
}

/** 当前任务详情（服务端 TaskRecord 中 UI 消费/展示的关键字段） */
export interface TaskRecordLike extends TaskSummaryLike {
  tier?: string;
  readOnly?: boolean;
  model?: string;
  provider?: string;
  thinking?: string;
  summary?: string | null;
  prompt?: string;
  stopReason?: string | null;
  exitCode?: number | null;
  options?: readonly string[];
  verifiedCommands?: readonly string[];
  gitChanges?: readonly string[];
  executedCommands?: readonly ExecutedCommandLike[];
  fallbackAttempts?: readonly FallbackAttemptLike[];
}

function sameNullableString(a: string | null | undefined, b: string | null | undefined): boolean {
  return (a ?? null) === (b ?? null);
}

function sameStringArray(
  a: readonly string[] | null | undefined,
  b: readonly string[] | null | undefined,
): boolean {
  const left = a ?? [];
  const right = b ?? [];
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function sameExecutedCommands(
  a: readonly ExecutedCommandLike[] | null | undefined,
  b: readonly ExecutedCommandLike[] | null | undefined,
): boolean {
  const left = a ?? [];
  const right = b ?? [];
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const x = left[i];
    const y = right[i];
    if (
      x.round !== y.round
      || x.startSeq !== y.startSeq
      || x.endSeq !== y.endSeq
      || x.command !== y.command
      || x.isError !== y.isError
      || (x.durationMs ?? null) !== (y.durationMs ?? null)
    ) {
      return false;
    }
  }
  return true;
}

function sameFallbackAttempts(
  a: readonly FallbackAttemptLike[] | null | undefined,
  b: readonly FallbackAttemptLike[] | null | undefined,
): boolean {
  const left = a ?? [];
  const right = b ?? [];
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const x = left[i];
    const y = right[i];
    if (
      x.attempt !== y.attempt
      || x.round !== y.round
      || !sameNullableString(x.provider, y.provider)
      || !sameNullableString(x.model, y.model)
      || !sameNullableString(x.thinking, y.thinking)
      || x.category !== y.category
      || x.error !== y.error
      || x.timestamp !== y.timestamp
    ) {
      return false;
    }
  }
  return true;
}

/** 单个任务摘要的关键展示字段比较 */
export function taskSummaryEqual(a: TaskSummaryLike, b: TaskSummaryLike): boolean {
  if (a === b) return true;
  return a.taskId === b.taskId
    && a.cwd === b.cwd
    && sameNullableString(a.parentSessionId, b.parentSessionId)
    && sameNullableString(a.title, b.title)
    && sameNullableString(a.parentSessionTitle, b.parentSessionTitle)
    && a.status === b.status
    && a.roundCount === b.roundCount
    && a.turnCount === b.turnCount
    && a.updatedAt === b.updatedAt
    && a.lastActivityAt === b.lastActivityAt
    && sameNullableString(a.lastTool, b.lastTool)
    && (a.createdAt ?? null) === (b.createdAt ?? null)
    && sameNullableString(a.question, b.question)
    && sameNullableString(a.error, b.error);
}

/** 任务列表比较：长度与逐项字段相等即视为无变化（可跳过 setTasks） */
export function taskSummariesEqual(
  a: readonly TaskSummaryLike[],
  b: readonly TaskSummaryLike[],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!taskSummaryEqual(a[i], b[i])) return false;
  }
  return true;
}

/** 分组列表比较：组级字段 + 组内任务列表逐项相等（可跳过 setGroups） */
export function taskGroupsEqual(
  a: readonly TaskGroupLike[],
  b: readonly TaskGroupLike[],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (
      x.groupKey !== y.groupKey
      || x.parentSessionId !== y.parentSessionId
      || !sameNullableString(x.parentSessionTitle, y.parentSessionTitle)
      || x.cwd !== y.cwd
      || x.runningCount !== y.runningCount
      || x.latestActivityAt !== y.latestActivityAt
      || !taskSummariesEqual(x.tasks, y.tasks)
    ) {
      return false;
    }
  }
  return true;
}

/** 当前任务详情比较：null/undefined 视为同一空态；关键展示字段与证据数组逐项相等 */
export function taskRecordsEqual(
  a: TaskRecordLike | null | undefined,
  b: TaskRecordLike | null | undefined,
): boolean {
  const left = a ?? null;
  const right = b ?? null;
  if (left === right) return true;
  if (!left || !right) return false;
  return taskSummaryEqual(left, right)
    && sameNullableString(left.tier, right.tier)
    && (left.readOnly ?? false) === (right.readOnly ?? false)
    && sameNullableString(left.model, right.model)
    && sameNullableString(left.provider, right.provider)
    && sameNullableString(left.thinking, right.thinking)
    && sameNullableString(left.summary, right.summary)
    && sameNullableString(left.prompt, right.prompt)
    && sameNullableString(left.stopReason, right.stopReason)
    && (left.exitCode ?? null) === (right.exitCode ?? null)
    && sameStringArray(left.options, right.options)
    && sameStringArray(left.verifiedCommands, right.verifiedCommands)
    && sameStringArray(left.gitChanges, right.gitChanges)
    && sameExecutedCommands(left.executedCommands, right.executedCommands)
    && sameFallbackAttempts(left.fallbackAttempts, right.fallbackAttempts);
}