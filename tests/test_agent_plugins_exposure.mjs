import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { discoverPlugins } from "../pi/extensions/agent-plugins/manifest.ts";
import {
	attachDiagnosticReporter,
	isWorkerProcess,
	MAIN_SESSION_EXPOSURE_POLICY,
	parseExposureOverrides,
	parseMcpAllowlist,
	registerPluginMcpServers,
	resolveServerExposure,
	shouldRegisterPluginSkills,
} from "../pi/extensions/agent-plugins/exposure-policy.ts";

function resolveGlobalPiPackageDir() {
	const candidates = [];
	if (process.env.PI_PACKAGE_DIR) {
		candidates.push(process.env.PI_PACKAGE_DIR);
	}
	candidates.push("/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent");
	try {
		const npmRoot = execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim();
		if (npmRoot) {
			candidates.push(join(npmRoot, "@earendil-works", "pi-coding-agent"));
		}
	} catch {
		// ignore missing npm
	}
	return candidates.find((dir) => existsSync(join(dir, "dist", "index.js")));
}

/** 记录当前进程环境快照，返回可直接在 finally 中调用的还原函数 */
function snapshotProcessEnv() {
	const saved = { ...process.env };
	return () => {
		for (const key of Object.keys(process.env)) {
			if (!(key in saved)) delete process.env[key];
		}
		for (const [key, value] of Object.entries(saved)) {
			if (process.env[key] !== value) process.env[key] = value;
		}
	};
}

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

// ---- MCP 白名单（fail-closed）与技能广播开关 ----

test("parseMcpAllowlist: 未设置或纯空白返回 null（不过滤），且不产生诊断", () => {
	const diagnostics = [];
	assert.equal(parseMcpAllowlist(undefined, diagnostics), null);
	assert.equal(parseMcpAllowlist("", diagnostics), null);
	assert.equal(parseMcpAllowlist("   ", diagnostics), null);
	assert.deepEqual(diagnostics, []);
});

test("parseMcpAllowlist: 合法数组返回名称集合，空数组即空集合（不注册任何 server）", () => {
	const diagnostics = [];
	const allowlist = parseMcpAllowlist('["code-review__code-review"]', diagnostics);
	assert.ok(allowlist instanceof Set);
	assert.deepEqual([...allowlist], ["code-review__code-review"]);
	assert.equal(allowlist.has("playwright__playwright"), false);
	assert.deepEqual(diagnostics, []);

	const empty = parseMcpAllowlist("[]", diagnostics);
	assert.ok(empty instanceof Set);
	assert.equal(empty.size, 0);
	assert.deepEqual(diagnostics, []);
});

test("parseMcpAllowlist: 非法 JSON / 非数组 / 含非字符串或空元素时记录 warning 并返回空集合（fail-closed，绝不返回 null）", () => {
	const malformed = [
		"{bad",
		"{}",
		'{"code-review__code-review": true}',
		"[123]",
		'[""]',
		'["code-review__code-review", 7]',
		'["ok__x", null]',
		'["   "]',
	];
	for (const raw of malformed) {
		const diagnostics = [];
		const result = parseMcpAllowlist(raw, diagnostics);
		assert.notEqual(result, null, `${raw} 不得 fail-open 返回 null`);
		assert.ok(result instanceof Set, `${raw} 应返回集合`);
		assert.equal(result.size, 0, `${raw} 应返回空集合`);
		assert.equal(diagnostics.length, 1, `${raw} 应恰好记录一条诊断`);
		assert.equal(diagnostics[0].severity, "warning");
		assert.match(diagnostics[0].message, /AGENT_PLUGINS_MCP_ALLOWLIST/);
	}
});

test("registerPluginMcpServers: AGENT_PLUGINS_MCP_ALLOWLIST 仅注册白名单内 server；空数组或非法值时零注册（fail-closed）", async () => {
	const pluginsRoot = join(process.cwd(), "plugins");
	const agentDir = mkdtempSync(join(tmpdir(), "ap-allow-"));
	try {
		const { plugins, diagnostics } = await discoverPlugins(pluginsRoot, agentDir);
		assert.deepEqual(diagnostics.filter((d) => d.severity === "error"), []);
		const allNames = plugins.flatMap((p) => p.servers.map((s) => s.name));
		assert.ok(allNames.includes("code-review__code-review"));
		assert.ok(allNames.length >= 6, `预期至少 6 个 server，实际 ${allNames.length}`);

		const collect = (env) => {
			const registered = new Map();
			const collected = [];
			registerPluginMcpServers(
				{ registerMcpServer(name, config) { registered.set(name, config); } },
				plugins,
				collected,
				{ env },
			);
			return { registered, diagnostics: collected };
		};

		// 白名单：仅注册指定 server
		const allowlisted = collect({ AGENT_PLUGINS_MCP_ALLOWLIST: '["code-review__code-review"]' });
		assert.deepEqual([...allowlisted.registered.keys()], ["code-review__code-review"]);
		assert.deepEqual(allowlisted.diagnostics, []);

		// 空数组 / 非法值：零注册；非法值额外记录 warning
		for (const raw of ["[]", "{bad", "{}", "[1]", '["a__b", ""]']) {
			const { registered, diagnostics: collected } = collect({ AGENT_PLUGINS_MCP_ALLOWLIST: raw });
			assert.equal(registered.size, 0, `${raw} 不得注册任何 server`);
			const warnings = collected.filter((d) => d.severity === "warning" && d.message.includes("AGENT_PLUGINS_MCP_ALLOWLIST"));
			assert.equal(warnings.length, raw === "[]" ? 0 : 1, `${raw} 的 warning 诊断数量不符合预期`);
		}

		// 未设置 / 纯空白：不过滤，注册全部
		const unset = collect({});
		assert.equal(unset.registered.size, allNames.length);
		const blank = collect({ AGENT_PLUGINS_MCP_ALLOWLIST: "  " });
		assert.equal(blank.registered.size, allNames.length);
		assert.deepEqual(blank.diagnostics, []);
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
	}
});

test("shouldRegisterPluginSkills: 仅 AGENT_PLUGINS_DISABLE_SKILLS=1 时为 false，其余（含未设置）均为 true", () => {
	assert.equal(shouldRegisterPluginSkills({}), true);
	assert.equal(shouldRegisterPluginSkills({ AGENT_PLUGINS_DISABLE_SKILLS: "" }), true);
	assert.equal(shouldRegisterPluginSkills({ AGENT_PLUGINS_DISABLE_SKILLS: "0" }), true);
	assert.equal(shouldRegisterPluginSkills({ AGENT_PLUGINS_DISABLE_SKILLS: "true" }), true);
	assert.equal(shouldRegisterPluginSkills({ AGENT_PLUGINS_DISABLE_SKILLS: " 1" }), true);
	assert.equal(shouldRegisterPluginSkills({ AGENT_PLUGINS_DISABLE_SKILLS: "1" }), false);
});

test("agent-plugins: AGENT_PLUGINS_DISABLE_SKILLS=1 时跳过 resources_discover 注册", async (t) => {
	// 静态守卫：入口必须经 shouldRegisterPluginSkills 门控 resources_discover（不依赖全局 Pi 包）
	const entrySource = readFileSync(join(process.cwd(), "pi/extensions/agent-plugins/agent-plugins.ts"), "utf8");
	assert.match(entrySource, /shouldRegisterPluginSkills\(process\.env\)\s*&&\s*skillPaths\.length\s*>\s*0/);

	const piPkgDir = resolveGlobalPiPackageDir();
	if (!piPkgDir) {
		t.skip("未找到全局 @earendil-works/pi-coding-agent 安装目录");
		return;
	}
	const { discoverAndLoadExtensions } = await import(pathToFileURL(join(piPkgDir, "dist", "index.js")).href);
	const isolatedDir = realpathSync(mkdtempSync(join(tmpdir(), "ap-gate-")));
	const restoreEnv = snapshotProcessEnv();
	try {
		process.env.AGENT_PLUGINS_HOME = join(process.cwd(), "plugins");
		process.env.PI_CODING_AGENT_DIR = isolatedDir;
		delete process.env.AGENT_PLUGINS_DISABLE_SKILLS;
		const extPath = join(process.cwd(), "pi", "extensions", "agent-plugins", "agent-plugins.ts");

		// 默认：本仓插件含技能，应注册 resources_discover 广播
		const enabled = await discoverAndLoadExtensions([extPath], isolatedDir, isolatedDir);
		assert.deepEqual(enabled.errors, []);
		assert.equal(enabled.extensions.length, 1);
		assert.ok(enabled.extensions[0].handlers.has("resources_discover"), "默认应注册 resources_discover");

		// 开关关闭：同一入口再次加载时不得注册 resources_discover
		process.env.AGENT_PLUGINS_DISABLE_SKILLS = "1";
		const disabled = await discoverAndLoadExtensions([extPath], isolatedDir, isolatedDir);
		assert.deepEqual(disabled.errors, []);
		assert.equal(disabled.extensions.length, 1);
		assert.equal(
			disabled.extensions[0].handlers.has("resources_discover"),
			false,
			"AGENT_PLUGINS_DISABLE_SKILLS=1 时不得注册 resources_discover",
		);
	} finally {
		restoreEnv();
		rmSync(isolatedDir, { recursive: true, force: true });
	}
});
