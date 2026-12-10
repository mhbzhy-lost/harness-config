import { createCodemodeExtension } from "@earendil-works/pi-coding-agent";

/** 读写 worker 模式下显式锁定 codemode on 与默认内联预算，避免受本机 settings.json 漂移影响 */
export const READWRITE_CODEMODE_INLINE_BUDGET = 3000;

export default createCodemodeExtension({
  mode: "on",
  inlineBudget: READWRITE_CODEMODE_INLINE_BUDGET,
});
