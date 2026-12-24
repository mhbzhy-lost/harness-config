import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { App as McpApp } from "@modelcontextprotocol/ext-apps";
import { useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";
import { Streamdown } from "streamdown";
import type { Components } from "streamdown";
import { useStickToBottom } from "use-stick-to-bottom";
import { z } from "zod";
import { parseGitStatusFileUri } from "./git-uri.ts";
import { sliceUiEventsWindow } from "./events-window.ts";
import { createCoalescingRunner } from "./poller.ts";
import {
  EMPTY_SCOPE,
  INITIAL_FALLBACK_MS,
  buildSnapshotScopeArgs,
  canFetchSnapshot,
  fallbackGroupTasks,
  formatGroupLabel,
  formatSessionBadge,
  formatTaskOptionLabel,
  initialFallbackListSessionsOnly,
  isConversationSurface,
  isSessionLocked,
  isSuggestedGroup,
  mergeToolResultScope,
  parseToolInputScope,
  pickAvailableGroups,
  resolvePollDelayMs,
  resolveScopeMode,
  shouldPollOnToolInput,
  shouldScheduleInitialFallback,
  shortDir,
} from "./scope.ts";
import type { MonitorScope, ScopeGroupLike, ScopeMode, ScopeTaskLike } from "./scope.ts";
import {
  appendTimelineEvents,
  createTimelineState,
  finalizeTimelineRunningState,
  formatToolChildrenBadge,
  iconForEvent,
  isExpandableDetail,
  summarizeDetailPreview,
  summarizeToolChildren,
} from "./timeline.ts";
import type { TimelineEventLike, TimelineItem, TimelineState } from "./timeline.ts";
import { taskGroupsEqual, taskRecordsEqual, taskSummariesEqual } from "./snapshot-equal.ts";
import type { ExecutedCommandLike, FallbackAttemptLike } from "./snapshot-equal.ts";
import {
  clearExpandedKeys,
  collapseExpandables,
  hasExpandedItem,
  reconcileExpandedKeys,
  setExpandedKey,
} from "./collapse.ts";
import type { ExpandedKeySet } from "./collapse.ts";

type ExpandControl = {
  expanded: ExpandedKeySet;
  onToggle: (key: string) => (e: React.SyntheticEvent<HTMLDetailsElement>) => void;
};

/** <main> 滚动超过该像素数时显示“回到顶部”按钮 */
const SCROLL_TOP_THRESHOLD = 120;

interface TaskSummary extends ScopeTaskLike {}

type TaskSessionGroup = ScopeGroupLike;

interface TaskRecord extends TaskSummary {
  lastTool: string | null;
  tier?: string;
  readOnly?: boolean;
  model?: string;
  provider?: string;
  thinking?: string;
  /** 启动任务时的初始 prompt（历史任务可能缺失） */
  prompt?: string;
  summary: string | null;
  question: string | null;
  options: string[];
  verifiedCommands: string[];
  stopReason: string | null;
  exitCode: number | null;
  error: string | null;
  gitChanges: string[];
  executedCommands?: ExecutedCommandLike[];
  fallbackAttempts?: FallbackAttemptLike[];
}

interface EventsDeltaResult {
  offset: number;
  nextOffset: number;
  truncated: boolean;
  hasMore: boolean;
  events: TimelineEventLike[];
}

interface MonitorPayload {
  scope?: MonitorScope;
  tasks?: TaskSummary[];
  groups?: TaskSessionGroup[];
  task?: TaskRecord | null;
  stream?: EventsDeltaResult | null;
  /** 服务端最近前台对话（≤30 分钟），用于会话快捷列表置顶「最近对话」 */
  suggestedSessionId?: string | null;
}

const ToggleAuxPaneResultSchema = z.object({
  isError: z.boolean().optional(),
}).passthrough();

const STREAMDOWN_CONTROLS = {
  code: { copy: true, download: false },
  table: false,
  mermaid: false,
  image: false,
} as const;

const LINK_SAFETY = { enabled: false } as const;

function fmtTime(iso?: string): string {
  return iso && iso.length >= 19 ? iso.slice(11, 19) : iso || "";
}

function fmtDuration(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms)) return "";
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function CopyButton({ text, label = "复制" }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = useCallback(async (e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // 沙箱裁剪剪贴板权限时静默忽略
    }
  }, [text]);

  return (
    <button type="button" className="copy-btn" onClick={handleCopy}>
      {copied ? "已复制" : label}
    </button>
  );
}

const MarkdownView = React.memo(function MarkdownView({
  content,
  isStreaming = false,
  onOpenLink,
}: {
  content: string;
  isStreaming?: boolean;
  onOpenLink: (url: string) => void;
}) {
  const components = useMemo<Components>(() => ({
    a: ({ href, children, ...rest }) => {
      const safeHref = typeof href === "string" && /^https?:\/\//i.test(href) ? href : undefined;
      if (!safeHref) {
        return <span>{children}</span>;
      }
      return (
        <a
          {...rest}
          href={safeHref}
          target="_blank"
          rel="noopener noreferrer"
          data-streamdown="link"
          onClick={(e) => {
            e.preventDefault();
            onOpenLink(safeHref);
          }}
        >
          {children}
        </a>
      );
    },
  }), [onOpenLink]);

  return (
    <div className="md-body">
      <Streamdown
        mode={isStreaming ? "streaming" : "static"}
        isAnimating={isStreaming}
        animated={isStreaming}
        controls={STREAMDOWN_CONTROLS}
        linkSafety={LINK_SAFETY}
        components={components}
        codeBlockMaxHeight={480}
        lineNumbers={false}
      >
        {content}
      </Streamdown>
    </div>
  );
});

const ThinkingBlock = React.memo(function ThinkingBlock({ item, expand }: { item: Extract<TimelineItem, { type: "thinking" }>; expand: ExpandControl }) {
  const preview = item.text ? summarizeDetailPreview(item.text, 100) : "";
  const label = item.isStreaming
    ? `思考中 (${item.thinkingChars} chars)`
    : `思考过程 (${item.thinkingChars} chars)`;

  return (
    <details
      className="ev ev-thinking ev-expandable"
      open={expand.expanded.has(item.key)}
      onToggle={expand.onToggle(item.key)}
    >
      <summary className="ev-summary">
        <div className="ev-head">
          <span className="ev-title">
            <span className="ev-caret" aria-hidden="true" />
            {item.isStreaming && <span className="dot-pulse" />}
            <span>💭 {label}</span>
          </span>
          <span className="muted">{fmtTime(item.updatedAt)}</span>
        </div>
        {preview && <div className="ev-preview">{preview}</div>}
      </summary>
      <div className="thinking-body">
        <div className="block-toolbar">
          <span className="muted">完整思考内容</span>
          {item.text && <CopyButton text={item.text} />}
        </div>
        <pre className="ev-detail ev-code ev-thinking-text">{item.text}</pre>
      </div>
    </details>
  );
});

/** 收集工具卡自身及其所有嵌套子卡中当前已展开的 key（深度优先、顺序稳定，作为缓存签名） */
function collectExpandedToolKeys(
  item: Extract<TimelineItem, { type: "tool" }>,
  expanded: ExpandedKeySet,
  out: string[],
): void {
  if (expanded.has(item.key)) out.push(item.key);
  if (item.children) {
    for (const child of item.children) collectExpandedToolKeys(child, expanded, out);
  }
}

const toolExpandEntryCache = new WeakMap<
  ExpandControl["onToggle"],
  Map<string, { signature: string; control: ExpandControl }>
>();

/**
 * 带嵌套子调用的工具卡需要一份覆盖「自身 + 所有当前已展开子项」的 ExpandControl：
 * 嵌套子 <details> 同样以 expanded 集合受控 open，若沿用单 key 的 itemExpandControl，
 * 子卡永远读不到自己的展开态。控制对象按 item.key 缓存、以自身/子项展开签名判定复用：
 * 某张卡展开/折叠只让该卡（及其父卡链、子卡）拿到新引用，其他无关卡片仍复用旧对象，
 * 不破坏 React.memo 的局部刷新。
 */
function toolExpandControl(expand: ExpandControl, item: Extract<TimelineItem, { type: "tool" }>): ExpandControl {
  const keys: string[] = [];
  collectExpandedToolKeys(item, expand.expanded, keys);
  const signature = keys.join("\n");
  let byKey = toolExpandEntryCache.get(expand.onToggle);
  if (!byKey) {
    byKey = new Map();
    toolExpandEntryCache.set(expand.onToggle, byKey);
  }
  const cached = byKey.get(item.key);
  if (cached && cached.signature === signature) return cached.control;
  const control: ExpandControl = {
    expanded: new Set(keys),
    onToggle: expand.onToggle,
  };
  byKey.set(item.key, { signature, control });
  return control;
}

const ToolCard = React.memo(function ToolCard({
  item,
  expand,
  isNested = false,
}: {
  item: Extract<TimelineItem, { type: "tool" }>;
  expand: ExpandControl;
  /** 嵌套子卡：渲染在父卡的子调用列表中，以缩进与弱化样式区分层级 */
  isNested?: boolean;
}) {
  const isError = item.status === "error";
  const isRunning = item.status === "running";
  const dur = fmtDuration(item.durationMs);
  const icon = isRunning ? "⚙" : isError ? "✖" : item.status === "interrupted" ? "◌" : "✓";
  const children = item.children ?? [];
  // 父卡子调用统计：标题行徽章（运行中 M/N 或 ×N，失败附加错误数）+ 子工具构成汇总
  const childStats = children.length > 0 ? summarizeToolChildren(children) : null;
  const preview = item.inputPreview
    ?? (item.input ? summarizeDetailPreview(item.input, 100) : undefined)
    ?? (item.output ? summarizeDetailPreview(item.output, 100) : undefined);

  const stateClass = isError
    ? "ev ev-error"
    : isRunning
      ? "ev ev-tool_start"
      : "ev ev-tool_end";
  const nestedClass = isNested ? " ev-nested tool-child" : "";
  // 父卡即使只有嵌套子调用、没有参数/输出正文，也可展开查看子调用列表
  const hasBody = Boolean(item.input || item.output) || children.length > 0;
  const cardClass = `${stateClass}${nestedClass}${hasBody ? " ev-expandable" : ""}`;
  const badgeClass = `tool-children-badge${
    childStats && childStats.error > 0 ? " is-error" : childStats && childStats.running > 0 ? " is-running" : ""
  }`;

  const titleNode = (
    <span className="ev-title">
      {hasBody && <span className="ev-caret" aria-hidden="true" />}
      {isRunning && <span className="dot-pulse" />}
      <span>
        {/* 顶层孤儿嵌套卡：父卡不在事件窗口，以 ↳ 轻量标示其嵌套身份 */}
        {!isNested && item.parentToolCallId && (
          <span className="tool-orphan-mark" title={`父调用 ${item.parentToolCallId} 不在当前事件窗口`}>↳ </span>
        )}
        {icon} {item.toolName}{dur ? ` (${dur})` : ""}
      </span>
      {childStats && (
        <span className={badgeClass} title={childStats.composition}>
          {formatToolChildrenBadge(childStats)}
        </span>
      )}
    </span>
  );

  if (!hasBody) {
    return (
      <div className={cardClass}>
        <div className="ev-head">
          {titleNode}
          <span className="muted">{fmtTime(item.endedAt ?? item.startedAt)}</span>
        </div>
      </div>
    );
  }

  return (
    <details
      className={cardClass}
      open={expand.expanded.has(item.key)}
      onToggle={expand.onToggle(item.key)}
    >
      <summary className="ev-summary">
        <div className="ev-head">
          {titleNode}
          <span className="muted">{fmtTime(item.endedAt ?? item.startedAt)}</span>
        </div>
        {childStats ? (
          <div className="ev-preview tool-children-summary">子调用 {childStats.composition}</div>
        ) : preview ? (
          <div className="ev-preview mono">{preview}</div>
        ) : null}
      </summary>
      <div className="tool-sections">
        {childStats && (
          <div className="tool-section tool-children-section">
            <div className="block-toolbar">
              <span className="muted">子调用（{children.length}）</span>
              <span className="muted tool-children-composition">{childStats.composition}</span>
            </div>
            {/* 父子层级：每条子调用复用嵌套态 ToolCard，可独立展开查看参数与输出 */}
            <div className="tool-children">
              {children.map((child) => (
                <ToolCard key={child.key} item={child} expand={toolExpandControl(expand, child)} isNested />
              ))}
            </div>
          </div>
        )}
        {item.input && (
          <div className="tool-section">
            <div className="block-toolbar">
              <span className="muted">参数</span>
              <CopyButton text={item.input} />
            </div>
            <pre className="ev-detail ev-code">{item.input}</pre>
          </div>
        )}
        {item.output && (
          <div className="tool-section">
            <div className="block-toolbar">
              <span className="muted">{isError ? "报错输出" : "输出"}</span>
              <CopyButton text={item.output} />
            </div>
            <pre className={`ev-detail ev-code${isError ? " ev-code-error" : ""}`}>{item.output}</pre>
          </div>
        )}
      </div>
    </details>
  );
});

const AssistantCard = React.memo(function AssistantCard({
  item,
  onOpenLink,
}: {
  item: Extract<TimelineItem, { type: "assistant" }>;
  onOpenLink: (url: string) => void;
}) {
  const cls = item.isError ? "ev ev-error" : "ev ev-assistant";
  return (
    <div className={cls}>
      <div className="ev-head">
        <span className="ev-title">
          {item.isStreaming && <span className="dot-pulse" />}
          <span>💬 {item.title}</span>
        </span>
        <span className="muted">{fmtTime(item.timestamp)}</span>
      </div>
      {item.isError ? (
        <pre className="ev-detail ev-code ev-code-error">{item.text}</pre>
      ) : (
        <div className="ev-detail">
          <MarkdownView content={item.text} isStreaming={item.isStreaming} onOpenLink={onOpenLink} />
        </div>
      )}
    </div>
  );
});

const GenericEventRow = React.memo(function GenericEventRow({
  item,
  onOpenLink,
  expand,
}: {
  item: Extract<TimelineItem, { type: "event" }>;
  onOpenLink: (url: string) => void;
  expand: ExpandControl;
}) {
  if (item.kind === "turn_end") {
    return (
      <div className="turn-divider">
        <span>{item.title} · {fmtTime(item.timestamp)}</span>
      </div>
    );
  }

  const cls = item.isError ? "ev ev-error" : `ev ev-${item.kind}`;
  const icon = iconForEvent({ kind: item.kind, isError: item.isError });
  const renderBody = (text: string) => {
    if (item.kind === "status" && !item.isError) {
      return (
        <div className="ev-detail">
          <MarkdownView content={text} onOpenLink={onOpenLink} />
        </div>
      );
    }
    return <pre className={`ev-detail ev-code${item.isError ? " ev-code-error" : ""}`}>{text}</pre>;
  };

  if (item.detail && isExpandableDetail(item.detail)) {
    return (
      <details
        className={`${cls} ev-expandable`}
        open={expand.expanded.has(item.key)}
        onToggle={expand.onToggle(item.key)}
      >
        <summary className="ev-summary">
          <div className="ev-head">
            <span className="ev-title">
              <span className="ev-caret" aria-hidden="true" />
              <span>{icon} {item.title}</span>
            </span>
            <span className="muted">{fmtTime(item.timestamp)}</span>
          </div>
          <div className="ev-preview">{summarizeDetailPreview(item.detail)}</div>
        </summary>
        {renderBody(item.detail)}
      </details>
    );
  }

  return (
    <div className={cls}>
      <div className="ev-head">
        <span className="ev-title">{icon} {item.title}</span>
        <span className="muted">{fmtTime(item.timestamp)}</span>
      </div>
      {item.detail && renderBody(item.detail)}
    </div>
  );
});

/**
 * 为每个可折叠块生成稳定的 ExpandControl 引用：仅当该 key 的展开态翻转时才产生新对象，
 * 避免某张卡片展开/折叠时把随全量 expanded 集合新建的 expand 对象透传给其他未变更卡片，
 * 导致 React.memo 浅比较失效引发整树重渲染。缓存以 onToggle 函数身份为锚（WeakMap），
 * 不同面板实例天然隔离，实例释放后缓存自动回收。
 */
const itemExpandCache = new WeakMap<ExpandControl["onToggle"], Map<string, { open: boolean; control: ExpandControl }>>();

function itemExpandControl(expand: ExpandControl, key: string): ExpandControl {
  const open = expand.expanded.has(key);
  let byKey = itemExpandCache.get(expand.onToggle);
  if (!byKey) {
    byKey = new Map();
    itemExpandCache.set(expand.onToggle, byKey);
  }
  const cached = byKey.get(key);
  if (cached && cached.open === open) return cached.control;
  const control: ExpandControl = {
    expanded: open ? new Set([key]) : new Set<string>(),
    onToggle: expand.onToggle,
  };
  byKey.set(key, { open, control });
  return control;
}

/**
 * 实时进度流卡片：标题行内置「全部折叠」按钮（存在已展开块时可用），正文为时间线列表。
 * 导出供单测经 esbuild 打包后做渲染契约校验。
 */
export function TimelineCard({
  items,
  expand,
  hasExpanded,
  onCollapseAll,
  onOpenLink,
  timelineRef,
}: {
  items: TimelineItem[];
  expand: ExpandControl;
  hasExpanded: boolean;
  onCollapseAll: () => void;
  onOpenLink: (url: string) => void;
  timelineRef: React.RefObject<HTMLDivElement | null>;
}) {
  return (
    <div className="card">
      <div className="section-head">
        <div className="section-title">实时进度流 ({items.length})</div>
        <button
          id="btn-collapse-all"
          className="btn btn-collapse"
          type="button"
          disabled={!hasExpanded}
          onClick={onCollapseAll}
          title="折叠所有已展开的思考、工具与事件块"
        >
          全部折叠
        </button>
      </div>
      {items.length === 0 ? (
        <div className="muted">等待流式事件...</div>
      ) : (
        <div className="timeline" ref={timelineRef}>
          {items.map((item) => {
            if (item.type === "round") {
              return (
                <div key={item.key} className="round-divider">
                  <span>Round {item.round} · {fmtTime(item.timestamp)}</span>
                </div>
              );
            }
            if (item.type === "thinking") {
              return <ThinkingBlock key={item.key} item={item} expand={itemExpandControl(expand, item.key)} />;
            }
            if (item.type === "tool") {
              // 带 children 的工具卡需传入覆盖自身与所有已展开子项 key 的稳定 ExpandControl
              return <ToolCard key={item.key} item={item} expand={toolExpandControl(expand, item)} />;
            }
            if (item.type === "assistant") {
              return <AssistantCard key={item.key} item={item} onOpenLink={onOpenLink} />;
            }
            return (
              <GenericEventRow key={item.key} item={item} onOpenLink={onOpenLink} expand={itemExpandControl(expand, item.key)} />
            );
          })}
        </div>
      )}
    </div>
  );
}

/** 面板内部使用的 memo 版 TimelineCard；导出保持纯函数以兼容单测直接调用 */
const MemoTimelineCard = React.memo(TimelineCard);

function MonitorApp() {
  const [tasks, setTasks] = useState<TaskSummary[]>([]);
  const [groups, setGroups] = useState<TaskSessionGroup[]>([]);
  const [initialScope, setInitialScope] = useState<MonitorScope>(EMPTY_SCOPE);
  const [scopeMode, setScopeMode] = useState<ScopeMode>("all");
  const [selectedGroupKey, setSelectedGroupKey] = useState<string | null>(null);
  const [currentTask, setCurrentTask] = useState<TaskRecord | null>(null);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [events, setEvents] = useState<TimelineEventLike[]>([]);
  // 当前任务事件流是否仍有未拉取分页（追赶态）：最新卡片尚未追回，展开集合暂不剔除滑出窗口的 key
  const [streamHasMore, setStreamHasMore] = useState(false);
  // 用户点击展开的可折叠块 key 集合；<details> 以该集合受控 open，「全部折叠」时清空
  const [expandedKeys, setExpandedKeys] = useState<ExpandedKeySet>(() => new Set());
  const [loadingInitial, setLoadingInitial] = useState(true);
  const [cancelling, setCancelling] = useState(false);
  const [steerText, setSteerText] = useState("");
  const [steerSending, setSteerSending] = useState(false);
  const [steerNotice, setSteerNotice] = useState<string | null>(null);
  const [steerError, setSteerError] = useState<string | null>(null);
  // 是否处于对话内侧面板：连接就绪前按 fail-closed 视为 true，禁止无作用域全量快照
  const [inConversationSurface, setInConversationSurface] = useState(true);
  const [showScrollTop, setShowScrollTop] = useState(false);
  // 对话面未锁定时的可选会话列表（仅含带 parentSessionId 的分组）与最近前台对话提示
  const [availableGroups, setAvailableGroups] = useState<ScopeGroupLike[]>([]);
  const [suggestedSessionId, setSuggestedSessionId] = useState<string | null>(null);
  // 已锁定态「切换会话」选择器（与快捷列表共用可选会话数据）
  const [sessionPickerOpen, setSessionPickerOpen] = useState(false);
  const [sessionPickerLoading, setSessionPickerLoading] = useState(false);

  const appRef = useRef<McpApp | null>(null);
  const offsetRef = useRef(0);
  const selectedTaskIdRef = useRef<string | null>(null);
  const currentTaskIdRef = useRef<string | null>(null);
  const initialScopeRef = useRef<MonitorScope>(EMPTY_SCOPE);
  const scopeModeRef = useRef<ScopeMode>("all");
  const requestEpochRef = useRef(0);
  const pollTimerRef = useRef<number | null>(null);
  const receivedToolEventRef = useRef(false);
  const fallbackTimerRef = useRef<number | null>(null);
  const inConversationSurfaceRef = useRef(true);
  const timelineRef = useRef<HTMLDivElement | null>(null);
  // 连续空闲无变更轮询计数：驱动会话锁定态阶梯退避（任意变更/恢复可见归零）
  const idleStreakRef = useRef(0);
  // 上一轮已应用快照的字段级比较基准：内容无变化时跳过 setState，避免整树空转重渲染
  const tasksRef = useRef<TaskSummary[]>([]);
  const groupsRef = useRef<TaskSessionGroup[]>([]);
  const currentTaskRef = useRef<TaskRecord | null>(null);
  // 增量时间线归约状态与已消费事件前缀（前缀引用不匹配时全量重建）；
  // raw 状态始终以 running=true 追加保留原始流式态，isRunning 仅用于显示投影，
  // 保证任意 running 翻转后结果与全量 reduceTimelineItems(events, isRunning) 一致
  const timelineStateRef = useRef<TimelineState>(createTimelineState());
  const consumedEventsRef = useRef<readonly TimelineEventLike[]>([]);
  const projectedRef = useRef<{ state: TimelineState; running: boolean; items: TimelineItem[] } | null>(null);

  const syncConversationSurface = useCallback(() => {
    const next = isConversationSurface(appRef.current?.getHostCapabilities());
    inConversationSurfaceRef.current = next;
    setInConversationSurface(next);
  }, []);

  const { scrollRef, contentRef, isAtBottom, scrollToBottom, stopScroll } = useStickToBottom({
    resize: "instant",
    initial: "instant",
  });
  const mainElRef = useRef<HTMLElement | null>(null);
  // 合并 ref：既保留 useStickToBottom 的 scrollRef，又持有 <main> 元素用于 scrollTop 判断与回到顶部
  const mergedScrollRef = useCallback((el: HTMLElement | null) => {
    scrollRef(el);
    mainElRef.current = el;
  }, [scrollRef]);
  const showScrollTopRef = useRef(false);
  const updateShowScrollTop = useCallback(() => {
    const next = (mainElRef.current?.scrollTop ?? 0) > SCROLL_TOP_THRESHOLD;
    if (next !== showScrollTopRef.current) {
      showScrollTopRef.current = next;
      setShowScrollTop(next);
    }
  }, []);
  const handleMainScroll = useCallback(() => {
    updateShowScrollTop();
  }, [updateShowScrollTop]);
  const scrollToTop = useCallback(() => {
    stopScroll();
    mainElRef.current?.scrollTo({ top: 0, behavior: "smooth" });
  }, [stopScroll]);
  // 切换任务后布局高度变化，同步校正“回到顶部”可见性
  useEffect(() => {
    updateShowScrollTop();
  }, [currentTask?.taskId, updateShowScrollTop]);

  const clearPoll = useCallback(() => {
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  const clearFallback = useCallback(() => {
    if (fallbackTimerRef.current !== null) {
      window.clearTimeout(fallbackTimerRef.current);
      fallbackTimerRef.current = null;
    }
  }, []);

  const applyPayloadRef = useRef<(payload: MonitorPayload, resetStream: boolean, fromToolResult?: boolean) => boolean>(() => false);
  const schedulePollRef = useRef<(hasMore: boolean, nextTask: TaskRecord | null, nextTasks: TaskSummary[]) => void>(() => {});

  const poller = useMemo(() => createCoalescingRunner(async ({ forceReset }) => {
    const mcpApp = appRef.current;
    if (!mcpApp) return;
    const myEpoch = requestEpochRef.current;
    const reqOffset = forceReset ? 0 : offsetRef.current;
    const targetId = selectedTaskIdRef.current;
    const mode = scopeModeRef.current;
    const scope = initialScopeRef.current;

    // 最后一道闸：对话面未绑定会话时绝不发出无过滤快照（含手动刷新与各类回调）
    if (!canFetchSnapshot(mode, scope, inConversationSurfaceRef.current)) {
      setLoadingInitial(false);
      return;
    }

    const filterArgs = buildSnapshotScopeArgs(mode, scope);

    try {
      const res = await mcpApp.callServerTool({
        name: "pi_worker_app_snapshot",
        arguments: {
          ...filterArgs,
          ...(targetId ? { taskId: targetId } : {}),
          offset: reqOffset,
        },
      });
      if (myEpoch !== requestEpochRef.current) return;
      const sc = (res as { structuredContent?: MonitorPayload } | undefined)?.structuredContent;
      if (sc) {
        const hasMore = applyPayloadRef.current(sc, forceReset, false);
        schedulePollRef.current(hasMore, sc.task ?? null, Array.isArray(sc.tasks) ? sc.tasks : []);
      } else {
        setLoadingInitial(false);
        schedulePollRef.current(false, null, []);
      }
    } catch {
      if (myEpoch === requestEpochRef.current) {
        setLoadingInitial(false);
        schedulePollRef.current(false, null, []);
      }
    }
  }), []);

  const pollSnapshot = useCallback((forceReset = false) => {
    return poller.trigger({ forceReset });
  }, [poller]);

  const applySessionList = useCallback((payload: MonitorPayload) => {
    const list = Array.isArray(payload.groups)
      ? payload.groups
      : fallbackGroupTasks(Array.isArray(payload.tasks) ? payload.tasks : []);
    setAvailableGroups(pickAvailableGroups(list, payload.suggestedSessionId));
    setSuggestedSessionId(payload.suggestedSessionId?.trim() || null);
  }, []);

  // 轻量拉取全部活跃会话分组（listSessionsOnly：不传事件流与单任务详情，不影响当前已锁定会话的任务列表）
  const fetchSessionList = useCallback(async () => {
    const mcpApp = appRef.current;
    if (!mcpApp) return;
    try {
      const res = await mcpApp.callServerTool({
        name: "pi_worker_app_snapshot",
        arguments: { listSessionsOnly: true },
      });
      const sc = (res as { structuredContent?: MonitorPayload } | undefined)?.structuredContent;
      if (sc) applySessionList(sc);
    } catch {
      // 静默：会话列表拉取失败不阻塞面板
    }
  }, [applySessionList]);

  schedulePollRef.current = (hasMore: boolean, nextTask: TaskRecord | null, nextTasks: TaskSummary[]) => {
    clearPoll();
    // 后台标签页：暂停定时调度，恢复可见时由 visibilitychange 立即刷新一次
    if (typeof document !== "undefined" && document.hidden) return;
    const sessionLocked = isSessionLocked(initialScopeRef.current);
    const idleStreak = idleStreakRef.current;
    const delayMs = resolvePollDelayMs({
      hasMore,
      taskStatus: nextTask?.status ?? null,
      tasks: nextTasks,
      sessionLocked,
      idleStreak,
    });
    // 空闲无变更轮询后递增退避计数（任何变更已在 applyPayload 中归零）
    if (
      sessionLocked && !hasMore
      && nextTask?.status !== "running" && nextTask?.status !== "needs_input"
      && !nextTasks.some((t) => t.status === "running")
    ) {
      idleStreakRef.current = idleStreak + 1;
    }
    if (delayMs !== null) {
      pollTimerRef.current = window.setTimeout(() => {
        void pollSnapshot(false);
      }, delayMs);
    }
  };

  applyPayloadRef.current = (payload: MonitorPayload, resetStream: boolean, fromToolResult = false): boolean => {
    setLoadingInitial(false);
    let changed = false;
    if (fromToolResult) {
      const decision = mergeToolResultScope(initialScopeRef.current, payload.scope, inConversationSurfaceRef.current);
      if (decision.preservePreviousSession) {
        // 宿主重载/重放 {} 返回的无作用域全量 payload：不得覆盖已锁定会话与当前列表，按锁定会话重拉
        initialScopeRef.current = decision.nextScope;
        idleStreakRef.current = 0;
        void pollSnapshot(false);
        return false;
      }
      if (!decision.acceptPayload) {
        // 对话面尚未绑定会话：fail-closed，不展示任何其他会话任务/事件流，仅保留 groups 作为可选会话列表
        if (decision.keepAsAvailableGroups) {
          applySessionList(payload);
        }
        initialScopeRef.current = decision.nextScope;
        setInitialScope(decision.nextScope);
        scopeModeRef.current = resolveScopeMode(decision.nextScope);
        setScopeMode(scopeModeRef.current);
        setSelectedGroupKey(null);
        currentTaskIdRef.current = null;
        currentTaskRef.current = null;
        setCurrentTask(null);
        selectedTaskIdRef.current = null;
        setSelectedTaskId(null);
        tasksRef.current = [];
        groupsRef.current = [];
        setTasks([]);
        setGroups([]);
        setEvents([]);
        setStreamHasMore(false);
        offsetRef.current = 0;
        idleStreakRef.current = 0;
        setLoadingInitial(false);
        return false;
      }
      const prevScope = initialScopeRef.current;
      const nextScope = decision.nextScope;
      initialScopeRef.current = nextScope;
      setInitialScope(nextScope);
      const nextMode = resolveScopeMode(nextScope);
      scopeModeRef.current = nextMode;
      setScopeMode(nextMode);
      setSelectedGroupKey(null);
      // 工具结果重新锁定作用域：视为一次变更，重置空闲退避
      changed = true;
    }

    const nextTasks = Array.isArray(payload.tasks) ? payload.tasks : null;
    if (nextTasks) {
      // 字段级相等时跳过 setState，避免每轮轮询塞新引用引发整树重渲染
      if (!taskSummariesEqual(tasksRef.current, nextTasks)) {
        tasksRef.current = nextTasks;
        setTasks(nextTasks);
        changed = true;
      }
      const nextGroups = Array.isArray(payload.groups) ? payload.groups : fallbackGroupTasks(nextTasks);
      if (!taskGroupsEqual(groupsRef.current, nextGroups)) {
        groupsRef.current = nextGroups;
        setGroups(nextGroups);
        changed = true;
      }
    }

    const incomingTask = payload.task ?? null;
    const prevTaskId = currentTaskIdRef.current;
    const switched = Boolean(incomingTask && prevTaskId && incomingTask.taskId !== prevTaskId);
    const shouldReset = resetStream || switched || !incomingTask;

    currentTaskIdRef.current = incomingTask?.taskId ?? null;
    if (!taskRecordsEqual(currentTaskRef.current, incomingTask)) {
      currentTaskRef.current = incomingTask;
      setCurrentTask(incomingTask);
      changed = true;
    }
    if (incomingTask) {
      selectedTaskIdRef.current = incomingTask.taskId;
      setSelectedTaskId(incomingTask.taskId);
    } else if (shouldReset) {
      selectedTaskIdRef.current = null;
      setSelectedTaskId(null);
    }

    if (shouldReset) {
      offsetRef.current = 0;
    }

    let hasMore = false;
    if (payload.stream) {
      const streamReset = shouldReset || payload.stream.truncated;
      offsetRef.current = payload.stream.nextOffset;
      hasMore = payload.stream.hasMore;
      const incomingEvents = payload.stream.events;
      if (streamReset) {
        setEvents((prev) => {
          const next = sliceUiEventsWindow(incomingEvents);
          return prev.length === 0 && next.length === 0 ? prev : next;
        });
        if (incomingEvents.length > 0 || resetStream || switched) changed = true;
      } else if (incomingEvents.length > 0) {
        setEvents((prev) => sliceUiEventsWindow([...prev, ...incomingEvents]));
        changed = true;
      }
    } else if (shouldReset) {
      setEvents((prev) => (prev.length === 0 ? prev : []));
    }

    // 本轮存在实际变更（列表/详情/新事件/切换/重置）：空闲退避计数归零
    if (changed) idleStreakRef.current = 0;
    setStreamHasMore(hasMore);
    return hasMore;
  };

  const { app, isConnected, error } = useApp({
    appInfo: { name: "Pi Worker", version: "0.3.0" },
    capabilities: {},
    onAppCreated: (createdApp) => {
      appRef.current = createdApp;
      createdApp.ontoolinput = (params) => {
        // 首屏竞态修复：立即解析工具入参并锁定作用域，取消无作用域兜底快照
        receivedToolEventRef.current = true;
        clearFallback();
        syncConversationSurface();
        const parsed = parseToolInputScope(params);
        const prevScope = initialScopeRef.current;
        if (parsed.scope.parentSessionId) {
          initialScopeRef.current = parsed.scope;
          setInitialScope(parsed.scope);
          scopeModeRef.current = "session";
          setScopeMode("session");
          setSelectedGroupKey(null);
        } else if (!inConversationSurfaceRef.current && !prevScope.parentSessionId && parsed.scope.cwd) {
          // 仅 global 视图且未锁定会话时可按 cwd 收窄；绝不用空入参覆盖已锁定的会话
          initialScopeRef.current = parsed.scope;
          setInitialScope(parsed.scope);
          scopeModeRef.current = resolveScopeMode(parsed.scope);
          setScopeMode(scopeModeRef.current);
          setSelectedGroupKey(null);
        }
        if (parsed.taskId) {
          selectedTaskIdRef.current = parsed.taskId;
          setSelectedTaskId(parsed.taskId);
        }
        requestEpochRef.current += 1;
        offsetRef.current = 0;
        idleStreakRef.current = 0;
        clearPoll();
        if (shouldPollOnToolInput(parsed, initialScopeRef.current, inConversationSurfaceRef.current)) {
          setLoadingInitial(true);
          void pollSnapshot(true);
        } else if (!currentTaskIdRef.current) {
          // 对话面收到空 {} / 流式入参：仅置 loading，等待 ontoolresult 决策
          setLoadingInitial(true);
        }
      };
      createdApp.ontoolresult = (result) => {
        receivedToolEventRef.current = true;
        clearFallback();
        syncConversationSurface();
        const sc = (result as { structuredContent?: MonitorPayload } | undefined)?.structuredContent;
        if (!sc) return;
        requestEpochRef.current += 1;
        const hasMore = applyPayloadRef.current(sc, true, true);
        schedulePollRef.current(hasMore, sc.task ?? null, Array.isArray(sc.tasks) ? sc.tasks : []);
      };
    },
  });

  useHostStyles(app, app?.getHostContext());

  useEffect(() => {
    if (app) appRef.current = app;
  }, [app]);

  useEffect(() => {
    if (!isConnected) return;
    // 连接就绪：同步宿主面类型；600ms 兜底：global 视图发全量快照，对话面未锁定仅拉轻量会话列表
    syncConversationSurface();
    const convSurface = isConversationSurface(app?.getHostCapabilities());
    if (
      shouldScheduleInitialFallback(convSurface)
      && !receivedToolEventRef.current
      && !currentTaskIdRef.current
    ) {
      fallbackTimerRef.current = window.setTimeout(() => {
        fallbackTimerRef.current = null;
        if (receivedToolEventRef.current || currentTaskIdRef.current) return;
        if (
          initialFallbackListSessionsOnly(
            inConversationSurfaceRef.current,
            isSessionLocked(initialScopeRef.current),
          )
        ) {
          void fetchSessionList();
          setLoadingInitial(false);
        } else {
          void pollSnapshot(true);
        }
      }, INITIAL_FALLBACK_MS);
    }
    return () => {
      clearPoll();
      clearFallback();
    };
  }, [isConnected, app, pollSnapshot, fetchSessionList, clearPoll, clearFallback, syncConversationSurface]);

  // 后台暂停 + 恢复立即刷新：document.hidden 时停止轮询；恢复可见时归零退避计数并立即拉一次快照
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVisibilityChange = () => {
      if (document.hidden) {
        clearPoll();
        return;
      }
      idleStreakRef.current = 0;
      if (
        isConnected
        && canFetchSnapshot(scopeModeRef.current, initialScopeRef.current, inConversationSurfaceRef.current)
      ) {
        void pollSnapshot(false);
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, [isConnected, pollSnapshot, clearPoll]);

  const switchTask = useCallback((nextId: string | null) => {
    if (nextId === selectedTaskIdRef.current) return;
    selectedTaskIdRef.current = nextId;
    setSelectedTaskId(nextId);
    requestEpochRef.current += 1;
    offsetRef.current = 0;
    idleStreakRef.current = 0;
    setEvents([]);
    clearPoll();
    void pollSnapshot(true);
  }, [clearPoll, pollSnapshot]);

  // 切换任务时清空未提交的插话提示/错误状态（自动聚焦切换同样生效）
  useEffect(() => {
    setSteerNotice(null);
    setSteerError(null);
  }, [selectedTaskId]);

  const handleSelectChange = useCallback((e: React.ChangeEvent<HTMLSelectElement>) => {
    switchTask(e.target.value || null);
  }, [switchTask]);

  const handleScopeModeChange = useCallback((nextMode: ScopeMode) => {
    if (nextMode === scopeModeRef.current) return;
    // 严格会话锁定：禁止切到跨会话视图（全局查看走左侧栏 global 入口）
    if (isSessionLocked(initialScopeRef.current) && nextMode !== "session") return;
    scopeModeRef.current = nextMode;
    setScopeMode(nextMode);
    setSelectedGroupKey(null);
    selectedTaskIdRef.current = null;
    setSelectedTaskId(null);
    requestEpochRef.current += 1;
    offsetRef.current = 0;
    idleStreakRef.current = 0;
    setEvents([]);
    clearPoll();
    void pollSnapshot(true);
  }, [clearPoll, pollSnapshot]);

  const handleGroupPillClick = useCallback((groupKey: string | null) => {
    setSelectedGroupKey(groupKey);
    if (!groupKey) return;
    const grp = groups.find((g) => g.groupKey === groupKey);
    if (grp && grp.tasks.length > 0 && !grp.tasks.some((t) => t.taskId === selectedTaskIdRef.current)) {
      switchTask(grp.tasks[0].taskId);
    }
  }, [groups, switchTask]);

  const handleRefresh = useCallback(() => {
    idleStreakRef.current = 0;
    void pollSnapshot(false);
  }, [pollSnapshot]);

  // 一键锁定到所选会话（0 LLM 往返）：立即按该会话拉取快照与流式思考
  const lockSession = useCallback((group: ScopeGroupLike) => {
    const nextScope: MonitorScope = {
      parentSessionId: group.parentSessionId,
      parentSessionTitle: group.parentSessionTitle ?? null,
      cwd: group.cwd ?? null,
    };
    setSessionPickerOpen(false);
    setSessionPickerLoading(false);
    initialScopeRef.current = nextScope;
    setInitialScope(nextScope);
    scopeModeRef.current = "session";
    setScopeMode("session");
    setSelectedGroupKey(null);
    selectedTaskIdRef.current = null;
    setSelectedTaskId(null);
    currentTaskIdRef.current = null;
    currentTaskRef.current = null;
    setCurrentTask(null);
    tasksRef.current = [];
    groupsRef.current = [];
    setTasks([]);
    setGroups([]);
    setEvents([]);
    setStreamHasMore(false);
    offsetRef.current = 0;
    idleStreakRef.current = 0;
    requestEpochRef.current += 1;
    clearPoll();
    setLoadingInitial(true);
    void pollSnapshot(true);
  }, [clearPoll, pollSnapshot]);

  // 已锁定态「切换会话」：打开选择器并重拉轻量会话列表
  const openSessionPicker = useCallback(async () => {
    setSessionPickerOpen(true);
    setSessionPickerLoading(true);
    await fetchSessionList();
    setSessionPickerLoading(false);
  }, [fetchSessionList]);

  const closeSessionPicker = useCallback(() => {
    setSessionPickerOpen(false);
    setSessionPickerLoading(false);
  }, []);

  const handleCancel = useCallback(async () => {
    const mcpApp = appRef.current;
    if (!mcpApp || !currentTask) return;
    setCancelling(true);
    try {
      await mcpApp.callServerTool({
        name: "pi_worker_app_cancel",
        arguments: { taskId: currentTask.taskId },
      });
      await pollSnapshot(false);
    } finally {
      setCancelling(false);
    }
  }, [currentTask, pollSnapshot]);

  const handleSendSteer = useCallback(async () => {
    const mcpApp = appRef.current;
    const text = steerText.trim();
    if (!mcpApp || !currentTask || !text || steerSending) return;
    setSteerSending(true);
    setSteerNotice(null);
    setSteerError(null);
    try {
      const res = await mcpApp.callServerTool({
        name: "pi_worker_app_steer",
        arguments: { taskId: currentTask.taskId, message: text },
      });
      const r = res as { isError?: boolean; structuredContent?: { error?: string } } | undefined;
      if (r?.isError) {
        setSteerError(r.structuredContent?.error ?? "插话失败，请重试");
      } else {
        setSteerText("");
        setSteerNotice("已入队，将在当前 turn 结束后注入");
        void pollSnapshot(false);
      }
    } catch (err) {
      setSteerError(err instanceof Error ? err.message : "插话失败，请重试");
    } finally {
      setSteerSending(false);
    }
  }, [steerText, steerSending, currentTask, pollSnapshot]);

  const handleSteerKeyDown = useCallback((e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void handleSendSteer();
    }
  }, [handleSendSteer]);

  const handleOpenFile = useCallback(async (uri: string) => {
    const mcpApp = appRef.current;
    if (!mcpApp) return;
    try {
      await mcpApp.request(
        {
          method: "com.google.antigravity/toggle-aux-pane",
          params: { tabType: "fileView", uri },
        },
        ToggleAuxPaneResultSchema,
      );
    } catch {
      // 非 AGY 宿主或全局视图无侧面板时静默降级
    }
  }, []);

  const handleOpenLink = useCallback(async (url: string) => {
    const mcpApp = appRef.current;
    if (!mcpApp) return;
    try {
      await mcpApp.openLink({ url });
    } catch {
      // 宿主未开放 openLinks 时静默降级
    }
  }, []);

  const visibleGroups = useMemo(() => {
    const base = groups.length > 0 ? groups : fallbackGroupTasks(tasks);
    if (!selectedGroupKey) return base;
    const filtered = base.filter((g) => g.groupKey === selectedGroupKey);
    return filtered.length > 0 ? filtered : base;
  }, [groups, tasks, selectedGroupKey]);

  const hasInitialScope = Boolean(initialScope.parentSessionId || initialScope.cwd);
  const sessionLocked = isSessionLocked(initialScope);
  const showGroupBar = sessionLocked || hasInitialScope || groups.length > 1;

  const isRunning = currentTask?.status === "running";

  // 未锁定对话面的「选择要绑定的会话」快捷列表（仅会话分组；suggested 置顶 / 运行中优先 / 活跃倒序）
  const sessionChoices = useMemo(
    () => pickAvailableGroups(availableGroups, suggestedSessionId),
    [availableGroups, suggestedSessionId],
  );

  const renderSessionList = useCallback((busy: boolean) => (
    <div className="session-list" role="list" aria-label="选择要绑定的会话">
      {busy && <div className="session-list-hint">正在加载会话列表...</div>}
      {!busy && sessionChoices.length === 0 && (
        <div className="session-list-hint">暂无可绑定的会话（会话派发过 pi-worker 任务后会出现在这里）</div>
      )}
      {!busy && sessionChoices.map((grp) => (
        <button
          key={grp.groupKey}
          type="button"
          role="listitem"
          className="session-card"
          title={grp.parentSessionId ?? undefined}
          onClick={() => lockSession(grp)}
        >
          <span className="session-card-title">
            {isSuggestedGroup(grp, suggestedSessionId) && <span className="tag tag-recent">最近对话</span>}
            {formatSessionBadge(grp.parentSessionId ?? "", grp.parentSessionTitle)}
          </span>
          <span className="session-card-meta">
            {grp.runningCount > 0 && <span className="dot-running" aria-label="running" />}
            <span className="mono">{shortDir(grp.cwd)}</span>
            <span>· {grp.tasks.length} 个任务{grp.runningCount > 0 ? ` · ${grp.runningCount} 运行中` : ""}</span>
          </span>
        </button>
      ))}
    </div>
  ), [sessionChoices, suggestedSessionId, lockSession]);

  // 增量时间线归约（与全量入口同名，保持 useMemo 契约）：事件为纯追加时仅归约新事件，
  // 未受影响的历史 item 保持原引用；streamReset / 窗口裁剪头部（前缀引用不匹配）时全量重建。
  const reduceTimelineItems = useCallback((nextEvents: readonly TimelineEventLike[], running: boolean): TimelineItem[] => {
    const consumed = consumedEventsRef.current;
    let canAppend = nextEvents.length >= consumed.length;
    if (canAppend) {
      for (let i = 0; i < consumed.length; i += 1) {
        if (nextEvents[i] !== consumed[i]) {
          canAppend = false;
          break;
        }
      }
    }
    let state = canAppend ? timelineStateRef.current : createTimelineState();
    state = appendTimelineEvents(state, canAppend ? nextEvents.slice(consumed.length) : nextEvents, true);
    timelineStateRef.current = state;
    consumedEventsRef.current = nextEvents;
    // 投影缓存：raw 状态与 running 均未变时复用同一 items 引用，避免空闲轮询重复浅拷贝流式项
    const projected = projectedRef.current;
    if (projected && projected.state === state && projected.running === running) {
      return projected.items;
    }
    const items = finalizeTimelineRunningState(state, running).items;
    projectedRef.current = { state, running, items };
    return items;
  }, []);

  const timelineItems = useMemo(
    () => reduceTimelineItems(events, isRunning),
    [events, isRunning],
  );

  const canCancel = Boolean(
    !cancelling && (currentTask?.status === "running" || currentTask?.status === "needs_input"),
  );

  // 切换任务时清空展开集合，避免不同任务复用同序号 key（如 thinking:1）时意外沿用展开态
  useEffect(() => {
    setExpandedKeys(clearExpandedKeys());
  }, [selectedTaskId]);

  // 增量/快照重渲染后剔除已滚出窗口的 key；折叠状态本身保留，不会反弹。
  // 追赶态（首批快照尚未渲染，或同任务 streamReset / 重连后按 offset 分批拉取、首批仅含较早事件）下暂不剔除：
  // 最新卡片尚未追回，过早剔除会误删用户已展开的父卡 / 嵌套子卡 key；待追平后再清理。切换任务仍由上方 effect 清空。
  const timelineCatchingUp = loadingInitial || streamHasMore;
  useEffect(() => {
    setExpandedKeys((prev) => reconcileExpandedKeys(prev, timelineItems, timelineCatchingUp));
  }, [timelineItems, timelineCatchingUp]);

  const hasExpanded = hasExpandedItem(expandedKeys, timelineItems);

  const handleExpandToggle = useCallback((key: string) => (e: React.SyntheticEvent<HTMLDetailsElement>) => {
    const open = e.currentTarget.open;
    setExpandedKeys((prev) => setExpandedKey(prev, key, open));
  }, []);

  const handleCollapseAll = useCallback(() => {
    // 先同步关闭 DOM（覆盖 toggle 事件尚未派发、未入集合的竞态块），再清空内部状态
    collapseExpandables(timelineRef.current);
    setExpandedKeys(clearExpandedKeys());
  }, []);

  const expandControl = useMemo<ExpandControl>(
    () => ({ expanded: expandedKeys, onToggle: handleExpandToggle }),
    [expandedKeys, handleExpandToggle],
  );

  const modelLabel = currentTask
    ? [currentTask.provider, currentTask.model].filter(Boolean).join("/") || "默认模型"
    : "";
  const thinkingLabel = currentTask?.thinking ? ` · thinking=${currentTask.thinking}` : "";

  return (
    <div className="shell">
      {sessionPickerOpen && (
        <div className="picker-overlay" role="dialog" aria-modal="true" aria-label="切换会话">
          <div className="card picker-card">
            <div className="picker-head">
              <span className="section-title">切换会话</span>
              <button type="button" className="btn" onClick={closeSessionPicker}>
                取消
              </button>
            </div>
            <p className="session-pick-hint">选择另一会话后立即锁定；点「取消」返回当前会话。</p>
            {renderSessionList(sessionPickerLoading)}
          </div>
        </div>
      )}
      <header className="topbar">
        <span className="brand">Pi Worker</span>
        <select
          id="task-select"
          className="task-select"
          aria-label="选择任务"
          value={selectedTaskId ?? ""}
          onChange={handleSelectChange}
        >
          {sessionLocked ? (
            tasks.length === 0 ? (
              <option value="">暂无任务</option>
            ) : (
              tasks.map((t) => (
                <option key={t.taskId} value={t.taskId}>
                  {formatTaskOptionLabel(t)}
                </option>
              ))
            )
          ) : visibleGroups.length === 0 ? (
            <option value="">暂无任务</option>
          ) : (
            visibleGroups.map((grp) => (
              <optgroup key={grp.groupKey} label={formatGroupLabel(grp)}>
                {grp.tasks.map((t) => (
                  <option key={t.taskId} value={t.taskId}>
                    {formatTaskOptionLabel(t)}
                  </option>
                ))}
              </optgroup>
            ))
          )}
        </select>
        <button id="btn-refresh" className="btn" type="button" onClick={handleRefresh}>
          刷新
        </button>
        <button
          id="btn-cancel"
          className="btn btn-danger"
          type="button"
          disabled={!canCancel}
          onClick={() => void handleCancel()}
        >
          {cancelling ? "取消中…" : "取消"}
        </button>
      </header>

      {showGroupBar && (
        <div className="scopebar" role="toolbar" aria-label="父会话与项目分组">
          {sessionLocked ? (
            <>
            <span
              className="scope-pill active scope-locked"
              title={initialScope.parentSessionId ?? undefined}
            >
              🔒 当前会话 · {formatSessionBadge(initialScope.parentSessionId ?? "", initialScope.parentSessionTitle)} ({tasks.length})
            </span>
            <button
              type="button"
              className="btn btn-switch"
              title="切换要绑定的会话"
              disabled={sessionPickerOpen}
              onClick={() => void openSessionPicker()}
            >
              ⇄ 切换
            </button>
            </>
          ) : hasInitialScope ? (
            <>
              {initialScope.parentSessionId && (
                <button
                  type="button"
                  className={`scope-pill${scopeMode === "session" ? " active" : ""}`}
                  onClick={() => handleScopeModeChange("session")}
                  title={initialScope.parentSessionId}
                >
                  当前会话 · {formatSessionBadge(initialScope.parentSessionId, initialScope.parentSessionTitle)}
                </button>
              )}
              {initialScope.cwd && (
                <button
                  type="button"
                  className={`scope-pill${scopeMode === "cwd" ? " active" : ""}`}
                  onClick={() => handleScopeModeChange("cwd")}
                  title={initialScope.cwd}
                >
                  当前项目 ({shortDir(initialScope.cwd)})
                </button>
              )}
              <button
                type="button"
                className={`scope-pill${scopeMode === "all" ? " active" : ""}`}
                onClick={() => handleScopeModeChange("all")}
              >
                全部
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className={`scope-pill${selectedGroupKey === null ? " active" : ""}`}
                onClick={() => handleGroupPillClick(null)}
              >
                全部 ({tasks.length})
              </button>
              {groups.map((grp) => (
                <button
                  key={grp.groupKey}
                  type="button"
                  className={`scope-pill${selectedGroupKey === grp.groupKey ? " active" : ""}`}
                  onClick={() => handleGroupPillClick(grp.groupKey)}
                  title={grp.parentSessionId ? `${grp.cwd} · 会话 ${grp.parentSessionId}` : grp.cwd}
                >
                  {formatGroupLabel(grp)}
                </button>
              ))}
            </>
          )}
        </div>
      )}

      <div className="main-wrap">
        <main id="main" className="main" ref={mergedScrollRef} onScroll={handleMainScroll}>
          <div className="main-content" ref={contentRef}>
            {error && (
              <div className="card callout-error">
                <div className="section-title">连接失败</div>
                <p className="pre-wrap mono">{error.message}</p>
              </div>
            )}

            {!currentTask ? (
              inConversationSurface && !sessionLocked && sessionChoices.length > 0 ? (
                <div className="card session-pick-card">
                  <div className="section-title">选择要绑定的会话</div>
                  <p className="session-pick-hint">点击任意会话立即锁定并查看其 Pi Worker 任务实时进度（无需发送消息）。</p>
                  {renderSessionList(false)}
                </div>
              ) : (
              <div className="empty">
                {loadingInitial ? (
                  "正在加载 Pi Worker 监控数据..."
                ) : (
                  <>
                    {inConversationSurface && !sessionLocked
                      ? "当前侧面板尚未绑定会话——本对话派发 pi-worker 或调用 `pi_worker_monitor` 后自动锁定并仅显示当前会话任务（查看跨会话任务请从左侧栏 Pi Worker 全局入口打开）"
                      : "当前作用域没有可展示的 Pi Worker 任务。"}
                    <br />
                    {inConversationSurface && !sessionLocked
                      ? "发起 pi_worker_start 后将自动锁定当前会话并在此显示实时进度。"
                      : "发起 <code>pi_worker_start</code> 后将自动在此显示实时进度。"}
                  </>
                )}
              </div>
              )
            ) : (
              <>
                <div className="card">
                  {currentTask.title && (
                    <div className="task-title">{currentTask.title}</div>
                  )}
                  <div className="meta-row">
                    <span className={`badge badge-${currentTask.status}`}>
                      {isRunning && <span className="dot-pulse" />}
                      {currentTask.status}
                    </span>
                    {currentTask.tier && <span className="tag">tier:{currentTask.tier}</span>}
                    {currentTask.readOnly && <span className="tag">read-only</span>}
                    {currentTask.fallbackAttempts && currentTask.fallbackAttempts.length > 0 && (
                      <span
                        className="tag tag-warn"
                        title={currentTask.fallbackAttempts
                          .map((a) => `${[a.provider, a.model].filter(Boolean).join("/") || "默认模型"} [${a.category}]`)
                          .concat(modelLabel)
                          .join(" → ")}
                      >
                        fallback ×{currentTask.fallbackAttempts.length}
                      </span>
                    )}
                    {currentTask.parentSessionId && (
                      <span className="tag" title={currentTask.parentSessionId}>
                        {formatSessionBadge(currentTask.parentSessionId, currentTask.parentSessionTitle)}
                      </span>
                    )}
                    <span>Round {currentTask.roundCount} · Turn {currentTask.turnCount}</span>
                    <span className="muted">{modelLabel}{thinkingLabel}</span>
                  </div>
                  <div className="muted mono" style={{ marginTop: 6 }}>{currentTask.cwd}</div>
                  <div className="muted" style={{ marginTop: 4 }}>
                    最近工具：<code>{currentTask.lastTool ?? "-"}</code> · 活跃：{fmtTime(currentTask.lastActivityAt)}
                  </div>
                </div>

                {currentTask.prompt && (
                  <div className="card prompt-card">
                    <details key={currentTask.taskId} className="prompt-details">
                      <summary className="prompt-summary">
                        <span className="ev-caret" aria-hidden="true" />
                        <span className="prompt-title">启动 Prompt</span>
                        <span className="prompt-count">{currentTask.prompt.length} 字符</span>
                        <span className="prompt-preview">{summarizeDetailPreview(currentTask.prompt, 100)}</span>
                      </summary>
                      <div className="prompt-body">
                        <MarkdownView content={currentTask.prompt} onOpenLink={handleOpenLink} />
                      </div>
                    </details>
                  </div>
                )}

                {currentTask.status === "needs_input" && currentTask.question && (
                  <div className="card callout-question">
                    <div className="section-title">等待确认 (needs_input)</div>
                    <MarkdownView content={currentTask.question} onOpenLink={handleOpenLink} />
                    {currentTask.options.length > 0 && (
                      <ul className="option-list">
                        {currentTask.options.map((opt, idx) => (
                          <li key={idx}>• {opt}</li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}

                {currentTask.error && (
                  <div className="card callout-error">
                    <div className="section-title">错误</div>
                    <p className="pre-wrap mono">{currentTask.error}</p>
                  </div>
                )}

                {currentTask.summary && (
                  <div className="card">
                    <div className="section-title">任务摘要</div>
                    <MarkdownView content={currentTask.summary} onOpenLink={handleOpenLink} />
                    {currentTask.verifiedCommands.length > 0 && (
                      <>
                        <div className="section-title" style={{ marginTop: 8 }}>已验证命令</div>
                        <ul className="cmd-list">
                          {currentTask.verifiedCommands.map((cmd, idx) => (
                            <li key={idx} className="mono">✓ {cmd}</li>
                          ))}
                        </ul>
                      </>
                    )}
                  </div>
                )}

                {currentTask.gitChanges.length > 0 && (
                  <div className="card">
                    <div className="section-title">工作区变更 ({currentTask.gitChanges.length})</div>
                    <ul className="file-list">
                      {currentTask.gitChanges.map((line, idx) => {
                        const uri = parseGitStatusFileUri(currentTask.cwd, line);
                        return uri ? (
                          <li key={idx}>
                            <button
                              type="button"
                              className="file-btn"
                              onClick={() => void handleOpenFile(uri)}
                            >
                              {line}
                            </button>
                          </li>
                        ) : (
                          <li key={idx} className="file-static">{line}</li>
                        );
                      })}
                    </ul>
                  </div>
                )}

                <MemoTimelineCard
                  items={timelineItems}
                  expand={expandControl}
                  hasExpanded={hasExpanded}
                  onCollapseAll={handleCollapseAll}
                  onOpenLink={handleOpenLink}
                  timelineRef={timelineRef}
                />
              </>
            )}
          </div>
        </main>

        {currentTask && (showScrollTop || !isAtBottom) && (
          <div className="scroll-fab-group" style={isRunning ? { bottom: 88 } : undefined}>
            {showScrollTop && (
              <button
                type="button"
                className="scroll-fab-btn scroll-top-btn"
                onClick={scrollToTop}
              >
                ↑ 回到顶部
              </button>
            )}
            {!isAtBottom && (
              <button
                type="button"
                className="scroll-fab-btn scroll-bottom-btn"
                onClick={() => void scrollToBottom()}
              >
                ↓ 回到底部
              </button>
            )}
          </div>
        )}

        {isRunning && currentTask && (
          <div className="steer-bar">
            <div className="steer-row">
              <textarea
                id="steer-input"
                className="steer-input"
                rows={1}
                placeholder="实时插话运行中的任务…（Enter 发送，Shift+Enter 换行）"
                value={steerText}
                disabled={steerSending}
                onChange={(e) => setSteerText(e.target.value)}
                onKeyDown={handleSteerKeyDown}
              />
              <button
                id="btn-steer"
                className="btn btn-steer"
                type="button"
                disabled={steerSending || !steerText.trim()}
                onClick={() => void handleSendSteer()}
              >
                {steerSending ? "发送中…" : "🧭 插话"}
              </button>
            </div>
            {steerNotice && <div className="steer-hint steer-ok">{steerNotice}</div>}
            {steerError && <div className="steer-hint steer-err">{steerError}</div>}
          </div>
        )}
      </div>
    </div>
  );
}

// 仅供浏览器入口挂载；被单测/SSR 打包导入时无 document 则跳过
const rootEl = typeof document !== "undefined" ? document.getElementById("root") : null;
if (rootEl) {
  createRoot(rootEl).render(<MonitorApp />);
}
