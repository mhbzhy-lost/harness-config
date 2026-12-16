/**
 * pi-worker 角色 profile 模型（纯函数：不启动进程、不写盘、不读取凭据）。
 *
 * 目标：让每个无头 worker 子进程拿到"刚好够用"的技能与 MCP 面积。
 * - `skills: "all"` + 非空 `excludeSkills`（默认 coding）：关闭 Pi 原生技能发现，由本模块显式
 *   枚举全局根 / settings.json / 仓内 skills / 本机已安装插件 / 项目技能并剔除禁用名，结果经 `--skill` 传入；
 * - `skills: string[]`（白名单）：仅解析列出的技能（按根顺序首个命中）+ 项目技能；
 * - `skills: "all"` 无排除（full）：保留 Pi 原生发现，仅把 extraSkills 经 `--skill` 追加。
 *
 * 本文件被 store.ts 运行时引用（解析 config.json 的 profiles），因此对 store.ts 只做 `import type`，
 * 避免运行时循环依赖；也不得在运行时引用 launch-spec.ts（后者反向引用本文件）。
 * 机器专属（公司内部 / 个人业务）技能不应写入仓库，而应放在 `~/.agents/role-skills` 等本机目录，
 * 由本机 config.json 的自定义角色按需引用。
 */
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { WorkerTier } from "./store.ts";

const SRC_DIR = dirname(fileURLToPath(import.meta.url));
/** 仓根路径（由本文件位置推导，与 launch-spec.ts 同公式；调用方可经 repoRoot 选项覆盖） */
const REPO_ROOT_FALLBACK = resolve(SRC_DIR, "../../..");

/** `pi_worker_start` 未传 profile 时使用的角色 */
export const DEFAULT_WORKER_PROFILE = "coding";
/** 旧客户端 / 旧工具描述回退使用的"完全不过滤"角色 */
export const FALLBACK_LEGACY_PROFILE = "full";
/** 无头 worker 子进程默认禁用的主会话编排类技能（按 frontmatter name 匹配） */
export const DEFAULT_HEADLESS_EXCLUDED_SKILLS: readonly string[] = [
  "pi-worker",
  "pi-worker-monitor",
  "pi-subagents",
  "council-mode",
];

const VALID_TIERS: readonly WorkerTier[] = ["fast", "default", "heavy"];
const PROFILE_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;
const MAX_PROFILE_NAME_LENGTH = 64;
const OVERRIDE_FIELD_NAMES = [
  "description",
  "skills",
  "excludeSkills",
  "includeProjectSkills",
  "skillRoots",
  "mcpServers",
  "defaultTier",
  "defaultReadOnly",
  "appendPrompt",
  "hidden",
] as const;

const SKILL_FILE_NAME = "SKILL.md";
/** 项目内递归扫描的技能目录（相对 git root → cwd 链路上的每一级目录） */
const PROJECT_SKILL_DIR_SEGMENTS: readonly (readonly string[])[] = [
  [".agents", "skills"],
  [".pi", "skills"],
  [".claude", "skills"],
];
/** 扫描时跳过的目录名（以 `.` 开头的条目一律跳过） */
const SKIPPED_DIR_NAMES = new Set(["node_modules"]);
/** 白名单解析时的根顺序：profile.skillRoots → role-skills → ~/.agents → agentDir → ~/.claude → settings → 仓内 → 插件 */
const ROLE_SKILLS_DIR_SEGMENTS = [".agents", "role-skills"] as const;

const CATALOG_HEADER = "可选 profile（pi_worker_start 的 profile 参数，缺省 coding）：";
const CATALOG_MAX_DESCRIPTION_LENGTH = 120;
const CATALOG_MAX_TOTAL_LENGTH = 1500;

/** config.json `profiles` 中单个角色的覆写字段（全部可选；自定义角色必须提供 description） */
export interface WorkerProfileOverride {
  description?: string;
  /** `"all"` 保留原生技能发现（配合 excludeSkills 走 denylist）；数组为白名单 */
  skills?: "all" | string[];
  /** `skills: "all"` 时按 frontmatter name 排除 */
  excludeSkills?: string[];
  /** 是否追加 git root → cwd 间发现的 `.agents/skills`、`.pi/skills`、`.claude/skills` */
  includeProjectSkills?: boolean;
  /** 额外的技能根目录（目录或 `~/` 路径），在白名单解析中优先级最高 */
  skillRoots?: string[];
  /** `"all"` 加载全部 MCP；数组为 `<plugin>__<server>` 白名单，`[]` 表示不加载 MCP */
  mcpServers?: "all" | string[];
  defaultTier?: WorkerTier;
  defaultReadOnly?: boolean;
  appendPrompt?: string;
  /** `true` 时该角色不进入 `pi_worker_start` 公开目录（仍可显式传入 `profile` 调用），用于仅供技能 / 计划流内部调用的隐藏内部角色 */
  hidden?: boolean;
}

/** 合并内置缺省值后的完整角色 */
export interface ResolvedWorkerProfile {
  name: string;
  builtin: boolean;
  description: string;
  skills: "all" | string[];
  excludeSkills: string[];
  includeProjectSkills: boolean;
  skillRoots: string[];
  mcpServers: "all" | string[];
  defaultTier?: WorkerTier;
  defaultReadOnly?: boolean;
  appendPrompt?: string;
  /** 隐藏内部角色：不进入工具描述的公开目录，仅影响目录展示，不影响显式解析与启动 */
  hidden?: boolean;
}

/** 已发现的技能：frontmatter name（缺省目录名）+ canonical `SKILL.md` 路径 */
export interface DiscoveredSkill {
  name: string;
  path: string;
}

/** 启动规格所需的技能面：disableDiscovery 对应 `--no-skills`，skillPaths 逐个经 `--skill` 传入；missingSkills 为解析不到的技能（调用方应透出，不得静默丢弃） */
export interface ProfileSkillPlan {
  disableDiscovery: boolean;
  skillPaths: string[];
  missingSkills: string[];
}

/** 路径解析注入参数；未提供时回退到 HOME / PI_CODING_AGENT_DIR / AGENT_PLUGINS_HOME 环境变量 */
export interface ProfilePathOptions {
  homeDir?: string;
  agentDir?: string;
  pluginsHome?: string;
  settingsPath?: string;
  repoRoot?: string;
  env?: NodeJS.ProcessEnv;
}

export interface ResolveProfileSkillPlanOptions extends ProfilePathOptions {
  /** 调用方显式追加的技能（名称或路径），可越过 excludeSkills */
  extraSkills?: readonly string[];
}

export interface ProfileContext {
  homeDir: string;
  agentDir: string;
  pluginsHome: string;
  settingsPath: string;
  repoRoot: string;
}

/** 内置角色矩阵（顺序即目录展示顺序） */
export const BUILTIN_WORKER_PROFILES: Readonly<Record<string, ResolvedWorkerProfile>> = {
  coding: {
    name: "coding",
    builtin: true,
    description:
      "通用编码（默认）：探索与读写代码、运行测试与构建，保留全部 MCP；仅排除无头模式下禁用的主会话编排类技能。",
    skills: "all",
    excludeSkills: [...DEFAULT_HEADLESS_EXCLUDED_SKILLS],
    includeProjectSkills: true,
    skillRoots: [],
    mcpServers: "all",
    defaultReadOnly: false,
  },
  reviewer: {
    name: "reviewer",
    builtin: true,
    description:
      "审查叶子执行器（隐藏内部角色）：供 code-review 技能的 Detector/Verifier 或只读计划评审内部调用，仅加载 code-review 技能与 MCP，默认 heavy 档位且只读；不作为顶层独立审查角色直接外包，负向边界：只产出审查结论，不修改代码。",
    skills: ["code-review"],
    excludeSkills: [],
    includeProjectSkills: true,
    skillRoots: [],
    mcpServers: ["code-review__code-review"],
    defaultTier: "heavy",
    defaultReadOnly: true,
    hidden: true,
  },
  browser: {
    name: "browser",
    builtin: true,
    description:
      "浏览器自动化：仅加载 playwright 技能与 MCP 处理网页交互、截图与登录态复用；负向边界：不加载其他领域技能。",
    skills: ["playwright"],
    excludeSkills: [],
    includeProjectSkills: false,
    skillRoots: [],
    mcpServers: ["playwright__playwright"],
  },
  "home-media": {
    name: "home-media",
    builtin: true,
    description:
      "家庭媒体：家中机器连接、ComfyUI 生图与模型下载技能及对应 MCP；负向边界：不加载编码类技能。",
    skills: ["home-connect", "comfyui", "comfyui-download"],
    excludeSkills: [],
    includeProjectSkills: false,
    skillRoots: [],
    mcpServers: ["home-connect__home", "home-connect__comfyui"],
  },
  full: {
    name: "full",
    builtin: true,
    description: "完全不过滤的逃生口：保留 Pi 原生技能发现与全部 MCP，仅在窄角色无法覆盖时使用。",
    skills: "all",
    excludeSkills: [],
    includeProjectSkills: true,
    skillRoots: [],
    mcpServers: "all",
  },
};

/** 校验角色名（小写字母、数字、`-`、`_`、`.`，首位须为字母或数字），合法时返回去空白后的名字 */
export function validateWorkerProfileName(name: unknown): string | undefined {
  if (typeof name !== "string") return undefined;
  const trimmed = name.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_PROFILE_NAME_LENGTH) return undefined;
  return PROFILE_NAME_PATTERN.test(trimmed) ? trimmed : undefined;
}

/** `~` / `~/x` 展开到指定 homeDir */
export function expandHomePath(spec: string, homeDir: string): string {
  if (spec === "~") return homeDir;
  if (spec.startsWith("~/")) return join(homeDir, spec.slice(2));
  return spec;
}

/**
 * 解析 config.json 的 `profiles` 字段。缺省 / null 视为 `{}`；任何非法输入直接抛错（由
 * loadWorkerConfig 的 fail-open 逻辑在 tools/list 侧兜底回退内置角色）。
 */
export function parseConfigProfiles(
  raw: unknown,
  source = "config.json profiles",
  options: { homeDir?: string; env?: NodeJS.ProcessEnv } = {},
): Record<string, WorkerProfileOverride> {
  if (raw === undefined || raw === null) return {};
  if (!isPlainObject(raw)) {
    throw new Error(`${source} 必须是 JSON 对象（角色名 → 覆写字段），实际为 ${describeJsonType(raw)}`);
  }
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? env.HOME ?? homedir();
  const result: Record<string, WorkerProfileOverride> = {};
  for (const [rawName, overrideRaw] of Object.entries(raw)) {
    const name = validateWorkerProfileName(rawName);
    if (!name) {
      throw new Error(`${source} 中的角色名非法: "${rawName}"（仅允许小写字母、数字、-、_、.）`);
    }
    if (!isPlainObject(overrideRaw)) {
      throw new Error(`${source}.${name} 必须是 JSON 对象，实际为 ${describeJsonType(overrideRaw)}`);
    }
    const label = `${source}.${name}`;
    const override: WorkerProfileOverride = {};
    let hasDescription = false;
    for (const [key, value] of Object.entries(overrideRaw)) {
      switch (key) {
        case "description":
          override.description = requireNonEmptyString(value, `${label}.description`);
          hasDescription = true;
          break;
        case "skills":
          override.skills = parseAllOrNameList(value, `${label}.skills`);
          break;
        case "excludeSkills":
          override.excludeSkills = parseNameList(value, `${label}.excludeSkills`);
          break;
        case "includeProjectSkills":
          override.includeProjectSkills = requireBoolean(value, `${label}.includeProjectSkills`);
          break;
        case "skillRoots":
          override.skillRoots = parsePathList(value, `${label}.skillRoots`, homeDir);
          break;
        case "mcpServers":
          override.mcpServers = parseAllOrNameList(value, `${label}.mcpServers`);
          break;
        case "defaultTier": {
          const tier = VALID_TIERS.find((candidate) => candidate === value);
          if (!tier) {
            throw new Error(
              `${label}.defaultTier 非法: ${JSON.stringify(value)}（可选 ${VALID_TIERS.join(" / ")}）`,
            );
          }
          override.defaultTier = tier;
          break;
        }
        case "defaultReadOnly":
          override.defaultReadOnly = requireBoolean(value, `${label}.defaultReadOnly`);
          break;
        case "appendPrompt":
          override.appendPrompt = requireNonEmptyString(value, `${label}.appendPrompt`);
          break;
        case "hidden":
          override.hidden = requireBoolean(value, `${label}.hidden`);
          break;
        default:
          throw new Error(`${label} 含未知字段 "${key}"（支持: ${OVERRIDE_FIELD_NAMES.join(" / ")}）`);
      }
    }
    if (!hasDescription && !Object.hasOwn(BUILTIN_WORKER_PROFILES, name)) {
      throw new Error(`${label} 缺少 description（自定义角色必须说明用途与边界）`);
    }
    result[name] = override;
  }
  return result;
}

/**
 * 合并内置角色与 config.json 覆写：内置角色被覆写时保留未指定字段（excludeSkills 取并集）；
 * 自定义角色缺省按最小权限收敛（不加载技能 / 项目技能 / MCP）。
 */
export function resolveWorkerProfiles(
  configProfiles?: Record<string, WorkerProfileOverride>,
): Record<string, ResolvedWorkerProfile> {
  const overrides = configProfiles ?? {};
  const resolved: Record<string, ResolvedWorkerProfile> = {};
  for (const [name, builtin] of Object.entries(BUILTIN_WORKER_PROFILES)) {
    resolved[name] = applyOverride(builtin, overrides[name]);
  }
  for (const [name, override] of Object.entries(overrides)) {
    if (Object.hasOwn(BUILTIN_WORKER_PROFILES, name)) continue;
    resolved[name] = {
      name,
      builtin: false,
      description: override.description?.trim() || `${name}（本机自定义角色）`,
      skills: override.skills === "all" ? "all" : [...(override.skills ?? [])],
      excludeSkills: [...(override.excludeSkills ?? [])],
      includeProjectSkills: override.includeProjectSkills ?? false,
      skillRoots: [...(override.skillRoots ?? [])],
      mcpServers: override.mcpServers === "all" ? "all" : [...(override.mcpServers ?? [])],
      ...(override.defaultTier !== undefined ? { defaultTier: override.defaultTier } : {}),
      ...(override.defaultReadOnly !== undefined ? { defaultReadOnly: override.defaultReadOnly } : {}),
      ...(override.appendPrompt !== undefined ? { appendPrompt: override.appendPrompt } : {}),
      ...(override.hidden !== undefined ? { hidden: override.hidden } : {}),
    };
  }
  return resolved;
}

/** 按名解析角色：缺省（undefined / 空白）为 coding；未知名抛错并列出全部有效角色 */
export function resolveWorkerProfile(
  name?: string | null,
  configProfiles?: Record<string, WorkerProfileOverride>,
): ResolvedWorkerProfile {
  if (name !== undefined && name !== null && typeof name !== "string") {
    throw new Error(`profile 必须是字符串，实际为 ${typeof name}`);
  }
  const requested = typeof name === "string" ? name.trim() : "";
  const profiles = resolveWorkerProfiles(configProfiles);
  const key = requested === "" ? DEFAULT_WORKER_PROFILE : requested;
  const target = Object.hasOwn(profiles, key) ? profiles[key] : undefined;
  if (!target) {
    throw new Error(`未知 profile "${requested}"（可用: ${Object.keys(profiles).join(" / ")}）`);
  }
  return target;
}

/** 解析全部路径锚点：显式选项 > 环境变量 > 系统缺省 */
export function resolveProfileContext(options: ProfilePathOptions = {}): ProfileContext {
  const env = options.env ?? process.env;
  const homeDir = resolve(options.homeDir ?? env.HOME ?? homedir());
  const agentDir = resolve(
    expandHomePath(
      options.agentDir ?? env.PI_CODING_AGENT_DIR ?? join(homeDir, ".pi", "agent"),
      homeDir,
    ),
  );
  const pluginsHome = resolve(
    expandHomePath(
      options.pluginsHome ?? env.AGENT_PLUGINS_HOME ?? join(homeDir, ".agents", "plugins"),
      homeDir,
    ),
  );
  const settingsPath = resolve(expandHomePath(options.settingsPath ?? join(agentDir, "settings.json"), homeDir));
  const repoRoot = resolve(options.repoRoot ?? REPO_ROOT_FALLBACK);
  return { homeDir, agentDir, pluginsHome, settingsPath, repoRoot };
}

/**
 * 发现项目内技能：在 git 仓库内从 git root 向下收集到 cwd，不在 git 仓库中时仅 cwd 自身；
 * 每一级递归扫描 `.agents/skills`、`.pi/skills`、`.claude/skills`（目录含 SKILL.md 即视为技能根，
 * 不再下钻），跳过 `.` 前缀条目与 node_modules，经 visitedRealDirs 防目录软链环。
 * 严格排除全局 `$HOME/.agents/skills`、`$PI_CODING_AGENT_DIR/skills`、`$HOME/.claude/skills`
 * （即使 cwd === $HOME 或 git root 链路覆盖 $HOME）。返回 canonical SKILL.md 路径（按 realpath 去重）。
 */
export function discoverProjectSkillPaths(cwd: string, options: ProfilePathOptions = {}): string[] {
  return discoverProjectSkillEntries(cwd, options).map((entry) => entry.path);
}

function discoverProjectSkillEntries(cwd: string, options: ProfilePathOptions = {}): DiscoveredSkill[] {
  const context = resolveProfileContext(options);
  const resolvedCwd = realpathSafe(resolve(cwd)) ?? resolve(cwd);

  const excludedRealRoots = new Set<string>();
  for (const dir of [
    join(context.homeDir, ".agents", "skills"),
    join(context.agentDir, "skills"),
    join(context.homeDir, ".claude", "skills"),
  ]) {
    const real = realpathSafe(dir);
    if (real) excludedRealRoots.add(real);
  }

  let projectRoot: string | undefined;
  for (let dir = resolvedCwd; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) {
      projectRoot = dir;
      break;
    }
    if (dirname(dir) === dir) break;
  }
  const dirs: string[] = [];
  if (projectRoot) {
    for (let dir = resolvedCwd; ; dir = dirname(dir)) {
      dirs.push(dir);
      if (dir === projectRoot) break;
    }
    dirs.reverse();
  } else {
    dirs.push(resolvedCwd);
  }

  const visitedRealDirs = new Set<string>();
  const seenRealFiles = new Set<string>();
  const result: DiscoveredSkill[] = [];
  for (const dir of dirs) {
    for (const segments of PROJECT_SKILL_DIR_SEGMENTS) {
      const candidate = join(dir, ...segments);
      if (!isDirectory(candidate)) continue;
      const real = realpathSafe(candidate);
      if (!real || excludedRealRoots.has(real)) continue;
      for (const entry of collectSkillEntriesInDir(candidate, visitedRealDirs)) {
        if (seenRealFiles.has(entry.path)) continue;
        seenRealFiles.add(entry.path);
        result.push(entry);
      }
    }
  }
  return result;
}

/**
 * 读取 settings.json 的 `skills` 数组（技能文件或目录；函数名沿用）：`~` 展开后，相对路径以 settings.json 所在目录
 * （即 agentDir）为基准解析，与 Pi 读取自身设置资源的语义一致，不受 process.cwd() 影响；
 * 文件缺失 / 非法 / 字段缺失时返回 `[]`。
 */
export function collectSettingsSkillDirs(
  settingsPath?: string,
  options: Pick<ProfilePathOptions, "homeDir" | "agentDir" | "env"> = {},
): string[] {
  const context = resolveProfileContext({ ...options, settingsPath });
  const parsed = readJsonSafe(context.settingsPath);
  if (!isPlainObject(parsed) || !Array.isArray(parsed.skills)) return [];
  const baseDir = dirname(context.settingsPath);
  const dirs: string[] = [];
  for (const item of parsed.skills) {
    if (typeof item !== "string" || item.trim() === "") continue;
    dirs.push(resolve(baseDir, expandHomePath(item.trim(), context.homeDir)));
  }
  return dirs;
}

/**
 * 递归收集技能根目录下的全部技能（frontmatter name 缺省取目录名；路径为 canonical SKILL.md）。
 * visitedRealDirs 由调用方持有以跨多次调用防软链环。
 */
export function collectSkillEntriesInDir(
  rootDir: string,
  visitedRealDirs: Set<string> = new Set(),
): DiscoveredSkill[] {
  const entries: DiscoveredSkill[] = [];
  const walk = (dir: string): void => {
    const realDir = realpathSafe(dir);
    if (!realDir || visitedRealDirs.has(realDir)) return;
    visitedRealDirs.add(realDir);
    const skillFile = join(dir, SKILL_FILE_NAME);
    if (isFile(skillFile)) {
      entries.push({ name: readSkillNameFromFile(skillFile) ?? basename(dir), path: realpathSafe(skillFile) ?? skillFile });
      return;
    }
    let dirents;
    try {
      dirents = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const dirent of [...dirents].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (dirent.name.startsWith(".") || SKIPPED_DIR_NAMES.has(dirent.name)) continue;
      const child = join(dir, dirent.name);
      if (dirent.isDirectory() || (dirent.isSymbolicLink() && isDirectory(child))) walk(child);
    }
  };
  walk(rootDir);
  return entries;
}

/**
 * 把角色解析为启动规格所需的技能面：
 * - `"all"` 且无排除：保留原生发现，仅解析 extraSkills；
 * - `"all"` 且有排除（denylist）：枚举全局根 / settings.json / 仓内 skills / 本机已安装插件 / skillRoots / 项目技能，
 *   剔除 excludeSkills 中的名字，extraSkills 显式追加可越过排除；
 * - 数组白名单：按根顺序解析 `[...skills, ...extraSkills]`，首个命中优先；includeProjectSkills 时追加项目技能。
 * 全部路径按 realpath 去重；解析不到的白名单 / extra 条目进入 missingSkills（裸名绝不回退到 cwd 下同名目录或文件）。
 */
export function resolveProfileSkillPlan(
  profile: ResolvedWorkerProfile,
  cwd: string,
  options: ResolveProfileSkillPlanOptions = {},
): ProfileSkillPlan {
  const context = resolveProfileContext(options);
  const extraSkills = normalizeSkillSpecs(options.extraSkills, context.homeDir);
  const excluded = new Set(profile.excludeSkills);
  const plan: ProfileSkillPlan = { disableDiscovery: false, skillPaths: [], missingSkills: [] };
  const seenReal = new Set<string>();
  const push = (path: string): void => {
    const real = realpathSafe(path) ?? resolve(path);
    if (seenReal.has(real)) return;
    seenReal.add(real);
    plan.skillPaths.push(real);
  };

  if (profile.skills === "all" && excluded.size === 0) {
    const nameIndex = buildSkillNameIndex(profile, context, { roleSkills: true });
    for (const spec of extraSkills) {
      const found = resolveSkillSpec(spec, cwd, nameIndex);
      if (found) push(found);
      else plan.missingSkills.push(spec);
    }
    return plan;
  }

  plan.disableDiscovery = true;
  if (profile.skills === "all") {
    // denylist 枚举：~/.agents/role-skills 是隔离目录，不随 skills: "all" 自动扫入（skillRoots 显式声明除外）
    for (const [name, path] of buildSkillNameIndex(profile, context, { roleSkills: false })) {
      if (!excluded.has(name)) push(path);
    }
    if (profile.includeProjectSkills) {
      for (const entry of discoverProjectSkillEntries(cwd, options)) {
        if (!excluded.has(entry.name)) push(entry.path);
      }
    }
    if (extraSkills.length > 0) {
      const lookupIndex = buildSkillNameIndex(profile, context, { roleSkills: true });
      for (const spec of extraSkills) {
        const found = resolveSkillSpec(spec, cwd, lookupIndex);
        if (found) push(found);
        else plan.missingSkills.push(spec);
      }
    }
    return plan;
  }

  const nameIndex = buildSkillNameIndex(profile, context, { roleSkills: true });
  for (const spec of [...profile.skills.map((name) => expandHomePath(name, context.homeDir)), ...extraSkills]) {
    const found = resolveSkillSpec(spec, cwd, nameIndex);
    if (found) push(found);
    else plan.missingSkills.push(spec);
  }
  if (profile.includeProjectSkills) {
    for (const entry of discoverProjectSkillEntries(cwd, options)) push(entry.path);
  }
  return plan;
}

/**
 * 生成工具描述用的紧凑 profile 目录：单块、无空行、换行净化、单条描述 ≤120 字、总体 ≤1500 字。
 * 跳过 `hidden: true` 的隐藏内部角色（仅影响目录展示，显式传入 `profile` 仍可调用）；全部隐藏时返回空串。
 */
export function formatProfilesCatalogForToolDescription(
  profiles: Record<string, ResolvedWorkerProfile>,
): string {
  const entries = Object.values(profiles).filter((profile) => profile.hidden !== true);
  if (entries.length === 0) return "";
  const lines: string[] = [CATALOG_HEADER];
  let used = CATALOG_HEADER.length;
  for (let index = 0; index < entries.length; index += 1) {
    const line = formatCatalogLine(entries[index]);
    if (used + 1 + line.length <= CATALOG_MAX_TOTAL_LENGTH) {
      lines.push(line);
      used += 1 + line.length;
      continue;
    }
    const omitted = `- …（其余 ${entries.length - index} 个省略）`;
    const room = CATALOG_MAX_TOTAL_LENGTH - used - 1;
    lines.push(omitted.length <= room ? omitted : omitted.slice(0, Math.max(0, room)));
    break;
  }
  return lines.join("\n").slice(0, CATALOG_MAX_TOTAL_LENGTH);
}

function formatCatalogLine(profile: ResolvedWorkerProfile): string {
  const tags: string[] = [];
  if (profile.defaultTier) tags.push(`tier=${profile.defaultTier}`);
  if (profile.defaultReadOnly === true) tags.push("readOnly");
  if (!profile.builtin) tags.push("本机自定义");
  const marker = profile.name === DEFAULT_WORKER_PROFILE ? " (默认)" : "";
  return `- ${profile.name}${marker}：${sanitizeCatalogText(profile.description, CATALOG_MAX_DESCRIPTION_LENGTH)}${
    tags.length > 0 ? ` [${tags.join(", ")}]` : ""
  }`;
}

function sanitizeCatalogText(text: string, maxLength: number): string {
  const flat = text.replace(/\r/g, "").replace(/\s*\n\s*/g, " ").replace(/\s+/g, " ").trim();
  return flat.length > maxLength ? `${flat.slice(0, maxLength - 1)}…` : flat;
}

/**
 * 白名单 / denylist 共用的搜索根（有序；skillRoots → [role-skills] → ~/.agents → agentDir → ~/.claude → settings → 仓内 skills → 已安装插件 → [仓内插件]）。
 * `roleSkills: false` 时不自动纳入 `~/.agents/role-skills` 与仓内 `<repoRoot>/plugins/<plugin>/skills`：隔离目录仅供白名单与
 * extraSkills 按需引用（或经 skillRoots 显式声明）；仓内插件技能仅对白名单角色与 extraSkills 作为按名查找的兜底根，
 * `coding` denylist 的自动枚举只扫本机已安装插件（`pluginsHome/<plugin>/skills`），不加载未安装的仓内插件技能。
 */
function buildSkillSearchRoots(
  profile: ResolvedWorkerProfile,
  context: ProfileContext,
  options: { roleSkills: boolean },
): string[] {
  const roots: string[] = [];
  const seenReal = new Set<string>();
  const add = (dir: string): void => {
    const real = realpathSafe(dir) ?? resolve(dir);
    if (seenReal.has(real)) return;
    seenReal.add(real);
    roots.push(resolve(dir));
  };
  for (const root of profile.skillRoots ?? []) add(resolve(expandHomePath(root, context.homeDir)));
  if (options.roleSkills) add(join(context.homeDir, ...ROLE_SKILLS_DIR_SEGMENTS));
  add(join(context.homeDir, ".agents", "skills"));
  add(join(context.agentDir, "skills"));
  add(join(context.homeDir, ".claude", "skills"));
  for (const dir of collectSettingsSkillDirs(context.settingsPath, { homeDir: context.homeDir })) add(dir);
  add(join(context.repoRoot, "skills"));
  for (const pluginDir of listChildDirs(context.pluginsHome)) add(join(pluginDir, "skills"));
  if (options.roleSkills) {
    for (const pluginDir of listChildDirs(join(context.repoRoot, "plugins"))) add(join(pluginDir, "skills"));
  }
  return roots;
}

/** 单文件技能条目（Pi 接受独立 Markdown 技能文件）：name 取 frontmatter，缺省为去 `.md` 扩展名的文件名；非 `.md` 或不存在返回 undefined */
function singleFileSkillEntry(path: string): DiscoveredSkill | undefined {
  if (!path.endsWith(".md") || !isFile(path)) return undefined;
  return { name: readSkillNameFromFile(path) ?? basename(path, ".md"), path: realpathSafe(path) ?? path };
}

/** name → canonical SKILL.md / 单文件技能路径，首个命中的根优先（settings.json `skills` 与 `skillRoots` 可直接指向 `.md` 文件） */
function buildSkillNameIndex(
  profile: ResolvedWorkerProfile,
  context: ProfileContext,
  options: { roleSkills: boolean },
): Map<string, string> {
  const index = new Map<string, string>();
  const visitedRealDirs = new Set<string>();
  for (const root of buildSkillSearchRoots(profile, context, options)) {
    const singleFile = singleFileSkillEntry(root);
    if (singleFile) {
      if (!index.has(singleFile.name)) index.set(singleFile.name, singleFile.path);
      continue;
    }
    if (!isDirectory(root)) continue;
    for (const entry of collectSkillEntriesInDir(root, visitedRealDirs)) {
      if (!index.has(entry.name)) index.set(entry.name, entry.path);
    }
  }
  return index;
}

/** 是否为显式路径规格（绝对 / `./` / `../` / 含 `/`；`~` 已在 normalizeSkillSpecs 展开为绝对路径） */
function isExplicitSkillPath(spec: string): boolean {
  return isAbsolute(spec) || spec.startsWith("./") || spec.startsWith("../") || spec.includes("/");
}

/**
 * 单条技能规格：显式路径相对 cwd 解析（目录须含 SKILL.md，文件直接命中）；
 * 裸名仅按名查索引，未命中即进入 missingSkills，绝不回退匹配 cwd 下的同名目录或文件。
 */
function resolveSkillSpec(spec: string, cwd: string, nameIndex: Map<string, string>): string | undefined {
  if (isExplicitSkillPath(spec)) return canonicalSkillPath(resolve(cwd, spec));
  return nameIndex.get(spec);
}

function canonicalSkillPath(candidate: string): string | undefined {
  if (isDirectory(candidate)) {
    // 目录仅在含 SKILL.md 时视为技能，避免把任意项目目录整树交给 --skill 扫描
    const skillFile = join(candidate, SKILL_FILE_NAME);
    return isFile(skillFile) ? skillFile : undefined;
  }
  return isFile(candidate) ? candidate : undefined;
}

function normalizeSkillSpecs(specs: readonly string[] | undefined, homeDir: string): string[] {
  if (!Array.isArray(specs)) return [];
  const result: string[] = [];
  for (const spec of specs) {
    if (typeof spec !== "string" || spec.trim() === "") continue;
    result.push(expandHomePath(spec.trim(), homeDir));
  }
  return result;
}

function applyOverride(
  base: ResolvedWorkerProfile,
  override: WorkerProfileOverride | undefined,
): ResolvedWorkerProfile {
  const merged: ResolvedWorkerProfile = {
    ...base,
    skills: base.skills === "all" ? "all" : [...base.skills],
    excludeSkills: [...base.excludeSkills],
    skillRoots: [...base.skillRoots],
    mcpServers: base.mcpServers === "all" ? "all" : [...base.mcpServers],
  };
  if (!override) return merged;
  if (override.description !== undefined) merged.description = override.description;
  if (override.skills !== undefined) merged.skills = override.skills === "all" ? "all" : [...override.skills];
  merged.excludeSkills = dedupeStrings([...base.excludeSkills, ...(override.excludeSkills ?? [])]);
  if (override.includeProjectSkills !== undefined) merged.includeProjectSkills = override.includeProjectSkills;
  merged.skillRoots = [...(override.skillRoots ?? base.skillRoots)];
  if (override.mcpServers !== undefined) {
    merged.mcpServers = override.mcpServers === "all" ? "all" : [...override.mcpServers];
  }
  if (override.defaultTier !== undefined) merged.defaultTier = override.defaultTier;
  if (override.defaultReadOnly !== undefined) merged.defaultReadOnly = override.defaultReadOnly;
  if (override.appendPrompt !== undefined) merged.appendPrompt = override.appendPrompt;
  if (override.hidden !== undefined) merged.hidden = override.hidden;
  return merged;
}

function listChildDirs(parent: string): string[] {
  if (!isDirectory(parent)) return [];
  try {
    return readdirSync(parent, { withFileTypes: true })
      .filter((dirent) => !dirent.name.startsWith(".") && (dirent.isDirectory() || (dirent.isSymbolicLink() && isDirectory(join(parent, dirent.name)))))
      .map((dirent) => join(parent, dirent.name))
      .sort();
  } catch {
    return [];
  }
}

function realpathSafe(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path)?.isDirectory() ?? false;
  } catch {
    return false;
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path)?.isFile() ?? false;
  } catch {
    return false;
  }
}

/** 读取技能文件的 frontmatter name（缺省 undefined，由调用方回退目录名 / 文件名） */
function readSkillNameFromFile(skillFile: string): string | undefined {
  try {
    const head = readFileSync(skillFile, "utf8").slice(0, 8192);
    const frontmatter = head.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!frontmatter) return undefined;
    const nameLine = frontmatter[1].split(/\r?\n/).find((line) => /^name\s*:/.test(line));
    if (!nameLine) return undefined;
    const name = nameLine.replace(/^name\s*:\s*/, "").trim().replace(/^["'](.*)["']$/, "$1").trim();
    return name || undefined;
  } catch {
    return undefined;
  }
}

function readJsonSafe(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function describeJsonType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function requireNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new Error(`${label} 必须是非空字符串`);
  return value.trim();
}

function requireBoolean(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw new Error(`${label} 必须是布尔值`);
  return value;
}

function parseNameList(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) throw new Error(`${label} 必须是字符串数组`);
  return value.map((item, index) => requireNonEmptyString(item, `${label}[${index}]`));
}

function parseAllOrNameList(value: unknown, label: string): "all" | string[] {
  if (value === "all") return "all";
  return parseNameList(value, label);
}

function parsePathList(value: unknown, label: string, homeDir: string): string[] {
  if (!Array.isArray(value)) throw new Error(`${label} 必须是路径数组`);
  return value.map((item, index) => expandHomePath(requireNonEmptyString(item, `${label}[${index}]`), homeDir));
}

function dedupeStrings(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of items) {
    if (seen.has(item)) continue;
    seen.add(item);
    result.push(item);
  }
  return result;
}
