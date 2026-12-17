import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  DEFAULT_CONTEXT_LINES,
  DEFAULT_MAX_LINES_PER_HUNK,
  setupHintFor,
} from "../plugins/code-review/src/types.ts";
import * as ast from "../plugins/code-review/src/ast.ts";

const AST_SOURCE = resolve(process.cwd(), "plugins/code-review/src/ast.ts");
const TYPES_SOURCE = resolve(process.cwd(), "plugins/code-review/src/types.ts");

/** 构造一个"运行时未安装"的 loader：与 Node 原生 MODULE_NOT_FOUND / ERR_MODULE_NOT_FOUND 错误同构。 */
function missingRuntimeLoader(code = "MODULE_NOT_FOUND") {
  return async () => {
    const err = new Error(`Cannot find module 'web-tree-sitter'`);
    err.code = code;
    throw err;
  };
}

function byQualifiedName(symbols) {
  const map = new Map();
  for (const symbol of symbols) {
    assert.ok(!map.has(symbol.qualifiedName), `符号限定名重复: ${symbol.qualifiedName}`);
    map.set(symbol.qualifiedName, symbol);
  }
  return map;
}

/** 断言单个符号的全部字段（exported / bodyHash 可按需省略）。 */
function assertSymbol(actual, expected, message) {
  const label = message ?? expected.qualifiedName;
  assert.equal(actual.name, expected.name, `${label}.name`);
  assert.equal(actual.kind, expected.kind, `${label}.kind`);
  assert.equal(actual.qualifiedName, expected.qualifiedName, `${label}.qualifiedName`);
  assert.equal(actual.startLine, expected.startLine, `${label}.startLine`);
  assert.equal(actual.endLine, expected.endLine, `${label}.endLine`);
  assert.equal(actual.signature, expected.signature, `${label}.signature`);
  if (expected.exported !== undefined) assert.equal(actual.exported, expected.exported, `${label}.exported`);
  assert.match(actual.bodyHash, /^[0-9a-f]{16}$/, `${label}.bodyHash 应为 16 位 hex`);
}

// ---------------------------------------------------------------------------
// 1. 语言识别映射（Spec 3.1）
// ---------------------------------------------------------------------------

test("test_detect_language_mappings", () => {
  const cases = [
    ["src/app.ts", "typescript"],
    ["src/app.ets", "typescript"],
    ["src/app.tsx", "tsx"],
    ["src/app.jsx", "tsx"],
    ["src/app.js", "javascript"],
    ["src/app.mjs", "javascript"],
    ["src/app.cjs", "javascript"],
    ["src/App.kt", "kotlin"],
    ["src/build.gradle.kts", "kotlin"],
    ["src/App.swift", "swift"],
    ["ios/Service.m", "objc"],
    ["ios/Service.mm", "objc"],
    ["src/Service.cs", "c_sharp"],
    ["src/main.rs", "rust"],
    ["legacy/foo.c", "c"],
    ["legacy/foo.h", "c"],
    ["legacy/foo.cc", "cpp"],
    ["legacy/foo.hpp", "cpp"],
    ["legacy/Foo.java", "java"],
    ["svc/main.go", "go"],
    ["scripts/tool.py", "python"],
    ["lib/handler.rb", "ruby"],
    ["web/index.php", "php"],
    ["scripts/deploy.sh", "bash"],
    ["scripts/deploy.bash", "bash"],
    ["scripts/deploy.zsh", "bash"],
    ["lib/app.dart", "dart"],
    ["lib/App.scala", "scala"],
    ["src/main.sc", "scala"],
    // Spec 3.1 已有语言的补齐扩展名
    ["src/app.mts", "typescript"],
    ["src/app.cts", "typescript"],
    ["types/stubs.pyi", "python"],
    ["gui/app.pyw", "python"],
    ["legacy/foo.inl", "cpp"],
    ["legacy/foo.ipp", "cpp"],
    ["legacy/foo.tpp", "cpp"],
    ["Demo.podspec", "ruby"],
    ["tasks/db.rake", "ruby"],
    ["demo.gemspec", "ruby"],
    ["web/view.phtml", "php"],
    // 三客户端 + 前后端新增的编程语言（tree-sitter-wasm@2.0.5）
    ["app/build.gradle", "groovy"],
    ["app/build.gradle.kts", "kotlin"], // kts 仍优先按 Kotlin 识别
    ["scripts/hooks.gradle", "groovy"],
    ["kernel/launch.cu", "cuda"],
    ["shaders/post.frag", "glsl"],
    ["pages/Main.qml", "qmljs"],
    ["game/player.gd", "gdscript"],
    ["firmware/sketch.ino", "arduino"],
    ["src/App.vue", "vue"],
    ["src/App.svelte", "svelte"],
    ["src/pages/index.astro", "astro"],
    ["src/Widget.res", "rescript"],
    ["src/Widget.resi", "rescript"],
    ["src/Main.elm", "elm"],
    ["web/page.templ", "templ"],
    ["api/schema.graphql", "graphql"],
    ["api/schema.gql", "graphql"],
    ["plugins/init.lua", "lua"],
    ["src/main.zig", "zig"],
    ["lib/service.ex", "elixir"],
    ["lib/service.exs", "elixir"],
    ["src/service.erl", "erlang"],
    ["include/service.hrl", "erlang"],
    ["src/Service.hs", "haskell"],
    ["src/core.clj", "clojure"],
    ["src/core.cljs", "clojure"],
    ["src/service.ml", "ocaml"],
    ["src/service.mli", "ocaml_interface"],
    ["contracts/Token.sol", "solidity"],
    ["scripts/deploy.ps1", "powershell"],
    ["scripts/deploy.psm1", "powershell"],
    ["scripts/deploy.psd1", "powershell"],
    ["scripts/tool.pl", "perl"],
    ["lib/Helper.pm", "perl"],
    ["analysis/plot.r", "r"],
    ["notebooks/run.jl", "julia"],
    ["src/tool.nim", "nim"],
    ["src/config.nims", "nim"],
    ["src/tool.d", "d"],
    ["src/app.gleam", "gleam"],
    ["legacy/num.f", "fortran"],
    ["legacy/num.for", "fortran"],
    ["legacy/num.f90", "fortran"],
    ["legacy/num.f95", "fortran"],
    ["legacy/num.f03", "fortran"],
    ["legacy/num.f08", "fortran"],
    ["ada/service.adb", "ada"],
    ["ada/service.ads", "ada"],
    ["kernel/startup.s", "asm"],
    ["kernel/startup.asm", "asm"],
    ["emacs/init.el", "elisp"],
    ["src/core.lisp", "commonlisp"],
    ["src/core.lsp", "commonlisp"],
    ["src/main.scm", "scheme"],
    ["src/main.ss", "scheme"],
    ["src/main.rkt", "racket"],
    ["vim/plugin.vim", "vim"],
    ["flake.nix", "nix"],
    ["db/migration.sql", "sql"],
    ["api/demo.proto", "proto"],
    ["db/schema.prisma", "prisma"],
    ["infra/main.tf", "terraform"],
    ["infra/vars.tfvars", "terraform"],
    ["infra/policy.hcl", "hcl"],
    ["cmake/FindFoo.cmake", "cmake"],
    ["Makefile", "make"],
    ["makefile", "make"],
    ["GNUmakefile", "make"],
    ["build/tools.mk", "make"],
    ["Dockerfile", "dockerfile"],
    ["app.dockerfile", "dockerfile"],
    ["Dockerfile.prod", "dockerfile"],
    ["Justfile", "just"],
    ["justfile", "just"],
    ["recipes/build.just", "just"],
    ["CMakeLists.txt", "cmake"],
    ["ios/Podfile", "ruby"],
    ["Gemfile", "ruby"],
    ["Rakefile", "ruby"],
    ["ci/Jenkinsfile", "groovy"],
    // 描述性 / 数据 / 纯配置语言保持 unsupported_language（即使 tree-sitter-wasm 包内含其文法）
    ["api/foo.idl", null],
    ["config/app.yaml", null],
    ["config/app.yml", null],
    ["README.md", null],
    ["index.html", null],
    ["app.css", null],
    ["app.ini", null],
    ["data.csv", null],
    ["data.tsv", null],
    ["package.json", null],
    ["pyproject.toml", null],
    ["res/layout.xml", null],
    ["res/drawable.svg", null],
    ["config.kdl", null],
    ["doc.tex", null],
    ["src/noext", null],
    ["src/.hidden", null],
    ["Makefile.bak", "make"],
    ["Makefile.am", "make"],
    ["Dockerfile.dev", "dockerfile"],
  ];
  for (const [file, expected] of cases) {
    assert.equal(ast.detectLanguage(file), expected, `detectLanguage(${file})`);
  }
  // 大小写不敏感；目录中的点号不干扰
  assert.equal(ast.detectLanguage("/a.b/Service.M"), "objc");
  assert.equal(ast.detectLanguage("x.TS"), "typescript");
  assert.equal(ast.detectLanguage("DOCKERFILE"), "dockerfile");
  assert.equal(ast.detectLanguage("src/Makefile"), "make");
  // `.m` 归 ObjC（matlab 未开启）；`.html` 不被 angular 误占
  assert.equal(ast.detectLanguage("matlab/plot.m"), "objc");
  assert.equal(ast.detectLanguage("src/app.component.html"), null);
  // 映射表自身约束：值必须是 LANGUAGE_PROFILES 中已登记的语言，或明确走无符号规则 FALLBACK_PROFILE 的 SFC / 纯脚本语言
  const registered = new Set(Object.keys(ast.LANGUAGE_PROFILES));
  const fallbackOnly = new Set(["vue", "svelte", "astro", "dockerfile", "asm"]);
  for (const [key, language] of [...Object.entries(ast.LANGUAGE_BY_EXTENSION), ...Object.entries(ast.LANGUAGE_BY_BASENAME)]) {
    assert.ok(registered.has(language) || fallbackOnly.has(language), `LANGUAGE_BY_EXTENSION[${key}] = ${language} 未在 LANGUAGE_PROFILES 登记`);
    assert.notEqual(registered.has(language), fallbackOnly.has(language), `${language} 只能二选一：登记规则或 FALLBACK_PROFILE`);
  }
});

// ---------------------------------------------------------------------------
// 2. 真实 WASM 运行时：7 种语言的符号提取
// ---------------------------------------------------------------------------

test("test_wasm_loads_and_extracts_symbols_across_7_languages", async () => {
  const typescript = [
    'import { Item } from "./item.ts";',
    "",
    "export interface Repo {",
    "  find(id: string): Item | null;",
    "}",
    "",
    "export class Service implements Repo {",
    "  private count = 0;",
    "  constructor(private readonly repo: Repo) {}",
    "  find(id: string): Item | null {",
    "    return null;",
    "  }",
    "  async run(input: string): Promise<void> {",
    "    await Promise.resolve(input);",
    "  }",
    "}",
    "",
    "export function computeDiscount(price: number, rate: number): number {",
    "  return price * rate;",
    "}",
    "",
    "export const MAX_RETRIES = 3;",
    "const arrowHelper = (a: number) => a + 1;",
  ];
  const python = [
    "MAX_RETRIES = 3",
    "",
    "",
    'class Service(Base):',
    '    """doc"""',
    "",
    "    def __init__(self, repo):",
    "        self.repo = repo",
    "",
    "    def find(self, id):",
    "        return None",
    "",
    "",
    "async def top_level(a, b=1):",
    "    return a + b",
  ];
  const kotlin = [
    "package demo",
    "",
    "const val MAX_RETRIES = 3",
    "",
    "interface Repo {",
    "    fun find(id: String): Item?",
    "}",
    "",
    "class Service(private val repo: Repo) : Base() {",
    "    fun find(id: String): Item? {",
    "        return null",
    "    }",
    "    suspend fun run(input: String) {",
    "        input.length",
    "    }",
    "}",
    "",
    "fun topLevel(a: Int): Int = a",
  ];
  const swift = [
    "public let maxRetries = 3",
    "",
    "public struct Point {",
    "    var x: Int",
    "    public func norm() -> Double {",
    "        return Double(x)",
    "    }",
    "}",
    "",
    "public protocol Repo {",
    "    func find(id: String) -> Int?",
    "}",
    "",
    "public class Service: Repo {",
    "    public init() {}",
    "    public func find(id: String) -> Int? {",
    "        return nil",
    "    }",
    "}",
    "",
    "func topLevel(_ a: Int) -> Int { return a }",
  ];
  const objc = [
    '#import "Service.h"',
    "",
    "static const NSInteger kHidden = 1;",
    "",
    "@implementation Service",
    "- (instancetype)init {",
    "    return [super init];",
    "}",
    "- (void)runWithOptions:(NSDictionary *)options completion:(void (^)(BOOL ok))completion {",
    "    completion(YES);",
    "}",
    "@end",
    "",
    "void globalFunction(int x) {",
    "}",
  ];
  const objcHeader = [
    "@interface Service : NSObject <Repo>",
    "- (void)runWithOptions:(NSDictionary *)options completion:(void (^)(BOOL ok))completion;",
    "@end",
  ];
  const rust = [
    "pub const MAX_RETRIES: u32 = 3;",
    "",
    "pub trait Repo {",
    '    fn find(&self, id: &str) -> Option<String>;',
    "}",
    "",
    "pub struct Service {",
    "    count: u32,",
    "}",
    "",
    "impl Service {",
    "    pub fn new() -> Self {",
    "        Self { count: 0 }",
    "    }",
    "    fn count(&self) -> u32 {",
    "        self.count",
    "    }",
    "}",
    "",
    "fn top_level(x: u32) -> u32 {",
    "    x",
    "}",
  ];
  const csharp = [
    "namespace Demo",
    "{",
    "    public static class Constants",
    "    {",
    "        public const int MaxRetries = 3;",
    "    }",
    "",
    "    public interface IRepo",
    "    {",
    "        Item Find(string id);",
    "    }",
    "",
    "    public sealed class Service : IRepo",
    "    {",
    "        private readonly IRepo _repo;",
    "        public Service(IRepo repo) { _repo = repo; }",
    "        public Item Find(string id)",
    "        {",
    "            return null;",
    "        }",
    "        internal void Reset() { }",
    "    }",
    "}",
  ];

  const cases = [
    {
      file: "service.ts",
      lines: typescript,
      expected: [
        { name: "Repo", kind: "interface", qualifiedName: "Repo", startLine: 3, endLine: 5, signature: "export interface Repo", exported: true },
        { name: "find", kind: "method", qualifiedName: "Repo.find", startLine: 4, endLine: 4, signature: "find(id: string): Item | null", exported: true },
        { name: "Service", kind: "class", qualifiedName: "Service", startLine: 7, endLine: 16, signature: "export class Service implements Repo", exported: true },
        { name: "constructor", kind: "method", qualifiedName: "Service.constructor", startLine: 9, endLine: 9, signature: "constructor(private readonly repo: Repo)", exported: true },
        { name: "find", kind: "method", qualifiedName: "Service.find", startLine: 10, endLine: 12, signature: "find(id: string): Item | null", exported: true },
        { name: "run", kind: "method", qualifiedName: "Service.run", startLine: 13, endLine: 15, signature: "async run(input: string): Promise<void>", exported: true },
        { name: "computeDiscount", kind: "function", qualifiedName: "computeDiscount", startLine: 18, endLine: 20, signature: "export function computeDiscount(price: number, rate: number): number", exported: true },
        { name: "MAX_RETRIES", kind: "constant", qualifiedName: "MAX_RETRIES", startLine: 22, endLine: 22, signature: "export const MAX_RETRIES", exported: true },
        { name: "arrowHelper", kind: "function", qualifiedName: "arrowHelper", startLine: 23, endLine: 23, signature: "const arrowHelper = (a: number) =>", exported: false },
      ],
    },
    {
      file: "service.py",
      lines: python,
      expected: [
        { name: "MAX_RETRIES", kind: "constant", qualifiedName: "MAX_RETRIES", startLine: 1, endLine: 1, signature: "MAX_RETRIES", exported: true },
        { name: "Service", kind: "class", qualifiedName: "Service", startLine: 4, endLine: 11, signature: "class Service(Base):", exported: true },
        { name: "__init__", kind: "method", qualifiedName: "Service.__init__", startLine: 7, endLine: 8, signature: "def __init__(self, repo):", exported: true },
        { name: "find", kind: "method", qualifiedName: "Service.find", startLine: 10, endLine: 11, signature: "def find(self, id):", exported: true },
        { name: "top_level", kind: "function", qualifiedName: "top_level", startLine: 14, endLine: 15, signature: "async def top_level(a, b=1):", exported: true },
      ],
    },
    {
      file: "Service.kt",
      lines: kotlin,
      expected: [
        { name: "MAX_RETRIES", kind: "constant", qualifiedName: "MAX_RETRIES", startLine: 3, endLine: 3, signature: "const val MAX_RETRIES", exported: true },
        { name: "Repo", kind: "interface", qualifiedName: "Repo", startLine: 5, endLine: 7, signature: "interface Repo", exported: true },
        { name: "find", kind: "method", qualifiedName: "Repo.find", startLine: 6, endLine: 6, signature: "fun find(id: String): Item?", exported: true },
        { name: "Service", kind: "class", qualifiedName: "Service", startLine: 9, endLine: 16, signature: "class Service(private val repo: Repo) : Base()", exported: true },
        { name: "find", kind: "method", qualifiedName: "Service.find", startLine: 10, endLine: 12, signature: "fun find(id: String): Item?", exported: true },
        { name: "run", kind: "method", qualifiedName: "Service.run", startLine: 13, endLine: 15, signature: "suspend fun run(input: String)", exported: true },
        { name: "topLevel", kind: "function", qualifiedName: "topLevel", startLine: 18, endLine: 18, signature: "fun topLevel(a: Int): Int", exported: true },
      ],
    },
    {
      file: "Service.swift",
      lines: swift,
      expected: [
        { name: "maxRetries", kind: "constant", qualifiedName: "maxRetries", startLine: 1, endLine: 1, signature: "public let maxRetries", exported: true },
        { name: "Point", kind: "struct", qualifiedName: "Point", startLine: 3, endLine: 8, signature: "public struct Point", exported: true },
        { name: "norm", kind: "method", qualifiedName: "Point.norm", startLine: 5, endLine: 7, signature: "public func norm() -> Double", exported: true },
        { name: "Repo", kind: "interface", qualifiedName: "Repo", startLine: 10, endLine: 12, signature: "public protocol Repo", exported: true },
        { name: "find", kind: "method", qualifiedName: "Repo.find", startLine: 11, endLine: 11, signature: "func find(id: String) -> Int?", exported: true },
        { name: "Service", kind: "class", qualifiedName: "Service", startLine: 14, endLine: 19, signature: "public class Service: Repo", exported: true },
        { name: "init", kind: "method", qualifiedName: "Service.init", startLine: 15, endLine: 15, signature: "public init()", exported: true },
        { name: "find", kind: "method", qualifiedName: "Service.find", startLine: 16, endLine: 18, signature: "public func find(id: String) -> Int?", exported: true },
        { name: "topLevel", kind: "function", qualifiedName: "topLevel", startLine: 21, endLine: 21, signature: "func topLevel(_ a: Int) -> Int", exported: false },
      ],
    },
    {
      file: "Service.m",
      lines: objc,
      expected: [
        { name: "kHidden", kind: "constant", qualifiedName: "kHidden", startLine: 3, endLine: 3, signature: "static const NSInteger kHidden", exported: false },
        { name: "Service", kind: "class", qualifiedName: "Service", startLine: 5, endLine: 12, signature: "@implementation Service", exported: false },
        { name: "init", kind: "method", qualifiedName: "Service.init", startLine: 6, endLine: 8, signature: "- (instancetype)init", exported: false },
        { name: "runWithOptions:completion:", kind: "method", qualifiedName: "Service.runWithOptions:completion:", startLine: 9, endLine: 11, signature: "- (void)runWithOptions:(NSDictionary *)options completion:(void (^)(BOOL ok))completion", exported: false },
        { name: "globalFunction", kind: "function", qualifiedName: "globalFunction", startLine: 14, endLine: 15, signature: "void globalFunction(int x)", exported: true },
      ],
    },
    {
      file: "Service.h",
      lines: objcHeader,
      expected: [
        { name: "Service", kind: "class", qualifiedName: "Service", startLine: 1, endLine: 3, signature: "@interface Service : NSObject <Repo>", exported: true },
        { name: "runWithOptions:completion:", kind: "method", qualifiedName: "Service.runWithOptions:completion:", startLine: 2, endLine: 2, signature: "- (void)runWithOptions:(NSDictionary *)options completion:(void (^)(BOOL ok))completion", exported: true },
      ],
    },
    {
      file: "service.rs",
      lines: rust,
      expected: [
        { name: "MAX_RETRIES", kind: "constant", qualifiedName: "MAX_RETRIES", startLine: 1, endLine: 1, signature: "pub const MAX_RETRIES: u32", exported: true },
        { name: "Repo", kind: "interface", qualifiedName: "Repo", startLine: 3, endLine: 5, signature: "pub trait Repo", exported: true },
        { name: "find", kind: "method", qualifiedName: "Repo.find", startLine: 4, endLine: 4, signature: "fn find(&self, id: &str) -> Option<String>", exported: true },
        { name: "Service", kind: "struct", qualifiedName: "Service", startLine: 7, endLine: 9, signature: "pub struct Service", exported: true },
        { name: "new", kind: "method", qualifiedName: "Service.new", startLine: 12, endLine: 14, signature: "pub fn new() -> Self", exported: true },
        { name: "count", kind: "method", qualifiedName: "Service.count", startLine: 15, endLine: 17, signature: "fn count(&self) -> u32", exported: false },
        { name: "top_level", kind: "function", qualifiedName: "top_level", startLine: 20, endLine: 22, signature: "fn top_level(x: u32) -> u32", exported: false },
      ],
    },
    {
      file: "Service.cs",
      lines: csharp,
      expected: [
        { name: "Constants", kind: "class", qualifiedName: "Demo.Constants", startLine: 3, endLine: 6, signature: "public static class Constants", exported: true },
        { name: "MaxRetries", kind: "constant", qualifiedName: "Demo.Constants.MaxRetries", startLine: 5, endLine: 5, signature: "public const int MaxRetries", exported: true },
        { name: "IRepo", kind: "interface", qualifiedName: "Demo.IRepo", startLine: 8, endLine: 11, signature: "public interface IRepo", exported: true },
        { name: "Find", kind: "method", qualifiedName: "Demo.IRepo.Find", startLine: 10, endLine: 10, signature: "Item Find(string id)", exported: true },
        { name: "Service", kind: "class", qualifiedName: "Demo.Service", startLine: 13, endLine: 22, signature: "public sealed class Service : IRepo", exported: true },
        { name: "Service", kind: "method", qualifiedName: "Demo.Service.Service", startLine: 16, endLine: 16, signature: "public Service(IRepo repo)", exported: true },
        { name: "Find", kind: "method", qualifiedName: "Demo.Service.Find", startLine: 17, endLine: 20, signature: "public Item Find(string id)", exported: true },
        { name: "Reset", kind: "method", qualifiedName: "Demo.Service.Reset", startLine: 21, endLine: 21, signature: "internal void Reset()", exported: false },
      ],
    },
  ];

  for (const testCase of cases) {
    const result = await ast.extractSymbols(testCase.file, testCase.lines.join("\n") + "\n");
    assert.equal(result.astMode, "wasm", `${testCase.file} astMode`);
    assert.equal(result.fallbackReason, undefined, `${testCase.file} fallbackReason`);
    assert.equal(result.setupHint, undefined, `${testCase.file} setupHint`);
    assert.deepEqual(
      result.symbols.map((s) => s.qualifiedName),
      testCase.expected.map((s) => s.qualifiedName),
      `${testCase.file} 符号集合与顺序`,
    );
    const symbols = byQualifiedName(result.symbols);
    for (const expected of testCase.expected) {
      assertSymbol(symbols.get(expected.qualifiedName), expected, `${testCase.file}`);
    }
    // 按出现顺序输出，且公共字段不含内部节点引用（可直接 JSON 序列化）
    for (let i = 1; i < result.symbols.length; i++) {
      assert.ok(result.symbols[i].startLine >= result.symbols[i - 1].startLine, `${testCase.file} 符号应按行序排列`);
    }
    assert.deepEqual(JSON.parse(JSON.stringify(result)), result, `${testCase.file} 结果应可 JSON 往返`);
  }

  // bodyHash 区分不同函数体；同一函数体重复出现则哈希一致
  const ts = await ast.extractSymbols("service.ts", typescript.join("\n") + "\n");
  const tsSymbols = byQualifiedName(ts.symbols);
  assert.notEqual(tsSymbols.get("Service.find").bodyHash, tsSymbols.get("Service.run").bodyHash);
  const dup = await ast.extractSymbols(
    "dup.ts",
    "function a() { return 1; }\nfunction b() { return 1; }\nfunction c() { return 2; }\n",
  );
  const dupSymbols = byQualifiedName(dup.symbols);
  assert.equal(dupSymbols.get("a").bodyHash, dupSymbols.get("b").bodyHash, "相同函数体应得到相同 bodyHash");
  assert.notEqual(dupSymbols.get("a").bodyHash, dupSymbols.get("c").bodyHash);

  // 空文件 / 纯注释文件不抛错且无符号
  const empty = await ast.extractSymbols("empty.ts", "");
  assert.equal(empty.astMode, "wasm");
  assert.deepEqual(empty.symbols, []);
  // 带语法错误（编辑中途）的文件仍尽力提取，不抛错
  const broken = await ast.extractSymbols("broken.ts", "export function ok(a: number) { return a; }\nfunction broken(: {\n");
  assert.equal(broken.astMode, "wasm");
  assert.equal(broken.symbols[0]?.qualifiedName, "ok");
});

// ---------------------------------------------------------------------------
// 3. 变更符号：签名变更 vs 函数体变更、纯注释忽略、删除文件
// ---------------------------------------------------------------------------

test("test_analyze_changed_symbols_signature_vs_body_and_deleted_file", async () => {
  const before = [
    "export function greet(name: string, times: number): string {", // 1
    '  let out = "";', // 2
    "  for (let i = 0; i < times; i++) out += name;", // 3
    "  return out;", // 4
    "}", // 5
    "", // 6
    "class Counter {", // 7
    "  private n = 0;", // 8
    "  increment(step: number = 1) {", // 9
    "    this.n += step;", // 10
    "  }", // 11
    "}", // 12
  ];
  const oldContent = before.join("\n") + "\n";

  // a) 参数类型变更 → signatureChanged: true
  const signatureEdit = before.map((line, i) => (i === 0 ? line.replace("times: number", "times: bigint") : line));
  const signatureResult = await ast.analyzeChangedSymbols("greet.ts", oldContent, signatureEdit.join("\n") + "\n", [1]);
  assert.equal(signatureResult.astMode, "wasm");
  assert.equal(signatureResult.changedSymbols.length, 1);
  assert.deepEqual(signatureResult.changedSymbols[0], {
    name: "greet",
    kind: "function",
    qualifiedName: "greet",
    change: "modified",
    signatureChanged: true,
    oldSignature: "export function greet(name: string, times: number): string",
    newSignature: "export function greet(name: string, times: bigint): string",
    startLine: 1,
    endLine: 5,
    coordinateSpace: "new",
  });

  // b) 仅函数体变更 → signatureChanged: false
  const bodyEdit = before.map((line, i) => (i === 1 ? '  let out = "x";' : line));
  const bodyResult = await ast.analyzeChangedSymbols("greet.ts", oldContent, bodyEdit.join("\n") + "\n", [2]);
  assert.equal(bodyResult.changedSymbols.length, 1);
  const greet = bodyResult.changedSymbols[0];
  assert.equal(greet.qualifiedName, "greet");
  assert.equal(greet.change, "modified");
  assert.equal(greet.signatureChanged, false);
  assert.equal(greet.oldSignature, greet.newSignature);

  // c) 纯注释变更（函数体内 + 文件顶部）→ []
  const commentEdit = ["// header comment", ...before.flatMap((line, i) => (i === 1 ? [line, "  // note"] : [line]))];
  const commentResult = await ast.analyzeChangedSymbols("greet.ts", oldContent, commentEdit.join("\n") + "\n", [1, 3]);
  assert.deepEqual(commentResult.changedSymbols, []);

  // d) 方法体变更只报告方法本身，不把外层 class 误报为 modified
  const methodEdit = before.map((line, i) => (i === 9 ? "    this.n -= step;" : line));
  const methodResult = await ast.analyzeChangedSymbols("greet.ts", oldContent, methodEdit.join("\n") + "\n", [10]);
  assert.deepEqual(
    methodResult.changedSymbols.map((s) => [s.qualifiedName, s.change, s.signatureChanged]),
    [["Counter.increment", "modified", false]],
  );

  // e) 新增方法：方法 added，且 class 结构变化 → class modified（signatureChanged: false）
  const addedMethod = [...before.slice(0, 11), "  decrement() {}", before[11]];
  const addedResult = await ast.analyzeChangedSymbols("greet.ts", oldContent, addedMethod.join("\n") + "\n", [12]);
  const addedMap = new Map(addedResult.changedSymbols.map((s) => [s.qualifiedName, s]));
  assert.equal(addedMap.get("Counter.decrement")?.change, "added");
  assert.equal(addedMap.get("Counter.decrement")?.coordinateSpace, "new");
  assert.equal(addedMap.get("Counter")?.change, "modified");
  assert.equal(addedMap.get("Counter")?.signatureChanged, false);
  assert.equal(addedMap.has("greet"), false);

  // f) 仅 import / 顶层空行变动 → []
  const importEdit = ['import x from "./x.ts";', ...before];
  const importResult = await ast.analyzeChangedSymbols("greet.ts", oldContent, importEdit.join("\n") + "\n", [1]);
  assert.deepEqual(importResult.changedSymbols, []);

  // g) 删除文件 → 旧内容全部符号标记 deleted，坐标空间 old，行号取旧内容
  const deletedResult = await ast.analyzeChangedSymbols("greet.ts", oldContent, null, []);
  assert.equal(deletedResult.astMode, "wasm");
  assert.deepEqual(
    deletedResult.changedSymbols.map((s) => [s.qualifiedName, s.change, s.coordinateSpace, s.startLine, s.endLine]),
    [
      ["greet", "deleted", "old", 1, 5],
      ["Counter", "deleted", "old", 7, 12],
      ["Counter.increment", "deleted", "old", 9, 11],
    ],
  );

  // h) 新增文件 → 全部 added，坐标空间 new
  const addedFile = await ast.analyzeChangedSymbols("greet.ts", null, oldContent, []);
  assert.deepEqual(
    addedFile.changedSymbols.map((s) => [s.qualifiedName, s.change, s.coordinateSpace]),
    [
      ["greet", "added", "new"],
      ["Counter", "added", "new"],
      ["Counter.increment", "added", "new"],
    ],
  );

  // i) 纯删除函数体内一行（new 坐标空间没有变更行）仍判定为 modified，不依赖 changedLines
  const deletedLine = before.filter((_, i) => i !== 1);
  const deletedLineResult = await ast.analyzeChangedSymbols("greet.ts", oldContent, deletedLine.join("\n") + "\n", []);
  assert.deepEqual(deletedLineResult.changedSymbols.map((s) => [s.qualifiedName, s.change, s.signatureChanged, s.startLine, s.endLine]), [["greet", "modified", false, 1, 4]]);

  // j) 重载：同名同 kind 以签名/函数体配对，不会互相误配
  const overloadsOld = "class A {\n  f(x: number): number { return 1; }\n  f(x: string): string { return 'a'; }\n}\n";
  const overloadsNew = "class A {\n  f(x: number): number { return 2; }\n  f(x: string): string { return 'a'; }\n  f(x: boolean): boolean { return true; }\n}\n";
  const overloadResult = await ast.analyzeChangedSymbols("a.ts", overloadsOld, overloadsNew, [2, 4]);
  // 输出顺序：new 坐标空间在前，其后按文档顺序（startLine, endLine）
  assert.deepEqual(
    overloadResult.changedSymbols.map((s) => [s.qualifiedName, s.change, s.signatureChanged, s.newSignature]),
    [
      ["A", "modified", false, "class A"],
      ["A.f", "modified", false, "f(x: number): number"],
      ["A.f", "added", false, "f(x: boolean): boolean"],
    ],
  );
});

// ---------------------------------------------------------------------------
// 4. hunk 扩展：完整方法、重叠合并、超长截断
// ---------------------------------------------------------------------------

test("test_expand_hunks_to_ast_ranges_expands_merges_and_truncates", async () => {
  const lines = [
    'import { x } from "./x.ts";', // 1
    "", // 2
    "export function alpha(a: number): number {", // 3
    "  const y = a + 1;", // 4
    "  return y;", // 5
    "}", // 6
    "", // 7
    "export function beta(b: number): number {", // 8
    "  const y = b * 2;", // 9
    "  // change here", // 10
    "  return y;", // 11
    "}", // 12
    "", // 13
    "export function huge(n: number): number {", // 14
    ...Array.from({ length: 250 }, (_, i) => `  acc += ${i};`), // 15..264
    "  return acc;", // 265
    "}", // 266
  ];
  const content = lines.join("\n") + "\n";
  const hunk = (newStart, newLines = 1) => ({ oldStart: newStart, oldLines: newLines, newStart, newLines });

  // a) 变更落在方法内 → 扩展到完整方法（含签名行与右花括号）
  const single = await ast.expandHunksToAstRanges("svc.ts", content, [hunk(4)]);
  assert.equal(single.astMode, "wasm");
  assert.equal(single.fallbackReason, undefined);
  assert.deepEqual(single.ranges, [
    { startLine: 3, endLine: 6, truncated: false, signature: "export function alpha(a: number): number", enclosingSymbol: "alpha" },
  ]);

  // b) 同一方法内两个 hunk → 合并为一个区间
  const merged = await ast.expandHunksToAstRanges("svc.ts", content, [hunk(9), hunk(11)]);
  assert.deepEqual(
    merged.ranges.map((r) => [r.startLine, r.endLine, r.truncated, r.enclosingSymbol]),
    [[8, 12, false, "beta"]],
  );

  // c) 不同方法的 hunk 不互相合并，按行序输出
  const separate = await ast.expandHunksToAstRanges("svc.ts", content, [hunk(9), hunk(4)]);
  assert.deepEqual(
    separate.ranges.map((r) => [r.startLine, r.endLine, r.enclosingSymbol]),
    [[3, 6, "alpha"], [8, 12, "beta"]],
  );

  // d) 超长函数：以 hunk 为中心裁剪到 maxLinesPerHunk，并保留签名头
  const truncated = await ast.expandHunksToAstRanges("svc.ts", content, [hunk(140)]);
  assert.equal(truncated.ranges.length, 1);
  const big = truncated.ranges[0];
  assert.equal(big.truncated, true);
  assert.equal(big.endLine - big.startLine + 1, DEFAULT_MAX_LINES_PER_HUNK);
  assert.equal(big.signature, "export function huge(n: number): number");
  assert.equal(big.enclosingSymbol, "huge");
  assert.ok(big.startLine < 140 && 140 < big.endLine, "裁剪后区间必须仍覆盖变更行");
  assert.ok(big.startLine > 14 && big.endLine < 266, "超长函数不应被整体输出");

  // e) 自定义上限；变更行靠近函数头部时从签名行开始
  const tight = await ast.expandHunksToAstRanges("svc.ts", content, [hunk(15)], { maxLinesPerHunk: 20 });
  assert.deepEqual(tight.ranges, [
    { startLine: 14, endLine: 33, truncated: true, signature: "export function huge(n: number): number", enclosingSymbol: "huge" },
  ]);

  // f) 不在任何符号内的变更（import 行）→ 退化为 hunk 自身行区间，无签名
  const topLevel = await ast.expandHunksToAstRanges("svc.ts", content, [hunk(1)]);
  assert.deepEqual(topLevel.ranges, [{ startLine: 1, endLine: 1, truncated: false }]);
  assert.equal("signature" in topLevel.ranges[0], false);
  assert.equal("enclosingSymbol" in topLevel.ranges[0], false);

  // g) 多行 hunk 覆盖两个方法 → 合并为连续区间，签名取首个命中单元
  const spanning = await ast.expandHunksToAstRanges("svc.ts", content, [{ oldStart: 5, oldLines: 5, newStart: 5, newLines: 5 }]);
  assert.deepEqual(
    spanning.ranges.map((r) => [r.startLine, r.endLine, r.enclosingSymbol, r.truncated]),
    [[3, 12, "alpha", false]],
  );

  // h) 纯删除 hunk（newLines === 0）以删除点所在行为锚点，不抛错
  const deletion = await ast.expandHunksToAstRanges("svc.ts", content, [{ oldStart: 9, oldLines: 1, newStart: 8, newLines: 0 }]);
  assert.deepEqual(deletion.ranges, [
    { startLine: 8, endLine: 12, truncated: false, signature: "export function beta(b: number): number", enclosingSymbol: "beta" },
  ]);

  // i) 空 hunks → 空结果
  const none = await ast.expandHunksToAstRanges("svc.ts", content, []);
  assert.deepEqual(none.ranges, []);

  // j) 超出内容行号的 hunk 被钳制到文件末尾，不抛错
  const overflow = await ast.expandHunksToAstRanges("svc.ts", content, [{ oldStart: 260, oldLines: 1, newStart: 260, newLines: 500 }]);
  assert.equal(overflow.ranges.length, 1);
  assert.ok(overflow.ranges[0].endLine <= lines.length);
});

// ---------------------------------------------------------------------------
// 5. 引用过滤：剔除注释与字符串中的命中
// ---------------------------------------------------------------------------

test("test_filter_references_strips_comments_and_strings", async () => {
  const content = [
    "// fooBar is a helper", // 1
    'const label = "fooBar";', // 2
    "function handle() {", // 3
    "  fooBar(x);", // 4
    "  const tpl = `value ${fooBar(y)}`;", // 5
    "  /* fooBar */", // 6
    "  fooBar(z); // fooBar again", // 7
    "}", // 8
  ].join("\n") + "\n";

  const result = await ast.filterReferencesWithAst("refs.ts", content, "fooBar", [1, 2, 4]);
  assert.equal(result.astMode, "wasm");
  assert.equal(result.filteredOutCount, 2);
  assert.equal(result.matches.length, 1);
  assert.equal(result.matches[0].line, 4);
  assert.equal(result.matches[0].enclosingSymbol, "handle");
  assert.ok(result.matches[0].snippet.includes("fooBar(x)"));
  // 默认上下文 3 行：第 1..7 行
  assert.equal(result.matches[0].snippet.split("\n").length, 7);
  assert.ok(result.matches[0].snippet.includes(`${4}:`), "snippet 带行号");

  // 自定义上下文 1 行
  const narrow = await ast.filterReferencesWithAst("refs.ts", content, "fooBar", [4], { contextLines: 1 });
  assert.equal(narrow.matches[0].snippet.split("\n").length, 3);

  // 模板字符串 ${} 插值中的引用是真实代码，块注释中的命中被剔除
  const mixed = await ast.filterReferencesWithAst("refs.ts", content, "fooBar", [5, 6]);
  assert.equal(mixed.filteredOutCount, 1);
  assert.deepEqual(mixed.matches.map((m) => m.line), [5]);

  // 同一行既有注释命中又有真实调用 → 保留（只要求存在非注释/字符串的出现）
  const both = await ast.filterReferencesWithAst("refs.ts", content, "fooBar", [7]);
  assert.equal(both.filteredOutCount, 0);
  assert.deepEqual(both.matches.map((m) => [m.line, m.enclosingSymbol]), [[7, "handle"]]);

  // 候选行去重；越界行忽略；无有效出现的行按噪声剔除
  const dup = await ast.filterReferencesWithAst("refs.ts", content, "fooBar", [4, 4, 999]);
  assert.equal(dup.matches.length, 1);
  assert.equal(dup.filteredOutCount, 0);
  const none = await ast.filterReferencesWithAst("refs.ts", content, "fooBar", [3]);
  assert.equal(none.matches.length, 0);
  assert.equal(none.filteredOutCount, 1);

  // 上下文默认 3 行，靠近文件末尾时按文件行数截断（第 4..8 行，共 5 行）
  const tail = await ast.filterReferencesWithAst("refs.ts", content, "fooBar", [7]);
  assert.equal(tail.matches[0].line, 7);
  assert.equal(tail.matches[0].snippet.split("\n").length, 5);
  assert.equal(DEFAULT_CONTEXT_LINES, 3);
});

// ---------------------------------------------------------------------------
// 6. 真实 missing_runtime 降级 vs unsupported_language 降级
// ---------------------------------------------------------------------------

test("test_real_missing_runtime_vs_unsupported_language_fallback", async (t) => {
  const tsCode = "export function alpha(a: number): number {\n  return a;\n}\n";
  const hunks = [{ oldStart: 1, oldLines: 1, newStart: 2, newLines: 1 }];

  await t.test("Subtest A: injects MODULE_NOT_FOUND loader + isolated no-node_modules subprocess", async () => {
    for (const code of ["MODULE_NOT_FOUND", "ERR_MODULE_NOT_FOUND"]) {
      const options = { runtimeLoader: missingRuntimeLoader(code) };
      const status = await ast.getAstRuntimeStatus(options);
      assert.equal(status.astMode, "fallback", code);
      assert.equal(status.fallbackReason, "missing_runtime", code);
      assert.ok(status.setupHint?.includes("scripts/setup.sh"), code);
      assert.equal(status.setupHint, setupHintFor("missing_runtime"));

      const extracted = await ast.extractSymbols("x.ts", tsCode, options);
      assert.equal(extracted.astMode, "fallback");
      assert.equal(extracted.fallbackReason, "missing_runtime");
      assert.ok(extracted.setupHint?.includes("scripts/setup.sh"));
      assert.deepEqual(extracted.symbols, []);

      // 范围扩展不抛错，退化为文本行号区间
      const expanded = await ast.expandHunksToAstRanges("x.ts", tsCode, hunks, options);
      assert.equal(expanded.astMode, "fallback");
      assert.equal(expanded.fallbackReason, "missing_runtime");
      assert.deepEqual(expanded.ranges.map((r) => [r.startLine, r.endLine, r.truncated]), [[2, 2, false]]);

      const changed = await ast.analyzeChangedSymbols("x.ts", tsCode, tsCode.replace("return a", "return a + 1"), [2], options);
      assert.equal(changed.astMode, "fallback");
      assert.deepEqual(changed.changedSymbols, []);

      const refs = await ast.filterReferencesWithAst("x.ts", tsCode, "alpha", [1], options);
      assert.equal(refs.astMode, "fallback");
      assert.equal(refs.filteredOutCount, 0);
      assert.equal(refs.matches.length, 1);
      assert.equal(refs.matches[0].line, 1);
      assert.equal(refs.matches[0].enclosingSymbol, undefined);
      assert.ok(refs.matches[0].snippet.includes("return a"));
    }

    // 真实隔离环境：把 ast.ts + types.ts 复制到无 node_modules 的临时目录，子进程直接导入
    const dir = mkdtempSync(join(tmpdir(), "cr-ast-iso-"));
    try {
      copyFileSync(AST_SOURCE, join(dir, "ast.ts"));
      copyFileSync(TYPES_SOURCE, join(dir, "types.ts"));
      writeFileSync(
        join(dir, "runner.mjs"),
        [
          'import { extractSymbols, getAstRuntimeStatus, expandHunksToAstRanges } from "./ast.ts";',
          "const status = await getAstRuntimeStatus();",
          'const r = await extractSymbols("x.ts", "export function f(a: number) { return a; }\\n");',
          'const e = await expandHunksToAstRanges("x.ts", "const a = 1;\\n", [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1 }]);',
          "console.log(JSON.stringify({ status, r, e }));",
        ].join("\n"),
      );
      const proc = spawnSync(process.execPath, ["runner.mjs"], { cwd: dir, encoding: "utf8", timeout: 60_000 });
      assert.equal(proc.status, 0, `隔离子进程应正常退出\nstdout=${proc.stdout}\nstderr=${proc.stderr}`);
      assert.ok(!proc.stderr.includes("Cannot find module"), `模块缺失不应导致未捕获异常\nstderr=${proc.stderr}`);
      const payload = JSON.parse(proc.stdout.trim());
      assert.equal(payload.status.astMode, "fallback");
      assert.equal(payload.status.fallbackReason, "missing_runtime");
      assert.ok(payload.status.setupHint?.includes("scripts/setup.sh"));
      assert.equal(payload.r.astMode, "fallback");
      assert.equal(payload.r.fallbackReason, "missing_runtime");
      assert.equal(payload.e.astMode, "fallback");
      assert.deepEqual(payload.e.ranges.map((x) => [x.startLine, x.endLine]), [[1, 1]]);

      // 静态守卫：web-tree-sitter 绝不顶层静态导入（否则冷机器导入即崩溃）
      const source = readFileSync(AST_SOURCE, "utf8");
      assert.ok(!/^\s*import\s[^;]*web-tree-sitter/m.test(source), "ast.ts 不得静态 import web-tree-sitter");
      assert.ok(!/^\s*import\s[^;]*tree-sitter-wasm/m.test(source), "ast.ts 不得静态 import tree-sitter-wasm（含旧包名 tree-sitter-wasms）");
      assert.ok(source.includes('require("web-tree-sitter")'), "应通过 createRequire 懒加载 web-tree-sitter");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test("Subtest B: parses .idl with real runtime installed -> unsupported_language", async () => {
    const status = await ast.getAstRuntimeStatus();
    assert.deepEqual(status, { astMode: "wasm" });

    const idl = "interface Foo {\n  string bar();\n}\n";
    const extracted = await ast.extractSymbols("api/foo.idl", idl);
    assert.equal(extracted.astMode, "fallback");
    assert.equal(extracted.fallbackReason, "unsupported_language");
    assert.equal(extracted.setupHint, undefined, "unsupported_language 不附带 setupHint");
    assert.deepEqual(extracted.symbols, []);

    const changed = await ast.analyzeChangedSymbols("api/foo.idl", idl, idl + "// x\n", [3]);
    assert.equal(changed.fallbackReason, "unsupported_language");
    assert.equal(changed.setupHint, undefined);
    assert.deepEqual(changed.changedSymbols, []);

    const expanded = await ast.expandHunksToAstRanges("api/foo.idl", idl, [{ oldStart: 1, oldLines: 1, newStart: 3, newLines: 1 }]);
    assert.equal(expanded.fallbackReason, "unsupported_language");
    assert.deepEqual(expanded.ranges.map((r) => [r.startLine, r.endLine, r.truncated]), [[3, 3, false]]);

    const refs = await ast.filterReferencesWithAst("api/foo.idl", idl, "bar", [2]);
    assert.equal(refs.fallbackReason, "unsupported_language");
    assert.equal(refs.filteredOutCount, 0);
    assert.equal(refs.matches[0].line, 2);

    // 运行时本身健康：unsupported_language 是文件级降级，不影响全局状态
    const healthy = await ast.extractSymbols("ok.ts", tsCode);
    assert.equal(healthy.astMode, "wasm");
  });

  await t.test("Subtest C: load_error grading (loader failure, corrupt wasm, missing grammar file)", async () => {
    // 1) 任意非 MODULE_NOT_FOUND 的加载异常 → load_error，并附带 --force 修复提示
    const failing = { runtimeLoader: async () => { throw new Error("boom: wasm compile failed"); } };
    const failed = await ast.extractSymbols("x.ts", tsCode, failing);
    assert.equal(failed.astMode, "fallback");
    assert.equal(failed.fallbackReason, "load_error");
    assert.equal(failed.setupHint, setupHintFor("load_error"));
    assert.ok(failed.setupHint.includes("--force"));
    const failedStatus = await ast.getAstRuntimeStatus(failing);
    assert.equal(failedStatus.fallbackReason, "load_error");
    assert.ok(failedStatus.detail?.includes("boom"));

    // 2) 真实 Parser + 损坏的语法 wasm → load_error；缺失语法文件 → missing_runtime
    const runtime = await ast.loadDefaultWasmRuntime();
    assert.ok(runtime && typeof runtime.Parser === "function", "默认 loader 应返回已初始化的 Parser 构造器");
    const dir = mkdtempSync(join(tmpdir(), "cr-ast-wasm-"));
    try {
      const corruptDir = join(dir, "corrupt");
      const missingDir = join(dir, "missing");
      mkdirSync(corruptDir);
      mkdirSync(missingDir);
      writeFileSync(join(corruptDir, "tree-sitter-typescript.wasm"), "this is not webassembly");
      const corrupt = await ast.extractSymbols("x.ts", tsCode, { runtimeLoader: async () => ({ ...runtime, wasmsDir: corruptDir }) });
      assert.equal(corrupt.fallbackReason, "load_error");
      assert.ok(corrupt.setupHint?.includes("--force"));
      const missing = await ast.extractSymbols("x.ts", tsCode, { runtimeLoader: async () => ({ ...runtime, wasmsDir: missingDir }) });
      assert.equal(missing.fallbackReason, "missing_runtime");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // 3) 锁定的 tree-sitter-wasm@2.0.5 语法（ABI 15）与 web-tree-sitter@0.27.3 兼容：.dart 正常按 wasm 解析
    //    （旧版 tree-sitter-wasms@0.1.13 的 dart 文法 ABI 高于 web-tree-sitter@0.24.2 的支持范围，曾报 load_error；升级锁版依赖时需同步复核本断言）
    const dart = await ast.extractSymbols("app.dart", "class A {}\n");
    assert.equal(dart.astMode, "wasm");
    assert.equal(dart.fallbackReason, undefined);
    assert.equal(dart.setupHint, undefined);
    assert.deepEqual(dart.symbols.map((s) => [s.qualifiedName, s.kind]), [["A", "class"]]);
    // 锁版运行时不再存在已知不兼容的语法
    assert.equal(ast.RUNTIME_INCOMPATIBLE_LANGUAGES.size, 0);

    // 4) load_error 不污染默认缓存：随后不注入 loader 的调用仍然走 wasm
    const healthy = await ast.expandHunksToAstRanges("x.ts", tsCode, hunks);
    assert.equal(healthy.astMode, "wasm");
    assert.deepEqual(healthy.ranges.map((r) => [r.startLine, r.endLine, r.enclosingSymbol]), [[1, 3, "alpha"]]);
  });
});

// ---------------------------------------------------------------------------
// 7. Spec 3.1 其余语言的规则表冒烟（非 7 大重点语言，仅校验核心符号；bash 的 `[[ ]]` 兼容性见第 11 节）
// ---------------------------------------------------------------------------

test("test_secondary_language_rules_extract_core_symbols", async () => {
  const cases = [
    {
      file: "Service.java",
      code: [
        "package demo;",
        "",
        "public class Service<T> implements Repo<T> {",
        "    private static final String SECRET = \"s\";",
        "    public Service() {}",
        "    @Override",
        "    public T find(String id) { return null; }",
        "    static int helper() { return 1; }",
        "}",
        "",
        "interface Repo<T> {",
        "    T find(String id);",
        "}",
      ].join("\n") + "\n",
      expected: [
        ["Service", "class", 3, 9, "public class Service<T> implements Repo<T>", true],
        ["Service.SECRET", "constant", 4, 4, "private static final String SECRET", false],
        ["Service.Service", "method", 5, 5, "public Service()", true],
        ["Service.find", "method", 6, 7, "@Override public T find(String id)", true],
        ["Service.helper", "method", 8, 8, "static int helper()", false],
        ["Repo", "interface", 11, 13, "interface Repo<T>", false],
        ["Repo.find", "method", 12, 12, "T find(String id)", false],
      ],
    },
    {
      file: "service.go",
      code: [
        "package service",
        "",
        "const MaxRetries = 3",
        "const hidden = 1",
        "",
        "type Point struct {",
        "\tX int",
        "}",
        "",
        "type Repo interface {",
        "\tFind(id string) (*Item, error)",
        "}",
        "",
        "func (p *Point) Norm() float64 { return 1 }",
        "func TopLevel(a int) int { return a }",
        "func lowercase() {}",
      ].join("\n") + "\n",
      expected: [
        ["MaxRetries", "constant", 3, 3, "const MaxRetries", true],
        ["hidden", "constant", 4, 4, "const hidden", false],
        ["Point", "struct", 6, 8, "type Point struct", true],
        ["Repo", "interface", 10, 12, "type Repo interface", true],
        ["Point.Norm", "method", 14, 14, "func (p *Point) Norm() float64", true],
        ["TopLevel", "function", 15, 15, "func TopLevel(a int) int", true],
        ["lowercase", "function", 16, 16, "func lowercase()", false],
      ],
    },
    {
      file: "service.c",
      code: [
        "#include <stdio.h>",
        "#define MAX 10",
        "static const int kHidden = 1;",
        "extern const char *kName;",
        "typedef struct { int x; } Point;",
        "",
        "int globalFunction(int x) {",
        "  return x;",
        "}",
        "static int helper(int a) { return a; }",
      ].join("\n") + "\n",
      expected: [
        ["MAX", "constant", 2, 2, "#define MAX", true],
        ["kHidden", "constant", 3, 3, "static const int kHidden", false],
        ["kName", "constant", 4, 4, "extern const char *kName", true],
        ["Point", "type_alias", 5, 5, "typedef struct { int x; } Point", true],
        ["globalFunction", "function", 7, 9, "int globalFunction(int x)", true],
        ["helper", "function", 10, 10, "static int helper(int a)", false],
      ],
    },
    {
      file: "service.cpp",
      code: [
        "namespace demo {",
        "constexpr int kMax = 10;",
        "class Service {",
        " public:",
        "  int compute(int x) { return x; }",
        "  int find(const std::string &id) const;",
        " private:",
        "  int secret();",
        "};",
        "struct Point { int norm() const { return 0; } };",
        "}",
        "",
        "int plain(int x) { return x; }",
        "int demo::Service::find(const std::string &id) const { return 0; }",
      ].join("\n") + "\n",
      expected: [
        ["demo.kMax", "constant", 2, 2, "constexpr int kMax", true],
        ["demo.Service", "class", 3, 9, "class Service", true],
        ["demo.Service.compute", "method", 5, 5, "int compute(int x)", true],
        ["demo.Service.find", "method", 6, 6, "int find(const std::string &id) const", true],
        ["demo.Service.secret", "method", 8, 8, "int secret()", false],
        ["demo.Point", "struct", 10, 10, "struct Point", true],
        ["demo.Point.norm", "method", 10, 10, "int norm() const", true],
        ["plain", "function", 13, 13, "int plain(int x)", true],
        ["demo.Service.find", "method", 14, 14, "int demo::Service::find(const std::string &id) const", true],
      ],
    },
    {
      file: "service.rb",
      code: [
        "MAX_RETRIES = 3",
        "",
        "module Demo",
        "  class Service",
        "    def find(id)",
        "      nil",
        "    end",
        "",
        "    private",
        "    def secret; end",
        "  end",
        "end",
        "",
        "def top_level(a)",
        "  a",
        "end",
      ].join("\n") + "\n",
      expected: [
        ["MAX_RETRIES", "constant", 1, 1, "MAX_RETRIES", true],
        ["Demo.Service", "class", 4, 11, "class Service", true],
        ["Demo.Service.find", "method", 5, 7, "def find(id)", true],
        ["Demo.Service.secret", "method", 10, 10, "def secret", false],
        ["top_level", "function", 14, 16, "def top_level(a)", true],
      ],
    },
    {
      file: "service.php",
      code: [
        "<?php",
        "namespace Demo\\App;",
        "",
        "const MAX_RETRIES = 3;",
        "",
        "final class Service",
        "{",
        "    private const SECRET = 's';",
        "    public function __construct() {}",
        "    public function find(string $id): ?Item",
        "    {",
        "        return null;",
        "    }",
        "}",
        "",
        "function top_level(int $a): int { return $a; }",
      ].join("\n") + "\n",
      expected: [
        ["Demo.App.MAX_RETRIES", "constant", 4, 4, "const MAX_RETRIES", true],
        ["Demo.App.Service", "class", 6, 14, "final class Service", true],
        ["Demo.App.Service.SECRET", "constant", 8, 8, "private const SECRET", false],
        ["Demo.App.Service.__construct", "method", 9, 9, "public function __construct()", true],
        ["Demo.App.Service.find", "method", 10, 13, "public function find(string $id): ?Item", true],
        ["Demo.App.top_level", "function", 16, 16, "function top_level(int $a): int", true],
      ],
    },
    {
      file: "Service.scala",
      code: [
        "package demo",
        "",
        "object Constants {",
        "  val MaxRetries: Int = 3",
        "}",
        "",
        "class Service(repo: Repo[String]) extends Base {",
        "  def find(id: String): Option[String] = {",
        "    None",
        "  }",
        "  private def helper(): Unit = ()",
        "}",
        "",
        "def topLevel(a: Int): Int = a",
      ].join("\n") + "\n",
      expected: [
        ["Constants", "class", 3, 5, "object Constants", true],
        ["Constants.MaxRetries", "constant", 4, 4, "val MaxRetries: Int", true],
        ["Service", "class", 7, 12, "class Service(repo: Repo[String]) extends Base", true],
        ["Service.find", "method", 8, 10, "def find(id: String): Option[String]", true],
        ["Service.helper", "method", 11, 11, "private def helper(): Unit", false],
        ["topLevel", "function", 14, 14, "def topLevel(a: Int): Int", true],
      ],
    },
    {
      file: "component.tsx",
      code: [
        "import React from \"react\";",
        "",
        "export const Comp = () => <div />;",
        "export default function Page() {",
        "  return null;",
        "}",
      ].join("\n") + "\n",
      expected: [
        ["Comp", "function", 3, 3, "export const Comp = () =>", true],
        ["Page", "function", 4, 6, "export default function Page()", true],
      ],
    },
  ];

  for (const testCase of cases) {
    const result = await ast.extractSymbols(testCase.file, testCase.code);
    assert.equal(result.astMode, "wasm", testCase.file);
    // C++ 的类内声明与类外定义同名，故按序列逐一比对而非按限定名建表
    assert.deepEqual(result.symbols.map((s) => s.qualifiedName), testCase.expected.map((e) => e[0]), `${testCase.file} 符号序列`);
    testCase.expected.forEach(([qualifiedName, kind, startLine, endLine, signature, exported], i) => {
      assertSymbol(
        result.symbols[i],
        { qualifiedName, kind, startLine, endLine, signature, exported, name: qualifiedName.split(".").pop() ?? "" },
        testCase.file,
      );
    });
  }

  // Kotlin 补充：companion / object / enum / typealias / 扩展函数
  const kotlin = await ast.extractSymbols(
    "More.kt",
    [
      "typealias Handler = (Int) -> Unit",
      "enum class Color(val hex: Int) {",
      "    RED(0xFF0000);",
      "    fun css(): String = \"\"",
      "}",
      "data class Point(val x: Int) {",
      "    companion object {",
      "        const val ORIGIN = Point(0)",
      "        fun create(): Point = Point(0)",
      "    }",
      "}",
      "object Singleton { fun instance(): Singleton = Singleton }",
      "fun String.extension(): Int = length",
      "class Broken( {",
    ].join("\n") + "\n",
  );
  assert.equal(kotlin.astMode, "wasm");
  assert.deepEqual(
    kotlin.symbols.map((s) => [s.qualifiedName, s.kind, s.signature]),
    [
      ["Handler", "type_alias", "typealias Handler"],
      ["Color", "enum", "enum class Color(val hex: Int)"],
      ["Color.css", "method", "fun css(): String"],
      ["Point", "class", "data class Point(val x: Int)"],
      ["Point.Companion", "class", "companion object"],
      ["Point.Companion.ORIGIN", "constant", "const val ORIGIN"],
      ["Point.Companion.create", "method", "fun create(): Point"],
      ["Singleton", "class", "object Singleton"],
      ["Singleton.instance", "method", "fun instance(): Singleton"],
      ["extension", "function", "fun String.extension(): Int"],
    ],
  );

  // TypeScript 补充：namespace 仅作为作用域；export default 匿名函数/类不产出符号
  const ts = await ast.extractSymbols(
    "ns.ts",
    [
      "export namespace NS {",
      "  export function inner(): void {}",
      "}",
      "export default () => 1;",
      "export default class {}",
      "abstract class Base { abstract draw(): void; }",
      "const { a, b } = obj;",
      "let mutable = () => 1;",
      "export enum Color { Red }",
      "export type Result<T> = { ok: boolean }",
    ].join("\n") + "\n",
  );
  assert.deepEqual(
    ts.symbols.map((s) => [s.qualifiedName, s.kind, s.exported]),
    [
      ["NS.inner", "function", true],
      ["Base", "class", false],
      ["Base.draw", "method", false],
      ["Color", "enum", true],
      ["Result", "type_alias", true],
    ],
  );
});

// ---------------------------------------------------------------------------
// 8. 非 ASCII 源码（UTF-16 下标对齐）、CRLF、BOM
// ---------------------------------------------------------------------------

test("test_unicode_crlf_and_bom_sources_are_offset_safe", async () => {
  // web-tree-sitter 以 UTF-16 喰入源码，节点 startIndex / endIndex 与 JS 字符串下标一致；
  // 中文、emoji（代理对）等不得导致签名错位或引用过滤失效
  const unicode = [
    'const s = "hello 你好";', // 1
    "function 你好() {", // 2
    '  return "🎉🎉";', // 3
    "}", // 4
    "const t = `模板 ${你好()} 结束`;", // 5
    "// 你好 注释", // 6
  ].join("\n");
  const symbols = await ast.extractSymbols("unicode.ts", unicode);
  assert.deepEqual(
    symbols.symbols.map((s) => [s.qualifiedName, s.kind, s.startLine, s.endLine, s.signature]),
    [
      ["s", "constant", 1, 1, "const s"],
      ["你好", "function", 2, 4, "function 你好()"],
      ["t", "constant", 5, 5, "const t"],
    ],
  );
  const refs = await ast.filterReferencesWithAst("unicode.ts", unicode, "你好", [1, 2, 3, 5, 6]);
  assert.equal(refs.filteredOutCount, 3, "字符串 / 字符串 / 注释 中的命中应被剔除");
  assert.deepEqual(refs.matches.map((m) => [m.line, m.enclosingSymbol]), [[2, "你好"], [5, undefined]]);

  // 变更对比在含中文 / emoji 的函数体上同样可靠
  const changed = await ast.analyzeChangedSymbols(
    "unicode.ts",
    unicode,
    unicode.replace('return "🎉🎉";', 'return "🎉🎉🎉";'),
    [3],
  );
  assert.deepEqual(changed.changedSymbols.map((s) => [s.qualifiedName, s.change, s.signatureChanged]), [["你好", "modified", false]]);

  // CRLF：行号与签名不受 \r 影响
  const crlf = await ast.extractSymbols("crlf.ts", "export function a(): void {\r\n  return;\r\n}\r\n");
  assert.deepEqual(crlf.symbols.map((s) => [s.qualifiedName, s.startLine, s.endLine, s.signature]), [["a", 1, 3, "export function a(): void"]]);

  // BOM 开头
  const bom = await ast.extractSymbols("bom.ts", "\ufeffexport function b(): void {}\n");
  assert.deepEqual(bom.symbols.map((s) => [s.qualifiedName, s.signature]), [["b", "export function b(): void"]]);
});

// ---------------------------------------------------------------------------
// 8. 实战加固（12 份真实台账 / 319 次调用轨迹定位）：
//    a) 类 / struct 方法体内的注释不得让 bodyHash 的空白填充抛 RangeError（TS / Kotlin / Swift / ObjC / C++ / Java）；
//    b) shell 脚本：锁定的 web-tree-sitter@0.27.3 + tree-sitter-wasm@2.0.5 已修复 `[[ ]]` 解析，不得再报假 load_error / unsupported_language（见第 11 节）；
//    c) 语法已加载后的解析 / 遍历阶段异常归类为 traversal_error，不得误导用户执行 setup.sh --force。
// ---------------------------------------------------------------------------

const NESTED_COMMENT_CLASS_CASES = [
  // 约定：第 2 行为 find 定义（第 3 行为方法体内注释），第 7 行为 call 方法内对 find 的调用
  [
    "Service.ts",
    "typescript",
    [
      "class Service {",
      "  find(id: string): number {",
      "    // validate",
      "    return Number(id);",
      "  }",
      "  call(id: string): number {",
      "    return this.find(id);",
      "  }",
      "}",
    ].join("\n") + "\n",
  ],
  [
    "Service.kt",
    "kotlin",
    [
      "class Service {",
      "  fun find(id: String): Int {",
      "    // validate",
      "    return id.length",
      "  }",
      "  fun call(id: String): Int {",
      "    return find(id)",
      "  }",
      "}",
    ].join("\n") + "\n",
  ],
  [
    "Service.swift",
    "swift",
    [
      "class Service {",
      "  func find(_ id: String) -> Int {",
      "    // validate",
      "    return id.count",
      "  }",
      "  func call(_ id: String) -> Int {",
      "    return find(id)",
      "  }",
      "}",
    ].join("\n") + "\n",
  ],
  [
    "Service.m",
    "objc",
    [
      "@implementation Service",
      "- (NSInteger)find:(NSString *)id {",
      "  // validate",
      "  return id.length;",
      "}",
      "- (NSInteger)call:(NSString *)id {",
      "  return [self find:id];",
      "}",
      "@end",
    ].join("\n") + "\n",
  ],
  [
    "Service.cpp",
    "cpp",
    [
      "class Service {",
      "  int find(const char *id) {",
      "    // validate",
      "    return 1;",
      "  }",
      "  int call(const char *id) {",
      "    return find(id);",
      "  }",
      "};",
    ].join("\n") + "\n",
  ],
  [
    "Service.java",
    "java",
    [
      "class Service {",
      "  int find(String id) {",
      "    // validate",
      "    return 1;",
      "  }",
      "  int call(String id) {",
      "    return find(id);",
      "  }",
      "}",
    ].join("\n") + "\n",
  ],
];

test("test_nested_comment_inside_method_body_does_not_break_hashing_across_languages", async () => {
  for (const [file, language, code] of NESTED_COMMENT_CLASS_CASES) {
    const label = `${file} (${language})`;
    const extracted = await ast.extractSymbols(file, code);
    assert.equal(extracted.astMode, "wasm", `${label} 不得降级: ${JSON.stringify(extracted)}`);
    assert.equal(extracted.fallbackReason, undefined, label);
    const method = extracted.symbols.find((symbol) => symbol.name === "find");
    assert.ok(method, `${label} 应提取出方法 find，实际: ${JSON.stringify(extracted.symbols.map((s) => s.qualifiedName))}`);
    assert.match(method.bodyHash, /^[0-9a-f]{16}$/, label);

    // 注释内容变化不改变 bodyHash；仅修改函数体才视为 modified
    const commentOnly = await ast.extractSymbols(file, code.replace("// validate", "// re-validate"));
    assert.equal(commentOnly.astMode, "wasm", label);
    assert.equal(commentOnly.symbols.find((symbol) => symbol.name === "find").bodyHash, method.bodyHash, `${label} 注释差异不影响 bodyHash`);
    const changed = await ast.analyzeChangedSymbols(file, code, code.replace("// validate", "// re-validate"), [3]);
    assert.equal(changed.astMode, "wasm", label);
    assert.deepEqual(changed.changedSymbols, [], `${label} 仅改注释不应产生变更符号`);
    const bodyEdited = await ast.analyzeChangedSymbols(file, code, code.replace("return ", "return 1 + "), [4]);
    assert.equal(bodyEdited.astMode, "wasm", label);
    assert.deepEqual(
      bodyEdited.changedSymbols.map((symbol) => [symbol.qualifiedName, symbol.change, symbol.signatureChanged]),
      [["Service.find", "modified", false]],
      `${label} 改函数体应只标记方法自身`,
    );

    // 引用过滤与 hunk 扩展同样经过符号提取，不得降级；第 2 行为定义、第 7 行为调用，均应附带所在方法
    const refs = await ast.filterReferencesWithAst(file, code, "find", [2, 7]);
    assert.equal(refs.astMode, "wasm", label);
    assert.equal(refs.filteredOutCount, 0, label);
    assert.deepEqual(
      refs.matches.map((match) => [match.line, match.enclosingSymbol ?? ""]),
      [
        [2, "Service.find"],
        [7, "Service.call"],
      ],
      label,
    );
    const expanded = await ast.expandHunksToAstRanges(file, code, [{ oldStart: 4, oldLines: 1, newStart: 4, newLines: 1 }]);
    assert.equal(expanded.astMode, "wasm", label);
    assert.deepEqual(expanded.ranges.map((range) => [range.startLine, range.endLine, range.enclosingSymbol]), [[2, 5, "Service.find"]], label);
  }
});

/** 与 web-tree-sitter 惰性桩同构的错误：语法侧模块调用了运行时未导出的 env 符号（绑定成功，parse 阶段抛错）。 */
class TraversalBreakingParser {
  static Language;
  static RealParser;

  constructor() {
    this.inner = new TraversalBreakingParser.RealParser();
  }

  setLanguage(language) {
    this.inner.setLanguage(language);
  }

  parse() {
    throw new TypeError("resolved is not a function");
  }

  delete() {
    this.inner.delete();
  }
}

const SHELL_TRIGGER = 'if [[ "$FORCE" == 0 ]] && dependencies_ready; then\n  echo "$FORCE"\nfi\n';

/** shell 脚本样例：函数 / `[[ ]]` 条件 / case 语句 / 行尾注释，用于 wasm 解析与引用过滤断言。 */
const SHELL_SCRIPT = [
  "#!/usr/bin/env bash",
  "set -euo pipefail",
  "",
  "# deploy is documented here",
  "deploy() {",
  '  if [[ "$FORCE" == 0 ]] && dependencies_ready; then',
  '    echo "$FORCE"  # deploy',
  "  fi",
  "}",
  "",
  'case "$1" in',
  "  --help) deploy ;;",
  "esac",
].join("\n") + "\n";

test("test_shell_scripts_parse_with_real_wasm_runtime", async () => {
  // 历史：tree-sitter-bash.wasm（tree-sitter-wasms@0.1.13）在 web-tree-sitter@0.24.2 下解析 `[[ "$X" == 0 ]]` 时，
  // 外部扫描器调用运行时未导出的 env 符号，惰性桩抛 `resolved is not a function`，当时按 unsupported_language 降级。
  // 现在锁定的 web-tree-sitter@0.27.3 + tree-sitter-wasm@2.0.5 已修复：`[[ ]]` 正常解析，bash 按真实 wasm 处理。
  const runtime = await ast.loadDefaultWasmRuntime();
  const RealParser = runtime.Parser;
  const LanguageClass = runtime.Language ?? RealParser.Language;
  assert.equal(typeof LanguageClass, "function", "运行时应暴露 Language 加载器");
  const bashGrammarPath = ast.grammarFilePath(runtime, "bash");
  assert.ok(bashGrammarPath.endsWith("tree-sitter-bash.wasm"), bashGrammarPath);
  const bashLanguage = await LanguageClass.load(new Uint8Array(readFileSync(bashGrammarPath)));
  assert.equal(bashLanguage.abiVersion, 15, "tree-sitter-wasm@2.0.5 的语法 ABI 应为 15");
  const rawParser = new RealParser();
  rawParser.setLanguage(bashLanguage);
  assert.doesNotThrow(() => rawParser.parse(SHELL_TRIGGER), "`[[ \"$X\" == 0 ]]` 不得再触发运行时不兼容");
  rawParser.delete();

  // Spec 3.1 的扩展名映射保持不变，且运行时不再有任何已知不兼容语法
  for (const extension of ["sh", "bash", "zsh"]) assert.equal(ast.detectLanguage(`scripts/deploy.${extension}`), "bash");
  assert.equal(ast.RUNTIME_INCOMPATIBLE_LANGUAGES.size, 0);
  assert.equal(ast.RUNTIME_INCOMPATIBLE_LANGUAGES.has("bash"), false);

  for (const file of ["scripts/deploy.sh", "scripts/deploy.bash", "scripts/deploy.zsh"]) {
    const extracted = await ast.extractSymbols(file, SHELL_SCRIPT);
    assert.equal(extracted.astMode, "wasm", file);
    assert.equal(extracted.fallbackReason, undefined, `${file} 不得降级`);
    assert.equal(extracted.setupHint, undefined);
    assert.deepEqual(
      extracted.symbols.map((s) => [s.qualifiedName, s.kind, s.startLine, s.endLine, s.signature, s.exported]),
      [["deploy", "function", 5, 9, "deploy()", true]],
      `${file} 应按 bash 文法提取函数`,
    );

    // 函数体变更：只报告 deploy 本身，签名不变
    const changed = await ast.analyzeChangedSymbols(file, SHELL_SCRIPT, SHELL_SCRIPT.replace('echo "$FORCE"', 'echo "$FORCE" "$1"'), [7]);
    assert.equal(changed.astMode, "wasm", file);
    assert.deepEqual(changed.changedSymbols.map((s) => [s.qualifiedName, s.change, s.signatureChanged]), [["deploy", "modified", false]], file);

    // hunk 落在函数体内：扩展到完整 shell 函数
    const expanded = await ast.expandHunksToAstRanges(file, SHELL_SCRIPT, [{ oldStart: 7, oldLines: 1, newStart: 7, newLines: 1 }]);
    assert.equal(expanded.astMode, "wasm", file);
    assert.deepEqual(expanded.ranges.map((range) => [range.startLine, range.endLine, range.enclosingSymbol]), [[5, 9, "deploy"]], `${file} 应扩展到完整函数`);

    // 引用过滤：注释行（第 4 / 7 行）为噪声，case 分支中的真实调用（第 12 行）保留并附所在函数
    const refs = await ast.filterReferencesWithAst(file, SHELL_SCRIPT, "deploy", [4, 5, 7, 12]);
    assert.equal(refs.astMode, "wasm", file);
    assert.equal(refs.filteredOutCount, 2, `${file} 应剔除两处注释命中`);
    assert.deepEqual(
      refs.matches.map((match) => [match.line, match.enclosingSymbol ?? ""]),
      [
        [5, "deploy"],
        [12, ""],
      ],
      `${file} 真实调用保留`,
    );
  }

  // 文件级处理不影响运行时全局状态，也不影响其他语言
  assert.deepEqual(await ast.getAstRuntimeStatus(), { astMode: "wasm" });
  const healthy = await ast.extractSymbols("ok.ts", "export function ok(): void {}\n");
  assert.equal(healthy.astMode, "wasm");
});

test("test_traversal_stage_exception_is_traversal_error_without_setup_hint", async () => {
  // 第 2 行注释含 alpha：AST 可用时应被剔除，遍历异常时必须全部保留
  const tsCode = "export function alpha(a: number): number {\n  // alpha\n  return a;\n}\n";
  const hunks = [{ oldStart: 1, oldLines: 1, newStart: 2, newLines: 1 }];
  const runtime = await ast.loadDefaultWasmRuntime();
  // web-tree-sitter@0.27.3 的 Language 为独立具名导出（runtime.Language）；兼容旧版挂在 Parser 上的形态
  TraversalBreakingParser.Language = runtime.Language ?? runtime.Parser.Language;
  TraversalBreakingParser.RealParser = runtime.Parser;
  // 语法 wasm 正常加载与绑定（Language.load / setLanguage 成功），仅 parser.parse 阶段抛错 → traversal_error
  const options = { runtimeLoader: async () => ({ Parser: TraversalBreakingParser, wasmsDir: runtime.wasmsDir }) };

  assert.deepEqual(await ast.getAstRuntimeStatus(options), { astMode: "wasm" }, "语法文件完好时全局状态仍为 wasm");
  const extracted = await ast.extractSymbols("x.ts", tsCode, options);
  assert.equal(extracted.astMode, "fallback");
  assert.equal(extracted.fallbackReason, "traversal_error");
  assert.equal(extracted.setupHint, undefined, "遍历阶段异常不得附带 setup.sh --force 提示");
  assert.equal(setupHintFor("traversal_error"), undefined);
  assert.match(extracted.detail ?? "", /resolved is not a function/);
  assert.match(extracted.detail ?? "", /遍历|解析/);
  assert.deepEqual(extracted.symbols, []);

  const changed = await ast.analyzeChangedSymbols("x.ts", tsCode, tsCode.replace("return a", "return a + 1"), [2], options);
  assert.equal(changed.fallbackReason, "traversal_error");
  assert.equal(changed.setupHint, undefined);
  assert.deepEqual(changed.changedSymbols, []);

  const expanded = await ast.expandHunksToAstRanges("x.ts", tsCode, hunks, options);
  assert.equal(expanded.fallbackReason, "traversal_error");
  assert.equal(expanded.setupHint, undefined);
  assert.deepEqual(expanded.ranges.map((range) => [range.startLine, range.endLine]), [[2, 2]], "遍历异常时退化为文本行号区间");

  const refs = await ast.filterReferencesWithAst("x.ts", tsCode, "alpha", [1, 2], options);
  assert.equal(refs.fallbackReason, "traversal_error");
  assert.equal(refs.setupHint, undefined);
  assert.equal(refs.filteredOutCount, 0);
  assert.deepEqual(refs.matches.map((match) => match.line), [1, 2], "遍历异常时命中全部保留");
  // 对照：语法加载阶段（loadLanguage）失败仍是 load_error 且带 --force 提示
  const dir = mkdtempSync(join(tmpdir(), "cr-ast-traversal-"));
  try {
    const corruptDir = join(dir, "corrupt");
    mkdirSync(corruptDir);
    writeFileSync(join(corruptDir, "tree-sitter-typescript.wasm"), "this is not webassembly");
    const corrupt = await ast.extractSymbols("x.ts", tsCode, { runtimeLoader: async () => ({ ...runtime, wasmsDir: corruptDir }) });
    assert.equal(corrupt.fallbackReason, "load_error");
    assert.equal(corrupt.setupHint, setupHintFor("load_error"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // 异常运行时不污染默认缓存
  const healthy = await ast.extractSymbols("x.ts", tsCode);
  assert.equal(healthy.astMode, "wasm");
});

// ---------------------------------------------------------------------------
// 12. tree-sitter-wasm@2.0.5 全部已映射语言：真实 wasm 冒烟加载与解析
// ---------------------------------------------------------------------------

/** 每种已开启语法的最小真实样例：保证 load + setLanguage + parse 走到真实文法节点（含外部扫描器），而非空文本。 */
const SMOKE_SNIPPETS = Object.freeze({
  typescript: "export function ping(x: number): number { return x; }\n",
  tsx: "export const App = () => <div />;\n",
  javascript: "export function ping(x) { return x; }\n",
  python: "def ping(x):\n    return x\n",
  kotlin: "fun ping(x: Int): Int = x\n",
  swift: "func ping(_ x: Int) -> Int { return x }\n",
  objc: "@interface Service : NSObject\n- (NSInteger)ping:(NSInteger)x;\n@end\n",
  c_sharp: "namespace Demo { public class Service { public int Ping(int x) => x; } }\n",
  rust: "pub fn ping(x: i32) -> i32 { x }\n",
  c: "int ping(int x) { return x; }\n",
  cpp: "namespace demo { int ping(int x) { return x; } }\n",
  java: "package demo; public class Service { public static int ping(int x) { return x; } }\n",
  go: "package main\n\nfunc Ping(x int) int { return x }\n",
  ruby: "def ping(x)\n  x\nend\n",
  php: "<?php\nfunction ping($x) { return $x; }\n",
  scala: "object Service { def ping(x: Int): Int = x }\n",
  bash: 'deploy() {\n  if [[ "$X" == 0 ]]; then echo "$X"; fi\n}\n',
  dart: "int ping(int x) => x;\n",
  groovy: "def ping(x) { return x }\n",
  lua: "local function ping(x) return x end\n",
  zig: "pub fn ping(x: u32) u32 { return x; }\n",
  elixir: "defmodule Demo do\n  def ping(x), do: x\nend\n",
  elm: "module Main exposing (ping)\n\nping : Int -> Int\nping x = x\n",
  ocaml: "let ping x = x\n",
  ocaml_interface: "val ping : int -> int\n",
  rescript: "let ping = x => x\n",
  haskell: "module Main where\n\nping :: Int -> Int\nping x = x\n",
  erlang: "-module(service).\n-export([ping/1]).\nping(X) -> X.\n",
  clojure: "(defn ping [x] x)\n",
  powershell: "function Ping($x) { return $x }\n",
  perl: "sub ping { my ($x) = @_; return $x; }\n1;\n",
  solidity: "pragma solidity ^0.8.0;\ncontract C { function ping(uint256 x) public pure returns (uint256) { return x; } }\n",
  graphql: "type Query { ping(x: ID!): String }\n",
  proto: 'syntax = "proto3";\npackage demo;\nmessage Ping { string id = 1; }\n',
  sql: "CREATE TABLE ping (id TEXT);\n",
  prisma: 'generator client {\n  provider = "prisma-client-js"\n}\nmodel Ping {\n  id String @id\n}\n',
  terraform: 'variable "ping" {\n  default = 1\n}\n',
  hcl: 'variable "ping" {\n  default = 1\n}\n',
  cmake: 'function(ping x)\n  set(RESULT "${x}" PARENT_SCOPE)\nendfunction()\n',
  make: ".PHONY: ping\nping:\n\t@echo ping\n",
  dockerfile: "FROM node:22\nRUN echo ping\n",
  just: "ping:\n  echo ping\n",
  nix: "{ ping = x: x; }\n",
  r: "ping <- function(x) x\n",
  julia: "function ping(x)\n    x\nend\n",
  nim: "proc ping*(x: int): int = x\n",
  d: "int ping(int x) { return x; }\n",
  gleam: "pub fn ping(x: Int) -> Int { x }\n",
  fortran: "function ping(x)\n  integer :: ping, x\n  ping = x\nend function ping\n",
  ada: "package body Ping is\n   function Ping (X : Integer) return Integer is\n   begin\n      return X;\n   end Ping;\nend Ping;\n",
  asm: ".globl ping\nping:\n  ret\n",
  elisp: "(defun ping (x) x)\n",
  commonlisp: "(defun ping (x) x)\n",
  scheme: "(define (ping x) x)\n",
  racket: "#lang racket\n(define (ping x) x)\n",
  vim: "function! Ping(x)\n  return a:x\nendfunction\n",
  glsl: "#version 330 core\nuniform mat4 u_mvp;\nvoid main() { gl_Position = u_mvp * vec4(0.0); }\n",
  gdshader: "shader_type spatial;\nuniform mat4 u_mvp;\nvoid vertex() { POSITION = u_mvp * POSITION; }\n",
  gdscript: "class_name Service\nextends Node\nfunc ping(x: int) -> int:\n\treturn x\n",
  cuda: "__global__ void ping(float* x) { x[0] = 1.0f; }\n",
  arduino: "void setup() { pinMode(LED_BUILTIN, OUTPUT); }\n",
  qmljs: "import QtQuick 2.15\nItem { function ping(x) { return x; } }\n",
  vue: '<template><p /></template>\n<script lang="ts">\nexport function ping(x: number) { return x; }\n</script>\n',
  svelte: '<script lang="ts">\n  export function ping(x: number) { return x; }\n</script>\n',
  astro: "---\nexport function ping(x: number) { return x; }\n---\n<p>{ping(1)}</p>\n",
  templ: "package main\n\nfunc Ping(name string) templ.Component {\n\treturn templ.ComponentFunc(func(ctx context.Context, w io.Writer) error { return nil })\n}\n",
});

test("test_every_mapped_language_loads_and_parses_with_real_wasm", async () => {
  const runtime = await ast.loadDefaultWasmRuntime();
  const languages = new Set([...Object.values(ast.LANGUAGE_BY_EXTENSION), ...Object.values(ast.LANGUAGE_BY_BASENAME)]);
  assert.ok(languages.size >= 60, `已开启语言数 ${languages.size}`);
  // 扩展名 / 文件名 → 语言的倒排表：每种语言下每个扩展名都要能识别并解析
  const filesByLanguage = new Map();
  for (const [extension, language] of Object.entries(ast.LANGUAGE_BY_EXTENSION)) filesByLanguage.set(language, [...(filesByLanguage.get(language) ?? []), `src/x.${extension}`]);
  for (const [basename, language] of Object.entries(ast.LANGUAGE_BY_BASENAME)) filesByLanguage.set(language, [...(filesByLanguage.get(language) ?? []), `src/${basename}`]);
  assert.deepEqual([...languages].filter((language) => !SMOKE_SNIPPETS[language]), [], "每种已映射语言都应提供冒烟样例");

  for (const language of [...languages].sort()) {
    // 1) 文法文件随 tree-sitter-wasm@2.0.5 发布（out/<lang>/tree-sitter-<lang>.wasm）且为合法 WebAssembly
    const grammar = ast.grammarFilePath(runtime, language);
    assert.match(grammar, new RegExp(`tree-sitter-wasm/out/${language}/tree-sitter-${language}\\.wasm$`), `${language} 文法路径`);
    const head = readFileSync(grammar).subarray(0, 4);
    assert.equal(head.readUInt32BE(0), 0x0061736d, `${language}: ${grammar} 应为合法 WebAssembly`);
    // 2) 每个映射到该语言的扩展名 / 文件名都能识别，且不降级
    for (const file of filesByLanguage.get(language) ?? []) {
      assert.equal(ast.detectLanguage(file), language, `detectLanguage(${file})`);
      const extracted = await ast.extractSymbols(file, SMOKE_SNIPPETS[language]);
      assert.equal(extracted.astMode, "wasm", `${file} → ${language}${extracted.detail ? `: ${extracted.detail}` : ""}`);
      assert.equal(extracted.fallbackReason, undefined, `${file} → ${language} 不得降级`);
      assert.equal(extracted.setupHint, undefined);
    }
  }

  // 有符号规则的语言应至少从冒烟样例中提取到核心符号；仅 hunk 扩展 / 引用过滤的语言（FALLBACK_PROFILE）允许为空
  const symbolless = new Set(["dockerfile", "asm", "vue", "svelte", "astro"]);
  for (const language of [...languages].sort()) {
    if (symbolless.has(language)) continue;
    const extracted = await ast.extractSymbols(`x.${(filesByLanguage.get(language) ?? [])[0]?.split(".").pop() ?? "x"}`, SMOKE_SNIPPETS[language]);
    assert.ok(extracted.symbols.length > 0, `${language} 冒烟样例应提取到符号: ${JSON.stringify(extracted.symbols.map((s) => s.qualifiedName))}`);
  }

  // 文件级处理不污染运行时全局状态
  assert.deepEqual(await ast.getAstRuntimeStatus(), { astMode: "wasm" });
});

// ---------------------------------------------------------------------------
// 13. 描述性 / 数据 / 纯配置语言保持 unsupported_language（即使文法随包发布也不开启）
// ---------------------------------------------------------------------------

test("test_descriptive_and_data_languages_remain_unsupported_language", async () => {
  const runtime = await ast.loadDefaultWasmRuntime();
  // 负对照：这些文法确实随 tree-sitter-wasm@2.0.5 发布，但按设计不开启（html / css / xml / json / yaml / toml / ini / markdown / csv / kdl / latex）
  for (const grammar of ["html", "css", "xml", "json", "yaml", "toml", "ini", "markdown", "csv", "kdl", "latex", "angular", "matlab"]) {
    assert.ok(existsSync(ast.grammarFilePath(runtime, grammar)), `tree-sitter-wasm@2.0.5 应包含 ${grammar} 文法（负对照）`);
    assert.equal(ast.detectLanguage(`x.${grammar}`), null, `.${grammar} 不得被识别为已开启语言`);
  }

  const samples = [
    ["index.html", '<html><body><a href="#top">a</a><script>function f() { return 1; }</script></body></html>\n'],
    ["app.component.html", "<div>{{ find() }} a</div>\n"],
    ["data.json", '{"a": 1}\n'],
    ["config.yaml", "a: 1\n"],
    ["config.yml", "a: 1\n"],
    ["pyproject.toml", 'a = 1\n'],
    ["style.css", "a { color: red; }\n"],
    ["README.md", "# a\n"],
    ["layout.xml", "<a><b /></a>\n"],
    ["app.ini", "[a]\nb=1\n"],
    ["data.csv", "a,b\n1,2\n"],
    ["data.tsv", "a\tb\n"],
    ["config.kdl", "a 1\n"],
    ["doc.tex", "% a\n\\documentclass{article}\n"],
    ["index.svg", '<svg xmlns="http://www.w3.org/2000/svg"><text>a</text></svg>\n'],
    ["requirements.txt", "# a\nrequests==2.0.0\n"],
    ["CMakeLists.cmake.bak", "set(a b)\n"],
  ];
  for (const [file, content] of samples) {
    assert.equal(ast.detectLanguage(file), null, `detectLanguage(${file})`);
    const extracted = await ast.extractSymbols(file, content);
    assert.equal(extracted.astMode, "fallback", file);
    assert.equal(extracted.fallbackReason, "unsupported_language", file);
    assert.equal(extracted.setupHint, undefined, `${file} 不得附 setupHint`);
    assert.deepEqual(extracted.symbols, [], file);

    const expanded = await ast.expandHunksToAstRanges(file, content, [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1 }]);
    assert.equal(expanded.fallbackReason, "unsupported_language", file);
    assert.deepEqual(expanded.ranges.map((range) => [range.startLine, range.endLine]), [[1, 1]], `${file} 退化为文本行号区间`);

    const refs = await ast.filterReferencesWithAst(file, content, "a", [1]);
    assert.equal(refs.fallbackReason, "unsupported_language", file);
    assert.equal(refs.filteredOutCount, 0, `${file} 降级时命中全部保留`);

    const changed = await ast.analyzeChangedSymbols(file, content, `${content}# x\n`, [2]);
    assert.equal(changed.fallbackReason, "unsupported_language", file);
    assert.deepEqual(changed.changedSymbols, [], file);
  }
  // 运行时本身健康
  assert.deepEqual(await ast.getAstRuntimeStatus(), { astMode: "wasm" });
});

// ---------------------------------------------------------------------------
// 14. 新增语言的符号规则（tree-sitter-wasm@2.0.5 实测 AST 节点；期望值经真实 wasm 核对）
// ---------------------------------------------------------------------------

test("test_new_language_profiles_extract_core_symbols", async () => {
  const cases = [
    {
      file: "app.dart",
      code: [
        "import 'dart:math';",
        "",
        "const kMaxRetries = 3;",
        "",
        "abstract class Repo {",
        "  Future<Item> find(String id);",
        "}",
        "",
        "class Service extends Repo {",
        "  static const hidden = 1;",
        "  int _count = 0;",
        "",
        "  Service();",
        "",
        "  @override",
        "  Future<Item> find(String id) async {",
        "    return Item(id);",
        "  }",
        "",
        "  void _reset() {",
        "    _count = 0;",
        "  }",
        "}",
        "",
        "Future<Item> topLevel(String id) => Item(id);",
        "",
        "void main() {",
        "  final s = Service();",
        "  print(s);",
        "}",
      ].join("\n") + "\n",
      expected: [
        ["kMaxRetries", "constant", 3, 3, "const kMaxRetries", true],
        ["Repo", "class", 5, 7, "abstract class Repo", true],
        ["Repo.find", "method", 6, 6, "Future<Item> find(String id)", true],
        ["Service", "class", 9, 23, "class Service extends Repo", true],
        ["Service.hidden", "constant", 10, 10, "static const hidden", true],
        ["Service.Service", "method", 13, 13, "Service()", true],
        ["Service.find", "method", 16, 18, "Future<Item> find(String id)", true],
        ["Service._reset", "method", 20, 22, "void _reset()", false],
        ["topLevel", "function", 25, 25, "Future<Item> topLevel(String id)", true],
        ["main", "function", 27, 30, "void main()", true],
      ],
    },
    {
      // Gradle 构建脚本按 groovy 文法解析
      file: "build.gradle",
      code: [
        "plugins {",
        "    id 'java'",
        "}",
        "",
        "ext.maxRetries = 3",
        "",
        "class Service {",
        '    private static final String SECRET = "s"',
        "    String name",
        "    def find(String id) {",
        "        return id",
        "    }",
        "    private void reset() { }",
        "}",
        "",
        "interface Repo {",
        "    def find(String id)",
        "}",
        "",
        "def topLevel(a) { return a }",
      ].join("\n") + "\n",
      expected: [
        ["Service", "class", 7, 14, "class Service", true],
        ["Service.SECRET", "constant", 8, 8, "private static final String SECRET", false],
        ["Service.find", "method", 10, 12, "def find(String id)", true],
        ["Service.reset", "method", 13, 13, "private void reset()", false],
        ["Repo", "interface", 16, 18, "interface Repo", true],
        ["Repo.find", "method", 17, 17, "def find(String id)", true],
        ["topLevel", "function", 20, 20, "def topLevel(a)", true],
      ],
    },
    {
      file: "service.lua",
      code: [
        "local M = {}",
        "",
        "local MAX_RETRIES = 3",
        "",
        "function M.find(id)",
        "  -- find comment",
        "  return id",
        "end",
        "",
        "function M.Service:reset()",
        "  self.count = 0",
        "end",
        "",
        "local function helper(a)",
        "  return a",
        "end",
        "",
        "return M",
      ].join("\n") + "\n",
      expected: [
        // 顶层 `local M = {}` 视为模块表（导出）；`local function` 为文件私有
        ["M", "constant", 1, 1, "local M", true],
        ["MAX_RETRIES", "constant", 3, 3, "local MAX_RETRIES", false],
        ["M.find", "function", 5, 8, "function M.find(id)", true],
        ["M.Service.reset", "function", 10, 12, "function M.Service:reset()", true],
        ["helper", "function", 14, 16, "local function helper(a)", false],
      ],
    },
    {
      file: "service.zig",
      code: [
        'const std = @import("std");',
        "",
        "pub const MAX_RETRIES: u32 = 3;",
        "",
        "pub fn find(id: []const u8) []const u8 {",
        "    return id;",
        "}",
        "",
        "fn helper(a: u32) u32 {",
        "    return a;",
        "}",
        "",
        "pub const Service = struct {",
        "    count: u32 = 0,",
        "",
        "    pub fn reset(self: *Service) void {",
        "        self.count = 0;",
        "    }",
        "};",
      ].join("\n") + "\n",
      expected: [
        ["MAX_RETRIES", "constant", 3, 3, "pub const MAX_RETRIES: u32", true],
        ["find", "function", 5, 7, "pub fn find(id: []const u8) []const u8", true],
        ["helper", "function", 9, 11, "fn helper(a: u32) u32", false],
        ["Service", "struct", 13, 19, "pub const Service", true],
        ["Service.reset", "method", 16, 18, "pub fn reset(self: *Service) void", true],
      ],
    },
    {
      file: "service.ex",
      code: [
        "defmodule Demo.Service do",
        "  @max_retries 3",
        '  @moduledoc "Service"',
        "",
        "  def find(id) do",
        "    # find comment",
        "    id",
        "  end",
        "",
        "  defp helper(a), do: a",
        "",
        "  def reset(), do: :ok",
        "end",
      ].join("\n") + "\n",
      expected: [
        ["Demo.Service.max_retries", "constant", 2, 2, "@max_retries", false],
        ["Demo.Service.find", "function", 5, 8, "def find(id)", true],
        ["Demo.Service.helper", "function", 10, 10, "defp helper(a), do: a", false],
        ["Demo.Service.reset", "function", 12, 12, "def reset(), do: :ok", true],
      ],
    },
    {
      file: "Service.elm",
      code: [
        "module Demo.Service exposing (find, maxRetries)",
        "",
        "import Html",
        "",
        "maxRetries : Int",
        "maxRetries =",
        "    3",
        "",
        "{-| find comment -}",
        "find : String -> String",
        "find id =",
        "    id",
        "",
        "hidden : String -> String",
        "hidden a =",
        "    a",
        "",
        "type alias Item =",
        "    { id : String }",
      ].join("\n") + "\n",
      expected: [
        // 前置类型标注作为签名头；未在 exposing 列表中的声明不导出
        ["Demo.Service.maxRetries", "constant", 6, 7, "maxRetries : Int", true],
        ["Demo.Service.find", "function", 11, 12, "find : String -> String", true],
        ["Demo.Service.hidden", "function", 15, 16, "hidden : String -> String", false],
        ["Demo.Service.Item", "type_alias", 18, 19, "type alias Item", false],
      ],
    },
    {
      file: "demo.proto",
      code: [
        'syntax = "proto3";',
        "",
        "package demo;",
        "",
        'option java_package = "com.demo";',
        "",
        "enum Status {",
        "  STATUS_UNKNOWN = 0;",
        "}",
        "",
        "message Item {",
        "  string id = 1;",
        "  int32 count = 2;",
        "}",
        "",
        "service ItemService {",
        "  rpc FindItem (FindItemRequest) returns (Item);",
        "}",
      ].join("\n") + "\n",
      expected: [
        ["Status", "enum", 7, 9, "enum Status", true],
        ["Status.STATUS_UNKNOWN", "constant", 8, 8, "STATUS_UNKNOWN = 0", true],
        ["Item", "struct", 11, 14, "message Item", true],
        ["Item.id", "constant", 12, 12, "string id = 1", true],
        ["Item.count", "constant", 13, 13, "int32 count = 2", true],
        ["ItemService", "interface", 16, 18, "service ItemService", true],
        ["ItemService.FindItem", "method", 17, 17, "rpc FindItem (FindItemRequest) returns (Item)", true],
      ],
    },
    {
      file: "schema.sql",
      code: [
        "CREATE TABLE items (",
        "  id TEXT PRIMARY KEY,",
        "  count INTEGER NOT NULL",
        ");",
        "",
        "CREATE INDEX idx_items_count ON items (count);",
        "",
        "CREATE VIEW active_items AS",
        "SELECT * FROM items WHERE count > 0;",
        "",
        "CREATE FUNCTION find_item(item_id TEXT) RETURNS TEXT AS $$",
        "BEGIN",
        "  RETURN item_id;",
        "END;",
        "$$ LANGUAGE plpgsql;",
        "",
        "CREATE TYPE status AS ENUM ('active', 'inactive');",
      ].join("\n") + "\n",
      expected: [
        ["items", "struct", 1, 4, "CREATE TABLE items", true],
        ["items.id", "constant", 2, 2, "id TEXT PRIMARY KEY", true],
        ["items.count", "constant", 3, 3, "count INTEGER NOT NULL", true],
        ["idx_items_count", "constant", 6, 6, "CREATE INDEX idx_items_count ON items (count)", true],
        ["active_items", "struct", 8, 9, "CREATE VIEW active_items AS", true],
        ["find_item", "function", 11, 15, "CREATE FUNCTION find_item(item_id TEXT) RETURNS TEXT", true],
        ["status", "type_alias", 17, 17, "CREATE TYPE status AS ENUM ('active', 'inactive')", true],
      ],
    },
    {
      file: "Item.sol",
      code: [
        "// SPDX-License-Identifier: MIT",
        "pragma solidity ^0.8.0;",
        "",
        "contract Item {",
        "    uint256 public constant MAX_RETRIES = 3;",
        "    uint256 private hidden;",
        "",
        "    constructor() {}",
        "",
        "    function find(string calldata id) external pure returns (string memory) {",
        "        return id;",
        "    }",
        "",
        "    function _reset() internal {",
        "        hidden = 0;",
        "    }",
        "}",
        "",
        "interface IRepo {",
        "    function find(string calldata id) external returns (string memory);",
        "}",
        "",
        "library Math {",
        "    function add(uint256 a, uint256 b) internal pure returns (uint256) {",
        "        return a + b;",
        "    }",
        "}",
        "",
        "abstract contract Base {",
        "    function render() public virtual;",
        "}",
      ].join("\n") + "\n",
      expected: [
        ["Item", "class", 4, 17, "contract Item", true],
        ["Item.MAX_RETRIES", "constant", 5, 5, "uint256 public constant MAX_RETRIES", true],
        ["Item.constructor", "method", 8, 8, "constructor()", false],
        ["Item.find", "method", 10, 12, "function find(string calldata id) external pure returns (string memory)", true],
        ["Item._reset", "method", 14, 16, "function _reset() internal", false],
        ["IRepo", "interface", 19, 21, "interface IRepo", true],
        ["IRepo.find", "method", 20, 20, "function find(string calldata id) external returns (string memory)", true],
        ["Math", "class", 23, 27, "library Math", true],
        ["Math.add", "method", 24, 26, "function add(uint256 a, uint256 b) internal pure returns (uint256)", false],
        ["Base", "class", 29, 31, "abstract contract Base", true],
        ["Base.render", "method", 30, 30, "function render() public virtual", true],
      ],
    },
    {
      file: "service.ml",
      code: [
        "let max_retries = 3",
        "",
        "let hidden = 0",
        "",
        "let find id =",
        "  (* find comment *)",
        "  id",
        "",
        'let () = print_endline "init"',
        "",
        "module Service = struct",
        "  type t = { count : int }",
        "",
        "  let make () = { count = 0 }",
        "",
        "  let reset t = { t with count = 0 }",
        "end",
        "",
        'type item = { id : string }',
        "",
        "exception Not_found_item of string",
      ].join("\n") + "\n",
      expected: [
        ["max_retries", "constant", 1, 1, "let max_retries", true],
        ["hidden", "constant", 3, 3, "let hidden", true],
        ["find", "function", 5, 7, "let find id", true],
        // `let () = ...` 为副作用表达式，不产出符号
        ["Service.t", "struct", 12, 12, "t", true],
        ["Service.make", "function", 14, 14, "let make ()", true],
        ["Service.reset", "function", 16, 16, "let reset t", true],
        ["item", "struct", 19, 19, "item", true],
        ["Not_found_item", "enum", 21, 21, "exception Not_found_item of string", true],
      ],
    },
    {
      // .mli 接口文件复用 ocaml 规则：val / type 为签名声明
      file: "service.mli",
      code: ["val find : string -> string", "", "type t = { count : int }", "", "module Service : sig", "  val make : unit -> t", "end"].join("\n") + "\n",
      expected: [
        // `module Service : sig ... end` 仅作作用域（同 .ml）
        ["find", "function", 1, 1, "val find : string -> string", true],
        ["t", "struct", 3, 3, "t", true],
        ["Service.make", "function", 6, 6, "val make : unit -> t", true],
      ],
    },
    {
      file: "Service.res",
      code: [
        "let maxRetries = 3",
        "",
        "let hidden = 0",
        "",
        "let find = id => {",
        "  // find comment",
        "  id",
        "}",
        "",
        "type item = {id: string}",
        "",
        "module Service = {",
        "  type t = {count: int}",
        "  let make = () => {count: 0}",
        "  let reset = t => {count: 0}",
        "}",
        "",
        "@react.component",
        'let make = () => React.string("hello")',
      ].join("\n") + "\n",
      expected: [
        ["maxRetries", "constant", 1, 1, "maxRetries", true],
        ["hidden", "constant", 3, 3, "hidden", true],
        // 箭头函数：签名截止到函数体之前
        ["find", "function", 5, 8, "find = id =>", true],
        ["item", "type_alias", 10, 10, "item = {id: string}", true],
        ["Service.t", "type_alias", 13, 13, "t = {count: int}", true],
        ["Service.make", "function", 14, 14, "make = () =>", true],
        ["Service.reset", "function", 15, 15, "reset = t =>", true],
        ["make", "function", 19, 19, "make = () =>", true],
      ],
    },
    {
      file: "Service.hs",
      code: [
        "module Demo.Service (find, maxRetries) where",
        "",
        "maxRetries :: Int",
        "maxRetries = 3",
        "",
        "{- find comment -}",
        "find :: String -> String",
        "find id = id",
        "",
        "hidden :: a -> a",
        "hidden a = a",
        "",
        "data Item = Item { itemId :: String }",
        "",
        "newtype Wrapper = Wrapper Int",
        "",
        "type Alias = String",
        "",
        "class Repo a where",
        "  load :: a -> Int",
      ].join("\n") + "\n",
      expected: [
        // 导出列表 (find, maxRetries) 之外的顶层声明不导出；类方法继承所在类的导出性
        ["maxRetries", "constant", 4, 4, "maxRetries :: Int", true],
        ["find", "function", 8, 8, "find :: String -> String", true],
        ["hidden", "function", 11, 11, "hidden :: a -> a", false],
        ["Item", "struct", 13, 13, "data Item", false],
        ["Wrapper", "struct", 15, 15, "newtype Wrapper", false],
        ["Alias", "type_alias", 17, 17, "type Alias", false],
        ["Repo", "interface", 19, 20, "class Repo a where", false],
        ["Repo.load", "method", 20, 20, "load :: a -> Int", false],
      ],
    },
    {
      file: "service.erl",
      code: [
        "-module(service).",
        "-behaviour(gen_server).",
        "-export([find/1, init/1]).",
        "",
        "-define(MAX_RETRIES, 3).",
        "",
        "max_retries() -> ?MAX_RETRIES.",
        "",
        "find(Id) ->",
        "  %% find comment",
        "  Id.",
        "",
        "hidden(A) -> A.",
        "",
        "-record(item, {id = undefined :: string()}).",
        "",
        "-type result() :: {ok, term()} | {error, term()}.",
      ].join("\n") + "\n",
      expected: [
        // 仅 -export([...]) 列出的函数导出；签名截止到 `->` 之前
        ["MAX_RETRIES", "constant", 5, 5, "-define(MAX_RETRIES", true],
        ["max_retries", "function", 7, 7, "max_retries()", false],
        ["find", "function", 9, 11, "find(Id)", true],
        ["hidden", "function", 13, 13, "hidden(A)", false],
        ["item", "struct", 15, 15, "-record(item, {id = undefined :: string()}).", true],
        ["result", "type_alias", 17, 17, "-type result() ::", true],
      ],
    },
    {
      file: "service.clj",
      code: [
        "(ns demo.service",
        "  (:require [clojure.string :as str]))",
        "",
        "(def max-retries 3)",
        "",
        "(def ^:private hidden 0)",
        "",
        "(defn find",
        '  "docstring"',
        "  [id]",
        "  ; find comment",
        "  id)",
        "",
        "(defn- helper [a] a)",
        "",
        "(defn reset []",
        "  nil)",
        "",
        "(defmulti render :type)",
        "",
        "(defmethod render :default [_] nil)",
        "",
        "(defrecord Item [id])",
        "",
        "(deftype Wrapper [v])",
        "",
        "(defprotocol Repo",
        "  (load [this] [this n]))",
        "",
        "(definterface IService",
        "  (^String name []))",
      ].join("\n") + "\n",
      expected: [
        ["max-retries", "constant", 4, 4, "def max-retries", true],
        ["hidden", "constant", 6, 6, "def ^:private hidden", false],
        ["find", "function", 8, 12, 'defn find "docstring" [id]', true],
        ["helper", "function", 14, 14, "defn- helper [a]", false],
        ["reset", "function", 16, 17, "defn reset []", true],
        ["render", "function", 19, 19, "defmulti render", true],
        ["render/:default", "function", 21, 21, "defmethod render :default", true],
        ["Item", "struct", 23, 23, "defrecord Item", true],
        ["Wrapper", "struct", 25, 25, "deftype Wrapper", true],
        ["Repo", "interface", 27, 28, "defprotocol Repo", true],
        ["Repo.load", "function", 28, 28, "load [this] [this n])", true],
        ["IService", "interface", 30, 31, "definterface IService", true],
        ["IService.name", "function", 31, 31, "^String name [])", true],
      ],
    },
    {
      file: "deploy.ps1",
      code: [
        "param(",
        '    [string]$Name = "x"',
        ")",
        "",
        "$script:MaxRetries = 3",
        "",
        "function Find-Item {",
        "    param([string]$Id)",
        "    # find comment",
        "    return $Id",
        "}",
        "",
        "function Reset-Item {",
        "    param()",
        "}",
        "",
        "class Service {",
        '    [string]$Name',
        "    hidden [int]$Count",
        "    static [int]$Max = 3",
        "",
        "    Service([string]$name) {",
        "        $this.Name = $name",
        "    }",
        "",
        "    [string] Find([string]$id) {",
        "        return $id",
        "    }",
        "",
        "    hidden [void] Reset() {",
        "        $this.Count = 0",
        "    }",
        "}",
        "",
        "enum Status {",
        "    Active",
        "    Inactive",
        "}",
      ].join("\n") + "\n",
      expected: [
        // 有 param 块时签名 = `function Name param(...)`
        ["Find-Item", "function", 7, 11, "function Find-Item param([string]$Id)", true],
        ["Reset-Item", "function", 13, 15, "function Reset-Item param()", true],
        ["Service", "class", 17, 33, "class Service", true],
        ["Service.Max", "constant", 20, 20, "static [int]$Max", true],
        ["Service.Service", "method", 22, 24, "Service([string]$name)", true],
        ["Service.Find", "method", 26, 28, "[string] Find([string]$id)", true],
        ["Service.Reset", "method", 30, 32, "hidden [void] Reset()", false],
        ["Status", "enum", 35, 38, "enum Status", true],
      ],
    },
    {
      file: "service.pm",
      code: [
        "package Demo::Service;",
        "use strict;",
        "use warnings;",
        "",
        "use constant MAX_RETRIES => 3;",
        "",
        "our $HIDDEN = 0;",
        "",
        "sub find {",
        "    my ($self, $id) = @_;",
        "    # find comment",
        "    return $id;",
        "}",
        "",
        "sub _helper {",
        "    my ($a) = @_;",
        "    return $a;",
        "}",
        "",
        "sub reset { }",
        "",
        "1;",
      ].join("\n") + "\n",
      expected: [
        ["MAX_RETRIES", "constant", 5, 5, "use constant MAX_RETRIES =>", true],
        ["HIDDEN", "constant", 7, 7, "our $HIDDEN", true],
        ["find", "function", 9, 13, "sub find", true],
        ["_helper", "function", 15, 18, "sub _helper", false],
        ["reset", "function", 20, 20, "sub reset", true],
      ],
    },
    {
      file: "schema.graphql",
      code: [
        "type Query {",
        '  """doc"""',
        "  find(id: ID!): Item",
        "}",
        "",
        "schema {",
        "  query: Query",
        "}",
        "",
        "interface Node {",
        "  id: ID!",
        "}",
        "",
        "enum Status {",
        "  ACTIVE",
        "  INACTIVE",
        "}",
        "",
        "input FindInput {",
        "  id: ID!",
        "}",
        "",
        "scalar DateTime",
        "",
        "union Result = Item | Node",
        "",
        "fragment ItemFields on Item {",
        "  id",
        "}",
        "",
        "mutation Like {",
        "  like(id: ID!): Item",
        "}",
        "",
        "directive @auth(role: String!) on FIELD_DEFINITION",
      ].join("\n") + "\n",
      expected: [
        ["Query", "class", 1, 4, "type Query", true],
        ["Query.find", "function", 2, 3, "find(id: ID!): Item", true],
        ["schema", "interface", 6, 8, "schema { query: Query }", true],
        ["Node", "interface", 10, 12, "interface Node", true],
        ["Node.id", "constant", 11, 11, "id: ID!", true],
        ["Status", "enum", 14, 17, "enum Status", true],
        ["Status.ACTIVE", "constant", 15, 15, "ACTIVE", true],
        ["Status.INACTIVE", "constant", 16, 16, "INACTIVE", true],
        ["FindInput", "struct", 19, 21, "input FindInput", true],
        ["DateTime", "type_alias", 23, 23, "scalar DateTime", true],
        ["Result", "interface", 25, 25, "union Result", true],
        ["Like", "function", 31, 33, "mutation Like { like(id: ID!): Item }", true],
        ["auth", "function", 35, 35, "directive @auth(role: String!) on FIELD_DEFINITION", true],
      ],
    },
    {
      file: "schema.prisma",
      code: [
        "generator client {",
        '  provider = "prisma-client-js"',
        "}",
        "",
        "datasource db {",
        '  provider = "postgresql"',
        '  url      = env("DATABASE_URL")',
        "}",
        "",
        "model Item {",
        "  id        String   @id",
        "  count     Int      @default(0)",
        "}",
        "",
        "enum Role {",
        "  USER",
        "  ADMIN",
        "}",
      ].join("\n") + "\n",
      expected: [
        ["client", "struct", 1, 3, "generator client", true],
        ["db", "struct", 5, 8, "datasource db", true],
        ["Item", "class", 10, 13, "model Item", true],
        ["Item.id", "constant", 11, 11, "id String @id", true],
        ["Item.count", "constant", 12, 12, "count Int @default(0)", true],
        ["Role", "enum", 15, 18, "enum Role", true],
      ],
    },
    {
      file: "main.tf",
      code: [
        "terraform {",
        '  required_version = ">= 1.5"',
        "}",
        "",
        'variable "max_retries" {',
        "  default = 3",
        "}",
        "",
        "locals {",
        '  service_name = "demo"',
        "}",
        "",
        'resource "aws_instance" "web" {',
        '  ami           = "ami-123"',
        '  instance_type = "t3.micro"',
        "}",
        "",
        'data "aws_ami" "ubuntu" {',
        "  most_recent = true",
        "}",
        "",
        'module "network" {',
        '  source = "./network"',
        "}",
        "",
        'output "instance_id" {',
        "  value = aws_instance.web.id",
        "}",
        "",
        'provider "aws" {',
        '  region = "us-east-1"',
        "}",
      ].join("\n") + "\n",
      expected: [
        // 块名 + 标签构成限定名；属性为常量成员
        ["terraform", "class", 1, 3, "terraform", true],
        ["terraform.required_version", "constant", 2, 2, "required_version", true],
        ["variable.max_retries", "class", 5, 7, 'variable "max_retries"', true],
        ["variable.max_retries.default", "constant", 6, 6, "default", true],
        ["locals", "class", 9, 11, "locals", true],
        ["locals.service_name", "constant", 10, 10, "service_name", true],
        ["resource.aws_instance.web", "class", 13, 16, 'resource "aws_instance" "web"', true],
        ["data.aws_ami.ubuntu", "class", 18, 20, 'data "aws_ami" "ubuntu"', true],
        ["module.network", "class", 22, 24, 'module "network"', true],
        ["module.network.source", "constant", 23, 23, "source", true],
        ["output.instance_id", "class", 26, 28, 'output "instance_id"', true],
        ["output.instance_id.value", "constant", 27, 27, "value", true],
        ["provider.aws", "class", 30, 32, 'provider "aws"', true],
        ["provider.aws.region", "constant", 31, 31, "region", true],
      ],
    },
    {
      file: "CMakeLists.txt",
      code: ["cmake_minimum_required(VERSION 3.20)", "project(demo)", "", "set(MAX_RETRIES 3)", "", "function(find_item id)", "  # find comment", '  set(RESULT "${id}" PARENT_SCOPE)', "endfunction()", "", "macro(install_item)", "endmacro()", "", "add_library(demo STATIC src/a.c)"].join(
        "\n",
      ) + "\n",
      expected: [
        ["demo", "constant", 2, 2, "project(demo)", true],
        ["MAX_RETRIES", "constant", 4, 4, "set(MAX_RETRIES 3)", true],
        ["find_item", "function", 6, 9, "function(find_item id)", true],
        ["install_item", "function", 11, 12, "macro(install_item)", true],
      ],
    },
    {
      // make 文法的节点会吞入尾部空行：符号行范围应剔除空行
      file: "Makefile",
      code: ["MAX_RETRIES := 3", "", ".PHONY: all", "all: build", "", "build:", "\t@echo \"build\"", "", "deploy: build", "\t@echo \"deploy\"", ""].join("\n") + "\n",
      expected: [
        ["MAX_RETRIES", "constant", 1, 1, "MAX_RETRIES", true],
        ["all", "function", 4, 4, "all: build", true],
        ["build", "function", 6, 7, "build:", true],
        ["deploy", "function", 9, 10, "deploy: build", true],
      ],
    },
    {
      file: "flake.nix",
      code: ["{", "  maxRetries = 3;", "", "  findItem = id: id;", "", "  hidden = a: a;", "", "  pkgs = import <nixpkgs> { };", "}"].join("\n") + "\n",
      expected: [
        ["maxRetries", "constant", 2, 2, "maxRetries", true],
        ["findItem", "function", 4, 4, "findItem", true],
        ["hidden", "function", 6, 6, "hidden", true],
        ["pkgs", "constant", 8, 8, "pkgs", true],
      ],
    },
    {
      file: "player.gd",
      code: [
        "class_name Player",
        "extends Node2D",
        "",
        "const MAX_RETRIES = 3",
        "",
        "var health: int = 100",
        "",
        "@onready var sprite: Sprite2D = $Sprite",
        "",
        "func _ready() -> void:",
        "    # find comment",
        "    pass",
        "",
        "func find(id: String) -> String:",
        "    return id",
        "",
        "func _helper(a: int) -> int:",
        "    return a",
        "",
        "static func create() -> Player:",
        "    return Player.new()",
        "",
        "signal died(amount: int)",
      ].join("\n") + "\n",
      expected: [
        // class_name 作为文件级作用域：成员限定名为 Player.xxx；下划线开头为私有
        ["Player.MAX_RETRIES", "constant", 4, 4, "const MAX_RETRIES", true],
        ["Player._ready", "function", 10, 12, "func _ready() -> void:", false],
        ["Player.find", "function", 14, 15, "func find(id: String) -> String:", true],
        ["Player._helper", "function", 17, 18, "func _helper(a: int) -> int:", false],
        ["Player.create", "function", 20, 21, "static func create() -> Player:", true],
        ["Player.died", "function", 23, 23, "signal died", true],
      ],
    },
    {
      file: "page.templ",
      code: [
        "package main",
        "",
        'import "strings"',
        "",
        "const MaxRetries = 3",
        "",
        "type Item struct {",
        "    ID string",
        "}",
        "",
        "func (it Item) Find(id string) string {",
        "    return id",
        "}",
        "",
        "func layout(title string) templ.Component {",
        "    return templ.ComponentFunc(func(ctx context.Context, w io.Writer) error {",
        "        return nil",
        "    })",
        "}",
        "",
        "script find(id string) {",
        '    const el = document.getElementById(id);',
        "}",
      ].join("\n") + "\n",
      expected: [
        // templ 在 Go 规则之外补充 css / script 声明
        ["MaxRetries", "constant", 5, 5, "const MaxRetries", true],
        ["Item", "struct", 7, 9, "type Item struct", true],
        ["Item.Find", "method", 11, 13, "func (it Item) Find(id string) string", true],
        ["layout", "function", 15, 19, "func layout(title string) templ.Component", false],
        ["find", "function", 21, 23, "script find(id string)", true],
      ],
    },
    {
      file: "MainWindow.qml",
      code: ["import QtQuick 2.15", "", "Item {", "    property int count: 0", "", "    function find(id) {", "        // find comment", "        return id;", "    }", "", "    Component.onCompleted: {", '        find("x");', "    }", "}"].join(
        "\n",
      ) + "\n",
      expected: [
        // 顶层对象定义按类型名作容器作用域；property 声明按常量输出
        ["Item", "class", 3, 14, "Item", true],
        ["Item.count", "constant", 4, 4, "property int count:", true],
        ["Item.find", "method", 6, 9, "function find(id)", true],
      ],
    },
  ];

  for (const testCase of cases) {
    const result = await ast.extractSymbols(testCase.file, testCase.code);
    assert.equal(result.astMode, "wasm", testCase.file);
    assert.equal(result.fallbackReason, undefined, `${testCase.file} 不得降级`);
    // [限定名, kind, 起始行, 结束行, 签名, 是否导出]
    assert.deepEqual(
      result.symbols.map((s) => [s.qualifiedName, s.kind, s.startLine, s.endLine, s.signature, s.exported]),
      testCase.expected,
      testCase.file,
    );
    for (const symbol of result.symbols) assert.match(symbol.bodyHash, /^[0-9a-f]{16}$/, `${testCase.file} ${symbol.qualifiedName}.bodyHash`);
  }
});

// ---------------------------------------------------------------------------
// 15. 新增语言：签名 / 函数体变更判定、hunk 扩展、引用过滤（注释噪声剔除）
// ---------------------------------------------------------------------------

/**
 * [文件, 代码行, 符号限定名, def 行, 注释行, 体行, 符号结束行, 签名编辑, 体编辑, 签名编辑所在行?]
 * 每个用例：体变更 → modified(signatureChanged: false)；签名变更 → modified(signatureChanged: true)；
 * 引用过滤：注释行命中剔除、定义行命中保留并附所在符号；hunk 落在定义行 → 扩展到完整函数。
 */
const CHANGE_CASES = [
  ["app.dart", ["class Service {", "  int _hidden = 0;", "  Future<int> find(String id) async {", "    // find comment", "    return 1;", "  }", "}"], "Service.find", 3, 4, 5, 6, ["Future<int> find(String id) async {", "Future<int> find(String id, int n) async {"], ["return 1;", "return 2;"]],
  ["build.gradle", ["class Service {", "    def find(String id) {", "        // find comment", "        return id", "    }", "}"], "Service.find", 2, 3, 4, 5, ["def find(String id) {", "def find(String id, int n) {"], ["return id", "return id ?: 1"]],
  ["service.lua", ["local M = {}", "function M.find(id)", "  -- find comment", "  return id", "end", "return M"], "M.find", 2, 3, 4, 5, ["function M.find(id)", "function M.find(id, n)"], ["return id", "return id or 1"]],
  ["service.zig", ["pub fn find(id: []const u8) []const u8 {", "    // find comment", "    return id;", "}"], "find", 1, 2, 3, 4, ["pub fn find(id: []const u8) []const u8 {", "pub fn find(id: []const u8, n: usize) []const u8 {"], ["return id;", "return id[0..0];"]],
  ["service.ex", ["defmodule Demo do", "  def find(id) do", "    # find comment", "    id", "  end", "end"], "Demo.find", 2, 3, 4, 5, ["def find(id) do", "def find(id, n) do"], ["    id", "    {id, 1}"]],
  ["Main.elm", ["module Main exposing (find)", "", "{-| find comment -}", "find : String -> String", "find id =", "    id"], "Main.find", 5, 3, 6, 6, ["find : String -> String", "find : String -> Int"], ["    id", '    id ++ "x"'], 4],
  ["demo.proto", ["syntax = \"proto3\";", "package demo;", "// find comment", "service ItemService {", "  rpc FindItem (FindItemRequest) returns (Item);", "}"], "ItemService.FindItem", 5, 3, null, 5, ["rpc FindItem (FindItemRequest) returns (Item);", "rpc FindItem (FindItemRequest) returns (stream Item);"], null],
  ["schema.sql", ["-- find comment", "CREATE FUNCTION find_item(item_id TEXT) RETURNS TEXT AS $$", "BEGIN", "  RETURN item_id;", "END;", "$$ LANGUAGE plpgsql;"], "find_item", 2, 1, 4, 6, ["CREATE FUNCTION find_item(item_id TEXT) RETURNS TEXT AS $$", "CREATE FUNCTION find_item(item_id TEXT, n INT) RETURNS TEXT AS $$"], ["RETURN item_id;", "RETURN item_id || 'x';"]],
  ["Item.sol", ["contract Item {", "    function find(string calldata id) external pure returns (string memory) {", "        // find comment", "        return id;", "    }", "}"], "Item.find", 2, 3, 4, 5, ["function find(string calldata id) external pure returns (string memory) {", "function find(string calldata id, uint256 n) external pure returns (string memory) {"], ["return id;", "return string.concat(id);"]],
  ["service.ml", ["let max_retries = 3", "(* find comment *)", "let find id =", "  id"], "find", 3, 2, 4, 4, ["let find id =", "let find id n ="], ["  id", '  id ^ ""']],
  ["Service.res", ["let maxRetries = 3", "/* find comment */", "let find = id => {", "  id", "}"], "find", 3, 2, 4, 5, ["let find = id => {", "let find = (id, n) => {"], ["  id", '  id ++ "x"']],
  ["Service.hs", ["module Service (find) where", "{- find comment -}", "find :: String -> String", "find id = id"], "find", 4, 2, 4, 4, ["find :: String -> String", "find :: String -> Int"], ["find id = id", 'find id = id ++ "x"'], 3],
  ["service.erl", ["-module(service).", "-export([find/1]).", "%% find comment", "find(Id) ->", "  Id."], "find", 4, 3, 5, 5, ["find(Id) ->", "find(Id, _N) ->"], ["  Id.", "  {Id, 1}."]],
  ["service.clj", ["(ns demo.service)", "; find comment", "(defn find", "  [id]", "  id)"], "find", 3, 2, 5, 5, ["(defn find", "(defn find [id n]"], ["  id)", "  (str id))"]],
  ["deploy.ps1", ["# find comment", "function Find-Item {", "    param([string]$Id)", "    return $Id", "}"], "Find-Item", 2, 1, 4, 5, ["param([string]$Id)", "param([string]$Id, [int]$N)"], ["return $Id", 'return "$Id"'], 3],
  ["service.pm", ["package Demo;", "# find comment", "sub find {", "    my ($id) = @_;", "    return $id;", "}"], "find", 3, 2, 5, 6, ["sub find {", "sub find($;$) {"], ["return $id;", 'return "$id";']],
  ["schema.graphql", ["type Query {", "  \"find comment\"", "  find(id: ID!): Item", "}"], "Query.find", 3, 2, null, 3, ["find(id: ID!): Item", "find(id: ID!, n: Int): Item"], null],
  ["CMakeLists.txt", ["cmake_minimum_required(VERSION 3.20)", "# find comment", "function(find_item id)", "  set(RESULT \"${id}\" PARENT_SCOPE)", "endfunction()"], "find_item", 3, 2, 4, 5, ["function(find_item id)", "function(find_item id n)"], ["set(RESULT \"${id}\" PARENT_SCOPE)", "set(RESULT \"${id}-x\" PARENT_SCOPE)"]],
  ["flake.nix", ["{", "  # find comment", "  findItem = id: id;", "}"], "findItem", 3, 2, null, 3, null, null],
  ["analysis.R", ["# find comment", "find_item <- function(id) {", "  id", "}"], "find_item", 2, 1, 3, 4, ["find_item <- function(id) {", "find_item <- function(id, n) {"], ["  id", "  id + 1"]],
  ["service.jl", ["function find(id)", "    # find comment", "    id", "end"], "find", 1, 2, 3, 4, ["function find(id)", "function find(id, n)"], ["    id", "    id + 1"]],
  ["service.nim", ["proc find*(id: string): string =", "  ## find doc", "  id"], "find", 1, 2, 3, 3, ["proc find*(id: string): string =", "proc find*(id: string, n: int): string ="], ["  id", '  id & "x"']],
  ["service.gleam", ["pub fn find(id: String) -> String {", "  // find comment", "  id", "}"], "find", 1, 2, 3, 4, ["pub fn find(id: String) -> String {", "pub fn find(id: String, n: Int) -> String {"], ["  id", '  id <> "x"']],
  ["service.d", ["class Item {", "    string find(string id) {", "        // find comment", "        return id;", "    }", "}"], "Item.find", 2, 3, 4, 5, ["string find(string id) {", "string find(string id, int n) {"], ["return id;", 'return id ~ "x";']],
  ["player.gd", ["class_name Player", "func find(id: String) -> String:", "    # find comment", "    return id"], "Player.find", 2, 3, 4, 4, ["func find(id: String) -> String:", "func find(id: String, n: int) -> String:"], ["return id", "return id + str(n)"]],
  ["shader.glsl", ["uniform mat4 u_mvp;", "vec3 applyLight(vec3 color, float intensity) {", "    // find comment", "    return color * intensity;", "}"], "applyLight", 2, 3, 4, 5, ["vec3 applyLight(vec3 color, float intensity) {", "vec3 applyLight(vec3 color, float intensity, float k) {"], ["return color * intensity;", "return color * intensity * k;"]],
  ["kernel.cu", ["__global__ void findKernel(float* data, int n) {", "    // find comment", "    data[0] = 1.0f;", "}"], "findKernel", 1, 2, 3, 4, ["__global__ void findKernel(float* data, int n) {", "__global__ void findKernel(float* data, int n, int m) {"], ["data[0] = 1.0f;", "data[0] = 2.0f;"]],
  ["page.templ", ["package main", "// find comment", "func find(id string) string {", "    return id", "}"], "find", 3, 2, 4, 5, ["func find(id string) string {", "func find(id string, n int) string {"], ["return id", 'return id + "x"']],
  ["MainWindow.qml", ["Item {", "    // find comment", "    function find(id) {", "        return id;", "    }", "}"], "Item.find", 3, 2, 4, 5, ["function find(id) {", "function find(id, n) {"], ["return id;", "return id + n;"]],
];

/** 把 `edit`（[from, to]）应用到第 `line` 行；该行不含 `from` 时用例数据有误，直接报错。 */
function editLine(lines, edit, line) {
  assert.ok(Number.isInteger(line) && line >= 1 && line <= lines.length, `编辑行 ${line} 越界`);
  assert.ok(lines[line - 1].includes(edit[0]), `第 ${line} 行应包含 ${JSON.stringify(edit[0])}: ${JSON.stringify(lines[line - 1])}`);
  return lines.map((text, i) => (i === line - 1 ? text.replace(edit[0], edit[1]) : text)).join("\n") + "\n";
}

test("test_new_languages_changed_symbols_hunks_and_reference_filtering", async () => {
  for (const [file, lines, symbol, defLine, commentLine, bodyLine, endLine, signatureEdit, bodyEdit, signatureLine] of CHANGE_CASES) {
    const code = lines.join("\n") + "\n";
    const name = symbol.split(".").pop();

    const extracted = await ast.extractSymbols(file, code);
    assert.equal(extracted.astMode, "wasm", file);
    const target = extracted.symbols.find((s) => s.qualifiedName === symbol);
    assert.ok(target, `${file} 应提取到 ${symbol}: ${JSON.stringify(extracted.symbols.map((s) => s.qualifiedName))}`);
    // GraphQL 的描述字符串属于签名头，符号从描述行开始
    assert.equal(target.startLine, file === "schema.graphql" ? defLine - 1 : defLine, `${symbol}.startLine`);
    assert.equal(target.endLine, endLine, `${symbol}.endLine`);

    // a) 仅函数体变更 → modified 且 signatureChanged: false
    if (bodyEdit) {
      const body = await ast.analyzeChangedSymbols(file, code, editLine(lines, bodyEdit, bodyLine), [bodyLine]);
      assert.equal(body.astMode, "wasm", file);
      assert.deepEqual(body.changedSymbols.map((s) => [s.qualifiedName, s.change, s.signatureChanged]), [[symbol, "modified", false]], `${file} 函数体变更`);
    }
    // b) 签名变更 → modified 且 signatureChanged: true（外层容器可同时被报告为结构 modified）
    if (signatureEdit) {
      const signature = await ast.analyzeChangedSymbols(file, code, editLine(lines, signatureEdit, signatureLine ?? defLine), [signatureLine ?? defLine]);
      assert.equal(signature.astMode, "wasm", file);
      assert.deepEqual(signature.changedSymbols.filter((s) => s.qualifiedName === symbol).map((s) => [s.change, s.signatureChanged, s.oldSignature !== s.newSignature]), [["modified", true, true]], `${file} 签名变更`);
    }
    // c) 引用过滤：注释行命中剔除，定义行命中保留并附所在符号
    const refs = await ast.filterReferencesWithAst(file, code, name, [defLine, commentLine]);
    assert.equal(refs.astMode, "wasm", file);
    assert.equal(refs.filteredOutCount, 1, `${file} 应剔除注释命中`);
    assert.deepEqual(refs.matches.map((match) => [match.line, match.enclosingSymbol ?? ""]), [[defLine, symbol]], `${file} 定义行命中保留`);
    // d) hunk 落在定义行 → 扩展到完整函数（GraphQL 的描述字符串属于签名头）
    const expanded = await ast.expandHunksToAstRanges(file, code, [{ oldStart: defLine, oldLines: 1, newStart: defLine, newLines: 1 }]);
    assert.equal(expanded.astMode, "wasm", file);
    const headerLine = file === "schema.graphql" ? defLine - 1 : defLine;
    assert.deepEqual(expanded.ranges.map((range) => [range.startLine, range.endLine, range.enclosingSymbol]), [[headerLine, endLine, symbol]], `${file} hunk 扩展`);
  }
});

// ---------------------------------------------------------------------------
// 16. 前端 SFC（.vue / .svelte / .astro）：<script> 块 TS/JS 子解析与行号回映
// ---------------------------------------------------------------------------

const VUE_SFC = [
  "<template>",
  "  <!-- Service.find is a comment -->",
  "  <div>{{ find(id) }}</div>",
  "</template>",
  "",
  '<script lang="ts">',
  "export const MAX_RETRIES = 3;",
  "",
  "export class Service {",
  "  find(id: string): string {",
  "    // find in comment",
  "    return id;",
  "  }",
  "}",
  "</script>",
  "",
  '<script setup lang="ts">',
  'import { ref } from "vue";',
  "",
  "const count = ref(0);",
  "",
  "function increment(): void {",
  "  count.value += 1;",
  "}",
  "</script>",
  "",
  "<style scoped>",
  ".service { color: red; }",
  "</style>",
].join("\n") + "\n";

const SVELTE_SFC = [
  '<script lang="ts">',
  "  export const LIMIT = 3;",
  "  export function find(id: string): string {",
  "    // find comment",
  "    return id;",
  "  }",
  "</script>",
  "",
  "  <!-- find comment -->",
  "  <h1>{find(LIMIT)}</h1>",
].join("\n") + "\n";

const ASTRO_SFC = [
  "---",
  'import Layout from "../layouts/Layout.astro";',
  "",
  "export const MAX_RETRIES = 3;",
  "",
  "export function find(id: string): string {",
  "  // find comment",
  "  return id;",
  "}",
  "---",
  "",
  '<Layout title="Welcome">',
  "  <!-- find comment -->",
  '  <h1>{find("x")}</h1>',
  "</Layout>",
  "",
  "<script>",
  "  const count = 0;",
  "  function increment(): void {",
  "    count += 1;",
  "  }",
  "</script>",
].join("\n") + "\n";

test("test_sfc_script_blocks_are_subparsed_with_line_remapping", async () => {
  // ---- Vue：两个 <script> 块（普通 + setup）的 TS 符号合并输出，行号精确回映到 SFC 文件 ----
  const vue = await ast.extractSymbols("src/App.vue", VUE_SFC);
  assert.equal(vue.astMode, "wasm", vue.detail);
  assert.equal(vue.fallbackReason, undefined);
  assert.deepEqual(
    vue.symbols.map((s) => [s.qualifiedName, s.kind, s.startLine, s.endLine, s.signature, s.exported]),
    [
      ["MAX_RETRIES", "constant", 7, 7, "export const MAX_RETRIES", true],
      ["Service", "class", 9, 14, "export class Service", true],
      ["Service.find", "method", 10, 13, "find(id: string): string", true],
      ["count", "constant", 20, 20, "const count", false],
      ["increment", "function", 22, 24, "function increment(): void", false],
    ],
  );
  assert.match(vue.symbols[0].bodyHash, /^[0-9a-f]{16}$/);

  // 变更分析：普通 <script> 方法体 / setup 函数体 / 方法签名（签名变更同时把所在类报告为结构 modified）
  const vueBody = await ast.analyzeChangedSymbols("src/App.vue", VUE_SFC, VUE_SFC.replace("return id;", "return id.toUpperCase();"), [11]);
  assert.equal(vueBody.astMode, "wasm");
  assert.deepEqual(vueBody.changedSymbols.map((s) => [s.qualifiedName, s.change, s.signatureChanged]), [["Service.find", "modified", false]]);
  const vueSetup = await ast.analyzeChangedSymbols("src/App.vue", VUE_SFC, VUE_SFC.replace("count.value += 1;", "count.value += 2;"), [23]);
  assert.deepEqual(vueSetup.changedSymbols.map((s) => [s.qualifiedName, s.change, s.signatureChanged]), [["increment", "modified", false]]);
  const vueSignature = await ast.analyzeChangedSymbols("src/App.vue", VUE_SFC, VUE_SFC.replace("find(id: string): string {", "find(id: string, x: number): string {"), [10]);
  assert.deepEqual(
    vueSignature.changedSymbols.map((s) => [s.qualifiedName, s.change, s.signatureChanged, s.startLine]),
    [["Service", "modified", false, 9], ["Service.find", "modified", true, 10]],
  );

  // hunk 扩展：落在 <script> 内按 TS 子树扩展并回映行号
  const inMethod = await ast.expandHunksToAstRanges("src/App.vue", VUE_SFC, [{ oldStart: 11, oldLines: 1, newStart: 11, newLines: 1 }]);
  assert.equal(inMethod.astMode, "wasm");
  assert.deepEqual(inMethod.ranges.map((r) => [r.startLine, r.endLine, r.enclosingSymbol, r.signature]), [[10, 13, "Service.find", "find(id: string): string"]]);
  const inSetup = await ast.expandHunksToAstRanges("src/App.vue", VUE_SFC, [{ oldStart: 22, oldLines: 3, newStart: 22, newLines: 3 }]);
  assert.deepEqual(inSetup.ranges.map((r) => [r.startLine, r.endLine, r.enclosingSymbol]), [[22, 24, "increment"]]);
  // 落在 <template> / <style> 时退回外层 SFC 树：保持 hunk 行区间
  for (const line of [3, 27]) {
    const outside = await ast.expandHunksToAstRanges("src/App.vue", VUE_SFC, [{ oldStart: line, oldLines: 1, newStart: line, newLines: 1 }]);
    assert.equal(outside.astMode, "wasm");
    assert.deepEqual(outside.ranges.map((r) => [r.startLine, r.endLine, r.enclosingSymbol]), [[line, line, undefined]]);
  }

  // 引用过滤：<template> 的 HTML 注释与 <script> 的 // 注释均为噪声；模板插值中的命中保留（无符号）；定义行附回映后的符号
  const vueRefs = await ast.filterReferencesWithAst("src/App.vue", VUE_SFC, "find", [2, 3, 10, 11]);
  assert.equal(vueRefs.astMode, "wasm");
  assert.equal(vueRefs.filteredOutCount, 2);
  assert.deepEqual(vueRefs.matches.map((m) => [m.line, m.enclosingSymbol ?? ""]), [[3, ""], [10, "Service.find"]]);
  const vueRefs2 = await ast.filterReferencesWithAst("src/App.vue", VUE_SFC, "count", [20, 23]);
  assert.deepEqual(vueRefs2.matches.map((m) => [m.line, m.enclosingSymbol ?? ""]), [[20, ""], [23, "increment"]]);
  // 字符串字面量中的命中同样剔除
  const vueRefs3 = await ast.filterReferencesWithAst("src/App.vue", VUE_SFC.replace('import { ref } from "vue";', 'import { ref } from "increment";'), "increment", [18, 22]);
  assert.equal(vueRefs3.filteredOutCount, 1);
  assert.deepEqual(vueRefs3.matches.map((m) => m.line), [22]);

  // ---- 单行 / 空脚本块 / lang="tsx"：单行 <script> 的符号行号即该行；空块不产出符号也不崩溃 ----
  const single = await ast.extractSymbols("Single.vue", '<template><p /></template>\n<script>function a() { return 1 }</script>\n<script>const b = 2</script>\n');
  assert.equal(single.astMode, "wasm");
  assert.deepEqual(single.symbols.map((s) => [s.qualifiedName, s.kind, s.startLine, s.endLine, s.signature]), [["a", "function", 2, 2, "function a()"], ["b", "constant", 3, 3, "const b"]]);
  const empty = await ast.extractSymbols("Empty.vue", "<template><p /></template>\n<script></script>\n<script setup>\n</script>\n<style></style>\n");
  assert.equal(empty.astMode, "wasm");
  assert.deepEqual(empty.symbols, []);
  const jsx = await ast.extractSymbols("Jsx.vue", '<script lang="tsx">\nexport const App = () => <div />;\n</script>\n');
  assert.equal(jsx.astMode, "wasm");
  assert.deepEqual(jsx.symbols.map((s) => [s.qualifiedName, s.kind, s.startLine]), [["App", "function", 2]]);

  // ---- Svelte：<script lang="ts"> 子解析；模板 HTML 注释为噪声，插值命中保留 ----
  const svelte = await ast.extractSymbols("src/App.svelte", SVELTE_SFC);
  assert.equal(svelte.astMode, "wasm", svelte.detail);
  assert.deepEqual(
    svelte.symbols.map((s) => [s.qualifiedName, s.kind, s.startLine, s.endLine, s.signature, s.exported]),
    [["LIMIT", "constant", 2, 2, "export const LIMIT", true], ["find", "function", 3, 6, "export function find(id: string): string", true]],
  );
  const svelteRefs = await ast.filterReferencesWithAst("src/App.svelte", SVELTE_SFC, "find", [3, 4, 9, 10]);
  assert.equal(svelteRefs.filteredOutCount, 2, "第 4 行 // 注释与第 9 行 HTML 注释剔除");
  assert.deepEqual(svelteRefs.matches.map((m) => [m.line, m.enclosingSymbol ?? ""]), [[3, "find"], [10, ""]]);
  const svelteHunks = await ast.expandHunksToAstRanges("src/App.svelte", SVELTE_SFC, [{ oldStart: 5, oldLines: 1, newStart: 5, newLines: 1 }]);
  assert.deepEqual(svelteHunks.ranges.map((r) => [r.startLine, r.endLine, r.enclosingSymbol]), [[3, 6, "find"]]);
  const svelteTemplate = await ast.expandHunksToAstRanges("src/App.svelte", SVELTE_SFC, [{ oldStart: 10, oldLines: 1, newStart: 10, newLines: 1 }]);
  assert.deepEqual(svelteTemplate.ranges.map((r) => [r.startLine, r.endLine]), [[10, 10]]);
  const svelteChanged = await ast.analyzeChangedSymbols("src/App.svelte", SVELTE_SFC, SVELTE_SFC.replace("return id;", "return `${id}`;"), [5]);
  assert.deepEqual(svelteChanged.changedSymbols.map((s) => [s.qualifiedName, s.change, s.signatureChanged]), [["find", "modified", false]]);

  // ---- Astro：frontmatter（默认 TypeScript）与 <script>（默认 JavaScript）均子解析并回映 ----
  const astro = await ast.extractSymbols("src/pages/index.astro", ASTRO_SFC);
  assert.equal(astro.astMode, "wasm", astro.detail);
  assert.deepEqual(
    astro.symbols.map((s) => [s.qualifiedName, s.kind, s.startLine, s.endLine, s.signature, s.exported]),
    [
      ["MAX_RETRIES", "constant", 4, 4, "export const MAX_RETRIES", true],
      ["find", "function", 6, 9, "export function find(id: string): string", true],
      ["count", "constant", 18, 18, "const count", false],
      ["increment", "function", 19, 21, "function increment(): void", false],
    ],
  );
  const astroRefs = await ast.filterReferencesWithAst("src/pages/index.astro", ASTRO_SFC, "find", [6, 7, 13, 14]);
  assert.equal(astroRefs.filteredOutCount, 2, "第 7 行 // 注释与第 13 行 HTML 注释剔除");
  assert.deepEqual(astroRefs.matches.map((m) => [m.line, m.enclosingSymbol ?? ""]), [[6, "find"], [14, ""]]);
  const astroHunks = await ast.expandHunksToAstRanges("src/pages/index.astro", ASTRO_SFC, [{ oldStart: 20, oldLines: 1, newStart: 20, newLines: 1 }]);
  assert.deepEqual(astroHunks.ranges.map((r) => [r.startLine, r.endLine, r.enclosingSymbol]), [[19, 21, "increment"]]);

  // SFC 子解析不泄漏到全局状态，也不影响普通 TS 文件
  assert.deepEqual(await ast.getAstRuntimeStatus(), { astMode: "wasm" });
  const plain = await ast.extractSymbols("plain.ts", "export function find(id: string): string {\n  return id;\n}\n");
  assert.deepEqual(plain.symbols.map((s) => [s.qualifiedName, s.startLine, s.endLine]), [["find", 1, 3]]);
});
