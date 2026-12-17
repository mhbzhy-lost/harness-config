// 六大 Harness 适配器统一入口：探测、加载 ConfigSnapshot / TrajectorySession。
// `homeDir`（`--home`）存在时各适配器严格忽略 CODEX_HOME / CLAUDE_CONFIG_DIR / XDG_CONFIG_HOME / XDG_DATA_HOME / PI_CODING_AGENT_DIR。

import { statSafe, redactDeep, normalizeWindow } from '../ir.mjs';

export { SUPPORTED_HARNESSES } from '../ir.mjs';

import * as agy from './agy.mjs';
import * as pi from './pi.mjs';
import * as qwen from './qwen.mjs';
import * as claude from './claude.mjs';
import * as codex from './codex.mjs';
import * as opencode from './opencode.mjs';

/** 按固定顺序注册的适配器；键名即 `--harness` 取值。 */
export const ADAPTERS = Object.freeze({ agy, pi, qwen, claude, codex, opencode });

function requireAdapter(harness) {
  const a = ADAPTERS[harness];
  if (!a) {
    const supported = Object.keys(ADAPTERS).join(' | ');
    throw new TypeError(`不支持的 harness: ${String(harness)}（可选 ${supported} | all）`);
  }
  return a;
}

function assertHomeDir(homeDir) {
  if (homeDir !== undefined && homeDir !== null && homeDir !== '' && !statSafe(homeDir)?.isDirectory()) {
    throw new Error(`--home 目录不存在: ${homeDir}`);
  }
}

function cleanHomeDir(homeDir) {
  return typeof homeDir === 'string' && homeDir.trim() ? homeDir : undefined;
}

/**
 * 探测各 Harness 安装状态。
 * @param {{homeDir?: string|null}} [opts]
 * @returns {Record<string, {harness: string, availability: 'present'|'partial'|'missing', rootDir: string|null, signals: string[]}>}
 */
export function detectHarnesses(opts = {}) {
  assertHomeDir(opts.homeDir);
  const o = { homeDir: cleanHomeDir(opts.homeDir) };
  const out = {};
  for (const [name, adapter] of Object.entries(ADAPTERS)) out[name] = adapter.detect(o);
  return out;
}

/**
 * 加载 ConfigSnapshot（统一 IR，已深度脱敏）。
 * @param {string} harness
 * @param {{homeDir?: string|null}} [opts]
 */
export function loadHarnessConfig(harness, opts = {}) {
  const adapter = requireAdapter(harness);
  assertHomeDir(opts.homeDir);
  return redactDeep(adapter.loadConfig({ homeDir: cleanHomeDir(opts.homeDir) }));
}

/**
 * 加载 TrajectorySession 列表（统一 IR，已深度脱敏）。
 * @param {string} harness
 * @param {{homeDir?: string|null, sinceMs?: number, days?: number, maxSessions?: number, zstdBin?: string}} [opts]
 */
export function loadHarnessSessions(harness, opts = {}) {
  const adapter = requireAdapter(harness);
  assertHomeDir(opts.homeDir);
  const { sinceMs, maxSessions } = normalizeWindow(opts);
  const sessions = adapter.loadSessions({ ...opts, homeDir: cleanHomeDir(opts.homeDir), sinceMs, maxSessions });
  return sessions.map((s) => redactDeep(s));
}
