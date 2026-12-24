// Task 1：核心类型扩展与自检回归（纯类型剥离运行，无外部依赖）
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  AFFINITY_REASONS,
  type AffinityReason,
  EXCLUDE_REASONS,
  type ExcludeReason,
  type ExcludedFileEntry,
  MAX_EXISTING_CODE_CHARS,
  MAX_SNAPSHOT_BYTES,
  MAX_SUGGESTION_CODE_CHARS,
  type RelocationMeta,
  type ReviewFileGroup,
  RULE_SOURCES,
  type RuleGroup,
  type RuleSource,
  runTypesSelfCheck,
} from "../src/types.ts";

test("runTypesSelfCheck 完整通过", () => {
  assert.doesNotThrow(() => runTypesSelfCheck());
  assert.equal(runTypesSelfCheck(), undefined);
});

test("快照与代码片段长度上限常量精确值", () => {
  assert.equal(MAX_SNAPSHOT_BYTES, 8 * 1024 * 1024);
  assert.equal(MAX_SNAPSHOT_BYTES, 8_388_608);
  assert.equal(MAX_EXISTING_CODE_CHARS, 2000);
  assert.equal(MAX_SUGGESTION_CODE_CHARS, 4000);
  assert.equal(MAX_SUGGESTION_CODE_CHARS, 2 * MAX_EXISTING_CODE_CHARS);
});

test("RULE_SOURCES 顺序为 custom > project > global > system", () => {
  assert.deepEqual(RULE_SOURCES, ["custom", "project", "global", "system"]);
  assert.equal(new Set(RULE_SOURCES).size, 4);
  // 索引即优先级：数值越小优先级越高
  assert.deepEqual(RULE_SOURCES.map((_, index) => index), [0, 1, 2, 3]);
});

test("EXCLUDE_REASONS 为封闭词表且顺序固定", () => {
  assert.deepEqual(EXCLUDE_REASONS, [
    "user_exclude",
    "default_path",
    "provider_directory",
    "secret_exclude",
    "binary",
    "too_large",
    "snapshot_size_limit",
  ]);
  assert.equal(new Set(EXCLUDE_REASONS).size, 7);
  // diff 与 audit 双模式强制项必须在词表内
  for (const reason of ["secret_exclude", "provider_directory"]) assert.ok(EXCLUDE_REASONS.includes(reason as never), reason);
});

test("AFFINITY_REASONS 为封闭词表且顺序固定", () => {
  assert.deepEqual(AFFINITY_REASONS, ["header_source", "test_source", "i18n_variant", "shared_symbol", "same_directory"]);
  assert.equal(new Set(AFFINITY_REASONS).size, 5);
});

test("新增接口可在可选字段缺省时构造，且联合类型取值与词表一致", () => {
  const source: RuleSource = RULE_SOURCES[0];
  const excludeReason: ExcludeReason = EXCLUDE_REASONS[3];
  const affinityReason: AffinityReason = AFFINITY_REASONS[4];
  assert.deepEqual([source, excludeReason, affinityReason], ["custom", "secret_exclude", "same_directory"]);

  const relocation: RelocationMeta = { originalLine: 10, resolvedLine: 12, strategy: "window" };
  const relocationFull: RelocationMeta = { originalLine: 1, resolvedLine: 2, resolvedEndLine: 4, strategy: "file_unique" };
  const group: RuleGroup = {
    id: "g1",
    source,
    pattern: "**/*.m",
    ruleFile: "rule_docs/matlab.md",
    text: "rule",
    files: ["a.m"],
    fileCount: 1,
    charCount: 4,
    truncated: true,
    originalChars: 40,
  };
  const excluded: ExcludedFileEntry = { repo: "/r", path: ".env", reason: excludeReason };
  const reviewGroup: ReviewFileGroup = {
    groupId: "grp-1",
    files: ["a.m", "b.m"],
    sliceIds: ["s1", "s2"],
    estimatedTokens: 120,
    affinityReasons: [affinityReason],
  };

  assert.deepEqual(relocation, { originalLine: 10, resolvedLine: 12, strategy: "window" });
  assert.equal(relocationFull.resolvedEndLine, 4);
  assert.deepEqual([group.fileCount, group.files.length, group.truncated, group.originalChars], [1, 1, true, 40]);
  assert.equal(Object.keys(group).length, 10);
  assert.deepEqual(Object.keys(excluded).sort(), ["path", "reason", "repo"]);
  assert.deepEqual(Object.keys(reviewGroup).sort(), ["affinityReasons", "estimatedTokens", "files", "groupId", "sliceIds"]);
  for (const strategy of [relocation.strategy, relocationFull.strategy]) {
    assert.ok(strategy === "window" || strategy === "file_unique");
  }
});
