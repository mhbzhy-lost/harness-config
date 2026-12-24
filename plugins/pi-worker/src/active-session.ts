/**
 * 最近前台对话记录（由 AGY `UserPromptSubmit` hook `--record-active-session` 原子写入）。
 * 供监控面板在未绑定会话时给出「最近对话」建议；任何读取/解析失败一律静默返回 null。
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

export const ACTIVE_SESSION_TTL_MS = 30 * 60 * 1000;

export function activeSessionPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.PI_WORKER_ACTIVE_SESSION_PATH?.trim();
  if (override) return override;
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || "";
  return join(home, ".pi", "agent", "pi-worker", "last-active-session.json");
}

/** updatedAt 兼容 epoch 秒 / epoch 毫秒 / ISO 字符串 */
function parseUpdatedAt(value: unknown): number | null {
  let ms: number;
  if (typeof value === "number" && Number.isFinite(value)) {
    ms = value > 1e12 ? value : value * 1000;
  } else if (typeof value === "string" && value.trim()) {
    ms = Date.parse(value);
    if (!Number.isFinite(ms)) {
      const n = Number(value);
      if (!Number.isFinite(n)) return null;
      ms = n > 1e12 ? n : n * 1000;
    }
  } else {
    return null;
  }
  return Number.isFinite(ms) ? ms : null;
}

export function readSuggestedSessionId(
  filePath: string,
  now: Date = new Date(),
  ttlMs: number = ACTIVE_SESSION_TTL_MS,
): string | null {
  try {
    const raw = readFileSync(filePath, "utf8");
    const data = JSON.parse(raw) as Record<string, unknown>;
    const conversationId = typeof data.conversationId === "string" ? data.conversationId.trim() : "";
    if (!conversationId) return null;
    const updatedAt = parseUpdatedAt(data.updatedAt);
    if (updatedAt === null) return null;
    const age = now.getTime() - updatedAt;
    if (age < 0 || age > ttlMs) return null;
    return conversationId;
  } catch {
    return null;
  }
}
