/**
 * pi-worker MCP App 侧面板 Renderer CPU 性能优化单测：
 * 1. resolvePollDelayMs 空闲阶梯退避与默认参数向后兼容；
 * 2. 增量时间线归约与全量 reduceTimelineItems 输出等价，且未变更历史 item 保持对象引用相等；
 * 3. 快照字段级比较函数（无变化返回 true 跳过 setState，字段变化返回 false 触发更新）；
 * 4. buildMonitorPayload / 监控快照不包含 recentEvents（status/start/reply 不受影响）；
 * 5. app.tsx 后台暂停 / memo / 增量归约接线的静态契约；
 * 6. 滑动窗口滞回：越过目标窗口后不每批裁切头部，保持前缀引用与增量归约路径。
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  LOCKED_IDLE_BACKOFF_MS,
  LOCKED_IDLE_POLL_MS,
  resolvePollDelayMs,
} from "../plugins/pi-worker/ui-src/scope.ts";
import {
  MAX_UI_EVENTS,
  UI_EVENTS_TRIM_THRESHOLD,
  sliceUiEventsWindow,
} from "../plugins/pi-worker/ui-src/events-window.ts";
import {
  appendTimelineEvents,
  createTimelineState,
  finalizeTimelineRunningState,
  reduceTimelineItems,
} from "../plugins/pi-worker/ui-src/timeline.ts";
import {
  taskGroupsEqual,
  taskRecordsEqual,
  taskSummariesEqual,
  taskSummaryEqual,
} from "../plugins/pi-worker/ui-src/snapshot-equal.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const UI_SRC = join(ROOT, "plugins", "pi-worker", "ui-src");
const SERVER_PATH = join(ROOT, "plugins", "pi-worker", "src", "server.ts");

// ---------- 1. 空闲阶梯退避 ----------

test("test_resolve_poll_delay_locked_idle_backoff_tiers_and_default_compat", () => {
  const base = { hasMore: false, taskStatus: "done", tasks: [], sessionLocked: true };
  assert.deepEqual([...LOCKED_IDLE_BACKOFF_MS], [2500, 5000, 10000]);
  assert.equal(LOCKED_IDLE_POLL_MS, 2500);

  // 默认参数向后兼容：不传 idleStreak 与 0 等价，仍为首档 2500
  assert.equal(resolvePollDelayMs(base), 2500);
  assert.equal(resolvePollDelayMs({ ...base, idleStreak: 0 }), 2500);

  // 阶梯：<3 → 2500；<6 → 5000；>=6 → 10000
  for (const streak of [1, 2]) {
    assert.equal(resolvePollDelayMs({ ...base, idleStreak: streak }), 2500);
  }
  for (const streak of [3, 4, 5]) {
    assert.equal(resolvePollDelayMs({ ...base, idleStreak: streak }), 5000);
  }
  for (const streak of [6, 7, 100]) {
    assert.equal(resolvePollDelayMs({ ...base, idleStreak: streak }), 10000);
  }

  // 退避仅在会话锁定空闲分支生效：其余分支不受 idleStreak 影响
  assert.equal(resolvePollDelayMs({ ...base, hasMore: true, idleStreak: 9 }), 80);
  assert.equal(resolvePollDelayMs({ ...base, taskStatus: "running", idleStreak: 9 }), 500);
  assert.equal(resolvePollDelayMs({ ...base, taskStatus: "needs_input", idleStreak: 9 }), 3000);
  assert.equal(
    resolvePollDelayMs({ ...base, taskStatus: null, tasks: [{ status: "running" }], idleStreak: 9 }),
    1500,
  );
  assert.equal(resolvePollDelayMs({ ...base, sessionLocked: false, idleStreak: 9 }), null);
  assert.equal(resolvePollDelayMs({ ...base, sessionLocked: false }), null);
});

// ---------- 2. 增量时间线归约 ----------

/** 时间线 key 契约：items（含嵌套子卡）key 唯一，且全部登记在 state.usedKeys 中（不含窗口下标） */
function assertTimelineKeysAllocated(state) {
  const keys = [];
  const walk = (items) => {
    for (const it of items) {
      keys.push(it.key);
      if (it.children) walk(it.children);
    }
  };
  walk(state.items);
  assert.equal(new Set(keys).size, keys.length, "时间线卡片 key 必须唯一");
  for (const key of keys) assert.ok(state.usedKeys.has(key), `key ${key} 应已登记到 usedKeys`);
}

/** 构造覆盖 thinking/text_delta/assistant/tool/跨轮/兜底 tool_end 的丰富事件序列 */
function buildRichEvents() {
  const ts = (n) => `2026-01-01T00:00:${String(n).padStart(2, "0")}.000Z`;
  const events = [];
  let seq = 0;
  const push = (ev) => events.push({ seq: ++seq, timestamp: ts(seq), title: "", ...ev });

  push({ kind: "status", round: 1, title: "启动", detail: "worker 已启动" });
  push({ kind: "thinking", round: 1, blockId: 0, detail: "先分析", thinkingChars: 3 });
  push({ kind: "thinking", round: 1, blockId: 0, detail: "再动手", thinkingChars: 6 });
  push({ kind: "tool_start", round: 1, toolCallId: "c1", toolName: "bash", detail: "echo a", preview: "echo a" });
  push({ kind: "tool_end", round: 1, toolCallId: "c1", toolName: "bash", detail: "a", durationMs: 12 });
  push({ kind: "text_delta", round: 1, blockId: 1, detail: "第一段" });
  push({ kind: "text_delta", round: 1, blockId: 1, detail: "第二段" });
  push({ kind: "assistant", round: 1, blockId: 1, title: "助手输出", detail: "第一段第二段（定稿）" });
  push({ kind: "turn_end", round: 1, title: "Turn 1 结束" });
  // 跨轮：round 分隔 + 无 blockId thinking + 无 toolCallId 工具（走回退匹配）
  push({ kind: "thinking", round: 2, detail: "无块号思考" });
  push({ kind: "tool_start", round: 2, toolName: "read", detail: "file.ts" });
  push({ kind: "tool_end", round: 2, toolName: "read", detail: "内容", isError: true, durationMs: 5 });
  push({ kind: "steer", round: 2, title: "主代理插话", detail: "补充约束" });
  push({ kind: "tool_end", round: 2, toolCallId: "orphan", toolName: "grep", detail: "孤儿结束" });
  push({ kind: "text_delta", round: 2, blockId: 0, detail: "轮二输出" });
  push({ kind: "assistant", round: 2, blockId: 0, title: "助手输出", detail: "轮二输出（定稿）" });
  push({ kind: "thinking", round: 3, blockId: 2, detail: "轮三思考", thinkingChars: 4 });
  push({ kind: "tool_start", round: 3, toolCallId: "c9", toolName: "bash", detail: "sleep 1" });
  return events;
}

test("test_incremental_timeline_matches_full_reduce_at_every_split_point", () => {
  const events = buildRichEvents();
  for (const running of [true, false]) {
    for (let split = 0; split <= events.length; split += 1) {
      let state = createTimelineState();
      state = appendTimelineEvents(state, events.slice(0, split), running);
      state = appendTimelineEvents(state, events.slice(split), running);
      state = finalizeTimelineRunningState(state, running);
      assert.deepEqual(
        state.items,
        reduceTimelineItems(events, running),
        `split=${split} running=${running} 增量与全量输出必须一致`,
      );
      assertTimelineKeysAllocated(state);
    }
  }
  // 多段追加（模拟逐轮轮询增量）同样等价
  for (const running of [true, false]) {
    let state = createTimelineState();
    for (let i = 0; i < events.length; i += 3) {
      state = appendTimelineEvents(state, events.slice(i, i + 3), running);
      state = finalizeTimelineRunningState(state, running);
      assert.deepEqual(state.items, reduceTimelineItems(events.slice(0, Math.min(i + 3, events.length)), running));
    }
  }
});

test("test_incremental_append_keeps_untouched_history_item_references", () => {
  const events = buildRichEvents();
  // 前 9 个事件以 assistant 定稿 + turn_end 收口：active 指针均为空
  const head = events.slice(0, 9);
  const state1 = appendTimelineEvents(createTimelineState(), head, true);
  const items1 = state1.items;

  // 追加新 thinking 块：历史 item 全部保持原引用，仅新增项为新对象
  const nextThinking = { seq: 100, round: 1, blockId: 5, kind: "thinking", title: "", detail: "新思考", timestamp: "2026-01-01T00:01:00.000Z" };
  const state2 = appendTimelineEvents(state1, [nextThinking], true);
  assert.notEqual(state2.items, items1, "有新事件时 items 数组应为新引用");
  for (let i = 0; i < items1.length; i += 1) {
    assert.equal(state2.items[i], items1[i], `历史 item[${i}] 必须保持原引用`);
  }
  const appended = state2.items[items1.length];
  assert.equal(appended.type, "thinking");
  assert.equal(appended.isStreaming, true);

  // 同块续写：仅该 thinking item 换新引用，其余（含更早历史）引用不变
  const chunk = { ...nextThinking, seq: 101, detail: "续写", timestamp: "2026-01-01T00:01:01.000Z" };
  const state3 = appendTimelineEvents(state2, [chunk], true);
  for (let i = 0; i < state2.items.length - 1; i += 1) {
    assert.equal(state3.items[i], state2.items[i], `续写时 item[${i}] 必须保持原引用`);
  }
  const updated = state3.items[state3.items.length - 1];
  assert.notEqual(updated, appended);
  assert.equal(updated.text, "新思考续写");

  // 输入 state 不被修改（不可变契约）
  assert.equal(appended.text, "新思考");
  assert.equal(state2.items.length, items1.length + 1);

  // 空追加：直接返回原 state（引用相等）
  assert.equal(appendTimelineEvents(state3, [], true), state3);
  assert.equal(appendTimelineEvents(state3, [], false), state3);
});

test("test_finalize_running_state_only_touches_streaming_items_and_is_idempotent", () => {
  const events = buildRichEvents();
  const runningState = appendTimelineEvents(createTimelineState(), events, true);
  const settledState = finalizeTimelineRunningState(runningState, false);
  assert.deepEqual(settledState.items, reduceTimelineItems(events, false));

  const liveKeys = new Set(
    runningState.items
      .filter((it) => (it.type === "thinking" || it.type === "assistant") ? it.isStreaming : it.type === "tool" && it.status === "running")
      .map((it) => it.key),
  );
  assert.ok(liveKeys.size > 0, "用例应包含流式/运行中项");
  runningState.items.forEach((oldItem, i) => {
    const nextItem = settledState.items[i];
    if (liveKeys.has(oldItem.key)) {
      assert.notEqual(nextItem, oldItem, `流式项 ${oldItem.key} 应浅拷贝更新`);
    } else {
      assert.equal(nextItem, oldItem, `非流式历史项 ${oldItem.key} 必须保持原引用`);
    }
  });

  // 幂等：已收口再 finalize 返回原 state；running=true 为 no-op
  assert.equal(finalizeTimelineRunningState(settledState, false), settledState);
  assert.equal(finalizeTimelineRunningState(settledState, true), settledState);
  assert.equal(finalizeTimelineRunningState(runningState, true), runningState);

  // 收口后继续追加（running 恢复，app 契约：raw state 恒以 true 追加，投影仅用于展示）：
  // 仍与全量归约等价，且任意 running 翻转序列下都成立
  const more = [{ seq: 200, round: 3, blockId: 2, kind: "thinking", title: "", detail: "继续", timestamp: "2026-01-01T00:02:00.000Z" }];
  const resumedRaw = appendTimelineEvents(runningState, more, true);
  assert.deepEqual(
    finalizeTimelineRunningState(resumedRaw, true).items,
    reduceTimelineItems([...events, ...more], true),
  );
  assert.deepEqual(
    finalizeTimelineRunningState(resumedRaw, false).items,
    reduceTimelineItems([...events, ...more], false),
  );
  // 逐段追加 + 任意 running 翻转投影：与全量归约逐段等价
  let raw = createTimelineState();
  for (let i = 0; i < events.length; i += 2) {
    raw = appendTimelineEvents(raw, events.slice(i, i + 2), true);
    const flag = i % 4 === 0;
    assert.deepEqual(
      finalizeTimelineRunningState(raw, flag).items,
      reduceTimelineItems(events.slice(0, Math.min(i + 2, events.length)), flag),
    );
  }
});

test("test_incremental_tool_end_and_assistant_finalize_update_only_target_items", () => {
  const events = buildRichEvents();
  // 全量事件以 tool_start(c9) 收尾：c9 仍 running，thinking(3:2) 已被 tool_start 收口
  const state1 = appendTimelineEvents(createTimelineState(), events, true);
  const toolEnd = { seq: 300, round: 3, toolCallId: "c9", toolName: "bash", kind: "tool_end", title: "", detail: "done", durationMs: 1000, timestamp: "2026-01-01T00:03:00.000Z" };
  const state2 = appendTimelineEvents(state1, [toolEnd], true);
  assert.deepEqual(state2.items, reduceTimelineItems([...events, toolEnd], true));
  state1.items.forEach((oldItem, i) => {
    if (oldItem.type === "tool" && oldItem.toolCallId === "c9") {
      assert.notEqual(state2.items[i], oldItem);
      assert.equal(state2.items[i].status, "done");
      assert.equal(state2.items[i].output, "done");
    } else {
      assert.equal(state2.items[i], oldItem, `tool_end 不得触碰无关 item[${i}]`);
    }
  });
});

// ---------- 2b. 嵌套工具调用（codemode 扇出）增量归约 ----------

/**
 * 构造嵌套 codemode 扇出的事件流：多个并发子调用、多层嵌套、迟到 / 孤儿结束、
 * fallback 收口、跨轮同 toolCallId 的新候选模型重新归组、父卡缺失的孤儿子调用。
 */
function buildNestedCodemodeEvents() {
  const ts = (n) => `2026-01-01T00:00:${String(n).padStart(2, "0")}.000Z`;
  const events = [];
  let seq = 0;
  const push = (ev) => events.push({ seq: ++seq, timestamp: ts(seq), title: "", ...ev });

  push({ kind: "thinking", round: 1, blockId: 0, detail: "批量检查", thinkingChars: 4 });
  push({ kind: "tool_start", round: 1, toolName: "codemode", toolCallId: "call_1", detail: "await Promise.all([...])", preview: "codemode" });
  push({ kind: "tool_start", round: 1, toolName: "bash", toolCallId: "call_1/1", detail: "npm test", preview: "npm test" });
  push({ kind: "tool_start", round: 1, toolName: "read", toolCallId: "call_1/2", detail: "a.ts", preview: "a.ts" });
  push({ kind: "tool_start", round: 1, toolName: "bash", toolCallId: "call_1/3", detail: "npm run build", preview: "npm run build" });
  push({ kind: "tool_end", round: 1, toolName: "bash", toolCallId: "call_1/1", detail: "ok", durationMs: 3 });
  push({ kind: "tool_end", round: 1, toolName: "bash", toolCallId: "call_1/3", detail: "boom", isError: true, durationMs: 4 });
  push({ kind: "tool_start", round: 1, toolName: "read", toolCallId: "call_1/2/1", detail: "b.ts", preview: "b.ts" });
  push({ kind: "fallback", round: 1, title: "模型顺延 (1/2): p1/m1 → p2/m2", detail: "[quota_or_rate_limit] HTTP 429" });
  push({ kind: "tool_end", round: 1, toolName: "codemode", toolCallId: "call_1", detail: "late" });
  push({ kind: "tool_start", round: 2, toolName: "codemode", toolCallId: "call_1", preview: "codemode" });
  push({ kind: "tool_end", round: 2, toolName: "bash", toolCallId: "call_1/9", detail: "orphan" });
  push({ kind: "tool_start", round: 2, toolName: "write", toolCallId: "call_1/1", preview: "c.ts" });
  push({ kind: "tool_start", round: 2, toolName: "bash", toolCallId: "call_7/1", preview: "父卡缺失" });
  push({ kind: "text_delta", round: 2, blockId: 1, detail: "输出" });
  push({ kind: "tool_end", round: 2, toolName: "bash", toolCallId: "call_7/1", detail: "done" });
  push({ kind: "tool_end", round: 2, toolName: "write", toolCallId: "call_1/1", detail: "w", isError: true });
  return events;
}

test("test_nested_codemode_timeline_incremental_matches_full_at_every_split_point", () => {
  const events = buildNestedCodemodeEvents();
  for (const running of [true, false]) {
    for (let split = 0; split <= events.length; split += 1) {
      let state = appendTimelineEvents(createTimelineState(), events.slice(0, split), running);
      state = appendTimelineEvents(state, events.slice(split), running);
      state = finalizeTimelineRunningState(state, running);
      assert.deepStrictEqual(
        state.items,
        reduceTimelineItems(events, running),
        `split=${split} running=${running} 嵌套工具调用的增量与全量输出必须一致`,
      );
      assertTimelineKeysAllocated(state);
    }
  }
  // 逐段追加 + 每段 finalize 投影后继续作为输入（含 finalize(false) 后跨过 fallback 边界）：与全量归约逐段等价
  for (const running of [true, false]) {
    for (const size of [1, 2, 3, 5]) {
      let state = createTimelineState();
      for (let i = 0; i < events.length; i += size) {
        const chunk = events.slice(i, i + size);
        state = appendTimelineEvents(state, chunk, true);
        state = finalizeTimelineRunningState(state, running);
        assert.deepStrictEqual(
          state.items,
          reduceTimelineItems(events.slice(0, i + chunk.length), running),
          `size=${size} at=${i} running=${running} 投影后继续追加必须与全量归约等价`,
        );
      }
    }
  }

  // 全量归约的最终结构：子调用只出现在父卡 children 中，不重复出现在顶层
  const settled = reduceTimelineItems(events, false);
  assert.deepEqual(
    settled.map((it) => (it.type === "tool" ? `tool:${it.toolCallId}` : `${it.type}:${it.round}`)),
    ["thinking:1", "tool:call_1", "event:1", "tool:call_1", "round:2", "tool:call_1", "tool:call_7/1", "assistant:2"],
  );
  const [r1Parent, lateParentEnd] = settled.filter((it) => it.type === "tool" && it.round === 1);
  assert.equal(r1Parent.status, "interrupted");
  assert.equal(r1Parent.children?.length, 3);
  assert.deepEqual(
    r1Parent.children.map((c) => [c.toolCallId, c.status, c.parentToolCallId, (c.children ?? []).map((g) => [g.toolCallId, g.status, g.parentToolCallId])]),
    [["call_1/1", "done", "call_1", []], ["call_1/2", "interrupted", "call_1", [["call_1/2/1", "interrupted", "call_1/2"]]], ["call_1/3", "error", "call_1", []]],
  );
  // fallback 清空索引后迟到的父 tool_end 无法合并，按原逻辑成为顶层孤儿卡
  assert.equal(lateParentEnd.toolCallId, "call_1");
  assert.equal(lateParentEnd.status, "done");
  assert.equal(lateParentEnd.children, undefined);
  const r2Parent = settled.find((it) => it.type === "tool" && it.round === 2 && it.toolCallId === "call_1");
  assert.equal(r2Parent.status, "interrupted");
  assert.deepEqual(
    r2Parent.children.map((c) => [c.toolCallId, c.status]),
    [["call_1/9", "done"], ["call_1/1", "error"]],
  );
  const orphanChild = settled.find((it) => it.type === "tool" && it.toolCallId === "call_7/1");
  assert.equal(orphanChild.parentToolCallId, "call_7");
  assert.equal(orphanChild.children, undefined);
  // 父卡 + 子卡 + 孙调用的 key 全局唯一
  const allKeys = [];
  const walkKeys = (list) => {
    for (const it of list) {
      allKeys.push(it.key);
      if (it.children) walkKeys(it.children);
    }
  };
  walkKeys(settled);
  assert.equal(allKeys.length, 14);
  assert.equal(new Set(allKeys).size, allKeys.length);
});

test("test_nested_tool_call_updates_only_replace_target_child_and_ancestor_cards", () => {
  const events = buildNestedCodemodeEvents();
  // thinking + 父卡 + call_1/1 + call_1/2（均 running）
  const state1 = appendTimelineEvents(createTimelineState(), events.slice(0, 4), true);
  const [thinking1, parent1] = state1.items;
  const [child11, child12] = parent1.children;

  // 结束 call_1/1：仅父卡与 call_1/1 换新引用，thinking 与同父下 call_1/2 保持原引用
  const state2 = appendTimelineEvents(state1, [events[5]], true);
  assert.equal(state2.items.length, 2);
  assert.equal(state2.items[0], thinking1, "无关历史项保持原引用");
  const parent2 = state2.items[1];
  assert.notEqual(parent2, parent1);
  assert.notEqual(parent2.children[0], child11);
  assert.equal(parent2.children[0].status, "done");
  assert.equal(parent2.children[1], child12, "同父下未变子卡保持原引用");
  assert.equal(state2.items[1].children.length, 2, "子调用不重复进入顶层");
  // 输入 state 不被修改（不可变契约）
  assert.equal(parent1.children[0], child11);
  assert.equal(child11.status, "running");

  // 新增子调用 call_1/3：仅父卡换引用，已有两个子卡引用均不变
  const state3 = appendTimelineEvents(state2, [events[4]], true);
  const parent3 = state3.items[1];
  assert.notEqual(parent3, parent2);
  assert.equal(parent3.children[0], parent2.children[0]);
  assert.equal(parent3.children[1], parent2.children[1]);
  assert.equal(parent3.children.length, 3);
  assert.equal(state3.items[0], thinking1);

  // 结束 call_1/3（error）后，孙调用 call_1/2/1 归组到嵌套子卡 call_1/2 下：仅 call_1/2 与父卡换引用
  const state4 = appendTimelineEvents(state3, [events[6]], true);
  const state5 = appendTimelineEvents(state4, [events[7]], true);
  const parent5 = state5.items[1];
  assert.equal(parent5.children[0], parent3.children[0]);
  assert.equal(parent5.children[2], state4.items[1].children[2]);
  assert.notEqual(parent5.children[1], parent3.children[1]);
  assert.deepEqual(
    parent5.children[1].children.map((g) => [g.toolCallId, g.status, g.parentToolCallId]),
    [["call_1/2/1", "running", "call_1/2"]],
  );
  assert.equal(state5.items[0], thinking1);

  // fallback：父卡、call_1/2 与孙调用收口为 interrupted；已 done / error 的子卡与 thinking 保持原引用
  const fallbackState = appendTimelineEvents(state5, [events[8]], true);
  assert.deepEqual(fallbackState.items.map((it) => it.type), ["thinking", "tool", "event"]);
  const fallbackParent = fallbackState.items[1];
  assert.equal(fallbackState.items[0], thinking1);
  assert.equal(state5.items[1], parent5, "输入 state 不被修改");
  assert.notEqual(fallbackParent, parent5);
  assert.equal(fallbackParent.status, "interrupted");
  assert.equal(fallbackParent.endedAt, events[8].timestamp);
  assert.equal(fallbackParent.children[0], parent5.children[0], "已 done 子卡保持原引用");
  assert.equal(fallbackParent.children[2], parent5.children[2], "已 error 子卡保持原引用");
  assert.equal(fallbackParent.children[1].status, "interrupted");
  assert.equal(fallbackParent.children[1].children[0].status, "interrupted");
  assert.equal(parent5.children[1].status, "running");
  // 无 running 项后 finalize(false) 不再产生新引用
  assert.equal(finalizeTimelineRunningState(fallbackState, false), fallbackState);

  // finalize(false)：父卡仍 running 但已无其他流式项时仅父卡树内 running 项收口；空追加返回原 state
  assert.equal(appendTimelineEvents(state2, [], true), state2);
  const settled2 = finalizeTimelineRunningState(state2, false);
  assert.equal(settled2.items[0], thinking1, "非流式 thinking 保持原引用");
  assert.equal(settled2.items[1].children[0], state2.items[1].children[0], "已 done 子卡保持原引用");
  assert.equal(settled2.items[1].children[1].status, "interrupted");
  assert.notEqual(settled2.items[1], state2.items[1]);

  // 投影后的 state 继续追加：索引已同步到新引用，迟到的子 tool_end 仍合并到嵌套子卡而非生成孤儿卡
  const lateReadEnd = { seq: 90, round: 1, kind: "tool_end", toolName: "read", toolCallId: "call_1/2", detail: "late-read", durationMs: 9, timestamp: "2026-01-01T00:09:00.000Z" };
  const resumed = finalizeTimelineRunningState(appendTimelineEvents(settled2, [lateReadEnd], true), false);
  assert.equal(resumed.items.filter((it) => it.type === "tool").length, 1);
  const [resumedParent] = resumed.items.filter((it) => it.type === "tool");
  assert.equal(resumedParent.status, "interrupted");
  assert.equal(resumedParent.children[0], settled2.items[1].children[0], "未变子卡跨投影续写仍保持原引用");
  assert.deepEqual(
    resumedParent.children.map((c) => [c.toolCallId, c.status, c.output]),
    [["call_1/1", "done", "ok"], ["call_1/2", "done", "late-read"]],
  );
  assert.deepStrictEqual(
    resumed.items,
    reduceTimelineItems([events[0], events[1], events[2], events[3], events[5], lateReadEnd], false),
  );
});

// ---------- 3. 快照字段级比较 ----------

function makeSummary(overrides = {}) {
  return {
    taskId: "t-1",
    cwd: "/repo",
    parentSessionId: "conv-1",
    title: "任务A",
    parentSessionTitle: "会话甲",
    status: "running",
    roundCount: 1,
    turnCount: 2,
    updatedAt: "2026-01-01T00:00:01.000Z",
    lastActivityAt: "2026-01-01T00:00:02.000Z",
    lastTool: "bash",
    createdAt: "2026-01-01T00:00:00.000Z",
    question: null,
    error: null,
    ...overrides,
  };
}

function makeRecord(overrides = {}) {
  return {
    ...makeSummary(),
    status: "done",
    tier: "default",
    readOnly: false,
    model: "m1",
    provider: "p1",
    thinking: "high",
    summary: "完成",
    stopReason: null,
    exitCode: 0,
    options: ["a", "b"],
    verifiedCommands: ["node --test"],
    gitChanges: ["M src/a.ts"],
    executedCommands: [{ round: 1, startSeq: 1, endSeq: 2, command: "echo a", isError: false, durationMs: 10 }],
    ...overrides,
  };
}

function makeGroup(overrides = {}) {
  return {
    groupKey: "session:conv-1",
    parentSessionId: "conv-1",
    parentSessionTitle: "会话甲",
    cwd: "/repo",
    runningCount: 1,
    latestActivityAt: "2026-01-01T00:00:02.000Z",
    tasks: [makeSummary()],
    ...overrides,
  };
}

test("test_snapshot_equality_skips_unchanged_and_detects_field_changes", () => {
  // 内容相同但引用全新（模拟每轮轮询的新 JSON）：必须判等以跳过 setState
  assert.equal(taskSummaryEqual(makeSummary(), makeSummary()), true);
  assert.equal(taskSummariesEqual([makeSummary()], [makeSummary()]), true);
  assert.equal(taskGroupsEqual([makeGroup()], [makeGroup()]), true);
  assert.equal(taskRecordsEqual(makeRecord(), makeRecord()), true);
  assert.equal(taskRecordsEqual(null, null), true);
  assert.equal(taskRecordsEqual(undefined, null), true);
  assert.equal(taskSummariesEqual([], []), true);

  // 任一关键展示字段变化：必须判不等以触发更新
  for (const patch of [
    { status: "done" },
    { roundCount: 2 },
    { turnCount: 3 },
    { updatedAt: "2026-01-01T00:00:09.000Z" },
    { lastActivityAt: "2026-01-01T00:00:09.000Z" },
    { title: "新标题" },
    { parentSessionTitle: "新会话标题" },
    { lastTool: "read" },
    { question: "待确认？" },
    { error: "失败" },
  ]) {
    assert.equal(taskSummaryEqual(makeSummary(), makeSummary(patch)), false, `摘要字段 ${Object.keys(patch)[0]} 变化应触发更新`);
    assert.equal(taskSummariesEqual([makeSummary()], [makeSummary(patch)]), false);
  }
  for (const patch of [
    { summary: "新摘要" },
    { question: "新问题" },
    { error: "新错误" },
    { model: "m2" },
    { provider: "p2" },
    { thinking: "low" },
    { tier: "fast" },
    { readOnly: true },
    { exitCode: 1 },
    { stopReason: "cancelled" },
    { options: ["a"] },
    { verifiedCommands: ["node --test", "npm run build"] },
    { gitChanges: ["M src/a.ts", "A src/b.ts"] },
    { executedCommands: [{ round: 1, startSeq: 1, endSeq: 2, command: "echo a", isError: true, durationMs: 10 }] },
    { executedCommands: [] },
    { prompt: "新的启动 prompt" },
  ]) {
    assert.equal(taskRecordsEqual(makeRecord(), makeRecord(patch)), false, `详情字段 ${Object.keys(patch)[0]} 变化应触发更新`);
  }
  assert.equal(taskRecordsEqual(makeRecord(), null), false);
  assert.equal(taskRecordsEqual(null, makeRecord()), false);

  // 列表长度 / 分组字段 / 组内任务变化
  assert.equal(taskSummariesEqual([makeSummary()], []), false);
  assert.equal(taskSummariesEqual([makeSummary()], [makeSummary(), makeSummary({ taskId: "t-2" })]), false);
  assert.equal(taskGroupsEqual([makeGroup()], [makeGroup({ runningCount: 0 })]), false);
  assert.equal(taskGroupsEqual([makeGroup()], [makeGroup({ parentSessionTitle: "补齐标题" })]), false);
  assert.equal(taskGroupsEqual([makeGroup()], [makeGroup({ latestActivityAt: "2026-01-01T00:00:09.000Z" })]), false);
  assert.equal(taskGroupsEqual([makeGroup()], [makeGroup({ tasks: [makeSummary({ status: "done" })] })]), false);
  assert.equal(taskGroupsEqual([makeGroup()], []), false);

  // undefined 与 null 的可选字段视为同一空态
  const a = makeRecord();
  delete a.model;
  assert.equal(taskRecordsEqual(a, makeRecord({ model: undefined })), true);
  assert.equal(taskRecordsEqual(a, makeRecord({ model: "m1" })), false);
});

// ---------- 4. 监控快照剥离 recentEvents ----------

function createFakePi(dir, countFile) {
  const scriptPath = join(dir, "fake-pi-perf.mjs");
  const script = `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from "node:fs";
for await (const _chunk of process.stdin) {}
appendFileSync(${JSON.stringify(countFile)}, "1\\n", "utf8");
process.stdout.write(JSON.stringify({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "echo step" } }) + "\\n");
process.stdout.write(JSON.stringify({ type: "tool_execution_end", toolCallId: "c1", toolName: "bash", isError: false }) + "\\n");
writeFileSync(process.env.PI_WORKER_OUTCOME_FILE, JSON.stringify({
  status: "done",
  summary: "完成",
  question: null,
  options: [],
  verifiedCommands: [],
  stopReason: null,
  error: null,
}), { mode: 0o600 });
process.exit(0);
`;
  writeFileSync(scriptPath, script, { mode: 0o755 });
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

function startMcpClient(env) {
  const clean = { ...process.env };
  delete clean.PI_SUBAGENT_CHILD;
  delete clean.PI_WORKER_DEPTH;
  delete clean.PI_WORKER_AGY;
  delete clean.ANTIGRAVITY_LS_ADDRESS;
  delete clean.ANTIGRAVITY_CSRF_TOKEN;
  const child = spawn(process.execPath, [SERVER_PATH], {
    cwd: ROOT,
    env: { ...clean, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const pending = new Map();
  let buf = "";
  let nextId = 1;
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    let idx = buf.indexOf("\n");
    while (idx >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      idx = buf.indexOf("\n");
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });
  const request = (method, params = {}) => new Promise((res) => {
    const id = nextId++;
    pending.set(id, res);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
  const close = () => new Promise((res) => {
    child.once("close", (code) => res(code));
    child.stdin.end();
  });
  return { request, close };
}

test("test_monitor_payload_strips_recent_events_but_status_keeps_them", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-worker-perf-"));
  let client;
  try {
    const workDir = join(dir, "repo");
    mkdirSync(workDir, { recursive: true });
    const fakePi = createFakePi(dir, join(dir, "rounds.txt"));
    client = startMcpClient({
      PI_WORKER_BIN: fakePi,
      PI_WORKER_STATE_DIR: join(dir, "state"),
      PI_WORKER_AGY: "1",
    });

    const started = await client.request("tools/call", {
      name: "pi_worker_start",
      arguments: { cwd: workDir, prompt: "perf task", parentSessionId: "conv-perf", waitSeconds: 5 },
    });
    assert.equal(started.result.isError, undefined);
    const tid = started.result.structuredContent.taskId;
    // start 返回结构不受影响：仍含 recentEvents
    assert.ok(Array.isArray(started.result.structuredContent.recentEvents));

    // app_snapshot：task 不含 recentEvents，其余关键字段与 stream 保留
    const snap = await client.request("tools/call", {
      name: "pi_worker_app_snapshot",
      arguments: { taskId: tid, parentSessionId: "conv-perf", offset: 0 },
    });
    assert.equal(snap.result.isError, undefined);
    const snapTask = snap.result.structuredContent.task;
    assert.equal(snapTask.taskId, tid);
    assert.equal("recentEvents" in snapTask, false, "监控快照 task 必须剥离 recentEvents");
    assert.equal(snapTask.status, "done");
    assert.equal(snapTask.summary, "完成");
    assert.ok(Array.isArray(snapTask.executedCommands));
    assert.ok(snap.result.structuredContent.stream.events.length >= 1);
    assert.equal(snap.result.content[0].text.includes('"recentEvents"'), false);

    // pi_worker_monitor 同样走 buildMonitorPayload：task 不含 recentEvents
    const mon = await client.request("tools/call", {
      name: "pi_worker_monitor",
      arguments: { taskId: tid, parentSessionId: "conv-perf" },
    });
    assert.equal(mon.result.isError, undefined);
    assert.equal("recentEvents" in mon.result.structuredContent.task, false);

    // pi_worker_status 不受影响：仍返回完整 recentEvents
    const status = await client.request("tools/call", {
      name: "pi_worker_status",
      arguments: { taskId: tid },
    });
    assert.equal(status.result.isError, undefined);
    assert.ok(Array.isArray(status.result.structuredContent.recentEvents));
    assert.ok(status.result.structuredContent.recentEvents.length >= 1);
  } finally {
    if (client) await client.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- 5. app.tsx / monitor.html 接线静态契约 ----------

test("test_app_tsx_wires_visibility_pause_memo_and_incremental_timeline", () => {
  const appSource = readFileSync(join(UI_SRC, "app.tsx"), "utf8");
  const html = readFileSync(join(ROOT, "plugins", "pi-worker", "ui", "monitor.html"), "utf8");

  // 后台暂停：visibilitychange 监听 + hidden 时跳过定时调度
  assert.match(appSource, /document\.addEventListener\("visibilitychange",\s*onVisibilityChange\)/);
  assert.match(appSource, /document\.removeEventListener\("visibilitychange",\s*onVisibilityChange\)/);
  assert.match(appSource, /typeof document !== "undefined" && document\.hidden/);
  assert.match(appSource, /idleStreakRef\.current = 0/);
  assert.match(appSource, /idleStreak,\s*\n\s*\}\);/);
  assert.match(html, /visibilitychange/);

  // memo 包裹：五类卡片 + TimelineCard 内部 memo 版
  const memoFns = appSource.match(/React\.memo\(function (MarkdownView|ThinkingBlock|ToolCard|AssistantCard|GenericEventRow)/g) ?? [];
  assert.equal(memoFns.length, 5);
  assert.match(appSource, /React\.memo\(TimelineCard\)/);
  assert.match(appSource, /<MemoTimelineCard/);
  // 逐卡稳定 expand 引用，避免展开态变化击穿其他卡片 memo
  assert.match(appSource, /expand=\{itemExpandControl\(expand, item\.key\)\}/);

  // 无变更跳过 setState 的字段级比较接线
  assert.match(appSource, /taskSummariesEqual\(tasksRef\.current, nextTasks\)/);
  assert.match(appSource, /taskGroupsEqual\(groupsRef\.current, nextGroups\)/);
  assert.match(appSource, /taskRecordsEqual\(currentTaskRef\.current, incomingTask\)/);

  // 增量归约接线：前缀引用校验 + 全量重建兜底
  assert.match(appSource, /appendTimelineEvents\(state, canAppend \? nextEvents\.slice\(consumed\.length\) : nextEvents, true\)/);
  assert.match(appSource, /finalizeTimelineRunningState\(state, running\)\.items/);
  assert.match(appSource, /createTimelineState\(\)/);
});

// ---------- 6. 滑动窗口滞回 ----------

test("test_slice_ui_events_window_hysteresis_keeps_incremental_append_below_trim_threshold", () => {
  assert.equal(MAX_UI_EVENTS, 2000, "目标窗口保持 2000");
  assert.ok(UI_EVENTS_TRIM_THRESHOLD > MAX_UI_EVENTS, "滞回阈值必须大于目标窗口");
  const seqs = (n) => Array.from({ length: n }, (_, i) => ({ seq: i + 1 }));

  // 目标窗口内：原样返回（同一引用，不复制）
  for (const n of [0, 1, 1999, 2000]) {
    const list = seqs(n);
    assert.equal(sliceUiEventsWindow(list), list, `length=${n} 不应复制`);
  }
  // 滞回带 (2000, 2400]：每来新事件都保持纯追加（原样返回），前缀元素引用不变 → app.tsx 走 canAppend 增量路径
  for (let n = MAX_UI_EVENTS + 1; n <= UI_EVENTS_TRIM_THRESHOLD; n += 1) {
    const list = seqs(n);
    const out = sliceUiEventsWindow(list);
    assert.equal(out, list, `length=${n} 处于滞回带内不得裁切头部`);
  }
  // 越过滞回阈值：一次性裁回目标窗口（保留末尾 MAX_UI_EVENTS 条）
  const over = seqs(UI_EVENTS_TRIM_THRESHOLD + 1);
  const trimmed = sliceUiEventsWindow(over);
  assert.equal(trimmed.length, MAX_UI_EVENTS);
  assert.equal(trimmed[0], over[over.length - MAX_UI_EVENTS]);
  assert.equal(trimmed[MAX_UI_EVENTS - 1], over[over.length - 1]);
  // 裁切后再次追加：回到滞回带，不再裁切
  const grown = sliceUiEventsWindow([...trimmed, { seq: 9999 }]);
  assert.equal(grown.length, MAX_UI_EVENTS + 1);
  assert.equal(grown[0], trimmed[0]);
  // 显式 maxEvents 仍带默认滞回；trimThreshold <= maxEvents 时退化为硬上限（旧行为）
  const custom = seqs(150);
  assert.equal(sliceUiEventsWindow(custom, 100), custom);
  assert.equal(sliceUiEventsWindow(custom, 100, 100).length, 100);
  assert.equal(sliceUiEventsWindow(custom, 100, 120).length, 100);

  // 模拟 app.tsx 归约循环：[...prev, ...incoming] → 窗口 → 前缀引用校验；统计全量重建次数与发生位置
  let consumed = [];
  const rebuildAt = [];
  for (let seq = 1; seq <= UI_EVENTS_TRIM_THRESHOLD + 1; seq += 1) {
    const next = sliceUiEventsWindow([...consumed, { seq }]);
    // 与 app.tsx 一致：前缀元素逐一引用相等才走增量路径
    const canAppend = next.length >= consumed.length && consumed.every((ev, i) => ev === next[i]);
    if (!canAppend) rebuildAt.push(next.length);
    consumed = next;
  }
  // 旧实现越过 2000 后每批都重建（401 次）；滞回后仅在越过 2400 时重建一次
  assert.deepEqual(rebuildAt, [MAX_UI_EVENTS]);
});

test("test_app_tsx_wires_stable_keys_hysteresis_window_and_catchup_prune_guard", () => {
  const appSource = readFileSync(join(UI_SRC, "app.tsx"), "utf8");
  const timelineSource = readFileSync(join(UI_SRC, "timeline.ts"), "utf8");
  const html = readFileSync(join(ROOT, "plugins", "pi-worker", "ui", "monitor.html"), "utf8");

  // 1. 卡片 key 与窗口下标解耦：timeline.ts 不再把 idx / eventCount 写进 key，基座 key 仅由 round / seq / toolCallId / blockId 构成
  assert.doesNotMatch(timelineSource, /\$\{idx\}/);
  assert.doesNotMatch(timelineSource, /eventCount/);
  for (const base of [
    "round-${round}-${ev.seq}",
    "thinking-${round}-${ev.seq}",
    "assistant-${round}-${ev.seq}",
    "tool-end-${round}-${ev.seq}",
    "ev-${round}-${ev.seq}",
  ]) {
    assert.ok(timelineSource.includes(base), `timeline.ts 缺少稳定 key 基座 ${base}`);
  }
  assert.ok(
    timelineSource.includes("toolCallId ? `tool-${round}-${toolCallId}-${ev.seq}` : `tool-${round}-${ev.seq}`"),
    "带 toolCallId 的工具卡 key 应为 tool-${round}-${toolCallId}-${ev.seq}",
  );

  // 2. 滑动窗口滞回：窗口常量与切片逻辑下沉到纯模块，reset / 追加两条路径统一经 sliceUiEventsWindow
  assert.match(appSource, /import \{[^}]*\bsliceUiEventsWindow\b[^}]*\} from "\.\/events-window\.ts";/);
  assert.match(appSource, /const next = sliceUiEventsWindow\(incomingEvents\)/);
  assert.match(appSource, /setEvents\(\(prev\) => sliceUiEventsWindow\(\[\.\.\.prev, \.\.\.incomingEvents\]\)\)/);
  assert.doesNotMatch(appSource, /const MAX_UI_EVENTS/, "窗口常量应下沉到 events-window.ts 便于单测");

  // 3. 追赶态保护：hasMore 入 state；展开集合剔除受追赶态门控；切换任务仍整体清空
  assert.match(appSource, /const \[streamHasMore, setStreamHasMore\] = useState\(false\)/);
  assert.match(appSource, /setStreamHasMore\(hasMore\)/);
  assert.match(appSource, /setExpandedKeys\(\(prev\) => reconcileExpandedKeys\(prev, timelineItems, [^)]+\)\);\n\s*\}, \[timelineItems, [^\]]+\]\);/);
  assert.match(appSource, /setExpandedKeys\(clearExpandedKeys\(\)\);\n\s*\}, \[selectedTaskId\]\);/);

  // 4. 构建产物已随源码重编：滞回窗口函数（默认 2000 / 2400）已打包进 monitor.html
  assert.match(html, /=2e3,\w+=2400\)/);
});
