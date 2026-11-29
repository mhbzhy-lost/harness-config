/**
 * pilite 专属搜索扩展：仅向 Pi 内置 MCP 注册仓内 deepseek-search，
 * 以 direct 模式直接暴露 web_search / web_fetch，不依赖 codemode/tool_search 或其他插件。
 * 不纳入 init-pi.sh 的 MANAGED_EXTENSIONS，仅由 pi/lite.zsh 经 -e 显式加载。
 */

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../plugins/deepseek-search");
const serverPath = resolve(pluginRoot, "src/server.ts");

export default function piliteSearch(pi: ExtensionAPI): void {
  pi.registerMcpServer("deepseek-search", {
    command: process.execPath,
    args: [serverPath],
    cwd: pluginRoot,
    exposure: "direct",
    description: "联网搜索与网页抓取（web_search / web_fetch）",
  });
}
