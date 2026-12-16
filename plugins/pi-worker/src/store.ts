import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { StreamEventSummary } from "./protocol.ts";
import { dedupeModelProfiles } from "./fallback.ts";
import type { FallbackAttemptRecord, WorkerModelProfile } from "./fallback.ts";
import { parseConfigProfiles, type WorkerProfileOverride } from "./profiles.ts";

export type { FallbackAttemptRecord, WorkerModelProfile } from "./fallback.ts";
export type ModelSelectionSource = "explicit" | "tier";

export type TaskStatus = "running" | "needs_input" | "done" | "blocked" | "failed" | "cancelled";

export const WORKER_TIERS = ["fast", "default", "heavy"] as const;
export type WorkerTier = (typeof WORKER_TIERS)[number];

export interface ExecutedCommandEvidence {
  round: number;
  startSeq: number;
  endSeq: number;
  command: string;
  isError: boolean;
  durationMs?: number;
}

export interface TaskRecord {
  taskId: string;
  cwd: string;
  parentSessionId?: string;
  /** 任务简短可读标题（未显式传入时由 runner 从 prompt 首行提取） */
  title?: string;
  /** 启动任务时的初始 prompt（监控面板展示用，已截断保护；历史任务可能无此字段；不进入 TaskSummary） */
  prompt?: string;
  /** 父会话可读标题（由宿主注入或 ConversationService 补齐） */
  parentSessionTitle?: string;
  sessionDir: string;
  logPath: string;
  eventsPath: string;
  outcomePath: string;
  /** 运行态实时插话队列文件（steers/<taskId>.jsonl） */
  steerPath: string;
  status: TaskStatus;
  pid: number | null;
  pidSignature?: string;
  tier?: WorkerTier;
  readOnly?: boolean;
  /** 启动任务时解析得到的角色名（缺省 coding；历史任务无此字段） */
  profile?: string;
  /** 调用方显式追加的技能（名称或路径），参与角色技能面解析 */
  extraSkills?: string[];
  /** 启动时解析不到的技能（白名单 / extraSkills 条目）；仅非空时写入，历史记录缺省兼容 */
  missingSkills?: string[];
  model?: string;
  provider?: string;
  thinking?: string;
  /** 模型来源标记：explicit=显式单模型锁；tier=档位/默认候选链解析 */
  modelSelectionSource?: ModelSelectionSource;
  /** 本任务当前轮次使用的有序候选模型列表 */
  modelCandidates?: WorkerModelProfile[];
  /** 当前选中的候选索引（0-based，对应 modelCandidates） */
  modelCandidateIndex?: number;
  /** 任务生命周期内发生的自动顺延记录 */
  fallbackAttempts?: FallbackAttemptRecord[];
  excludeTools: string[];
  createdAt: string;
  updatedAt: string;
  lastActivityAt: string;
  turnCount: number;
  roundCount: number;
  lastTool: string | null;
  recentEvents: StreamEventSummary[];
  summary: string | null;
  question: string | null;
  options: string[];
  verifiedCommands: string[];
  executedCommands: ExecutedCommandEvidence[];
  stopReason: string | null;
  exitCode: number | null;
  error: string | null;
  gitChanges: string[];
}

export type TaskSummary = Pick<
  TaskRecord,
  | "taskId"
  | "cwd"
  | "parentSessionId"
  | "title"
  | "parentSessionTitle"
  | "status"
  | "roundCount"
  | "turnCount"
  | "lastTool"
  | "createdAt"
  | "updatedAt"
  | "lastActivityAt"
  | "question"
  | "error"
>;

export interface TaskSessionGroup {
  groupKey: string;
  parentSessionId: string | null;
  /** 组内最新非空父会话标题；历史任务无该字段时为 null */
  parentSessionTitle: string | null;
  cwd: string;
  runningCount: number;
  latestActivityAt: string;
  tasks: TaskSummary[];
}

export interface TaskPaths {
  taskFile: string;
  sessionDir: string;
  logPath: string;
  eventsPath: string;
  outcomePath: string;
  steerPath: string;
}

export interface CwdLockOwner {
  taskId: string;
  ownerPid: number;
}

export type CwdLockResult =
  | { lockPath: string }
  | { conflictTaskId: string; ownerPid: number };

export interface TaskStoreOptions {
  isPidAlive?: (pid: number) => boolean;
  getProcessSignature?: (pid: number) => string | null;
}

export interface StoreReadOptions {
  inFlightTaskIds?: ReadonlySet<string>;
}

export interface TaskListFilter {
  status?: TaskStatus;
  cwd?: string;
  parentSessionId?: string;
  limit?: number;
}

export type WorkerDefaultConfig = WorkerModelProfile;

export interface WorkerConfig {
  /** default 档位首选模型（向后兼容旧字段，等价于 defaultModels[0] ?? {}） */
  default: WorkerDefaultConfig;
  /** default 档位完整候选链（空表示沿用 Pi 默认模型） */
  defaultModels: WorkerModelProfile[];
  /** 各已配置档位首选模型（向后兼容旧字段，等价于 tierModels[tier][0]） */
  tiers: Partial<Record<WorkerTier, WorkerDefaultConfig>>;
  /** 各已配置档位完整候选链 */
  tierModels: Partial<Record<WorkerTier, WorkerModelProfile[]>>;
  workerModeExtensions: string[];
  /** config.json `profiles` 字段（角色名 → 覆写字段）；旧版配置缺省为 `{}`，由内置角色兜底 */
  profiles: Record<string, WorkerProfileOverride>;
}

const VALID_TIER_SET = new Set<string>(WORKER_TIERS);
const VALID_THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

export function validateWorkerTier(value: unknown): WorkerTier | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !VALID_TIER_SET.has(value)) {
    throw new Error(`非法 tier: ${String(value)}（仅支持 ${WORKER_TIERS.join(" / ")}）`);
  }
  return value as WorkerTier;
}

function normalizeOptionalField(value: unknown, field: string, source: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new Error(`${source} 中的 ${field} 必须是字符串`);
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function validateThinkingLevel(value: string | undefined, source: string): string | undefined {
  if (value === undefined) return undefined;
  if (!VALID_THINKING_LEVELS.has(value)) {
    throw new Error(`${source} 中的 thinking 非法: ${value}`);
  }
  return value;
}

function parseProfileObject(value: unknown, source: string): WorkerDefaultConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${source} 必须是 JSON 对象`);
  }
  const obj = value as Record<string, unknown>;
  const provider = normalizeOptionalField(obj.provider, "provider", source);
  const model = normalizeOptionalField(obj.model, "model", source);
  const thinking = validateThinkingLevel(
    normalizeOptionalField(obj.thinking, "thinking", source),
    source,
  );
  if (provider && !model) {
    throw new Error(`${source} 指定了 provider 但缺少 model`);
  }
  return {
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(thinking ? { thinking } : {}),
  };
}

function isEmptyProfile(profile: WorkerModelProfile): boolean {
  return !profile.provider && !profile.model && !profile.thinking;
}

function isThinkingOnlyList(list: readonly WorkerModelProfile[]): boolean {
  return list.length === 1 && list[0].model === undefined && list[0].thinking !== undefined;
}

function parseProfileOrList(value: unknown, source: string): WorkerModelProfile[] {
  if (Array.isArray(value)) {
    if (value.length === 0) {
      throw new Error(`${source} 不能为空数组`);
    }
    const items: WorkerModelProfile[] = [];
    for (let i = 0; i < value.length; i += 1) {
      const profile = parseProfileObject(value[i], `${source}[${i}]`);
      if (!profile.model) {
        throw new Error(`${source}[${i}] 缺少 model`);
      }
      items.push(profile);
    }
    return dedupeModelProfiles(items);
  }
  const profile = parseProfileObject(value, source);
  return isEmptyProfile(profile) ? [] : [profile];
}

function mergeProfileLists(
  baseList: readonly WorkerModelProfile[],
  overrideList: readonly WorkerModelProfile[],
): WorkerModelProfile[] {
  if (overrideList.length === 0) {
    return dedupeModelProfiles(baseList);
  }
  if (isThinkingOnlyList(overrideList)) {
    const thinking = overrideList[0].thinking!;
    if (baseList.length === 0) {
      return [{ thinking }];
    }
    return dedupeModelProfiles(baseList.map((item) => ({ ...item, thinking })));
  }
  const fallbackThinking = baseList[0]?.thinking;
  return dedupeModelProfiles(
    overrideList.map((item) => ({
      ...item,
      ...(!item.thinking && fallbackThinking ? { thinking: fallbackThinking } : {}),
    })),
  );
}

function overlayEnvProfileList(
  baseList: readonly WorkerModelProfile[],
  env: NodeJS.ProcessEnv,
  prefix: string,
): WorkerModelProfile[] {
  const providerVar = `${prefix}_PROVIDER`;
  const modelVar = `${prefix}_MODEL`;
  const thinkingVar = `${prefix}_THINKING`;
  const envProvider = normalizeOptionalField(env[providerVar], providerVar, "环境变量");
  const envModel = normalizeOptionalField(env[modelVar], modelVar, "环境变量");
  const envThinking = validateThinkingLevel(
    normalizeOptionalField(env[thinkingVar], thinkingVar, "环境变量"),
    "环境变量",
  );
  if (envProvider && !envModel) {
    throw new Error(`环境变量指定了 ${providerVar} 但缺少 ${modelVar}`);
  }
  if (envModel === undefined && envThinking === undefined) {
    return dedupeModelProfiles(baseList);
  }
  if (envModel === undefined) {
    if (baseList.length === 0) {
      return envThinking ? [{ thinking: envThinking }] : [];
    }
    return dedupeModelProfiles(
      baseList.map((item) => ({
        ...item,
        ...(envThinking ? { thinking: envThinking } : {}),
      })),
    );
  }
  // 环境变量显式覆盖 model 时替换首项且不混用原 provider，同时保留其余备用项并去重
  const primaryThinking = envThinking ?? baseList[0]?.thinking;
  const primary: WorkerModelProfile = {
    ...(envProvider ? { provider: envProvider } : {}),
    model: envModel,
    ...(primaryThinking ? { thinking: primaryThinking } : {}),
  };
  return dedupeModelProfiles([primary, ...baseList.slice(1)]);
}

function expandHomePath(spec: string): string {
  if (spec === "~") return homedir();
  if (spec.startsWith("~/")) return join(homedir(), spec.slice(2));
  return spec;
}

function parseWorkerModeExtensions(value: unknown, source: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new Error(`${source} 中的 workerModeExtensions 必须是字符串数组`);
  }
  const result: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string" || item.trim().length === 0) {
      throw new Error(`${source} 中的 workerModeExtensions 元素必须是非空字符串`);
    }
    const normalized = expandHomePath(item.trim());
    if (!seen.has(normalized)) {
      seen.add(normalized);
      result.push(normalized);
    }
  }
  return result;
}

export function loadWorkerConfig(
  stateDir: string,
  env: NodeJS.ProcessEnv = process.env,
): WorkerConfig {
  const configPath = join(resolve(stateDir), "config.json");
  let fileDefaultList: WorkerModelProfile[] = [];
  const fileTierLists: Partial<Record<WorkerTier, WorkerModelProfile[]>> = {};
  let fileWorkerModeExtensions: string[] = [];
  let fileProfiles: Record<string, WorkerProfileOverride> = {};

  let raw: string | null = null;
  try {
    raw = readFileSync(configPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error(`读取默认配置文件失败 (${configPath}): ${(err as Error).message}`);
    }
  }

  if (raw !== null) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new Error(`解析默认配置文件失败 (${configPath}): ${(err as Error).message}`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`默认配置文件必须是 JSON 对象 (${configPath})`);
    }
    const obj = parsed as Record<string, unknown>;

    // 兼容顶层直接写 provider/model/thinking、嵌套 default（对象或数组）以及 tiers.default（对象或数组）
    const rootProfile = parseProfileObject(obj, `默认配置文件 (${configPath})`);
    const rootList = isEmptyProfile(rootProfile) ? [] : [rootProfile];
    const nestedDefaultList = obj.default !== undefined
      ? parseProfileOrList(obj.default, `默认配置文件 (${configPath}) default`)
      : [];
    fileDefaultList = mergeProfileLists(rootList, nestedDefaultList);

    if (obj.tiers !== undefined) {
      if (!obj.tiers || typeof obj.tiers !== "object" || Array.isArray(obj.tiers)) {
        throw new Error(`默认配置文件 (${configPath}) 中的 tiers 必须是 JSON 对象`);
      }
      const tiersObj = obj.tiers as Record<string, unknown>;
      for (const tierName of WORKER_TIERS) {
        if (tiersObj[tierName] !== undefined) {
          fileTierLists[tierName] = parseProfileOrList(
            tiersObj[tierName],
            `默认配置文件 (${configPath}) tiers.${tierName}`,
          );
        }
      }
      if (fileTierLists.default && fileTierLists.default.length > 0) {
        fileDefaultList = mergeProfileLists(fileDefaultList, fileTierLists.default);
      }
    }
    fileWorkerModeExtensions = parseWorkerModeExtensions(
      obj.workerModeExtensions,
      `默认配置文件 (${configPath})`,
    );
    fileProfiles = parseConfigProfiles(obj.profiles, `默认配置文件 (${configPath}) profiles`, { env });
  }

  let resolvedDefaultList = overlayEnvProfileList(fileDefaultList, env, "PI_WORKER_DEFAULT");
  resolvedDefaultList = overlayEnvProfileList(resolvedDefaultList, env, "PI_WORKER_TIER_DEFAULT");

  const resolvedTiers: Partial<Record<WorkerTier, WorkerDefaultConfig>> = {};
  const resolvedTierModels: Partial<Record<WorkerTier, WorkerModelProfile[]>> = {};
  if (resolvedDefaultList.length > 0) {
    resolvedTierModels.default = resolvedDefaultList;
  }
  for (const tierName of ["fast", "heavy"] as const) {
    const envPrefix = `PI_WORKER_TIER_${tierName.toUpperCase()}`;
    const merged = overlayEnvProfileList(fileTierLists[tierName] ?? [], env, envPrefix);
    if (merged.length > 0) {
      resolvedTierModels[tierName] = merged;
      resolvedTiers[tierName] = merged[0];
    }
  }

  return {
    default: resolvedDefaultList[0] ?? {},
    defaultModels: resolvedDefaultList,
    tiers: resolvedTiers,
    tierModels: resolvedTierModels,
    workerModeExtensions: fileWorkerModeExtensions,
    profiles: fileProfiles,
  };
}

export function resolveWorkerTierProfiles(
  stateDir: string,
  tier?: WorkerTier,
  env: NodeJS.ProcessEnv = process.env,
): WorkerModelProfile[] {
  const validTier = validateWorkerTier(tier);
  const config = loadWorkerConfig(stateDir, env);
  if (!validTier || validTier === "default") {
    return config.defaultModels.length > 0 ? config.defaultModels : [{}];
  }
  const tierList = config.tierModels[validTier];
  if (!tierList || tierList.length === 0) {
    return config.defaultModels.length > 0 ? config.defaultModels : [{}];
  }
  const merged = mergeProfileLists(config.defaultModels, tierList);
  return merged.length > 0 ? merged : [{}];
}

export function resolveWorkerTierProfile(
  stateDir: string,
  tier?: WorkerTier,
  env: NodeJS.ProcessEnv = process.env,
): WorkerDefaultConfig {
  return resolveWorkerTierProfiles(stateDir, tier, env)[0] ?? {};
}

export function loadWorkerDefaultConfig(
  stateDir: string,
  env: NodeJS.ProcessEnv = process.env,
): WorkerDefaultConfig {
  return resolveWorkerTierProfile(stateDir, "default", env);
}

interface LockPayload {
  taskId: string;
  ownerPid: number;
  cwd: string;
  acquiredAt: string;
  token?: string;
  ownerSignature?: string;
}

const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,127}$/;
const CORRUPT_LOCK_GRACE_MS = 2000;
const RECLAIM_LOCK_GRACE_MS = 5000;

export function getProcessSignature(pid: number): string | null {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    const out = execFileSync("ps", ["-p", String(pid), "-o", "lstart="], {
      env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const normalized = out.replace(/\s+/g, " ").trim();
    return normalized.length > 0 ? normalized : null;
  } catch {
    return null;
  }
}

function sleepSyncMs(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

export function resolveStateDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.PI_WORKER_STATE_DIR?.trim();
  if (override) {
    return override.startsWith("~/") ? resolve(homedir(), override.slice(2)) : resolve(override);
  }
  const agentDir = env.PI_CODING_AGENT_DIR?.trim();
  const baseAgentDir = agentDir
    ? (agentDir.startsWith("~/") ? resolve(homedir(), agentDir.slice(2)) : resolve(agentDir))
    : join(homedir(), ".pi", "agent");
  return join(baseAgentDir, "pi-worker");
}

function validateTaskId(taskId: string): string {
  if (typeof taskId !== "string" || !TASK_ID_RE.test(taskId)) {
    throw new Error(`非法 taskId: ${String(taskId)}`);
  }
  return taskId;
}

function isNonEmptyStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "string" && item.length > 0);
}

function writeAtomicPrivateJson(targetPath: string, payload: unknown): void {
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = join(dir, `.tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
  try {
    writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, targetPath);
  } catch (err) {
    try { unlinkSync(tmpPath); } catch { /* 清理失败忽略 */ }
    throw err;
  }
}

function toSummary(record: TaskRecord): TaskSummary {
  return {
    taskId: record.taskId,
    cwd: record.cwd,
    ...(record.parentSessionId ? { parentSessionId: record.parentSessionId } : {}),
    ...(record.title ? { title: record.title } : {}),
    ...(record.parentSessionTitle ? { parentSessionTitle: record.parentSessionTitle } : {}),
    status: record.status,
    roundCount: record.roundCount,
    turnCount: record.turnCount,
    lastTool: record.lastTool,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    lastActivityAt: record.lastActivityAt,
    question: record.question,
    error: record.error,
  };
}

/**
 * 跨 Harness 公有分组逻辑：
 * - 有 parentSessionId 的任务按父会话聚合（groupKey = "session:<id>"）；
 * - 未标记 parentSessionId 的旧/独立任务按工作区回退聚合（groupKey = "cwd:<cwd>"），避免跨项目混杂。
 * 分组与组内任务均按“存在 running 优先，其次按最新活跃时间倒序”排列。
 */
export function groupTasksByParentSession(tasks: readonly TaskSummary[]): TaskSessionGroup[] {
  const byKey = new Map<string, TaskSessionGroup>();
  // 记录每组当前采用标题对应的活跃时间，用于挑选“最新非空标题”
  const titleActivityByKey = new Map<string, string>();

  for (const task of tasks) {
    const parentSessionId = task.parentSessionId?.trim() || null;
    const groupKey = parentSessionId ? `session:${parentSessionId}` : `cwd:${task.cwd}`;
    const activity = task.lastActivityAt || task.updatedAt;
    let group = byKey.get(groupKey);
    if (!group) {
      group = {
        groupKey,
        parentSessionId,
        parentSessionTitle: null,
        cwd: task.cwd,
        runningCount: 0,
        latestActivityAt: activity,
        tasks: [],
      };
      byKey.set(groupKey, group);
    }
    const sessionTitle = task.parentSessionTitle?.trim();
    if (sessionTitle && activity.localeCompare(titleActivityByKey.get(groupKey) ?? "") >= 0) {
      group.parentSessionTitle = sessionTitle;
      titleActivityByKey.set(groupKey, activity);
    }
    group.tasks.push(task);
    if (task.status === "running") group.runningCount += 1;
    if (activity.localeCompare(group.latestActivityAt) > 0) {
      group.latestActivityAt = activity;
      group.cwd = task.cwd;
    }
  }

  const groups = [...byKey.values()];
  for (const group of groups) {
    group.tasks.sort((a, b) => {
      if (a.status === "running" && b.status !== "running") return -1;
      if (b.status === "running" && a.status !== "running") return 1;
      return b.updatedAt.localeCompare(a.updatedAt);
    });
  }
  groups.sort((a, b) => {
    if (a.runningCount > 0 && b.runningCount === 0) return -1;
    if (b.runningCount > 0 && a.runningCount === 0) return 1;
    return b.latestActivityAt.localeCompare(a.latestActivityAt);
  });
  return groups;
}

export class TaskStore {
  readonly stateDir: string;
  private readonly isPidAlive: (pid: number) => boolean;
  readonly getProcessSignature: (pid: number) => string | null;
  private readonly listCache = new Map<string, { ino: number; mtimeMs: number; size: number; record: TaskRecord }>();

  constructor(stateDir: string = resolveStateDir(), options: TaskStoreOptions = {}) {
    this.stateDir = resolve(stateDir);
    this.isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
    this.getProcessSignature = options.getProcessSignature ?? getProcessSignature;
  }

  get configPath(): string {
    return join(this.stateDir, "config.json");
  }

  loadConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
    return loadWorkerConfig(this.stateDir, env);
  }

  loadDefaultConfig(env: NodeJS.ProcessEnv = process.env): WorkerDefaultConfig {
    return loadWorkerDefaultConfig(this.stateDir, env);
  }

  resolveModelProfile(tier?: WorkerTier, env: NodeJS.ProcessEnv = process.env): WorkerDefaultConfig {
    return resolveWorkerTierProfile(this.stateDir, tier, env);
  }

  resolveModelProfiles(tier?: WorkerTier, env: NodeJS.ProcessEnv = process.env): WorkerModelProfile[] {
    return resolveWorkerTierProfiles(this.stateDir, tier, env);
  }

  ensureDirs(): void {
    for (const dir of [
      this.stateDir,
      join(this.stateDir, "tasks"),
      join(this.stateDir, "sessions"),
      join(this.stateDir, "logs"),
      join(this.stateDir, "locks"),
      join(this.stateDir, "outcomes"),
      join(this.stateDir, "steers"),
    ]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      chmodSync(dir, 0o700);
    }
  }

  allocateTaskPaths(taskId: string): TaskPaths {
    const validId = validateTaskId(taskId);
    this.ensureDirs();
    return {
      taskFile: join(this.stateDir, "tasks", `${validId}.json`),
      sessionDir: join(this.stateDir, "sessions"),
      logPath: join(this.stateDir, "logs", `${validId}.jsonl`),
      eventsPath: join(this.stateDir, "logs", `${validId}.events.jsonl`),
      outcomePath: join(this.stateDir, "outcomes", `${validId}.json`),
      steerPath: join(this.stateDir, "steers", `${validId}.jsonl`),
    };
  }

  private lockPathForCwd(canonicalCwd: string): string {
    const hash = createHash("sha256").update(canonicalCwd).digest("hex");
    return join(this.stateDir, "locks", `${hash}.lock`);
  }

  private readLockPayload(lockPath: string): LockPayload | null {
    try {
      const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as Partial<LockPayload>;
      if (
        typeof parsed?.taskId === "string"
        && typeof parsed?.ownerPid === "number"
        && typeof parsed?.cwd === "string"
      ) {
        return {
          taskId: parsed.taskId,
          ownerPid: parsed.ownerPid,
          cwd: parsed.cwd,
          acquiredAt: typeof parsed.acquiredAt === "string" ? parsed.acquiredAt : "",
          ...(typeof parsed.token === "string" && parsed.token ? { token: parsed.token } : {}),
          ...(typeof parsed.ownerSignature === "string" && parsed.ownerSignature
            ? { ownerSignature: parsed.ownerSignature }
            : {}),
        };
      }
      return null;
    } catch {
      return null;
    }
  }

  private createLockExclusive(lockPath: string, payload: unknown): boolean {
    const dir = dirname(lockPath);
    const tmpPath = join(dir, `.lock-${process.pid}-${randomBytes(6).toString("hex")}.tmp`);
    try {
      writeFileSync(tmpPath, `${JSON.stringify(payload)}\n`, { encoding: "utf8", mode: 0o600 });
      chmodSync(tmpPath, 0o600);
      try {
        linkSync(tmpPath, lockPath);
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
        throw err;
      }
    } finally {
      try { unlinkSync(tmpPath); } catch { /* 清理失败忽略 */ }
    }
  }

  private isOwnerAlive(
    pid: number,
    expectedSignature?: string,
    inFlightTaskIds?: ReadonlySet<string>,
    taskId?: string,
  ): boolean {
    if (taskId && (inFlightTaskIds?.has(taskId) ?? false)) return true;
    if (!this.isPidAlive(pid)) return false;
    if (expectedSignature) {
      const actualSignature = this.getProcessSignature(pid);
      if (actualSignature !== null && actualSignature !== expectedSignature) {
        return false;
      }
    }
    return true;
  }

  private tryAcquireReclaimMutex(reclaimPath: string): boolean {
    const ownerSig = this.getProcessSignature(process.pid);
    const reclaimPayload = {
      pid: process.pid,
      acquiredAt: new Date().toISOString(),
      token: randomBytes(8).toString("hex"),
      ...(ownerSig ? { ownerSignature: ownerSig } : {}),
    };
    if (this.createLockExclusive(reclaimPath, reclaimPayload)) {
      return true;
    }
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(reclaimPath);
    } catch {
      return this.createLockExclusive(reclaimPath, reclaimPayload);
    }
    let reclaimOwner: { pid?: unknown; ownerSignature?: unknown } | null = null;
    try {
      reclaimOwner = JSON.parse(readFileSync(reclaimPath, "utf8")) as { pid?: unknown; ownerSignature?: unknown };
    } catch {
      reclaimOwner = null;
    }
    const reclaimPid = typeof reclaimOwner?.pid === "number" ? reclaimOwner.pid : 0;
    const reclaimSig = typeof reclaimOwner?.ownerSignature === "string" ? reclaimOwner.ownerSignature : undefined;
    const reclaimAlive = reclaimPid > 0 && this.isOwnerAlive(reclaimPid, reclaimSig);
    if (!reclaimAlive && Date.now() - st.mtimeMs > RECLAIM_LOCK_GRACE_MS) {
      try { unlinkSync(reclaimPath); } catch { /* 已被并发清理 */ }
      return this.createLockExclusive(reclaimPath, reclaimPayload);
    }
    return false;
  }

  acquireCwdLock(
    canonicalCwd: string,
    owner: CwdLockOwner,
    options: StoreReadOptions = {},
  ): CwdLockResult {
    const validId = validateTaskId(owner.taskId);
    this.ensureDirs();
    const lockPath = this.lockPathForCwd(canonicalCwd);
    const reclaimPath = `${lockPath}.reclaim`;
    const ownerSig = this.getProcessSignature(owner.ownerPid);
    const payload: LockPayload = {
      taskId: validId,
      ownerPid: owner.ownerPid,
      cwd: canonicalCwd,
      acquiredAt: new Date().toISOString(),
      token: randomBytes(12).toString("hex"),
      ...(ownerSig ? { ownerSignature: ownerSig } : {}),
    };

    for (let attempt = 0; attempt < 10; attempt += 1) {
      if (this.createLockExclusive(lockPath, payload)) {
        return { lockPath };
      }

      let lockStat: ReturnType<typeof lstatSync>;
      try {
        lockStat = lstatSync(lockPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw err;
      }

      const existing = this.readLockPayload(lockPath);
      if (existing) {
        if (this.isOwnerAlive(existing.ownerPid, existing.ownerSignature, options.inFlightTaskIds, existing.taskId)) {
          return { conflictTaskId: existing.taskId, ownerPid: existing.ownerPid };
        }
        // 即使原 MCP ownerPid 已死，仍须核查 detached worker 子进程是否仍在运行
        const stale = TASK_ID_RE.test(existing.taskId) ? this.readRawTask(existing.taskId) : null;
        const stalePidSig = stale
          ? (stale.pidSignature ?? (stale.pid === existing.ownerPid ? existing.ownerSignature : undefined))
          : undefined;
        if (stale && stale.status === "running" && stale.pid !== null && this.isOwnerAlive(stale.pid, stalePidSig)) {
          return { conflictTaskId: stale.taskId, ownerPid: stale.pid };
        }
        if (!existing.token && Date.now() - lockStat.mtimeMs <= CORRUPT_LOCK_GRACE_MS) {
          return { conflictTaskId: existing.taskId, ownerPid: existing.ownerPid };
        }
      } else if (Date.now() - lockStat.mtimeMs <= CORRUPT_LOCK_GRACE_MS) {
        // 0 字节/损坏锁在 2s 宽限期内不回收，避免误删外部非原子写半截锁
        return { conflictTaskId: "unknown", ownerPid: 0 };
      }

      if (!this.tryAcquireReclaimMutex(reclaimPath)) {
        sleepSyncMs(20);
        continue;
      }

      try {
        let curStat: ReturnType<typeof lstatSync> | null = null;
        try {
          curStat = lstatSync(lockPath);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        }
        if (curStat) {
          const curPayload = this.readLockPayload(lockPath);
          const sameInode = curStat.ino === lockStat.ino;
          let canUnlink = false;
          let orphanToMark: TaskRecord | null = null;

          if (sameInode && existing && curPayload && curPayload.token === existing.token) {
            const ownerAlive = this.isOwnerAlive(
              curPayload.ownerPid,
              curPayload.ownerSignature,
              options.inFlightTaskIds,
              curPayload.taskId,
            );
            const curStale = TASK_ID_RE.test(curPayload.taskId) ? this.readRawTask(curPayload.taskId) : null;
            const curStalePidSig = curStale
              ? (curStale.pidSignature ?? (curStale.pid === curPayload.ownerPid ? curPayload.ownerSignature : undefined))
              : undefined;
            const childAlive = Boolean(
              curStale
              && curStale.status === "running"
              && curStale.pid !== null
              && this.isOwnerAlive(curStale.pid, curStalePidSig),
            );
            const tokenGraceOk = Boolean(curPayload.token) || Date.now() - curStat.mtimeMs > CORRUPT_LOCK_GRACE_MS;
            if (!ownerAlive && !childAlive && tokenGraceOk) {
              canUnlink = true;
              if (curStale && curStale.status === "running") {
                orphanToMark = curStale;
              }
            }
          } else if (sameInode && !existing && !curPayload && Date.now() - curStat.mtimeMs > CORRUPT_LOCK_GRACE_MS) {
            canUnlink = true;
          }

          if (canUnlink) {
            try { unlinkSync(lockPath); } catch { /* 已被并发清理 */ }
            if (orphanToMark) {
              this.markOrphanFailed(orphanToMark);
            }
          }
        }
      } finally {
        try { unlinkSync(reclaimPath); } catch { /* 清理失败忽略 */ }
      }

      if (this.createLockExclusive(lockPath, payload)) {
        return { lockPath };
      }
      sleepSyncMs(10);
    }

    const contender = this.readLockPayload(lockPath);
    return {
      conflictTaskId: contender?.taskId ?? "unknown",
      ownerPid: contender?.ownerPid ?? 0,
    };
  }

  releaseCwdLock(canonicalCwd: string, taskId: string): void {
    const validId = validateTaskId(taskId);
    const lockPath = this.lockPathForCwd(canonicalCwd);
    const existing = this.readLockPayload(lockPath);
    if (existing && existing.taskId === validId) {
      try { unlinkSync(lockPath); } catch { /* 已被删除 */ }
    }
  }

  save(record: TaskRecord): void {
    const { taskFile } = this.allocateTaskPaths(record.taskId);
    writeAtomicPrivateJson(taskFile, record);
  }

  private readRawTask(taskId: string): TaskRecord | null {
    const validId = validateTaskId(taskId);
    const taskFile = join(this.stateDir, "tasks", `${validId}.json`);
    try {
      const parsed = JSON.parse(readFileSync(taskFile, "utf8")) as TaskRecord;
      if (!parsed || typeof parsed !== "object" || parsed.taskId !== validId) return null;
      if (typeof parsed.eventsPath !== "string" || !parsed.eventsPath) {
        parsed.eventsPath = join(this.stateDir, "logs", `${validId}.events.jsonl`);
      }
      if (typeof parsed.steerPath !== "string" || !parsed.steerPath) {
        // 旧任务记录无 steerPath 字段时按当前状态目录回退兜底
        parsed.steerPath = join(this.stateDir, "steers", `${validId}.jsonl`);
      }
      if (!Array.isArray(parsed.executedCommands)) {
        parsed.executedCommands = [];
      }
      if (parsed.missingSkills !== undefined && !isNonEmptyStringArray(parsed.missingSkills)) {
        // 仅非空才保留：历史记录 / 空数组 / 非法形态一律视为缺省
        delete parsed.missingSkills;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  private markOrphanFailed(record: TaskRecord): TaskRecord {
    const now = new Date().toISOString();
    const updated: TaskRecord = {
      ...record,
      status: "failed",
      pid: null,
      error: "orphan_process",
      updatedAt: now,
    };
    this.save(updated);
    this.releaseCwdLock(record.cwd, record.taskId);
    return updated;
  }

  private reconcileIfNeeded(record: TaskRecord, options: StoreReadOptions): TaskRecord {
    if (record.status !== "running") return record;
    if (options.inFlightTaskIds?.has(record.taskId)) return record;
    if (record.pid !== null && this.isPidAlive(record.pid)) return record;
    // 跨进程 finalize 窗口（例如正跑 git status）期间：worker child 已死，但 cwd 锁仍被活 ownerPid 持有
    const lock = this.readLockPayload(this.lockPathForCwd(record.cwd));
    if (lock && lock.taskId === record.taskId && this.isPidAlive(lock.ownerPid)) {
      return record;
    }
    return this.markOrphanFailed(record);
  }

  load(taskId: string, options: StoreReadOptions = {}): TaskRecord | null {
    const raw = this.readRawTask(taskId);
    if (!raw) return null;
    return this.reconcileIfNeeded(raw, options);
  }

  list(filter: TaskListFilter = {}, options: StoreReadOptions = {}): TaskSummary[] {
    const tasksDir = join(this.stateDir, "tasks");
    let entries: string[];
    try {
      entries = readdirSync(tasksDir).filter((name) => name.endsWith(".json"));
    } catch {
      this.listCache.clear();
      return [];
    }

    const present = new Set(entries);
    for (const cachedFile of this.listCache.keys()) {
      if (!present.has(cachedFile)) this.listCache.delete(cachedFile);
    }

    const records: TaskRecord[] = [];
    for (const file of entries) {
      const taskId = file.slice(0, -5);
      if (!TASK_ID_RE.test(taskId)) continue;
      const taskFile = join(tasksDir, file);
      let st: ReturnType<typeof statSync>;
      try {
        st = statSync(taskFile);
      } catch {
        this.listCache.delete(file);
        continue;
      }

      const cached = this.listCache.get(file);
      let loaded: TaskRecord | null;
      if (
        cached
        && cached.record.status !== "running"
        && cached.ino === st.ino
        && cached.mtimeMs === st.mtimeMs
        && cached.size === st.size
      ) {
        loaded = cached.record;
      } else {
        loaded = this.load(taskId, options);
        if (!loaded) {
          this.listCache.delete(file);
          continue;
        }
        if (loaded.status !== "running") {
          try {
            const afterStat = statSync(taskFile);
            this.listCache.set(file, {
              ino: afterStat.ino,
              mtimeMs: afterStat.mtimeMs,
              size: afterStat.size,
              record: loaded,
            });
          } catch {
            this.listCache.delete(file);
          }
        } else {
          this.listCache.delete(file);
        }
      }

      if (filter.status && loaded.status !== filter.status) continue;
      if (filter.cwd && loaded.cwd !== filter.cwd) continue;
      if (filter.parentSessionId && loaded.parentSessionId !== filter.parentSessionId) continue;
      records.push(loaded);
    }

    records.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const limit = filter.limit ?? 20;
    return records.slice(0, Math.max(0, limit)).map(toSummary);
  }
}
