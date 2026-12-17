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

/**
 * 工具调用卡：同一 round 内按 toolCallId 合并 tool_start + tool_end。
 * 嵌套子调用（toolCallId 形如 `<parentToolCallId>/<n>`，典型为 codemode 内部并发扇出的
 * tools.bash / tools.read）归组到父卡的 children 中，不再出现在顶层列表。
 */
export interface ToolTimelineItem {
  type: "tool";
  key: string;
  round: number;
  toolCallId?: string;
  /** 嵌套子调用：由形如 `<parentToolCallId>/<n>` 的 toolCallId 解析出的父调用 id */
  parentToolCallId?: string;
  /** 归组到本卡下的嵌套子调用（按开始顺序）；支持多层嵌套 */
  children?: ToolTimelineItem[];
  toolName: string;
  input?: string;
  inputPreview?: string;
  output?: string;
  status: "running" | "done" | "error" | "interrupted";
  durationMs?: number;
  startedAt: string;
  endedAt?: string;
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
  | ToolTimelineItem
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
 * 解析嵌套子调用的父 toolCallId：
 * 仅当 toolCallId 含有 `/` 且首尾均非空（`slash > 0 && slash < toolCallId.length - 1`）时，
 * 取最后一个 `/` 之前的前缀作为 parentToolCallId；否则返回 undefined。
 */
export function parseParentToolCallId(toolCallId?: string): string | undefined {
  if (!toolCallId) return undefined;
  const slash = toolCallId.lastIndexOf("/");
  if (slash <= 0 || slash >= toolCallId.length - 1) return undefined;
  return toolCallId.slice(0, slash);
}

/** 进度流事件图标。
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

/** 父卡嵌套子调用的统计摘要（用于标题行徽章与子工具构成汇总） */
export interface ToolChildrenStats {
  total: number;
  running: number;
  error: number;
  interrupted: number;
  /** 子工具构成汇总，如 `bash ×16, read ×2`（按首次出现顺序） */
  composition: string;
}

export function summarizeToolChildren(
  children: ReadonlyArray<Pick<ToolTimelineItem, "toolName" | "status">>,
): ToolChildrenStats {
  const byName = new Map<string, number>();
  const stats: ToolChildrenStats = { total: children.length, running: 0, error: 0, interrupted: 0, composition: "" };
  for (const child of children) {
    byName.set(child.toolName, (byName.get(child.toolName) ?? 0) + 1);
    if (child.status === "running") stats.running += 1;
    else if (child.status === "error") stats.error += 1;
    else if (child.status === "interrupted") stats.interrupted += 1;
  }
  stats.composition = [...byName].map(([name, count]) => `${name} ×${count}`).join(", ");
  return stats;
}

/** 父卡标题行徽章文案：有子调用在跑时 `运行中 M/N`，否则 `×N`；存在失败子调用时附加 `· K 错` */
export function formatToolChildrenBadge(stats: ToolChildrenStats): string {
  const head = stats.running > 0 ? `运行中 ${stats.running}/${stats.total}` : `×${stats.total}`;
  return stats.error > 0 ? `${head} · ${stats.error} 错` : head;
}

/**
 * 将原始增量 FormattedStreamEvent 数组归约为稳定的时间线卡片列表：
 * - 同一 (round, blockId) 的 thinking 增量无损拼接为单个可折叠思考块；
 * - 同一 (round, blockId) 的 text_delta 增量实时拼接，并在收到对应 assistant 定稿时收口；
 * - 同一 round 内按 toolCallId（或回退 toolName）将 tool_start + tool_end 合并为单张工具调用卡；
 * - toolCallId 形如 `<parentToolCallId>/<n>` 的嵌套子调用归组到同轮父工具卡的 children 下，
 *   父卡不在窗口时优雅降级为带 parentToolCallId 的顶层卡；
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

/**
 * 增量归约状态：持有已分配 key 集合与各类索引，支持仅对新事件做增量追加。
 * 卡片 key 只由事件自身字段（round / seq / toolCallId / blockId）决定，不含事件在客户端窗口中的数组下标，
 * 因此窗口滑动裁剪头部后全量重建时，存活卡片的 key 与裁切前完全一致。
 */
export interface TimelineState {
  items: TimelineItem[];
  /**
   * 已分配的卡片 key 集合（含嵌套子卡）：仅在同轮 seq 重号（如面板 steer 事件与进程内计数器偶发重号）
   * 导致基座 key 碰撞时追加 `#2` / `#3` 后缀，保证 key 唯一且与事件在窗口中的位置无关
   */
  usedKeys: Set<string>;
  lastRound: number | null;
  thinkingByBlock: Map<string, ThinkingItem>;
  assistantByBlock: Map<string, AssistantItem>;
  /** 尚未收到 tool_end 的工具卡（含嵌套子卡），key 为 `${round}:${toolCallId}` */
  openToolsById: Map<string, ToolItem>;
  /**
   * 同轮出现过的全部带 toolCallId 的工具卡（顶层 / 父卡及其嵌套子卡），key 为 `${round}:${toolCallId}`：
   * 子调用即使在父卡已收口（tool_end 之后）时也能精确找到归属；fallback 时随 openToolsById 一并清空，
   * 避免新候选模型复用相同 toolCallId 的子调用被误挂到上一个候选的父卡下。
   */
  toolsById: Map<string, ToolItem>;
  activeThinking: ThinkingItem | null;
  activeAssistant: AssistantItem | null;
}

export function createTimelineState(): TimelineState {
  return {
    items: [],
    usedKeys: new Set(),
    lastRound: null,
    thinkingByBlock: new Map(),
    assistantByBlock: new Map(),
    openToolsById: new Map(),
    toolsById: new Map(),
    activeThinking: null,
    activeAssistant: null,
  };
}

const toolMapKey = (round: number, toolCallId: string): string => `${round}:${toolCallId}`;

/**
 * 在已占用 key 集合中登记基座 key 并返回最终 key。基座 key 仅由事件自身字段构成（round / seq / toolCallId / blockId），
 * 绝不使用事件在客户端窗口中的数组下标；仅当同轮 seq 重号等导致碰撞时追加 `#2` / `#3` 后缀，
 * 保证真实单调事件流下滑动窗口裁剪前后的存活项 key 100% 不变。
 */
function allocateTimelineKey(used: Set<string>, base: string): string {
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  for (let n = 2; ; n += 1) {
    const candidate = `${base}#${n}`;
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
}

/** 工具卡自身或其嵌套子卡中是否仍有 running 项 */
function hasRunningTool(item: ToolItem): boolean {
  if (item.status === "running") return true;
  if (item.children) {
    for (const child of item.children) {
      if (hasRunningTool(child)) return true;
    }
  }
  return false;
}

/**
 * 递归收口工具卡及其嵌套子卡（copy-on-write），并把所有被替换的 (旧, 新) 引用对按
 * 「子卡在前、父卡在后」的顺序追加到 replaced（供调用方同步索引）：
 * - status === "running" → "interrupted"；传入 endedAt 时同时写入结束时间；
 * - 传入 endedAt 时，已被显示层投影提前收口（interrupted 且缺 endedAt）的项同样补齐 endedAt，
 *   保证「finalize(false) 投影后继续追加」与全量归约在 fallback 边界输出一致。
 * 未变化的子卡保持原引用。
 */
function settleRunningToolTree(
  item: ToolItem,
  endedAt: string | undefined,
  replaced: Array<[ToolItem, ToolItem]>,
): ToolItem {
  let nextItem = item;
  if (item.children && item.children.length > 0) {
    let childrenChanged = false;
    const children = item.children.map((child) => {
      const nextChild = settleRunningToolTree(child, endedAt, replaced);
      if (nextChild !== child) childrenChanged = true;
      return nextChild;
    });
    if (childrenChanged) nextItem = { ...item, children };
  }
  if (item.status === "running") {
    nextItem = { ...nextItem, status: "interrupted", ...(endedAt !== undefined ? { endedAt } : {}) };
  } else if (endedAt !== undefined && item.status === "interrupted" && item.endedAt === undefined) {
    nextItem = { ...nextItem, endedAt };
  }
  if (nextItem !== item) replaced.push([item, nextItem]);
  return nextItem;
}

/**
 * 在时间线列表（顶层或某父卡的 children）中定位 target 并替换为 replacement：
 * 命中嵌套子卡时沿祖先链 copy-on-write，并把沿途被替换的祖先 (旧, 新) 对追加到 replaced；
 * 同父下其他未变子卡与无关历史项保持原引用。返回是否命中。
 */
function replaceToolInList(
  list: TimelineItem[],
  target: ToolItem,
  replacement: ToolItem,
  replaced: Array<[ToolItem, ToolItem]>,
): boolean {
  for (let i = 0; i < list.length; i += 1) {
    const cur = list[i];
    if (cur === target) {
      list[i] = replacement;
      return true;
    }
    if (cur.type === "tool" && cur.children && cur.children.length > 0) {
      const children = cur.children.slice();
      if (replaceToolInList(children, target, replacement, replaced)) {
        const nextCur: ToolItem = { ...cur, children };
        list[i] = nextCur;
        replaced.push([cur, nextCur]);
        return true;
      }
    }
  }
  return false;
}

/** 自后向前在工具卡树中查找仍可被迟到 tool_end 合并的项（子卡先于其父卡） */
function findOpenToolInTree(item: ToolItem, toolName: string): ToolItem | undefined {
  if (item.children) {
    for (let k = item.children.length - 1; k >= 0; k -= 1) {
      const hit = findOpenToolInTree(item.children[k], toolName);
      if (hit) return hit;
    }
  }
  return (item.status === "running" || item.status === "interrupted") && item.toolName === toolName
    ? item
    : undefined;
}

/**
 * 回退扫描：tool_end 未命中 openToolsById 时，自后向前查找同轮、同名、仍处于 running / interrupted
 * 的最近工具卡（嵌套子卡同样参与匹配，且先于其父卡）；遇 fallback 事件即停止。
 */
function findRecentOpenTool(
  items: readonly TimelineItem[],
  round: number,
  toolName: string,
): ToolItem | undefined {
  for (let j = items.length - 1; j >= 0; j -= 1) {
    const cand = items[j];
    if (cand.type === "event" && cand.kind === "fallback") {
      break;
    }
    if (cand.type === "tool" && cand.round === round) {
      const hit = findOpenToolInTree(cand, toolName);
      if (hit) return hit;
    }
  }
  return undefined;
}

/**
 * 增量追加新事件（copy-on-write）：
 * - 仅对新产生或被追加更新的 TimelineItem 生成新对象引用，未受影响的历史 item 保持原引用（===）；
 * - 嵌套子调用的归组 / 收口只替换该子卡与其祖先父卡，同父下其他未变子卡保持原引用；
 * - 无任何新事件时直接返回原 state（items 引用不变）；
 * - 输入 state 不被修改（索引 Map 浅克隆，items 数组与已占用 key 集合懒克隆）；
 * - 新卡片 key 仅由事件自身字段决定（见 allocateTimelineKey），与增量 / 全量路径及窗口位置无关。
 * 注意：streamReset 或窗口裁剪头部事件时，调用方应改用 createTimelineState() 全量重建；
 * 存活卡片 key 不变，React 按 key 协调时不会卸载重建，展开态得以保留。
 */
export function appendTimelineEvents(
  state: TimelineState,
  newEvents: readonly TimelineEventLike[],
  isTaskRunning: boolean,
): TimelineState {
  if (newEvents.length === 0) return state;

  const next: TimelineState = {
    items: state.items,
    usedKeys: state.usedKeys,
    lastRound: state.lastRound,
    thinkingByBlock: new Map(state.thinkingByBlock),
    assistantByBlock: new Map(state.assistantByBlock),
    openToolsById: new Map(state.openToolsById),
    toolsById: new Map(state.toolsById),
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
  /** 首次分配新 key 时才克隆已占用 key 集合（写时复制，不修改输入 state） */
  let usedKeysCloned = false;
  const allocateKey = (base: string): string => {
    if (!usedKeysCloned) {
      next.usedKeys = new Set(state.usedKeys);
      usedKeysCloned = true;
    }
    return allocateTimelineKey(next.usedKeys, base);
  };
  const pushItem = (item: TimelineItem): void => {
    writableItems().push(item);
  };
  /** 把所有索引 Map 与 active 指针中指向 oldItem 的条目改为 newItem（不修改输入 state） */
  const syncItemIndexes = (oldItem: TimelineItem, newItem: TimelineItem): void => {
    for (const [k, v] of next.thinkingByBlock) {
      if (v === oldItem) next.thinkingByBlock.set(k, newItem as ThinkingItem);
    }
    for (const [k, v] of next.assistantByBlock) {
      if (v === oldItem) next.assistantByBlock.set(k, newItem as AssistantItem);
    }
    for (const [k, v] of next.openToolsById) {
      if (v === oldItem) next.openToolsById.set(k, newItem as ToolItem);
    }
    for (const [k, v] of next.toolsById) {
      if (v === oldItem) next.toolsById.set(k, newItem as ToolItem);
    }
    if (next.activeThinking === oldItem) next.activeThinking = newItem as ThinkingItem;
    if (next.activeAssistant === oldItem) next.activeAssistant = newItem as AssistantItem;
  };
  /** 顶层替换：用新引用替换旧 item 并同步索引 */
  const replaceItem = (oldItem: TimelineItem, newItem: TimelineItem): void => {
    const arr = writableItems();
    const at = arr.indexOf(oldItem);
    if (at >= 0) arr[at] = newItem;
    syncItemIndexes(oldItem, newItem);
  };
  /**
   * 工具卡替换（可位于顶层或任意层级父卡的 children 中）：仅目标卡与沿途祖先卡产生新引用，
   * 并把 openToolsById / toolsById 等索引同步到新引用。
   */
  const replaceToolItem = (oldItem: ToolItem, newItem: ToolItem): void => {
    const replaced: Array<[ToolItem, ToolItem]> = [[oldItem, newItem]];
    replaceToolInList(writableItems(), oldItem, newItem, replaced);
    for (const [oldRef, newRef] of replaced) syncItemIndexes(oldRef, newRef);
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
    const round = typeof ev.round === "number" && ev.round >= 1 ? ev.round : 1;

    if (next.lastRound !== null && round !== next.lastRound) {
      closeOpenThinking();
      closeOpenAssistant();
      pushItem({
        type: "round",
        key: allocateKey(`round-${round}-${ev.seq}`),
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
          key: allocateKey(mapKey ? `thinking-${mapKey}` : `thinking-${round}-${ev.seq}`),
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
          key: allocateKey(mapKey ? `assistant-${mapKey}` : `assistant-${round}-${ev.seq}`),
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
          key: allocateKey(mapKey ? `assistant-${mapKey}` : `assistant-${round}-${ev.seq}`),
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
      const key = allocateKey(toolCallId ? `tool-${round}-${toolCallId}-${ev.seq}` : `tool-${round}-${ev.seq}`);
      const parentToolCallId = parseParentToolCallId(toolCallId);
      const item: ToolItem = {
        type: "tool",
        key,
        round,
        ...(toolCallId ? { toolCallId } : {}),
        ...(parentToolCallId ? { parentToolCallId } : {}),
        toolName,
        ...(ev.detail !== undefined ? { input: ev.detail } : {}),
        ...(ev.preview !== undefined ? { inputPreview: ev.preview } : {}),
        status: "running",
        startedAt: ev.timestamp,
      };
      if (toolCallId) {
        const mapKey = toolMapKey(round, toolCallId);
        next.openToolsById.set(mapKey, item);
        // 子卡同样登记到 toolsById：多层嵌套（`a/1/2`）的孙调用以此找到其父卡
        next.toolsById.set(mapKey, item);
      }
      const parent = parentToolCallId ? next.toolsById.get(toolMapKey(round, parentToolCallId)) : undefined;
      if (parent) {
        // 归组到同轮父卡：只替换父卡引用，子卡不进入顶层 items
        replaceToolItem(parent, { ...parent, children: [...(parent.children ?? []), item] });
      } else {
        // 找不到父卡（事件窗口截断丢弃了早期父卡 / fallback 后已清空索引）：降级为顶层卡，保留 parentToolCallId 供 UI 标示
        pushItem(item);
      }
      continue;
    }

    if (ev.kind === "tool_end") {
      closeOpenThinking();
      closeOpenAssistant();
      const toolName = ev.toolName ?? ev.title ?? "tool";
      const toolCallId = ev.toolCallId;
      let target: ToolItem | undefined;
      if (toolCallId) {
        const lookupKey = toolMapKey(round, toolCallId);
        target = next.openToolsById.get(lookupKey);
        if (target) next.openToolsById.delete(lookupKey);
      }
      if (!target) {
        target = findRecentOpenTool(next.items, round, toolName);
      }
      if (target) {
        replaceToolItem(target, {
          ...target,
          status: ev.isError === true ? "error" : "done",
          ...(ev.detail !== undefined ? { output: ev.detail } : {}),
          ...(ev.durationMs !== undefined ? { durationMs: ev.durationMs } : {}),
          endedAt: ev.timestamp,
        });
      } else {
        // 孤儿 tool_end（无对应 tool_start）：父卡仍在索引中则附加到其 children，否则按原逻辑推入顶层
        const parentToolCallId = parseParentToolCallId(toolCallId);
        const parent = parentToolCallId ? next.toolsById.get(toolMapKey(round, parentToolCallId)) : undefined;
        const orphan: ToolItem = {
          type: "tool",
          key: allocateKey(`tool-end-${round}-${ev.seq}`),
          round,
          ...(toolCallId ? { toolCallId } : {}),
          ...(parentToolCallId ? { parentToolCallId } : {}),
          toolName,
          ...(ev.detail !== undefined ? { output: ev.detail } : {}),
          status: ev.isError === true ? "error" : "done",
          ...(ev.durationMs !== undefined ? { durationMs: ev.durationMs } : {}),
          startedAt: ev.timestamp,
          endedAt: ev.timestamp,
        };
        if (toolCallId) next.toolsById.set(toolMapKey(round, toolCallId), orphan);
        if (parent) {
          replaceToolItem(parent, { ...parent, children: [...(parent.children ?? []), orphan] });
        } else {
          pushItem(orphan);
        }
      }
      continue;
    }

    closeOpenThinking();
    closeOpenAssistant();
    if (ev.kind === "fallback") {
      // fallback 标志上一个候选模型子进程已结束：通过写时复制收口尚未结束的 running 工具卡（含嵌套子卡）为
      // interrupted，不修改输入 state；并清空工具索引，避免新候选模型复用相同 toolCallId 时跨模型误挂
      const arr = next.items;
      for (let j = 0; j < arr.length; j += 1) {
        const cur = arr[j];
        if (cur.type !== "tool") continue;
        const replaced: Array<[ToolItem, ToolItem]> = [];
        const settled = settleRunningToolTree(cur, ev.timestamp, replaced);
        if (settled !== cur) {
          writableItems()[j] = settled;
          for (const [oldRef, newRef] of replaced) syncItemIndexes(oldRef, newRef);
        }
      }
      next.openToolsById.clear();
      next.toolsById.clear();
    }
    pushItem({
      type: "event",
      key: allocateKey(`ev-${round}-${ev.seq}`),
      round,
      kind: ev.kind,
      title: ev.title,
      ...(ev.detail !== undefined ? { detail: ev.detail } : {}),
      isError: ev.isError === true,
      timestamp: ev.timestamp,
    });
  }

  return next;
}

/**
 * 任务非 running 时收口流式态（显示层投影）：仅浅拷贝并更新原本 isStreaming: true 或 status === "running"
 * 的项（嵌套子卡同样递归收口，其父卡仅因 children 变化而产生新引用），其余历史项引用保持不变；
 * 无可收口项或 isTaskRunning 为 true 时直接返回原 state。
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
      : item.type === "tool" && hasRunningTool(item));
  if (!hasLive) return state;

  // 旧引用 → 新引用（含嵌套子卡），用于把所有索引同步到投影后的引用
  const replaced = new Map<TimelineItem, TimelineItem>();
  const next: TimelineState = {
    ...state,
    thinkingByBlock: new Map(state.thinkingByBlock),
    assistantByBlock: new Map(state.assistantByBlock),
    openToolsById: new Map(state.openToolsById),
    toolsById: new Map(state.toolsById),
    items: state.items.map((item) => {
      if (item.type === "thinking" || item.type === "assistant") {
        if (!item.isStreaming) return item;
        const settled = { ...item, isStreaming: false };
        replaced.set(item, settled);
        return settled;
      }
      if (item.type === "tool") {
        const pairs: Array<[ToolItem, ToolItem]> = [];
        const settled = settleRunningToolTree(item, undefined, pairs);
        for (const [oldItem, newItem] of pairs) replaced.set(oldItem, newItem);
        return settled;
      }
      return item;
    }),
  };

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
  for (const [k, v] of next.toolsById) {
    const nv = replaced.get(v);
    if (nv) next.toolsById.set(k, nv as ToolItem);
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
