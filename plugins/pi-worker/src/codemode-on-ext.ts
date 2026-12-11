import { createCodemodeExtension } from "@earendil-works/pi-coding-agent";

/**
 * 读写 worker 模式下显式锁定 codemode on，并显式传入 inlineBudget: 0（对齐 Pi 1.9.0+ 的默认值：
 * 不再把工具声明内联进 codemode 提示段，脚本经 ALL_TOOLS / searchTools / describeTool 按需发现工具），
 * 避免受本机 settings.json 漂移影响。
 */
export const READWRITE_CODEMODE_INLINE_BUDGET = 0;

export default createCodemodeExtension({
  mode: "on",
  inlineBudget: READWRITE_CODEMODE_INLINE_BUDGET,
});
