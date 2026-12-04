export interface TimelineEventLike {
  seq: number;
  round?: number;
  blockId?: number;
  kind: string;
  title: string;
  detail?: string;
  preview?: string;
  toolName?: string;
  toolCallId?: string;
  isError?: boolean;
  durationMs?: number;
  thinkingChars?: number;
  timestamp: string;
}

export type TimelineItem =
  | {
      type: "round";
      key: string;
      round: number;
      timestamp: string;
    }
  | {
      type: "thinking";
      key: string;
      round: number;
      blockId: number | null;
      text: string;
      thinkingChars: number;
      startedAt: string;
      updatedAt: string;
      isStreaming: boolean;
    }
  | {
      type: "assistant";
      key: string;
      round: number;
      blockId: number | null;
      title: string;
      text: string;
      isError: boolean;
      isStreaming: boolean;
      timestamp: string;
    }
  | {
      type: "tool";
      key: string;
      round: number;
      toolCallId?: string;
      toolName: string;
      input?: string;
      inputPreview?: string;
      output?: string;
      status: "running" | "done" | "error" | "interrupted";
      durationMs?: number;
      startedAt: string;
      endedAt?: string;
    }
  | {
      type: "event";
      key: string;
      round: number;
      kind: string;
      title: string;
      detail?: string;
      isError: boolean;
      timestamp: string;
    };

const EXPANDABLE_DETAIL_MIN_CHARS = 100;
const DEFAULT_PREVIEW_MAX_CHARS = 96;

/**
 * 进度流事件图标。
 * 注意：禁止使用 "▶" 等折叠箭头作为静态图标，避免与原生 <details> 展开三角混淆。
 */
export function iconForEvent(ev: Pick<TimelineEventLike, "kind" | "isError">): string {
  switch (ev.kind) {
    case "tool_start":
      return "⚙";
    case "tool_end":
      return ev.isError ? "✖" : "✓";
    case "assistant":
    case "text_delta":
      return "💬";
    case "thinking":
      return "💭";
    case "compact":
      return "🗜";
    case "retry_failed":
      return "⚠";
    case "fallback":
      return "🔀";
    case "steer":
      return "🧭";
    case "status":
      return "●";
    case "turn_end":
      return "─";
    default:
      return "·";
  }
}

/**
 * 判断事件详情是否需要渲染为可展开的 <details>：
 * 多行文本或超长文本折叠显示单行预览、点击展开全文；短单行直接静态展示。
 */
export function isExpandableDetail(detail?: string): boolean {
  if (!detail) return false;
  const trimmed = detail.trim();
  if (!trimmed) return false;
  return trimmed.includes("\n") || trimmed.length > EXPANDABLE_DETAIL_MIN_CHARS;
}

export function summarizeDetailPreview(detail: string, maxChars = DEFAULT_PREVIEW_MAX_CHARS): string {
  const singleLine = detail.replace(/\s+/g, " ").trim();
  if (singleLine.length <= maxChars) return singleLine;
  return `${singleLine.slice(0, maxChars)}…`;
}

/**
 * 将原始增量 FormattedStreamEvent 数组归约为稳定的时间线卡片列表：
 * - 同一 (round, blockId) 的 thinking 增量无损拼接为单个可折叠思考块；
 * - 同一 (round, blockId) 的 text_delta 增量实时拼接，并在收到对应 assistant 定稿时收口；
 * - 同一 round 内按 toolCallId（或回退 toolName）将 tool_start + tool_end 合并为单张工具调用卡；
 * - 跨轮（round 切换）自动插入 Round 分隔并保证所有 key 全局唯一。
 *
 * 实现为「createTimelineState + appendTimelineEvents + finalizeTimelineRunningState」的全量便捷入口，
 * 与增量归约共用同一套逻辑，保证输出 100% 一致。
 */
export function reduceTimelineItems(
  events: readonly TimelineEventLike[],
  isTaskRunning: boolean,
): TimelineItem[] {
  const appended = appendTimelineEvents(createTimelineState(), events, isTaskRunning);
  return finalizeTimelineRunningState(appended, isTaskRunning).items;
}

type ThinkingItem = Extract<TimelineItem, { type: "thinking" }>;
type AssistantItem = Extract<TimelineItem, { type: "assistant" }>;
type ToolItem = Extract<TimelineItem, { type: "tool" }>;

/** 增量归约状态：持有已消费事件数与各类索引，支持仅对新事件做增量追加 */
export interface TimelineState {
  items: TimelineItem[];
  /** 已消费的原始事件总数（作为后续追加事件的全局 idx 基准，保证 key 与全量归约一致） */
  eventCount: number;
  lastRound: number | null;
  thinkingByBlock: Map<string, ThinkingItem>;
  assistantByBlock: Map<string, AssistantItem>;
  openToolsById: Map<string, ToolItem>;
  activeThinking: ThinkingItem | null;
  activeAssistant: AssistantItem | null;
}

export function createTimelineState(): TimelineState {
  return {
    items: [],
    eventCount: 0,
    lastRound: null,
    thinkingByBlock: new Map(),
    assistantByBlock: new Map(),
    openToolsById: new Map(),
    activeThinking: null,
    activeAssistant: null,
  };
}

/**
 * 增量追加新事件（copy-on-write）：
 * - 仅对新产生或被追加更新的 TimelineItem 生成新对象引用，未受影响的历史 item 保持原引用（===）；
 * - 无任何新事件时直接返回原 state（items 引用不变）；
 * - 输入 state 不被修改（索引 Map 浅克隆，items 数组懒克隆）。
 * 注意：streamReset 或窗口裁剪头部事件时，调用方应改用 createTimelineState() 全量重建。
 */
export function appendTimelineEvents(
  state: TimelineState,
  newEvents: readonly TimelineEventLike[],
  isTaskRunning: boolean,
): TimelineState {
  if (newEvents.length === 0) return state;

  const next: TimelineState = {
    items: state.items,
    eventCount: state.eventCount,
    lastRound: state.lastRound,
    thinkingByBlock: new Map(state.thinkingByBlock),
    assistantByBlock: new Map(state.assistantByBlock),
    openToolsById: new Map(state.openToolsById),
    activeThinking: state.activeThinking,
    activeAssistant: state.activeAssistant,
  };

  let itemsCloned = false;
  const writableItems = (): TimelineItem[] => {
    if (!itemsCloned) {
      next.items = next.items.slice();
      itemsCloned = true;
    }
    return next.items;
  };
  const pushItem = (item: TimelineItem): void => {
    writableItems().push(item);
  };
  /** 用新引用替换旧 item，并同步所有索引 Map 与 active 指针（不修改输入 state） */
  const replaceItem = (oldItem: TimelineItem, newItem: TimelineItem): void => {
    const arr = writableItems();
    const at = arr.indexOf(oldItem);
    if (at >= 0) arr[at] = newItem;
    for (const [k, v] of next.thinkingByBlock) {
      if (v === oldItem) next.thinkingByBlock.set(k, newItem as ThinkingItem);
    }
    for (const [k, v] of next.assistantByBlock) {
      if (v === oldItem) next.assistantByBlock.set(k, newItem as AssistantItem);
    }
    for (const [k, v] of next.openToolsById) {
      if (v === oldItem) next.openToolsById.set(k, newItem as ToolItem);
    }
    if (next.activeThinking === oldItem) next.activeThinking = newItem as ThinkingItem;
    if (next.activeAssistant === oldItem) next.activeAssistant = newItem as AssistantItem;
  };

  const closeOpenThinking = (): void => {
    const cur = next.activeThinking;
    if (cur) {
      if (cur.isStreaming) replaceItem(cur, { ...cur, isStreaming: false });
      next.activeThinking = null;
    }
  };
  const closeOpenAssistant = (): void => {
    const cur = next.activeAssistant;
    if (cur) {
      if (cur.isStreaming) replaceItem(cur, { ...cur, isStreaming: false });
      next.activeAssistant = null;
    }
  };

  for (let i = 0; i < newEvents.length; i += 1) {
    const ev = newEvents[i];
    const idx = state.eventCount + i;
    const round = typeof ev.round === "number" && ev.round >= 1 ? ev.round : 1;

    if (next.lastRound !== null && round !== next.lastRound) {
      closeOpenThinking();
      closeOpenAssistant();
      pushItem({
        type: "round",
        key: `round-${round}-${idx}`,
        round,
        timestamp: ev.timestamp,
      });
    }
    next.lastRound = round;

    if (ev.kind === "thinking") {
      closeOpenAssistant();
      const blockId = typeof ev.blockId === "number" ? ev.blockId : null;
      const mapKey = blockId !== null ? `${round}:${blockId}` : null;
      const existing = mapKey ? next.thinkingByBlock.get(mapKey) : undefined;
      const chunk = ev.detail ?? "";

      if (existing) {
        const text = existing.text + chunk;
        const updated: ThinkingItem = {
          ...existing,
          text,
          thinkingChars: Math.max(existing.thinkingChars, ev.thinkingChars ?? text.length),
          updatedAt: ev.timestamp,
          isStreaming: isTaskRunning,
        };
        replaceItem(existing, updated);
        next.activeThinking = updated;
      } else {
        closeOpenThinking();
        const item: ThinkingItem = {
          type: "thinking",
          key: mapKey ? `thinking-${mapKey}` : `thinking-${round}-${ev.seq}-${idx}`,
          round,
          blockId,
          text: chunk,
          thinkingChars: ev.thinkingChars ?? chunk.length,
          startedAt: ev.timestamp,
          updatedAt: ev.timestamp,
          isStreaming: isTaskRunning,
        };
        if (mapKey) next.thinkingByBlock.set(mapKey, item);
        pushItem(item);
        next.activeThinking = item;
      }
      continue;
    }

    if (ev.kind === "text_delta") {
      closeOpenThinking();
      const blockId = typeof ev.blockId === "number" ? ev.blockId : null;
      const mapKey = blockId !== null ? `${round}:${blockId}` : null;
      const existing = mapKey ? next.assistantByBlock.get(mapKey) : undefined;
      const chunk = ev.detail ?? "";

      if (existing) {
        const updated: AssistantItem = {
          ...existing,
          text: existing.text + chunk,
          timestamp: ev.timestamp,
          isStreaming: isTaskRunning,
        };
        replaceItem(existing, updated);
        next.activeAssistant = updated;
      } else {
        closeOpenAssistant();
        const item: AssistantItem = {
          type: "assistant",
          key: mapKey ? `assistant-${mapKey}` : `assistant-${round}-${ev.seq}-${idx}`,
          round,
          blockId,
          title: ev.title || "助手输出",
          text: chunk,
          isError: false,
          isStreaming: isTaskRunning,
          timestamp: ev.timestamp,
        };
        if (mapKey) next.assistantByBlock.set(mapKey, item);
        pushItem(item);
        next.activeAssistant = item;
      }
      continue;
    }

    if (ev.kind === "assistant") {
      closeOpenThinking();
      const blockId = typeof ev.blockId === "number" ? ev.blockId : null;
      const mapKey = blockId !== null ? `${round}:${blockId}` : null;
      const existing = mapKey ? next.assistantByBlock.get(mapKey) : undefined;

      if (existing) {
        const wasActive = next.activeAssistant === existing;
        const updated: AssistantItem = {
          ...existing,
          ...(ev.detail !== undefined ? { text: ev.detail } : {}),
          title: ev.title || existing.title,
          isError: ev.isError === true,
          isStreaming: false,
          timestamp: ev.timestamp,
        };
        replaceItem(existing, updated);
        if (wasActive) next.activeAssistant = null;
      } else {
        closeOpenAssistant();
        pushItem({
          type: "assistant",
          key: mapKey ? `assistant-${mapKey}` : `assistant-${round}-${ev.seq}-${idx}`,
          round,
          blockId,
          title: ev.title || "助手输出",
          text: ev.detail ?? "",
          isError: ev.isError === true,
          isStreaming: false,
          timestamp: ev.timestamp,
        });
      }
      continue;
    }

    if (ev.kind === "tool_start") {
      closeOpenThinking();
      closeOpenAssistant();
      const toolName = ev.toolName ?? ev.title ?? "tool";
      const toolCallId = ev.toolCallId;
      const key = toolCallId
        ? `tool-${round}-${toolCallId}-${idx}`
        : `tool-${round}-${ev.seq}-${idx}`;
      const item: ToolItem = {
        type: "tool",
        key,
        round,
        ...(toolCallId ? { toolCallId } : {}),
        toolName,
        ...(ev.detail !== undefined ? { input: ev.detail } : {}),
        ...(ev.preview !== undefined ? { inputPreview: ev.preview } : {}),
        status: "running",
        startedAt: ev.timestamp,
      };
      if (toolCallId) {
        next.openToolsById.set(`${round}:${toolCallId}`, item);
      }
      pushItem(item);
      continue;
    }

    if (ev.kind === "tool_end") {
      closeOpenThinking();
      closeOpenAssistant();
      const toolName = ev.toolName ?? ev.title ?? "tool";
      const toolCallId = ev.toolCallId;
      let target: ToolItem | undefined;
      if (toolCallId) {
        const lookupKey = `${round}:${toolCallId}`;
        target = next.openToolsById.get(lookupKey);
        if (target) next.openToolsById.delete(lookupKey);
      }
      if (!target) {
        const arr = next.items;
        for (let j = arr.length - 1; j >= 0; j -= 1) {
          const cand = arr[j];
          if (cand.type === "event" && cand.kind === "fallback") {
            break;
          }
          // interrupted 是增量路径中 finalize(false) 提前收口的原 running 工具，
          // 后续迟到的 tool_end 仍应合并（与全量归约末尾才收口的行为等价）
          if (
            cand.type === "tool" && cand.round === round
            && (cand.status === "running" || cand.status === "interrupted")
            && cand.toolName === toolName
          ) {
            target = cand;
            break;
          }
        }
      }
      if (target) {
        const updated: ToolItem = {
          ...target,
          status: ev.isError === true ? "error" : "done",
          ...(ev.detail !== undefined ? { output: ev.detail } : {}),
          ...(ev.durationMs !== undefined ? { durationMs: ev.durationMs } : {}),
          endedAt: ev.timestamp,
        };
        replaceItem(target, updated);
      } else {
        pushItem({
          type: "tool",
          key: `tool-end-${round}-${ev.seq}-${idx}`,
          round,
          ...(toolCallId ? { toolCallId } : {}),
          toolName,
          ...(ev.detail !== undefined ? { output: ev.detail } : {}),
          status: ev.isError === true ? "error" : "done",
          ...(ev.durationMs !== undefined ? { durationMs: ev.durationMs } : {}),
          startedAt: ev.timestamp,
          endedAt: ev.timestamp,
        });
      }
      continue;
    }

    closeOpenThinking();
    closeOpenAssistant();
    if (ev.kind === "fallback") {
      // fallback 标志上一个候选模型子进程已结束：通过写时复制收口尚未结束的 running 工具卡为 interrupted，不修改输入 state
      for (let j = 0; j < next.items.length; j += 1) {
        const cur = next.items[j];
        if (cur.type === "tool" && cur.status === "running") {
          writableItems()[j] = {
            ...cur,
            status: "interrupted",
            endedAt: ev.timestamp,
          };
        }
      }
      next.openToolsById.clear();
    }
    pushItem({
      type: "event",
      key: `ev-${round}-${ev.seq}-${idx}`,
      round,
      kind: ev.kind,
      title: ev.title,
      ...(ev.detail !== undefined ? { detail: ev.detail } : {}),
      isError: ev.isError === true,
      timestamp: ev.timestamp,
    });
  }

  next.eventCount = state.eventCount + newEvents.length;
  return next;
}

/**
 * 任务非 running 时收口流式态（显示层投影）：仅浅拷贝并更新原本 isStreaming: true 或 status === "running" 的项，
 * 其余历史项引用保持不变；无可收口项或 isTaskRunning 为 true 时直接返回原 state。
 *
 * 注意：调用方（如 app.tsx）应保留未投影的 raw state 作为后续 appendTimelineEvents 的输入，
 * 投影结果仅用于展示；这样 running 态任意翻转后展示结果仍与全量 reduceTimelineItems 一致。
 */
export function finalizeTimelineRunningState(
  state: TimelineState,
  isTaskRunning: boolean,
): TimelineState {
  if (isTaskRunning) return state;
  const hasLive = state.items.some((item) =>
    item.type === "thinking" || item.type === "assistant"
      ? item.isStreaming
      : item.type === "tool" && item.status === "running");
  if (!hasLive) return state;

  const next: TimelineState = {
    ...state,
    thinkingByBlock: new Map(state.thinkingByBlock),
    assistantByBlock: new Map(state.assistantByBlock),
    openToolsById: new Map(state.openToolsById),
    items: state.items.map((item) => {
      if (item.type === "thinking" || item.type === "assistant") {
        return item.isStreaming ? { ...item, isStreaming: false } : item;
      }
      if (item.type === "tool" && item.status === "running") {
        return { ...item, status: "interrupted" as const };
      }
      return item;
    }),
  };

  const replaced = new Map<TimelineItem, TimelineItem>();
  state.items.forEach((oldItem, i) => {
    if (next.items[i] !== oldItem) replaced.set(oldItem, next.items[i]);
  });
  for (const [k, v] of next.thinkingByBlock) {
    const nv = replaced.get(v);
    if (nv) next.thinkingByBlock.set(k, nv as ThinkingItem);
  }
  for (const [k, v] of next.assistantByBlock) {
    const nv = replaced.get(v);
    if (nv) next.assistantByBlock.set(k, nv as AssistantItem);
  }
  for (const [k, v] of next.openToolsById) {
    const nv = replaced.get(v);
    if (nv) next.openToolsById.set(k, nv as ToolItem);
  }
  if (next.activeThinking) {
    const nv = replaced.get(next.activeThinking);
    if (nv) next.activeThinking = nv as ThinkingItem;
  }
  if (next.activeAssistant) {
    const nv = replaced.get(next.activeAssistant);
    if (nv) next.activeAssistant = nv as AssistantItem;
  }
  return next;
}
