/**
 * Agent Plugins 主机侧 MCP exposure 分层策略与诊断上报。
 *
 * 保持 zero runtime dependency on `@earendil-works/pi-coding-agent`（仅使用 `import type`），
 * 使策略计算与单元测试可在无 Pi 全局包的环境下直接运行。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { isRecord, type Diagnostic } from "./diagnostics.ts";
import type { DiscoveredPlugin, ServerConfig } from "./types.ts";

export type McpExposure = "direct" | "codemode" | "deferred" | "hidden";
export type OverrideMcpExposure = "direct" | "codemode" | "hidden";

const VALID_OVERRIDE_EXPOSURES = new Set<OverrideMcpExposure>(["direct", "codemode", "hidden"]);

/** 主会话默认直通暴露策略：仅高频轻工具直通，其余默认走 codemode。 */
export const MAIN_SESSION_EXPOSURE_POLICY: Readonly<Record<string, OverrideMcpExposure>> = Object.freeze({
	"deepseek-search__deepseek-search": "direct",
});

/** 根据 pi-worker 注入的子进程环境变量判定当前是否运行在 worker 中。 */
export function isWorkerProcess(env: NodeJS.ProcessEnv = process.env): boolean {
	return env.PI_SUBAGENT_CHILD === "1" || Number(env.PI_WORKER_DEPTH) > 0;
}

/**
 * 解析 `AGENT_PLUGINS_MCP_EXPOSURE` JSON 覆写配置。
 * 仅允许 `direct | codemode | hidden`；非法 JSON、非纯对象或不支持值（含 `deferred`）记录 warning 并忽略。
 */
export function parseExposureOverrides(
	raw: string | undefined,
	diagnostics: Diagnostic[] = [],
): Record<string, OverrideMcpExposure> {
	if (!raw || raw.trim() === "") return {};
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		diagnostics.push({
			severity: "warning",
			message: `AGENT_PLUGINS_MCP_EXPOSURE 解析失败（${(error as Error).message}），已忽略覆写`,
		});
		return {};
	}
	if (!isRecord(parsed)) {
		diagnostics.push({
			severity: "warning",
			message: "AGENT_PLUGINS_MCP_EXPOSURE 必须是 JSON 对象，已忽略覆写",
		});
		return {};
	}
	const overrides: Record<string, OverrideMcpExposure> = {};
	for (const [serverName, value] of Object.entries(parsed)) {
		if (typeof value === "string" && VALID_OVERRIDE_EXPOSURES.has(value as OverrideMcpExposure)) {
			overrides[serverName] = value as OverrideMcpExposure;
			continue;
		}
		diagnostics.push({
			severity: "warning",
			message: `AGENT_PLUGINS_MCP_EXPOSURE 中 ${serverName} 的 exposure 值 ${String(value)} 不受支持（仅支持 direct/codemode/hidden），已回退默认`,
		});
	}
	return overrides;
}

/** 计算单个 MCP server 的最终 exposure：环境变量覆写 > Worker 统一 codemode > 主会话策略 > codemode。 */
export function resolveServerExposure(
	serverName: string,
	options: {
		env?: NodeJS.ProcessEnv;
		overrides?: Readonly<Record<string, OverrideMcpExposure>>;
	} = {},
): OverrideMcpExposure {
	const { env = process.env, overrides } = options;
	if (overrides && Object.hasOwn(overrides, serverName)) {
		return overrides[serverName];
	}
	if (isWorkerProcess(env)) {
		return "codemode";
	}
	if (Object.hasOwn(MAIN_SESSION_EXPOSURE_POLICY, serverName)) {
		return MAIN_SESSION_EXPOSURE_POLICY[serverName];
	}
	return "codemode";
}

/** 按环境分层策略为已发现的插件 MCP server 注入 `exposure` 并注册到 Pi Host。 */
export function registerPluginMcpServers(
	pi: Pick<ExtensionAPI, "registerMcpServer">,
	plugins: readonly DiscoveredPlugin[],
	diagnostics: Diagnostic[],
	options: { env?: NodeJS.ProcessEnv } = {},
): void {
	const env = options.env ?? process.env;
	const overrides = parseExposureOverrides(env.AGENT_PLUGINS_MCP_EXPOSURE, diagnostics);
	for (const server of plugins.flatMap((plugin) => plugin.servers)) {
		const exposure = resolveServerExposure(server.name, { env, overrides });
		const config: ServerConfig = { ...server.config, exposure };
		try {
			pi.registerMcpServer(server.name, config);
		} catch (error) {
			diagnostics.push({
				severity: "error",
				message: `注册 MCP server ${server.name} 失败: ${(error as Error).message}`,
			});
		}
	}
}

/** 在 `session_start` 上报 error 与 warning 诊断（error 优先），避免仅含 warning 时被静默吞掉。 */
export function attachDiagnosticReporter(
	pi: Pick<ExtensionAPI, "on">,
	diagnostics: readonly Diagnostic[],
	options: { writeStderr?: (text: string) => void } = {},
): void {
	const reportable = diagnostics
		.filter((diagnostic) => diagnostic.severity === "error" || diagnostic.severity === "warning")
		.sort((a, b) => (a.severity === "error" ? 0 : 1) - (b.severity === "error" ? 0 : 1));
	if (reportable.length === 0) return;

	const writeStderr =
		options.writeStderr ??
		((text: string) => {
			process.stderr.write(text);
		});

	pi.on("session_start", (_event, ctx) => {
		const detail = reportable
			.slice(0, 3)
			.map((item) => item.message)
			.join("；");
		const summary = `Agent Plugins: ${reportable.length} 个问题。${detail}`;
		// §11.3 SHOULD report：UI 走通知，headless/RPC 走 stderr，避免静默失败。
		if (ctx.hasUI) ctx.ui.notify(summary, "warning");
		else writeStderr(`${summary}\n`);
	});
}
