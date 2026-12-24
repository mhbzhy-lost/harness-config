// Task 7：slicer / server / cli 端到端集成——规则组 slice 投递、排除原因透出与 MCP Schema 自检
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";

import { TOOLS } from "../src/server.ts";

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(PLUGIN_ROOT, "src", "cli.ts");
const STATE_ROOT = mkdtempSync(join(tmpdir(), "cr-it-state-"));
const tempRepos: string[] = [];

after(() => {
  rmSync(STATE_ROOT, { recursive: true, force: true });
  while (tempRepos.length) {
    const dir = tempRepos.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 夹具
// ---------------------------------------------------------------------------

const OBJC_IMPL = [
  "#import <Foundation/Foundation.h>",
  "",
  "@interface Foo : NSObject",
  "@property (nonatomic, strong) NSString *tokenAlpha;",
  "- (void)reloadBetaWithValue:(NSInteger)value;",
  "@end",
  "",
  "@implementation Foo",
  "- (void)reloadBetaWithValue:(NSInteger)value {",
  "  const NSInteger uniqueMarkerLineTen = value * 3;",
  "  self.tokenAlpha = [NSString stringWithFormat:@\"%ld\", (long)uniqueMarkerLineTen];",
  "}",
  "@end",
  "",
].join("\n");

const MATLAB_IMPL = ["function v = foo(x)", "  v = x .^ 2 + 1;", "end", ""].join("\n");

function git(cwd: string, args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

function initRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "cr-it-repo-"));
  tempRepos.push(dir);
  execFileSync("git", ["init", "-q"], { cwd: dir, stdio: "ignore" });
  git(dir, ["config", "user.email", "t@example.com"]);
  git(dir, ["config", "user.name", "t"]);
  writeFileSync(join(dir, ".git", "empty-excludes"), "\n");
  git(dir, ["config", "core.excludesFile", join(dir, ".git", "empty-excludes")]);
  return dir;
}

/** 基线提交含 ObjC `.m` 与旧 package-lock.json；HEAD 提交修改 `.m`、新增 `.env`、改动 package-lock.json；工作区再把 `.m` 改成 MATLAB。 */
function makeCommittedRepo(): string {
  const dir = initRepo();
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src", "Foo.m"), "@interface Old : NSObject\n@end\n");
  writeFileSync(join(dir, "package-lock.json"), '{ "lockfileVersion": 1 }\n');
  writeFileSync(join(dir, "README.md"), "# demo\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-q", "-m", "init"]);
  writeFileSync(join(dir, "src", "Foo.m"), OBJC_IMPL);
  writeFileSync(join(dir, "package-lock.json"), '{ "lockfileVersion": 3 }\n');
  writeFileSync(join(dir, ".env"), "SECRET_TOKEN=leak-me\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-q", "-m", "head"]);
  // 脏工作区：同一路径写成 MATLAB 语义，committed review 绝不能嗅探到这里
  writeFileSync(join(dir, "src", "Foo.m"), MATLAB_IMPL);
  return dir;
}

let stateCounter = 0;
/** 同一 reviewId 的多次调用须传同一个 stateKey 以共享状态目录。 */
function runCli(args: Record<string, unknown>, stateKey?: string): { data: any; text: string } {
  if (stateKey === undefined) stateKey = `s${++stateCounter}`;
  const stateDir = join(STATE_ROOT, stateKey);
  const result = spawnSync(process.execPath, [CLI, args.tool, "--json", JSON.stringify(args.input), "--raw-json"], {
    cwd: PLUGIN_ROOT,
    encoding: "utf8",
    env: { ...process.env, CODE_REVIEW_STATE_DIR: stateDir },
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new Error(`cli ${String(args.tool)} 失败 (exit ${result.status}):\n${result.stderr}${result.stdout}`);
  }
  return { data: JSON.parse(result.stdout), text: result.stdout };
}

function readPlan(reviewId: string, stateKey: string = `s${stateCounter}`): any {
  const dir = join(STATE_ROOT, stateKey);
  const name = readdirSync(dir).find((f) => f === `${reviewId}.plan.json`);
  assert.ok(name, `plan 文件缺失: ${readdirSync(dir).join(",")}`);
  return JSON.parse(readFileSync(join(dir, name), "utf8"));
}

// ---------------------------------------------------------------------------
// 1. committed review 嗅探 HEAD 而非脏工作区；.env / package-lock.json 被排除并透出原因
// -----------------------------------------------------------------------------

const committedRepo = makeCommittedRepo();
const realRepo = realpathSync(committedRepo);
const committed = runCli({
  tool: "inventory",
  input: { repoPath: committedRepo, mode: "diff", base: "HEAD~1", head: "HEAD", maxSliceTokens: 12000 },
}, "main").data;

test("inventory：1. committed review 嗅探 HEAD 内容而非脏工作区，并透出 .env / package-lock.json 排除原因", () => {
  assert.equal(committed.isWorkingTree, false);
  const paths: string[] = committed.files.map((f: any) => f.fileRef.path);
  assert.ok(paths.includes("src/Foo.m"));
  assert.ok(!paths.includes(".env") && !paths.includes("package-lock.json"), paths.join(","));
  assert.equal(committed.excludedTotal, 2);
  assert.deepEqual(committed.excludedFiles, [
    { repo: realRepo, path: ".env", reason: "secret_exclude" },
    { repo: realRepo, path: "package-lock.json", reason: "default_path" },
  ]);
  // committed：读取登记的 headCommit blob，内容必须是 ObjC（行数 13），而非脏工作区的 3 行 MATLAB
  const foo = committed.files.find((f: any) => f.fileRef.path === "src/Foo.m");
  assert.equal(foo.lineCount, 13);
  const objc = committed.ruleGroups.find((g: any) => g.files.includes("src/Foo.m"));
  assert.ok(objc, JSON.stringify(committed.ruleGroups.map((g: any) => g.ruleFile)));
  assert.equal(objc.ruleFile, "objc.md");
  assert.ok(!committed.ruleGroups.some((g: any) => g.ruleFile === "matlab.md"));
  assert.equal(committed.ruleGroups[0].id, objc.id, "命中数最多的组排首位");
  // plan.json 持久化完整 ruleGroups 与 fileToRuleGroupId
  const plan = readPlan(committed.reviewId, "main");
  assert.equal(plan.ruleGroups.length, committed.ruleGroups.length);
  const key = Object.keys(plan.fileToRuleGroupId).find((k) => k.endsWith("src/Foo.m"));
  assert.ok(key);
  assert.equal(plan.fileToRuleGroupId[key], objc.id);
  assert.deepEqual(committed.warnings ?? [], []);
});

test("inventory：1b. includeRules=false 时不解析规则组", () => {
  const r = runCli({
    tool: "inventory",
    input: { repoPath: committedRepo, mode: "diff", base: "HEAD~1", head: "HEAD", includeRules: false },
  }).data;
  assert.deepEqual(r.ruleGroups, []);
  const plan = readPlan(r.reviewId);
  assert.deepEqual(plan.ruleGroups, []);
});

// ---------------------------------------------------------------------------
// 2. slice 响应携带相交 ruleGroups（Detector 可达性）
// -----------------------------------------------------------------------------

const fooSliceId = committed.slices.find((s: any) => s.parts.some((p: any) => p.partId.startsWith("src/Foo.m"))).sliceId;

test("slice：2. 响应附带 .m 匹配的 ruleGroups（objc.md 规则文本，超 8000 字符截断并标注）", () => {
  const slice = runCli({ tool: "slice", input: { reviewId: committed.reviewId, sliceId: fooSliceId } }, "main").data;
  assert.ok(Array.isArray(slice.ruleGroups) && slice.ruleGroups.length >= 1);
  const objc = slice.ruleGroups.find((g: any) => g.ruleFile === "objc.md");
  assert.ok(objc, JSON.stringify(slice.ruleGroups.map((g: any) => g.ruleFile)));
  assert.equal(objc.source, "system");
  assert.equal(objc.pattern, "**/*.m");
  assert.ok(objc.text.includes("ARC and Object Ownership"), "应包含真实规则文本");
  const total = slice.ruleGroups.reduce((n: number, g: any) => n + g.charCount, 0);
  assert.ok(total <= 8000, `ruleGroups 总字符 ${total} 应 <= 8000`);
  assert.equal(objc.truncated, true);
  assert.ok(objc.originalChars > objc.charCount);
  // 与 inventory 侧的组一致（同 id / 同优先顺序）
  assert.deepEqual(
    slice.ruleGroups.map((g: any) => g.id),
    committed.ruleGroups.filter((g: any) => g.files.some((f: string) => slice.items.some((i: any) => i.fileRef.path === f))).map((g: any) => g.id),
  );
  // 批量读取同样附带
  const batch = runCli({ tool: "slice", input: { reviewId: committed.reviewId, sliceIds: [fooSliceId] } }, "main").data;
  assert.equal(batch.slices[0].ruleGroups[0].ruleFile, "objc.md");
});

// ---------------------------------------------------------------------------
// 3. audit 模式同样排除 .env
// -----------------------------------------------------------------------------

test("inventory：3. audit 模式排除 .env（secret_exclude）并嗅探工作区内容", () => {
  const r = runCli({ tool: "inventory", input: { repoPath: committedRepo, mode: "audit", includePaths: ["src", ".env"] } }).data;
  assert.ok(r.excludedFiles.some((e: any) => e.path === ".env" && e.reason === "secret_exclude"), JSON.stringify(r.excludedFiles));
  assert.ok(!r.files.some((f: any) => f.fileRef.path === ".env"));
  // dirty audit 读工作区：此时 .m 是 MATLAB
  const matlab = r.ruleGroups.find((g: any) => g.files.includes("src/Foo.m"));
  assert.equal(matlab.ruleFile, "matlab.md");
});

// ---------------------------------------------------------------------------
// 4. 仅改 package-lock.json → files: [] + excludedTotal: 1
// -----------------------------------------------------------------------------

test("inventory：4. 仅改动 package-lock.json 得 files: [] 与 excludedTotal: 1", () => {
  const dir = initRepo();
  writeFileSync(join(dir, "package-lock.json"), '{ "lockfileVersion": 1 }\n');
  writeFileSync(join(dir, "a.txt"), "base\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-q", "-m", "init"]);
  writeFileSync(join(dir, "package-lock.json"), '{ "lockfileVersion": 3 }\n');
  const r = runCli({ tool: "inventory", input: { repoPath: dir, mode: "diff" } }).data;
  assert.deepEqual(r.files, []);
  assert.equal(r.excludedTotal, 1);
  assert.equal(r.excludedFiles.length, 1);
  assert.equal(r.excludedFiles[0].reason, "default_path");
  assert.equal(r.excludedFiles[0].path, "package-lock.json");
  assert.deepEqual(r.ruleGroups, []);
  assert.equal(r.recommendedGroups, undefined);
});

// ---------------------------------------------------------------------------
// 5. ledger：existingCode + suggestionCode 提交、偏移校准投票、报告渲染建议代码
// -----------------------------------------------------------------------------

test("ledger：5. existingCode/suggestionCode 提交 → 偏移 decisiveLocation 校准 → render_report 渲染围栏代码", () => {
  const existingCode = "  const NSInteger uniqueMarkerLineTen = value * 3;";
  const suggestionCode = "  const NSInteger uniqueMarkerLineTen = value * 3; // fixed";
  const submitted = runCli({
    tool: "ledger",
    input: {
      action: "submit_candidates",
      reviewId: committed.reviewId,
      passId: "p1-detector",
      findings: [
        {
          file: "src/Foo.m",
          startLine: 8, // 故意偏移（真实行为 10），由 existingCode 校准
          existingCode,
          suggestionCode,
          title: "整数格式化占位符风险",
          category: "correctness",
          severity: "low",
          description: "d",
          evidence: existingCode,
        },
      ],
    },
  }, "main").data;
  assert.equal(submitted.rejected.length, 0, JSON.stringify(submitted.rejected));
  assert.equal(submitted.accepted.length, 1);
  const finding = submitted.accepted[0];
  assert.equal(finding.startLine, 10, "existingCode 应把 8 校准到 10");
  // 紧凑摘要不含代码字段，经 get_findings(includeDetails) 核对落盘的 existingCode / suggestionCode
  const detail = runCli({
    tool: "ledger",
    input: { action: "get_findings", reviewId: committed.reviewId, findingIds: [finding.findingId], includeDetails: true },
  }, "main").data;
  const stored = detail.findings.find((f: any) => f.findingId === finding.findingId);
  assert.ok(stored, JSON.stringify(Object.keys(detail)));
  assert.equal(stored.suggestionCode, suggestionCode);
  assert.equal(stored.existingCode, existingCode);
  assert.equal(stored.startLine, 10);

  const votes = runCli({
    tool: "ledger",
    input: {
      action: "record_votes",
      reviewId: committed.reviewId,
      votes: ["REACHABILITY", "IMPACT", "DEFENSES"].map((lens, i) => ({
        findingId: finding.findingId,
        lens,
        verdict: "TRUE_POSITIVE",
        decisiveLocation: { file: "src/Foo.m", line: 12 - i, existingCode },
        rationale: "r",
        voterId: `v${i}`,
      })),
    },
  }, "main").data;
  assert.equal(votes.rejected.length, 0, JSON.stringify(votes.rejected));
  assert.equal(votes.recorded.length, 3);

  // 歧义 / 未命中的 existingCode 必须拒票
  const bad = runCli({
    tool: "ledger",
    input: {
      action: "record_votes",
      reviewId: committed.reviewId,
      votes: [
        {
          findingId: finding.findingId,
          lens: "REACHABILITY",
          verdict: "FALSE_POSITIVE",
          decisiveLocation: { file: "src/Foo.m", line: 5, existingCode: "  this.doesNotExist = 1;" },
          rationale: "r",
          voterId: "v9",
        },
      ],
    },
  }, "main").data;
  assert.equal(bad.recorded.length, 0);
  assert.equal(bad.rejected.length, 1);

  const report = runCli({ tool: "ledger", input: { action: "render_report", reviewId: committed.reviewId } }, "main").data;
  assert.ok(report.markdown.includes("建议代码"), report.markdown.slice(0, 400));
  const fenced = /^\s*(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\s*\1\s*$/m.test(report.markdown);
  assert.ok(fenced, "建议代码应以围栏代码块渲染");
  assert.ok(report.markdown.includes(suggestionCode));
  assert.equal(report.verifiedFindings.length, 1);
});

// ---------------------------------------------------------------------------
// 6. server.ts Schema 自检
// -----------------------------------------------------------------------------

function walkSchemas(schema: any, path: string, issues: string[]): void {
  if (schema === null || typeof schema !== "object") return;
  if (Array.isArray(schema)) {
    schema.forEach((s, i) => walkSchemas(s, `${path}[${i}]`, issues));
    return;
  }
  if (schema.type === "object" && schema.additionalProperties !== false) issues.push(path);
  for (const [k, v] of Object.entries(schema)) {
    if (k === "type" || k === "description" || k === "enum" || k === "additionalProperties") continue;
    walkSchemas(v, `${path}.${k}`, issues);
  }
}

test("server：6. 所有对象 schema additionalProperties: false；inventory / ledger 新字段就位", () => {
  const issues: string[] = [];
  for (const tool of TOOLS) walkSchemas(tool.inputSchema, tool.name, issues);
  assert.deepEqual(issues, []);
  assert.equal(TOOLS.length, 4);

  const inventory: any = TOOLS.find((t) => t.name === "code_review_inventory")!;
  assert.equal(inventory.inputSchema.properties.ruleConfigPath.type, "string");
  assert.equal(inventory.inputSchema.properties.includeRules.type, "boolean");
  assert.ok(inventory.description.includes("ruleGroups") && inventory.description.includes("excludedFiles"));

  const ledger: any = TOOLS.find((t) => t.name === "code_review_ledger")!;
  const finding = ledger.inputSchema.properties.findings.items.properties;
  assert.equal(finding.existingCode.maxLength, 2000);
  assert.equal(finding.suggestionCode.maxLength, 4000);
  assert.equal(ledger.inputSchema.properties.decisiveLocation.properties.existingCode.maxLength, 2000);
  assert.equal(ledger.inputSchema.properties.votes.items.properties.decisiveLocation.properties.existingCode.maxLength, 2000);
});

test("server：6c. 规则文本含 ``` 时围栏动态加长，不被逃逸", async () => {
  const { renderSliceMarkdown } = await import("../src/server.ts");
  const evil = { id: "rule-1", source: "custom", pattern: "**/*.ts", text: "line1\n```\nline2", charCount: 17, files: ["a.ts"], fileCount: 1 };
  const base = { reviewId: "r", shuffleSeed: 1, format: "diff_ast", estimatedTokens: 1, truncated: false, items: [], coverageTargets: [] };
  const md = renderSliceMarkdown({ ...base, sliceId: "s1", ruleGroups: [evil] } as any);
  assert.ok(!md.includes("\n```text\n"), "不得硬编码三反引号围栏");
  assert.ok(md.includes("\n````text\nline1\n```\nline2\n````\n"), md);
  const ok = renderSliceMarkdown({ ...base, sliceId: "s1", ruleGroups: [{ ...evil, text: "plain" }] } as any);
  assert.ok(ok.includes("\n```text\nplain\n```\n"));
});

test("slice：6d. 规则文本 token 计入 estimatedTokens；committed 超限 blob 按 too_large 排除不触发读取", () => {
  const noRules = runCli({
    tool: "inventory",
    input: { repoPath: committedRepo, mode: "diff", base: "HEAD~1", head: "HEAD", maxSliceTokens: 12000, includeRules: false },
  }, "main").data;
  const withRules = runCli({ tool: "slice", input: { reviewId: committed.reviewId, sliceId: fooSliceId } }, "main").data;
  const bare = runCli({ tool: "slice", input: { reviewId: noRules.reviewId, sliceId: fooSliceId } }, "main").data;
  assert.ok(Array.isArray(withRules.ruleGroups) && withRules.ruleGroups.length >= 1);
  assert.deepEqual(bare.ruleGroups ?? [], []);
  assert.ok(withRules.estimatedTokens > bare.estimatedTokens, `${withRules.estimatedTokens} 应 > ${bare.estimatedTokens}`);
  const batch = runCli({ tool: "slice", input: { reviewId: committed.reviewId, sliceIds: [fooSliceId] } }, "main").data;
  assert.ok(batch.estimatedTokens > bare.estimatedTokens);
});

test("inventory：6e. committed review 中超过 MAX_SNAPSHOT_BYTES 的 tracked blob 以 too_large 排除", () => {
  const dir = initRepo();
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src", "a.ts"), "export const a = 1;\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-q", "-m", "init"]);
  writeFileSync(join(dir, "src", "huge.txt"), Buffer.alloc(8 * 1024 * 1024 + 1, 0x61));
  writeFileSync(join(dir, "src", "b.ts"), "export const b = 2;\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-q", "-m", "big"]);
  const r = runCli({ tool: "inventory", input: { repoPath: dir, mode: "diff", base: "HEAD~1", head: "HEAD" } }).data;
  const paths: string[] = r.files.map((f: any) => f.fileRef.path);
  assert.ok(paths.includes("src/b.ts") && !paths.includes("src/huge.txt"), paths.join(","));
  assert.equal(r.excludedFiles.find((e: any) => e.path === "src/huge.txt")?.reason, "too_large");
});

test("server：6b. renderSliceMarkdown 渲染附带 ruleGroups（source / pattern / truncated）", async () => {
  const { renderSliceMarkdown, renderBatchSliceMarkdown } = await import("../src/server.ts");
  const ruleGroups = committed.ruleGroups.map((g: any) => ({ ...g, text: g.text.slice(0, 2000), charCount: 2000 }));
  const base = { reviewId: "r", shuffleSeed: 1, format: "diff_ast", estimatedTokens: 1, truncated: false, items: [], coverageTargets: [] };
  const md = renderSliceMarkdown({ ...base, sliceId: "s1", ruleGroups } as any);
  assert.ok(md.includes("ruleGroups") && md.includes("source: system") && md.includes("pattern: `**/*.m`"));
  assert.ok(md.includes("truncated"));
  const batch = renderBatchSliceMarkdown({ reviewId: "r", sliceIds: ["s1"], shuffleSeed: 1, estimatedTokens: 1, truncated: false, maxTokens: 2, slices: [{ ...base, sliceId: "s1", ruleGroups }] } as any);
  assert.ok(batch.includes("ruleGroups") && batch.includes("objc.md"));
  assert.ok(existsSync(CLI));
});
