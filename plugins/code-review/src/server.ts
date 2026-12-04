/**
 * code-review MCP server（stdio）— Task 1 最小合法占位。
 *
 * 仅完成启动期 Node 版本校验并导出 server 元数据；完整的 JSON-RPC 2.0 循环
 * （initialize / notifications/initialized / ping / tools/list / tools/call）在 Task 7 接线。
 * 全部 .ts 仅使用 Node >= 22.18.0 可直接剥离的 erasable TypeScript 语法。
 */

import { assertSupportedNodeVersion } from "./types.ts";

export const SERVER_NAME = "code-review";
export const SERVER_VERSION = "1.0.0";
export const TOOL_NAMES = [
  "code_review_inventory",
  "code_review_slice",
  "code_review_blast_radius",
  "code_review_ledger",
] as const;

assertSupportedNodeVersion();

// 直接执行（node ./src/server.ts）时静默退出；由宿主经 stdio 拉起后的协议循环在 Task 7 接入。
