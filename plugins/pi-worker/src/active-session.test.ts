/** active-session.ts 单测：node --test src/active-session.test.ts */
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import test from "node:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activeSessionPath, readSuggestedSessionId } from "./active-session.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-worker-active-session-"));
const file = join(dir, "last-active-session.json");
const now = new Date("2026-01-01T12:00:00Z");

test("activeSessionPath：环境变量覆盖优先", () => {
  assert.equal(activeSessionPath({ PI_WORKER_ACTIVE_SESSION_PATH: "/x/y.json", HOME: "/h" }), "/x/y.json");
  assert.equal(activeSessionPath({ HOME: "/h" }), "/h/.pi/agent/pi-worker/last-active-session.json");
});

test("30 分钟内且含 conversationId → 返回", () => {
  writeFileSync(file, JSON.stringify({ conversationId: "c1", updatedAt: Date.parse("2026-01-01T11:45:00Z") }));
  assert.equal(readSuggestedSessionId(file, now), "c1");
  writeFileSync(file, JSON.stringify({ conversationId: "c1", updatedAt: Date.parse("2026-01-01T11:45:00Z") / 1000 }));
  assert.equal(readSuggestedSessionId(file, now), "c1");
  writeFileSync(file, JSON.stringify({ conversationId: "c1", updatedAt: "2026-01-01T11:45:00Z" }));
  assert.equal(readSuggestedSessionId(file, now), "c1");
});

test("超过 30 分钟 / 缺 conversationId / 文件不存在 / 非法 JSON → null", () => {
  writeFileSync(file, JSON.stringify({ conversationId: "c1", updatedAt: Date.parse("2026-01-01T11:00:00Z") }));
  assert.equal(readSuggestedSessionId(file, now), null);
  writeFileSync(file, JSON.stringify({ conversationId: "  ", updatedAt: Date.parse("2026-01-01T11:59:00Z") }));
  assert.equal(readSuggestedSessionId(file, now), null);
  writeFileSync(file, JSON.stringify({ conversationId: "c1" }));
  assert.equal(readSuggestedSessionId(file, now), null);
  writeFileSync(file, "{not json");
  assert.equal(readSuggestedSessionId(file, now), null);
  assert.equal(readSuggestedSessionId(join(dir, "missing.json"), now), null);
});
