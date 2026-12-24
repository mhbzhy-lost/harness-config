// Task 2：内容嗅探器与 .m/.h 歧义后缀消歧
import assert from "node:assert/strict";
import { test } from "node:test";

import { detectLanguage } from "../src/ast.ts";
import { isAmbiguousExtension, sniffLanguageFromContent } from "../src/sniffer.ts";

test("sniffer: .m 带 UTF-8 BOM 与空行仍判为 objc", () => {
  const content = "\uFEFF\n\n#import <Foundation/Foundation.h>\n\n@interface Foo : NSObject\n@end\n";
  assert.equal(sniffLanguageFromContent("Foo.m", content), "objc");
});

test("sniffer: .m ObjC 先验保护（typedef NS_ENUM / static NSString *const / __attribute__）", () => {
  assert.equal(sniffLanguageFromContent("A.m", "typedef NS_ENUM(NSInteger, Foo) {\n  FooA,\n  FooB,\n};\n"), "objc");
  assert.equal(sniffLanguageFromContent("B.m", 'static NSString *const kKey = @"a";\n'), "objc");
  assert.equal(sniffLanguageFromContent("C.m", "__attribute__((unused)) static void helper(void) {}\n"), "objc");
  assert.equal(sniffLanguageFromContent("D.m", "// 注释\n% 这不是 MATLAB\nstatic NSString *const k = @\"b\";\n"), "objc");
});

test("sniffer: .m MATLAB 与 Octave 特征判为 matlab", () => {
  assert.equal(sniffLanguageFromContent("foo.m", "function y = foo(x)\n  y = x + 1;\nend\n"), "matlab");
  assert.equal(sniffLanguageFromContent("bar.m", "% MATLAB comment\nx = 1;\n"), "matlab");
  assert.equal(sniffLanguageFromContent("baz.m", "# Octave comment\nx = 1;\n"), "matlab");
  assert.equal(sniffLanguageFromContent("qux.m", "\nif x\n  y = 1;\nend\n"), "matlab");
  assert.equal(sniffLanguageFromContent("empty.m", ""), "matlab");
  assert.equal(sniffLanguageFromContent("Fallback.m", "int main(void) { return 0; }\n"), "objc");
});

test("sniffer: MATLAB 双引号字符串不误判 objc；ObjC 字符串字面量须带前导 @", () => {
  assert.equal(sniffLanguageFromContent("hello.m", 'function out = hello()\n  name = "world";\n  out = name;\nend\n'), "matlab");
  assert.equal(sniffLanguageFromContent("args.m", 'function greet(greeting)\n  fprintf("%s hi there" , greeting);\nend\n'), "matlab");
  assert.equal(sniffLanguageFromContent("cell.m", 'function c = cell()\n  c = {"a", "b"};\nend\n'), "matlab");
  assert.equal(sniffLanguageFromContent("Dict.m", 'NSString *k = @"a";\n[d setObject:v forKey:k];\n'), "objc");
});

test("sniffer: .h ObjC 标记判为 objc", () => {
  assert.equal(sniffLanguageFromContent("A.h", "@interface Foo : NSObject\n@end\n"), "objc");
  assert.equal(sniffLanguageFromContent("B.h", "@protocol P\n@end\n"), "objc");
  assert.equal(sniffLanguageFromContent("C.h", "#import <UIKit/UIKit.h>\n"), "objc");
  assert.equal(sniffLanguageFromContent("D.h", "NS_ASSUME_NONNULL_BEGIN\n@interface Foo : NSObject\n@end\nNS_ASSUME_NONNULL_END\n"), "objc");
});

test("sniffer: .h C++ 标记判为 cpp", () => {
  assert.equal(sniffLanguageFromContent("A.h", "namespace foo { struct S {}; }\n"), "cpp");
  assert.equal(sniffLanguageFromContent("B.h", "template <typename T>\nT identity(T v) { return v; }\n"), "cpp");
  assert.equal(sniffLanguageFromContent("C.h", "class Widget {\npublic:\n  void draw();\n};\n"), "cpp");
  assert.equal(sniffLanguageFromContent("D.h", "#include <string>\nstd::string name();\n"), "cpp");
});

test("sniffer: .h 纯 C 判为 c", () => {
  assert.equal(sniffLanguageFromContent("point.h", "struct point { int x; };\n"), "c");
  assert.equal(sniffLanguageFromContent("util.h", "#ifndef UTIL_H\n#define UTIL_H\nint util(int a);\n#endif\n"), "c");
});

test("sniffer: 非歧义后缀与扩展名判定", () => {
  assert.equal(sniffLanguageFromContent("a.ts", "class A {}"), null);
  assert.equal(sniffLanguageFromContent("a.java", "class A {}"), null);
  assert.equal(isAmbiguousExtension("a.m"), true);
  assert.equal(isAmbiguousExtension("a.M"), true);
  assert.equal(isAmbiguousExtension("dir/b.H"), true);
  assert.equal(isAmbiguousExtension("a.mm"), false);
  assert.equal(isAmbiguousExtension("a.ts"), false);
});

test("ast: detectLanguage 接入嗅探", () => {
  assert.equal(detectLanguage("Foo.h", "@interface Foo : NSObject\n@end"), "objc");
  assert.equal(detectLanguage("Vec.h", "namespace v { class A {}; }"), "cpp");
  assert.equal(detectLanguage("point.h", "struct point { int x; };"), "c");
  assert.equal(detectLanguage("Algo.m", "function y = f(x)\n  y = x;\nend"), null);
  assert.equal(detectLanguage("Foo.m", "#import <Foundation/Foundation.h>\n"), "objc");
  // 无 contentHead 保持遗留行为
  assert.equal(detectLanguage("Foo.m"), "objc");
  assert.equal(detectLanguage("Foo.h"), "c");
  assert.equal(detectLanguage("a.ts"), "typescript");
  assert.equal(detectLanguage("a.unknownext"), null);
});
