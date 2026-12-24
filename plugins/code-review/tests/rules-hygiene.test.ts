/**
 * 规则库卫生门禁：合规文件、钉死上游 commit、71 份清洗文档完整性与低信噪比内容禁入。
 *
 * 对应实施计划 Task 5 Step 1 的全部断言。
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const rulesDir = resolve(here, "../rules");
const docsDir = join(rulesDir, "rule_docs");

const PINNED_COMMIT = "647728e4db12ec7b74e60d0a04622d416e5c8024";
const DERIVATION_HEADER = "<!-- Derived from alibaba/open-code-review (Apache-2.0)";
const PRECISION_MARKER = "Favor precision over recall";

/** 禁入的低信噪比标题（纯风格 / 拼写 / 命名 / 格式化）。 */
const BANNED_HEADING = /^#{2,4}\s+.*(Obvious Typo|Spelling Error|Code Style|Naming Convention|Formatting)/im;
/** 禁入的 lint-only 条目（类型/声明关键字/硬编码文案强约束）。 */
const BANNED_CLAUSE =
  /Using `?any`? type is prohibited|String hardcoding is prohibited|Using `?var`? is prohibited/i;
/** 禁入的拼写检查条目（任何形式的 “spelling errors / typos” 规则）。 */
const BANNED_SPELLING_RULE = /^\s*(?:[-*]|\d+\.)\s.*\b(?:spelling errors?|obvious typos?)\b/im;

function listDocs(): string[] {
  return readdirSync(docsDir)
    .filter((name) => name.endsWith(".md"))
    .sort();
}

test("Apache-2.0 合规文件存在且 ATTRIBUTION 钉死上游 commit", () => {
  const license = readFileSync(join(rulesDir, "LICENSE-APACHE-2.0"), "utf8");
  assert.ok(license.includes("Apache License"), "LICENSE-APACHE-2.0 应包含 Apache License 文本");
  assert.ok(license.includes("Version 2.0, January 2004"), "LICENSE-APACHE-2.0 应为 2.0 版全文");
  assert.match(license, /END OF TERMS AND CONDITIONS/);

  const attribution = readFileSync(join(rulesDir, "ATTRIBUTION.md"), "utf8");
  assert.ok(attribution.includes("alibaba/open-code-review"));
  assert.ok(attribution.includes("https://github.com/alibaba/open-code-review"));
  assert.ok(attribution.includes("Apache-2.0"));
  assert.ok(attribution.includes("Copyright 2026 Alibaba"));
  assert.ok(attribution.includes(PINNED_COMMIT), "ATTRIBUTION.md 必须钉死上游 commit");
  assert.ok(attribution.includes("4(b)"), "ATTRIBUTION.md 应声明按 Apache-2.0 §4(b) 标注修改");
});

test("system_rules.json：75 glob → 70 映射 + 1 default = 71 文件，无缺失无孤儿", () => {
  const raw = readFileSync(join(rulesDir, "system_rules.json"), "utf8");
  const config = JSON.parse(raw) as { default_rule: string; path_rule_map: Record<string, string> };

  assert.equal(config.default_rule, "default.md");
  const entries = Object.entries(config.path_rule_map);
  assert.equal(entries.length, 75, "path_rule_map 必须恰好 75 条");
  assert.equal(
    Object.keys(config.path_rule_map).length,
    entries.length,
    "path_rule_map 不应含被 JSON 解析去重的重复 glob",
  );

  const mapped = new Set(entries.map(([, doc]) => doc));
  assert.equal(mapped.size, 70, "75 条 glob 必须映射到 70 份不同文档");

  const expected = new Set([...mapped, config.default_rule]);
  const docs = listDocs();
  const actual = new Set(docs);
  assert.equal(docs.length, 71, "rule_docs 必须恰好 71 份 .md");
  assert.deepEqual(docs, [...expected].sort(), "映射文档 + default 必须与目录文件完全一致");

  const missing = [...expected].filter((doc) => !actual.has(doc));
  const orphan = [...actual].filter((doc) => !expected.has(doc));
  assert.deepEqual(missing, [], "存在缺失文档");
  assert.deepEqual(orphan, [], "存在孤儿文档");

  // 键顺序须保留上游声明顺序（default_rule 在前，path_rule_map 中按 glob 声明序）。
  assert.ok(raw.indexOf('"default_rule"') < raw.indexOf('"path_rule_map"'));
  for (let i = 1; i < entries.length; i += 1) {
    assert.ok(
      raw.indexOf(JSON.stringify(entries[i - 1][0])) < raw.indexOf(JSON.stringify(entries[i][0])),
      `path_rule_map 键顺序被改写：${entries[i - 1][0]} 应先于 ${entries[i][0]}`,
    );
  }

  for (const doc of expected) {
    const path = join(docsDir, doc);
    assert.ok(statSync(path).isFile(), `${doc} 必须是常规文件`);
    assert.ok(statSync(path).size > DERIVATION_HEADER.length, `${doc} 不得为空`);
  }
});

test("全部 71 份文档：派生头 + precision 块 + 禁用标题/条目门禁", () => {
  const docs = listDocs();
  assert.equal(docs.length, 71);

  const problems: string[] = [];
  for (const doc of docs) {
    const text = readFileSync(join(docsDir, doc), "utf8");
    const label = doc.replace(/\.md$/, "");
    if (!text.startsWith(DERIVATION_HEADER)) problems.push(`${label}: 缺少派生头`);
    if (!text.startsWith(`${DERIVATION_HEADER}, cleaned for high-signal defect review -->`)) {
      problems.push(`${label}: 派生头文案不完整`);
    }
    if (!text.includes(PRECISION_MARKER)) problems.push(`${label}: 缺少 precision 引导块`);
    if (!text.includes(`> ${PRECISION_MARKER}`)) problems.push(`${label}: precision 引导块须为 blockquote`);
    const headings = text.split("\n").filter((line) => /^#{1,6}\s/.test(line) && BANNED_HEADING.test(line));
    for (const heading of headings) problems.push(`${label}: 禁用标题 ${JSON.stringify(heading)}`);
    const clauses = text.split("\n").filter((line) => BANNED_CLAUSE.test(line));
    for (const clause of clauses) problems.push(`${label}: 禁用 lint-only 条目 ${JSON.stringify(clause)}`);
    const spelling = text.split("\n").filter((line) => BANNED_SPELLING_RULE.test(line));
    for (const line of spelling) problems.push(`${label}: 禁用拼写条目 ${JSON.stringify(line)}`);
    // 清洗后至少要有一条实质规则（标题/引导块之外的非空行）。
    const body = text
      .split("\n")
      .filter((line) => line.trim() !== "" && !line.startsWith("<!--") && !line.startsWith(">") && !/^#{1,6}\s/.test(line));
    if (body.length === 0) problems.push(`${label}: 清洗后无实质规则`);
  }

  assert.deepEqual(problems, [], `\n${problems.join("\n")}`);
});

test("抽检 objc.md：无 Obvious Typos，保留 ARC and Object Ownership", () => {
  const objc = readFileSync(join(docsDir, "objc.md"), "utf8");
  assert.ok(!/Obvious Typos/i.test(objc));
  assert.ok(objc.includes("#### ARC and Object Ownership"));
  assert.ok(objc.includes("Do not report"), "应保留反向排除约束");
});

test("抽检 arkts.md：无拼写/硬编码规则，保留 State Decorator Usage 与 Component Lifecycle", () => {
  const arkts = readFileSync(join(docsDir, "arkts.md"), "utf8");
  assert.ok(!/Obvious Typos/i.test(arkts));
  assert.ok(!/Resource Access Standards/.test(arkts));
  assert.ok(!/String hardcoding is prohibited/.test(arkts));
  assert.ok(!/Using `any` type is prohibited/.test(arkts));
  assert.ok(!/Using `var` is prohibited/.test(arkts));
  assert.ok(arkts.includes("#### State Decorator Usage"));
  assert.ok(arkts.includes("#### Component Lifecycle"));
});

test("抽检短文档（yaml/json/pom_xml/build_gradle）非空且保留核心规则", () => {
  const yaml = readFileSync(join(docsDir, "yaml.md"), "utf8");
  const json = readFileSync(join(docsDir, "json.md"), "utf8");
  const pom = readFileSync(join(docsDir, "pom_xml.md"), "utf8");
  const gradle = readFileSync(join(docsDir, "build_gradle.md"), "utf8");
  assert.ok(yaml.startsWith(DERIVATION_HEADER) && yaml.includes(PRECISION_MARKER));
  assert.ok(json.startsWith(DERIVATION_HEADER) && json.includes(PRECISION_MARKER));
  assert.ok(/duplicate/i.test(yaml), "yaml.md 应保留重复键等核心规则");
  assert.ok(/duplicate/i.test(json), "json.md 应保留重复键等核心规则");
  assert.ok(!BANNED_SPELLING_RULE.test(yaml) && !BANNED_SPELLING_RULE.test(json), "yaml/json 不应再是纯拼写规则");
  assert.ok(pom.includes("snapshot") && pom.includes("newly added line"));
  assert.ok(gradle.includes("snapshot") && gradle.includes("newly added line"));
});
