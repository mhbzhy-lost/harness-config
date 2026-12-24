// Task 4：大变更语义亲和分组（确定性 Kruskal + 封闭 AffinityReason 词表）
import assert from "node:assert/strict";
import { test } from "node:test";

import { buildSemanticGroups, type GroupableFile } from "../src/grouping.ts";
import { AFFINITY_REASONS } from "../src/types.ts";

const f = (repo: string, path: string, extra: Partial<GroupableFile> = {}): GroupableFile => ({
  key: `${repo}:${path}`,
  repo,
  path,
  sliceIds: [`${repo}:${path}#s1`],
  estimatedTokens: 1000,
  ...extra,
});

test("文件数 <= 10 时返回空数组", () => {
  const files = Array.from({ length: 10 }, (_, i) => f("r", `src/f${i}.ts`));
  assert.deepEqual(buildSemanticGroups(files), []);
  assert.deepEqual(buildSemanticGroups([]), []);
});

test("双仓 14 文件：header_source / test_source / i18n_variant / shared_symbol / same_directory 确定性分组", () => {
  const files: GroupableFile[] = [
    f("A", "App/Foo.h"),
    f("A", "App/Foo.m"),
    f("A", "src/bar.ts"),
    f("A", "src/bar.test.ts"),
    f("A", "i18n/zh.properties"),
    f("A", "i18n/en.properties"),
    f("A", "core/tokenizer.ts", { changedSymbols: ["parseToken"] }),
    f("B", "lib/reader.ts", { changedSymbols: ["parseToken", "readAll"] }),
    f("B", "Other/Foo.h"),
    f("B", "Other/Foo.m"),
    f("A", "misc/alpha.md"),
    f("A", "misc/beta.md"),
    f("A", "misc/gamma.md"),
    f("A", "lone/orphan.txt"),
  ];
  const groups = buildSemanticGroups(files);
  assert.equal(groups.length, 7);
  assert.deepEqual(groups.map((g) => g.groupId), groups.map((_, i) => `group-${i + 1}`));

  const byId = new Map(groups.map((g) => [g.groupId, g]));
  assert.deepEqual(byId.get("group-1")?.files, ["A:App/Foo.h", "A:App/Foo.m"]);
  assert.deepEqual(byId.get("group-1")?.affinityReasons, ["header_source"]);
  assert.deepEqual(byId.get("group-2")?.files, ["A:core/tokenizer.ts", "B:lib/reader.ts"]);
  assert.deepEqual(byId.get("group-2")?.affinityReasons, ["shared_symbol"]);
  assert.deepEqual(byId.get("group-3")?.files, ["A:i18n/en.properties", "A:i18n/zh.properties"]);
  assert.deepEqual(byId.get("group-3")?.affinityReasons, ["i18n_variant"]);
  assert.deepEqual(byId.get("group-4")?.files, ["A:lone/orphan.txt"]);
  assert.deepEqual(byId.get("group-4")?.affinityReasons, []);
  assert.deepEqual(byId.get("group-5")?.files, ["A:misc/alpha.md", "A:misc/beta.md", "A:misc/gamma.md"]);
  assert.deepEqual(byId.get("group-5")?.affinityReasons, ["same_directory"]);
  assert.deepEqual(byId.get("group-6")?.files, ["A:src/bar.test.ts", "A:src/bar.ts"]);
  assert.deepEqual(byId.get("group-6")?.affinityReasons, ["test_source"]);
  assert.deepEqual(byId.get("group-7")?.files, ["B:Other/Foo.h", "B:Other/Foo.m"]);
  assert.deepEqual(byId.get("group-7")?.affinityReasons, ["header_source"]);

  // 跨仓同名 Foo.h / Foo.m 不得以 header_source 配对
  for (const g of groups) {
    const repos = new Set(g.files.map((k) => k.split(":")[0]));
    if (g.affinityReasons.includes("header_source")) assert.equal(repos.size, 1, g.groupId);
  }
  // 每组 ≤ 10 文件、词表封闭、sliceIds/tokens 汇总正确
  for (const g of groups) {
    assert.ok(g.files.length <= 10, g.groupId);
    for (const r of g.affinityReasons) assert.ok((AFFINITY_REASONS as readonly string[]).includes(r), r);
    const members = files.filter((x) => g.files.includes(x.key));
    assert.deepEqual([...g.sliceIds].sort(), members.flatMap((m) => [...m.sliceIds]).sort());
    assert.equal(g.estimatedTokens, members.reduce((s, m) => s + m.estimatedTokens, 0));
  }
  // 输入的精确划分
  const all = groups.flatMap((g) => g.files).sort();
  assert.deepEqual(all, files.map((x) => x.key).sort());
  assert.equal(new Set(all).size, all.length);
  // 确定性
  assert.deepEqual(buildSemanticGroups([...files].reverse()).map((g) => g.files), groups.map((g) => g.files));
});

test("亲和原因按并查集根节点收集：小树后并入大树时 affinityReasons 不丢失", () => {
  const files: GroupableFile[] = [
    f("r", "src/aaa.ts"),
    f("r", "src/bar.test.ts"),
    f("r", "src/bar.ts"),
    ...Array.from({ length: 9 }, (_, i) => f("r", `lone/f${i}.txt`)),
  ];
  const groups = buildSemanticGroups(files);
  const g = groups.find((x) => x.files.includes("r:src/aaa.ts"));
  assert.ok(g, JSON.stringify(groups));
  assert.deepEqual(g.files, ["r:src/aaa.ts", "r:src/bar.test.ts", "r:src/bar.ts"]);
  assert.deepEqual(g.affinityReasons, ["test_source", "same_directory"]);
  assert.equal(g.estimatedTokens, 3000);
});

test("maxFilesPerGroup / maxGroupTokens 限制合并", () => {
  const files = Array.from({ length: 12 }, (_, i) => f("r", `src/f${i}.ts`));
  const groups = buildSemanticGroups(files, { maxFilesPerGroup: 4 });
  assert.equal(groups.length, 3);
  for (const g of groups) assert.equal(g.files.length, 4);
  const tokenLimited = buildSemanticGroups(files, { maxFilesPerGroup: 10, maxGroupTokens: 2500 });
  for (const g of tokenLimited) assert.ok(g.files.length <= 2 && g.estimatedTokens <= 2500);
  assert.deepEqual(buildSemanticGroups(files, { minFilesToSplit: 12 }), []);
});
