/**
 * `plugins/code-review/src/ast.ts` — web-tree-sitter WASM AST 引擎与分级降级（Task 2）。
 *
 * 职责：
 * - `detectLanguage`：按扩展名识别 Spec 3.1 的全部语言，未识别返回 null；
 * - `getAstRuntimeStatus`：探测 WASM 运行时（web-tree-sitter + tree-sitter-wasms）是否可用；
 * - `extractSymbols`：解析源码，产出带签名 / 导出性 / 函数体哈希的符号表（文档顺序）；
 * - `analyzeChangedSymbols`：对比新旧符号表，得到 added / deleted / modified 与 signatureChanged；
 * - `expandHunksToAstRanges`：把 diff hunk 扩展到最小完整外层语法单元（函数 / 方法 / 类型成员语句），合并重叠并按上限裁剪；
 * - `filterReferencesWithAst`：剔除注释 / 字符串字面量中的符号命中，保留真实代码引用并附带上下文片段。
 *
 * 分级降级（Spec Section 2）：
 * - `missing_runtime`：`web-tree-sitter` / `tree-sitter-wasms` 未安装或语法文件缺失（MODULE_NOT_FOUND / ERR_MODULE_NOT_FOUND / ENOENT）；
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
import { readFileSync } from "node:fs";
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
  childForFieldName(fieldName: string): TsNode | null;
  descendantsOfType(types: string | string[], startPosition?: TsPoint, endPosition?: TsPoint): TsNode[];
  descendantForIndex(startIndex: number, endIndex?: number): TsNode;
}

interface TsTree {
  readonly rootNode: TsNode;
  delete(): void;
}

interface TsLanguage {
  readonly version: number;
}

interface TsParser {
  parse(input: string): TsTree;
  setLanguage(language: TsLanguage): void;
  delete(): void;
}

interface TsParserModule {
  init(moduleOptions?: object): Promise<void>;
  Language: { load(input: string | Uint8Array): Promise<TsLanguage> };
  new (): TsParser;
}

/** 已初始化的 WASM 运行时：Parser 模块 + 语法 wasm 目录。 */
export interface WasmRuntime {
  /** 已完成 `init()` 的 web-tree-sitter Parser 模块。 */
  Parser: TsParserModule;
  /** tree-sitter-wasms 的 `out/` 目录（内含 `tree-sitter-<lang>.wasm`）。 */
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

/** 扩展名 → tree-sitter-wasms 语法名（Spec 3.1）。 */
export const LANGUAGE_BY_EXTENSION: Readonly<Record<string, string>> = Object.freeze({
  // TypeScript / JavaScript
  ts: "typescript",
  ets: "typescript",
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
  java: "java",
  go: "go",
  // 后端 & 脚本
  py: "python",
  rb: "ruby",
  php: "php",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  dart: "dart",
  scala: "scala",
});

/** 识别文件语言；不支持的语言返回 null（对应 `unsupported_language` 降级）。 */
export function detectLanguage(filePath: string): string | null {
  const extension = extname(filePath).slice(1).toLowerCase();
  return LANGUAGE_BY_EXTENSION[extension] ?? null;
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

/** 语法绑定（`Parser.setLanguage`）失败：如 dart ABI 15 高于锁版运行时支持范围；属于加载阶段，不是遍历阶段异常。 */
class LanguageBindError extends Error {
  constructor(cause: unknown) {
    super(`Parser.setLanguage 失败: ${summarizeError(cause)}`, { cause });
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

/** 解析阶段的异常归类：语法绑定失败仍按加载阶段（missing_runtime / load_error）处理，其余为遍历阶段异常。 */
function classifyParseFailure(error: unknown): AstRuntimeStatus {
  return error instanceof LanguageBindError ? classifyLoadFailure(error.cause) : traversalFailure(error);
}

/**
 * 锁版运行时（web-tree-sitter@0.24.2 + tree-sitter-wasms@0.1.13）已知无法解析的语法：语法 wasm 可加载（ABI 版本 14），
 * 但 tree-sitter-bash.wasm 的外部扫描器在解析 `[[ "$X" == 0 ]]` 等常见脚本语法时会调用运行时未导出的 env 符号
 * （isalpha / __assert_fail），web-tree-sitter 的惰性桩抛 `resolved is not a function`。该类语法按 unsupported_language
 * 显式降级（文本行号兜底），而不是报假 load_error 误导用户执行 setup.sh --force。升级锁版依赖并确认可解析后，删除对应条目即可恢复。
 */
export const RUNTIME_INCOMPATIBLE_LANGUAGES: ReadonlySet<string> = new Set(["bash"]);

function incompatibleGrammarStatus(language: string): AstRuntimeStatus {
  return {
    astMode: "fallback",
    fallbackReason: "unsupported_language",
    detail: `tree-sitter-${language}.wasm 与 web-tree-sitter@0.24.2 运行时不兼容，按不支持语言降级（文本行号兜底，无需重装依赖）`,
  };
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
      const Parser = require("web-tree-sitter") as TsParserModule;
      const wasmsPackageJson = require.resolve("tree-sitter-wasms/package.json") as string;
      const wasmsDir = join(dirname(wasmsPackageJson), "out");
      await Parser.init();
      return { Parser, wasmsDir };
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

function grammarFilePath(runtime: WasmRuntime, language: string): string {
  return join(runtime.wasmsDir, `tree-sitter-${language}.wasm`);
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
    const bytes = readFileSync(grammarFilePath(runtime, language));
    return await runtime.Parser.Language.load(new Uint8Array(bytes));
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

function nodeEndLine(node: TsNode): number {
  const end = node.endPosition.row + 1;
  return node.endPosition.column === 0 && end > nodeStartLine(node) ? end - 1 : end;
}

/** 节点的 1-based 闭区间行号。 */
function nodeLineRange(node: TsNode): [number, number] {
  return [nodeStartLine(node), nodeEndLine(node)];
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
  { type: "namespace_definition", scopeOnly: true, items: simpleItems(fieldName("name")) },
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
  { type: "namespace_declaration", scopeOnly: true, items: simpleItems(fieldName("name")) },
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

// --- 语法档案 ---

const PROFILE_TYPESCRIPT: LanguageProfile = { rules: tsRules, exportWrapper: "export_statement", wrappers: ["export_statement"], exported: tsExported };
const PROFILE_C: LanguageProfile = { rules: cRules, wrappers: [], exported: cExported };
const PROFILE_CPP: LanguageProfile = { rules: cppRules, wrappers: ["template_declaration"], exported: cppExported };

const LANGUAGE_PROFILES: Readonly<Record<string, LanguageProfile>> = Object.freeze({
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
});

/** 语言档案未覆盖的语法（如 dart）仍参与解析尝试，失败按 load_error 降级。 */
const FALLBACK_PROFILE: LanguageProfile = { rules: [], wrappers: [], exported: () => false };

/** ObjC 头文件指令：出现在 .h 中时升级为 objc 文法。 */
const OBJC_DIRECTIVE = /^\s*@(?:interface|protocol|implementation|class)\b/m;

// ---------------------------------------------------------------------------
// 文本归一化与哈希
// ---------------------------------------------------------------------------

const COMMENT_TYPE = /comment/;
const STRING_TYPE = /string|char|heredoc|regex/i;
const INTERPOLATION_TYPES = new Set(["template_substitution", "interpolation"]);
/** 各语法对注释节点命名不一，统一枚举后再按类型正则确认。 */
const COMMENT_NODE_TYPES = ["comment", "line_comment", "block_comment", "multiline_comment", "single_line_comment", "doc_comment", "line_doc_comment", "block_doc_comment", "documentation_comment"];
/** 成员初始化器中的匿名函数：结构哈希时只保留签名部分。 */
const ANONYMOUS_FUNCTION_TYPES = ["arrow_function", "function_expression", "lambda_literal", "closure_expression"];

const isCommentType = (type: string): boolean => COMMENT_TYPE.test(type);
const isStringType = (type: string): boolean => STRING_TYPE.test(type);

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
  let language = detectLanguage(filePath);
  if (!language) return { ok: false, status: fallbackStatus("unsupported_language") };
  // .h 按 Spec 映射为 C；但含 ObjC 指令的头文件（iOS 工程常态）按 objc 语法解析，objc 文法是 C 的超集
  if (language === "c" && OBJC_DIRECTIVE.test(content)) language = "objc";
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

/** 解析并在回调结束后释放 Tree / Parser（wasm 内存）；调用方须先经 loadLanguageStage 成功加载语法。绑定失败抛 LanguageBindError，其余异常属遍历阶段。 */
async function withParsedFile<T>(prep: ParsePreparation, language: TsLanguage, content: string, fn: (parsed: ParsedFile) => T): Promise<T> {
  const parser = new prep.runtime.Parser();
  let tree: TsTree | undefined;
  try {
    try {
      parser.setLanguage(language);
    } catch (error) {
      throw new LanguageBindError(error);
    }
    tree = parser.parse(content);
    return fn({ root: tree.rootNode, source: content, language: prep.language, profile: prep.profile, lineCount: countLines(content) });
  } finally {
    tree?.delete();
    parser.delete();
  }
}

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

/** 文件级命名空间（`namespace Demo\App;` / `namespace Foo;`）：没有 body，作用于其后的全部顶层符号。 */
const FILE_SCOPED_NAMESPACE_TYPES = new Set(["namespace_definition", "namespace_declaration"]);

function fileScopedNamespace(root: TsNode, ruleByType: Map<string, SymbolRule>): string | null {
  for (const child of root.namedChildren) {
    if (!FILE_SCOPED_NAMESPACE_TYPES.has(child.type)) continue;
    const rule = ruleByType.get(child.type);
    if (!rule) continue;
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
      // 签名 = 声明起点（export 包裹时为声明本身，其余包裹为包裹节点）到函数体 / 常量值 / 首个成员的起点
      const headerStart = wrapperNode && wrapperNode.type !== profile.exportWrapper ? wrapperNode.startIndex : candidate.startIndex;
      const headerEnd = item.body ? item.body.startIndex : item.value ? item.value.startIndex : item.headerStop ? item.headerStop.startIndex : candidate.endIndex;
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

      const [startLine, endLine] = nodeLineRange(node);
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
// 公共接口
// ---------------------------------------------------------------------------

/** 探测 WASM 运行时：核心已初始化且关键语法 wasm 存在、魔数正确。 */
export async function getAstRuntimeStatus(options?: AstRuntimeOptions): Promise<AstRuntimeStatus> {
  const resolved = await resolveRuntime(options?.runtimeLoader ?? loadDefaultWasmRuntime);
  if (!resolved.ok) return resolved.status;
  try {
    const probe = readFileSync(grammarFilePath(resolved.runtime, "typescript"));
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
    const symbols = await withParsedFile(prepared.prep, loaded.language, content, (parsed) => extractSymbolsFromTree(parsed, filePath).map((symbol) => symbol.info));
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
    const extract = (content: string) => withParsedFile(prepared.prep, loaded.language, content, (parsed) => extractSymbolsFromTree(parsed, filePath));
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
    const ranges = await withParsedFile(prepared.prep, loaded.language, content, (parsed) => {
      const symbols = extractSymbolsFromTree(parsed, filePath);
      const working = hunks.map((hunk) => {
        const [a, b] = hunkChangedRange(hunk, lineCount);
        return computeUnit(parsed, symbols, a, b);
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
    return await withParsedFile(prepared.prep, loaded.language, content, (parsed) => {
      const symbols = extractSymbolsFromTree(parsed, filePath);
      const offsets = lineStartOffsets(lines);
      return buildResult((line, text) => {
        const base = offsets[line - 1] ?? 0;
        const hasCode = findOccurrences(text, symbolName).some((column) => !isNoisePosition(parsed.root, base + column, symbolName.length));
        if (!hasCode) return { accept: false };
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
