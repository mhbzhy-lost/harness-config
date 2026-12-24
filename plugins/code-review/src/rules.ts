/**
 * 四层规则解析引擎：按文件解析应投递的审查规则，并聚类为 `RuleGroup`。
 *
 * 规则层（优先级从高到低）：
 * 1. `custom`：调用方显式传入的 `ruleConfigPath`，必须位于 `[repoPath, ...relatedRepos]` 内且为 `.json`；
 * 2. `project`：`<repo>/.code-review/rules.json`（回退 `<repo>/.opencodereview/rule.json`）；
 * 3. `global`：`globalRuleConfigPath ?? CODE_REVIEW_GLOBAL_RULES ?? ~/.config/code-review/rules.json`；
 * 4. `system`：`rules/system_rules.json` + `rules/rule_docs/*.md`（声明顺序即匹配顺序）。
 *
 * 安全边界：`ruleConfigPath` 经 realpath 解析后必须仍落在允许的仓库根内（含软链逃逸检查），
 * 越界即抛安全错误且不读取、不回显文件内容；所有非 system 规则文本都会剥离 ANSI/控制字符并按 `maxLayerChars` 封顶。
 *
 * 系统层对 `.m` / `.h` 歧义后缀用 `sniffLanguageFromContent` 装饰；用户规则层始终优先于嗅探。
 */
import { readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { sniffLanguageFromContent } from "./sniffer.ts";
import type { RuleGroup, RuleSource } from "./types.ts";

/** 待解析规则的目标文件；`contentHead` 供系统层嗅探，`status === "deleted"` 的文件跳过。 */
export interface RuleTargetFile {
  repo: string;
  path: string;
  contentHead?: string;
  status?: string;
}

export interface ResolveRulesOptions {
  repoPath: string;
  relatedRepos?: readonly string[];
  ruleConfigPath?: string;
  globalRuleConfigPath?: string;
  maxTotalRuleChars?: number;
  maxLayerChars?: number;
  maxFilesPerGroup?: number;
}

export interface ResolvedRulesResult {
  ruleGroups: RuleGroup[];
  fileToRuleGroupId: Record<string, string>;
  warnings: string[];
}

export const DEFAULT_MAX_TOTAL_RULE_CHARS = 16000;
export const DEFAULT_MAX_LAYER_CHARS = 16000;
export const DEFAULT_MAX_FILES_PER_GROUP = 50;
const MAX_RULE_FILE_BYTES = 4 * 1024 * 1024;

const RULES_DIR = join(fileURLToPath(new URL("..", import.meta.url)), "rules");
const SYSTEM_RULES_JSON = join(RULES_DIR, "system_rules.json");
const RULE_DOCS_DIR = join(RULES_DIR, "rule_docs");

const SOURCE_PRIORITY: Record<RuleSource, number> = { custom: 0, project: 1, global: 2, system: 3 };

// ---------------------------------------------------------------------------
// Glob 工具
// ---------------------------------------------------------------------------

/** 按顶层逗号切分花括号体（忽略嵌套花括号内的逗号）。 */
function splitTopLevel(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const ch of body) {
    if (ch === "{") depth++;
    else if (ch === "}") depth--;
    if (ch === "," && depth === 0) {
      parts.push(current);
      current = "";
    } else current += ch;
  }
  parts.push(current);
  return parts.every((p) => p.trim() !== "") ? parts : [body];
}

/** 单个模式允许展开出的结果数硬上限：防止 `{a,b}` 串联/嵌套导致指数爆炸挂死 inventory。 */
export const MAX_BRACE_EXPANSIONS = 64;

/** 展开花括号备选（支持嵌套，如 `src.{a,b{c,d}}` 展开为 3 个模式）；无花括号原样返回，结果去重且保持顺序；总数不超过 MAX_BRACE_EXPANSIONS。 */
export function expandBraceGlob(pattern: string): string[] {
  return expandBraceGlobWithin(pattern, { left: MAX_BRACE_EXPANSIONS });
}

function expandBraceGlobWithin(pattern: string, budget: { left: number }): string[] {
  const open = pattern.indexOf("{");
  if (open < 0) {
    budget.left -= 1;
    return budget.left < 0 ? [] : [pattern];
  }
  let depth = 0;
  let close = -1;
  for (let i = open; i < pattern.length; i++) {
    if (pattern[i] === "{") depth++;
    else if (pattern[i] === "}" && --depth === 0) {
      close = i;
      break;
    }
  }
  if (close < 0) {
    budget.left -= 1;
    return budget.left < 0 ? [] : [pattern];
  }
  const head = pattern.slice(0, open);
  const tail = pattern.slice(close + 1);
  const out: string[] = [];
  for (const alt of splitTopLevel(pattern.slice(open + 1, close))) {
    const expanded = expandBraceGlobWithin(`${head}${alt}${tail}`, budget);
    // 子调用已按剩余预算截停：逐项并入后只在备选之间检查预算，避免预算耗尽时把已展开的结果整体丢弃
    for (const item of expanded) if (!out.includes(item)) out.push(item);
    if (budget.left < 0) break;
  }
  return out;
}

const REGEX_META = new RegExp("[.+^${}()|\\[\\]\\\\*?]", "g");

/** 把已展开的 glob 编译为大小写不敏感正则：双星斜杠跨目录（含零层），双星匹配任意，单星仅段内，问号匹配单字符。 */
export function globToRegExp(pattern: string): RegExp {
  const normalized = normalizeRel(pattern);
  let re = "";
  for (let i = 0; i < normalized.length; i++) {
    const c = normalized[i];
    if (c === "*") {
      let j = i + 1;
      while (normalized[j] === "*") j++;
      if (normalized[j] === "/") {
        re += "(?:[^/]+/)*";
        i = j;
      } else if (j === i + 1) {
        re += "[^/]*";
        i = j - 1;
      } else {
        re += "[\\s\\S]*";
        i = j - 1;
      }
    } else if (c === "?") re += "[^/]";
    else re += c.replace(REGEX_META, "\\$&");
  }
  return new RegExp(`^${re}$`, "i");
}

function normalizeRel(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

/** 规则 glob 是否匹配仓库相对路径（先 brace 展开，再大小写不敏感匹配）。 */
export function matchRuleGlob(pattern: string, relPath: string): boolean {
  const target = normalizeRel(relPath);
  return expandBraceGlob(pattern).some((p) => globToRegExp(p).test(target));
}

// ---------------------------------------------------------------------------
// 系统规则库（声明顺序缓存）
// ---------------------------------------------------------------------------

interface SystemRuleEntry {
  pattern: string;
  ruleFile: string;
  matchers: RegExp[];
}

interface SystemRulebook {
  defaultRuleFile: string;
  entries: SystemRuleEntry[];
  docs: ReadonlyMap<string, string>;
}

let systemRulebookCache: SystemRulebook | null = null;

function loadSystemRulebook(): SystemRulebook {
  if (systemRulebookCache) return systemRulebookCache;
  const raw = readFileSync(SYSTEM_RULES_JSON, "utf8");
  const config = JSON.parse(raw) as { default_rule?: string; path_rule_map?: Record<string, string> };
  const docs = new Map<string, string>();
  for (const name of readdirSync(RULE_DOCS_DIR).sort()) {
    if (name.toLowerCase().endsWith(".md")) docs.set(name, readFileSync(join(RULE_DOCS_DIR, name), "utf8"));
  }
  const entries: SystemRuleEntry[] = [];
  // Object.entries 保留字符串键的声明顺序，即 system_rules.json 的书写顺序（如 `**/package.json` 先于 `**/*.{json,...}`）
  for (const [pattern, ruleFile] of Object.entries(config.path_rule_map ?? {})) {
    if (typeof ruleFile !== "string" || !docs.has(ruleFile)) continue;
    entries.push({ pattern, ruleFile, matchers: expandBraceGlob(pattern).map(globToRegExp) });
  }
  const defaultRuleFile = typeof config.default_rule === "string" && docs.has(config.default_rule) ? config.default_rule : "default.md";
  systemRulebookCache = { defaultRuleFile, entries, docs };
  return systemRulebookCache;
}

/** 仅供测试：清空系统规则库与用户层缓存。 */
export function resetRulesCacheForTest(): void {
  systemRulebookCache = null;
  userLayerCache.clear();
}

interface SystemHit {
  pattern: string;
  ruleFile: string;
}

/** 系统层匹配：歧义后缀 `.m` / `.h` 在有 `contentHead` 时先经嗅探装饰；用户规则层始终优先于嗅探。 */
function matchSystemRule(file: RuleTargetFile, book: SystemRulebook): SystemHit {
  if (file.contentHead !== undefined) {
    const lang = sniffLanguageFromContent(file.path, file.contentHead);
    if (lang !== null) {
      const ext = extensionOf(file.path);
      // ObjC 实现文件：上游以 `**/*.mm` 表示 objc 规则，此处按真实后缀 `.m` 投递 objc.md
      if (ext === "m" && lang === "objc") return { pattern: "**/*.m", ruleFile: "objc.md" };
      if (ext === "h") return { pattern: "**/*.h", ruleFile: `${lang}.md` };
    }
  }
  const target = normalizeRel(file.path);
  for (const entry of book.entries) if (entry.matchers.some((re) => re.test(target))) return entry;
  return { pattern: "**", ruleFile: book.defaultRuleFile };
}

function extensionOf(path: string): string {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  return dot < 0 ? "" : base.slice(dot + 1).toLowerCase();
}

// ---------------------------------------------------------------------------
// 用户规则层（custom / project / global）
// ---------------------------------------------------------------------------

interface UserRuleEntry {
  pattern: string;
  text: string;
  mergeSystem: boolean;
}

interface UserRuleLayer {
  source: RuleSource;
  entries: UserRuleEntry[];
}

const userLayerCache = new Map<string, UserRuleEntry[]>();

/** 剥离 ANSI 转义序列（CSI / OSC / 两字符）与除 `\t \n \r` 外的控制字符，并按 `maxLayerChars` 封顶。 */
export function sanitizeRuleText(text: string, maxLayerChars: number): string {
  const cleaned = text
    .replace(/\u001b\[[0-9;?<>=]*[ -/]*[@-~]/g, "")
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b\][^\u0007\u001b]*$/g, "")
    .replace(/\u001b[@-Z\\-_]/g, "")
    // 剥离控制字符（保留 \t \n \r）即需求本身
    // biome-ignore lint/suspicious/noControlCharactersInRegex: 剥离控制字符即需求
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, "");
  return cleaned.length > maxLayerChars ? cleaned.slice(0, maxLayerChars) : cleaned;
}

interface ParsedEntry {
  pattern: string;
  rawText: string;
  mergeSystem: boolean;
}

/**
 * 兼容的用户规则 JSON 形态（任一组合）：
 * - 根字符串：对全部文件生效；
 * - `{ rule | text | instructions: string }`：对全部文件生效；
 * - `{ rules: [ { pattern, rule | text } | string ] }`；
 * - `{ path_rule_map | rules_map: { "<glob>": "<text>" } }`；
 * - 合并开关：`merge_system_rule` 或 `mergeSystemRule`（条目级覆盖根级）。
 */
function parseUserRuleConfig(raw: string): ParsedEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`JSON 解析失败: ${(error as Error).message}`);
  }
  if (typeof parsed === "string") return [{ pattern: "**", rawText: parsed, mergeSystem: false }];
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("根节点必须是对象或字符串");
  const cfg = parsed as Record<string, unknown>;
  const topMerge = readMergeFlag(cfg) ?? false;
  const out: ParsedEntry[] = [];
  const add = (pattern: unknown, text: unknown, merge: unknown) => {
    const body = typeof text === "string" ? text : typeof text === "number" || typeof text === "boolean" ? String(text) : "";
    if (body === "") return;
    const pat = typeof pattern === "string" && pattern.trim() !== "" ? pattern : "**";
    out.push({ pattern: pat, rawText: body, mergeSystem: readMergeFlag(merge) ?? topMerge });
  };
  if (cfg.rules !== undefined) {
    if (!Array.isArray(cfg.rules)) throw new Error("rules 必须是数组");
    for (const item of cfg.rules as unknown[]) {
      if (typeof item === "string") add("**", item, undefined);
      else if (item !== null && typeof item === "object") {
        const obj = item as Record<string, unknown>;
        add(obj.pattern ?? obj.glob ?? obj.path, obj.rule ?? obj.text ?? obj.content, obj);
      }
    }
  }
  for (const key of ["path_rule_map", "rules_map"]) {
    const map = cfg[key];
    if (map !== null && typeof map === "object" && !Array.isArray(map)) {
      for (const [pattern, text] of Object.entries(map as Record<string, unknown>)) add(pattern, text, cfg);
    }
  }
  for (const key of ["rule", "text", "instructions"]) if (typeof cfg[key] === "string") add("**", cfg[key], cfg);
  return out;
}

function readMergeFlag(obj: unknown): boolean | undefined {
  if (obj === null || typeof obj !== "object") return undefined;
  for (const key of ["merge_system_rule", "mergeSystemRule"]) {
    const v = (obj as Record<string, unknown>)[key];
    if (typeof v === "boolean") return v;
    if (v === "true" || v === 1) return true;
    if (v === "false" || v === 0) return false;
  }
  return undefined;
}

/** 解析 realpath 后必须位于允许的仓库根之一，否则抛含"越界"的 Error（不读取、不回显目标内容）。 */
export function assertPathWithinAllowedRoots(target: string, roots: readonly string[]): string {
  let real: string;
  try {
    real = realpathSync(target);
  } catch (error) {
    throw new Error(`ruleConfigPath 不存在或无法访问: ${basename(target)}（${(error as NodeJS.ErrnoException).code ?? "error"}）`);
  }
  for (const root of roots) {
    let realRoot: string;
    try {
      realRoot = realpathSync(resolve(root));
    } catch {
      continue;
    }
    const rel = relative(realRoot, real);
    if (rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`))) return real;
  }
  throw new Error("ruleConfigPath 越界：必须位于当前仓库或 relatedRepos 目录内（安全边界校验失败）");
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function parseLayerFile(realPath: string, maxLayerChars: number): UserRuleEntry[] {
  const cacheKey = `${maxLayerChars}\u0000${realPath}\u0000${statSync(realPath).mtimeMs}`;
  const cached = userLayerCache.get(cacheKey);
  if (cached) return cached;
  if (statSync(realPath).size > MAX_RULE_FILE_BYTES) throw new Error(`规则文件超过 ${MAX_RULE_FILE_BYTES} 字节上限`);
  const entries = parseUserRuleConfig(readFileSync(realPath, "utf8")).map((e) => ({
    pattern: e.pattern,
    text: sanitizeRuleText(e.rawText, maxLayerChars),
    mergeSystem: e.mergeSystem,
  }));
  userLayerCache.set(cacheKey, entries);
  return entries;
}

function loadCustomLayer(opts: ResolveRulesOptions, maxLayerChars: number): UserRuleLayer | null {
  if (opts.ruleConfigPath === undefined) return null;
  const p = opts.ruleConfigPath;
  if (typeof p !== "string" || p.trim() === "") throw new Error("ruleConfigPath 不能为空");
  if (extname(p).toLowerCase() !== ".json") throw new Error(`ruleConfigPath 必须是 .json 文件: ${basename(p)}`);
  const roots = [opts.repoPath, ...(opts.relatedRepos ?? [])];
  const abs = isAbsolute(p) ? resolve(p) : resolve(opts.repoPath, p);
  // 先校验边界再读文件：越界路径无论是否存在都不读取
  const real = assertPathWithinAllowedRoots(abs, roots);
  return { source: "custom", entries: parseLayerFile(real, maxLayerChars) };
}

function projectRuleCandidates(repo: string): string[] {
  return [join(repo, ".code-review", "rules.json"), join(repo, ".opencodereview", "rule.json")];
}

function globalRulePath(opts: ResolveRulesOptions): string {
  return opts.globalRuleConfigPath ?? process.env.CODE_REVIEW_GLOBAL_RULES ?? join(homedir(), ".config", "code-review", "rules.json");
}

function loadOptionalLayer(
  source: RuleSource,
  candidates: readonly string[],
  maxLayerChars: number,
  warnings: string[],
  allowedRoots?: readonly string[],
): UserRuleLayer | null {
  for (const candidate of candidates) {
    if (!isFile(candidate)) continue;
    // project 层候选来自仓库内约定位置：读取前必须确认解析软链后仍在仓库边界内，越界一律拒绝并告警
    if (allowedRoots !== undefined) {
      try {
        assertPathWithinAllowedRoots(candidate, allowedRoots);
      } catch (error) {
        warnings.push(`${source} 规则 ${basename(candidate)} 越界，已拒绝读取并忽略该文件: ${(error as Error).message}`);
        continue;
      }
    }
    try {
      return { source, entries: parseLayerFile(realpathSync(candidate), maxLayerChars) };
    } catch (error) {
      warnings.push(`${source} 规则 ${basename(candidate)} 无法解析，已忽略该层: ${(error as Error).message}`);
      return null;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// 主入口
// ---------------------------------------------------------------------------

interface ResolvedFile {
  source: RuleSource;
  pattern: string;
  text: string;
  ruleFile?: string;
  path: string;
}

function mergeText(user: string, system: string): string {
  if (system === "") return user;
  return user === "" ? system : `${user}\n\n---\n\n${system}`;
}

function resolveOne(file: RuleTargetFile, layers: readonly (UserRuleLayer | null)[], book: SystemRulebook): ResolvedFile {
  for (const layer of layers) {
    if (layer === null) continue;
    for (const entry of layer.entries) {
      if (!matchRuleGlob(entry.pattern, file.path)) continue;
      if (!entry.mergeSystem) return { source: layer.source, pattern: entry.pattern, text: entry.text, path: file.path };
      const sys = matchSystemRule(file, book);
      return { source: layer.source, pattern: entry.pattern, text: mergeText(entry.text, book.docs.get(sys.ruleFile) ?? ""), ruleFile: sys.ruleFile, path: file.path };
    }
  }
  const sys = matchSystemRule(file, book);
  return { source: "system", pattern: sys.pattern, text: book.docs.get(sys.ruleFile) ?? "", ruleFile: sys.ruleFile, path: file.path };
}

export function resolveRulesForFiles(files: readonly RuleTargetFile[], opts: ResolveRulesOptions): ResolvedRulesResult {
  const warnings: string[] = [];
  const maxLayerChars = opts.maxLayerChars ?? DEFAULT_MAX_LAYER_CHARS;
  const maxTotal = opts.maxTotalRuleChars ?? DEFAULT_MAX_TOTAL_RULE_CHARS;
  const maxFiles = opts.maxFilesPerGroup ?? DEFAULT_MAX_FILES_PER_GROUP;

  const book = loadSystemRulebook();
  const layers: (UserRuleLayer | null)[] = [
    loadCustomLayer(opts, maxLayerChars),
    loadOptionalLayer("project", projectRuleCandidates(opts.repoPath), maxLayerChars, warnings, [opts.repoPath, ...(opts.relatedRepos ?? [])]),
    loadOptionalLayer("global", [globalRulePath(opts)], maxLayerChars, warnings),
  ];

  // 按 (source, pattern, text) 聚类；同仓同路径去重，保持首次出现顺序
  const drafts = new Map<string, { source: RuleSource; pattern: string; text: string; ruleFile?: string; files: string[] }>();
  const seen = new Set<string>();
  for (const file of files) {
    if (file.status === "deleted") continue;
    const key = `${file.repo}\u0000${normalizeRel(file.path)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const r = resolveOne(file, layers, book);
    const groupKey = `${r.source}\u0000${r.pattern}\u0000${r.text}`;
    let d = drafts.get(groupKey);
    if (d === undefined) {
      d = { source: r.source, pattern: r.pattern, text: r.text, ruleFile: r.ruleFile, files: [] };
      drafts.set(groupKey, d);
    }
    d.files.push(r.path);
  }

  const ordered = [...drafts.values()].map((d) => ({ ...d, files: [...d.files].sort(compareText) }));
  ordered.sort(
    (a, b) =>
      b.files.length - a.files.length ||
      SOURCE_PRIORITY[a.source] - SOURCE_PRIORITY[b.source] ||
      compareText(a.pattern, b.pattern) ||
      compareText(a.files[0] ?? "", b.files[0] ?? ""),
  );

  const ruleGroups: RuleGroup[] = [];
  const fileToRuleGroupId: Record<string, string> = {};
  let used = 0;
  const draftsById = new Map<string, (typeof ordered)[number]>();
  ordered.forEach((d, index) => {
    draftsById.set(`rule-${index + 1}`, d);
  });
  // 预算分配顺序：sourcePriority ASC（custom > project > global > system）优先保留用户规则，同层内 fileCount DESC、id ASC；
  // 预算耗尽或放不下的组被截断
  const budgetOrder = [...draftsById.entries()].sort(
    ([idA, a], [idB, b]) => SOURCE_PRIORITY[a.source] - SOURCE_PRIORITY[b.source] || b.files.length - a.files.length || idA.localeCompare(idB, "en"),
  );
  const resolvedById = new Map<string, RuleGroup>();
  for (const [id, d] of budgetOrder) {
    const originalChars = d.text.length;
    let text = d.text;
    let truncated = false;
    if (used >= maxTotal || used + originalChars > maxTotal) {
      text = text.slice(0, Math.max(0, maxTotal - used));
      truncated = originalChars > 0;
    }
    used += text.length;
    resolvedById.set(id, {
      id,
      source: d.source,
      pattern: d.pattern,
      ...(d.ruleFile !== undefined ? { ruleFile: d.ruleFile } : {}),
      text,
      files: d.files.slice(0, maxFiles),
      fileCount: d.files.length,
      charCount: text.length,
      ...(truncated ? { truncated: true, originalChars } : {}),
    });
  }
  // 输出仍按 fileCount DESC → sourcePriority ASC → pattern ASC 的展示顺序
  for (const [id, d] of draftsById) {
    ruleGroups.push(resolvedById.get(id)!);
    for (const f of d.files) fileToRuleGroupId[f] = id;
  }
  return { ruleGroups, fileToRuleGroupId, warnings };
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
