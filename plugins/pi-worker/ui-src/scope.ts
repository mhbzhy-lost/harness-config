/**
 * 监控面板作用域与标题展示的纯逻辑模块（无 React/DOM 依赖，便于 node --test 单测）。
 *
 * 核心约定：
 * - parentSessionId 存在时严格锁定为 session 模式，仅按会话过滤（不叠加 cwd），
 *   避免漏掉同会话在 git worktree 等其他目录派发的任务；
 * - 首屏 ontoolinput 即可解析作用域，杜绝无作用域抢跑快照导致跨会话混入。
 */

export interface ScopeTaskLike {
  taskId: string;
  cwd: string;
  parentSessionId?: string;
  title?: string;
  parentSessionTitle?: string;
  status: string;
  roundCount: number;
  turnCount: number;
  updatedAt: string;
  lastActivityAt: string;
}

export interface ScopeGroupLike {
  groupKey: string;
  parentSessionId: string | null;
  parentSessionTitle?: string | null;
  cwd: string;
  runningCount: number;
  latestActivityAt: string;
  tasks: ScopeTaskLike[];
}

export interface MonitorScope {
  parentSessionId: string | null;
  parentSessionTitle: string | null;
  cwd: string | null;
}

export type ScopeMode = "session" | "cwd" | "all";

export interface ParsedToolInput {
  scope: MonitorScope;
  taskId: string | null;
}

export const EMPTY_SCOPE: MonitorScope = {
  parentSessionId: null,
  parentSessionTitle: null,
  cwd: null,
};

/** 会话锁定态低频轮询间隔：保证同会话后续新派发任务自动出现 */
export const LOCKED_IDLE_POLL_MS = 2500;
/**
 * 会话锁定且全空闲时的阶梯退避：连续无变更轮询越多，间隔越长。
 * idleStreak < 3 → 2500ms；< 6 → 5000ms；>= 6 → 10000ms。
 * 任意变更（任务列表/当前任务/新事件/切换/手动刷新/恢复可见）都会把计数归零。
 */
export const LOCKED_IDLE_BACKOFF_MS = [2500, 5000, 10000] as const;
/** 首屏兜底快照延迟：仅在既无 ontoolinput 也无 ontoolresult 时触发一次 */
export const INITIAL_FALLBACK_MS = 600;

function trimmedString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** 解析 ontoolinput 的 params（{ arguments?: Record<string, unknown> }），提前锁定作用域 */
export function parseToolInputScope(params: unknown): ParsedToolInput {
  const rawArgs = params && typeof params === "object"
    ? (params as { arguments?: unknown }).arguments
    : undefined;
  const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
    ? rawArgs as Record<string, unknown>
    : {};
  return {
    scope: {
      parentSessionId: trimmedString(args.parentSessionId),
      parentSessionTitle: trimmedString(args.parentSessionTitle),
      cwd: trimmedString(args.cwd),
    },
    taskId: trimmedString(args.taskId),
  };
}

export function resolveScopeMode(scope: MonitorScope): ScopeMode {
  if (scope.parentSessionId) return "session";
  if (scope.cwd) return "cwd";
  return "all";
}

/** parentSessionId 存在即严格锁定单会话，禁止切到 cwd/all（全局查看走左侧栏 global 入口） */
export function isSessionLocked(scope: MonitorScope): boolean {
  return Boolean(scope.parentSessionId);
}

export function shortDir(cwd: string): string {
  const parts = cwd.replace(/\/+$/, "").split("/");
  return parts[parts.length - 1] || cwd;
}

export function truncateLabel(text: string, maxChars: number): string {
  return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
}

/** 会话徽章：优先会话标题，无标题回退 “会话 <id8>” */
export function formatSessionBadge(
  parentSessionId: string,
  parentSessionTitle?: string | null,
): string {
  const title = parentSessionTitle?.trim();
  return title || `会话 ${parentSessionId.slice(0, 8)}`;
}

/** 下拉任务项：[status] 标题（或目录名）· R轮 T轮 (id8)，标题过长截断保持紧凑 */
export function formatTaskOptionLabel(task: ScopeTaskLike): string {
  const label = truncateLabel(task.title?.trim() || shortDir(task.cwd), 40);
  return `[${task.status}] ${label} · R${task.roundCount} T${task.turnCount} (${task.taskId.slice(0, 8)})`;
}

/** 分组标签：优先会话标题（${title} · ${dir}），无标题回退 ${dir} · 会话 ${id8} */
export function formatGroupLabel(group: ScopeGroupLike): string {
  const dir = shortDir(group.cwd);
  const title = group.parentSessionTitle?.trim();
  const head = group.parentSessionId
    ? title
      ? `${truncateLabel(title, 32)} · ${dir}`
      : `${dir} · 会话 ${group.parentSessionId.slice(0, 8)}`
    : `${dir} · 未标记会话`;
  const running = group.runningCount > 0 ? ` · ${group.runningCount} 运行中` : "";
  return `${head} (${group.tasks.length}${running})`;
}

/** 服务端未返回 groups 时的前端兜底分组（与 store.groupTasksByParentSession 同规则） */
export function fallbackGroupTasks(list: ScopeTaskLike[]): ScopeGroupLike[] {
  const map = new Map<string, ScopeGroupLike>();
  const titleActivityByKey = new Map<string, string>();
  for (const t of list) {
    const pid = t.parentSessionId?.trim() || null;
    const key = pid ? `session:${pid}` : `cwd:${t.cwd}`;
    const activity = t.lastActivityAt || t.updatedAt;
    let grp = map.get(key);
    if (!grp) {
      grp = {
        groupKey: key,
        parentSessionId: pid,
        parentSessionTitle: null,
        cwd: t.cwd,
        runningCount: 0,
        latestActivityAt: activity,
        tasks: [],
      };
      map.set(key, grp);
    }
    const sessionTitle = t.parentSessionTitle?.trim();
    if (sessionTitle && activity.localeCompare(titleActivityByKey.get(key) ?? "") >= 0) {
      grp.parentSessionTitle = sessionTitle;
      titleActivityByKey.set(key, activity);
    }
    grp.tasks.push(t);
    if (t.status === "running") grp.runningCount += 1;
    if (activity.localeCompare(grp.latestActivityAt) > 0) {
      grp.latestActivityAt = activity;
      grp.cwd = t.cwd;
    }
  }
  return [...map.values()];
}

/** 快照过滤参数：session 模式仅传 parentSessionId（不叠加 cwd）；cwd 模式仅传 cwd */
export function buildSnapshotScopeArgs(
  mode: ScopeMode,
  scope: MonitorScope,
): Record<string, unknown> {
  if (mode === "session" && scope.parentSessionId) {
    return {
      parentSessionId: scope.parentSessionId,
      ...(scope.parentSessionTitle ? { parentSessionTitle: scope.parentSessionTitle } : {}),
    };
  }
  if (mode === "cwd" && scope.cwd) {
    return { cwd: scope.cwd };
  }
  return {};
}

/** 对话面判定：按 AGY MCP Apps 契约，左侧栏 global 视图无所属对话，不提供 message / updateModelContext */
export function isConversationSurface(hostCapabilities: unknown): boolean {
  if (!hostCapabilities || typeof hostCapabilities !== "object") return false;
  const caps = hostCapabilities as { message?: unknown; updateModelContext?: unknown };
  return Boolean(caps.message || caps.updateModelContext);
}

export interface ToolResultScopeDecision {
  nextScope: MonitorScope;
  /** 是否应用这份 payload 的任务列表与事件流 */
  acceptPayload: boolean;
  /** payload 无作用域但本地已锁定会话：忽略 payload 并按已锁定会话重拉 */
  preservePreviousSession: boolean;
  /** 对话面未锁定收到空作用域 payload：其 groups 可作为「选择要绑定的会话」候选列表 */
  keepAsAvailableGroups: boolean;
}

/**
 * ontoolresult 作用域决策：
 * - 入参带 parentSessionId → 锁定该会话（同会话且服务端无标题时保留已锁定标题）；
 * - 入参无 parentSessionId 但本地已锁定 → 拒绝降级回 all；
 * - 两者均空：对话面 fail-closed 清空，global 视图允许全量。
 */
export function mergeToolResultScope(
  prevScope: MonitorScope,
  incomingScope: MonitorScope | null | undefined,
  inConversationSurface: boolean,
): ToolResultScopeDecision {
  const incomingPid = incomingScope?.parentSessionId ?? null;
  if (incomingPid) {
    const title = incomingScope?.parentSessionTitle?.trim()
      ?? (prevScope.parentSessionId === incomingPid ? prevScope.parentSessionTitle : null);
    return {
      nextScope: {
        parentSessionId: incomingPid,
        parentSessionTitle: title || null,
        cwd: incomingScope?.cwd ?? null,
      },
      acceptPayload: true,
      preservePreviousSession: false,
      keepAsAvailableGroups: false,
    };
  }
  if (prevScope.parentSessionId) {
    return { nextScope: prevScope, acceptPayload: false, preservePreviousSession: true, keepAsAvailableGroups: false };
  }
  if (inConversationSurface) {
    // fail-closed：不展示任何其他会话任务/事件流，但保留 groups 作为可选会话列表
    return { nextScope: EMPTY_SCOPE, acceptPayload: false, preservePreviousSession: false, keepAsAvailableGroups: true };
  }
  return {
    nextScope: incomingScope ?? EMPTY_SCOPE,
    acceptPayload: true,
    preservePreviousSession: false,
    keepAsAvailableGroups: false,
  };
}

/** ontoolinput 是否允许立刻抢跑快照：对话面必须已有会话 id，否则等待 ontoolresult */
export function shouldPollOnToolInput(
  parsed: ParsedToolInput,
  prevScope: MonitorScope,
  inConversationSurface: boolean,
): boolean {
  if (inConversationSurface) {
    return Boolean(parsed.scope.parentSessionId || prevScope.parentSessionId);
  }
  return true;
}

/** 发快照前的最后一道闸：对话面仅允许带 parentSessionId 的 session 模式 */
export function canFetchSnapshot(mode: ScopeMode, scope: MonitorScope, inConversationSurface: boolean): boolean {
  if (inConversationSurface) {
    return mode === "session" && Boolean(scope.parentSessionId);
  }
  return true;
}

/**
 * 连接后 600ms 兜底：global 视图发一次全量快照；对话面未锁定时仅允许 listSessionsOnly 轻量会话列表。
 * 任一 ontoolinput / ontoolresult 到达即取消。
 */
export function shouldScheduleInitialFallback(_inConversationSurface: boolean): boolean {
  return true;
}

/** 兜底请求是否仅拉会话列表（对话面未锁定不得发无作用域全量快照） */
export function initialFallbackListSessionsOnly(
  inConversationSurface: boolean,
  sessionLocked: boolean,
): boolean {
  return inConversationSurface && !sessionLocked;
}

/**
 * 未锁定对话面的可选会话列表：仅保留带 parentSessionId 的分组，不混入未标记会话的任务；
 * 排序：suggestedSessionId 置顶（最近对话）→ 运行中优先 → latestActivityAt 倒序。
 */
export function pickAvailableGroups(
  groups: readonly ScopeGroupLike[] | null | undefined,
  suggestedSessionId?: string | null,
): ScopeGroupLike[] {
  const suggested = suggestedSessionId?.trim() || null;
  const rank = (g: ScopeGroupLike): number => (suggested && g.parentSessionId === suggested ? 0 : 1);
  return (groups ?? [])
    .filter((g) => Boolean(g.parentSessionId?.trim()))
    .slice()
    .sort((a, b) =>
      rank(a) - rank(b)
      || Number(b.runningCount > 0) - Number(a.runningCount > 0)
      || (b.latestActivityAt || "").localeCompare(a.latestActivityAt || ""));
}

/** 快捷列表/切换器是否展示「最近对话」标签 */
export function isSuggestedGroup(group: ScopeGroupLike, suggestedSessionId?: string | null): boolean {
  const suggested = suggestedSessionId?.trim();
  return Boolean(suggested && group.parentSessionId === suggested);
}

/** 自动聚焦：优先最新运行中任务，否则列表首个（列表已按活跃倒序） */
export function pickAutoFocusTaskId(tasks: readonly ScopeTaskLike[]): string | null {
  return tasks.find((t) => t.status === "running")?.taskId ?? tasks[0]?.taskId ?? null;
}

/** 轮询节奏：hasMore 80ms / running 500ms / needs_input 3s / 会话锁定空闲阶梯退避（2.5s→5s→10s），否则停 */
export function resolvePollDelayMs(input: {
  hasMore: boolean;
  taskStatus?: string | null;
  tasks: readonly ScopeTaskLike[];
  sessionLocked: boolean;
  /** 可选：连续空闲无变更轮询次数（默认 0，向后兼容既有调用） */
  idleStreak?: number;
}): number | null {
  if (input.hasMore) return 80;
  if (input.taskStatus === "running") return 500;
  if (input.taskStatus === "needs_input") return 3000;
  if (!input.taskStatus && input.tasks.some((t) => t.status === "running")) return 1500;
  if (input.sessionLocked) {
    const streak = input.idleStreak ?? 0;
    if (streak < 3) return LOCKED_IDLE_BACKOFF_MS[0];
    if (streak < 6) return LOCKED_IDLE_BACKOFF_MS[1];
    return LOCKED_IDLE_BACKOFF_MS[2];
  }
  return null;
}
