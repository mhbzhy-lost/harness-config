import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { discoverPlugins } from "../pi/extensions/agent-plugins/manifest.ts";
import {
	attachDiagnosticReporter,
	isWorkerProcess,
	MAIN_SESSION_EXPOSURE_POLICY,
	parseExposureOverrides,
	registerPluginMcpServers,
	resolveServerExposure,
} from "../pi/extensions/agent-plugins/exposure-policy.ts";

test("isWorkerProcess: 按 PI_SUBAGENT_CHILD 与 PI_WORKER_DEPTH 判定 worker 子进程", () => {
	assert.equal(isWorkerProcess({}), false);
	assert.equal(isWorkerProcess({ PI_SUBAGENT_CHILD: "0" }), false);
	assert.equal(isWorkerProcess({ PI_SUBAGENT_CHILD: "1" }), true);
	assert.equal(isWorkerProcess({ PI_WORKER_DEPTH: "1" }), true);
	assert.equal(isWorkerProcess({ PI_WORKER_DEPTH: "2" }), true);
	assert.equal(isWorkerProcess({ PI_WORKER_DEPTH: "0" }), false);
	assert.equal(isWorkerProcess({ PI_WORKER_DEPTH: "abc" }), false);
});

test("resolveServerExposure: 主会话 deepseek-search 为 direct、其余为 codemode，Worker 一律 codemode", () => {
	assert.deepEqual(MAIN_SESSION_EXPOSURE_POLICY, {
		"deepseek-search__deepseek-search": "direct",
	});

	assert.equal(resolveServerExposure("deepseek-search__deepseek-search", { env: {} }), "direct");
	for (const server of [
		"code-review__code-review",
		"home-connect__home",
		"home-connect__comfyui",
		"playwright__playwright",
		"pi-worker__pi-worker",
	]) {
		assert.equal(resolveServerExposure(server, { env: {} }), "codemode", `主会话 ${server} 应为 codemode`);
	}

	for (const workerEnv of [{ PI_SUBAGENT_CHILD: "1" }, { PI_WORKER_DEPTH: "1" }]) {
		for (const server of [
			"deepseek-search__deepseek-search",
			"code-review__code-review",
			"home-connect__home",
			"home-connect__comfyui",
			"playwright__playwright",
		]) {
			assert.equal(resolveServerExposure(server, { env: workerEnv }), "codemode", `Worker ${server} 应为 codemode`);
		}
	}
});

test("parseExposureOverrides: 解析合法覆写并对非法输入及 deferred 报 warning 且不抛错", () => {
	const okDiagnostics = [];
	const okOverrides = parseExposureOverrides(
		'{"playwright__playwright":"hidden","deepseek-search__deepseek-search":"codemode"}',
		okDiagnostics,
	);
	assert.deepEqual(okOverrides, {
		"playwright__playwright": "hidden",
		"deepseek-search__deepseek-search": "codemode",
	});
	assert.deepEqual(okDiagnostics, []);
	assert.equal(
		resolveServerExposure("deepseek-search__deepseek-search", { env: {}, overrides: okOverrides }),
		"codemode",
	);
	assert.equal(
		resolveServerExposure("playwright__playwright", { env: { PI_SUBAGENT_CHILD: "1" }, overrides: okOverrides }),
		"hidden",
	);

	assert.deepEqual(parseExposureOverrides(undefined, okDiagnostics), {});
	assert.deepEqual(parseExposureOverrides("   ", okDiagnostics), {});
	assert.deepEqual(okDiagnostics, []);

	for (const invalidRaw of ["{bad", "[]", "123", "null", '"direct"']) {
		const diagnostics = [];
		const parsed = parseExposureOverrides(invalidRaw, diagnostics);
		assert.deepEqual(parsed, {});
		assert.equal(diagnostics.length, 1, `非法输入 ${invalidRaw} 应记录 1 条 warning`);
		assert.equal(diagnostics[0].severity, "warning");
	}

	const mixedDiagnostics = [];
	const mixed = parseExposureOverrides(
		'{"code-review__code-review":"direct","bad__srv":"auto","pw__srv":"deferred"}',
		mixedDiagnostics,
	);
	assert.deepEqual(mixed, { "code-review__code-review": "direct" });
	assert.equal(mixedDiagnostics.length, 2);
	assert.ok(mixedDiagnostics.every((d) => d.severity === "warning"));
	assert.ok(mixedDiagnostics.some((d) => d.message.includes("bad__srv")));
	assert.ok(mixedDiagnostics.some((d) => d.message.includes("pw__srv")));
});

test("attachDiagnosticReporter: 仅含 warning 时在 session_start 上报，空诊断不注册", () => {
	const emptyHandlers = [];
	attachDiagnosticReporter(
		{ on(event, handler) { emptyHandlers.push([event, handler]); } },
		[],
	);
	assert.equal(emptyHandlers.length, 0);

	const handlers = new Map();
	const diagnostics = [
		{ severity: "warning", message: "覆写值 deferred 不受支持" },
		{ severity: "error", message: "配置错误" },
	];
	const stderrLines = [];
	attachDiagnosticReporter(
		{ on(event, handler) { handlers.set(event, handler); } },
		diagnostics,
		{ writeStderr: (text) => stderrLines.push(text) },
	);
	assert.ok(handlers.has("session_start"));

	const notices = [];
	handlers.get("session_start")({}, {
		hasUI: true,
		ui: { notify(msg, level) { notices.push([level, msg]); } },
	});
	assert.equal(notices.length, 1);
	assert.equal(notices[0][0], "warning");
	assert.match(notices[0][1], /2 个问题/);
	assert.ok(
		notices[0][1].indexOf("配置错误") < notices[0][1].indexOf("覆写值 deferred 不受支持"),
		"error 应排在 warning 之前",
	);

	// 仅 warning（无 error）同样在 headless 下写入 stderr
	const warnHandlers = new Map();
	const warnStderr = [];
	attachDiagnosticReporter(
		{ on(event, handler) { warnHandlers.set(event, handler); } },
		[{ severity: "warning", message: "仅告警信息" }],
		{ writeStderr: (text) => warnStderr.push(text) },
	);
	warnHandlers.get("session_start")({}, { hasUI: false, ui: { notify() {} } });
	assert.equal(warnStderr.length, 1);
	assert.match(warnStderr[0], /仅告警信息/);
});

test("registerPluginMcpServers: 集成 discoverPlugins 分层注入 exposure 且保持 plugins/*/mcp.json 纯净", async () => {
	const pluginsRoot = join(process.cwd(), "plugins");
	const agentDir = mkdtempSync(join(tmpdir(), "ap-exp-"));
	try {
		const { plugins, diagnostics } = await discoverPlugins(pluginsRoot, agentDir);
		assert.deepEqual(diagnostics.filter((d) => d.severity === "error"), []);

		// 主会话 env: {}
		const mainRegistered = new Map();
		const mainDiagnostics = [...diagnostics];
		registerPluginMcpServers(
			{ registerMcpServer(name, config) { mainRegistered.set(name, config); } },
			plugins,
			mainDiagnostics,
			{ env: {} },
		);
		assert.equal(mainRegistered.get("deepseek-search__deepseek-search")?.exposure, "direct");
		for (const [name, config] of mainRegistered.entries()) {
			if (name === "deepseek-search__deepseek-search") continue;
			assert.equal(config.exposure, "codemode", `主会话 ${name} 应为 codemode`);
		}

		// Worker env: PI_SUBAGENT_CHILD=1
		const workerRegistered = new Map();
		const workerDiagnostics = [...diagnostics];
		registerPluginMcpServers(
			{ registerMcpServer(name, config) { workerRegistered.set(name, config); } },
			plugins,
			workerDiagnostics,
			{ env: { PI_SUBAGENT_CHILD: "1" } },
		);
		assert.ok(workerRegistered.size >= 6);
		for (const [name, config] of workerRegistered.entries()) {
			assert.equal(config.exposure, "codemode", `Worker ${name} 应全部为 codemode`);
		}

		// env 覆写 + 异常捕获
		const overrideRegistered = new Map();
		const overrideDiagnostics = [];
		registerPluginMcpServers(
			{
				registerMcpServer(name, config) {
					if (name === "playwright__playwright") throw new Error("mock fail");
					overrideRegistered.set(name, config);
				},
			},
			plugins,
			overrideDiagnostics,
			{
				env: {
					PI_SUBAGENT_CHILD: "1",
					AGENT_PLUGINS_MCP_EXPOSURE: '{"deepseek-search__deepseek-search":"direct","bad__srv":"deferred"}',
				},
			},
		);
		assert.equal(overrideRegistered.get("deepseek-search__deepseek-search")?.exposure, "direct");
		assert.ok(overrideDiagnostics.some((d) => d.severity === "warning" && d.message.includes("bad__srv")));
		assert.ok(overrideDiagnostics.some((d) => d.severity === "error" && d.message.includes("playwright__playwright")));

		// 校验本仓全部 plugins/*/mcp.json 不含 Pi 专属 exposure 字段
		for (const entry of readdirSync(pluginsRoot)) {
			const mcpPath = join(pluginsRoot, entry, "mcp.json");
			if (!existsSync(mcpPath)) continue;
			const parsed = JSON.parse(readFileSync(mcpPath, "utf8"));
			for (const [serverName, serverConfig] of Object.entries(parsed.mcpServers ?? {})) {
				assert.equal(
					Object.hasOwn(serverConfig, "exposure"),
					false,
					`plugins/${entry}/mcp.json 的 ${serverName} 不得包含 exposure 字段`,
				);
			}
		}
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
});
