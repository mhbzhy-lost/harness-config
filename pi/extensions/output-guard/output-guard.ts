import type { ExtensionAPI, ToolResultEventResult } from "@earendil-works/pi-coding-agent";
import { guardToolResult, type GuardOptions } from "./guard.ts";

/**
 * output-guard：`tool_result` 中间件，拦截进入模型上下文的顶层大输出（内置工具与 mcp__* 均覆盖）。
 * 嵌套子调用（codemode 内部 executeTool）原样放行；超阈时头尾截断并把完整原文落盘，详见 guard.ts。
 */
export function createOutputGuardExtension(pi: ExtensionAPI, options: GuardOptions = {}): void {
  pi.on("tool_result", (event) => guardToolResult(event, options) as ToolResultEventResult | undefined);
}

export default function outputGuard(pi: ExtensionAPI): void {
  createOutputGuardExtension(pi);
}
