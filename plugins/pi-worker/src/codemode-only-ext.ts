import { createCodemodeExtension } from "@earendil-works/pi-coding-agent";

/**
 * 只读 worker 模式下启用 codemode only，并显式传入 inlineBudget: 0（对齐 Pi 1.9.0+ 的默认值）。
 * Pi 1.9.0+ 已将 `mode: "only"` 隐藏的原 direct 工具（read/bash 等）列为内联豁免集，即使预算为 0
 * 也会完整内联其声明与准则，因此不再需要 1.8.0 时代为防止声明被挤出 Nested tools 而放宽的 6000 预算；
 * 显式传 0 同时避免受本机 settings.json 漂移影响。
 */
export const READONLY_CODEMODE_INLINE_BUDGET = 0;

export default createCodemodeExtension({
  mode: "only",
  inlineBudget: READONLY_CODEMODE_INLINE_BUDGET,
});
