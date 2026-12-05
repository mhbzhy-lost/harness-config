import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
    ["scripts/deploy.sh", "bash"], // 仍识别为 bash；运行时按不兼容语法降级，见第 8 节
    ["scripts/deploy.bash", "bash"],
    ["scripts/deploy.zsh", "bash"],
    ["lib/app.dart", "dart"],
    ["lib/App.scala", "scala"],
    // 不支持的语言一律 null
    ["api/foo.idl", null],
    ["config/app.yaml", null],
    ["config/app.yml", null],
    ["README.md", null],
    ["Makefile", null],
    ["src/noext", null],
  ];
  for (const [file, expected] of cases) {
    assert.equal(ast.detectLanguage(file), expected, `detectLanguage(${file})`);
  }
  // 大小写不敏感；目录中的点号不干扰
  assert.equal(ast.detectLanguage("/a.b/Service.M"), "objc");
  assert.equal(ast.detectLanguage("x.TS"), "typescript");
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
      assert.ok(!/^\s*import\s[^;]*tree-sitter-wasms/m.test(source), "ast.ts 不得静态 import tree-sitter-wasms");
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

    // 3) 锁定的 tree-sitter-wasms@0.1.13 中 dart 文法 ABI(15) 高于 web-tree-sitter@0.24.2 支持范围(13-14)，
    //    .dart 可识别但无法加载 → load_error（升级锁版依赖时需同步复核本断言）
    const dart = await ast.extractSymbols("app.dart", "class A {}\n");
    assert.equal(dart.astMode, "fallback");
    assert.equal(dart.fallbackReason, "load_error");
    assert.ok(dart.setupHint?.includes("--force"));

    // 4) load_error 不污染默认缓存：随后不注入 loader 的调用仍然走 wasm
    const healthy = await ast.expandHunksToAstRanges("x.ts", tsCode, hunks);
    assert.equal(healthy.astMode, "wasm");
    assert.deepEqual(healthy.ranges.map((r) => [r.startLine, r.endLine, r.enclosingSymbol]), [[1, 3, "alpha"]]);
  });
});

// ---------------------------------------------------------------------------
// 7. Spec 3.1 其余语言的规则表冒烟（非 7 大重点语言，仅校验核心符号；bash 因运行时不兼容改由第 8 节覆盖降级行为）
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
//    b) shell 脚本因 tree-sitter-bash.wasm 与 web-tree-sitter@0.24.2 运行时不兼容，按 unsupported_language 降级而非假 load_error；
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

test("test_shell_scripts_degrade_to_unsupported_language_instead_of_fake_load_error", async () => {
  // 根因复现：tree-sitter-bash.wasm（tree-sitter-wasms@0.1.13）在 web-tree-sitter@0.24.2 下解析 `[[ "$X" == 0 ]]` 时，
  // 外部扫描器调用运行时未导出的 env 符号（isalpha / __assert_fail），惰性桩抛 `resolved is not a function`。
  // 该断言开始通过即说明锁版运行时已修复，可同步解除 RUNTIME_INCOMPATIBLE_LANGUAGES 中的 bash 条目。
  const runtime = await ast.loadDefaultWasmRuntime();
  const RealParser = runtime.Parser;
  const bashGrammar = new Uint8Array(readFileSync(join(runtime.wasmsDir, "tree-sitter-bash.wasm")));
  const bashLanguage = await RealParser.Language.load(bashGrammar);
  const rawParser = new RealParser();
  rawParser.setLanguage(bashLanguage);
  assert.throws(() => rawParser.parse(SHELL_TRIGGER), /resolved is not a function/, "根因假设变化：需复核 bash 降级策略");
  rawParser.delete();

  // Spec 3.1 的扩展名映射保持不变：.sh/.bash/.zsh 仍识别为 bash，但运行时按不兼容语法显式降级
  for (const extension of ["sh", "bash", "zsh"]) assert.equal(ast.detectLanguage(`scripts/deploy.${extension}`), "bash");
  assert.ok(ast.RUNTIME_INCOMPATIBLE_LANGUAGES.has("bash"));
  assert.equal(ast.RUNTIME_INCOMPATIBLE_LANGUAGES.has("typescript"), false);

  for (const file of ["scripts/deploy.sh", "scripts/deploy.bash", "scripts/deploy.zsh"]) {
    const extracted = await ast.extractSymbols(file, SHELL_TRIGGER);
    assert.equal(extracted.astMode, "fallback", file);
    assert.equal(extracted.fallbackReason, "unsupported_language", `${file} 不得报假 load_error`);
    assert.equal(extracted.setupHint, undefined, `${file} 不得引导 setup.sh --force`);
    assert.match(extracted.detail ?? "", /bash/i, `${file} 应说明降级原因`);
    assert.deepEqual(extracted.symbols, []);

    const changed = await ast.analyzeChangedSymbols(file, SHELL_TRIGGER, `${SHELL_TRIGGER}echo done\n`, [4]);
    assert.equal(changed.fallbackReason, "unsupported_language", file);
    assert.equal(changed.setupHint, undefined, file);
    assert.deepEqual(changed.changedSymbols, []);

    const expanded = await ast.expandHunksToAstRanges(file, SHELL_TRIGGER, [{ oldStart: 2, oldLines: 1, newStart: 2, newLines: 1 }]);
    assert.equal(expanded.fallbackReason, "unsupported_language", file);
    assert.equal(expanded.setupHint, undefined, file);
    assert.deepEqual(expanded.ranges.map((range) => [range.startLine, range.endLine]), [[2, 2]], `${file} 退化为文本行号区间`);

    const refs = await ast.filterReferencesWithAst(file, SHELL_TRIGGER, "echo", [2]);
    assert.equal(refs.fallbackReason, "unsupported_language", file);
    assert.equal(refs.setupHint, undefined, file);
    assert.equal(refs.filteredOutCount, 0, file);
    assert.equal(refs.matches[0]?.line, 2, `${file} 降级时命中全部保留`);
  }

  // 文件级降级不影响运行时全局状态，也不影响其他语言
  assert.deepEqual(await ast.getAstRuntimeStatus(), { astMode: "wasm" });
  const healthy = await ast.extractSymbols("ok.ts", "export function ok(): void {}\n");
  assert.equal(healthy.astMode, "wasm");
});

test("test_traversal_stage_exception_is_traversal_error_without_setup_hint", async () => {
  // 第 2 行注释含 alpha：AST 可用时应被剔除，遍历异常时必须全部保留
  const tsCode = "export function alpha(a: number): number {\n  // alpha\n  return a;\n}\n";
  const hunks = [{ oldStart: 1, oldLines: 1, newStart: 2, newLines: 1 }];
  const runtime = await ast.loadDefaultWasmRuntime();
  TraversalBreakingParser.Language = runtime.Parser.Language;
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
