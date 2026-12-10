import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  ASK_USER_QUESTION_TOOL_NAME,
  createAskUserQuestionExtension,
  loadUpstreamAskUserQuestionTool,
  registerAskUserQuestionModelOnly,
  resolveCoreAskPackageDir,
} from "../pi/extensions/ask-user-question/model-only.ts";

function resolveGlobalPiCodingAgentEntry() {
  const candidates = [];
  if (process.env.PI_PACKAGE_DIR) {
    candidates.push(join(process.env.PI_PACKAGE_DIR, "dist", "index.js"));
  }
  candidates.push("/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/dist/index.js");
  try {
    const npmRoot = execFileSync("npm", ["root", "-g"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (npmRoot) {
      candidates.push(join(npmRoot, "@earendil-works", "pi-coding-agent", "dist", "index.js"));
    }
  } catch {
    // 忽略 npm 查询失败
  }
  return candidates.find((p) => existsSync(p));
}

test("resolveCoreAskPackageDir: 按显式 agentDir > PI_CODING_AGENT_DIR > getDefaultAgentDir 优先级解析", () => {
  const explicit = resolveCoreAskPackageDir({
    agentDir: "/tmp/explicit-agent",
    env: { PI_CODING_AGENT_DIR: "/tmp/env-agent" },
    getDefaultAgentDir: () => "/tmp/default-agent",
  });
  assert.equal(explicit, join("/tmp/explicit-agent", "npm", "node_modules", "@arhen", "pi-core-ask"));

  const fromEnv = resolveCoreAskPackageDir({
    env: { PI_CODING_AGENT_DIR: "/tmp/env-agent" },
    getDefaultAgentDir: () => "/tmp/default-agent",
  });
  assert.equal(fromEnv, join("/tmp/env-agent", "npm", "node_modules", "@arhen", "pi-core-ask"));

  const fromDefault = resolveCoreAskPackageDir({
    env: {},
    getDefaultAgentDir: () => "/tmp/default-agent",
  });
  assert.equal(fromDefault, join("/tmp/default-agent", "npm", "node_modules", "@arhen", "pi-core-ask"));

  const fromFallback = resolveCoreAskPackageDir({ env: { PI_CODING_AGENT_DIR: "   " } });
  assert.equal(fromFallback, join(homedir(), ".pi", "agent", "npm", "node_modules", "@arhen", "pi-core-ask"));

  const fromTildeEnv = resolveCoreAskPackageDir({ env: { PI_CODING_AGENT_DIR: "~/.pi/custom-agent" } });
  assert.equal(fromTildeEnv, join(homedir(), ".pi", "custom-agent", "npm", "node_modules", "@arhen", "pi-core-ask"));

  const fromBareTilde = resolveCoreAskPackageDir({ agentDir: "~", env: {} });
  assert.equal(fromBareTilde, join(homedir(), "npm", "node_modules", "@arhen", "pi-core-ask"));
});

test("registerAskUserQuestionModelOnly: 强制设为 model-only 并透传完整定义，缺失或异常时安全返回 false", async () => {
  const params = { type: "object", properties: { questions: { type: "array" } } };
  const execute = async () => ({ content: [] });
  const rawDef = {
    name: ASK_USER_QUESTION_TOOL_NAME,
    label: "Ask User Question",
    description: "Ask structured questions",
    parameters: params,
    executionMode: "sequential",
    exposure: "direct",
    execute,
  };

  const registered = [];
  const pi = {
    registerTool(def) {
      registered.push(def);
    },
  };

  const ok = await registerAskUserQuestionModelOnly(pi, {
    loadTool: async () => rawDef,
  });
  assert.equal(ok, true);
  assert.equal(registered.length, 1);
  assert.equal(registered[0].exposure, "model-only");
  assert.equal(registered[0].name, ASK_USER_QUESTION_TOOL_NAME);
  assert.equal(registered[0].description, rawDef.description);
  assert.equal(registered[0].parameters, params);
  assert.equal(registered[0].executionMode, "sequential");
  assert.equal(registered[0].execute, execute);
  assert.equal(rawDef.exposure, "direct", "不应原地篡改上游返回对象");

  // 返回 undefined 时不注册、不抛错
  const noneRegistered = [];
  const missingOk = await registerAskUserQuestionModelOnly(
    { registerTool(def) { noneRegistered.push(def); } },
    { loadTool: async () => undefined },
  );
  assert.equal(missingOk, false);
  assert.equal(noneRegistered.length, 0);

  // 抛错时不注册、不抛错
  const errRegistered = [];
  const errorOk = await registerAskUserQuestionModelOnly(
    { registerTool(def) { errRegistered.push(def); } },
    { loadTool: async () => { throw new Error("upstream load failed"); } },
  );
  assert.equal(errorOk, false);
  assert.equal(errRegistered.length, 0);
});

test("loadUpstreamAskUserQuestionTool: 缺失目录跳过扫描，存在时传入隔离目录并容错异常", async () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "auq-test-")));
  try {
    const missingDir = join(tmp, "does-not-exist");
    let calledOnMissing = false;
    const missingResult = await loadUpstreamAskUserQuestionTool({
      packageDir: missingDir,
      discoverAndLoadExtensions: async () => {
        calledOnMissing = true;
        return { extensions: [] };
      },
    });
    assert.equal(calledOnMissing, false, "上游包目录缺失时不得调用 discoverAndLoadExtensions");
    assert.equal(missingResult, undefined);

    const existingPkgDir = join(tmp, "pkg");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(existingPkgDir, { recursive: true });

    const calls = [];
    const expectedDef = {
      name: ASK_USER_QUESTION_TOOL_NAME,
      label: "Ask",
      description: "desc",
      parameters: {},
      execute: async () => ({ content: [] }),
    };
    const loaded = await loadUpstreamAskUserQuestionTool({
      packageDir: existingPkgDir,
      discoverAndLoadExtensions: async (paths, cwd, agentDir) => {
        calls.push({ paths, cwd, agentDir });
        return {
          extensions: [
            {
              tools: new Map([
                [ASK_USER_QUESTION_TOOL_NAME, { definition: expectedDef }],
              ]),
            },
          ],
        };
      },
    });
    const expectedIsolated = join(existingPkgDir, "__no_discover__");
    assert.deepEqual(calls, [
      {
        paths: [existingPkgDir],
        cwd: expectedIsolated,
        agentDir: expectedIsolated,
      },
    ]);
    assert.equal(loaded, expectedDef);

    // empty extensions
    const emptyLoaded = await loadUpstreamAskUserQuestionTool({
      packageDir: existingPkgDir,
      discoverAndLoadExtensions: async () => ({ extensions: [] }),
    });
    assert.equal(emptyLoaded, undefined);

    // throwing loader
    const thrownLoaded = await loadUpstreamAskUserQuestionTool({
      packageDir: existingPkgDir,
      discoverAndLoadExtensions: async () => {
        throw new Error("boom");
      },
    });
    assert.equal(thrownLoaded, undefined);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("createAskUserQuestionExtension: 空 agentDir 下仍注册渲染器且不抛错", async () => {
  const emptyAgentDir = realpathSync(mkdtempSync(join(tmpdir(), "auq-empty-agent-")));
  try {
    const events = [];
    const rendererToken = { kind: "fake-renderer" };
    const pi = {
      registerToolRenderer(r) {
        events.push(["renderer", r]);
      },
      registerTool(def) {
        events.push(["tool", def]);
      },
    };
    await createAskUserQuestionExtension(pi, {
      createRenderer: () => rendererToken,
      discoverAndLoadExtensions: async () => {
        throw new Error("should not be called when package missing");
      },
      env: { PI_CODING_AGENT_DIR: emptyAgentDir },
    });
    assert.deepEqual(events, [["renderer", rendererToken]]);
  } finally {
    rmSync(emptyAgentDir, { recursive: true, force: true });
  }
});

test("createAskUserQuestionExtension: 集成加载本机真实 @arhen/pi-core-ask 并修正为 model-only", async (t) => {
  const piEntry = resolveGlobalPiCodingAgentEntry();
  const realAgentDir = join(homedir(), ".pi", "agent");
  const realPkgDir = join(realAgentDir, "npm", "node_modules", "@arhen", "pi-core-ask");
  if (!piEntry || !existsSync(realPkgDir)) {
    t.skip("本机未同时安装全局 @earendil-works/pi-coding-agent 与 @arhen/pi-core-ask");
    return;
  }

  const { discoverAndLoadExtensions } = await import(pathToFileURL(piEntry).href);
  const renderers = [];
  const tools = [];
  const rendererStub = () => undefined;
  const pi = {
    registerToolRenderer(r) {
      renderers.push(r);
    },
    registerTool(def) {
      tools.push(def);
    },
  };

  await createAskUserQuestionExtension(pi, {
    createRenderer: () => rendererStub,
    discoverAndLoadExtensions,
    getDefaultAgentDir: () => realAgentDir,
    env: {},
  });

  assert.equal(renderers.length, 1);
  assert.equal(renderers[0], rendererStub);
  assert.equal(tools.length, 1);
  assert.equal(tools[0].name, ASK_USER_QUESTION_TOOL_NAME);
  assert.equal(tools[0].exposure, "model-only");
  assert.equal(tools[0].executionMode, "sequential");
  assert.equal(typeof tools[0].execute, "function");
  assert.ok(tools[0].parameters && typeof tools[0].parameters === "object");

  // 端到端加载入口 ask-user-question.ts，验证薄入口 DI 接线与真实渲染器/工具注册
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = realAgentDir;
  try {
    const entryPath = join(process.cwd(), "pi", "extensions", "ask-user-question", "ask-user-question.ts");
    const isolatedDir = join(realPkgDir, "__no_discover__");
    const loaded = await discoverAndLoadExtensions([entryPath], isolatedDir, isolatedDir);
    assert.deepEqual(loaded.errors, []);
    assert.equal(loaded.extensions.length, 1);
    const ext = loaded.extensions[0];
    assert.equal(ext.toolRenderers?.length, 1);
    const registered = ext.tools.get(ASK_USER_QUESTION_TOOL_NAME)?.definition;
    assert.ok(registered, "入口扩展应抢先注册 ask_user_question");
    assert.equal(registered.exposure, "model-only");
    assert.equal(registered.executionMode, "sequential");
    assert.equal(typeof registered.execute, "function");
  } finally {
    if (prevAgentDir === undefined) {
      delete process.env.PI_CODING_AGENT_DIR;
    } else {
      process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    }
  }
});

test("DefaultResourceLoader: 结合 pi/settings.json 的 packages 过滤加载 ask-user-question.ts 零冲突且为 model-only", async (t) => {
  const piEntry = resolveGlobalPiCodingAgentEntry();
  const realAgentDir = join(homedir(), ".pi", "agent");
  const realNpmDir = join(realAgentDir, "npm");
  const realPkgDir = join(realNpmDir, "node_modules", "@arhen", "pi-core-ask");
  if (!piEntry || !existsSync(realPkgDir)) {
    t.skip("本机未同时安装全局 @earendil-works/pi-coding-agent 与 @arhen/pi-core-ask");
    return;
  }

  const { DefaultResourceLoader } = await import(pathToFileURL(piEntry).href);
  const template = JSON.parse(readFileSync(join(process.cwd(), "pi", "settings.json"), "utf8"));
  const askPkgEntry = template.packages.find((pkg) => {
    const src = typeof pkg === "string" ? pkg : pkg?.source;
    return typeof src === "string" && src.includes("@arhen/pi-core-ask");
  });
  assert.ok(askPkgEntry, "pi/settings.json 应包含 @arhen/pi-core-ask 包声明");

  const tmp = mkdtempSync(join(tmpdir(), "ask-resource-loader-"));
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  try {
    const fakeAgentDir = join(tmp, "agent");
    const fakeCwd = join(tmp, "work");
    mkdirSync(fakeAgentDir, { recursive: true });
    mkdirSync(fakeCwd, { recursive: true });
    symlinkSync(realNpmDir, join(fakeAgentDir, "npm"));
    writeFileSync(
      join(fakeAgentDir, "settings.json"),
      JSON.stringify({
        packages: [askPkgEntry],
        extensions: [join(process.cwd(), "pi", "extensions", "ask-user-question", "ask-user-question.ts")],
      }),
      "utf8",
    );
    process.env.PI_CODING_AGENT_DIR = fakeAgentDir;

    const loader = new DefaultResourceLoader({
      cwd: fakeCwd,
      agentDir: fakeAgentDir,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
    });
    await loader.reload();
    const extResult = loader.getExtensions();
    assert.deepEqual(extResult.errors, [], `不应触发同名工具冲突错误: ${JSON.stringify(extResult.errors)}`);
    const askTools = extResult.extensions
      .map((ext) => ext.tools.get(ASK_USER_QUESTION_TOOL_NAME)?.definition)
      .filter(Boolean);
    assert.equal(askTools.length, 1, "ask_user_question 只能注册一次");
    assert.equal(askTools[0].exposure, "model-only");
    assert.equal(askTools[0].executionMode, "sequential");
  } finally {
    if (prevAgentDir === undefined) {
      delete process.env.PI_CODING_AGENT_DIR;
    } else {
      process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    }
    rmSync(tmp, { recursive: true, force: true });
  }
});
