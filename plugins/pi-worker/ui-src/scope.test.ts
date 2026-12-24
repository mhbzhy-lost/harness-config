/** scope.ts 纯逻辑单测：node --test ui-src/scope.test.ts */
import assert from "node:assert/strict";
import test from "node:test";
import {
  EMPTY_SCOPE,
  initialFallbackListSessionsOnly,
  isSuggestedGroup,
  mergeToolResultScope,
  pickAvailableGroups,
  shouldScheduleInitialFallback,
} from "./scope.ts";
import type { ScopeGroupLike } from "./scope.ts";

function group(
  parentSessionId: string | null,
  latestActivityAt: string,
  runningCount = 0,
  tasks = 1,
): ScopeGroupLike {
  return {
    groupKey: parentSessionId ? `session:${parentSessionId}` : "cwd:/x",
    parentSessionId,
    parentSessionTitle: null,
    cwd: "/x",
    runningCount,
    latestActivityAt,
    tasks: Array.from({ length: tasks }, (_, i) => ({
      taskId: `${parentSessionId ?? "cwd"}-${i}`,
      cwd: "/x",
      parentSessionId: parentSessionId ?? undefined,
      status: i < runningCount ? "running" : "done",
      roundCount: 0,
      turnCount: 0,
      updatedAt: latestActivityAt,
      lastActivityAt: latestActivityAt,
    })),
  };
}

test("对话面未锁定收到空作用域 payload：fail-closed 且保留 groups 作可选会话列表", () => {
  const d = mergeToolResultScope(EMPTY_SCOPE, null, true);
  assert.equal(d.acceptPayload, false);
  assert.equal(d.preservePreviousSession, false);
  assert.equal(d.keepAsAvailableGroups, true);
  assert.deepEqual(d.nextScope, EMPTY_SCOPE);
});

test("对话面已锁定收到空作用域 payload：拒绝降级为 all，不作为候选列表", () => {
  const locked = { parentSessionId: "s1", parentSessionTitle: "t", cwd: null };
  const d = mergeToolResultScope(locked, null, true);
  assert.equal(d.acceptPayload, false);
  assert.equal(d.preservePreviousSession, true);
  assert.equal(d.keepAsAvailableGroups, false);
  assert.equal(d.nextScope.parentSessionId, "s1");
});

test("global 视图空作用域 payload 允许全量，不作候选列表", () => {
  const d = mergeToolResultScope(EMPTY_SCOPE, null, false);
  assert.equal(d.acceptPayload, true);
  assert.equal(d.keepAsAvailableGroups, false);
});

test("带 parentSessionId 的 payload 正常锁定，不作候选列表", () => {
  const d = mergeToolResultScope(EMPTY_SCOPE, { parentSessionId: "s2", parentSessionTitle: null, cwd: "/y" }, true);
  assert.equal(d.acceptPayload, true);
  assert.equal(d.keepAsAvailableGroups, false);
  assert.equal(d.nextScope.parentSessionId, "s2");
});

test("pickAvailableGroups：过滤无会话分组；suggested 置顶 > 运行中优先 > 活跃倒序", () => {
  const idleNew = group("a", "2026-01-01T10:00:00Z");
  const idleOld = group("b", "2026-01-01T09:00:00Z");
  const running = group("c", "2026-01-01T08:00:00Z", 1, 3);
  const suggestedIdle = group("d", "2026-01-01T07:00:00Z");
  const noSession = group(null, "2026-01-01T11:00:00Z");
  const out = pickAvailableGroups([noSession, idleNew, idleOld, running, suggestedIdle], "d");
  assert.deepEqual(out.map((g) => g.parentSessionId), ["d", "c", "a", "b"]);
  assert.deepEqual(pickAvailableGroups(null), []);
  assert.deepEqual(pickAvailableGroups([noSession]), []);
  assert.equal(isSuggestedGroup(suggestedIdle, "d"), true);
  assert.equal(isSuggestedGroup(idleNew, "d"), false);
  assert.equal(isSuggestedGroup(suggestedIdle, null), false);
});

test("600ms 兜底：global 发全量快照；对话面未锁定仅拉会话列表；对话面已锁定不发", () => {
  assert.equal(shouldScheduleInitialFallback(false), true);
  assert.equal(shouldScheduleInitialFallback(true), true);
  assert.equal(initialFallbackListSessionsOnly(false, false), false);
  assert.equal(initialFallbackListSessionsOnly(true, false), true);
  assert.equal(initialFallbackListSessionsOnly(true, true), false);
});
