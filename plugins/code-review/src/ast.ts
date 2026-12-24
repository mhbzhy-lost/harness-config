/**
 * `plugins/code-review/src/ast.ts` — web-tree-sitter WASM AST 引擎与分级降级（Task 2）。
 *
 * 职责：
 * - `detectLanguage`：按扩展名与常见无扩展名文件名（Makefile / Dockerfile 等）识别已开启的编程语言，未识别返回 null；
 * - `getAstRuntimeStatus`：探测 WASM 运行时（web-tree-sitter + tree-sitter-wasm）是否可用；
 * - `extractSymbols`：解析源码，产出带签名 / 导出性 / 函数体哈希的符号表（文档顺序）；
 * - `analyzeChangedSymbols`：对比新旧符号表，得到 added / deleted / modified 与 signatureChanged；
 * - `expandHunksToAstRanges`：把 diff hunk 扩展到最小完整外层语法单元（函数 / 方法 / 类型成员语句），合并重叠并按上限裁剪；
 * - `filterReferencesWithAst`：剔除注释 / 字符串字面量中的符号命中，保留真实代码引用并附带上下文片段；
 * - 单文件组件（`.vue` / `.svelte` / `.astro`）：外层按各自 SFC 语法解析，`<script>` 块与 Astro frontmatter 的 `raw_text`
 *   再按 `lang` 属性（默认 javascript，frontmatter 默认 typescript）用 TS / JS 语法子解析，行号按 `raw_text` 起始行回映。
 *
 * 分级降级（Spec Section 2）：
 * - `missing_runtime`：`web-tree-sitter` / `tree-sitter-wasm` 未安装或语法文件缺失（MODULE_NOT_FOUND / ERR_MODULE_NOT_FOUND / ENOENT）；
 * - `unsupported_language`：`detectLanguage(filePath) === null`，或语法在 `RUNTIME_INCOMPATIBLE_LANGUAGES` 中（不附带 setupHint）；
 * - `load_error`：wasm 损坏、ABI 不兼容等加载阶段失败（`detail` 脱敏记录错误信息，附 setup.sh --force 提示）；
 * - `traversal_error`：语法已加载，但 `parser.parse` / 树遍历 / 规则执行阶段抛错（插件缺陷或语法运行时不兼容；不附 setupHint，重装依赖无济于事）。
 * 降级后所有接口仍可调用：符号与变更列表为空，区间扩展退化为文本行号，引用过滤全部保留。
 *
 * 约束：
 * - 仅使用 Node >= 22.18.0 可直接剥离的 erasable TypeScript 语法；
 * - `web-tree-sitter` 只在异步 loader 内经 `createRequire(import.meta.url)` 懒加载，绝不在顶层静态导入，
 *   保证模块在没有 node_modules 的机器上仍可导入并进入 `missing_runtime` 降级；
 * - 初始化后的 Parser 与各语言 Language 对象按运行时实例缓存；失败不缓存，修复依赖后下次调用自动恢复。
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, extname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type {
  AstMode,
  AstRuntimeStatus,
  ChangedSymbolInfo,
  CoordinateSpace,
  DiffHunk,
  ExpandedRange,
  FallbackReason,
  SymbolInfo,
  SymbolKind,
} from "./types.ts";
import { isAmbiguousExtension, sniffLanguageFromContent } from "./sniffer.ts";
import { DEFAULT_CONTEXT_LINES, DEFAULT_MAX_LINES_PER_HUNK, setupHintFor } from "./types.ts";

// ---------------------------------------------------------------------------
// web-tree-sitter 公开 API 的最小结构化子集（避免对其 .d.ts 的类型依赖）
// ---------------------------------------------------------------------------

interface TsPoint {
  row: number;
  column: number;
}

interface TsNode {
  readonly id: number;
  readonly type: string;
  readonly isNamed: boolean;
  readonly isMissing: boolean;
  readonly isError: boolean;
  readonly hasError: boolean;
  readonly text: string;
  readonly startPosition: TsPoint;
  readonly endPosition: TsPoint;
  /** 源码字符串中的 UTF-16 索引（web-tree-sitter 以 UTF-16 编码喰入解析器，与 JS 字符串下标一致）。 */
  readonly startIndex: number;
  readonly endIndex: number;
  readonly parent: TsNode | null;
  readonly children: TsNode[];
  readonly namedChildren: TsNode[];
  readonly childCount: number;
  readonly lastNamedChild: TsNode | null;
  child(index: number): TsNode | null;
  fieldNameForChild(index: number): string | null;
  childForFieldName(fieldName: string): TsNode | null;
  descendantsOfType(types: string | string[], startPosition?: TsPoint, endPosition?: TsPoint): TsNode[];
  descendantForIndex(startIndex: number, endIndex?: number): TsNode;
}

interface TsTree {
  readonly rootNode: TsNode;
  delete(): void;
}

interface TsLanguage {
  readonly abiVersion: number;
}

interface TsParser {
  parse(input: string): TsTree;
  setLanguage(language: TsLanguage): void;
  delete(): void;
}

interface LanguageLoader {
  load(input: string | Uint8Array): Promise<TsLanguage>;
}

/** web-tree-sitter 运行时对外形态：>= 0.25 为具名导出 `Parser` 类与 `Language` 类；旧版（<= 0.24）`Language` 挂在模块对象上。 */
interface TsParserModule {
  init(moduleOptions?: object): Promise<void>;
  /** 旧版模块形态下的 Language 工厂；新版为独立的具名导出（见 `WasmRuntime.Language`）。 */
  Language?: LanguageLoader;
  new (): TsParser;
}

/** 已初始化的 WASM 运行时：Parser 模块 + 语法 wasm 目录。 */
export interface WasmRuntime {
  /** 已完成 `init()` 的 web-tree-sitter Parser 模块（>= 0.25 为 `Parser` 类）。 */
  Parser: TsParserModule;
  /** web-tree-sitter >= 0.25 的具名导出 `Language`；缺失时回退 `Parser.Language`。 */
  Language?: LanguageLoader;
  /** tree-sitter-wasm 的 `out/` 目录（内含 `<lang>/tree-sitter-<lang>.wasm`；兼容平铺的 `tree-sitter-<lang>.wasm`）。 */
  wasmsDir: string;
}

/** 可注入的运行时 loader；缺失依赖时应抛出带 `code: "MODULE_NOT_FOUND"` 的错误以进入 missing_runtime 降级。 */
export type WasmRuntimeLoader = () => Promise<WasmRuntime>;

export interface AstRuntimeOptions {
  runtimeLoader?: WasmRuntimeLoader;
}

export interface ExpandHunksOptions extends AstRuntimeOptions {
  /** 单块行数上限，默认 DEFAULT_MAX_LINES_PER_HUNK；超出时以 hunk 为中心裁剪并标注 truncated。 */
  maxLinesPerHunk?: number;
}

export interface FilterReferencesOptions extends AstRuntimeOptions {
  /** 片段上下文行数，默认 DEFAULT_CONTEXT_LINES。 */
  contextLines?: number;
}

export interface ExtractSymbolsResult {
  astMode: AstMode;
  fallbackReason?: FallbackReason;
  setupHint?: string;
  symbols: SymbolInfo[];
}

export interface ChangedSymbolsResult {
  astMode: AstMode;
  fallbackReason?: FallbackReason;
  changedSymbols: ChangedSymbolInfo[];
}

export interface ExpandedRangesResult {
  astMode: AstMode;
  fallbackReason?: FallbackReason;
  ranges: ExpandedRange[];
}

export interface ReferenceMatch {
  line: number;
  enclosingSymbol?: string;
  snippet: string;
}

export interface FilterReferencesResult {
  astMode: AstMode;
  fallbackReason?: FallbackReason;
  matches: ReferenceMatch[];
  filteredOutCount: number;
}

// ---------------------------------------------------------------------------
// 语言识别
// ---------------------------------------------------------------------------

/** 扩展名 → tree-sitter-wasm 语法名。描述性 / 数据 / 纯配置语言（html / css / xml / json / yaml / toml / ini / markdown 等）不开启。 */
export const LANGUAGE_BY_EXTENSION: Readonly<Record<string, string>> = Object.freeze({
  // TypeScript / JavaScript
  ts: "typescript",
  ets: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "tsx",
  jsx: "tsx",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  // 移动端 & 系统语言
  kt: "kotlin",
  kts: "kotlin",
  swift: "swift",
  m: "objc",
  mm: "objc",
  cs: "c_sharp",
  rs: "rust",
  c: "c",
  h: "c",
  cc: "cpp",
  cpp: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  hh: "cpp",
  hxx: "cpp",
  inl: "cpp",
  ipp: "cpp",
  tpp: "cpp",
  java: "java",
  go: "go",
  // 后端 & 脚本
  py: "python",
  pyi: "python",
  pyw: "python",
  rb: "ruby",
  rake: "ruby",
  podspec: "ruby",
  gemspec: "ruby",
  php: "php",
  phtml: "php",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  dart: "dart",
  scala: "scala",
  sc: "scala",
  // 移动端 / 跨端 / 图形
  groovy: "groovy",
  gradle: "groovy",
  gvy: "groovy",
  gy: "groovy",
  gsh: "groovy",
  cu: "cuda",
  cuh: "cuda",
  glsl: "glsl",
  vert: "glsl",
  frag: "glsl",
  comp: "glsl",
  geom: "glsl",
  tesc: "glsl",
  tese: "glsl",
  qml: "qmljs",
  gd: "gdscript",
  gdshader: "gdshader",
  ino: "arduino",
  // 前端 SFC / 函数式前端
  vue: "vue",
  svelte: "svelte",
  astro: "astro",
  res: "rescript",
  resi: "rescript",
  elm: "elm",
  templ: "templ",
  graphql: "graphql",
  gql: "graphql",
  // 系统 scripting / 函数式
  lua: "lua",
  zig: "zig",
  ex: "elixir",
  exs: "elixir",
  erl: "erlang",
  hrl: "erlang",
  hs: "haskell",
  clj: "clojure",
  cljs: "clojure",
  cljc: "clojure",
  ml: "ocaml",
  mli: "ocaml_interface",
  sol: "solidity",
  ps1: "powershell",
  psm1: "powershell",
  psd1: "powershell",
  pl: "perl",
  pm: "perl",
  r: "r",
  jl: "julia",
  nim: "nim",
  nims: "nim",
  d: "d",
  gleam: "gleam",
  f: "fortran",
  for: "fortran",
  f90: "fortran",
  f95: "fortran",
  f03: "fortran",
  f08: "fortran",
  adb: "ada",
  ads: "ada",
  s: "asm",
  asm: "asm",
  el: "elisp",
  lisp: "commonlisp",
  lsp: "commonlisp",
  scm: "scheme",
  ss: "scheme",
  rkt: "racket",
  vim: "vim",
  nix: "nix",
  // 数据定义 & 基础设施 DSL（均为命令式 / 声明式编程语言，非纯数据格式）
  sql: "sql",
  proto: "proto",
  prisma: "prisma",
  tf: "terraform",
  tfvars: "terraform",
  hcl: "hcl",
  cmake: "cmake",
  mk: "make",
  dockerfile: "dockerfile",
  just: "just",
});

/**
 * 无扩展名文件名 → 语法名（常见构建 / 部署脚本与 Ruby DSL）。扩展名未命中时才查此表；
 * `Makefile` / `Dockerfile` 另支持 `Makefile.xxx` / `Dockerfile.xxx` 变体（见 `BASENAME_LANGUAGE_PATTERNS`）。
 */
export const LANGUAGE_BY_BASENAME: Readonly<Record<string, string>> = Object.freeze({
  Makefile: "make",
  makefile: "make",
  GNUmakefile: "make",
  Dockerfile: "dockerfile",
  "CMakeLists.txt": "cmake",
  Justfile: "just",
  justfile: "just",
  Podfile: "ruby",
  Gemfile: "ruby",
  Rakefile: "ruby",
  Brewfile: "ruby",
  Guardfile: "ruby",
  Vagrantfile: "ruby",
  Fastfile: "ruby",
  Appfile: "ruby",
  Pluginfile: "ruby",
  Snapfile: "ruby",
  Jenkinsfile: "groovy",
  SConstruct: "python",
  Snakefile: "python",
  PKGBUILD: "bash",
});

/** 无扩展名文件名的前缀变体匹配（按序，不区分大小写）。 */
const BASENAME_LANGUAGE_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = Object.freeze([
  [/^Dockerfile(?:$|[.-])/i, "dockerfile"],
  [/^(?:GNUmakefile|Makefile|makefile)(?:$|[.-])/i, "make"],
]);

/** `LANGUAGE_BY_BASENAME` 的小写键视图：`Makefile` / `makefile` / `DOCKERFILE` 等大小写变体同样识别。 */
const LANGUAGE_BY_BASENAME_LOWER: ReadonlyMap<string, string> = new Map(
  Object.entries(LANGUAGE_BY_BASENAME).map(([basename, language]) => [basename.toLowerCase(), language] as const),
);

/**
 * 识别文件语言；不支持的语言返回 null（对应 `unsupported_language` 降级）。
 * 传入 `contentHead` 时，对歧义后缀（`.m` / `.h`）按内容消歧：MATLAB `.m` 返回 null，`.h` 按内容分为 c / cpp / objc。
 */
export function detectLanguage(filePath: string, contentHead?: string): string | null {
  const normalized = filePath.replace(/\\/g, "/");
  const base = normalized.slice(normalized.lastIndexOf("/") + 1);
  const extension = extname(base).slice(1).toLowerCase();
  const byExtension = extension ? LANGUAGE_BY_EXTENSION[extension] : undefined;
  if (byExtension) {
    if (contentHead === undefined || !isAmbiguousExtension(filePath)) return byExtension;
    const sniffed = sniffLanguageFromContent(filePath, contentHead);
    return sniffed === "matlab" ? null : sniffed;
  }
  const byBase = LANGUAGE_BY_BASENAME_LOWER.get(base.toLowerCase());
  if (byBase) return byBase;
  const pattern = BASENAME_LANGUAGE_PATTERNS.find(([regexp]) => regexp.test(base));
  return pattern ? pattern[1] : null;
}

// ---------------------------------------------------------------------------
// 运行时懒加载、缓存与降级分类
// ---------------------------------------------------------------------------

let defaultRuntimePromise: Promise<WasmRuntime> | undefined;

const MODULE_MISSING_CODES = new Set(["MODULE_NOT_FOUND", "ERR_MODULE_NOT_FOUND", "ENOENT"]);

function errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

/** 脱敏后的单行错误摘要：去掉绝对路径，限制长度。 */
function summarizeError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const firstLine = raw.split("\n", 1)[0] ?? "";
  return firstLine
    .replace(/(?:[A-Za-z]:)?\/[^\s'")]+/g, "<path>")
    .trim()
    .slice(0, 200);
}

function fallbackStatus(reason: FallbackReason, error?: unknown): AstRuntimeStatus {
  const setupHint = setupHintFor(reason);
  return {
    astMode: "fallback",
    fallbackReason: reason,
    ...(setupHint !== undefined ? { setupHint } : {}),
    ...(reason === "load_error" && error !== undefined ? { detail: summarizeError(error) } : {}),
  };
}

/** 把 loader / 语法加载阶段的异常映射为降级状态。 */
function classifyLoadFailure(error: unknown): AstRuntimeStatus {
  const reason: FallbackReason = MODULE_MISSING_CODES.has(errorCode(error) ?? "") ? "missing_runtime" : "load_error";
  return fallbackStatus(reason, error);
}

/** 语法绑定（`Parser.setLanguage`）失败：如语法 ABI 高于运行时支持范围；属于加载阶段，不是遍历阶段异常。 */
class LanguageBindError extends Error {
  constructor(cause: unknown) {
    super(`Parser.setLanguage 失败: ${summarizeError(cause)}`, { cause });
  }
}

/** 单文件组件 `<script>` 子解析所需的语法加载失败：沿用外层已归类的加载阶段状态（missing_runtime / load_error），不是遍历异常。 */
class EmbeddedLanguageError extends Error {
  readonly status: AstRuntimeStatus;

  constructor(status: AstRuntimeStatus) {
    super(`嵌入脚本语法加载失败: ${status.fallbackReason ?? "unknown"}`);
    this.status = status;
  }
}

/**
 * 树遍历阶段异常：运行时与语法均已成功加载，异常来自 `parser.parse`、树遍历或规则代码本身（如语法 wasm 与锁版运行时不兼容、
 * 插件规则缺陷）。按 traversal_error 降级且不附 setupHint，避免误导用户重装依赖。
 */
function traversalFailure(error: unknown): AstRuntimeStatus {
  return {
    astMode: "fallback",
    fallbackReason: "traversal_error",
    detail: `AST 解析 / 遍历阶段异常（运行时与语法已加载，无需重装依赖）：${summarizeError(error)}`,
  };
}

/** 解析阶段的异常归类：语法绑定 / 嵌入脚本语法加载失败仍按加载阶段（missing_runtime / load_error）处理，其余为遍历阶段异常。 */
function classifyParseFailure(error: unknown): AstRuntimeStatus {
  if (error instanceof EmbeddedLanguageError) return error.status;
  return error instanceof LanguageBindError ? classifyLoadFailure(error.cause) : traversalFailure(error);
}

/**
 * 锁版运行时（web-tree-sitter@0.27.3 + tree-sitter-wasm@2.0.5）已知无法解析的语法，命中者按 unsupported_language 显式降级。
 *
 * 历史：tree-sitter-wasms@0.1.13 的 tree-sitter-bash.wasm（ABI 15）在 web-tree-sitter@0.24.2 下解析 `[[ "$X" == 0 ]]` 等脚本语法时，
 * 外部扫描器调用运行时未导出的 env 符号（isalpha / __assert_fail），惰性桩抛 `resolved is not a function`，bash 曾列入本表；
 * tree-sitter-wasm@2.0.5 的 bash 文法已可在 web-tree-sitter@0.27.3 下正常解析，故当前为空集。保留导出以兼容既有调用方；
 * 升级锁版依赖后若再发现同类不兼容，把语法名加入即可恢复降级（文本行号兜底，不报假 load_error）。
 */
export const RUNTIME_INCOMPATIBLE_LANGUAGES: ReadonlySet<string> = new Set();

function incompatibleGrammarStatus(language: string): AstRuntimeStatus {
  return {
    astMode: "fallback",
    fallbackReason: "unsupported_language",
    detail: `tree-sitter-${language}.wasm 与锁版 web-tree-sitter 运行时不兼容，按不支持语言降级（文本行号兜底，无需重装依赖）`,
  };
}

/**
 * 定位 tree-sitter-wasm 的 package.json 并校验包名，返回其绝对路径。
 * 该包的 exports 把 `"./*"` 映射到 `./out/*`，`tree-sitter-wasm/package.json` 无法直接 resolve，
 * 故先定位包入口（index.js），再读取同目录的 package.json；包入口缺失以 MODULE_NOT_FOUND 失败 → missing_runtime。
 */
function resolveWasmPackageJson(require: (specifier: string) => unknown): string {
  const entry = require.resolve("tree-sitter-wasm") as string;
  const manifestPath = join(dirname(entry), "package.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { name?: string };
  if (manifest.name !== "tree-sitter-wasm") {
    throw new Error(`tree-sitter-wasm 包入口异常：${manifestPath} 的 name 为 ${JSON.stringify(manifest.name ?? null)}`);
  }
  return manifestPath;
}

/**
 * 默认 loader：经 `createRequire(import.meta.url)` 懒加载锁版依赖。
 * 只缓存成功结果；失败后清空缓存，用户执行 scripts/setup.sh 修复后下次调用自动恢复。
 */
export function loadDefaultWasmRuntime(): Promise<WasmRuntime> {
  if (!defaultRuntimePromise) {
    const attempt = (async (): Promise<WasmRuntime> => {
      const require = createRequire(import.meta.url);
      // 两个 require 都会以 MODULE_NOT_FOUND 失败 → missing_runtime
      const module = require("web-tree-sitter") as TsParserModule & { Parser?: TsParserModule; Language?: LanguageLoader };
      // web-tree-sitter >= 0.25 的 CJS 入口导出命名空间 `{ Parser, Language, ... }`；<= 0.24 直接导出带 init / Language 的 Parser 构造器
      const Parser = module.Parser ?? module;
      const wasmsDir = join(dirname(resolveWasmPackageJson(require)), "out");
      await Parser.init();
      // `Language` 在 >= 0.25 是与 `Parser` 并列的具名导出；旧版挂在 Parser 模块对象上
      const Language = module.Language ?? Parser.Language;
      if (!Language || typeof Language.load !== "function") {
        throw new Error("web-tree-sitter 运行时缺少 Language.load（需要 >= 0.25 的具名导出 Language，或旧版的 Parser.Language）");
      }
      return { Parser, Language, wasmsDir };
    })();
    attempt.catch(() => {
      if (defaultRuntimePromise === attempt) defaultRuntimePromise = undefined;
    });
    defaultRuntimePromise = attempt;
  }
  return defaultRuntimePromise;
}

type ResolvedRuntime = { ok: true; runtime: WasmRuntime } | { ok: false; status: AstRuntimeStatus };

async function resolveRuntime(loader: WasmRuntimeLoader): Promise<ResolvedRuntime> {
  try {
    return { ok: true, runtime: await loader() };
  } catch (error) {
    return { ok: false, status: classifyLoadFailure(error) };
  }
}

/** 语言对象缓存：按运行时实例隔离，只缓存成功加载。 */
const languageCache = new WeakMap<WasmRuntime, Map<string, Promise<TsLanguage>>>();

/** 语言加载器：优先运行时的具名导出 `Language`，回退旧版 / 自定义 loader 的 `Parser.Language`。 */
function languageLoaderOf(runtime: WasmRuntime): LanguageLoader {
  const loader = runtime.Language ?? runtime.Parser?.Language;
  if (!loader || typeof loader.load !== "function") {
    throw new Error("web-tree-sitter 运行时缺少 Language.load（需要 >= 0.25 的具名导出 Language，或旧版的 Parser.Language）");
  }
  return loader;
}

/** 语法 wasm 候选路径：tree-sitter-wasm@2.x 的 `out/<lang>/tree-sitter-<lang>.wasm` 优先，兼容平铺的 `out/tree-sitter-<lang>.wasm`。 */
function grammarFileCandidates(runtime: WasmRuntime, language: string): string[] {
  const fileName = `tree-sitter-${language}.wasm`;
  return [join(runtime.wasmsDir, language, fileName), join(runtime.wasmsDir, fileName)];
}

/** 实际存在的语法 wasm 路径（候选均不存在时返回首选候选）。 */
export function grammarFilePath(runtime: WasmRuntime, language: string): string {
  const candidates = grammarFileCandidates(runtime, language);
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0];
}

/** 读取语法 wasm 字节：候选全部缺失（ENOENT）时抛出最后一个错误，由调用方按 missing_runtime 降级。 */
function readGrammarBytes(runtime: WasmRuntime, language: string): Buffer {
  const candidates = grammarFileCandidates(runtime, language);
  let failure: unknown;
  for (const candidate of candidates) {
    try {
      return readFileSync(candidate);
    } catch (error) {
      failure = error;
      if (errorCode(error) !== "ENOENT") break;
    }
  }
  throw failure;
}

async function loadLanguage(runtime: WasmRuntime, language: string): Promise<TsLanguage> {
  let cache = languageCache.get(runtime);
  if (!cache) {
    cache = new Map();
    languageCache.set(runtime, cache);
  }
  const cached = cache.get(language);
  if (cached) return cached;
  const pending = (async () => {
    // 语法文件缺失视为运行时不完整（missing_runtime）；内容损坏 / ABI 不兼容则由 load 抛错 → load_error
    const bytes = readGrammarBytes(runtime, language);
    return await languageLoaderOf(runtime).load(bytes);
  })();
  cache.set(language, pending);
  pending.catch(() => {
    cache?.delete(language);
  });
  return pending;
}

// ---------------------------------------------------------------------------
// 符号规则表
// ---------------------------------------------------------------------------

type NodeSelector = (node: TsNode) => TsNode | null;

interface SymbolContext {
  /** 符号节点（被 export / decorator / template 包裹且仅含该声明时，已提升为包裹节点，范围覆盖修饰行）。 */
  node: TsNode;
  /** 实际命中规则的声明节点（未提升）。 */
  declaration: TsNode;
  name: string;
  /** 外层作用域名（命名空间 / 类型 / impl 等），由外到内。 */
  scope: string[];
  /** 最近的外层类型容器规则类型（决定 function → method 与导出继承）。 */
  containerType: string | undefined;
  /** 最近的外层已输出类型容器的 exported；顶层或仅作用域容器为 undefined。 */
  containerExported: boolean | undefined;
  /** 被 `export` / `export default` 包裹。 */
  wrapperExport: boolean;
  filePath: string;
  isHeader: boolean;
}

interface ResolvedItem {
  name: string;
  /** 函数体 / 类型主体；签名取声明起点到它的起点，结构哈希时剔除嵌套函数体。 */
  body: TsNode | null;
  /** 常量值 / 类型别名右侧；签名取声明起点到它的起点，它本身参与 bodyHash。 */
  value: TsNode | null;
  /** 无 body / value 时签名截止到它的起点（如 ObjC 类声明后的首个成员）。 */
  headerStop?: TsNode | null;
  /** 显式的签名终点下标（优先于 body / value / headerStop 推导；如 PowerShell `function Name param(...)` 截止到 param 块末尾）。 */
  headerEnd?: number;
  /** 签名起点提前到该节点：Elm / Haskell 等前置的独立类型标注节点。 */
  headerStart?: TsNode | null;
  /** 没有单一 body 节点的容器（ObjC @implementation）的哈希字节区间。 */
  hashRange?: [number, number];
}

interface SymbolRule {
  /** 命名节点类型。 */
  type: string;
  /** 固定 kind；"function" 表示按上下文解析为 function / method；仅作用域的规则无需指定。 */
  kind?: SymbolKind | "function";
  /** 名字与值 / 体的解析；返回 null 或空数组表示该节点不是符号（如匿名类、解构声明）。 */
  items?: (node: TsNode, ctx: SymbolContext) => ResolvedItem[] | null;
  /** 类型容器：子符号限定名以它为前缀，且内部 function 解析为 method。 */
  container?: boolean | ((node: TsNode) => boolean);
  /** 仅作为作用域（namespace / mod / impl / extension / 非 .h 的 @interface），不输出符号。 */
  scopeOnly?: boolean | ((node: TsNode, ctx: SymbolContext) => boolean);
  /** 由声明自身携带的限定前缀（Go receiver、C++ qualified identifier）。 */
  qualifier?: (node: TsNode) => string | null;
  /** 限定前缀出现时按 method 处理（C++ 类外成员定义）。 */
  qualifiedIsMethod?: boolean;
  /** 附加在签名前的修饰（`export ` / `const ` / `type ` / `readonly `）。 */
  signaturePrefix?: (node: TsNode) => string;
  resolveKind?: (node: TsNode) => SymbolKind | null;
  /** 符号范围的延伸节点：签名与函数体为兄弟节点的语法（Dart `function_signature` + 紧随的 `function_body`），行范围取两者并集。 */
  extent?: (node: TsNode) => TsNode | null;
  /** 文件级作用域声明（C# `namespace X;`、Haskell `module X`）：没有 body，作用于文件内全部顶层符号。 */
  fileScope?: boolean;
  /** 导出性判定；未定义时沿用语言默认。 */
  exported?: (ctx: SymbolContext) => boolean;
}

interface LanguageProfile {
  rules: SymbolRule[];
  /** 提供 export 前缀与导出性的包裹节点（TS `export_statement`）。 */
  exportWrapper?: string;
  /** 其余透明包裹节点：不影响嵌套判定，范围与签名头随包裹节点提升（Python decorator、C++ template）。 */
  wrappers: string[];
  exported: (ctx: SymbolContext) => boolean;
}

// --- 选择器与通用工具 ---

const fieldName =
  (field: string): NodeSelector =>
  (node) => {
    const child = node.childForFieldName(field);
    return child && child.isNamed ? child : null;
  };

const firstChildOfType =
  (...types: string[]): NodeSelector =>
  (node) =>
    node.namedChildren.find((child) => types.includes(child.type)) ?? null;

const lastChildOfType =
  (...types: string[]): NodeSelector =>
  (node) => {
    const kids = node.namedChildren;
    for (let i = kids.length - 1; i >= 0; i -= 1) {
      if (types.includes(kids[i].type)) return kids[i];
    }
    return null;
  };

/** 首个指定类型的后代节点（深度优先；无字段名且嵌套层级不固定的语法用它定位名字 / 值）。 */
const firstDescendantOfType =
  (...types: string[]): NodeSelector =>
  (node) =>
    node.descendantsOfType(types)[0] ?? null;

const within =
  (outer: NodeSelector, inner: NodeSelector): NodeSelector =>
  (node) => {
    const target = outer(node);
    return target ? inner(target) : null;
  };

/** `=` 之后的首个命名子节点（无 `value` 字段的语法用它定位常量值 / 类型别名右侧）。 */
const afterEquals: NodeSelector = (node) => {
  const kids = node.children;
  const equals = kids.findIndex((kid) => !kid.isNamed && kid.text === "=");
  if (equals < 0) return null;
  for (let i = equals + 1; i < kids.length; i += 1) {
    if (kids[i].isNamed) return kids[i];
  }
  return null;
};

/** 常量值：`=` 之后的节点、`equals_value_clause` 内的值（C#）或 `value` 字段（各语法命名不一）。 */
const valueOf: NodeSelector = (node) =>
  afterEquals(node) ??
  within(firstChildOfType("equals_value_clause"), (clause) => clause.namedChildren[clause.namedChildren.length - 1] ?? null)(node) ??
  fieldName("value")(node);

const isNamedNode = (node: TsNode | null): node is TsNode => node !== null && node.isNamed;

/** 节点在其父节点上的字段名（web-tree-sitter 每次取节点都是新对象，须按 id 定位子下标）。 */
function parentFieldOf(node: TsNode): string | null {
  const parent = node.parent;
  if (!parent) return null;
  for (let i = 0; i < parent.childCount; i += 1) {
    if (parent.child(i)?.id === node.id) return parent.fieldNameForChild(i);
  }
  return null;
}

const simpleItems =
  (name: NodeSelector, body?: NodeSelector, value?: NodeSelector) =>
  (node: TsNode): ResolvedItem[] | null => {
    const nameNode = name(node);
    if (!nameNode) return null;
    return [{ name: nameNode.text, body: body ? body(node) : null, value: value ? value(node) : null }];
  };

/** 修饰关键字：`modifiers` 容器、`*_modifier`、`modifier`、`storage_class_specifier` 以及常见可见性关键字 token。 */
const MODIFIER_KEYWORDS = new Set([
  "public",
  "private",
  "protected",
  "internal",
  "open",
  "static",
  "abstract",
  "async",
  "final",
  "override",
  "readonly",
  "external",
  "export",
  "suspend",
  "inline",
  "virtual",
  "sealed",
  "required",
  "optional",
  "package",
  "fileprivate",
  "const",
  "constexpr",
  "mut",
  "nonisolated",
  "lazy",
  "weak",
]);

function collectModifiers(node: TsNode): string[] {
  const result: string[] = [];
  for (const child of node.children) {
    if (child.isNamed) {
      if (child.type === "modifiers" || child.type === "modifier_list") {
        // Java / Swift 等的 modifiers 容器内多为关键字 token
        for (const inner of child.children) {
          if (MODIFIER_KEYWORDS.has(inner.text)) result.push(inner.text);
          else if (inner.isNamed) result.push(inner.text.toLowerCase());
        }
      } else if (child.type === "modifier" || child.type.endsWith("_modifier") || child.type === "storage_class_specifier") {
        result.push(child.text.toLowerCase());
      }
    } else if (MODIFIER_KEYWORDS.has(child.text)) {
      result.push(child.text);
    }
  }
  return result;
}

const hasAny = (modifiers: string[], words: string[]): boolean => words.some((word) => modifiers.includes(word));

const SCREAMING_SNAKE = /^[A-Z][A-Z0-9_]*$/;
const IDENTIFIER_BOUNDARY = /[A-Za-z0-9_$]/;

function nodeStartLine(node: TsNode): number {
  return node.startPosition.row + 1;
}

/** 沿 lastNamedChild 链下探到最深的末尾命名节点（用于定位节点内最后一个有内容的记号）。 */
function lastNamedDescendant(node: TsNode): TsNode | null {
  let current: TsNode | null = node;
  while (current) {
    const last = current.lastNamedChild;
    if (!isNamedNode(last) || last.id === current.id) return current;
    current = last;
  }
  return null;
}

function nodeEndLine(node: TsNode): number {
  const start = nodeStartLine(node);
  const end = node.endPosition.row + 1;
  if (node.endPosition.column !== 0) return end;
  // 节点恰好结束在行首（以换行结尾的文法，如 make / python）：排除末尾换行，并剔除被文法一并吞入的尾部空行
  let candidate = end > start ? end - 1 : end;
  const last = lastNamedDescendant(node);
  if (last) {
    const lastLine = last.endPosition.row + 1;
    if (lastLine < candidate && lastLine >= start) candidate = lastLine;
  }
  return candidate;
}

/** 节点的 1-based 闭区间行号。 */
function nodeLineRange(node: TsNode): [number, number] {
  return [nodeStartLine(node), nodeEndLine(node)];
}

/** 两个行区间的并集。 */
function unionLineRanges(a: [number, number], b: [number, number]): [number, number] {
  return [Math.min(a[0], b[0]), Math.max(a[1], b[1])];
}

const isHeaderFile = (filePath: string): boolean => /\.(h|hpp|hh|hxx)$/i.test(filePath);

// --- C 系声明器解析（C / C++ / ObjC） ---

const cIdentifierTypes = ["identifier", "type_identifier", "field_identifier", "constant", "property_identifier"];

/** 沿 `declarator` 字段链下探 C 系声明器，返回名字、限定作用域（`A::B::name` → `A.B`）与初始化值。 */
function resolveCDeclarator(node: TsNode): { name: string | null; scope: string | null; value: TsNode | null } {
  const chain: TsNode[] = [];
  let current: TsNode | null = node.childForFieldName("declarator");
  while (current && !chain.includes(current)) {
    chain.push(current);
    current = current.childForFieldName("declarator");
  }
  const target = chain[chain.length - 1] ?? null;
  if (!target) return { name: null, scope: null, value: null };
  let value: TsNode | null = null;
  for (const link of chain) {
    const candidate = link.childForFieldName("value");
    if (isNamedNode(candidate)) {
      value = candidate;
      break;
    }
  }
  let name: string | null = null;
  let scope: string | null = null;
  switch (target.type) {
    case "identifier":
    case "type_identifier":
    case "field_identifier":
      name = target.text;
      break;
    case "qualified_identifier": {
      // A::B::name（可嵌套）：末段为名字，其余以 . 连接作为限定作用域
      const segments = target.descendantsOfType(["namespace_identifier", "type_identifier", "identifier", "template_type" ]).map((kid) => kid.text);
      name = segments.length > 0 ? segments[segments.length - 1] : (target.childForFieldName("name")?.text ?? null);
      scope = segments.length > 1 ? segments.slice(0, -1).join(".") : (target.childForFieldName("scope")?.text.replace(/::/g, ".") ?? null);
      break;
    }
    case "destructor_name": {
      const identifiers = target.namedChildren.filter((kid) => cIdentifierTypes.includes(kid.type));
      const last = identifiers[identifiers.length - 1];
      name = last ? `~${last.text}` : null;
      if (identifiers.length > 1) scope = identifiers[0].text;
      break;
    }
    case "operator_name":
    case "structured_binding_declarator":
      break;
    default: {
      // 括号声明器 / 指针 / 函数指针等：取最深的标识符
      const leaf = target.descendantsOfType(cIdentifierTypes).pop() ?? null;
      name = leaf?.text ?? null;
      break;
    }
  }
  return { name, scope, value };
}

const cDeclaratorItems =
  (requireFunctionDeclarator = false) =>
  (node: TsNode): ResolvedItem[] | null => {
    if (requireFunctionDeclarator && !node.namedChildren.some((kid) => kid.type === "function_declarator")) return null;
    const resolved = resolveCDeclarator(node);
    if (!resolved.name) return null;
    return [{ name: resolved.name, body: fieldName("body")(node), value: resolved.value }];
  };

const cQualifier = (node: TsNode): string | null => resolveCDeclarator(node).scope;

/** C 系 `declaration`：仅当类型说明中含有 const / constexpr 才视为常量。 */
const isConstDeclaration = (node: TsNode): boolean => {
  const declarator = node.childForFieldName("declarator");
  const prefixEnd = declarator ? declarator.startIndex : node.endIndex;
  const prefix = node.text.slice(0, Math.max(0, prefixEnd - node.startIndex));
  return /\b(?:const|constexpr)\b/.test(prefix) && !/\btypedef\b/.test(prefix);
};

/** C 系：非 static 即导出（头文件声明与实现文件中的外部函数）。 */
const cExported = (ctx: SymbolContext): boolean => !collectModifiers(ctx.declaration).includes("static");

const cRules: SymbolRule[] = [
  { type: "function_definition", kind: "function", qualifier: cQualifier, qualifiedIsMethod: true, items: cDeclaratorItems() },
  { type: "declaration", kind: "constant", items: (node) => (isConstDeclaration(node) ? cDeclaratorItems()(node) : null) },
  { type: "preproc_def", kind: "constant", items: simpleItems(fieldName("name"), undefined, fieldName("value")) },
  { type: "preproc_function_def", kind: "function", items: simpleItems(fieldName("name"), fieldName("value")) },
  { type: "struct_specifier", kind: "struct", container: true, items: simpleItems(fieldName("name"), fieldName("body")) },
  { type: "union_specifier", kind: "struct", container: true, items: simpleItems(fieldName("name"), fieldName("body")) },
  { type: "enum_specifier", kind: "enum", container: true, items: simpleItems(fieldName("name"), fieldName("body")) },
  {
    type: "type_definition",
    kind: "type_alias",
    items: (node) => {
      const resolved = resolveCDeclarator(node);
      return resolved.name ? [{ name: resolved.name, body: null, value: null }] : null;
    },
  },
];

// --- C++ ---

/** 类成员的访问区段：`access_specifier` 之后的成员沿用该区段，默认 class 私有、struct 公有。 */
type CppAccess = "public" | "protected" | "private";

function cppAccessOf(node: TsNode): CppAccess | null {
  const list = node.parent;
  if (!list || list.type !== "field_declaration_list") return null;
  const defaultAccess: CppAccess = list.parent?.type === "struct_specifier" ? "public" : "private";
  let access: CppAccess = defaultAccess;
  for (const sibling of list.children) {
    // web-tree-sitter 每次访问 children 都返回新的代理对象，只能按 id 比较
    if (sibling.id === node.id) return access;
    if (sibling.type === "access_specifier") {
      const text = sibling.text.replace(/:$/, "").trim();
      if (text === "public" || text === "protected" || text === "private") access = text;
    }
  }
  return access;
}

const cppExported = (ctx: SymbolContext): boolean => {
  const access = cppAccessOf(ctx.declaration);
  if (access) return access !== "private";
  return cExported(ctx);
};

const cppRules: SymbolRule[] = [
  ...cRules,
  { type: "class_specifier", kind: "class", container: true, items: simpleItems(fieldName("name"), fieldName("body")) },
  {
    type: "field_declaration",
    kind: "function",
    qualifier: (node) => resolveCDeclarator(node).scope,
    qualifiedIsMethod: true,
    exported: cppExported,
    items: cDeclaratorItems(true),
  },
  { type: "namespace_definition", scopeOnly: true, fileScope: true, items: simpleItems(fieldName("name")) },
];

// --- Objective-C ---

const objcClassName = (node: TsNode): string | null => {
  const identifiers = node.namedChildren.filter((kid) => kid.type === "identifier");
  if (identifiers.length === 0) return null;
  const category = node.childForFieldName("category");
  if (category?.text) return `${identifiers[0].text}(${category.text})`;
  const hasParenthesis = node.children.some((kid) => !kid.isNamed && kid.text === "(");
  if (hasParenthesis && identifiers.length > 1) return `${identifiers[0].text}(${identifiers[1].text})`;
  return identifiers[0].text;
};

/** ObjC 方法选择子：直接子 identifier 以 `:` 连接（`runWithOptions:completion:`）；无参方法不带冒号（`init`）。 */
const objcSelector = (node: TsNode): string | null => {
  const parts = node.namedChildren.filter((kid) => kid.type === "identifier").map((kid) => kid.text);
  if (parts.length === 0) return null;
  return parts.length > 1 ? `${parts.join(":")}:` : parts[0];
};

const OBJC_MEMBER_TYPES = [
  "method_declaration",
  "method_definition",
  "implementation_definition",
  "property_declaration",
  "protocol_property_declaration",
  "protocol_function_declaration",
  "qualified_protocol_interface_declaration",
];

/** ObjC 类 / 协议声明没有 body 字段：签名截止到首个成员，结构哈希覆盖全部成员（剔除方法体）。 */
const objcClassItems = (node: TsNode): ResolvedItem[] | null => {
  const name = objcClassName(node);
  if (!name) return null;
  const members = node.namedChildren.filter((kid) => OBJC_MEMBER_TYPES.includes(kid.type));
  const first = members[0] ?? null;
  return [{
    name,
    body: null,
    value: null,
    headerStop: first,
    ...(first ? { hashRange: [first.startIndex, node.endIndex] as [number, number] } : {}),
  }];
};

const objcRules: SymbolRule[] = [
  ...cRules,
  // .h 头文件中的 @interface 是公开接口；.m 中的 @interface（类扩展）仅作为作用域
  { type: "class_interface", kind: "class", container: true, scopeOnly: (_node, ctx) => !ctx.isHeader, exported: (ctx) => ctx.isHeader, items: objcClassItems },
  { type: "class_implementation", kind: "class", container: true, exported: () => false, items: objcClassItems },
  { type: "protocol_declaration", kind: "interface", container: true, exported: (ctx) => ctx.isHeader, items: objcClassItems },
  { type: "method_declaration", kind: "method", exported: (ctx) => ctx.isHeader, items: (node) => { const name = objcSelector(node); return name ? [{ name, body: null, value: null }] : null; } },
  { type: "method_definition", kind: "method", exported: () => false, items: (node) => { const name = objcSelector(node); return name ? [{ name, body: lastChildOfType("compound_statement")(node), value: null }] : null; } },
];

// --- TypeScript / JavaScript ---

const tsVariableDeclaratorItems = (node: TsNode): ResolvedItem[] | null => {
  const declaration = node.parent;
  if (!declaration || declaration.type !== "lexical_declaration") return null;
  const kind = declaration.childForFieldName("kind");
  if (!kind || kind.text !== "const") return null;
  // 仅接受简单标识符声明（解构 / 省略号模式不算符号）
  const nameNode = fieldName("name")(node);
  if (!nameNode || nameNode.type !== "identifier") return null;
  const value = node.childForFieldName("value");
  if (isNamedNode(value) && (value.type === "arrow_function" || value.type === "function_expression")) {
    // 箭头函数 / 函数表达式：签名截止到函数体起点，函数体参与哈希
    const body = value.type === "arrow_function" ? (lastChildOfType("statement_block")(value) ?? value.namedChildren[value.namedChildren.length - 1] ?? null) : firstChildOfType("statement_block")(value);
    return [{ name: nameNode.text, body, value: null }];
  }
  return [{ name: nameNode.text, body: null, value: isNamedNode(value) ? value : null }];
};

const tsIsFunctionValued = (node: TsNode): boolean => {
  const value = node.childForFieldName("value");
  return isNamedNode(value) && (value.type === "arrow_function" || value.type === "function_expression");
};

/** TS：顶层以 export 为准；类型成员继承容器导出性，`private` / `protected` / `#x` 成员不导出。 */
const tsExported = (ctx: SymbolContext): boolean => {
  if (ctx.containerType === undefined) return ctx.wrapperExport;
  const priv = hasAny(collectModifiers(ctx.declaration), ["private", "protected"]) || ctx.name.startsWith("#");
  return (ctx.containerExported ?? false) && !priv;
};

const tsRules: SymbolRule[] = [
  { type: "function_declaration", kind: "function", items: simpleItems(fieldName("name"), fieldName("body")) },
  { type: "generator_function_declaration", kind: "function", items: simpleItems(fieldName("name"), fieldName("body")) },
  { type: "method_definition", kind: "method", items: simpleItems(fieldName("name"), fieldName("body")) },
  { type: "method_signature", kind: "method", items: simpleItems(fieldName("name")) },
  { type: "abstract_method_signature", kind: "method", items: simpleItems(fieldName("name")) },
  { type: "class_declaration", kind: "class", container: true, items: simpleItems(fieldName("name"), fieldName("body")) },
  { type: "abstract_class_declaration", kind: "class", container: true, items: simpleItems(fieldName("name"), fieldName("body")) },
  { type: "interface_declaration", kind: "interface", container: true, items: simpleItems(fieldName("name"), fieldName("body")) },
  { type: "enum_declaration", kind: "enum", container: true, items: simpleItems(fieldName("name"), fieldName("body")) },
  { type: "type_alias_declaration", kind: "type_alias", items: simpleItems(fieldName("name"), undefined, fieldName("value")) },
  {
    type: "variable_declarator",
    kind: "constant",
    items: tsVariableDeclaratorItems,
    resolveKind: (node) => (tsIsFunctionValued(node) ? "function" : "constant"),
    signaturePrefix: (node) => (node.parent?.childForFieldName("kind")?.text === "const" ? "const " : ""),
  },
  { type: "internal_module", scopeOnly: true, items: simpleItems(fieldName("name")) },
  { type: "module", scopeOnly: true, items: simpleItems(fieldName("name")) },
];

// --- Python ---

const pythonConstantItems = (node: TsNode): ResolvedItem[] | null => {
  const statement = node.parent;
  if (!statement || statement.type !== "expression_statement") return null;
  const left = node.childForFieldName("left");
  if (!left || left.type !== "identifier" || !SCREAMING_SNAKE.test(left.text)) return null;
  return [{ name: left.text, body: null, value: fieldName("right")(node) }];
};

/** Python：`_x` 私有，`__dunder__` 与普通名公开。 */
const pythonExported = (ctx: SymbolContext): boolean => /^__\w+__$/.test(ctx.name) || !ctx.name.startsWith("_");

const pythonRules: SymbolRule[] = [
  { type: "function_definition", kind: "function", items: simpleItems(fieldName("name"), fieldName("body")) },
  { type: "class_definition", kind: "class", container: true, items: simpleItems(fieldName("name"), fieldName("body")) },
  { type: "assignment", kind: "constant", items: pythonConstantItems },
];

// --- Kotlin（锁定版本的语法无字段名，按子节点类型定位） ---

const kotlinClassKind = (node: TsNode): SymbolKind => {
  const keywords = new Set<string>(collectModifiers(node));
  for (const child of node.children) {
    if (!child.isNamed) keywords.add(child.text);
  }
  if (keywords.has("interface")) return "interface";
  if (keywords.has("enum")) return "enum";
  return "class";
};

const kotlinExported = (ctx: SymbolContext): boolean => !hasAny(collectModifiers(ctx.declaration), ["private", "internal", "protected"]);

const kotlinRules: SymbolRule[] = [
  { type: "function_declaration", kind: "function", items: simpleItems(firstChildOfType("simple_identifier"), firstChildOfType("function_body")) },
  { type: "class_declaration", kind: "class", container: true, resolveKind: kotlinClassKind, items: simpleItems(firstChildOfType("type_identifier"), lastChildOfType("class_body", "enum_class_body")) },
  { type: "object_declaration", kind: "class", container: true, items: simpleItems(firstChildOfType("type_identifier"), firstChildOfType("class_body")) },
  { type: "companion_object", kind: "class", container: true, items: (node) => [{ name: firstChildOfType("simple_identifier")(node)?.text ?? "Companion", body: firstChildOfType("class_body")(node), value: null }] },
  { type: "secondary_constructor", kind: "method", items: (node) => [{ name: "constructor", body: firstChildOfType("function_body")(node), value: null }] },
  { type: "type_alias", kind: "type_alias", items: simpleItems(firstChildOfType("type_identifier"), undefined, afterEquals) },
  {
    type: "property_declaration",
    kind: "constant",
    items: (node) =>
      collectModifiers(node).includes("const")
        ? simpleItems(within(firstChildOfType("variable_declaration"), firstChildOfType("simple_identifier")), undefined, afterEquals)(node)
        : null,
  },
];

// --- Swift ---

const swiftDeclarationKind = (node: TsNode): SymbolKind | null => {
  const kind = node.childForFieldName("declaration_kind")?.text ?? "";
  if (kind === "struct") return "struct";
  if (kind === "enum") return "enum";
  if (kind === "protocol") return "interface";
  return "class";
};

const swiftIsExtension = (node: TsNode): boolean => node.childForFieldName("declaration_kind")?.text === "extension";

/** Swift：默认 internal，仅显式 `public` / `open` 导出；protocol 成员继承 protocol 的导出性。 */
const swiftExported = (ctx: SymbolContext): boolean => hasAny(collectModifiers(ctx.declaration), ["public", "open"]) || (ctx.containerType === "protocol_declaration" && ctx.containerExported === true);

const swiftConstantItems = (node: TsNode): ResolvedItem[] | null => {
  const binding = firstChildOfType("value_binding_pattern")(node);
  if (!binding || binding.text.trim() !== "let") return null;
  const nameNode = within(firstChildOfType("pattern"), firstChildOfType("simple_identifier"))(node);
  return nameNode ? [{ name: nameNode.text, body: null, value: afterEquals(node) }] : null;
};

const swiftRules: SymbolRule[] = [
  { type: "function_declaration", kind: "function", items: simpleItems(fieldName("name"), fieldName("body")) },
  { type: "protocol_function_declaration", kind: "method", items: simpleItems(fieldName("name")) },
  { type: "init_declaration", kind: "method", items: (node) => [{ name: "init", body: fieldName("body")(node), value: null }] },
  { type: "deinit_declaration", kind: "method", items: (node) => [{ name: "deinit", body: fieldName("body")(node), value: null }] },
  {
    type: "class_declaration",
    kind: "class",
    container: true,
    resolveKind: swiftDeclarationKind,
    // extension 只为既有类型补充成员：作为类型容器作用域，不单独输出
    scopeOnly: swiftIsExtension,
    items: simpleItems(fieldName("name"), fieldName("body")),
  },
  { type: "protocol_declaration", kind: "interface", container: true, items: simpleItems(fieldName("name"), fieldName("body")) },
  { type: "typealias_declaration", kind: "type_alias", items: simpleItems(fieldName("name"), undefined, afterEquals) },
  { type: "associatedtype_declaration", kind: "type_alias", items: simpleItems(fieldName("name")) },
  { type: "property_declaration", kind: "constant", items: swiftConstantItems },
];

// --- Rust ---

/** Rust：按 item 自身的 `pub` 判定（`pub(crate)` 等受限可见性不算导出）；trait 成员继承 trait 导出性。 */
const rustExported = (ctx: SymbolContext): boolean => {
  const visibility = firstChildOfType("visibility_modifier")(ctx.declaration);
  if (visibility) return visibility.text === "pub";
  return ctx.containerType === "trait_item" && ctx.containerExported === true;
};

const rustRules: SymbolRule[] = [
  { type: "function_item", kind: "function", items: simpleItems(fieldName("name"), fieldName("body")) },
  { type: "function_signature_item", kind: "function", items: simpleItems(fieldName("name")) },
  { type: "struct_item", kind: "struct", container: true, items: simpleItems(fieldName("name"), fieldName("body")) },
  { type: "enum_item", kind: "enum", container: true, items: simpleItems(fieldName("name"), fieldName("body")) },
  { type: "trait_item", kind: "interface", container: true, items: simpleItems(fieldName("name"), fieldName("body")) },
  // impl 块：成员按 method 处理并以实现类型限定（`Service.new`），块本身不输出
  { type: "impl_item", container: true, scopeOnly: true, items: simpleItems(fieldName("type")) },
  { type: "mod_item", scopeOnly: true, items: simpleItems(fieldName("name")) },
  { type: "type_item", kind: "type_alias", items: simpleItems(fieldName("name"), undefined, fieldName("value")) },
  { type: "associated_type", kind: "type_alias", items: simpleItems(fieldName("name")) },
  { type: "const_item", kind: "constant", items: simpleItems(fieldName("name"), undefined, fieldName("value")) },
  { type: "static_item", kind: "constant", items: simpleItems(fieldName("name"), undefined, fieldName("value")) },
];

// --- C# ---

/** C#：默认 private / internal，仅 `public` / `protected` 导出；interface 成员继承 interface 导出性。 */
const csharpExported = (ctx: SymbolContext): boolean => hasAny(collectModifiers(ctx.declaration), ["public", "protected"]) || (ctx.containerType === "interface_declaration" && ctx.containerExported === true);

const declaratorItems =
  (requireModifiers: string[]) =>
  (node: TsNode): ResolvedItem[] | null => {
    const modifiers = collectModifiers(node);
    if (!requireModifiers.every((modifier) => modifiers.includes(modifier))) return null;
    const items: ResolvedItem[] = [];
    for (const declarator of node.descendantsOfType(["variable_declarator"])) {
      const nameNode = firstChildOfType("identifier")(declarator);
      const value = valueOf(declarator);
      if (nameNode) items.push({ name: nameNode.text, body: null, value });
    }
    return items.length > 0 ? items : null;
  };

const csharpRules: SymbolRule[] = [
  { type: "method_declaration", kind: "method", items: simpleItems(fieldName("name"), fieldName("body")) },
  { type: "constructor_declaration", kind: "method", items: simpleItems(fieldName("name"), fieldName("body")) },
  { type: "destructor_declaration", kind: "method", items: (node) => [{ name: `~${fieldName("name")(node)?.text ?? ""}`, body: fieldName("body")(node), value: null }] },
  { type: "class_declaration", kind: "class", container: true, items: simpleItems(fieldName("name"), fieldName("body")) },
  { type: "struct_declaration", kind: "struct", container: true, items: simpleItems(fieldName("name"), fieldName("body")) },
  { type: "interface_declaration", kind: "interface", container: true, items: simpleItems(fieldName("name"), fieldName("body")) },
  { type: "enum_declaration", kind: "enum", container: true, items: simpleItems(fieldName("name"), fieldName("body")) },
  { type: "record_declaration", kind: "class", container: true, items: simpleItems(fieldName("name"), fieldName("body")) },
  { type: "delegate_declaration", kind: "type_alias", items: simpleItems(fieldName("name")) },
  { type: "field_declaration", kind: "constant", items: declaratorItems(["const"]) },
  { type: "namespace_declaration", scopeOnly: true, fileScope: true, items: simpleItems(fieldName("name")) },
];

// --- Java ---

/** Java：默认包私有，`public` / `protected` 导出；interface 成员继承 interface 导出性。 */
const javaExported = (ctx: SymbolContext): boolean => hasAny(collectModifiers(ctx.declaration), ["public", "protected"]) || (ctx.containerType === "interface_declaration" && ctx.containerExported === true);

const javaRules: SymbolRule[] = [
  { type: "method_declaration", kind: "method", items: simpleItems(fieldName("name"), fieldName("body")) },
  { type: "constructor_declaration", kind: "method", items: simpleItems(fieldName("name"), fieldName("body")) },
  { type: "class_declaration", kind: "class", container: true, items: simpleItems(fieldName("name"), fieldName("body")) },
  { type: "interface_declaration", kind: "interface", container: true, items: simpleItems(fieldName("name"), fieldName("body")) },
  { type: "enum_declaration", kind: "enum", container: true, items: simpleItems(fieldName("name"), fieldName("body")) },
  { type: "record_declaration", kind: "class", container: true, items: simpleItems(fieldName("name"), fieldName("body")) },
  { type: "field_declaration", kind: "constant", items: declaratorItems(["static", "final"]) },
];

// --- Go ---

const goReceiverQualifier = (node: TsNode): string | null => firstChildOfType("parameter_list")(node)?.descendantsOfType(["type_identifier"]).pop()?.text ?? null;

const goIsAggregate = (node: TsNode): boolean => {
  const typeNode = node.childForFieldName("type");
  return typeNode?.type === "struct_type" || typeNode?.type === "interface_type";
};

const goRules: SymbolRule[] = [
  { type: "function_declaration", kind: "function", items: simpleItems(fieldName("name"), fieldName("body")) },
  { type: "method_declaration", kind: "method", qualifier: goReceiverQualifier, items: simpleItems(fieldName("name"), fieldName("body")) },
  {
    type: "type_spec",
    kind: "type_alias",
    container: goIsAggregate,
    resolveKind: (node) => {
      const typeNode = node.childForFieldName("type");
      return typeNode?.type === "struct_type" ? "struct" : typeNode?.type === "interface_type" ? "interface" : "type_alias";
    },
    // `type` 关键字位于外层 type_declaration，签名需补回
    signaturePrefix: (node) => (node.parent?.type === "type_declaration" ? "type " : ""),
    items: (node) => {
      const nameNode = fieldName("name")(node);
      if (!nameNode) return null;
      const typeNode = node.childForFieldName("type");
      if (!typeNode) return null;
      if (!goIsAggregate(node)) return [{ name: nameNode.text, body: null, value: typeNode }];
      // struct { ... } / interface { ... }：主体为字段列表或方法元素，签名保留 struct / interface 关键字
      const parts = typeNode.namedChildren;
      const first = parts[0] ?? null;
      if (typeNode.type === "struct_type") return [{ name: nameNode.text, body: first, value: null }];
      return first ? [{ name: nameNode.text, body: null, value: null, headerStop: first, hashRange: [first.startIndex, typeNode.endIndex] }] : [{ name: nameNode.text, body: null, value: typeNode }];
    },
  },
  { type: "const_spec", kind: "constant", signaturePrefix: () => "const ", items: simpleItems(fieldName("name"), undefined, fieldName("value")) },
];

/** Go：首字母大写即导出。 */
const goExported = (ctx: SymbolContext): boolean => /^[A-Z]/.test(ctx.name);

// --- Ruby ---

const RUBY_VISIBILITY_CALLS = new Set(["private", "protected", "public"]);

/** Ruby：`private def x` 或同一主体内此前出现无参 `private` / `protected`（裸 identifier 或 call）时为非导出。 */
const rubyExported = (ctx: SymbolContext): boolean => {
  const visibilityMarker = (node: TsNode): { method: string; hasArguments: boolean } | null => {
    if (node.type === "call") {
      const method = node.childForFieldName("method")?.text ?? "";
      return RUBY_VISIBILITY_CALLS.has(method) ? { method, hasArguments: node.childForFieldName("arguments") !== null } : null;
    }
    return node.type === "identifier" && RUBY_VISIBILITY_CALLS.has(node.text) ? { method: node.text, hasArguments: false } : null;
  };
  // `private def foo` / `protected def foo`：方法节点是可见性调用的参数
  const parent = ctx.node.parent;
  if (parent?.type === "call") {
    const marker = visibilityMarker(parent);
    if (marker?.hasArguments) return marker.method === "public";
  }
  const body = parent?.type === "call" ? parent.parent : parent;
  if (!body) return true;
  const siblings = body.children;
  const index = Math.max(0, siblings.findIndex((kid) => kid.id === ctx.node.id));
  for (let i = index; i >= 0; i -= 1) {
    const marker = visibilityMarker(siblings[i]);
    // 无参 `private` / `protected` / `public` 影响其后的全部方法
    if (marker && !marker.hasArguments) return marker.method === "public";
  }
  return true;
};

const rubyConstantItems = (node: TsNode): ResolvedItem[] | null => {
  const statement = node.parent;
  if (!statement || (statement.type !== "body_statement" && statement.type !== "program")) return null;
  const left = node.childForFieldName("left");
  return left?.type === "constant" ? [{ name: left.text, body: null, value: fieldName("right")(node) }] : null;
};

/** 空方法体（`def a; end`）没有 body_statement：签名截止到 `;` 或 `end` 关键字。 */
const rubyMethodItems = (node: TsNode): ResolvedItem[] | null => {
  const nameNode = fieldName("name")(node);
  if (!nameNode) return null;
  const body = fieldName("body")(node);
  const headerStop = body ? null : (node.children.find((kid) => !kid.isNamed && (kid.text === ";" || kid.text === "end")) ?? null);
  return [{ name: nameNode.text, body, value: null, headerStop }];
};

const rubyRules: SymbolRule[] = [
  { type: "method", kind: "function", items: rubyMethodItems },
  { type: "singleton_method", kind: "method", items: rubyMethodItems },
  { type: "class", kind: "class", container: true, items: simpleItems(fieldName("name"), fieldName("body")) },
  { type: "module", scopeOnly: true, items: simpleItems(fieldName("name")) },
  { type: "assignment", kind: "constant", items: rubyConstantItems },
];

// --- PHP ---

/** PHP：默认 public，`private` 不导出。 */
const phpExported = (ctx: SymbolContext): boolean => !collectModifiers(ctx.declaration).includes("private");

const phpConstantItems = (node: TsNode): ResolvedItem[] | null => {
  const items: ResolvedItem[] = [];
  for (const element of node.namedChildren.filter((kid) => kid.type === "const_element")) {
    const nameNode = firstChildOfType("name")(element);
    if (nameNode) items.push({ name: nameNode.text, body: null, value: afterEquals(element) });
  }
  return items.length > 0 ? items : null;
};

const phpRules: SymbolRule[] = [
  { type: "function_definition", kind: "function", items: simpleItems(fieldName("name"), fieldName("body")) },
  { type: "method_declaration", kind: "method", items: simpleItems(fieldName("name"), fieldName("body")) },
  { type: "class_declaration", kind: "class", container: true, items: simpleItems(fieldName("name"), fieldName("body")) },
  { type: "interface_declaration", kind: "interface", container: true, items: simpleItems(fieldName("name"), fieldName("body")) },
  { type: "trait_declaration", kind: "class", container: true, items: simpleItems(fieldName("name"), fieldName("body")) },
  { type: "enum_declaration", kind: "enum", container: true, items: simpleItems(fieldName("name"), fieldName("body")) },
  {
    type: "namespace_definition",
    scopeOnly: true,
    fileScope: true,
    items: (node) => {
      const name = firstChildOfType("namespace_name")(node) ?? firstChildOfType("name")(node);
      return name ? [{ name: name.text.replace(/\\/g, "."), body: null, value: null }] : null;
    },
  },
  { type: "const_declaration", kind: "constant", items: phpConstantItems },
];

// --- Scala ---

/** Scala：默认 public，`private` / `protected` 不导出。 */
const scalaExported = (ctx: SymbolContext): boolean => !hasAny(collectModifiers(ctx.declaration), ["private", "protected"]);

const scalaRules: SymbolRule[] = [
  { type: "function_definition", kind: "function", items: simpleItems(fieldName("name"), fieldName("body")) },
  { type: "function_declaration", kind: "function", items: simpleItems(fieldName("name")) },
  { type: "class_definition", kind: "class", container: true, items: simpleItems(fieldName("name"), fieldName("body")) },
  { type: "trait_definition", kind: "interface", container: true, items: simpleItems(fieldName("name"), fieldName("body")) },
  { type: "object_definition", kind: "class", container: true, items: simpleItems(fieldName("name"), fieldName("body")) },
  { type: "enum_definition", kind: "enum", container: true, items: simpleItems(fieldName("name"), fieldName("body")) },
  { type: "type_definition", kind: "type_alias", items: simpleItems(fieldName("name"), undefined, afterEquals) },
  {
    type: "val_definition",
    kind: "constant",
    items: (node) => {
      const owner = node.parent;
      if (!owner || (owner.type !== "template_body" && owner.type !== "compilation_unit")) return null;
      // Scala 的 val 名字位于 pattern 字段
      return simpleItems(fieldName("pattern"), undefined, fieldName("value"))(node);
    },
  },
];

// --- Bash ---

const BASH_DECLARING_COMMANDS = /^(readonly|export|declare|typeset)$/;

const bashConstantItems = (node: TsNode): ResolvedItem[] | null => {
  const nameNode = fieldName("name")(node);
  if (!nameNode) return null;
  const parent = node.parent;
  if (parent?.type === "declaration_command") {
    return [{ name: nameNode.text, body: null, value: fieldName("value")(node) }];
  }
  if (parent?.type === "program" && SCREAMING_SNAKE.test(nameNode.text)) {
    return [{ name: nameNode.text, body: null, value: fieldName("value")(node) }];
  }
  return null;
};

const bashRules: SymbolRule[] = [
  { type: "function_definition", kind: "function", items: simpleItems(fieldName("name"), fieldName("body")) },
  {
    type: "variable_assignment",
    kind: "constant",
    // `readonly NAME=...` 的关键字位于外层 declaration_command，签名需补回
    signaturePrefix: (node) => {
      const parent = node.parent;
      if (parent?.type !== "declaration_command") return "";
      const keyword = parent.children[0]?.text ?? "";
      return BASH_DECLARING_COMMANDS.test(keyword) ? `${keyword} ` : "";
    },
    items: bashConstantItems,
  },
];

// ===========================================================================
// 以下为 tree-sitter-wasm@2.0.5 新开启语法的符号规则，节点类型均以锁版 wasm 的实测 AST 为准。
// ===========================================================================

// --- 跨语言小工具 ---

/** 节点相邻的兄弟节点（offset 为 1 / -1，含匿名记号）。 */
function adjacentSiblingOf(node: TsNode, offset: number): TsNode | null {
  const siblings = node.parent?.children ?? [];
  const index = siblings.findIndex((kid) => kid.id === node.id);
  return index < 0 ? null : (siblings[index + offset] ?? null);
}
const nextSiblingOf = (node: TsNode): TsNode | null => adjacentSiblingOf(node, 1);
const previousSiblingOf = (node: TsNode): TsNode | null => adjacentSiblingOf(node, -1);

/** 节点的直接匿名关键字记号（Zig `pub`、Fortran `parameter` 等不在 MODIFIER_KEYWORDS 内）。 */
const hasKeyword = (node: TsNode, keyword: string): boolean => node.children.some((kid) => !kid.isNamed && kid.text === keyword);

/** 名称以下划线开头即私有（Dart / GDScript / Perl 约定）。 */
const underscoreIsPrivate = (name: string): boolean => name.startsWith("_");

/** 节点最后一个命名子节点。 */
const lastNamedChild = (node: TsNode): TsNode | null => node.namedChildren[node.namedChildren.length - 1] ?? null;

/** 除指定节点外的首个命名子节点（tree-sitter 每次返回新的节点对象，必须按 id 比较而不是对象恒等）。 */
const namedChildOtherThan = (node: TsNode, excluded: TsNode | null): TsNode | null =>
  node.namedChildren.find((kid) => !excluded || kid.id !== excluded.id) ?? null;

/** 紧邻在前、名字相同的独立类型标注节点（Elm / Haskell `name : Type`），其间只允许注释。 */
function precedingAnnotation(node: TsNode, annotationType: string, nameOf: (node: TsNode) => string | undefined): TsNode | null {
  let sibling = previousSiblingOf(node);
  while (sibling && isCommentType(sibling.type)) sibling = previousSiblingOf(sibling);
  return sibling?.type === annotationType && nameOf(sibling) === nameOf(node) ? sibling : null;
}

/** Lisp 系列表形式的直接值节点（剔除注释）。 */
const listValues = (node: TsNode): TsNode[] => node.namedChildren.filter((kid) => !isCommentType(kid.type));

// --- Dart ---
// tree-sitter-dart：签名与函数体是兄弟节点（`function_signature` / `method_signature` 之后紧跟 `function_body`）；
// 构造函数 / 字段包在 `declaration` 内；顶层 const / final 为 `const_builtin` + `static_final_declaration_list`。

const dartExported = (ctx: SymbolContext): boolean => !underscoreIsPrivate(ctx.name);

/** Dart 声明名：有 `name` 字段取之，否则取首个 identifier / type_identifier（构造函数、mixin、typedef）。 */
const dartName: NodeSelector = (node) => {
  const field = node.childForFieldName("name");
  return isNamedNode(field) ? field : firstChildOfType("identifier", "type_identifier")(node);
};

/** Dart 成员签名所在节点：类成员为 `method_signature`，顶层为签名节点自身。 */
const dartBodyOwner = (node: TsNode): TsNode => node.parent?.type === "method_signature" ? node.parent : node;

/** Dart 函数体：签名节点之后最近的兄弟 `function_body`，其间只允许出现注解（`@override`）。 */
function dartFunctionBody(owner: TsNode): TsNode | null {
  for (let sibling = nextSiblingOf(owner); sibling; sibling = nextSiblingOf(sibling)) {
    if (sibling.type === "function_body") return sibling;
    if (sibling.type !== "annotation" && sibling.text.trim() !== "") return null;
  }
  return null;
}

const dartFunctionItems = (node: TsNode): ResolvedItem[] | null => {
  const name = dartName(node);
  return name ? [{ name: name.text, body: dartFunctionBody(dartBodyOwner(node)), value: null }] : null;
};

/** 顶层 `const PI = 3.14;`：const / final / late 关键字是 `static_final_declaration_list` 的兄弟节点（类字段还隔着 `static`），签名需补回。 */
function dartDeclarationPrefix(node: TsNode): string {
  const list = node.parent;
  if (list?.type !== "static_final_declaration_list") return "";
  const words: string[] = [];
  for (let sibling = previousSiblingOf(list); sibling; sibling = previousSiblingOf(sibling)) {
    const keyword = sibling.text.trim();
    if (!["static", "const", "final", "late", "var"].includes(keyword)) break;
    words.unshift(keyword);
  }
  return words.length > 0 ? `${words.join(" ")} ` : "";
}

const dartRules: SymbolRule[] = [
  { type: "class_definition", kind: "class", container: true, items: simpleItems(fieldName("name"), fieldName("body")) },
  { type: "mixin_declaration", kind: "interface", container: true, items: simpleItems(dartName, firstChildOfType("class_body")) },
  { type: "extension_declaration", kind: "interface", container: true, items: simpleItems(fieldName("name"), fieldName("body")) },
  { type: "enum_declaration", kind: "enum", container: true, items: simpleItems(fieldName("name"), fieldName("body")) },
  {
    type: "type_alias",
    kind: "type_alias",
    items: (node) => {
      const name = dartName(node);
      const value = namedChildOtherThan(node, name);
      return name && value ? [{ name: name.text, body: null, value }] : null;
    },
  },
  ...(["function_signature", "getter_signature", "setter_signature"] as const).map((type): SymbolRule => ({ type, kind: "function", extent: (node) => dartFunctionBody(dartBodyOwner(node)), items: dartFunctionItems })),
  {
    // 工厂构造函数 `factory A.fromJson(...)`：名称为两个 identifier 用 `.` 连接
    type: "factory_constructor_signature",
    kind: "method",
    extent: (node) => dartFunctionBody(dartBodyOwner(node)),
    items: (node) => {
      const name = node.namedChildren.filter((kid) => kid.type === "identifier").map((kid) => kid.text).join(".");
      return name ? [{ name, body: dartFunctionBody(dartBodyOwner(node)), value: null }] : null;
    },
  },
  {
    type: "operator_signature",
    kind: "method",
    extent: (node) => dartFunctionBody(dartBodyOwner(node)),
    items: (node) => {
      const operator = node.namedChildren.find((kid) => kid.type !== "formal_parameter_list");
      return operator ? [{ name: `operator ${operator.text}`, body: dartFunctionBody(dartBodyOwner(node)), value: null }] : null;
    },
  },
  {
    // 构造函数 `declaration > constructor_signature`；命名构造函数的两个 name 字段用 `.` 连接（Point.named）
    type: "constructor_signature",
    kind: "method",
    items: (node) => {
      const name = node.namedChildren.filter((kid) => kid.type === "identifier").map((kid) => kid.text).join(".");
      return name ? [{ name, body: null, value: null }] : null;
    },
  },
  {
    // const / static final 声明（顶层 `const PI = 3.14;` 与类字段 `declaration > static_final_declaration_list`）按常量输出
    type: "static_final_declaration",
    kind: "constant",
    signaturePrefix: dartDeclarationPrefix,
    items: (node) => {
      const name = firstChildOfType("identifier")(node);
      const value = namedChildOtherThan(node, name);
      return name ? [{ name: name.text, body: null, value }] : null;
    },
  },
];

// --- Groovy / Gradle ---
// 该语法把 interface 也解析为 class_definition（首个关键字区分），成员为 function_definition / function_declaration / declaration。

const groovyExported = (ctx: SymbolContext): boolean => !hasAny(collectModifiers(ctx.declaration), ["private", "protected"]) && !underscoreIsPrivate(ctx.name);

const groovyRules: SymbolRule[] = [
  {
    type: "class_definition",
    container: true,
    kind: "class",
    resolveKind: (node) => node.children[0]?.text === "interface" ? "interface" : "class",
    exported: (ctx) => !hasAny(collectModifiers(ctx.declaration), ["private", "protected"]),
    items: simpleItems(fieldName("name"), fieldName("body")),
  },
  { type: "function_definition", kind: "function", exported: groovyExported, items: simpleItems(fieldName("function"), fieldName("body")) },
  { type: "function_declaration", kind: "method", exported: groovyExported, items: simpleItems(fieldName("function"), fieldName("body")) },
  {
    // 字段：仅 `static final`（`declaration {type, name, value}`）按常量输出
    type: "declaration",
    kind: "constant",
    exported: groovyExported,
    items: (node) => {
      const modifiers = collectModifiers(node);
      if (!hasAny(modifiers, ["static"]) || !hasAny(modifiers, ["final", "const"])) return null;
      return simpleItems(fieldName("name"), null, fieldName("value"))(node);
    },
  },
];

// --- Lua ---
// tree-sitter-lua：`function a.b:c(...)` 的 name 为 method_index_expression / dot_index_expression，按 `.` 展平。

const luaFunctionName = (node: TsNode): string | null => {
  const name = node.childForFieldName("name");
  if (!isNamedNode(name)) return null;
  return name.type === "identifier" ? name.text : name.descendantsOfType(["identifier"]).map((identifier) => identifier.text).join(".") || null;
};

const luaRules: SymbolRule[] = [
  {
    type: "function_declaration",
    kind: "function",
    // `local function f()` 仅为 chunk 的 local_declaration 字段，不导出；全局 `function M.f()` 导出
    exported: (ctx) => parentFieldOf(ctx.declaration) !== "local_declaration",
    items: (node) => {
      const name = luaFunctionName(node);
      return name ? [{ name, body: node.childForFieldName("body"), value: null }] : null;
    },
  },
  {
    // 顶层 `local M = {}`（模块表，导出）/ `local MAX = 10`（常量）；其余局部变量不输出
    type: "variable_declaration",
    kind: "constant",
    exported: (ctx) => firstDescendantOfType("expression_list")(ctx.declaration)?.namedChildren[0]?.type === "table_constructor",
    items: (node) => {
      if (node.parent?.type !== "chunk") return null;
      const name = firstDescendantOfType("identifier")(node);
      const value = firstDescendantOfType("expression_list")(node)?.namedChildren[0] ?? null;
      const isModule = value?.type === "table_constructor";
      if (!name || (!isModule && !SCREAMING_SNAKE.test(name.text))) return null;
      return [{ name: name.text, body: null, value }];
    },
  },
];

// --- Zig ---
// tree-sitter-zig：类型容器与常量都是 `variable_declaration`，按右侧声明体区分；`pub` 为匿名关键字记号。

const ZIG_CONTAINER_TYPES = new Set(["struct_declaration", "enum_declaration", "union_declaration", "error_set_declaration", "opaque_declaration"]);
const zigContainerType = (node: TsNode): TsNode | null => node.namedChildren.find((kid) => ZIG_CONTAINER_TYPES.has(kid.type)) ?? null;
const zigExported = (ctx: SymbolContext): boolean => hasKeyword(ctx.declaration, "pub");

const zigRules: SymbolRule[] = [
  {
    type: "variable_declaration",
    container: (node) => zigContainerType(node) !== null,
    kind: "constant",
    resolveKind: (node) => {
      const body = zigContainerType(node);
      if (body) return body.type === "enum_declaration" || body.type === "error_set_declaration" ? "enum" : "struct";
      // 仅 `const`（非 `var`）且非 `@import` 别名的顶层声明按常量输出
      return hasKeyword(node, "const") && !node.descendantsOfType(["builtin_identifier"]).some((kid) => kid.text === "@import") ? "constant" : null;
    },
    exported: zigExported,
    items: (node) => {
      const body = zigContainerType(node);
      const name = firstChildOfType("identifier")(node);
      if (!name) return null;
      if (body) return [{ name: name.text, body, value: null }];
      const value = lastNamedChild(node);
      return value && value.id !== name.id ? [{ name: name.text, body: null, value }] : null;
    },
  },
  { type: "function_declaration", kind: "function", exported: zigExported, items: simpleItems(fieldName("name"), fieldName("body")) },
];

// --- QML（qmljs 文法）---
// 在 TypeScript 规则之上补充 QML 特有声明：`property int count: 0` 与对象定义（顶层 `Item { ... }` 按类型名作容器作用域）。

const qmlRules: SymbolRule[] = [
  {
    type: "ui_object_definition",
    container: (node) => node.parent?.type === "program",
    kind: "class",
    resolveKind: (node) => (node.parent?.type === "program" ? "class" : null),
    items: (node) => {
      const name = node.childForFieldName("type_name");
      return isNamedNode(name) ? [{ name: name.text, body: node.childForFieldName("initializer"), value: null }] : null;
    },
  },
  {
    // `property int count: 0` / `readonly property string name: "x"`：按常量输出
    type: "ui_property",
    kind: "constant",
    items: (node) => {
      const name = node.childForFieldName("name");
      return isNamedNode(name) ? [{ name: name.text, body: null, value: node.childForFieldName("value") }] : null;
    },
  },
];

/** templ 在 Go 语法之外新增的 `css name() {}` / `script name() {}` 声明。 */
const templRules: SymbolRule[] = [
  ...(["css_declaration", "script_declaration"] as const).map((type): SymbolRule => ({
    type,
    kind: "function",
    exported: () => true,
    // script 块有 script_block 函数体；css 块的属性直接平铺，签名截止到参数表之后
    items: (node) => {
      const name = fieldName("name")(node);
      const parameters = firstChildOfType("parameter_list")(node);
      return name ? [{ name: name.text, body: firstChildOfType("script_block")(node), value: null, headerStop: parameters ? nextSiblingOf(parameters) : null }] : null;
    },
  })),
];

// --- Elixir ---
// tree-sitter-elixir：一切皆 `call {target, arguments, do_block?}`；def 系列 / defmodule / defprotocol 按首个实参取名字，
// 单行函数体为 `do:` 关键字对，模块属性为 `unary_operator {operator=@, operand=call}`。

const ELIXIR_DEFS: ReadonlyMap<string, boolean> = new Map([
  ["def", true],
  ["defp", false],
  ["defmacro", true],
  ["defmacrop", false],
  ["defguard", true],
  ["defguardp", false],
  ["defdelegate", true],
]);
/** 不作为常量输出的模块属性（文档 / 类型 / 指令）。 */
const ELIXIR_ATTRIBUTE_SKIP = new Set(["doc", "moduledoc", "typedoc", "spec", "callback", "macrocallback", "impl", "behaviour", "deprecated", "file", "since", "vsn"]);

const elixirHead = (node: TsNode): string | null => {
  const target = node.childForFieldName("target");
  return isNamedNode(target) && target.type === "identifier" ? target.text : null;
};
const elixirArguments = (node: TsNode): TsNode[] => firstChildOfType("arguments")(node)?.namedChildren ?? [];
/** `do: expr` 关键字对（单行函数体）。 */
const elixirDoPair = (node: TsNode): TsNode | null => {
  const keywords = elixirArguments(node).find((kid) => kid.type === "keywords");
  const pair = keywords?.namedChildren.find((kid) => kid.type === "pair" && kid.childForFieldName("key")?.text.trim() === "do:");
  return pair?.childForFieldName("value") ?? null;
};
/** `do ... end` 块（多行函数体）。 */
const elixirDoBlock = (node: TsNode): TsNode | null => firstChildOfType("do_block")(node);
/** 签名截止：`do` 块前的 do 关键字 / 单行函数体关键字对前的 `,`。 */
const elixirHeaderStop = (node: TsNode): TsNode | null => {
  const target = elixirDoBlock(node) ?? elixirDoPair(node)?.parent ?? null;
  const before = target ? previousSiblingOf(target) : null;
  return before && !before.isNamed ? before : null;
};
/** def 的函数名：首个实参为 call（取其 target）或 identifier。 */
const elixirDefName = (node: TsNode): string | null => {
  const [first] = elixirArguments(node);
  if (!first) return null;
  return first.type === "call" ? (first.childForFieldName("target")?.text ?? null) : first.type === "identifier" ? first.text : null;
};

const elixirRules: SymbolRule[] = [
  {
    type: "call",
    kind: "function",
    // defmodule / defprotocol / defimpl 仅作作用域（限定名 Demo.Service.greet）
    scopeOnly: (node) => {
      const head = elixirHead(node);
      return head === "defmodule" || head === "defprotocol" || head === "defimpl";
    },
    exported: (ctx) => ELIXIR_DEFS.get(elixirHead(ctx.declaration) ?? "") ?? false,
    items: (node) => {
      const head = elixirHead(node);
      const [first, second] = elixirArguments(node);
      if (head === "defmodule" || head === "defprotocol") return first?.type === "alias" ? [{ name: first.text, body: null, value: null }] : null;
      if (head === "defimpl") {
        const target = second?.descendantsOfType(["alias"]).pop();
        return first?.type === "alias" && target ? [{ name: `${first.text}.${target.text}`, body: null, value: null }] : null;
      }
      if (!head || !ELIXIR_DEFS.has(head)) return null;
      const name = elixirDefName(node);
      if (!name) return null;
      // 多行 `do ... end`：函数体为 do_block；单行 `do:`：签名截止到其前的 `,`，哈希范围覆盖关键字对的值
      const block = elixirDoBlock(node);
      const inline = block ? null : elixirDoPair(node);
      return [{ name, body: block, value: null, headerStop: block ? elixirHeaderStop(node) : null, hashRange: inline ? [inline.startIndex, node.endIndex] : undefined }];
    },
  },
  {
    // 模块属性 `@max_retries 10` → 常量
    type: "unary_operator",
    kind: "constant",
    items: (node) => {
      if (node.childForFieldName("operator")?.text !== "@") return null;
      const operand = node.childForFieldName("operand");
      if (!isNamedNode(operand) || operand.type !== "call") return null;
      const name = operand.childForFieldName("target");
      if (!isNamedNode(name) || ELIXIR_ATTRIBUTE_SKIP.has(name.text)) return null;
      return [{ name: name.text, body: null, value: firstChildOfType("arguments")(operand)?.namedChildren[0] ?? null }];
    },
  },
];

// --- Elm ---
// tree-sitter-elm：值 / 函数声明前可带独立的 `type_annotation`，并入签名；导出性看 module 头的 exposing 列表。

/** Elm 导出性：module 头的 exposing 列表（`exposing (..)` 表示全部导出）。 */
const elmExported = (ctx: SymbolContext): boolean => {
  let root: TsNode | null = ctx.node;
  while (root?.parent) root = root.parent;
  const exposing = root?.childForFieldName("moduleDeclaration")?.childForFieldName("exposing");
  if (!exposing) return false;
  if (exposing.descendantsOfType(["double_dot"]).length > 0) return true;
  return exposing.namedChildren.some((kid) => kid.namedChildren[0]?.text === ctx.name);
};
const elmNameOf = (node: TsNode): string | undefined =>
  node.childForFieldName("functionDeclarationLeft")?.namedChildren[0]?.text ?? node.childForFieldName("name")?.text;

const elmRules: SymbolRule[] = [
  { type: "module_declaration", scopeOnly: true, fileScope: true, items: simpleItems(fieldName("name")) },
  { type: "type_alias_declaration", kind: "type_alias", items: simpleItems(fieldName("name"), null, fieldName("typeExpression")) },
  // 自定义类型（ sum type ）：整条声明（含构造器）作为签名
  { type: "type_declaration", kind: "enum", container: true, items: simpleItems(fieldName("name")) },
  // 端口声明只有类型没有函数体：整条 `port outgoing : String -> Cmd msg` 作为签名
  { type: "port_annotation", kind: "function", items: simpleItems(fieldName("name")) },
  {
    type: "value_declaration",
    kind: "function",
    resolveKind: (node) => {
      const left = node.childForFieldName("functionDeclarationLeft");
      // 匿名函数 / 解构参数的声明没有稳定名字：首个命名子节点必须是函数名
      if (!left || left.namedChildren[0]?.type !== "lower_case_identifier") return null;
      return left.namedChildren.length > 1 ? "function" : "constant";
    },
    items: (node) => {
      const left = node.childForFieldName("functionDeclarationLeft");
      const name = left.namedChildren[0];
      if (!name || name.type !== "lower_case_identifier") return null;
      const body = node.childForFieldName("body");
      const annotation = precedingAnnotation(node, "type_annotation", elmNameOf);
      // 有前置类型标注时签名取整条标注，函数体改由 hashRange 覆盖
      return [{ name: name.text, body: annotation ? null : body, value: null, headerStart: annotation, headerStop: annotation ? node : null, hashRange: annotation && body ? [body.startIndex, node.endIndex] : undefined }];
    },
  },
];

// --- OCaml ---

/** OCaml 类型绑定：record → struct，variant → enum，其余为类型别名。 */
const ocamlTypeKind = (node: TsNode): SymbolKind => {
  const body = node.childForFieldName("body");
  return body?.type === "record_declaration" ? "struct" : body?.type === "variant_declaration" ? "enum" : "type_alias";
};

const ocamlRules: SymbolRule[] = [
  // `module Utils = struct ... end` / `module M : SIG = ...`：仅作用域
  { type: "module_binding", scopeOnly: true, items: simpleItems(firstChildOfType("module_name")) },
  { type: "module_type_definition", scopeOnly: true, items: simpleItems(firstChildOfType("module_type_name")) },
  {
    // `let f a b = ...`（有参数 → 函数）/ `let constant = 42`（无参数 → 常量）
    type: "let_binding",
    kind: "function",
    signaturePrefix: () => "let ",
    resolveKind: (node) => (node.namedChildren.some((kid) => kid.type === "parameter") ? "function" : "constant"),
    items: (node) => {
      const name = node.childForFieldName("pattern");
      if (!isNamedNode(name) || name.type !== "value_name") return null;
      const isFunction = node.namedChildren.some((kid) => kid.type === "parameter");
      return [{ name: name.text, body: isFunction ? lastNamedChild(node) : null, value: isFunction ? null : lastNamedChild(node) }];
    },
  },
  { type: "type_binding", resolveKind: ocamlTypeKind, items: simpleItems(fieldName("name"), fieldName("body")) },
  { type: "exception_definition", kind: "enum", items: simpleItems(firstDescendantOfType("constructor_name")) },
  // 接口文件：`val f : t` / `external ...` 没有函数体，整条声明作为签名
  { type: "value_specification", kind: "function", items: simpleItems(firstChildOfType("value_name")) },
  { type: "external", kind: "function", items: simpleItems(firstChildOfType("value_name")) },
  { type: "class_binding", kind: "class", container: true, signaturePrefix: () => "class ", items: simpleItems(firstChildOfType("class_name"), fieldName("body")) },
  {
    // `method private secret = ...` 为私有方法
    type: "method_definition",
    kind: "method",
    exported: (ctx) => !hasKeyword(ctx.declaration, "private"),
    items: simpleItems(firstChildOfType("method_name"), fieldName("body")),
  },
];

// --- ReScript ---

const rescriptTypeKind = (node: TsNode): SymbolKind => {
  const body = node.childForFieldName("body");
  return body?.type === "record_type" ? "struct" : body?.type === "variant_type" ? "enum" : "type_alias";
};

const rescriptRules: SymbolRule[] = [
  { type: "module_binding", scopeOnly: true, items: simpleItems(fieldName("name")) },
  {
    type: "let_binding",
    kind: "function",
    resolveKind: (node) => (fieldName("body")(node)?.type === "function" ? "function" : "constant"),
    // 箭头函数 `let f = a => body`：签名截止到箭头函数体之前（`let f = a =>`），哈希范围为其函数体
    items: (node) => {
      const pattern = fieldName("pattern")(node);
      const value = fieldName("body")(node);
      if (!isNamedNode(pattern) || !isNamedNode(value)) return null;
      if (value.type !== "function") return [{ name: pattern.text, body: null, value }];
      const block = fieldName("body")(value) ?? lastNamedDescendant(value);
      return [{ name: pattern.text, body: block, value: null, headerStop: block }];
    },
  },
  { type: "type_binding", resolveKind: rescriptTypeKind, items: simpleItems(fieldName("name"), fieldName("body")) },
  {
    // `@val external setTimeout: ... = "setTimeout"`：原始字符串为 value（不进签名）
    type: "external_declaration",
    kind: "function",
    items: (node) => simpleItems(firstChildOfType("value_identifier"), null, lastChildOfType("string"))(node),
  },
  { type: "exception_declaration", kind: "enum", items: simpleItems(firstDescendantOfType("variant_identifier")) },
];

// --- Haskell ---

/** module 头（`header {module, exports}`）导出列表中的名字；无导出列表（`module X where`）表示全部导出。 */
const haskellExportedNames = (root: TsNode): string[] | null => {
  const header = root.namedChildren.find((kid) => kid.type === "header" || kid.type === "module");
  const moduleNode = header?.childForFieldName("module") ?? header ?? null;
  const exports = (header?.childForFieldName("exports") ?? moduleNode?.childForFieldName("exports")) ?? null;
  return isNamedNode(exports) ? exports.descendantsOfType(["variable", "name"]).map((kid) => kid.text) : null;
};
const haskellExported = (ctx: SymbolContext): boolean => {
  // 类成员继承所在类的导出性
  if (ctx.scope.length > 0) return ctx.containerExported ?? true;
  let root = ctx.node;
  while (root.parent) root = root.parent;
  const names = haskellExportedNames(root);
  return names === null || names.includes(ctx.name);
};
const haskellNameOf = (node: TsNode): string | undefined => node.childForFieldName("name")?.text;

const haskellRules: SymbolRule[] = [
  // `module Demo.Service (...) where`：模块名由 `.` 分隔的 module_id 组成；仅作文件级作用域
  { type: "module", scopeOnly: true, fileScope: true, items: (node) => { const ids = node.descendantsOfType(["module_id"]); return ids.length ? [{ name: ids.map((kid) => kid.text).join("."), body: null, value: null }] : null; } },
  {
    // `data Point = Point { ... }`（含记录构造器 → struct）/ `data Tree a = Leaf | Node ...`（→ enum）
    type: "data_type",
    container: true,
    kind: "enum",
    resolveKind: (node) => (node.descendantsOfType(["record"]).length > 0 ? "struct" : "enum"),
    items: simpleItems(fieldName("name"), fieldName("constructors")),
  },
  { type: "newtype", kind: "struct", container: true, items: simpleItems(fieldName("name"), fieldName("constructor")) },
  { type: "type_synomym", kind: "type_alias", items: simpleItems(fieldName("name"), null, fieldName("type")) },
  { type: "class", kind: "interface", container: true, items: simpleItems(fieldName("name"), fieldName("declarations")) },
  {
    // `instance Shape Point where ...`：仅作用域（限定名 Shape.Point.area）
    type: "instance",
    scopeOnly: true,
    items: (node) => {
      const name = node.childForFieldName("name")?.text;
      if (!name) return null;
      const args = node.childForFieldName("patterns")?.descendantsOfType(["name", "variable"]).map((kid) => kid.text) ?? [];
      return [{ name: [name, ...args].join("."), body: null, value: null }];
    },
  },
  {
    // 顶层绑定 `constant = 42`：前置的同名 `signature`（`constant :: Int`）作为签名
    type: "bind",
    kind: "constant",
    resolveKind: (node) => (node.parent?.type === "instance_declarations" ? null : "constant"),
    items: (node) => {
      const annotation = precedingAnnotation(node, "signature", haskellNameOf);
      const match = node.childForFieldName("match") ?? lastNamedChild(node);
      // 有前置类型签名时签名取整条签名，绑定右侧改由 hashRange 覆盖
      return simpleItems(fieldName("name"))(node)?.map((item) => ({ ...item, value: annotation ? null : match, headerStart: annotation, headerStop: annotation ? node : null, hashRange: annotation && match ? [match.startIndex, node.endIndex] : undefined })) ?? null;
    },
  },
  {
    // 函数等式 `foo x = x + 1 where ...`：前置的同名 `signature` 作为签名；哈希范围覆盖等式右侧与 where 绑定
    type: "function",
    kind: "function",
    exported: (ctx) => (ctx.scope.length > 0 ? (ctx.containerExported ?? true) : haskellExported(ctx)),
    items: (node) => {
      const name = node.childForFieldName("name");
      if (!isNamedNode(name)) return null;
      const match = node.childForFieldName("match");
      const annotation = node.parent?.type === "instance_declarations" ? null : precedingAnnotation(node, "signature", haskellNameOf);
      return [{ name: name.text, body: null, value: null, headerStart: annotation, headerStop: annotation ? node : match, hashRange: match ? [match.startIndex, node.endIndex] : undefined }];
    },
  },
  {
    // 类方法签名 `area :: a -> Double`（class 体内）
    type: "signature",
    kind: "function",
    exported: (ctx) => ctx.containerExported ?? true,
    items: (node) => (node.parent?.type === "class_declarations" ? simpleItems(fieldName("name"))(node) : null),
  },
];

// --- Erlang ---
// tree-sitter-erlang：函数为 `fun_decl > function_clause {name, args, body}`（多子句时一个 fun_decl 含多个 function_clause）。

/** `-export([...])` 列出的函数名（不区分元数）。 */
const erlangExported = (ctx: SymbolContext): boolean => {
  let root: TsNode | null = ctx.node;
  while (root?.parent) root = root.parent;
  return (
    root?.namedChildren.some((form) => form.type === "export_attribute" && form.descendantsOfType(["atom"]).some((atom) => atom.text === ctx.name)) ?? false
  );
};

const erlangRules: SymbolRule[] = [
  {
    // 函数 `name(Args) -> Body.`：签名取首个子句的头部，哈希范围覆盖全部子句的函数体
    type: "fun_decl",
    kind: "function",
    exported: erlangExported,
    items: (node) => {
      const clause = firstChildOfType("function_clause")(node);
      const name = clause?.childForFieldName("name");
      const body = clause?.childForFieldName("body");
      if (!isNamedNode(name) || !isNamedNode(body)) return null;
      // 签名取首个子句的头部（`->` 为 clause_body 的首个记号，签名截止到 clause_body 之前），哈希范围覆盖全部子句的函数体
      return [{ name: name.text, body: null, value: null, headerStop: body, hashRange: [body.startIndex, node.endIndex] }];
    },
  },
  {
    // 宏 `-define(MAX_RETRIES, 10).`
    type: "pp_define",
    kind: "constant",
    items: (node) => {
      const lhs = node.childForFieldName("lhs");
      const name = lhs?.descendantsOfType(["var", "atom"])[0];
      const replacement = node.childForFieldName("replacement");
      return name && isNamedNode(replacement) ? [{ name: name.text, body: null, value: replacement, headerStop: previousSiblingOf(replacement) }] : null;
    },
  },
  { type: "record_decl", kind: "struct", container: true, items: simpleItems(fieldName("name"), null) },
  { type: "type_alias", kind: "type_alias", items: simpleItems(within(fieldName("name"), firstChildOfType("atom")), null, fieldName("ty")) },
  { type: "opaque", kind: "type_alias", items: simpleItems(within(fieldName("name"), firstChildOfType("atom")), null, fieldName("ty")) },
  {
    // `-spec f(a, b) -> c.`：类型规格单独成符号（name/arity），规格变化视为签名变更
    type: "spec",
    kind: "type_alias",
    items: (node) => {
      const fun = fieldName("fun")(node);
      const arity = node.descendantsOfType(["expr_args"])[0]?.namedChildren.filter((kid) => kid.type === "call" || kid.type === "var").length;
      return fun ? [{ name: arity === undefined ? fun.text : `${fun.text}/${arity}`, body: null, value: null }] : null;
    },
  },
];

// --- Clojure ---
// 一切皆 `list_lit {value=...}`：按首个 sym_lit（头部）区分 defn / def / defprotocol / defrecord 等形式。

const CLOJURE_FUNCTION_HEADS = new Set(["defn", "defn-", "defmacro", "defmacro-", "defmulti", "defmethod", "deftest", "deftest-", "defspec"]);
const CLOJURE_CONSTANT_HEADS = new Set(["def", "defonce", "defconst"]);
const CLOJURE_CONTAINERS: ReadonlyMap<string, SymbolKind> = new Map([
  ["defprotocol", "interface"],
  ["definterface", "interface"],
  ["defrecord", "struct"],
  ["deftype", "struct"],
]);
const cljSymbolName = (node: TsNode | null): string | null => (isNamedNode(node) && node.childForFieldName("name")?.text) || null;
/** 符号带 `^:private` 元数据即为私有。 */
const cljIsPrivate = (symbol: TsNode | null): boolean => !!symbol?.descendantsOfType(["kwd_name"]).some((kwd) => kwd.text === "private");
const clojureHead = (node: TsNode): string | null => cljSymbolName(listValues(node)[0] ?? null);

const clojureItems = (node: TsNode): ResolvedItem[] | null => {
  const values = listValues(node);
  const head = cljSymbolName(values[0] ?? null);
  const [target, ...rest] = values.slice(1);
  const name = cljSymbolName(target);
  if (!head || !name) return null;
  if (head === "defmethod") return [{ name: rest[0] ? `${name}/${rest[0].text}` : name, body: null, value: null, headerStop: rest[0] ? nextSiblingOf(rest[0]) : target, hashRange: [target.endIndex, node.endIndex] }];
  if (CLOJURE_FUNCTION_HEADS.has(head)) {
    // (defn name docstring? [params] body...)：签名截止到参数向量之后，哈希范围覆盖其后的全部函数体
    const paramsIndex = rest.findIndex((kid) => kid.type === "vec_lit");
    const params = paramsIndex >= 0 ? rest[paramsIndex] : null;
    return [{ name, body: null, value: null, headerStop: params ? nextSiblingOf(params) : nextSiblingOf(target), hashRange: [params ? params.endIndex : target.endIndex, node.endIndex] }];
  }
  if (CLOJURE_CONSTANT_HEADS.has(head)) return [{ name, body: null, value: rest[0] ?? null }];
  if (CLOJURE_CONTAINERS.has(head)) return [{ name, body: null, value: null, headerStop: nextSiblingOf(target), hashRange: [target.endIndex, node.endIndex] }];
  return null;
};

const clojureRules: SymbolRule[] = [
  {
    type: "list_lit",
    kind: "constant",
    container: (node) => { const head = clojureHead(node); return head !== null && CLOJURE_CONTAINERS.has(head); },
    resolveKind: (node) => {
      const head = clojureHead(node);
      const parentHead = node.parent?.type === "list_lit" ? clojureHead(node.parent) : null;
      // 协议 / 接口内的 `(method [this])` 形式为方法声明
      if (parentHead === "defprotocol" || parentHead === "definterface") return "function";
      return head !== null && (CLOJURE_FUNCTION_HEADS.has(head) || head === "defmethod") ? "function" : head !== null && CLOJURE_CONTAINERS.has(head) ? (CLOJURE_CONTAINERS.get(head) ?? null) : head !== null && CLOJURE_CONSTANT_HEADS.has(head) ? "constant" : null;
    },
    exported: (ctx) => {
      const values = listValues(ctx.declaration);
      const head = cljSymbolName(values[0] ?? null) ?? "";
      return !head.endsWith("-") && !cljIsPrivate(values[1] ?? null);
    },
    items: (node) => {
      const parentHead = node.parent?.type === "list_lit" ? clojureHead(node.parent) : null;
      if (parentHead === "defprotocol" || parentHead === "definterface") {
        const head = listValues(node)[0];
        return head ? [{ name: head.childForFieldName("name")?.text ?? "", body: null, value: null, headerStart: head, hashRange: [head.endIndex, node.endIndex] }] : null;
      }
      // 签名从头部符号开始（不带左括号）
      return clojureItems(node)?.map((item) => ({ ...item, headerStart: listValues(node)[0] ?? null })) ?? null;
    },
  },
];

// --- PowerShell ---

/** 类成员的 `hidden` / `static` 属性节点文本。 */
const psAttributes = (node: TsNode): string[] => node.namedChildren.filter((kid) => kid.type === "class_attribute").map((kid) => kid.text);
/** 函数体 script_block 顶层的 `param(...)` 块（函数的参数表）。 */
const psFunctionParamBlock = (node: TsNode): TsNode | null =>
  firstChildOfType("script_block")(node)?.namedChildren.find((kid) => kid.type === "param_block") ?? null;

const powershellRules: SymbolRule[] = [
  {
    // 类 / 枚举：签名截止到名字之后（`class Service`），成员为各自符号
    type: "class_statement",
    kind: "class",
    container: true,
    items: (node) => { const name = firstChildOfType("simple_name")(node); return name ? [{ name: name.text, body: null, value: null, headerStop: nextSiblingOf(name) }] : null; },
  },
  {
    type: "enum_statement",
    kind: "enum",
    container: true,
    items: (node) => { const name = firstChildOfType("simple_name")(node); return name ? [{ name: name.text, body: null, value: null, headerStop: nextSiblingOf(name) }] : null; },
  },
  {
    // 成员方法 `class_method_definition {class_attribute*, type_literal?, simple_name, 参数表, script_block}`
    type: "class_method_definition",
    kind: "method",
    exported: (ctx) => !psAttributes(ctx.declaration).includes("hidden"),
    items: simpleItems(firstChildOfType("simple_name"), firstChildOfType("script_block")),
  },
  {
    // 类属性：仅 `static` 按常量输出
    type: "class_property_definition",
    kind: "constant",
    exported: (ctx) => !psAttributes(ctx.declaration).includes("hidden"),
    items: (node) => {
      if (!psAttributes(node).includes("static")) return null;
      const name = firstChildOfType("variable")(node);
      const value = firstChildOfType("logical_expression")(node);
      return name ? [{ name: name.text.replace(/^\$/, ""), body: null, value }] : null;
    },
  },
  {
    // `function Name { param(...) ... }`：有 param 块时签名 = `function Name param(...)`（param 块为 script_block 的首个直接子节点），函数体为 script_block
    type: "function_statement",
    kind: "function",
    signaturePrefix: (node) => (psFunctionParamBlock(node) ? `function ${firstChildOfType("function_name")(node)?.text ?? ""} ` : ""),
    items: (node) => {
      const name = firstChildOfType("function_name")(node);
      const block = firstChildOfType("script_block")(node);
      if (!name) return null;
      const paramBlock = psFunctionParamBlock(node);
      // 有 param 块：签名 = 前缀 `function Name ` + param 块文本，哈希范围覆盖整个 script_block
      return paramBlock
        ? [{ name: name.text, body: null, value: null, headerStart: paramBlock, headerEnd: paramBlock.endIndex, hashRange: block ? [block.startIndex, block.endIndex] : undefined }]
        : [{ name: name.text, body: block, value: null }];
    },
  },
];

// --- Perl ---

const perlExported = (ctx: SymbolContext): boolean => !underscoreIsPrivate(ctx.name);

const perlRules: SymbolRule[] = [
  {
    type: "package_statement",
    scopeOnly: true,
    items: (node) => { const name = fieldName("name")(node); return name ? [{ name: name.text.replace(/::/g, "."), body: null, value: null }] : null; },
  },
  { type: "subroutine_declaration_statement", kind: "function", exported: perlExported, items: simpleItems(fieldName("name"), fieldName("body")) },
  {
    // `use constant MAX_RETRIES => 10;`
    type: "use_statement",
    kind: "constant",
    items: (node) => {
      if (fieldName("module")(node)?.text !== "constant") return null;
      const name = firstDescendantOfType("autoquoted_bareword")(node);
      const list = firstDescendantOfType("list_expression")(node);
      const arrow = list ? nextSiblingOf(name ?? node) : null;
      return name && list ? [{ name: name.text, body: null, value: namedChildOtherThan(list, name), headerStop: arrow && !arrow.isNamed ? arrow : null }] : null;
    },
  },
  {
    // 顶层 `our $VERSION = '1.00';`：带 `our` 声明的标量赋值
    type: "assignment_expression",
    kind: "constant",
    items: (node) => {
      if (node.parent?.type !== "expression_statement" || node.parent.parent?.type !== "source_file") return null;
      const target = node.childForFieldName("left");
      if (target?.type !== "variable_declaration" || !hasKeyword(target, "our")) return null;
      const name = firstDescendantOfType("varname")(target);
      return name ? [{ name: name.text, body: null, value: node.childForFieldName("right") }] : null;
    },
  },
];

// --- Solidity ---

/** 导出性：public / external 导出，private / internal 私有；类型声明（contract / interface / library / struct / enum）始终导出。 */
const SOLIDITY_MEMBER_TYPES = new Set(["function_definition", "modifier_definition", "state_variable_declaration", "constructor_definition", "fallback_receive_definition"]);
const solidityExported = (ctx: SymbolContext): boolean => {
  const visibility = ctx.declaration.namedChildren.find((kid) => kid.type === "visibility")?.text ?? "";
  if (visibility === "public" || visibility === "external") return true;
  if (visibility === "private" || visibility === "internal") return false;
  return !SOLIDITY_MEMBER_TYPES.has(ctx.declaration.type);
};

const solidityRules: SymbolRule[] = [
  ...([ ["contract_declaration", "class"], ["interface_declaration", "interface"], ["library_declaration", "class"], ["struct_declaration", "struct"], ["enum_declaration", "enum"]] as const).map(
    ([type, kind]): SymbolRule => ({ type, kind, container: true, items: simpleItems(fieldName("name"), fieldName("body")) }),
  ),
  { type: "function_definition", kind: "function", exported: solidityExported, items: simpleItems(fieldName("name"), fieldName("body")) },
  { type: "modifier_definition", kind: "function", exported: solidityExported, items: simpleItems(fieldName("name"), fieldName("body")) },
  { type: "constructor_definition", kind: "method", items: (node) => [{ name: "constructor", body: node.childForFieldName("body"), value: null }] },
  {
    type: "fallback_receive_definition",
    kind: "method",
    items: (node) => {
      const head = node.children[0]?.text ?? "";
      return head === "receive" || head === "fallback" ? [{ name: head, body: node.childForFieldName("body"), value: null }] : null;
    },
  },
  { type: "event_definition", kind: "function", items: simpleItems(fieldName("name")) },
  { type: "error_declaration", kind: "function", items: simpleItems(fieldName("name")) },
  {
    // 仅 `constant` 状态变量按常量输出
    type: "state_variable_declaration",
    kind: "constant",
    exported: solidityExported,
    items: (node) => (hasKeyword(node, "constant") ? simpleItems(fieldName("name"), null, fieldName("value"))(node) : null),
  },
];

// --- GraphQL ---
// 定义外层包着 definition / type_system_definition / type_definition 等透明包裹节点。

const GRAPHQL_WRAPPERS = ["definition", "type_system_definition", "type_definition", "executable_definition", "type_system_extension"];
const GRAPHQL_TYPE_KINDS: ReadonlyArray<readonly [string, SymbolKind]> = [
  ["object_type_definition", "class"],
  ["object_type_extension", "class"],
  ["interface_type_definition", "interface"],
  ["interface_type_extension", "interface"],
  ["input_object_type_definition", "struct"],
  ["input_object_type_extension", "struct"],
  ["enum_type_definition", "enum"],
  ["enum_type_extension", "enum"],
  ["union_type_definition", "interface"],
  ["union_type_extension", "interface"],
  ["scalar_type_definition", "type_alias"],
  ["scalar_type_extension", "type_alias"],
  ["schema_definition", "interface"],
  ["schema_extension", "interface"],
];

/** GraphQL 的 name 不是字段而是直接子节点（匿名 operation 没有它）。 */
const graphqlName: NodeSelector = (node) => node.childForFieldName("name") ?? firstChildOfType("name")(node);

const graphqlRules: SymbolRule[] = [
  ...GRAPHQL_TYPE_KINDS.map(([type, kind]): SymbolRule => ({
    type,
    kind,
    container: !kind.startsWith("type_alias") && !type.startsWith("union"),
    items: (node) => {
      const name = graphqlName(node);
      if (!isNamedNode(name)) return type.startsWith("schema") ? [{ name: "schema", body: null, value: null, headerStop: node.namedChildren[1] ?? null }] : null;
      // 签名从类型关键字开始（跳过 description），截止到名字之后（`type User implements Node` / `enum Role`）
      const descriptionIndex = node.children.findIndex((kid) => kid.type === "description");
      return [{ name: name.text, body: null, value: null, headerStart: descriptionIndex >= 0 ? node.children[descriptionIndex + 1] ?? null : null, headerStop: nextSiblingOf(name) }];
    },
  })),
  {
    // 字段：带参数的（查询 / 变更字段）按方法，无参数的按常量；签名从字段名开始（不含 description）
    type: "field_definition",
    kind: "constant",
    resolveKind: (node) => (firstChildOfType("arguments_definition")(node) ? "function" : "constant"),
    items: (node) => { const name = graphqlName(node); return name ? [{ name: name.text, body: null, value: null, headerStart: name }] : null; },
  },
  { type: "enum_value_definition", kind: "constant", items: simpleItems(firstChildOfType("enum_value")) },
  { type: "directive_definition", kind: "function", items: simpleItems(graphqlName) },
  // 查询 / 变更 / 片段（可执行文档）：签名取定义头，选择集为函数体
  { type: "operation_definition", kind: "function", items: simpleItems(graphqlName, fieldName("selection_set")) },
  { type: "fragment_definition", kind: "function", items: simpleItems(graphqlName, fieldName("selection_set")) },
];

// --- Protocol Buffers ---

const protoRules: SymbolRule[] = [
  { type: "message", kind: "struct", container: true, items: simpleItems(firstChildOfType("message_name"), firstChildOfType("message_body")) },
  { type: "enum", kind: "enum", container: true, items: simpleItems(firstChildOfType("enum_name"), firstChildOfType("enum_body")) },
  {
    // service 没有独立的 body 节点（rpc 为直接子节点）：签名截止到名字之后
    type: "service",
    kind: "interface",
    container: true,
    items: (node) => { const name = firstChildOfType("service_name")(node); return name ? [{ name: name.text, body: null, value: null, headerStop: nextSiblingOf(name) }] : null; },
  },
  { type: "rpc", kind: "function", items: simpleItems(firstChildOfType("rpc_name")) },
  // 字段 / 枚举值作为常量（字段编号与类型即签名的一部分）
  { type: "field", kind: "constant", items: simpleItems(firstChildOfType("identifier")) },
  { type: "enum_field", kind: "constant", items: simpleItems(firstChildOfType("identifier")) },
];

// --- SQL ---

/** DDL 对象名：表 / 视图 / 函数 / 存储过程取 `object_reference {name}`；TRIGGER / INDEX / SCHEMA / SEQUENCE / TYPE 取关键字后的首个 identifier。 */
const sqlObjectName = (node: TsNode): TsNode | null => {
  const reference = firstDescendantOfType("object_reference")(node);
  if (!reference || node.type === "create_trigger" || node.type === "create_index" || node.type === "create_schema" || node.type === "create_sequence" || node.type === "create_type") {
    return firstDescendantOfType("identifier")(node);
  }
  return reference.childForFieldName("name") ?? firstChildOfType("identifier")(reference);
};

const sqlRules: SymbolRule[] = [
  { type: "create_table", kind: "struct", container: true, items: simpleItems(sqlObjectName, firstChildOfType("column_definitions")) },
  {
    // 列定义只在 CREATE TABLE 容器内成符号（ALTER TABLE ... ADD COLUMN 的列由语句本身的变更体现）
    type: "column_definition",
    kind: "constant",
    resolveKind: (node) => {
      for (let parent = node.parent; parent; parent = parent.parent) if (parent.type === "create_table") return "constant";
      return null;
    },
    items: simpleItems(fieldName("name")),
  },
  { type: "create_view", kind: "struct", items: simpleItems(sqlObjectName, null, firstChildOfType("create_query")) },
  { type: "create_materialized_view", kind: "struct", items: simpleItems(sqlObjectName) },
  { type: "create_function", kind: "function", items: simpleItems(sqlObjectName, firstChildOfType("function_body")) },
  { type: "create_procedure", kind: "function", items: simpleItems(sqlObjectName, firstChildOfType("procedure_body")) },
  { type: "create_trigger", kind: "function", items: simpleItems(sqlObjectName) },
  { type: "create_type", kind: "type_alias", items: simpleItems(sqlObjectName) },
  { type: "create_index", kind: "constant", items: simpleItems(sqlObjectName) },
  { type: "create_schema", kind: "constant", items: simpleItems(sqlObjectName) },
  { type: "create_sequence", kind: "constant", items: simpleItems(sqlObjectName) },
];

// --- Prisma ---

const prismaRules: SymbolRule[] = [
  ...([["model_declaration", "class"], ["view_declaration", "class"], ["datasource_declaration", "struct"], ["generator_declaration", "struct"], ["enum_declaration", "enum"]] as const).map(
    ([type, kind]): SymbolRule => ({ type, kind, container: true, items: simpleItems(firstChildOfType("identifier"), firstChildOfType("statement_block", "enum_block")) }),
  ),
  { type: "column_declaration", kind: "constant", items: simpleItems(firstChildOfType("identifier")) },
  { type: "type_declaration", kind: "type_alias", items: simpleItems(firstChildOfType("identifier"), null, lastChildOfType("column_type")) },
];

// --- HCL / Terraform ---

/** 块标签字符串的纯文本（含插值的动态标签返回 null）。 */
const hclLabelText = (label: TsNode): string | null => {
  if (label.type !== "string_lit" || label.descendantsOfType(["template_interpolation"]).length > 0) return null;
  const parts = label.descendantsOfType(["template_literal"]);
  return parts.map((kid) => kid.text).join("");
};
/** 块名：`resource "aws_instance" "web"` → `resource.aws_instance.web`。 */
const hclBlockName = (node: TsNode): string | null => {
  const type = firstChildOfType("identifier")(node)?.text ?? null;
  if (!type) return null;
  const labels: string[] = [];
  for (const label of node.namedChildren.filter((kid) => kid.type === "string_lit")) {
    const text = hclLabelText(label);
    if (text === null) return null;
    labels.push(text);
  }
  return [type, ...labels].join(".");
};
/** resource / data 块内的属性是资源配置细节，不单独成符号（由块本身的哈希覆盖）。 */
const HCL_ATTRIBUTE_HOSTS = new Set(["resource", "data"]);

const hclRules: SymbolRule[] = [
  {
    type: "block",
    kind: "class",
    container: true,
    items: (node) => { const name = hclBlockName(node); return name ? [{ name, body: firstChildOfType("body")(node), value: null }] : null; },
  },
  {
    // 属性 `name = expr`：宿主为 variable / locals / output / module / provider / terraform 等块时按常量输出
    type: "attribute",
    kind: "constant",
    items: (node) => {
      const host = node.parent?.parent;
      const hostName = host ? hclBlockName(host) : null;
      if (!host || host.type !== "block" || hostName === null || HCL_ATTRIBUTE_HOSTS.has(hostName.split(".")[0])) return null;
      return simpleItems(firstChildOfType("identifier"), null, firstChildOfType("expression"))(node);
    },
  },
];

// --- CMake ---

/** CMake `function_def` / `macro_def`：首个命名子节点为 function_command / macro_command，其后为函数体命令。 */
const cmakeFunctionItems = (node: TsNode): ResolvedItem[] | null => {
  const command = node.namedChildren[0];
  const argument = firstChildOfType("argument_list")(command ?? node)?.namedChildren[0];
  const name = argument ? (argument.namedChildren[0] ?? argument).text.replace(/^["']|["']$/g, "") : null;
  if (!name) return null;
  const firstStatement = node.namedChildren[1] ?? null;
  return [{ name, body: firstStatement, value: null }];
};
const CMAKE_CONSTANT_COMMANDS = new Set(["set", "option", "project"]);

const cmakeRules: SymbolRule[] = [
  ...(["function_def", "macro_def"] as const).map((type): SymbolRule => ({ type, kind: "function", items: cmakeFunctionItems })),
  {
    // `set(VAR ...)` / `option(...)` / `project(...)` → 常量（整条命令即签名）
    type: "normal_command",
    kind: "constant",
    resolveKind: (node) => (CMAKE_CONSTANT_COMMANDS.has(node.namedChildren[0]?.text ?? "") ? "constant" : null),
    items: (node) => {
      const argument = firstChildOfType("argument_list")(node)?.namedChildren[0];
      const name = argument ? (argument.namedChildren[0] ?? argument).text.replace(/^["']|["']$/g, "") : null;
      return name ? [{ name, body: null, value: null }] : null;
    },
  },
];

// --- Make ---

const makeRules: SymbolRule[] = [
  {
    // 规则 `target: deps \n\trecipe`：模式规则（含 %）与特殊目标（.PHONY 等）不输出
    type: "rule",
    kind: "function",
    items: (node) => {
      const target = firstChildOfType("targets")(node)?.namedChildren[0];
      if (!target || /^[.%]/.test(target.text)) return null;
      return [{ name: target.text, body: firstChildOfType("recipe")(node), value: null }];
    },
  },
  {
    // 变量 `NAME := value` / `NAME ?= value`：签名到赋值操作符为止，value 由 hashRange 覆盖
    type: "variable_assignment",
    kind: "constant",
    items: (node) => {
      const name = fieldName("name")(node);
      const value = fieldName("value")(node);
      return name ? [{ name: name.text, body: null, value: null, headerStop: node.childForFieldName("operator"), hashRange: value ? [value.startIndex, value.endIndex] : undefined }] : null;
    },
  },
];

// --- Nix ---

const nixRules: SymbolRule[] = [
  {
    // 属性绑定 `name = expr;`：属性集为容器（子绑定限定到它），函数为函数，其余为常量；带插值的动态属性名不输出
    type: "binding",
    kind: "constant",
    container: (node) => fieldName("expression")(node)?.type === "attrset_expression",
    resolveKind: (node) => {
      const expression = fieldName("expression")(node);
      if (expression?.type === "attrset_expression") return "struct";
      return expression?.type === "function_expression" || expression?.type === "parenthesized_expression" ? "function" : "constant";
    },
    items: (node) => {
      const path = fieldName("attrpath")(node);
      if (!path || path.namedChildren.some((kid) => kid.type !== "identifier")) return null;
      return [{ name: path.namedChildren.map((kid) => kid.text).join("."), body: fieldName("expression")(node), value: null }];
    },
  },
];

// --- R ---

const R_ASSIGNMENT_OPERATORS = new Set(["<-", "<<-", "="]);
const R_CLASS_FACTORIES = new Set(["setClass", "setRefClass", "setClassUnion"]);
const R_GENERIC_FACTORIES = new Set(["setGeneric", "setMethod"]);

/** R 字符串实参的纯文本（`setClass("Circle", ...)`）。 */
const rStringArgument = (node: TsNode, index: number): string | null => {
  const argument = firstDescendantOfType("arguments")(node)?.namedChildren.filter((kid) => kid.type === "argument")[index];
  return (argument ? firstDescendantOfType("string_content")(argument) : null)?.text ?? null;
};
/** 顶层 `x <- value` 赋值：binary_operator {lhs, operator, rhs}。 */
const rTopLevelAssignment = (node: TsNode): { target: TsNode; value: TsNode; operator: TsNode } | null => {
  if (node.parent?.type !== "program") return null;
  const operator = node.childForFieldName("operator");
  const target = node.childForFieldName("lhs");
  const value = node.childForFieldName("rhs");
  return operator && R_ASSIGNMENT_OPERATORS.has(operator.text) && isNamedNode(target) && target.type === "identifier" && isNamedNode(value) ? { target, value, operator } : null;
};
/** 右值为类工厂调用（`Circle <- setClass("Circle", ...)`）。 */
const rIsClassFactory = (value: TsNode): boolean => value.type === "call" && value.childForFieldName("function")?.type === "identifier" && R_CLASS_FACTORIES.has(value.childForFieldName("function")?.text ?? "");

const rRules: SymbolRule[] = [
  {
    // `helper <- function(x) {...}` → 函数；`MAX_RETRIES <- 10L` → 常量（全大写约定）
    type: "binary_operator",
    kind: "function",
    resolveKind: (node) => {
      const assignment = rTopLevelAssignment(node);
      if (!assignment) return null;
      if (assignment.value.type === "function_definition") return "function";
      return rIsClassFactory(assignment.value) ? "class" : SCREAMING_SNAKE.test(assignment.target.text.replace(/^`|`$/g, "")) ? "constant" : null;
    },
    items: (node) => {
      const assignment = rTopLevelAssignment(node);
      if (!assignment) return null;
      const isFunction = assignment.value.type === "function_definition";
      // 函数签名截止到参数表之后（`helper <- function(x)`），函数体由 hashRange 覆盖
      const parameters = isFunction ? firstDescendantOfType("parameters")(assignment.value) : null;
      if (rIsClassFactory(assignment.value)) return [{ name: assignment.target.text.replace(/^`|`$/g, ""), body: null, value: null, headerStop: assignment.operator, hashRange: [assignment.value.startIndex, assignment.value.endIndex] }];
      return [
        {
          name: assignment.target.text.replace(/^`|`$/g, ""),
          body: null,
          value: null,
          headerStop: parameters ? nextSiblingOf(parameters) : assignment.operator,
          hashRange: [assignment.value.startIndex, assignment.value.endIndex],
        },
      ];
    },
  },
  {
    // `setGeneric("area", ...)` / `setMethod("area", "Circle", ...)` / `setClass("Circle", ...)`
    type: "call",
    kind: "function",
    resolveKind: (node) => {
      const head = node.childForFieldName("function");
      if (node.parent?.type !== "program" || head?.type !== "identifier") return null;
      return R_CLASS_FACTORIES.has(head.text) ? "class" : R_GENERIC_FACTORIES.has(head.text) ? "function" : null;
    },
    items: (node) => {
      const head = node.childForFieldName("function")?.text ?? "";
      const first = rStringArgument(node, 0);
      if (!first || !(R_CLASS_FACTORIES.has(head) || R_GENERIC_FACTORIES.has(head))) return null;
      const second = head === "setMethod" ? rStringArgument(node, 1) : null;
      // 签名截止到实参表（`setGeneric("area"` / `setMethod("area", "Circle"`），工厂函数体由 hashRange 覆盖
      // setGeneric 截止到首个实参之后，setMethod 截止到第二个实参之后
      const argumentsNode = firstDescendantOfType("arguments")(node);
      const lastArgument = argumentsNode?.namedChildren.filter((kid) => kid.type === "argument")[head === "setMethod" && second ? 1 : 0] ?? null;
      const cut = lastArgument ? nextSiblingOf(lastArgument) : null;
      return [{ name: second ? `${first}.${second}` : first, body: null, value: null, headerStop: cut, hashRange: cut ? [cut.endIndex, node.endIndex] : undefined }];
    },
  },
];

// --- Julia ---

/** Julia 函数 / 宏签名：`function name(args)::T` 的 signature 内为 call_expression（或裸标识符），支持 `Module.fn`。 */
const juliaItems = (node: TsNode, ctx: SymbolContext): ResolvedItem[] | null => {
  const signature = firstChildOfType("signature")(node);
  const call = signature?.descendantsOfType(["call_expression"])[0] ?? null;
  const target = call ? call.namedChildren.find((kid) => kid.type === "identifier" || kid.type === "field_expression") ?? null : signature?.type === "identifier" ? signature : null;
  if (!target) return null;
  // `function Demo.inner(p)` 定义的是当前模块的 inner：去掉与最近作用域重合的前缀
  const fullName = target.descendantsOfType(["identifier"]).map((kid) => kid.text).join(".");
  const scopeName = ctx.scope.at(-1);
  return [{ name: scopeName && fullName.startsWith(`${scopeName}.`) ? fullName.slice(scopeName.length + 1) : fullName, body: firstChildOfType("block")(node), value: null }];
};

const juliaRules: SymbolRule[] = [
  { type: "module_definition", scopeOnly: true, items: simpleItems(fieldName("name")) },
  { type: "struct_definition", kind: "struct", container: true, items: simpleItems(within(firstChildOfType("type_head"), firstChildOfType("identifier")), firstChildOfType("block")) },
  { type: "abstract_definition", kind: "interface", items: simpleItems(within(firstChildOfType("type_head"), firstChildOfType("identifier"))) },
  { type: "primitive_definition", kind: "struct", items: simpleItems(within(firstChildOfType("type_head"), firstChildOfType("identifier"))) },
  { type: "function_definition", kind: "function", items: juliaItems },
  { type: "macro_definition", kind: "function", items: juliaItems },
  {
    // 模块顶层的短形式函数 `f(a, b) = a * b` 与全局赋值 `x = 1`（函数体内的赋值为嵌套，不输出）
    type: "assignment",
    kind: "function",
    resolveKind: (node) => {
      const target = node.namedChildren[0];
      return target?.type === "call_expression" ? "function" : target?.type === "identifier" ? "constant" : null;
    },
    items: (node) => {
      const target = node.namedChildren[0];
      const value = lastNamedChild(node);
      const operator = firstChildOfType("operator")(node);
      const callee = target?.type === "call_expression" ? target.namedChildren.find((kid) => kid.type === "identifier" || kid.type === "field_expression") ?? null : target;
      return callee && value ? [{ name: callee.descendantsOfType(["identifier"]).map((kid) => kid.text).join("."), body: null, value: null, headerStop: operator, hashRange: [value.startIndex, value.endIndex] }] : null;
    },
  },
  {
    // `const MAX_ITEMS = 10`
    type: "const_statement",
    kind: "constant",
    items: (node) => {
      const assignment = firstChildOfType("assignment")(node);
      const target = assignment?.namedChildren[0];
      const value = assignment ? lastNamedChild(assignment) : null;
      return target?.type === "identifier" && value ? [{ name: target.text, body: null, value: null, headerStop: firstChildOfType("operator")(assignment ?? node), hashRange: [value.startIndex, value.endIndex] }] : null;
    },
  },
];

// --- Nim ---
// 名字为 `exported_symbol > identifier`（带 `*` 即导出）或 identifier（模块私有）。

const NIM_PROC_TYPES = ["proc_declaration", "func_declaration", "method_declaration", "iterator_declaration", "template_declaration", "macro_declaration", "converter_declaration"];
const nimName = (node: TsNode | null | undefined): TsNode | null => (node ? firstChildOfType("identifier")(node) ?? node : null);
const nimExported = (ctx: SymbolContext): boolean => {
  const node = ctx.declaration;
  const raw = NIM_PROC_TYPES.includes(node.type)
    ? node.childForFieldName("name")
    : node.type === "type_declaration"
      ? firstChildOfType("type_symbol_declaration")(node)?.childForFieldName("name")
      : within(firstDescendantOfType("symbol_declaration"), (declaration) => declaration.childForFieldName("name"))(node);
  return raw?.type === "exported_symbol";
};

const nimRules: SymbolRule[] = [
  ...NIM_PROC_TYPES.map((type): SymbolRule => ({
    type,
    kind: "function",
    exported: nimExported,
    items: (node) => {
      const name = nimName(node.childForFieldName("name"));
      return name ? [{ name: name.text, body: node.childForFieldName("body"), value: null }] : null;
    },
  })),
  {
    // `type Point* = object ...`：object → struct，ref object → class，enum → enum，其余为类型别名
    type: "type_declaration",
    kind: "type_alias",
    container: true,
    exported: nimExported,
    resolveKind: (node) =>
      node.descendantsOfType(["object_declaration"]).length > 0
        ? node.descendantsOfType(["ref_type"]).length > 0
          ? "class"
          : "struct"
        : node.descendantsOfType(["enum_declaration"]).length > 0
          ? "enum"
          : "type_alias",
    items: (node) => {
      const declaration = firstChildOfType("type_symbol_declaration")(node);
      const name = nimName(declaration?.childForFieldName("name"));
      const body = namedChildOtherThan(node, declaration);
      return name && body ? [{ name: name.text, body, value: null }] : null;
    },
  },
  {
    // 仅 `const` 段内的声明按常量输出（let / var 段不输出）
    type: "variable_declaration",
    kind: "constant",
    exported: nimExported,
    items: (node) => {
      if (node.parent?.type !== "const_section") return null;
      const name = nimName(firstDescendantOfType("symbol_declaration")(node)?.childForFieldName("name"));
      return name ? [{ name: name.text, body: null, value: node.childForFieldName("value") }] : null;
    },
  },
];

// --- Gleam ---

const gleamExported = (ctx: SymbolContext): boolean => ctx.declaration.namedChildren[0]?.type === "visibility_modifier";
const gleamName: NodeSelector = (node) => within(firstChildOfType("type_name"), fieldName("name"))(node) ?? fieldName("name")(node);

const gleamRules: SymbolRule[] = [
  { type: "constant", kind: "constant", exported: gleamExported, items: simpleItems(fieldName("name"), null, fieldName("value")) },
  { type: "type_alias", kind: "type_alias", exported: gleamExported, items: simpleItems(gleamName, null, firstChildOfType("type")) },
  { type: "type_definition", kind: "enum", container: true, exported: gleamExported, items: simpleItems(gleamName, firstChildOfType("data_constructors")) },
  { type: "function", kind: "function", exported: gleamExported, items: simpleItems(fieldName("name"), fieldName("body")) },
  { type: "external_function", kind: "function", exported: gleamExported, items: simpleItems(fieldName("name")) },
];

// --- D ---

const dRules: SymbolRule[] = [
  ...([["struct_declaration", "struct"], ["class_declaration", "class"], ["interface_declaration", "interface"], ["union_declaration", "struct"], ["enum_declaration", "enum"]] as const).map(
    ([type, kind]): SymbolRule => ({ type, kind, container: true, items: simpleItems(firstChildOfType("identifier"), firstChildOfType("aggregate_body")) }),
  ),
  {
    type: "alias_declaration",
    kind: "type_alias",
    items: (node) => {
      const initializer = firstChildOfType("alias_initializer")(node);
      const name = firstChildOfType("identifier")(initializer ?? node);
      const value = initializer ? firstChildOfType("type")(initializer) : null;
      return name && value ? [{ name: name.text, body: null, value }] : null;
    },
  },
  { type: "function_declaration", kind: "function", items: simpleItems(firstChildOfType("identifier"), firstChildOfType("function_body")) },
  // `mixin Name() { ... }` / `template Name(...) { ... }`：仅作作用域
  ...(["mixin_declaration", "template_declaration"] as const).map((type): SymbolRule => ({ type, scopeOnly: true, items: simpleItems(firstChildOfType("identifier")) })),
  {
    // 构造函数 `this(...)`：以所在类型名命名
    type: "constructor",
    kind: "method",
    items: (node) => {
      const name = firstChildOfType("identifier")(node.parent?.parent ?? node);
      return name ? [{ name: name.text, body: firstChildOfType("function_body")(node), value: null }] : null;
    },
  },
  {
    // `const int MAX_ITEMS = 10;` / `immutable double kPi = 3.14;` / `enum int X = 1;`（类型构造器为 const / immutable / enum）
    type: "variable_declaration",
    kind: "constant",
    items: (node) => {
      if (!within(firstChildOfType("type"), within(firstChildOfType("type_ctor"), firstChildOfType("const", "immutable", "enum")))(node)) return null;
      const declarator = firstChildOfType("declarator")(node);
      const name = declarator ? firstChildOfType("identifier")(declarator) : null;
      return name ? [{ name: name.text, body: null, value: namedChildOtherThan(declarator ?? node, name) }] : null;
    },
  },
];

// --- Emacs Lisp ---
// 顶层形式为 list / special_form / function_definition / macro_definition，头部符号决定含义。

const ELISP_FUNCTION_HEADS = new Set(["defun", "defsubst", "defmacro", "cl-defun", "cl-defmacro", "cl-defgeneric", "cl-defmethod", "define-derived-mode", "define-minor-mode", "define-globalized-minor-mode", "define-inline", "define-advice", "defadvice"]);
const ELISP_CONSTANT_HEADS = new Set(["defvar", "defcustom", "defconst", "defvar-local", "defparameter"]);
const ELISP_CLASS_HEADS = new Set(["defclass", "defstruct", "cl-defstruct"]);
/** 头部符号：左括号后的首个子节点（defun / defvar 为匿名关键字，cl-defgeneric / define-* 为 symbol）。 */
const elispHead = (node: TsNode): string | null => node.children.find((kid) => kid.text !== "(")?.text ?? null;
const elispItems = (node: TsNode): ResolvedItem[] | null => {
  const head = elispHead(node);
  if (!head) return null;
  // `(defalias 'new-name 'old-name)`：名字来自首个 quote 内的 symbol
  if (head === "defalias") {
    const target = listValues(node).find((kid) => kid.type === "quote")?.descendantsOfType(["symbol"])[0] ?? null;
    return isNamedNode(target) ? [{ name: target.text, body: null, value: null, headerStop: nextSiblingOf(target) }] : null;
  }
  const nameNode = node.childForFieldName("name") ?? listValues(node).find((kid) => kid.type === "symbol" && kid.text !== head) ?? null;
  if (!isNamedNode(nameNode)) return null;
  const parameters = node.childForFieldName("parameters");
  if (ELISP_CLASS_HEADS.has(head)) {
    // `(defclass name (parents) (slots) ...)`：仅作容器作用域，签名截止到名字之后
    return [{ name: nameNode.text, body: null, value: null, headerStop: nextSiblingOf(nameNode) }];
  }
  if (ELISP_FUNCTION_HEADS.has(head)) {
    // 签名截止到参数表之后（`(defun name (args)`），docstring 与函数体由 hashRange 覆盖
    return [{ name: nameNode.text, body: null, value: null, headerStop: parameters ? nextSiblingOf(parameters) : nextSiblingOf(nameNode), hashRange: [parameters ? parameters.endIndex : nameNode.endIndex, node.endIndex] }];
  }
  if (ELISP_CONSTANT_HEADS.has(head)) {
    const value = listValues(node).find((kid) => kid.startIndex >= nameNode.endIndex) ?? null;
    return [{ name: nameNode.text, body: null, value: null, headerStop: nextSiblingOf(nameNode), hashRange: value ? [value.startIndex, node.endIndex] : undefined }];
  }
  return null;
};
// 名称含 `--` 为包私有约定（`pkg--internal`）
const elispExported = (ctx: SymbolContext): boolean => !ctx.name.includes("--");

const elispRules: SymbolRule[] = ["list", "special_form", "function_definition", "macro_definition"].map((type): SymbolRule => ({
  type,
  kind: "function",
  resolveKind: (node) => {
    const head = elispHead(node);
    return head && (ELISP_FUNCTION_HEADS.has(head) || head === "defalias") ? "function" : head && ELISP_CONSTANT_HEADS.has(head) ? "constant" : head && ELISP_CLASS_HEADS.has(head) ? "class" : null;
  },
  container: (node) => ELISP_CLASS_HEADS.has(elispHead(node) ?? ""),
  exported: elispExported,
  items: elispItems,
}));

// --- GDScript ---
// 下划线开头为私有；`class_name` 语句把脚本声明为具名类（仅作作用域）。

const gdscriptExported = (ctx: SymbolContext): boolean => !underscoreIsPrivate(ctx.name);

const gdscriptRules: SymbolRule[] = [
  // `class_name Player` 把脚本声明为具名类：文件级作用域（成员限定名为 Player.xxx）
  { type: "class_name_statement", scopeOnly: true, fileScope: true, items: simpleItems(fieldName("name")) },
  { type: "class_definition", kind: "class", container: true, items: simpleItems(fieldName("name"), fieldName("body")) },
  { type: "enum_definition", kind: "enum", container: true, items: simpleItems(fieldName("name"), fieldName("body")) },
  // 带类型标注的常量 `const X := 1`：签名截止到类型 / 值之前
  { type: "const_statement", kind: "constant", items: (node) => { const name = fieldName("name")(node); return name ? [{ name: name.text, body: null, value: null, headerStop: firstChildOfType("inferred_type", "type")(node) ?? fieldName("value")(node) }] : null; } },
  { type: "signal_statement", kind: "function", items: simpleItems(fieldName("name"), fieldName("parameters")) },
  { type: "function_definition", kind: "function", exported: gdscriptExported, items: simpleItems(fieldName("name"), fieldName("body")) },
];

// --- Fortran ---

const fortranRules: SymbolRule[] = [
  ...(["function", "subroutine"] as const).map((type): SymbolRule => ({
    type,
    kind: "function",
    items: (node) => {
      // function_statement / subroutine_statement 为头部，其后直至 `end function` 为函数体
      const head = node.namedChildren[0];
      const name = head?.childForFieldName("name");
      if (!isNamedNode(name)) return null;
      const body = nextSiblingOf(head ?? node);
      return [{ name: name.text, body: null, value: null, headerStop: body, hashRange: body ? [body.startIndex, node.endIndex] : undefined }];
    },
  })),
  {
    // `integer, parameter :: MAX_ITEMS = 10`
    type: "variable_declaration",
    kind: "constant",
    items: (node) => {
      const attribute = node.childForFieldName("attribute");
      if (!attribute || !/\bparameter\b/.test(attribute.text)) return null;
      const declarator = node.childForFieldName("declarator");
      const name = declarator ? declarator.childForFieldName("left") ?? declarator : null;
      return isNamedNode(name) ? [{ name: name.text, body: null, value: declarator?.childForFieldName("right") ?? null }] : null;
    },
  },
];

// --- Ada ---

const adaRules: SymbolRule[] = [
  { type: "package_declaration", scopeOnly: true, items: simpleItems(fieldName("name")) },
  { type: "package_body", scopeOnly: true, items: simpleItems(fieldName("name")) },
  ...(["function_specification", "procedure_specification", "function_renaming_declaration", "procedure_renaming_declaration"] as const).map(
    (type): SymbolRule => ({ type, kind: "function", items: simpleItems(fieldName("name")) }),
  ),
  // `type Point is record ... end record;` → struct，其余为类型 / 子类型声明；整条声明作为签名
  { type: "full_type_declaration", kind: "type_alias", resolveKind: (node) => (node.descendantsOfType(["record_type_definition"]).length > 0 ? "struct" : "type_alias"), items: simpleItems(firstChildOfType("identifier")) },
  { type: "number_declaration", kind: "constant", items: simpleItems(firstChildOfType("identifier")) },
  {
    // `Global_Var : Natural := 0;` 不是常量，`Max_Items : constant Natural := 10;` 才是
    type: "object_declaration",
    kind: "constant",
    resolveKind: (node) => (hasKeyword(node, "constant") ? "constant" : null),
    items: simpleItems(fieldName("name")),
  },
];

// --- Common Lisp ---

const COMMONLISP_FUNCTION_HEADS = new Set(["defun", "defmacro", "defgeneric", "defmethod", "define-compiler-macro", "define-setf-expander"]);
const COMMONLISP_CONSTANT_HEADS = new Set(["defparameter", "defvar", "defconstant"]);
const COMMONLISP_CONTAINERS: ReadonlyMap<string, SymbolKind> = new Map([
  ["defstruct", "struct"],
  ["defclass", "class"],
  ["define-condition", "class"],
]);
/** 头部符号：defun / defmacro / defgeneric / defmethod 的 list_lit 仅含一个内嵌 defun 节点，关键字取其 defun_header。 */
const commonlispDefunHeader = (node: TsNode): TsNode | null => (listValues(node)[0]?.type === "defun" ? firstChildOfType("defun_header")(listValues(node)[0]) : null);
const commonlispHead = (node: TsNode): string | null => {
  const first = listValues(node)[0];
  if (first?.type === "defun") return firstChildOfType("defun_header")(first)?.childForFieldName("keyword")?.text ?? null;
  return first?.type === "sym_lit" ? first.text : null;
};
const commonlispItems = (node: TsNode): ResolvedItem[] | null => {
  const defunHeader = commonlispDefunHeader(node);
  if (defunHeader) {
    // 名字取 defun_header.function_name；docstring 与函数体由 hashRange 覆盖
    const defunName = defunHeader.childForFieldName("function_name");
    // 签名截止到 defun_header 之后（`defun greet (who)`）
    return isNamedNode(defunName) ? [{ name: defunName.text, body: null, value: null, headerStart: defunHeader, headerStop: nextSiblingOf(defunHeader), hashRange: [defunHeader.endIndex, node.endIndex] }] : null;
  }
  const [headNode, target, value] = listValues(node);
  const head = headNode?.type === "sym_lit" ? headNode.text : null;
  const name = target?.type === "sym_lit" ? target.text : null;
  if (!head || !name) return null;
  // 签名从头部符号开始（不带左括号）；函数签名截止到名字后的参数表（`(name args)`）之后
  if (COMMONLISP_FUNCTION_HEADS.has(head)) {
    const parameters = value?.type === "list_lit" ? value : null;
    return [{ name, body: null, value: null, headerStart: headNode ?? null, headerStop: parameters ? nextSiblingOf(parameters) : nextSiblingOf(target), hashRange: [target.endIndex, node.endIndex] }];
  }
  if (COMMONLISP_CONSTANT_HEADS.has(head)) return [{ name, body: null, value: null, headerStart: headNode ?? null, headerStop: value ?? null, hashRange: value ? [value.startIndex, node.endIndex] : undefined }];
  if (COMMONLISP_CONTAINERS.has(head)) return [{ name, body: null, value: null, headerStart: headNode ?? null, headerStop: nextSiblingOf(target), hashRange: [target.endIndex, node.endIndex] }];
  return null;
};

const commonlispRules: SymbolRule[] = [
  {
    // defun / defmacro / defgeneric / defmethod 为独立的 defun 节点：defun_header {function_name, lambda_list} 之后为 docstring 与函数体
    type: "defun",
    kind: "function",
    items: (node) => {
      const header = firstChildOfType("defun_header")(node);
      const name = header?.childForFieldName("function_name");
      if (!isNamedNode(name)) return null;
      return [{ name: name.text, body: null, value: null, headerStart: header ?? null, hashRange: [header ? header.endIndex : name.endIndex, node.endIndex] }];
    },
  },
  {
    type: "list_lit",
    kind: "constant",
    container: (node) => COMMONLISP_CONTAINERS.has(commonlispHead(node) ?? ""),
    resolveKind: (node) => {
      const head = commonlispHead(node) ?? "";
      return COMMONLISP_FUNCTION_HEADS.has(head) ? "function" : COMMONLISP_CONTAINERS.has(head) ? (COMMONLISP_CONTAINERS.get(head) ?? null) : COMMONLISP_CONSTANT_HEADS.has(head) ? "constant" : null;
    },
    exported: () => true,
    items: commonlispItems,
  },
];

// --- Scheme / Racket ---
// `(define (f x) ...)` → 函数，`(define x v)` → 常量，Racket `(struct name (fields) ...)` → struct。

const schemeItems = (node: TsNode): ResolvedItem[] | null => {
  const [headNode, target, value] = listValues(node);
  const head = headNode?.text ?? "";
  if ((head !== "define" && head !== "define-public" && head !== "struct") || !target) return null;
  const isStruct = head === "struct";
  const isFunction = !isStruct && target.type === "list";
  const name = isFunction ? target.namedChildren[0] : target;
  if (!name) return null;
  return [
    {
      name: name.text,
      body: null,
      value: null,
      headerStart: headNode ?? null,
      headerStop: isFunction ? nextSiblingOf(target) : nextSiblingOf(target),
      hashRange: isFunction || isStruct ? [target.endIndex, node.endIndex] : value ? [value.startIndex, node.endIndex] : undefined,
    },
  ];
};

const schemeRules: SymbolRule[] = [
  {
    type: "list",
    kind: "constant",
    container: (node) => listValues(node)[0]?.text === "struct",
    resolveKind: (node) => {
      const head = listValues(node)[0]?.text ?? "";
      return head === "struct" ? "struct" : head === "define" || head === "define-public" ? (listValues(node)[1]?.type === "list" ? "function" : "constant") : null;
    },
    exported: () => true,
    items: schemeItems,
  },
];

// --- Vim script ---

// `s:` 脚本局部（私有），`g:` / `b:` / `w:` / `t:` / `v:` 全局或缓冲区作用域（导出）
const vimExported = (ctx: SymbolContext): boolean => !/^s:/.test(ctx.name);

const vimRules: SymbolRule[] = [
  {
    type: "function_definition",
    kind: "function",
    exported: vimExported,
    items: (node) => {
      const name = firstDescendantOfType("scoped_identifier", "identifier")(within(firstChildOfType("function_declaration"), (n) => n)(node) ?? node);
      return name ? [{ name: name.text, body: null, value: null, headerStop: nextSiblingOf(name), hashRange: [name.endIndex, node.endIndex] }] : null;
    },
  },
  { type: "const_statement", kind: "constant", exported: vimExported, items: simpleItems(firstDescendantOfType("scoped_identifier", "identifier")) },
  {
    // 顶层 `let g:name = ...` / `let s:name = ...`（函数体内的 self.x 赋值为嵌套，不输出）
    type: "let_statement",
    kind: "constant",
    exported: vimExported,
    resolveKind: (node) => (firstDescendantOfType("scoped_identifier")(node) ? "constant" : null),
    items: simpleItems(firstDescendantOfType("scoped_identifier")),
  },
];

// --- just ---

const justRules: SymbolRule[] = [
  {
    // `name: deps` + 缩进的 recipe 行：签名取 recipe_header（含依赖），函数体为 headerStop 之后的全部行
    type: "recipe",
    kind: "function",
    items: (node) => {
      const header = firstChildOfType("recipe_header")(node);
      const name = header ? fieldName("name")(header) : null;
      const body = header ? nextSiblingOf(header) : null;
      return name ? [{ name: name.text, body: null, value: null, headerStop: body, hashRange: body ? [body.startIndex, node.endIndex] : undefined }] : null;
    },
  },
];

// --- 语法档案 ---

const PROFILE_TYPESCRIPT: LanguageProfile = { rules: tsRules, exportWrapper: "export_statement", wrappers: ["export_statement"], exported: tsExported };
const PROFILE_C: LanguageProfile = { rules: cRules, wrappers: [], exported: cExported };
const PROFILE_CPP: LanguageProfile = { rules: cppRules, wrappers: ["template_declaration"], exported: cppExported };

export const LANGUAGE_PROFILES: Readonly<Record<string, LanguageProfile>> = Object.freeze({
  typescript: PROFILE_TYPESCRIPT,
  tsx: PROFILE_TYPESCRIPT,
  javascript: PROFILE_TYPESCRIPT,
  python: { rules: pythonRules, wrappers: ["decorated_definition"], exported: pythonExported },
  kotlin: { rules: kotlinRules, wrappers: [], exported: kotlinExported },
  swift: { rules: swiftRules, wrappers: [], exported: swiftExported },
  objc: { rules: objcRules, wrappers: [], exported: cExported },
  rust: { rules: rustRules, wrappers: [], exported: rustExported },
  c_sharp: { rules: csharpRules, wrappers: [], exported: csharpExported },
  java: { rules: javaRules, wrappers: [], exported: javaExported },
  go: { rules: goRules, wrappers: [], exported: goExported },
  c: PROFILE_C,
  cpp: PROFILE_CPP,
  ruby: { rules: rubyRules, wrappers: [], exported: rubyExported },
  php: { rules: phpRules, wrappers: [], exported: phpExported },
  scala: { rules: scalaRules, wrappers: [], exported: scalaExported },
  bash: { rules: bashRules, wrappers: [], exported: () => true },
  // 前端 SFC（.vue / .svelte / .astro 外层树无符号规则，见 FALLBACK_PROFILE）
  // QML：在 TypeScript 规则之上补充 QML 特有声明（qmlRules），QML 的函数 / 属性默认对外可见
  qmljs: { rules: [...qmlRules, ...tsRules], exportWrapper: "export_statement", wrappers: ["export_statement"], exported: () => true },
  // C 系派生语法复用 C / C++ 规则（节点类型与 C / C++ 一致）
  glsl: PROFILE_C,
  gdshader: PROFILE_C,
  arduino: PROFILE_CPP,
  cuda: PROFILE_CPP,
  templ: { rules: [...goRules, ...templRules], wrappers: [], exported: goExported },
  dart: { rules: dartRules, wrappers: ["declaration"], exported: dartExported },
  groovy: { rules: groovyRules, wrappers: [], exported: () => true },
  lua: { rules: luaRules, wrappers: [], exported: () => true },
  zig: { rules: zigRules, wrappers: [], exported: zigExported },
  elixir: { rules: elixirRules, wrappers: [], exported: () => false },
  elm: { rules: elmRules, wrappers: [], exported: elmExported },
  ocaml: { rules: ocamlRules, wrappers: [], exported: () => true },
  ocaml_interface: { rules: ocamlRules, wrappers: [], exported: () => true },
  rescript: { rules: rescriptRules, wrappers: [], exported: () => true },
  haskell: { rules: haskellRules, wrappers: [], exported: haskellExported },
  erlang: { rules: erlangRules, wrappers: [], exported: () => true },
  clojure: { rules: clojureRules, wrappers: [], exported: () => true },
  powershell: { rules: powershellRules, wrappers: [], exported: () => true },
  perl: { rules: perlRules, wrappers: [], exported: perlExported },
  solidity: { rules: solidityRules, wrappers: [], exported: solidityExported },
  graphql: { rules: graphqlRules, wrappers: GRAPHQL_WRAPPERS, exported: () => true },
  proto: { rules: protoRules, wrappers: [], exported: () => true },
  sql: { rules: sqlRules, wrappers: [], exported: () => true },
  prisma: { rules: prismaRules, wrappers: [], exported: () => true },
  terraform: { rules: hclRules, wrappers: [], exported: () => true },
  hcl: { rules: hclRules, wrappers: [], exported: () => true },
  cmake: { rules: cmakeRules, wrappers: [], exported: () => true },
  make: { rules: makeRules, wrappers: [], exported: () => true },
  nix: { rules: nixRules, wrappers: [], exported: () => true },
  r: { rules: rRules, wrappers: [], exported: () => true },
  julia: { rules: juliaRules, wrappers: [], exported: () => true },
  nim: { rules: nimRules, wrappers: [], exported: nimExported },
  gleam: { rules: gleamRules, wrappers: [], exported: gleamExported },
  d: { rules: dRules, wrappers: [], exported: () => true },
  elisp: { rules: elispRules, wrappers: [], exported: elispExported },
  gdscript: { rules: gdscriptRules, wrappers: [], exported: gdscriptExported },
  fortran: { rules: fortranRules, wrappers: [], exported: () => true },
  ada: { rules: adaRules, wrappers: [], exported: () => true },
  commonlisp: { rules: commonlispRules, wrappers: [], exported: () => true },
  scheme: { rules: schemeRules, wrappers: [], exported: () => true },
  racket: { rules: schemeRules, wrappers: [], exported: () => true },
  vim: { rules: vimRules, wrappers: [], exported: vimExported },
  just: { rules: justRules, wrappers: [], exported: () => true },
});

/** 无符号规则的已开启语法（Dockerfile / asm 及 SFC 外层树）仍参与解析：仅做 hunk 语法扩展与引用过滤。 */
const FALLBACK_PROFILE: LanguageProfile = { rules: [], wrappers: [], exported: () => false };

// ---------------------------------------------------------------------------
// 文本归一化与哈希
// ---------------------------------------------------------------------------

const COMMENT_TYPE = /comment/;
/** 名称不含 "comment" 的注释节点：Haskell haddock、Groovy groovy_doc、Perl pod。 */
const COMMENT_NODE_NAMES: ReadonlySet<string> = new Set(["haddock", "groovy_doc", "pod", "marginalia"]);
const STRING_TYPE = /string|char|heredoc|regex/i;
/** 名称不含 STRING_TYPE 字样的字符串字面量节点：HCL / Terraform 的双引号模板（其 `${}` 部分为 template_interpolation，按代码处理）、SQL / Haskell 的 literal。 */
const STRING_NODE_NAMES: ReadonlySet<string> = new Set(["quoted_template", "literal"]);
/** 名称命中 STRING_TYPE 但属于真实代码的节点，引用过滤时不算字符串噪声。 */
const STRING_CODE_TYPES: ReadonlySet<string> = new Set([
  "string_get_expression", // OCaml `s.[i]`
  "NA_character_", // R 内置常量
  "character_length", // Fortran `character(len=N)` 的长度表达式
  "findstring", // Make `$(findstring ...)`
  "macro_string", // Erlang `?MACRO`
]);
/** 模板 / f-string / GString 插值节点：其中的符号命中属于真实代码（各语法命名不一）。 */
const INTERPOLATION_TYPES = new Set([
  "template_substitution", // JavaScript / TypeScript / Dart / QML
  "interpolation", // Ruby / Python / Kotlin / Scala / C# / Groovy / Elixir / Nix
  "interpolated_expression", // Kotlin / Swift
  "interpolated_identifier", // Kotlin `$name`
  "text_interpolation", // PHP
  "string_interpolation", // Java string template
  "template_interpolation", // HCL / Terraform
  "interpolation_expression", // Julia / D
]);
/** 各语法对注释节点命名不一，统一枚举后再按类型正则确认。 */
const COMMENT_NODE_TYPES = [
  "comment",
  "line_comment",
  "block_comment",
  "multiline_comment",
  "single_line_comment",
  "doc_comment",
  "line_doc_comment",
  "block_doc_comment",
  "documentation_comment",
  "haddock",
  "groovy_doc",
  "pod",
];
/** 类型容器结构哈希时只保留签名部分的匿名函数节点（取其最后一个命名子节点为函数体）。 */
const ANONYMOUS_FUNCTION_TYPES = [
  "arrow_function",
  "function_expression",
  "lambda_literal",
  "closure_expression",
  "lambda_expression",
  "anonymous_method_expression",
  "func_literal",
  "lambda",
  "closure",
  "anonymous_function",
];
// 注：anonymous_function 同时覆盖 Gleam / ReScript 的 `fn(x) { ... }`；closure 为 Groovy 闭包。

const isCommentType = (type: string): boolean => COMMENT_TYPE.test(type) || COMMENT_NODE_NAMES.has(type);
const isStringType = (type: string): boolean => !STRING_CODE_TYPES.has(type) && (STRING_TYPE.test(type) || STRING_NODE_NAMES.has(type));

/** 把字符串区间内的指定子区间替换为空格（保持长度稳定），用于剔除注释 / 嵌套函数体。 */
function sliceBlanking(source: string, start: number, end: number, blanks: Array<[number, number]>): string {
  let chunk = source.slice(start, end);
  if (blanks.length === 0) return chunk;
  const parts: string[] = [];
  let cursor = 0;
  const sorted = blanks
    .map(([blankStart, blankEnd]) => [Math.max(blankStart, start) - start, Math.min(blankEnd, end) - start] as [number, number])
    .filter(([from, to]) => to > from)
    .sort((a, b) => a[0] - b[0]);
  for (const [from, to] of sorted) {
    // 嵌套子区间（如类成员函数体内的注释，整体落在已剔除的嵌套函数体内）：已被前面的区间覆盖，不得产生负数 repeat
    if (to <= cursor) continue;
    if (from > cursor) parts.push(chunk.slice(cursor, from));
    parts.push(" ".repeat(to - Math.max(from, cursor)));
    cursor = to;
  }
  if (cursor < chunk.length) parts.push(chunk.slice(cursor));
  return parts.join("");
}

/** 折叠空白、去除尾部分号 / 等号 / 花括号，并限制签名长度。 */
function normalizeSignature(text: string): string {
  let normalized = text.replace(/\s+/g, " ").trim();
  for (const suffix of [";", "=", ",", "{"]) {
    if (normalized.endsWith(suffix)) normalized = normalized.slice(0, -1).trim();
  }
  return normalized.length > 240 ? `${normalized.slice(0, 239)}…` : normalized;
}

const EMPTY_BODY_HASH = createHash("sha256").update("").digest("hex").slice(0, 16);

function hashNormalized(source: string, start: number, end: number, blanks: Array<[number, number]>): string {
  const text = sliceBlanking(source, start, end, blanks).replace(/\s+/g, " ").trim();
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

// ---------------------------------------------------------------------------
// 解析与符号提取
// ---------------------------------------------------------------------------

interface ParsedFile {
  root: TsNode;
  /** 解析输入原文；节点 startIndex / endIndex 与它的 JS 字符串下标一致。 */
  source: string;
  language: string;
  profile: LanguageProfile;
  lineCount: number;
}

interface ExtractedSymbol {
  info: SymbolInfo;
  node: TsNode;
  declaration: TsNode;
  bodyNode: TsNode | null;
  container: boolean;
}

interface ParsePreparation {
  runtime: WasmRuntime;
  language: string;
  profile: LanguageProfile;
}

function countLines(content: string): number {
  if (content.length === 0) return 0;
  const lines = content.split("\n").length;
  return content.endsWith("\n") ? lines - 1 : lines;
}

async function prepareParse(filePath: string, content: string, loader: WasmRuntimeLoader): Promise<{ ok: true; prep: ParsePreparation } | { ok: false; status: AstRuntimeStatus }> {
  // 复用已加载的 content 做歧义后缀消歧（.m MATLAB → null；.h → c / cpp / objc），零额外 I/O
  let language = detectLanguage(filePath, content);
  if (!language) return { ok: false, status: fallbackStatus("unsupported_language") };
  if (RUNTIME_INCOMPATIBLE_LANGUAGES.has(language)) return { ok: false, status: incompatibleGrammarStatus(language) };
  const resolved = await resolveRuntime(loader);
  if (!resolved.ok) return resolved;
  return { ok: true, prep: { runtime: resolved.runtime, language, profile: LANGUAGE_PROFILES[language] ?? FALLBACK_PROFILE } };
}

type LoadedLanguage = { ok: true; language: TsLanguage } | { ok: false; status: AstRuntimeStatus };

/** 语法 wasm 加载阶段（与解析 / 遍历阶段分离：加载失败才归入 missing_runtime / load_error）。 */
async function loadLanguageStage(prep: ParsePreparation): Promise<LoadedLanguage> {
  try {
    return { ok: true, language: await loadLanguage(prep.runtime, prep.language) };
  } catch (error) {
    return { ok: false, status: classifyLoadFailure(error) };
  }
}

/** 解析并以 `ParsedFile` 返回；调用方必须在不再使用时调用 `dispose()` 释放 Tree / Parser（wasm 内存），可重复调用。绑定失败抛 LanguageBindError，其余异常属遍历阶段。 */
function parseAndKeep(runtime: WasmRuntime, language: TsLanguage, languageName: string, content: string): { parsed: ParsedFile; dispose: () => void } {
  const parser = new runtime.Parser();
  let tree: TsTree | undefined;
  try {
    try {
      parser.setLanguage(language);
    } catch (error) {
      throw new LanguageBindError(error);
    }
    tree = parser.parse(content);
    const held = tree;
    const parsed: ParsedFile = { root: held.rootNode, source: content, language: languageName, profile: LANGUAGE_PROFILES[languageName] ?? FALLBACK_PROFILE, lineCount: countLines(content) };
    let disposed = false;
    return {
      parsed,
      dispose: () => {
        if (disposed) return;
        disposed = true;
        held.delete();
        parser.delete();
      },
    };
  } catch (error) {
    tree?.delete();
    parser.delete();
    throw error;
  }
}

// --- 单文件组件（.vue / .svelte / .astro）的 <script> 块子解析 ---

/** 支持嵌入脚本子解析的单文件组件语法 → `<script>` 块的默认脚本语言（Astro 的 frontmatter 与 `<script>` 均默认 TypeScript）。 */
const EMBEDDED_SCRIPT_HOSTS: Readonly<Record<string, string>> = Object.freeze({ vue: "javascript", svelte: "javascript", astro: "typescript" });

/** 该语法是否为支持嵌入脚本子解析的单文件组件（.vue / .svelte / .astro）。 */
const isEmbeddedScriptHost = (language: string): boolean => Object.hasOwn(EMBEDDED_SCRIPT_HOSTS, language);

/** `<script lang="...">` 属性值 → 脚本语法名；其余 lang（如 coffee）不子解析。 */
const SFC_SCRIPT_LANGUAGES: ReadonlyMap<string, string> = new Map([
  ["js", "javascript"],
  ["javascript", "javascript"],
  ["ts", "typescript"],
  ["typescript", "typescript"],
  ["mts", "typescript"],
  ["cts", "typescript"],
  ["tsx", "tsx"],
  ["jsx", "tsx"],
]);

interface EmbeddedScriptBlock {
  /** 脚本语法名（typescript / tsx / javascript）。 */
  language: string;
  /** 脚本文本：外层源码在 `[startIndex, endIndex)` 上的切片，子树下标可直接换算回外层下标。 */
  source: string;
  /** 脚本文本在外层源码中的 UTF-16 起止下标。 */
  startIndex: number;
  endIndex: number;
  /** 脚本文本在外层文件中的起始行（0-based）：子树行号 + startRow = 外层文件行号。 */
  startRow: number;
  /** 脚本文本覆盖的外层文件行范围（1-based 闭区间）。 */
  lineRange: [number, number];
}

interface EmbeddedScript extends EmbeddedScriptBlock {
  /** 以 `language` 子解析 `source` 得到的语法树（source / 下标均为脚本文本坐标系）。 */
  parsed: ParsedFile;
}

interface FileAnalysis {
  /** 外层文件（SFC 语法；普通语言即其完整语法树）。 */
  outer: ParsedFile;
  /** SFC 的 `<script>` 块 / frontmatter 子解析结果（非 SFC 为空数组，按文档顺序）。 */
  scripts: EmbeddedScript[];
}

/** `<script>` 起始标签上的 lang 属性 → 脚本语法名；无 lang 属性用宿主默认语言。 */
function sfcScriptLanguage(scriptElement: TsNode, fallback: string): string | null {
  const startTag = scriptElement.namedChildren.find((kid) => kid.type === "start_tag");
  if (!startTag) return fallback;
  for (const attribute of startTag.namedChildren) {
    const name = attribute.namedChildren[0];
    if (!name || name.type !== "attribute_name" || name.text !== "lang") continue;
    const value = attribute
      .descendantsOfType(["attribute_value"])
      .map((kid) => kid.text)
      .join("")
      .trim()
      .replace(/^["']|["']$/g, "")
      .toLowerCase();
    return value ? (SFC_SCRIPT_LANGUAGES.get(value) ?? null) : fallback;
  }
  return fallback;
}

/**
 * 收集 SFC 中需要子解析的嵌入脚本块：`<script>` 元素的非空 `raw_text`（按 lang 属性选语法），
 * 以及 Astro 的 `frontmatter` → `frontmatter_js_block`。`<template>` / `<style>` 不子解析。
 */
function findEmbeddedScriptBlocks(outer: ParsedFile): EmbeddedScriptBlock[] {
  const fallback = EMBEDDED_SCRIPT_HOSTS[outer.language];
  if (!fallback || !isEmbeddedScriptHost(outer.language)) return [];
  const blocks: EmbeddedScriptBlock[] = [];
  const push = (language: string | null, text: TsNode): void => {
    if (!language || text.text.trim() === "") return;
    blocks.push({
      language,
      source: outer.source.slice(text.startIndex, text.endIndex),
      startIndex: text.startIndex,
      endIndex: text.endIndex,
      startRow: text.startPosition.row,
      lineRange: nodeLineRange(text),
    });
  };
  for (const element of outer.root.descendantsOfType(["script_element", "frontmatter"])) {
    if (element.type === "frontmatter") {
      for (const kid of element.namedChildren) if (kid.type === "frontmatter_js_block") push(fallback, kid);
      continue;
    }
    const language = sfcScriptLanguage(element, fallback);
    for (const kid of element.namedChildren) if (kid.type === "raw_text") push(language, kid);
  }
  return blocks;
}

/**
 * 解析文件并完成 SFC 嵌入脚本子解析，回调结束后在 finally 中释放全部 Tree / Parser（不泄漏 wasm 内存）。
 * 调用方须先经 loadLanguageStage 成功加载外层语法；嵌入脚本语法加载失败抛 EmbeddedLanguageError（沿用加载阶段分类），
 * 绑定失败抛 LanguageBindError，其余异常属遍历阶段。
 */
async function withFileAnalysis<T>(prep: ParsePreparation, language: TsLanguage, content: string, fn: (file: FileAnalysis) => T | Promise<T>): Promise<T> {
  const disposers: Array<() => void> = [];
  try {
    const outer = parseAndKeep(prep.runtime, language, prep.language, content);
    disposers.push(outer.dispose);
    const scripts: EmbeddedScript[] = [];
    for (const block of findEmbeddedScriptBlocks(outer.parsed)) {
      const scriptPrep: ParsePreparation = { runtime: prep.runtime, language: block.language, profile: LANGUAGE_PROFILES[block.language] ?? FALLBACK_PROFILE };
      const loaded = await loadLanguageStage(scriptPrep);
      if (!loaded.ok) throw new EmbeddedLanguageError(loaded.status);
      const script = parseAndKeep(prep.runtime, loaded.language, block.language, block.source);
      disposers.push(script.dispose);
      scripts.push({ ...block, parsed: script.parsed });
    }
    return await fn({ outer: outer.parsed, scripts });
  } finally {
    for (const dispose of disposers.reverse()) dispose();
  }
}

/** 子树行号回映到外层文件行号。 */
const toOuterLine = (script: EmbeddedScriptBlock, line: number): number => line + script.startRow;

function resolveContainer(rule: SymbolRule, node: TsNode): boolean {
  return typeof rule.container === "function" ? rule.container(node) : rule.container === true;
}

function resolveScopeOnly(rule: SymbolRule, node: TsNode, ctx: SymbolContext): boolean {
  return typeof rule.scopeOnly === "function" ? rule.scopeOnly(node, ctx) : rule.scopeOnly === true;
}

function isFunctionLikeKind(kind: SymbolKind): boolean {
  return kind === "function" || kind === "method";
}

function collectCommentRanges(node: TsNode): Array<[number, number]> {
  return node
    .descendantsOfType(COMMENT_NODE_TYPES)
    .filter((comment) => isCommentType(comment.type))
    .map((comment) => [comment.startIndex, comment.endIndex] as [number, number]);
}

/** 限定前缀与外层作用域重叠时去重（namespace demo 内的 demo::Service::find）。 */
function stripScopeOverlap(qualifier: string, scope: string[]): string {
  if (scope.length === 0) return qualifier;
  const prefix = `${scope.join(".")}.`;
  let result = qualifier;
  while (result.startsWith(prefix) && result.length > prefix.length) result = result.slice(prefix.length);
  return result;
}

/** 文件级命名空间（`namespace Demo\App;` / `namespace Foo;` / Haskell `module Foo`）：没有 body，作用于其后的全部顶层符号。 */
function fileScopedNamespace(root: TsNode, ruleByType: Map<string, SymbolRule>): string | null {
  for (const child of root.namedChildren) {
    const rule = ruleByType.get(child.type);
    if (!rule?.fileScope) continue;
    const ctx: SymbolContext = { node: child, declaration: child, name: "", scope: [], containerType: undefined, containerExported: undefined, wrapperExport: false, filePath: "", isHeader: false };
    if (child.namedChildren.some((kid) => kid.type.endsWith("declaration_list") || kid.type === "block")) continue; // 带花括号的命名空间按正常作用域处理
    const name = rule.items?.(child, ctx)?.[0]?.name ?? null;
    if (name) return name;
  }
  return null;
}

function extractSymbolsFromTree(parsed: ParsedFile, filePath: string): ExtractedSymbol[] {
  const { root, source, profile } = parsed;
  const ruleByType = new Map<string, SymbolRule>();
  for (const rule of profile.rules) ruleByType.set(rule.type, rule);
  const ruleTypes = [...ruleByType.keys()];
  if (ruleTypes.length === 0) return [];
  const wrapperSet = new Set(profile.wrappers);
  const isHeader = isHeaderFile(filePath);
  const fileScope = fileScopedNamespace(root, ruleByType);
  // 文档顺序保证外层容器先于成员处理，成员可直接读取容器的导出性
  const candidates = root.descendantsOfType(ruleTypes).sort((a, b) => a.startIndex - b.startIndex || a.endIndex - b.endIndex);

  const exportedByNode = new Map<number, boolean>();
  const results: ExtractedSymbol[] = [];

  for (const candidate of candidates) {
    const rule = ruleByType.get(candidate.type);
    if (!rule) continue;

    // 1. 沿祖先链收集作用域，并判定是否嵌套在函数体 / 常量值内部（嵌套符号不单独输出）；
    //    导出性只由符号自身到最近类型容器之间的修饰决定，越过容器后不再追溯 export 包裹
    const scope: string[] = [];
    let containerType: string | undefined;
    let containerExported: boolean | undefined;
    let wrapperExport = false;
    let wrapperNode: TsNode | null = null;
    let exportBoundary = false;
    let skip = false;
    for (let parent = candidate.parent; parent; parent = parent.parent) {
      const parentRule = ruleByType.get(parent.type);
      if (parentRule) {
        const isContainer = resolveContainer(parentRule, parent);
        const scopeCtx: SymbolContext = { node: parent, declaration: parent, name: "", scope: [], containerType: undefined, containerExported: undefined, wrapperExport: false, filePath, isHeader };
        if (isContainer || resolveScopeOnly(parentRule, parent, scopeCtx)) {
          const scopeName = parentRule.items?.(parent, scopeCtx)?.[0]?.name ?? null;
          if (scopeName) scope.unshift(scopeName);
          if (isContainer && containerType === undefined) {
            containerType = parent.type;
            containerExported = exportedByNode.get(parent.id);
          }
          exportBoundary = true;
        } else {
          skip = true;
          break;
        }
      } else if (!exportBoundary && wrapperSet.has(parent.type)) {
        if (parent.type === profile.exportWrapper) wrapperExport = true;
        // 包裹节点仅含这一条声明时，符号范围与签名头提升到包裹节点（覆盖 decorator / template 行）
        if (!wrapperNode && parent.namedChildren.some((kid) => kid.id === candidate.id) && parent.namedChildren.filter((kid) => ruleByType.has(kid.type)).length === 1) wrapperNode = parent;
      }
      if (parent.parent === null) {
        // 文件级命名空间作用于全部顶层符号（成员经容器到达根节点时同样只加一次前缀）
        if (fileScope) scope.unshift(fileScope);
        break;
      }
    }
    if (skip) continue;

    const node = wrapperNode ?? candidate;
    const ctx: SymbolContext = { node, declaration: candidate, name: "", scope, containerType, containerExported, wrapperExport, filePath, isHeader };
    const items = rule.items ? rule.items(candidate, ctx) : null;
    if (!items || items.length === 0) continue;
    const scopeOnly = resolveScopeOnly(rule, candidate, ctx);
    const qualifier = rule.qualifier ? rule.qualifier(candidate) : null;
    const isContainer = resolveContainer(rule, candidate);
    const kind: SymbolKind | null = rule.resolveKind ? rule.resolveKind(candidate) : rule.kind === "function" ? (containerType !== undefined || (rule.qualifiedIsMethod && qualifier !== null) ? "method" : "function") : (rule.kind ?? null);
    if (!kind) continue;

    for (const item of items) {
      ctx.name = item.name;
      const exported = rule.exported ? rule.exported(ctx) : profile.exported(ctx);
      if (item === items[0]) exportedByNode.set(candidate.id, exported);
      if (scopeOnly) continue;

      const prefix = rule.signaturePrefix ? rule.signaturePrefix(candidate) : "";
      const exportPrefix = wrapperExport ? (wrapperNode?.children.some((kid) => !kid.isNamed && kid.text === "default") ? "export default " : "export ") : "";
      // 签名 = 声明起点（export 包裹时为声明本身，其余包裹为包裹节点；或规则指定的前置标注节点）到函数体 / 常量值 / 首个成员的起点
      const headerStart = item.headerStart ? item.headerStart.startIndex : wrapperNode && wrapperNode.type !== profile.exportWrapper ? wrapperNode.startIndex : candidate.startIndex;
      const headerEnd = item.headerEnd ?? (item.body ? item.body.startIndex : item.value ? item.value.startIndex : item.headerStop ? item.headerStop.startIndex : candidate.endIndex);
      const commentRanges = collectCommentRanges(node);
      const signature = normalizeSignature(`${exportPrefix}${prefix}${sliceBlanking(source, headerStart, headerEnd, commentRanges)}`);

      // 函数体 / 常量值哈希：剔除注释与空白差异；类型容器进一步剔除嵌套函数体，避免方法体改动把整个类型误判为 modified
      const bodyRange: [number, number] | null = item.hashRange ?? (item.body ? [item.body.startIndex, item.body.endIndex] : item.value ? [item.value.startIndex, item.value.endIndex] : null);
      const blanks: Array<[number, number]> = [...commentRanges];
      if (isContainer && bodyRange) {
        for (const nested of (item.body ?? node).descendantsOfType(ruleTypes)) {
          if (nested.startIndex < bodyRange[0] || nested.endIndex > bodyRange[1]) continue;
          const nestedRule = ruleByType.get(nested.type);
          if (!nestedRule || (nestedRule.kind !== "function" && nestedRule.kind !== "method")) continue;
          const nestedBody = nestedRule.items?.(nested, ctx)?.[0]?.body ?? null;
          if (nestedBody) blanks.push([nestedBody.startIndex, nestedBody.endIndex]);
        }
        for (const anonymous of (item.body ?? node).descendantsOfType(ANONYMOUS_FUNCTION_TYPES)) {
          const body = anonymous.namedChildren[anonymous.namedChildren.length - 1];
          if (body && body.endIndex <= bodyRange[1] && body.startIndex >= bodyRange[0]) blanks.push([body.startIndex, body.endIndex]);
        }
      }
      const bodyHash = bodyRange ? hashNormalized(source, bodyRange[0], bodyRange[1], blanks) : EMPTY_BODY_HASH;

      const extentNode = rule.extent ? rule.extent(candidate) : null;
      const [startLine, endLine] = extentNode ? unionLineRanges(nodeLineRange(node), nodeLineRange(extentNode)) : nodeLineRange(node);
      const qualifiedName = [...scope, ...(qualifier ? [stripScopeOverlap(qualifier, scope)] : []), item.name].join(".");
      results.push({
        info: { name: item.name, kind, qualifiedName, startLine, endLine, signature, exported, bodyHash },
        node,
        declaration: candidate,
        bodyNode: item.body,
        container: isContainer,
      });
    }
  }
  return results;
}

// ---------------------------------------------------------------------------
// 文件级符号（含 SFC 嵌入脚本回映）
// ---------------------------------------------------------------------------

interface FileSymbols {
  /** 外层文件的符号（子树坐标系）。 */
  outer: ExtractedSymbol[];
  /** 外层 + 全部嵌入脚本的符号（脚本符号行号已回映到外层文件），文档顺序。 */
  all: ExtractedSymbol[];
  /** 各嵌入脚本在子树坐标系下的符号（供 hunk 在脚本子树内扩展）。 */
  byScript: Map<EmbeddedScript, ExtractedSymbol[]>;
}

function collectFileSymbols(file: FileAnalysis, filePath: string): FileSymbols {
  const outer = extractSymbolsFromTree(file.outer, filePath);
  const all = [...outer];
  const byScript = new Map<EmbeddedScript, ExtractedSymbol[]>();
  for (const script of file.scripts) {
    const symbols = extractSymbolsFromTree(script.parsed, filePath);
    // 子树坐标系副本供 hunk 扩展（子树行号）使用；推入 all 的符号回映到外层文件行号
    byScript.set(script, symbols.map((symbol) => ({ ...symbol, info: { ...symbol.info } })));
    for (const symbol of symbols) {
      // 子树行号 + raw_text 起始行 = 外层文件行号（raw_text 与外层源码为同一文本切片）
      symbol.info = { ...symbol.info, startLine: toOuterLine(script, symbol.info.startLine), endLine: toOuterLine(script, symbol.info.endLine) };
      all.push(symbol);
    }
  }
  all.sort((a, b) => a.info.startLine - b.info.startLine || a.info.endLine - b.info.endLine);
  return { outer, all, byScript };
}

// ---------------------------------------------------------------------------
// 公共接口
// ---------------------------------------------------------------------------

/** 探测 WASM 运行时：核心已初始化且关键语法 wasm 存在、魔数正确。 */
export async function getAstRuntimeStatus(options?: AstRuntimeOptions): Promise<AstRuntimeStatus> {
  const resolved = await resolveRuntime(options?.runtimeLoader ?? loadDefaultWasmRuntime);
  if (!resolved.ok) return resolved.status;
  try {
    const probe = readGrammarBytes(resolved.runtime, "typescript");
    if (probe.length < 4 || probe.readUInt32BE(0) !== 0x0061736d) {
      return fallbackStatus("load_error", new Error("tree-sitter-typescript.wasm 不是合法的 WebAssembly（魔数错误）"));
    }
    return { astMode: "wasm" };
  } catch (error) {
    return classifyLoadFailure(error);
  }
}

/** 解析源码并输出符号表（文档顺序）。 */
export async function extractSymbols(filePath: string, content: string, options?: AstRuntimeOptions): Promise<ExtractSymbolsResult> {
  const prepared = await prepareParse(filePath, content, options?.runtimeLoader ?? loadDefaultWasmRuntime);
  if (!prepared.ok) return { ...prepared.status, symbols: [] };
  const loaded = await loadLanguageStage(prepared.prep);
  if (!loaded.ok) return { ...loaded.status, symbols: [] };
  try {
    const symbols = await withFileAnalysis(prepared.prep, loaded.language, content, (file) => collectFileSymbols(file, filePath).all.map((symbol) => symbol.info));
    return { astMode: "wasm", symbols };
  } catch (error) {
    return { ...classifyParseFailure(error), symbols: [] };
  }
}

function symbolKey(symbol: ExtractedSymbol): string {
  return `${symbol.info.kind}\u0000${symbol.info.qualifiedName}`;
}

function toChangedSymbol(symbol: ExtractedSymbol, change: ChangedSymbolInfo["change"], signatureChanged: boolean, previous: ExtractedSymbol | null, space: CoordinateSpace): ChangedSymbolInfo {
  const info = symbol.info;
  return {
    name: info.name,
    kind: info.kind,
    qualifiedName: info.qualifiedName,
    change,
    signatureChanged,
    ...(space === "new" ? { newSignature: info.signature } : {}),
    ...(space === "old" || previous ? { oldSignature: previous?.info.signature ?? info.signature } : {}),
    startLine: info.startLine,
    endLine: info.endLine,
    coordinateSpace: space,
  };
}

/**
 * 对比同 kind 同限定名的符号组：先剔除签名与函数体完全一致的，再按"同签名异函数体"（signatureChanged: false）
 * 与"同函数体异签名"（signatureChanged: true）配对，剩余按文档顺序配对，最后落单的记为 added / deleted。
 */
function diffSymbolGroups(oldSymbols: ExtractedSymbol[], newSymbols: ExtractedSymbol[]): ChangedSymbolInfo[] {
  const groups = new Map<string, { old: ExtractedSymbol[]; new: ExtractedSymbol[] }>();
  const groupOf = (key: string) => {
    const group = groups.get(key) ?? { old: [], new: [] };
    groups.set(key, group);
    return group;
  };
  for (const symbol of oldSymbols) groupOf(symbolKey(symbol)).old.push(symbol);
  for (const symbol of newSymbols) groupOf(symbolKey(symbol)).new.push(symbol);

  const result: ChangedSymbolInfo[] = [];
  for (const group of groups.values()) {
    const remainingOld = [...group.old];
    const remainingNew = [...group.new];
    const pair = (match: (prev: ExtractedSymbol, next: ExtractedSymbol) => boolean, onPair: (prev: ExtractedSymbol, next: ExtractedSymbol) => void) => {
      for (const next of [...remainingNew]) {
        const index = remainingOld.findIndex((prev) => match(prev, next));
        if (index < 0) continue;
        const [prev] = remainingOld.splice(index, 1);
        remainingNew.splice(remainingNew.indexOf(next), 1);
        onPair(prev, next);
      }
    };
    pair((a, b) => a.info.signature === b.info.signature && a.info.bodyHash === b.info.bodyHash, () => undefined);
    pair((a, b) => a.info.signature === b.info.signature, (prev, next) => result.push(toChangedSymbol(next, "modified", false, prev, "new")));
    pair((a, b) => a.info.bodyHash === b.info.bodyHash, (prev, next) => result.push(toChangedSymbol(next, "modified", true, prev, "new")));
    const paired = Math.min(remainingOld.length, remainingNew.length);
    for (let i = 0; i < paired; i += 1) {
      const prev = remainingOld[i];
      const next = remainingNew[i];
      result.push(toChangedSymbol(next, "modified", prev.info.signature !== next.info.signature, prev, "new"));
    }
    for (const next of remainingNew.slice(paired)) result.push(toChangedSymbol(next, "added", false, null, "new"));
    for (const prev of remainingOld.slice(paired)) result.push(toChangedSymbol(prev, "deleted", false, null, "old"));
  }
  // new 坐标空间在前，其后按文档顺序排列，便于按文件顺序阅读
  result.sort(
    (a, b) =>
      (a.coordinateSpace === "new" ? 0 : 1) - (b.coordinateSpace === "new" ? 0 : 1) ||
      a.startLine - b.startLine ||
      a.endLine - b.endLine ||
      a.qualifiedName.localeCompare(b.qualifiedName) ||
      a.change.localeCompare(b.change),
  );
  return result;
}

/**
 * 对比新旧内容的 AST 符号表，输出 added / deleted / modified 与 signatureChanged。
 * - `oldContent === null` 视为新增文件（全部 added，new 坐标空间）；`newContent === null` 视为删除文件（全部 deleted，old 坐标空间）；
 * - 忽略纯注释 / 空白 / import 变动（注释不参与哈希，import 不属于任何符号）；
 * - 判定完全基于符号表对比，不依赖 `changedLines`：纯删除 hunk 在 new 坐标空间没有变更行，
 *   若用变更行过滤会把"只删了一行函数体"的符号误判为未变更；该参数仅保留用于快速路径与调用方诊断。
 */
export async function analyzeChangedSymbols(
  filePath: string,
  oldContent: string | null,
  newContent: string | null,
  changedLines: number[],
  options?: AstRuntimeOptions,
): Promise<ChangedSymbolsResult> {
  void changedLines;
  const prepared = await prepareParse(filePath, newContent ?? oldContent ?? "", options?.runtimeLoader ?? loadDefaultWasmRuntime);
  if (!prepared.ok) return { ...prepared.status, changedSymbols: [] };
  if (oldContent === null && newContent === null) return { astMode: "wasm", changedSymbols: [] };
  if (oldContent !== null && newContent !== null && oldContent === newContent) return { astMode: "wasm", changedSymbols: [] };
  const loaded = await loadLanguageStage(prepared.prep);
  if (!loaded.ok) return { ...loaded.status, changedSymbols: [] };
  try {
    const extract = (content: string) => withFileAnalysis(prepared.prep, loaded.language, content, (file) => collectFileSymbols(file, filePath).all);
    if (oldContent === null) {
      const newSymbols = await extract(newContent as string);
      return { astMode: "wasm", changedSymbols: newSymbols.map((symbol) => toChangedSymbol(symbol, "added", false, null, "new")) };
    }
    if (newContent === null) {
      const oldSymbols = await extract(oldContent);
      return { astMode: "wasm", changedSymbols: oldSymbols.map((symbol) => toChangedSymbol(symbol, "deleted", false, null, "old")) };
    }
    const oldSymbols = await extract(oldContent);
    const newSymbols = await extract(newContent);
    return { astMode: "wasm", changedSymbols: diffSymbolGroups(oldSymbols, newSymbols) };
  } catch (error) {
    return { ...classifyParseFailure(error), changedSymbols: [] };
  }
}

// --- hunk 扩展 ---

interface WorkingRange {
  startLine: number;
  endLine: number;
  /** 触发该区间的变更行范围（new 坐标空间），用于居中裁剪。 */
  changedStart: number;
  changedEnd: number;
  signature?: string;
  enclosingSymbol?: string;
}

/** hunk 在 new 坐标空间的变更行：纯删除（newLines === 0）以删除点前一行（`+N,0` 的 N，0 视为 1）为锚点。 */
function hunkChangedRange(hunk: DiffHunk, lineCount: number): [number, number] {
  const lastLine = Math.max(1, lineCount);
  const start = Math.min(Math.max(1, Math.floor(hunk.newStart || 0)), lastLine);
  const end = Math.min(start + Math.max(1, Math.floor(hunk.newLines || 0)) - 1, lastLine);
  return [start, end];
}

const intersects = (lineRange: [number, number], a: number, b: number): boolean => lineRange[0] <= b && lineRange[1] >= a;
const contains = (lineRange: [number, number], a: number, b: number): boolean => lineRange[0] <= a && lineRange[1] >= b;

/** 顶层或作用域容器内：完整包含变更行的最小直接语句节点（不进入符号节点）。 */
function smallestStatementContaining(parsed: ParsedFile, a: number, b: number): TsNode | null {
  const ruleTypes = new Set(parsed.profile.rules.map((rule) => rule.type));
  const wrappers = new Set(parsed.profile.wrappers);
  let current = parsed.root;
  for (let depth = 0; depth < 64; depth += 1) {
    const child = current.namedChildren.find((kid) => contains(nodeLineRange(kid), a, b));
    if (!child) return current === parsed.root ? null : current;
    if (ruleTypes.has(child.type) || wrappers.has(child.type)) return child;
    current = child;
  }
  return current;
}

/**
 * 单个变更行范围对应的完整语法单元：
 * 函数 / 方法整体（多个则取并集）> 完全包含它的类型成员语句 > 该符号自身 > 顶层语句 > 变更行本身。
 */
function computeUnit(parsed: ParsedFile, symbols: ExtractedSymbol[], a: number, b: number): WorkingRange {
  const hits = symbols.filter((symbol) => intersects([symbol.info.startLine, symbol.info.endLine], a, b));
  const functionHits = hits.filter((symbol) => isFunctionLikeKind(symbol.info.kind));
  const ordered = (list: ExtractedSymbol[]) => [...list].sort((x, y) => x.info.startLine - y.info.startLine || x.info.endLine - y.info.endLine);
  if (functionHits.length > 0) {
    const first = ordered(functionHits)[0].info;
    return {
      startLine: Math.min(...functionHits.map((s) => s.info.startLine)),
      endLine: Math.max(...functionHits.map((s) => s.info.endLine)),
      changedStart: a,
      changedEnd: b,
      signature: first.signature,
      enclosingSymbol: first.qualifiedName,
    };
  }
  const enclosing = ordered(hits.filter((symbol) => contains([symbol.info.startLine, symbol.info.endLine], a, b)))[0];
  if (enclosing) {
    const info = enclosing.info;
    const withSymbol = (startLine: number, endLine: number): WorkingRange => ({ startLine, endLine, changedStart: a, changedEnd: b, signature: info.signature, enclosingSymbol: info.qualifiedName });
    // 类型成员（字段 / 属性等非函数语句）：只扩展到相交的成员语句，并带上类型签名头作为上下文
    if (enclosing.container && enclosing.bodyNode) {
      const members = enclosing.bodyNode.namedChildren.filter((kid) => intersects(nodeLineRange(kid), a, b));
      if (members.length > 0) {
        const ranges = members.map(nodeLineRange);
        return withSymbol(Math.min(...ranges.map((r) => r[0])), Math.max(...ranges.map((r) => r[1])));
      }
    }
    return withSymbol(info.startLine, info.endLine);
  }
  const statement = smallestStatementContaining(parsed, a, b);
  if (statement) {
    const [startLine, endLine] = nodeLineRange(statement);
    return { startLine, endLine, changedStart: a, changedEnd: b };
  }
  return { startLine: a, endLine: b, changedStart: a, changedEnd: b };
}

function mergeRanges(ranges: WorkingRange[]): WorkingRange[] {
  const sorted = [...ranges].sort((x, y) => x.startLine - y.startLine || y.endLine - x.endLine);
  const merged: WorkingRange[] = [];
  for (const range of sorted) {
    const last = merged[merged.length - 1];
    if (last && range.startLine <= last.endLine) {
      last.endLine = Math.max(last.endLine, range.endLine);
      last.changedStart = Math.min(last.changedStart, range.changedStart);
      last.changedEnd = Math.max(last.changedEnd, range.changedEnd);
      continue;
    }
    merged.push({ ...range });
  }
  return merged;
}

function toExpandedRange(range: WorkingRange, truncated: boolean): ExpandedRange {
  return {
    startLine: range.startLine,
    endLine: range.endLine,
    truncated,
    ...(range.signature !== undefined ? { signature: range.signature } : {}),
    ...(range.enclosingSymbol !== undefined ? { enclosingSymbol: range.enclosingSymbol } : {}),
  };
}

/** 超过上限时以变更行为中心裁剪；变更行本身超限时从变更行起点截取，签名头始终保留在元数据中。 */
function truncateRange(range: WorkingRange, maxLines: number): ExpandedRange {
  if (range.endLine - range.startLine < maxLines) return toExpandedRange(range, false);
  const changed = range.changedEnd - range.changedStart + 1;
  let start = range.startLine;
  let end = range.endLine;
  if (changed >= maxLines) {
    start = range.changedStart;
    end = Math.min(range.endLine, start + maxLines - 1);
  } else {
    const before = Math.floor((maxLines - changed) / 2);
    start = Math.max(range.startLine, range.changedStart - before);
    end = start + maxLines - 1;
    if (end > range.endLine) {
      end = range.endLine;
      start = Math.max(range.startLine, end - maxLines + 1);
    }
  }
  return toExpandedRange({ ...range, startLine: start, endLine: end }, true);
}

function resolveMaxLines(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_MAX_LINES_PER_HUNK;
  return Math.max(1, Math.floor(value));
}

/**
 * 单个变更行范围（new 坐标空间）对应的语法单元：
 * - 落在 SFC `<script>` 的脚本文本范围内：按脚本子树扩展到完整函数 / 语句，再按 raw_text 起始行回映到外层文件行号；
 * - 其余（普通语言、`<template>` / `<style>` 等）：按外层语法树处理。
 * 两种情况的结果都至少覆盖变更行本身。
 */
function computeFileUnit(file: FileAnalysis, symbols: FileSymbols, a: number, b: number): WorkingRange {
  const script = file.scripts.find((candidate) => intersects(candidate.lineRange, a, b));
  if (!script) return computeUnit(file.outer, symbols.outer, a, b);
  // 子树坐标系：行号减去 raw_text 起始行；越界变更行收敛到子树首行，回映后再与变更行取并集
  const unit = computeUnit(script.parsed, symbols.byScript.get(script) ?? [], Math.max(1, a - script.startRow), Math.max(1, b - script.startRow));
  return {
    ...unit,
    startLine: Math.min(a, toOuterLine(script, unit.startLine)),
    endLine: Math.max(b, toOuterLine(script, unit.endLine)),
    changedStart: a,
    changedEnd: b,
  };
}

/**
 * 把每个 diff hunk（new 坐标空间）扩展到覆盖变更行的最小完整外层语法单元：
 * 函数 / 方法整体 > 类型成员语句 > 顶层语句 > hunk 自身；合并重叠区间；超过 maxLinesPerHunk 时以 hunk 为中心裁剪。
 * 降级时退化为 hunk 自身的文本行区间（同样合并与裁剪）。
 */
export async function expandHunksToAstRanges(filePath: string, content: string, hunks: DiffHunk[], options?: ExpandHunksOptions): Promise<ExpandedRangesResult> {
  const maxLines = resolveMaxLines(options?.maxLinesPerHunk);
  const lineCount = countLines(content);
  const textRanges = () =>
    mergeRanges(
      hunks.map((hunk) => {
        const [a, b] = hunkChangedRange(hunk, lineCount);
        return { startLine: a, endLine: b, changedStart: a, changedEnd: b };
      }),
    ).map((range) => truncateRange(range, maxLines));

  const prepared = await prepareParse(filePath, content, options?.runtimeLoader ?? loadDefaultWasmRuntime);
  if (!prepared.ok) return { ...prepared.status, ranges: textRanges() };
  if (hunks.length === 0) return { astMode: "wasm", ranges: [] };
  const loaded = await loadLanguageStage(prepared.prep);
  if (!loaded.ok) return { ...loaded.status, ranges: textRanges() };
  try {
    const ranges = await withFileAnalysis(prepared.prep, loaded.language, content, (file) => {
      const symbols = collectFileSymbols(file, filePath);
      const working = hunks.map((hunk) => {
        const [a, b] = hunkChangedRange(hunk, lineCount);
        return computeFileUnit(file, symbols, a, b);
      });
      return mergeRanges(working).map((range) => truncateRange(range, maxLines));
    });
    return { astMode: "wasm", ranges };
  } catch (error) {
    return { ...classifyParseFailure(error), ranges: textRanges() };
  }
}

// --- 引用过滤 ---

/** 每行在源码字符串中的起始下标（含行尾 \n）；与节点 startIndex 同为 UTF-16 下标。 */
function lineStartOffsets(lines: string[]): number[] {
  const offsets: number[] = [];
  let offset = 0;
  for (const line of lines) {
    offsets.push(offset);
    offset += line.length + 1;
  }
  return offsets;
}

/** 行内 `symbolName` 的全部出现位置（要求标识符边界，`fooBarBaz` 不算 `fooBar` 的出现）。 */
function findOccurrences(text: string, symbolName: string): number[] {
  const positions: number[] = [];
  if (symbolName.length === 0) return positions;
  let index = text.indexOf(symbolName);
  while (index >= 0) {
    const before = index > 0 ? text[index - 1] : "";
    const after = text[index + symbolName.length] ?? "";
    if (!(before && IDENTIFIER_BOUNDARY.test(before)) && !(after && IDENTIFIER_BOUNDARY.test(after))) positions.push(index);
    index = text.indexOf(symbolName, index + 1);
  }
  return positions;
}

/** 源码字符串下标处是否落在注释或字符串字面量内（模板 / f-string 插值内的引用视为真实代码）。 */
function isNoisePosition(root: TsNode, index: number, length: number): boolean {
  const leaf = root.descendantForIndex(index, index + Math.max(1, length));
  for (let node: TsNode | null = leaf; node; node = node.parent) {
    if (INTERPOLATION_TYPES.has(node.type)) return false;
    if (isCommentType(node.type) || isStringType(node.type)) return true;
  }
  return false;
}

/** 源码字符串下标处是否落在注释内（SFC 外层树只用它：`<template>` 的属性值 / 插值中的命中属于真实引用，不按字符串过滤）。 */
function isCommentPosition(root: TsNode, index: number, length: number): boolean {
  const leaf = root.descendantForIndex(index, index + Math.max(1, length));
  for (let node: TsNode | null = leaf; node; node = node.parent) {
    if (isCommentType(node.type)) return true;
  }
  return false;
}

/** 包含该行的最内层函数 / 方法。 */
function enclosingFunctionOf(symbols: ExtractedSymbol[], line: number): ExtractedSymbol | undefined {
  let best: ExtractedSymbol | undefined;
  for (const symbol of symbols) {
    if (!isFunctionLikeKind(symbol.info.kind)) continue;
    if (line < symbol.info.startLine || line > symbol.info.endLine) continue;
    if (!best || symbol.info.endLine - symbol.info.startLine < best.info.endLine - best.info.startLine) best = symbol;
  }
  return best;
}

/** 带行号的上下文片段：`  12: const x = fooBar(1);`。 */
function formatSnippet(lines: string[], from: number, to: number): string {
  const width = String(to).length;
  const parts: string[] = [];
  for (let line = from; line <= to; line += 1) {
    parts.push(`${String(line).padStart(width, " ")}: ${lines[line - 1] ?? ""}`);
  }
  return parts.join("\n");
}

/**
 * 检查候选行中 `symbolName` 的每次出现：仅当该行所有出现都落在注释 / 字符串 / 模板字面量时剔除（计入 filteredOutCount），
 * 否则保留并附带 `enclosingSymbol`（所在函数 / 方法）与 `contextLines` 上下文片段。降级时全部保留。
 */
export async function filterReferencesWithAst(
  filePath: string,
  content: string,
  symbolName: string,
  candidateLines: number[],
  options?: FilterReferencesOptions,
): Promise<FilterReferencesResult> {
  const contextLines = Math.max(0, Math.floor(options?.contextLines ?? DEFAULT_CONTEXT_LINES));
  const lines = content.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const lineCount = lines.length;
  const unique = [...new Set(candidateLines.filter((line) => Number.isInteger(line) && line >= 1 && line <= lineCount))].sort((a, b) => a - b);

  const buildResult = (decide: (line: number, text: string) => { accept: boolean; enclosingSymbol?: string }): FilterReferencesResult => {
    const matches: ReferenceMatch[] = [];
    let filteredOutCount = 0;
    for (const line of unique) {
      const text = lines[line - 1] ?? "";
      const decision = findOccurrences(text, symbolName).length > 0 ? decide(line, text) : { accept: false };
      if (!decision.accept) {
        filteredOutCount += 1;
        continue;
      }
      const from = Math.max(1, line - contextLines);
      const to = Math.min(lineCount, line + contextLines);
      matches.push({ line, ...(decision.enclosingSymbol !== undefined ? { enclosingSymbol: decision.enclosingSymbol } : {}), snippet: formatSnippet(lines, from, to) });
    }
    return { astMode: "wasm", matches, filteredOutCount };
  };

  const prepared = await prepareParse(filePath, content, options?.runtimeLoader ?? loadDefaultWasmRuntime);
  if (!prepared.ok) {
    const result = buildResult(() => ({ accept: true }));
    return { ...prepared.status, matches: result.matches, filteredOutCount: result.filteredOutCount };
  }
  const loaded = await loadLanguageStage(prepared.prep);
  if (!loaded.ok) {
    const result = buildResult(() => ({ accept: true }));
    return { ...loaded.status, matches: result.matches, filteredOutCount: result.filteredOutCount };
  }
  try {
    return await withFileAnalysis(prepared.prep, loaded.language, content, (file) => {
      const symbols = collectFileSymbols(file, filePath).all;
      const offsets = lineStartOffsets(lines);
      return buildResult((line, text) => {
        const base = offsets[line - 1] ?? 0;
        const isCodeOccurrence = (column: number): boolean => {
          const index = base + column;
          // 命中完整落在 <script> 的脚本文本内：按脚本子树判断（注释 / 字符串为噪声，模板插值为代码）
          const script = file.scripts.find((candidate) => index >= candidate.startIndex && index + symbolName.length <= candidate.endIndex);
          if (script) return !isNoisePosition(script.parsed.root, index - script.startIndex, symbolName.length);
          // SFC 的 <template> / <style> 等：按外层树判断，仅注释（如 <!-- -->）为噪声，属性值 / 插值中的命中属于真实引用
          if (isEmbeddedScriptHost(file.outer.language)) return !isCommentPosition(file.outer.root, index, symbolName.length);
          return !isNoisePosition(file.outer.root, index, symbolName.length);
        };
        if (!findOccurrences(text, symbolName).some(isCodeOccurrence)) return { accept: false };
        const enclosing = enclosingFunctionOf(symbols, line);
        return { accept: true, enclosingSymbol: enclosing?.info.qualifiedName };
      });
    });
  } catch (error) {
    const result = buildResult(() => ({ accept: true }));
    return { ...classifyParseFailure(error), matches: result.matches, filteredOutCount: result.filteredOutCount };
  }
}

// ---------------------------------------------------------------------------
// 直接执行自检：node src/ast.ts
// ---------------------------------------------------------------------------

async function runAstSelfCheck(): Promise<void> {
  const status = await getAstRuntimeStatus();
  console.log(JSON.stringify(status));
  if (status.astMode !== "wasm") return;
  const result = await extractSymbols("selfcheck.ts", "export function ping(x: number): number {\n  return x;\n}\n");
  if (result.astMode !== "wasm" || result.symbols[0]?.qualifiedName !== "ping") {
    throw new Error(`ast.ts 自检失败: ${JSON.stringify(result)}`);
  }
  console.log(`ast.ts 自检通过（${result.symbols.map((symbol) => symbol.signature).join(", ")}）`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runAstSelfCheck();
}
