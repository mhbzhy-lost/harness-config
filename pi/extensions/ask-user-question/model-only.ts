import type { ToolDefinition, ToolRendererResolver } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const ASK_USER_QUESTION_TOOL_NAME = "ask_user_question";

export type ToolDefinitionLike = ToolDefinition<any, any, any>;

export type DiscoverAndLoadExtensionsFn = (
  paths: string[],
  cwd: string,
  agentDir?: string,
) => Promise<{
  extensions: Array<{
    tools: Map<string, { definition: ToolDefinitionLike }>;
  }>;
}>;

export interface ResolveCoreAskPackageDirOptions {
  agentDir?: string;
  env?: NodeJS.ProcessEnv;
  getDefaultAgentDir?: () => string;
}

function pickNonEmpty(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function expandTilde(input: string): string {
  if (input === "~") return homedir();
  if (input.startsWith("~/") || input.startsWith("~\\")) {
    return join(homedir(), input.slice(2));
  }
  return input;
}

/**
 * 解析已安装 `@arhen/pi-core-ask` 包目录：
 * 优先级为显式 `agentDir` > `env.PI_CODING_AGENT_DIR` > `getDefaultAgentDir()` > `~/.pi/agent`。
 */
export function resolveCoreAskPackageDir(options: ResolveCoreAskPackageDirOptions = {}): string {
  const env = options.env ?? process.env;
  const baseDir = expandTilde(
    pickNonEmpty(options.agentDir) ??
      pickNonEmpty(env.PI_CODING_AGENT_DIR) ??
      pickNonEmpty(options.getDefaultAgentDir?.()) ??
      join(homedir(), ".pi", "agent"),
  );
  return join(baseDir, "npm", "node_modules", "@arhen", "pi-core-ask");
}

export interface LoadUpstreamAskUserQuestionToolOptions extends ResolveCoreAskPackageDirOptions {
  packageDir?: string;
  discoverAndLoadExtensions: DiscoverAndLoadExtensionsFn;
}

/**
 * 使用隔离目录加载上游 `@arhen/pi-core-ask` 并提取 `ask_user_question` 工具定义；
 * 包缺失或加载异常时静默返回 `undefined`，避免阻塞宿主启动。
 */
export async function loadUpstreamAskUserQuestionTool(
  options: LoadUpstreamAskUserQuestionToolOptions,
): Promise<ToolDefinitionLike | undefined> {
  const pkgDir = pickNonEmpty(options.packageDir) ?? resolveCoreAskPackageDir(options);
  if (!existsSync(pkgDir)) return undefined;

  // 传入不存在的隔离目录作为 cwd / agentDir，防止递归扫描真实扩展目录
  const isolatedDir = join(pkgDir, "__no_discover__");
  try {
    const result = await options.discoverAndLoadExtensions([pkgDir], isolatedDir, isolatedDir);
    for (const ext of result?.extensions ?? []) {
      const registered = ext?.tools?.get(ASK_USER_QUESTION_TOOL_NAME);
      if (registered?.definition) {
        return registered.definition;
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * 抢先以 `exposure: "model-only"` 注册 `ask_user_question`，使其保留完整能力但退出 `codemode` 可调用集。
 */
export async function registerAskUserQuestionModelOnly(
  pi: { registerTool(def: ToolDefinitionLike): void },
  options: { loadTool: () => Promise<ToolDefinitionLike | undefined> },
): Promise<boolean> {
  let definition: ToolDefinitionLike | undefined;
  try {
    definition = await options.loadTool();
  } catch {
    return false;
  }
  if (!definition) return false;

  pi.registerTool({
    ...definition,
    exposure: "model-only",
  });
  return true;
}

export interface CreateAskUserQuestionExtensionDeps {
  createRenderer: () => ToolRendererResolver;
  discoverAndLoadExtensions: DiscoverAndLoadExtensionsFn;
  getDefaultAgentDir?: () => string;
  env?: NodeJS.ProcessEnv;
}

/**
 * 先注册自定义 TUI 渲染器，再尝试抢先注册 `model-only` 版 `ask_user_question`。
 */
export async function createAskUserQuestionExtension(
  pi: {
    registerToolRenderer(resolver: ToolRendererResolver): void;
    registerTool(def: ToolDefinitionLike): void;
  },
  deps: CreateAskUserQuestionExtensionDeps,
): Promise<void> {
  pi.registerToolRenderer(deps.createRenderer());
  await registerAskUserQuestionModelOnly(pi, {
    loadTool: () =>
      loadUpstreamAskUserQuestionTool({
        env: deps.env,
        getDefaultAgentDir: deps.getDefaultAgentDir,
        discoverAndLoadExtensions: deps.discoverAndLoadExtensions,
      }),
  });
}
