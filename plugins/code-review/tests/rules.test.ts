// Task 6：四层规则解析引擎与 RuleGroup 聚类
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, test } from "node:test";

import type { RuleGroup } from "../src/types.ts";
import { expandBraceGlob, matchRuleGlob, resolveRulesForFiles, MAX_BRACE_EXPANSIONS } from "../src/rules.ts";

const tempDirs: string[] = [];
function makeRepo(extra: string[] = []): string {
  const dir = mkdtempSync(join(tmpdir(), "cr-rules-"));
  tempDirs.push(dir);
  for (const sub of extra) mkdirSync(join(dir, sub), { recursive: true });
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function groupFor(result: { ruleGroups: RuleGroup[]; fileToRuleGroupId: Record<string, string> }, file: string): RuleGroup {
  const id = result.fileToRuleGroupId[file];
  assert.ok(id, `${file} 应已绑定规则组`);
  return result.ruleGroups.find((g) => g.id === id)!;
}

test("expandBraceGlob / matchRuleGlob：大小写不敏感 + brace 展开 + 声明顺序", () => {
  assert.deepEqual(expandBraceGlob("**/*{mapper,dao}*.xml"), ["**/*mapper*.xml", "**/*dao*.xml"]);
  assert.deepEqual(expandBraceGlob("**/{BUILD,WORKSPACE}"), ["**/BUILD", "**/WORKSPACE"]);
  assert.deepEqual(expandBraceGlob("plain/*.ts"), ["plain/*.ts"]);

  assert.equal(matchRuleGlob("**/*{mapper,dao}*.xml", "src/main/resources/UserMapper.xml"), true);
  assert.equal(matchRuleGlob("**/*{mapper,dao}*.xml", "app/DaoFoo.XML"), true);
  assert.equal(matchRuleGlob("**/*{mapper,dao}*.xml", "app/DAO/foo.xml"), false, "目录名命中不算，* 不跨目录");
  assert.equal(matchRuleGlob("**/*{mapper,dao}*.xml", "app/foo.xml"), false);
  assert.equal(matchRuleGlob("**/{BUILD,WORKSPACE}", "pkg/BUILD"), true);
  assert.equal(matchRuleGlob("**/{BUILD,WORKSPACE}", "WORKSPACE"), true);
  assert.equal(matchRuleGlob("**/{BUILD,WORKSPACE}", "pkg/build.gradle"), false);
  assert.equal(matchRuleGlob(".github/**/*.{yaml,yml}", ".github/workflows/ci.YML"), true);
  assert.equal(matchRuleGlob(".github/**/*.{yaml,yml}", "docs/.github/x.yaml"), false);
  assert.equal(matchRuleGlob("**/*.R", "analysis/FOO.r"), true);
  assert.equal(matchRuleGlob("**/*.R", "analysis/foo.Rmd"), false);
  // `*` 不跨目录
  assert.equal(matchRuleGlob("*.ts", "src/a.ts"), false);
  assert.equal(matchRuleGlob("src/*.ts", "src/a.ts"), true);
  // `**` 可匹配零层
  assert.equal(matchRuleGlob("**/*.json", "package.json"), true);

  const repo = makeRepo();
  const result = resolveRulesForFiles(
    [
      { repo, path: "package.json" },
      { repo, path: "tsconfig.json" },
      { repo, path: "src/UserMapper.xml" },
      { repo, path: "pkg/BUILD" },
      { repo, path: ".github/workflows/ci.yml" },
      { repo, path: "docs/plot.r" },
      { repo, path: "unknown.xyz" },
    ],
    { repoPath: repo },
  );
  assert.equal(groupFor(result, "package.json").ruleFile, "package_json.md");
  assert.equal(groupFor(result, "tsconfig.json").ruleFile, "json.md");
  assert.equal(groupFor(result, "src/UserMapper.xml").ruleFile, "mapper_dao_xml.md");
  assert.equal(groupFor(result, "pkg/BUILD").ruleFile, "starlark.md");
  assert.equal(groupFor(result, ".github/workflows/ci.yml").ruleFile, "github_workflows.md");
  assert.equal(groupFor(result, "docs/plot.r").ruleFile, "r.md");
  assert.equal(groupFor(result, "unknown.xyz").ruleFile, "default.md");
  for (const g of result.ruleGroups) assert.equal(g.source, "system");
  assert.deepEqual(result.warnings, []);
});

test("system 层 + sniffer 装饰（.m/.h），跳过 deleted", () => {
  const repo = makeRepo();
  const result = resolveRulesForFiles(
    [
      { repo, path: "ios/Foo.m", contentHead: "#import <Foundation/Foundation.h>\n@interface Foo : NSObject\n@end\n" },
      { repo, path: "matlab/f.m", contentHead: "function y = f(x)\n  y = x + 1;\nend\n" },
      { repo, path: "ios/Bar.h", contentHead: "@protocol Bar\n@end\n" },
      { repo, path: "cpp/a.h", contentHead: "namespace a {\nstruct S {};\n}\n" },
      { repo, path: "c/b.h", contentHead: "int f(void);\n" },
      { repo, path: "ios/Gone.m", status: "deleted", contentHead: "@interface Gone : NSObject\n@end\n" },
      { repo, path: "plain/c.m" },
    ],
    { repoPath: repo },
  );
  assert.equal(groupFor(result, "ios/Foo.m").ruleFile, "objc.md");
  assert.equal(groupFor(result, "matlab/f.m").ruleFile, "matlab.md");
  assert.equal(groupFor(result, "ios/Bar.h").ruleFile, "objc.md");
  assert.equal(groupFor(result, "cpp/a.h").ruleFile, "cpp.md");
  assert.equal(groupFor(result, "c/b.h").ruleFile, "c.md");
  assert.equal(result.fileToRuleGroupId["ios/Gone.m"], undefined);
  assert.equal(groupFor(result, "plain/c.m").ruleFile, "matlab.md");
});

test("四层优先级 custom > project > global > system，并兼容 merge_system_rule / mergeSystemRule", () => {
  const repo = makeRepo([".code-review"]);
  writeFileSync(
    join(repo, ".code-review", "rules.json"),
    JSON.stringify({
      rules: [
        { pattern: "**/*.m", rule: "PROJECT-M-RULE" },
        { pattern: "**/*.java", rule: "PROJECT-JAVA-RULE", merge_system_rule: true },
      ],
    }),
  );
  const customPath = join(repo, "my-rules.json");
  writeFileSync(
    join(customPath),
    JSON.stringify({
      rules: [
        { pattern: "**/*.m", rule: "CUSTOM-M-RULE" },
        { pattern: "**/*.py", rule: "CUSTOM-PY-RULE", mergeSystemRule: true },
      ],
    }),
  );
  const globalPath = join(repo, "global-rules.json");
  writeFileSync(join(globalPath), JSON.stringify({ rule: "GLOBAL-ALL-RULE" }));

  const files = [
    { repo, path: "a.m" },
    { repo, path: "b.java" },
    { repo, path: "c.py" },
    { repo, path: "d.ts" },
  ];

  // project > system
  let result = resolveRulesForFiles(files, { repoPath: repo });
  const m = groupFor(result, "a.m");
  assert.equal(m.source, "project");
  assert.ok(m.text === "PROJECT-M-RULE");
  assert.equal(m.pattern, "**/*.m");

  // global > system
  result = resolveRulesForFiles(files, { repoPath: repo, globalRuleConfigPath: globalPath });
  assert.equal(groupFor(result, "d.ts").source, "global");
  assert.equal(groupFor(result, "d.ts").text, "GLOBAL-ALL-RULE");

  // custom > project > global
  result = resolveRulesForFiles(files, { repoPath: repo, ruleConfigPath: customPath, globalRuleConfigPath: globalPath });
  assert.equal(groupFor(result, "a.m").text, "CUSTOM-M-RULE");
  assert.equal(groupFor(result, "a.m").source, "custom");
  assert.ok(groupFor(result, "b.java").text.startsWith("PROJECT-JAVA-RULE"));
  assert.equal(groupFor(result, "b.java").source, "project");
  assert.equal(groupFor(result, "d.ts").text, "GLOBAL-ALL-RULE");

  // merge：system 文本拼入用户文本，保留用户 source/pattern
  const py = groupFor(result, "c.py");
  assert.equal(py.source, "custom");
  assert.equal(py.pattern, "**/*.py");
  assert.ok(py.text.startsWith("CUSTOM-PY-RULE"), "用户文本在前");
  assert.ok(py.text.length > "CUSTOM-PY-RULE".length, "应合并 system 规则文本");
  assert.equal(groupFor(result, "d.ts").source, "global");
  result = resolveRulesForFiles(files, { repoPath: repo, ruleConfigPath: customPath, globalRuleConfigPath: globalPath });
  const java = groupFor(result, "b.java");
  assert.equal(java.source, "project");
  assert.equal(java.pattern, "**/*.java");
  assert.ok(java.text.startsWith("PROJECT-JAVA-RULE"));
  assert.ok(java.text.length > "PROJECT-JAVA-RULE".length);
});

test("project 回退 .opencodereview/rule.json（pattern → text 映射形式）", () => {
  const repo = makeRepo([".opencodereview"]);
  writeFileSync(join(repo, ".opencodereview", "rule.json"), JSON.stringify({ path_rule_map: { "**/*.go": "FALLBACK-GO" } }));
  const result = resolveRulesForFiles([{ repo, path: "x.go" }], { repoPath: repo });
  assert.equal(groupFor(result, "x.go").text, "FALLBACK-GO");
  assert.equal(groupFor(result, "x.go").source, "project");
});

test("安全边界：ruleConfigPath 越界 / 软链逃逸 / 非 .json 一律拒绝，不泄露内容", () => {
  const repo = makeRepo();
  const related = makeRepo();
  const outside = makeRepo();
  const secret = join(outside, "models.json");
  writeFileSync(secret, JSON.stringify({ rule: "TOP-SECRET-KEY" }));

  assert.throws(
    () => resolveRulesForFiles([{ repo, path: "a.ts" }], { repoPath: repo, ruleConfigPath: secret }),
    (err: Error) => /越界|安全|不在允许范围/.test(err.message) && !err.message.includes("TOP-SECRET-KEY"),
  );
  assert.throws(
    () => resolveRulesForFiles([{ repo, path: "a.ts" }], { repoPath: repo, ruleConfigPath: secret, relatedRepos: [] }),
    /越界/,
  );
  // relatedRepos 内允许
  const ok = resolveRulesForFiles([{ repo, path: "a.ts" }], { repoPath: repo, ruleConfigPath: secret, relatedRepos: [outside] });
  assert.equal(groupFor(ok, "a.ts").text, "TOP-SECRET-KEY");

  // 软链逃逸：仓内软链指向仓外
  symlinkSync(secret, join(repo, "escape.json"));
  assert.throws(
    () => resolveRulesForFiles([{ repo, path: "a.ts" }], { repoPath: repo, ruleConfigPath: join(repo, "escape.json") }),
    (err: Error) => /越界/.test(err.message) && !err.message.includes("TOP-SECRET-KEY"),
  );

  // 非 .json
  const txt = join(repo, "rules.txt");
  writeFileSync(txt, "{}");
  assert.throws(() => resolveRulesForFiles([{ repo, path: "a.ts" }], { repoPath: repo, ruleConfigPath: txt }), /\.json/);
  assert.throws(() => resolveRulesForFiles([{ repo, path: "a.ts" }], { repoPath: repo, ruleConfigPath: join(related, "missing.json") }), /不存在|无法访问/);
});

test("畸形 project/global JSON 记 warnings 不崩溃；用户文本剥离 ANSI/控制字符；单层封顶 maxLayerChars", () => {
  const repo = makeRepo([".code-review"]);
  writeFileSync(join(repo, ".code-review", "rules.json"), "{ not json !!!");
  const result = resolveRulesForFiles([{ repo, path: "a.ts" }], { repoPath: repo });
  assert.equal(result.warnings.length, 1);
  assert.ok(/rules\.json/.test(result.warnings[0]));
  assert.equal(groupFor(result, "a.ts").source, "system");

  const repo2 = makeRepo([".code-review"]);
  const ansi = "\u001b[31mRED\u001b[0m \u0007 done";
  writeFileSync(
    join(repo2, ".code-review", "rules.json"),
    JSON.stringify({ rules: [{ pattern: "**/*.ts", rule: `CLEAN${ansi}` }] }),
  );
  const clean = resolveRulesForFiles([{ repo, path: "a.ts" }], { repoPath: repo2 });
  assert.equal(groupFor(clean, "a.ts").text, "CLEANRED  done");

  const big = "x".repeat(20000);
  writeFileSync(join(repo2, ".code-review", "rules.json"), JSON.stringify({ rule: big }));
  const capped = resolveRulesForFiles([{ repo, path: "a.ts" }], { repoPath: repo2 });
  assert.equal(groupFor(capped, "a.ts").text.length, 16000);
  const capped2 = resolveRulesForFiles([{ repo, path: "a.ts" }], { repoPath: repo2, maxLayerChars: 100 });
  assert.equal(groupFor(capped2, "a.ts").text.length, 100);

  const repo3 = makeRepo();
  writeFileSync(join(repo3, "g.json"), "{ bad global");
  const gw = resolveRulesForFiles([{ repo, path: "a.ts" }], { repoPath: repo, globalRuleConfigPath: join(repo3, "g.json") });
  assert.ok(gw.warnings.some((w) => /g\.json/.test(w)));
  assert.equal(groupFor(gw, "a.ts").source, "system");
});

test("聚类：同规则文件聚合、files 封顶 maxFilesPerGroup、确定性 id 与排序", () => {
  const repo = makeRepo([".code-review"]);
  writeFileSync(
    join(repo, ".code-review", "rules.json"),
    JSON.stringify({ rules: [{ pattern: "**/*.ts", rule: "TS" }, { pattern: "**/*.py", rule: "PY" }] }),
  );
  const files = Array.from({ length: 60 }, (_, i) => ({ repo, path: `src/f${String(i).padStart(3, "0")}.ts` }));
  files.push({ repo, path: "one.py" }, { repo, path: "readme.md" });

  const result = resolveRulesForFiles(files, { repoPath: repo });
  assert.equal(result.ruleGroups.length, 3);
  const [ts, py, md] = result.ruleGroups;
  assert.equal(ts.fileCount, 60);
  assert.equal(ts.files.length, 50);
  assert.equal(ts.files[0], "src/f000.ts");
  assert.equal(ts.charCount, 2);
  assert.equal(py.fileCount, 1);
  assert.equal(md.fileCount, 1);
  // 同 fileCount 时：sourcePriority ASC（project < system）→ pattern ASC
  assert.ok(result.ruleGroups.map((g) => g.id).join(",") === "rule-1,rule-2,rule-3");
  assert.ok(py.source === "project" && md.source === "system");
  assert.equal(result.fileToRuleGroupId["readme.md"], "rule-3");
  // 确定性
  const again = resolveRulesForFiles(files.slice().reverse(), { repoPath: repo });
  assert.deepEqual(again.ruleGroups, result.ruleGroups);
  assert.deepEqual(again.fileToRuleGroupId, result.fileToRuleGroupId);

  const small = resolveRulesForFiles(files, { repoPath: repo, maxFilesPerGroup: 5 });
  assert.equal(small.ruleGroups[0].files.length, 5);
  assert.equal(small.ruleGroups[0].fileCount, 60);
  assert.ok(small.ruleGroups[0].id);
});

test("expandBraceGlob：串联/嵌套花括号展开受 MAX_BRACE_EXPANSIONS 硬上限约束，不会指数爆炸", () => {
  assert.equal(MAX_BRACE_EXPANSIONS, 64);
  assert.deepEqual(expandBraceGlob("src.{a,b{c,d}}"), ["src.a", "src.bc", "src.bd"]);
  // 2^14 = 16384 种组合，只保留前 64 个且迅速返回
  const t0 = Date.now();
  const exploded = expandBraceGlob("{a,b}".repeat(14));
  assert.ok(Date.now() - t0 < 2000, "展开应被硬上限及时截停");
  assert.equal(exploded.length, MAX_BRACE_EXPANSIONS);
  assert.equal(new Set(exploded).size, MAX_BRACE_EXPANSIONS);
  assert.ok(exploded.every((p) => /^[ab]{14}$/.test(p)));
  assert.equal(expandBraceGlob("plain/*.ts").length, 1);
});

test("安全边界：project 层候选规则文件为指向仓外的软链时拒绝读取并记 warnings", () => {
  const repo = makeRepo([".code-review", ".opencodereview"]);
  const outside = makeRepo();
  writeFileSync(join(outside, "rules.json"), JSON.stringify({ rules: [{ pattern: "**/*.ts", rule: "PWNED-OUTSIDE-PROJECT" }] }));
  symlinkSync(join(outside, "rules.json"), join(repo, ".code-review", "rules.json"));
  symlinkSync(join(outside, "rules.json"), join(repo, ".opencodereview", "rule.json"));

  const result = resolveRulesForFiles([{ repo, path: "a.ts" }], { repoPath: repo });
  assert.equal(groupFor(result, "a.ts").source, "system", "越界 project 规则不得生效");
  assert.ok(!result.ruleGroups.some((g) => g.text.includes("PWNED-OUTSIDE-PROJECT")), "不得泄露仓外规则内容");
  assert.equal(result.warnings.length, 2, JSON.stringify(result.warnings));
  for (const w of result.warnings) assert.match(w, /越界/);
  assert.ok(!result.warnings.join("\n").includes("PWNED-OUTSIDE-PROJECT"));

  // 落在 relatedRepos 内的 project 规则允许读取
  const related = makeRepo([".code-review"]);
  symlinkSync(join(outside, "rules.json"), join(related, ".code-review", "rules.json"));
  const ok = resolveRulesForFiles([{ repo: related, path: "a.ts" }], { repoPath: related, relatedRepos: [outside] });
  assert.deepEqual(ok.warnings, []);
  assert.equal(groupFor(ok, "a.ts").source, "project");
  assert.equal(groupFor(ok, "a.ts").text, "PWNED-OUTSIDE-PROJECT");
});

test("预算截断：超 maxTotalRuleChars 时按 fileCount DESC 截断最低优先组并标 truncated/originalChars", () => {
  const repo = makeRepo();
  const mk = (n: number, ext: string) => Array.from({ length: n }, (_, i) => ({ repo, path: `p${i}.${ext}` }));
  const result = resolveRulesForFiles([...mk(4, "ts"), ...mk(2, "py"), ...mk(1, "java")], {
    repoPath: repo,
    // ts 全量保留，py 截到剩余预算，java 预算耗尽后截为空
    maxTotalRuleChars: 5000,
  });
  const docChars = (n: string) => readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "rules", "rule_docs", n), "utf8").length;
  const tsChars = docChars("ts_js_tsx_jsx.md");
  const pyChars = docChars("python.md");
  const javaChars = docChars("java.md");
  assert.ok(tsChars < 5000 && tsChars + pyChars > 5000);
  assert.equal(result.ruleGroups.length, 3);
  const [ts, py, java] = result.ruleGroups;
  assert.ok(ts.fileCount >= py.fileCount && py.fileCount >= java.fileCount);
  // 高优先组不截断，低优先组截断并记录原始字符数
  assert.ok(!ts.truncated, "最高优先组不应截断");
  assert.equal(ts.originalChars, undefined);
  assert.equal(py.truncated, true);
  assert.equal(py.originalChars, pyChars);
  assert.equal(py.text.length, 5000 - tsChars);
  assert.equal(java.truncated, true);
  assert.equal(java.originalChars, javaChars);
  assert.equal(java.text, "");
  const total = result.ruleGroups.reduce((s, g) => s + g.charCount, 0);
  assert.equal(total, 5000);
  for (const g of result.ruleGroups) assert.equal(g.charCount, g.text.length);
  // 默认预算 16000 时大规则库也会被截断
  const many = resolveRulesForFiles([...mk(3, "ts"), ...mk(1, "go"), ...mk(1, "rs"), ...mk(1, "kt")], { repoPath: repo });
  assert.ok(many.ruleGroups.reduce((s, g) => s + g.charCount, 0) <= 16000);
  assert.ok(many.ruleGroups.some((g) => g.truncated));
  assert.ok(many.ruleGroups[0].fileCount === 3 && !many.ruleGroups[0].truncated);
});

test("预算截断顺序：sourcePriority ASC 优先保留用户规则（custom > project > global > system），显示顺序不变", () => {
  const repo = makeRepo([".code-review"]);
  const customPath = join(repo, "custom.json");
  const customText = "C".repeat(4900);
  writeFileSync(customPath, JSON.stringify({ rules: [{ pattern: "**/*.java", rule: customText }] }));
  writeFileSync(join(repo, ".code-review", "rules.json"), JSON.stringify({ rules: [{ pattern: "**/*.py", rule: "P".repeat(3000) }] }));
  const mk = (n: number, ext: string) => Array.from({ length: n }, (_, i) => ({ repo, path: `p${i}.${ext}` }));
  const result = resolveRulesForFiles([...mk(4, "ts"), ...mk(1, "py"), ...mk(1, "java")], {
    repoPath: repo,
    ruleConfigPath: customPath,
    maxTotalRuleChars: 4900 + 3000 + 100,
  });
  const by = (ext: string) => groupFor(result, `p0.${ext}`);
  // custom 全量保留，project 全量保留，system(ts) 只拿到剩余 100 字符
  assert.equal(by("java").source, "custom");
  assert.equal(by("java").truncated, undefined);
  assert.equal(by("java").text, customText);
  assert.equal(by("py").source, "project");
  assert.equal(by("py").truncated, undefined);
  assert.equal(by("py").text.length, 3000);
  assert.equal(by("ts").truncated, true);
  assert.equal(by("ts").text.length, 100);
  assert.equal(result.ruleGroups.reduce((s, g) => s + g.charCount, 0), 8000);
  // 显示顺序仍为 fileCount DESC：ts 组排首位
  assert.equal(result.ruleGroups[0].id, by("ts").id);
  assert.equal(result.ruleGroups[0].fileCount, 4);
  for (const g of result.ruleGroups) assert.equal(g.charCount, g.text.length);
});
