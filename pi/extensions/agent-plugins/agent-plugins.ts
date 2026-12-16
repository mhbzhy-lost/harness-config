/**
 * Agent Plugins 客户端入口：只做 Host 绑定、依赖注入与资源注册。
 *
 * 发现与校验在 `manifest.ts`，`mcp.json` 解析在 `mcp-config.ts`。
 * MCP server 通过 `pi.registerMcpServer()` 在内存注册，不写任何投影文件；
 * 技能通过 `resources_discover` 提供给 Host（`AGENT_PLUGINS_DISABLE_SKILLS=1` 时关闭广播，
 * 供 pi-worker 这类显式管理技能的宿主使用）。插件按机器安装在
 * `~/.agents/plugins/<plugin>/`（可用 `AGENT_PLUGINS_HOME` 覆盖），不入库。
 */

import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { attachDiagnosticReporter, registerPluginMcpServers, shouldRegisterPluginSkills } from "./exposure-policy.ts";
import { discoverPlugins } from "./manifest.ts";

export default async function agentPlugins(pi: ExtensionAPI): Promise<void> {
	const pluginsHome = resolve(process.env.AGENT_PLUGINS_HOME ?? join(homedir(), ".agents", "plugins"));
	const agentDir = process.env.PI_CODING_AGENT_DIR ?? getAgentDir();
	const { plugins, diagnostics } = await discoverPlugins(pluginsHome, agentDir);

	for (const plugin of plugins) {
		if (plugin.servers.length === 0) continue;
		// 规范 §9.1：PLUGIN_DATA 必须跨更新存活，放在插件包之外的 Host 配置根下。
		await mkdir(join(agentDir, "plugin-data", plugin.name), { recursive: true }).catch((error: Error) => {
			diagnostics.push({ severity: "warning", message: `无法创建 PLUGIN_DATA: ${error.message}` });
		});
	}

	registerPluginMcpServers(pi, plugins, diagnostics, { env: process.env });

	const skillPaths = plugins.flatMap((plugin) => plugin.skills);
	if (shouldRegisterPluginSkills(process.env) && skillPaths.length > 0) {
		pi.on("resources_discover", () => ({ skillPaths }));
	}

	attachDiagnosticReporter(pi, diagnostics);
}
