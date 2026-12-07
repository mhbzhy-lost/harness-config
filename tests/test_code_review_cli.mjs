/**
 * tests/test_code_review_cli.mjs — code-review 薄 CLI（plugins/code-review/src/cli.ts）回归测试。
 *
 * 覆盖：
 *   1. --help / -h、短别名与完整工具名、--json / --json-file / stdin（含尾行无换行）/ --raw-json；
 *   2. 参数错误与工具 isError 的退出码 1（stderr 报错、stdout 不输出结果），成功退出码 0 且 stderr 无噪声；
 *   3. 跨进程台账互通：MCP server 子进程 inventory → CLI slice / blast-radius / submit → MCP 与 CLI 混合 record_vote →
 *      CLI render_report → 进程内 loadLedger 核验，证明 CLI 与 MCP 共享同一台账与排他锁；
 *   4. import server.ts 作为模块不启动 stdio 循环（进程立即退出）。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { loadLedger } from "../plugins/code-review/src/ledger.ts";
import { compactMultilineJson } from "../plugins/code-review/src/server.ts";

const ROOT = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
const PLUGIN_ROOT = join(ROOT, "plugins", "code-review");
const CLI = join(PLUGIN_ROOT, "src", "cli.ts");
const SERVER = join(PLUGIN_ROOT, "src", "server.ts");
const TEST_TIMEOUT_MS = 180_000;

// ---- 测试辅助 ----

function makeTempDir(t, prefix) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return realpathSync(dir);
}

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function initRepo(dir) {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const emptyHooks = join(dir, ".git", "empty-hooks");
  mkdirSync(emptyHooks, { recursive: true });
  git(dir, "config", "core.hooksPath", emptyHooks);
  git(dir, "config", "user.name", "cr-test");
  git(dir, "config", "user.email", "cr-test@example.com");
  git(dir, "config", "commit.gpgsign", "false");
  return realpathSync(dir);
}

function write(repo, rel, content) {
  const abs = join(repo, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content);
}

function commitAll(repo, message) {
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", message);
  return git(repo, "rev-parse", "HEAD");
}

/** 过滤 Node 版本相关的实验特性告警等无关 stderr 噪声，保留真实错误。 */
function meaningfulStderr(stderr) {
  return stderr
    .split("\n")
    .filter((line) => line.trim() !== "" && !/ExperimentalWarning|trace-warnings|Type Stripping/i.test(line))
    .join("\n");
}

/** 以子进程方式运行 CLI；stdin 文本缺省为空（关闭 stdin），返回 { code, stdout, stderr }。 */
function runCli(t, stateDir, args, { stdin = "", env = {} } = {}) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    input: stdin,
    env: { ...process.env, CODE_REVIEW_STATE_DIR: stateDir, ...env },
    timeout: 120_000,
  });
  assert.equal(result.error, undefined, `CLI 进程异常: ${result.error}`);
  assert.equal(result.signal, null, `CLI 不应被信号终止（${result.signal}）:\n${result.stderr}`);
  return { code: result.status, stdout: result.stdout, stderr: meaningfulStderr(result.stderr) };
}

function expectOk(t, stateDir, args, options) {
  const run = runCli(t, stateDir, args, options);
  assert.equal(run.code, 0, `CLI 应退出 0（args=${JSON.stringify(args)}）:\n${run.stderr}`);
  assert.equal(run.stderr, "", `成功时 stderr 不应有输出:\n${run.stderr}`);
  return run.stdout;
}

/** 兼容 (args, options, pattern) 与 (args, pattern) 两种调用形式。 */
function expectFail(t, stateDir, args, optionsOrPattern, maybePattern) {
  const pattern = optionsOrPattern instanceof RegExp ? optionsOrPattern : maybePattern;
  const options = optionsOrPattern instanceof RegExp ? {} : optionsOrPattern;
  const run = runCli(t, stateDir, args, options);
  assert.equal(run.code, 1, `CLI 应退出 1（args=${JSON.stringify(args)}）:\n${run.stderr}`);
  assert.match(run.stderr, pattern);
  assert.equal(run.stdout, "", "失败时 stdout 不得输出结果");
  return run.stderr;
}

/** 极简 JSON-RPC stdio 客户端：一次写入全部请求（按行），收集所有带 id 的响应；server 顺序处理，响应顺序与请求一致。 */
function mcpCallOnce(t, stateDir, requests) {
  const child = spawn(process.execPath, [SERVER], { cwd: PLUGIN_ROOT, env: { ...process.env, CODE_REVIEW_STATE_DIR: stateDir }, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const exited = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  const init = { jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "cli-test", version: "0" } } };
  child.stdin.write(`${JSON.stringify(init)}\n${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  for (const request of requests) child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, method: "tools/call", params: { name: request.name, arguments: request.arguments } })}\n`);
  child.stdin.end();
  return exited.then((info) => {
    assert.deepEqual(info, { code: 0, signal: null }, `MCP server 应在 stdin 关闭后以 code=0 退出；stderr=\n${meaningfulStderr(stderr)}`);
    const messages = stdout
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line));
    const byId = new Map(messages.filter((message) => message.id !== undefined).map((message) => [message.id, message]));
    return requests.map((request) => {
      const message = byId.get(request.id);
      assert.ok(message, `未收到 id=${request.id} 的响应`);
      assert.equal(message.error, undefined, `tools/call ${request.name} 不应返回 JSON-RPC 协议错误: ${JSON.stringify(message.error)}`);
      return message.result;
    });
  });
}

function setupRepo(t) {
  const stateDir = makeTempDir(t, "cr-cli-state-");
  // 进程内 loadLedger 核验与子进程共用同一状态目录
  process.env.CODE_REVIEW_STATE_DIR = stateDir;
  const repo = initRepo(makeTempDir(t, "cr-cli-repo-"));
  write(repo, "pricing.ts", "export function computeDiscount(price: number): number {\n  return price;\n}\n");
  write(repo, "AGENTS.md", "# repo\n");
  write(repo, ".gitignore", "node_modules/\n");
  write(repo, "src/call.ts", "import { computeDiscount } from '../pricing';\nexport const c = (): number => computeDiscount(1);\n");
  commitAll(repo, "chore: 基线提交");
  write(repo, "pricing.ts", "export function computeDiscount(price: number, rate: number): number {\n  return price * rate;\n}\n");
  return { stateDir, repo };
}

// ---- 1. 帮助 / 别名 / 参数来源 / 输出模式 ----

test("cli: --help 与 -h 退出 0 并列出别名；缺少工具名或未知参数退出 1", { timeout: TEST_TIMEOUT_MS }, (t) => {
  const { stateDir } = setupRepo(t);
  for (const flag of ["--help", "-h"]) {
    const out = expectOk(t, stateDir, [flag]);
    assert.match(out, /^用法：node <plugin_root>\/src\/cli\.ts <tool>/);
    for (const alias of ["inventory", "slice", "blast-radius", "blast_radius", "ledger"]) assert.ok(out.includes(`  ${alias.padEnd(14)} → code_review_`), `帮助应列出别名 ${alias}`);
    assert.ok(out.includes("--json-file") && out.includes("--raw-json") && out.includes("stdin"));
    // Task 5 契约：帮助文本必须覆盖 get_findings 查账与 blast-radius 下钻参数（files / offset / includeSnippets）
    for (const keyword of ["get_findings", "includeSnippets", "offset", "files"]) assert.ok(out.includes(keyword), `帮助应提及 ${keyword}`);
    assert.ok(out.includes("Markdown") && out.includes("--raw-json"), "帮助应说明默认 Markdown 输出与 --raw-json 多行紧凑 JSON");
  }
  expectOk(t, stateDir, ["inventory", "--help"]);
  assert.match(expectOk(t, stateDir, []), /^用法：/, "无参数时同样打印帮助");
  expectFail(t, stateDir, ["slice", "--pretty", "{}"], {}, /未知参数: --pretty/);
  expectFail(t, stateDir, ["slice", "--json"], {}, /--json 需要一个值/);
  expectFail(t, stateDir, ["slice", "--json", "{}", "--json-file", "/dev/null"], /只能提供一个/);
  expectFail(t, stateDir, ["nope", "--json", "{}"], /未知工具 "nope".*code_review_inventory/);
});

test("cli: 别名与完整名等价；--json / --json-file / stdin（含尾行无换行）/ --raw-json 均可用", { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const { stateDir, repo } = setupRepo(t);
  const inventoryArgs = JSON.stringify({ repoPath: repo, mode: "diff", effort: "low" });

  // --raw-json 输出 structuredContent 的 JSON；inventory 别名 == code_review_inventory
  /** 每次建账的 reviewId 随机，对比输出前归一化。 */
  const normalize = (text) =>
    text
      .replaceAll(/"reviewId":\s*"r-[^"]+"/g, '"reviewId":"r-X"')
      .replaceAll(/- reviewId: `r-[^`]+`/g, "- reviewId: `r-X`")
      .replaceAll(/"shuffleSeeds":\s*\[[\d\s,]+\]/g, '"shuffleSeeds":[0]')
      .replaceAll(/- shuffleSeed: \d+/g, "- shuffleSeed: 0");
  const raw = JSON.parse(expectOk(t, stateDir, ["inventory", "--raw-json", "--json", inventoryArgs]));
  assert.equal(
    normalize(expectOk(t, stateDir, ["code_review_inventory", "--raw-json", "--json", inventoryArgs])).trimEnd(),
    normalize(compactMultilineJson(raw)),
    "别名与完整工具名输出一致（--raw-json 为 0 缩进多行 JSON）",
  );
  assert.equal(raw.astRuntimeStatus.astMode, "wasm");
  assert.equal(raw.maxSliceTokens, 9000, "默认切片预算 9000");
  assert.ok(raw.slices.length >= 1);
  const { reviewId } = raw;
  const sliceId = raw.slices[0].sliceId;

  // 默认输出 content[0].text：inventory / blast_radius 为 JSON（与 structuredContent 一致），slice 为 Markdown
  // 默认输出 content[0].text（inventory 为 compact JSON，与 --raw-json 的 structuredContent 一致）
  const inventoryText = expectOk(t, stateDir, ["inventory", "--json", inventoryArgs]);
  assert.deepEqual(JSON.parse(normalize(inventoryText)), JSON.parse(normalize(JSON.stringify(raw))), "content.text 与 structuredContent 为同一份数据");
  // 与 server.ts okResult 同一序列化规则：2 空格缩进超过 4096 字符时改用 0 缩进多行 compactMultilineJson
  const textData = JSON.parse(inventoryText);
  const pretty = JSON.stringify(textData, null, 2);
  assert.equal(inventoryText, `${pretty.length > 4096 ? compactMultilineJson(textData) : pretty}\n`, "与 server.ts jsonText 同一序列化规则（> 4096 字符改 0 缩进多行 JSON）");
  // 大体积 inventory：默认输出与 --raw-json 均为多行合法 JSON（非单行、无 2 空格缩进），与 compactMultilineJson 精确一致
  const bigRepo = initRepo(makeTempDir(t, "cr-cli-bigrepo-"));
  for (let index = 1; index <= 40; index += 1) {
    write(
      bigRepo,
      `src/mod-${String(index).padStart(2, "0")}/index.ts`,
      Array.from({ length: 5 }, (_, fn) => `export function step${fn + 1}_${index}(input: string, ctx: { id: number }): string {\n  return ctx.id > ${fn} ? input : "";\n}`).join("\n") + "\n",
    );
  }
  write(bigRepo, "AGENTS.md", "# big\n");
  commitAll(bigRepo, "chore: big baseline");
  const bigArgs = JSON.stringify({ repoPath: bigRepo, mode: "diff", effort: "low" });
  const bigText = expectOk(t, stateDir, ["inventory", "--json", bigArgs]);
  assert.ok(bigText.length > 4096, `夹具应为大体积响应，实际 ${bigText.length}`);
  assert.ok(bigText.trimEnd().split("\n").length > 100, "大体积输出应为多行，便于宿主落盘后 read(offset/limit) 分页");
  assert.doesNotMatch(bigText, /\n {2}"/, "无 2 空格缩进");
  const bigData = JSON.parse(bigText);
  assert.equal(bigData.files.length, 41, "40 个 .ts + AGENTS.md 均进入清单");
  assert.equal(bigData.files.filter((file) => file.fileRef.path.endsWith(".ts")).length, 40);
  assert.equal(bigText, `${compactMultilineJson(bigData)}\n`, "默认输出与 compactMultilineJson 精确一致");
  const bigRaw = expectOk(t, stateDir, ["inventory", "--raw-json", "--json", bigArgs]);
  const bigRawData = JSON.parse(bigRaw);
  assert.equal(normalize(bigRaw), normalize(`${compactMultilineJson(bigRawData)}\n`), "--raw-json 同样改为 compactMultilineJson（不再单行 JSON.stringify）；两次建账 reviewId / shuffleSeeds 随机，归一后比较");
  assert.ok(Math.max(...bigRaw.split("\n").map((line) => Buffer.byteLength(line, "utf8"))) < 4096, "任意单行 UTF-8 字节数 < 4096");
  assert.deepEqual(bigRawData.files.map((file) => file.fileRef.path), bigData.files.map((file) => file.fileRef.path), "两次建账清单一致");
  const sliceText = expectOk(t, stateDir, ["slice", "--json", JSON.stringify({ reviewId, sliceId })]);
  assert.match(sliceText, /^# code_review_slice `/);
  assert.ok(sliceText.includes("- reviewId: `" + reviewId + "`"));
  assert.ok(sliceText.includes("- sliceId: `" + sliceId + "`"));
  assert.match(sliceText, /```[^\n]*\n1\| export function computeDiscount\(price: number, rate: number\): number \{\n2\|   return price \* rate;\n3\| \}\n```/, "源码块带行号直接可读");

  // --json-file
  const argsFile = join(dirname(stateDir), "cli-args.json");
  writeFileSync(argsFile, JSON.stringify({ reviewId, sliceId }));
  assert.equal(expectOk(t, stateDir, ["code_review_slice", "--json-file", argsFile]), sliceText);

  // stdin：带换行 / 不带尾换行 / 带前后空白
  assert.equal(expectOk(t, stateDir, ["code_review_slice"], { stdin: `${JSON.stringify({ reviewId, sliceId })}\n` }), sliceText);
  assert.equal(expectOk(t, stateDir, ["slice"], { stdin: JSON.stringify({ reviewId, sliceId }) }), sliceText);
  assert.equal(expectOk(t, stateDir, ["slice"], { stdin: `\n  ${JSON.stringify({ reviewId, sliceId })}  \n\n` }), sliceText);
  // stdin 为空视为 {}：由 schema 校验报缺字段，而不是崩溃
  expectFail(t, stateDir, ["slice"], { stdin: "" }, /入参校验失败（共 2 处）[\s\S]*sliceId 或 sliceIds 至少提供一个[\s\S]*reviewId: 缺少必填字段/);
  // stdin 非对象 JSON
  expectFail(t, stateDir, ["slice"], { stdin: "[1,2]" }, /stdin 必须是 JSON 对象（实际 array）/);
  expectFail(t, stateDir, ["slice"], { stdin: "{\"reviewId\":" }, /stdin 不是合法 JSON/);
  expectFail(t, stateDir, ["slice", "--json", "{bad"], /--json 不是合法 JSON/);
  expectFail(t, stateDir, ["slice", "--json", '"str"'], /--json 必须是 JSON 对象（实际 string）/);
  expectFail(t, stateDir, ["slice", "--json-file", join(stateDir, "missing.json")], /ENOENT/);

  // --raw-json 对 slice 输出结构化对象
  const sliceRaw = JSON.parse(expectOk(t, stateDir, ["slice", "--raw-json"], { stdin: JSON.stringify({ reviewId, sliceId }) }));
  assert.equal(sliceRaw.reviewId, reviewId);
  assert.ok(Array.isArray(sliceRaw.items) && sliceRaw.items[0].blocks.some((block) => block.kind === "source"));

  // blast-radius / blast_radius / code_review_blast_radius 三别名等价：默认输出多行紧凑 Markdown，--raw-json 为完整 BlastRadiusResult
  const blastArgs = JSON.stringify({ reviewId, symbols: ["computeDiscount"] });
  const blastHyphenText = expectOk(t, stateDir, ["blast-radius", "--json", blastArgs]);
  const blastUnderscoreText = expectOk(t, stateDir, ["blast_radius", "--json", blastArgs]);
  const blastFullText = expectOk(t, stateDir, ["code_review_blast_radius", "--json", blastArgs]);
  assert.ok(blastHyphenText.startsWith("# code_review_blast_radius `"), blastHyphenText.slice(0, 200));
  assert.equal(blastHyphenText, blastUnderscoreText);
  assert.equal(blastHyphenText, blastFullText);
  assert.match(blastHyphenText, /```ts[\s\S]*computeDiscount/);
  assert.match(blastHyphenText, /`src\/call\.ts:2`/);
  const blastRawText = expectOk(t, stateDir, ["blast-radius", "--raw-json", "--json", blastArgs]);
  assert.doesNotMatch(blastRawText, /# code_review_blast_radius/);
  const blastHyphen = JSON.parse(blastRawText);
  assert.equal(blastHyphen.symbols[0].name, "computeDiscount");
  assert.equal(blastHyphen.symbols[0].omittedCallersCount, 0);
  assert.equal(blastHyphen.truncatedOutput, undefined);
  // 下钻参数经与 MCP 同一份 schema / 业务校验：offset > 0 仅单符号、files 越界即拒绝
  expectFail(t, stateDir, ["blast-radius", "--json", JSON.stringify({ reviewId, symbols: ["computeDiscount", "pricing"], offset: 1 })], /执行失败[\s\S]*单符号/);
  expectFail(t, stateDir, ["blast-radius", "--json", JSON.stringify({ reviewId, symbols: ["computeDiscount"], files: ["/etc/hosts"] })], /执行失败[\s\S]*越界|未登记/);
  expectFail(t, stateDir, ["blast-radius", "--json", JSON.stringify({ reviewId, symbols: ["computeDiscount"], offset: -1 })], /入参校验失败[\s\S]*offset/);
  expectFail(t, stateDir, ["blast-radius", "--json", JSON.stringify({ reviewId, symbols: ["computeDiscount"], files: [] })], /入参校验失败[\s\S]*files/);
  const noSnippets = expectOk(t, stateDir, ["blast-radius", "--json", JSON.stringify({ reviewId, symbols: ["computeDiscount"], includeSnippets: false })]);
  assert.doesNotMatch(noSnippets, /```/, "includeSnippets=false 时 Markdown 不含代码围栏");
});

// ---- 2. 台账动作与跨进程互通 ----

test("cli: ledger 别名完成 submit / vote / mark_coverage / render_report，并与 MCP server 子进程共享同一台账与排他锁", { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const { stateDir, repo } = setupRepo(t);
  // MCP server 建账
  const [inventoryResult] = await mcpCallOnce(t, stateDir, [{ id: 1, name: "code_review_inventory", arguments: { repoPath: repo, mode: "diff", effort: "low" } }]);
  assert.equal(inventoryResult.isError, undefined, JSON.stringify(inventoryResult.structuredContent).slice(0, 500));
  const inventory = inventoryResult.structuredContent;
  const { reviewId } = inventory;

  // CLI 读切片（Detector 角色）
  const slice = expectOk(t, stateDir, ["slice", "--json", JSON.stringify({ reviewId, sliceId: inventory.slices[0].sliceId })]);
  assert.match(slice, /```[\s\S]*computeDiscount\(price: number, rate: number\)/);

  // CLI 查影响面：默认 Markdown（含代码块），--raw-json 为结构化对象；submit / mark_coverage 输出与 MCP 一致的紧凑摘要
  const blastText = expectOk(t, stateDir, ["blast-radius", "--json", JSON.stringify({ reviewId, symbols: ["computeDiscount"] })]);
  assert.ok(blastText.startsWith("# code_review_blast_radius `"), blastText.slice(0, 200));
  assert.match(blastText, /computeDiscount/);
  assert.match(blastText, /```ts/);
  const blast = JSON.parse(expectOk(t, stateDir, ["blast-radius", "--raw-json", "--json", JSON.stringify({ reviewId, symbols: ["computeDiscount"] })]));
  assert.equal(blast.symbols[0].callers.length, 3, "定义 + src/call.ts 的 import 与调用");
  const submission = JSON.parse(
    expectOk(
      t,
      stateDir,
      [
        "ledger",
        "--json",
        JSON.stringify({
          action: "submit_candidates",
          reviewId,
          passId: "cli-detector",
          findings: [
            {
              title: "Rate is multiplied without bounds check",
              category: "correctness",
              severity: "high",
              description: "rate can exceed 1",
              evidence: "return price * rate",
              file: "pricing.ts",
              startLine: 2,
              endLine: 2,
            },
          ],
        }),
      ],
    ),
  );
  assert.deepEqual(Object.keys(submission).sort(), ["accepted", "action", "merged", "rejected"]);
  assert.equal(submission.accepted.length, 1);
  const findingId = submission.accepted[0].findingId;
  const marked = JSON.parse(expectOk(t, stateDir, ["ledger", "--json", JSON.stringify({ action: "mark_coverage", reviewId, entries: inventory.slices.flatMap((s) => [{ target: s.sliceId, status: "scanned" }, ...s.parts.map((part) => ({ target: part.partId, status: "scanned" }))]) })]));
  assert.deepEqual(Object.keys(marked).sort(), ["action", "summary"]);
  assert.equal(marked.summary.pending, 0);

  // 三透镜投票：MCP 两票 + CLI 一票（不同 voterId），彼此可见
  const vote = (lens, voterId) => ({ id: lens, name: "code_review_ledger", arguments: { action: "record_vote", reviewId, findingId, lens, verdict: "TRUE_POSITIVE", decisiveLocation: { file: "pricing.ts", line: 2 }, rationale: "ok", voterId } });
  const [voteA, voteB] = await mcpCallOnce(t, stateDir, [vote("REACHABILITY", "mcp-verifier"), vote("IMPACT", "mcp-verifier")]);
  assert.equal(voteB.structuredContent.totalVotes, 2);
  const cliVote = JSON.parse(
    expectOk(t, stateDir, ["ledger", "--json", JSON.stringify({ action: "record_vote", reviewId, findingId, lens: "DEFENSES", verdict: "TRUE_POSITIVE", decisiveLocation: { file: "pricing.ts", line: 2 }, rationale: "ok", voterId: "cli-verifier" })]),
  );
  assert.equal(cliVote.totalVotes, 3);
  assert.equal(cliVote.tpVotes, 3);
  assert.equal(cliVote.verificationStatus, "verified");
  assert.equal(cliVote.confidence, "high");
  assert.equal(cliVote.revision, 1);

  // CLI render_report：默认 Markdown，--raw-json 为摘要对象
  const reportText = expectOk(t, stateDir, ["ledger", "--json", JSON.stringify({ action: "render_report", reviewId, requireVerification: true })]);
  assert.ok(reportText.startsWith("# 代码审查报告"), reportText.slice(0, 200));
  assert.match(reportText, /Rate is multiplied without bounds check/);
  assert.ok(!reportText.includes("INCOMPLETE_COVERAGE"));
  const report = JSON.parse(expectOk(t, stateDir, ["ledger", "--raw-json", "--json", JSON.stringify({ action: "render_report", reviewId })]));
  assert.equal(report.verifiedCount, 1);
  assert.equal(report.unverifiedCount, 0);
  assert.equal(report.state, undefined);
  assert.equal(report.verifiedFindings[0].findingId, findingId);
  assert.equal(report.verifiedFindings[0].totalVotes, 3);
  assert.ok(reportText.includes(`\`${findingId}\``), "报告 markdown 每条 finding 显式带 findingId");

  // CLI get_findings：默认 Markdown 索引，--raw-json 为结构化对象（与 MCP 同一契约）
  const getIndexText = expectOk(t, stateDir, ["ledger", "--json", JSON.stringify({ action: "get_findings", reviewId, status: "verified" })]);
  assert.match(getIndexText, /^# code_review_get_findings `r-/);
  assert.ok(getIndexText.includes(`| \`${findingId}\` |`), "索引每行带 findingId");
  assert.doesNotMatch(getIndexText, /### /, "紧凑索引不展开详情块");
  const getIndex = JSON.parse(expectOk(t, stateDir, ["ledger", "--raw-json", "--json", JSON.stringify({ action: "get_findings", reviewId, findingIds: [findingId] })]));
  assert.equal(getIndex.action, "get_findings");
  assert.equal(getIndex.includeDetails, true, "传 findingIds 默认取详情");
  assert.equal(getIndex.totalMatched, 1);
  assert.equal(getIndex.findings[0].findingId, findingId);
  assert.ok(getIndex.findings[0].description.length > 0);
  assert.equal(getIndex.markdown, undefined, "markdown 仅作为 content.text，不进 structuredContent");
  // includeCoverage: false 经 CLI 同样生效
  const slimText = expectOk(t, stateDir, ["ledger", "--json", JSON.stringify({ action: "render_report", reviewId, includeCoverage: false })]);
  assert.doesNotMatch(slimText, /## 覆盖率明细/);
  assert.ok(slimText.includes(`\`${findingId}\``));
  // 未知 findingId：业务错误 → isError → stderr + 退出 1
  expectFail(t, stateDir, ["ledger", "--json", JSON.stringify({ action: "get_findings", reviewId, findingIds: ["F-000000000000"] })], /执行失败[\s\S]*F-000000000000/);

  // 进程内核验：三路（MCP / CLI）写入落在同一份台账文件
  const state = loadLedger(reviewId);
  assert.equal(state.findings.length, 1);
  assert.equal(Object.keys(state.findings[0].votes).length, 3);
  assert.deepEqual(state.findings[0].votes.DEFENSES.voterId, "cli-verifier");
  assert.deepEqual(state.findings[0].votes.REACHABILITY.voterId, "mcp-verifier");
  assert.ok(state.coverage.every((entry) => entry.status === "scanned"));
  assert.equal(state.files.find((file) => file.fileRef.path === "pricing.ts").coverageStatus, "scanned", "文件级 coverageStatus 已回写");

  // 工具层错误：isError → stderr + 退出 1；同一台账不被污染
  const before = loadLedger(reviewId).revision;
  expectFail(t, stateDir, ["ledger", "--json", JSON.stringify({ action: "record_vote", reviewId, findingId, lens: "NOPE", verdict: "TRUE_POSITIVE", decisiveLocation: { file: "pricing.ts", line: 2 }, rationale: "x" })], /入参校验失败（共 1 处）[\s\S]*lens: /);
  expectFail(t, stateDir, ["ledger", "--json", JSON.stringify({ action: "record_vote", reviewId, findingId, lens: "DEFENSES", verdict: "TRUE_POSITIVE", decisiveLocation: { file: "pricing.ts", line: 99 }, rationale: "x", voterId: "v" })], /执行失败[\s\S]*越界|行数/);
  expectFail(t, stateDir, ["ledger", "--json", JSON.stringify({ action: "render_report", reviewId: "r-not-exist" })], /执行失败[\s\S]*台账不存在/);
  expectFail(t, stateDir, ["inventory", "--json", JSON.stringify({ repoPath: repo, mode: "nope" })], /入参校验失败[\s\S]*mode: /);
  assert.equal(loadLedger(reviewId).revision, before, "失败调用不得改写台账");
});

// ---- 2b. 批量原语经薄 CLI 直调 ----

test("cli: slice 支持 sliceIds 批量读取，ledger 支持 submit_candidates(coverageEntries) 与 record_votes 一次提交，帮助文本提及批量用法", { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const { stateDir, repo } = setupRepo(t);
  assert.ok(expectOk(t, stateDir, ["--help"]).includes("sliceIds") && expectOk(t, stateDir, ["--help"]).includes("record_votes"), "帮助应提及 sliceIds / record_votes 批量用法");
  const inventory = JSON.parse(expectOk(t, stateDir, ["inventory", "--raw-json", "--json", JSON.stringify({ repoPath: repo, mode: "diff", maxSliceTokens: 4000 })]));
  const { reviewId } = inventory;
  assert.equal(inventory.slices.length, 1, "小变更装进单个切片");
  const [sliceId] = inventory.slices.map((slice) => slice.sliceId);

  // 批量读：Markdown 分节 + --raw-json 为 BatchSliceResult
  const batchText = expectOk(t, stateDir, ["slice", "--json", JSON.stringify({ reviewId, sliceIds: [sliceId] })]);
  assert.match(batchText, /^# code_review_slice/);
  assert.ok(batchText.includes(`\`${sliceId}\``));
  const batch = JSON.parse(expectOk(t, stateDir, ["slice", "--raw-json", "--json", JSON.stringify({ reviewId, sliceIds: [sliceId] })]));
  assert.deepEqual([batch.reviewId, batch.sliceIds.length, batch.slices.length, batch.truncated], [reviewId, 1, 1, false]);
  assert.ok(batch.maxTokens > 0);
  expectFail(t, stateDir, ["slice", "--json", JSON.stringify({ reviewId, sliceIds: [] })], {}, /sliceIds.*至少 1 项/);
  expectFail(t, stateDir, ["slice", "--json", JSON.stringify({ reviewId, sliceId, sliceIds: [sliceId] })], {}, /sliceId 与 sliceIds|只能提供一个/);

  // 一次提交候选 + 闭合覆盖
  const submitted = JSON.parse(
    expectOk(
      t,
      stateDir,
      [
        "ledger",
        "--json",
        JSON.stringify({
          action: "submit_candidates",
          reviewId,
          passId: "cli-detector",
          findings: [
            { file: "pricing.ts", startLine: 2, endLine: 2, title: "rate 未经范围校验直接相乘", category: "correctness", severity: "high", description: "rate 可大于 1", evidence: "return price * rate;" },
            { file: "pricing.ts", startLine: 2, endLine: 2, title: "rate 未做范围校验直接相乘", category: "correctness", severity: "medium", description: "同位置相近标题", evidence: "return price * rate;" },
          ],
          coverageEntries: [{ target: sliceId, status: "scanned" }],
        }),
      ],
    ),
  );
  assert.deepEqual(Object.keys(submitted).sort(), ["accepted", "action", "coverageSummary", "merged", "mergedDetails", "rejected"], "发生合并时附带 mergedDetails");
  assert.equal(submitted.accepted.length, 1, "同 pass 同位置相近标题按既有规则合并");
  assert.deepEqual(
    [submitted.mergedDetails.length, submitted.mergedDetails[0].matchRule, submitted.mergedDetails[0].candidateIndices, submitted.mergedDetails[0].findingId === submitted.accepted[0].findingId],
    [1, "rule1_same_category", [1], true],
    "mergedDetails 指向被并入的 finding，记录候选原始下标与命中规则",
  );
  assert.deepEqual([submitted.coverageSummary.pending, submitted.coverageSummary.scanned], [0, 1]);
  const findingId = submitted.accepted[0].findingId;

  // record_votes：三透镜一次提交（CLI 子进程），非法票进 rejected
  const voted = JSON.parse(
    expectOk(
      t,
      stateDir,
      [
        "ledger",
        "--json",
        JSON.stringify({
          action: "record_votes",
          reviewId,
          voterId: "cli-verifier",
          votes: [
            { findingId, lens: "REACHABILITY", verdict: "TRUE_POSITIVE", decisiveLocation: { file: "pricing.ts", line: 2 }, rationale: "调用方可达" },
            { findingId, lens: "IMPACT", verdict: "TRUE_POSITIVE", decisiveLocation: { file: "pricing.ts", line: 2 }, rationale: "影响价格" },
            { findingId: "F-missing", lens: "DEFENSES", verdict: "TRUE_POSITIVE", decisiveLocation: { file: "pricing.ts", line: 2 }, rationale: "不存在的 finding" },
          ],
        }),
      ],
    ),
  );
  assert.deepEqual(Object.keys(voted).sort(), ["action", "recorded", "rejected"]);
  assert.deepEqual(voted.recorded.map((item) => [item.lens, item.totalVotes, item.verificationStatus]), [["REACHABILITY", 1, "unverified"], ["IMPACT", 2, "verified"]]);
  assert.deepEqual([voted.rejected.length, voted.rejected[0].index, voted.rejected[0].findingId], [1, 2, "F-missing"]);
  const state = loadLedger(reviewId);
  assert.equal(state.findings.length, 1);
  assert.deepEqual(Object.keys(state.findings[0].votes).sort(), ["IMPACT", "REACHABILITY"]);
  assert.ok(state.findings[0].votes.REACHABILITY.voterId === "cli-verifier");
  expectFail(t, stateDir, ["ledger", "--json", JSON.stringify({ action: "record_votes", reviewId, votes: [] })], {}, /votes.*至少 1 项/);
  expectFail(t, stateDir, ["ledger", "--json", JSON.stringify({ action: "record_votes", reviewId })], {}, /votes: action=record_votes 时缺少必填字段/);
});

// ---- 3. 模块语义 ----

test("cli: import server.ts 作为模块不启动 stdio 循环，且导出 callTool / TOOLS / TOOL_NAMES", { timeout: TEST_TIMEOUT_MS }, (t) => {
  const { stateDir } = setupRepo(t);
  const script = [
    "const server = await import(" + JSON.stringify(new URL("../plugins/code-review/src/server.ts", import.meta.url).href) + ");",
    "const cli = await import(" + JSON.stringify(new URL("../plugins/code-review/src/cli.ts", import.meta.url).href) + ");",
    "process.stdout.write(JSON.stringify({ callTool: typeof server.callTool, tools: server.TOOLS.map((tool) => tool.name), names: server.TOOL_NAMES, exports: Object.keys(cli) }));",
  ].join("\n");
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: ROOT, encoding: "utf8", input: "", timeout: 30_000, env: { ...process.env, CODE_REVIEW_STATE_DIR: stateDir } });
  assert.equal(result.error, undefined, String(result.error));
  assert.equal(result.signal, null, "import server.ts 不得挂起等待 stdin");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    callTool: "function",
    tools: ["code_review_inventory", "code_review_slice", "code_review_blast_radius", "code_review_ledger"],
    names: ["code_review_inventory", "code_review_slice", "code_review_blast_radius", "code_review_ledger"],
    exports: [],
  });
  assert.equal(meaningfulStderr(result.stderr), "");
});

test("cli: 入口文件带 shebang 且可执行，仅依赖 node:* 与仓内模块", () => {
  const source = readFileSync(CLI, "utf8");
  assert.ok(source.startsWith("#!/usr/bin/env node\n"), "cli.ts 应以 shebang 开头");
  assert.equal((statSync(CLI).mode & 0o777).toString(8), "755", "cli.ts 应 chmod +x");
  const imports = [...source.matchAll(/from "([^"]+)"/g)].map((match) => match[1]);
  assert.ok(imports.length > 0);
  for (const specifier of imports) assert.ok(specifier.startsWith("node:") || specifier === "./server.ts", `cli.ts 不得引入外部依赖: ${specifier}`);
});
