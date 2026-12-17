/**
 * 客户端时间线事件滑动窗口（与 React 解耦，便于单测）。
 *
 * - 目标窗口 MAX_UI_EVENTS：窗口裁切后保留的最新事件条数；
 * - 滞回阈值 UI_EVENTS_TRIM_THRESHOLD：仅当列表长度超过该阈值时才裁回 MAX_UI_EVENTS。
 *
 * 若没有滞回，事件数刚越过 MAX_UI_EVENTS 后每来一批新事件都会裁掉头部，使 app.tsx 的前缀引用校验失配、
 * 时间线全量重建并触发 React 对全部存活卡片的协调；引入滞回后 [MAX_UI_EVENTS+1, UI_EVENTS_TRIM_THRESHOLD]
 * 区间内保持纯追加（返回原数组，前缀元素引用不变 → 增量归约路径），越过阈值时才一次性裁回目标窗口。
 */

export const MAX_UI_EVENTS = 2000;
export const UI_EVENTS_TRIM_THRESHOLD = 2400;

/**
 * 返回应保留的事件列表：
 * - list.length <= maxEvents：原样返回；
 * - maxEvents < list.length <= trimThreshold：滞回带内原样返回（不裁切、不复制）；
 * - list.length > trimThreshold：裁回末尾 maxEvents 条（新数组）。
 * trimThreshold <= maxEvents 时滞回带为空，退化为硬上限裁切。
 */
export function sliceUiEventsWindow<T>(
  list: readonly T[],
  maxEvents = MAX_UI_EVENTS,
  trimThreshold = UI_EVENTS_TRIM_THRESHOLD,
): T[] {
  if (list.length <= maxEvents) return list as T[];
  if (list.length <= trimThreshold) return list as T[];
  return list.slice(list.length - maxEvents);
}
