import { createCodemodeExtension } from "@earendil-works/pi-coding-agent";

/** 只读 worker 模式下启用 codemode only 并放宽工具声明内联预算，避免 bash/read 等长描述被挤出 Nested tools */
export const READONLY_CODEMODE_INLINE_BUDGET = 6000;

export default createCodemodeExtension({
  mode: "only",
  inlineBudget: READONLY_CODEMODE_INLINE_BUDGET,
});
