/**
 * tests/test_code_review_server.mjs — code-review MCP stdio server 的协议 / schema / 全链路 E2E 测试（Plan Task 7）。
 *
 * 以子进程拉起 `node plugins/code-review/src/server.ts`（经软链接目录 + cwd，模拟 Pi / AGY 的插件链接布局），
 * 用换行分隔的 JSON-RPC 2.0 与之交互：
 *   1. test_mcp_initialize_and_tools_list_schemas：initialize 协商、notifications/initialized 无响应、ping、
 *      tools/list 精确 4 工具且 inputSchema 与 types.ts 的枚举 / 边界完全一致；
 *   2. test_mcp_full_cross_repo_review_lifecycle：跨 2 仓 inventory → slice(shuffleSeed: 42) → blast_radius →
 *      ledger(submit_candidates → 3×record_vote → mark_coverage → render_report)，verified / high / pending=0 / revisionStamp 确定性；
 *   3. test_mcp_rejects_invalid_args_and_unknown_tools_cleanly：缺失必填、越界、未知枚举、多余属性（含嵌套）、未知工具 →
 *      结构化 isError 响应，进程不退出且后续调用正常。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_GET_FINDINGS_LIMIT,
  DEFAULT_MAX_MATCHES_PER_SYMBOL,
  DEFAULT_SLICE_TOKENS,
  EFFORT_LEVELS,
  FINDING_SEVERITIES,
  INHERITED_RESOLUTION_STATUSES,
  LEDGER_ACTIONS,
  MAX_BLAST_SNIPPET_LINE_CHARS,
  MAX_GET_FINDINGS_IDS,
  MAX_GET_FINDINGS_LIMIT,
  MAX_MATCHES_PER_SYMBOL,
  MAX_OMITTED_FILES_PER_SYMBOL,
  MAX_SLICE_TOKENS,
  MIN_MATCHES_PER_SYMBOL,
  MAX_BATCH_SLICE_IDS,
  MAX_BATCH_SLICE_TOKENS,
  MAX_RECORD_VOTES,
  MIN_SLICE_TOKENS,
  REVIEW_MODES,
  SLICE_FORMATS,
  VOTE_LENSES,
  VOTE_VERDICTS,
  canonicalFileKey,
  locationKey,
  VERIFICATION_STATUSES,
} from "../plugins/code-review/src/types.ts";
import { compactMultilineJson } from "../plugins/code-review/src/server.ts";

const ROOT = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
const PLUGIN_ROOT = join(ROOT, "plugins", "code-review");
const PLUGIN_PACKAGE = JSON.parse(readFileSync(join(PLUGIN_ROOT, "package.json"), "utf8"));
const TOOL_NAMES = ["code_review_inventory", "code_review_slice", "code_review_blast_radius", "code_review_ledger"];
const LATEST_PROTOCOL_VERSION = "2025-06-18";
const TEST_TIMEOUT_MS = 180_000;

// ---- 测试辅助（git 经 execFileSync 参数数组驱动，不经 shell）----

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

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`等待 ${label} 超时（${ms}ms）`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// ---- 极简 JSON-RPC 2.0 stdio 客户端 ----

class RpcClient {
  constructor(child) {
    this.child = child;
    this.nextId = 1;
    this.pending = new Map();
    /** 未匹配到待响应请求的入站消息（含 id:null 的 parse error、通知、以及协议上不该出现的响应）。 */
    this.incoming = [];
    this.waiters = [];
    this.malformed = [];
    this.stderr = "";
    this.exitInfo = null;
    this.spawnError = undefined;
    this.exitPromise = new Promise((resolve) => {
      child.once("exit", (code, signal) => {
        this.exitInfo = { code, signal };
        for (const { id, reject } of this.pending.values()) {
          reject(new Error(`server 进程已退出 code=${code} signal=${signal}\n${this.stderr}`));
        }
        this.pending.clear();
        for (const waiter of this.waiters.splice(0)) waiter.reject(new Error(`server 进程已退出，等待的消息不会到达\n${this.stderr}`));
        resolve(this.exitInfo);
      });
    });
    child.once("error", (error) => {
      this.spawnError = error;
    });
    child.stdout.setEncoding("utf8");
    let buffered = "";
    child.stdout.on("data", (chunk) => {
      buffered += chunk;
      let index = buffered.indexOf("\n");
      while (index >= 0) {
        const line = buffered.slice(0, index);
        buffered = buffered.slice(index + 1);
        index = buffered.indexOf("\n");
        if (line.trim() !== "") this.#onLine(line);
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      this.stderr += chunk;
    });
  }

  #onLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      this.malformed.push(line);
      return;
    }
    const settled = isPlainObject(message) ? this.pending.get(message.id) : undefined;
    if (settled && (Object.hasOwn(message, "result") || Object.hasOwn(message, "error"))) {
      this.pending.delete(message.id);
      settled.resolve(message);
      return;
    }
    const waiter = this.waiters.find((candidate) => candidate.predicate(message));
    if (waiter) {
      this.waiters.splice(this.waiters.indexOf(waiter), 1);
      waiter.resolve(message);
      return;
    }
    this.incoming.push(message);
  }

  #write(raw) {
    return new Promise((resolve, reject) => {
      this.child.stdin.write(raw, (error) => (error ? reject(error) : resolve()));
    });
  }

  /** 发送请求并等待同 id 的响应（JSON-RPC error 也作为响应返回，由调用方断言）。 */
  request(method, params) {
    const id = this.nextId++;
    const message = { jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) };
    return this.#write(`${JSON.stringify(message)}\n`).then(() => this.#awaitResponse(id, method));
  }

  #awaitResponse(id, label) {
    if (this.exitInfo) return Promise.reject(new Error(`server 已退出，无法执行 ${label}\n${this.stderr}`));
    const response = withTimeout(new Promise((resolve, reject) => this.pending.set(id, { id, resolve, reject })), TEST_TIMEOUT_MS, `${label} 响应`);
    // 进程提前退出时立即失败，而不是等到超时
    this.exitPromise.then(() => {
      const entry = this.pending.get(id);
      if (entry) entry.reject(new Error(`server 在响应 ${label} 前退出\n${this.stderr}`));
    });
    return response;
  }

  notify(method, params) {
    return this.#write(`${JSON.stringify({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) })}\n`);
  }

  /** 原样写入一行（用于制造 parse error / 非法请求），并等待下一条满足 predicate 的入站消息。 */
  async rawLineThen(raw, predicate, label) {
    const existing = this.incoming.findIndex(predicate);
    let waiter;
    if (existing >= 0) return this.incoming.splice(existing, 1)[0];
    const promised = withTimeout(new Promise((resolve, reject) => {
      waiter = { predicate, resolve, reject };
      this.waiters.push(waiter);
    }), 30_000, label);
    await this.#write(raw.endsWith("\n") ? raw : `${raw}\n`);
    try {
      return await promised;
    } finally {
      if (waiter) {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
      }
    }
  }

  /** tools/call：协议层必须成功（工具层错误以 isError 结果返回，不会走到 JSON-RPC error）。 */
  async callTool(name, args) {
    const message = await this.request("tools/call", { name, ...(args === undefined ? {} : { arguments: args }) });
    assert.equal(message.error, undefined, `tools/call ${name} 不应返回 JSON-RPC 协议错误: ${JSON.stringify(message.error)}`);
    const result = message.result;
    assert.ok(Array.isArray(result?.content) && result.content.length >= 1, `tools/call ${name} 必须返回 content 数组`);
    assert.equal(result.content[0].type, "text");
    assert.equal(typeof result.content[0].text, "string");
    return result;
  }

  alive() {
    return this.exitInfo === null && this.spawnError === undefined;
  }

  /** 关闭 stdin，等待 server 以退出码 0 正常结束（验证「排空队列后退出」而非崩溃）。 */
  async close() {
    if (this.exitInfo) return this.exitInfo;
    this.child.stdin.end();
    const info = await withTimeout(this.exitPromise, 30_000, "server 退出");
    assert.deepEqual(info, { code: 0, signal: null }, `server 应在 stdin 关闭后以 code=0 退出；stderr=\n${this.stderr}`);
    assert.doesNotMatch(this.stderr, /uncaught|Unhandled|Traceback|Segmentation/i);
    return info;
  }
}

/** 经软链接目录拉起 server（模拟宿主插件链接布局），cwd 同样指向软链接目录。 */
async function startServer(t, { stateDir }) {
  const linkParent = makeTempDir(t, "cr-server-link-");
  const linkRoot = join(linkParent, "code-review");
  symlinkSync(PLUGIN_ROOT, linkRoot, "dir");
  const child = spawn(process.execPath, [join(linkRoot, "src", "server.ts")], {
    cwd: linkRoot,
    env: { ...process.env, CODE_REVIEW_STATE_DIR: stateDir },
    stdio: ["pipe", "pipe", "pipe"],
  });
  await new Promise((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  const client = new RpcClient(child);
  // 给立即崩溃留出时间窗，便于给出带 stderr 的清晰失败信息
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.ok(client.alive(), `server 启动后不应立即退出：${JSON.stringify(client.exitInfo)}\n${client.stderr}`);
  assert.equal(client.stderr, "", `server 启动期不应向 stderr 输出协议外噪声以外的内容:\n${client.stderr}`);
  return client;
}

// ---- schema 形状断言 ----

const JSON_SCHEMA_TYPES = new Set(["object", "array", "string", "integer", "number", "boolean", "null"]);

function expectErrorCode(result, { code, tool, paths = [], message }) {
  assert.equal(result.isError, true, `应返回 isError: true，实际: ${JSON.stringify(result).slice(0, 500)}`);
  assert.ok(isPlainObject(result.structuredContent), "错误结果必须带 structuredContent");
  const error = result.structuredContent.error;
  assert.ok(isPlainObject(error), `structuredContent.error 必须是对象，实际: ${JSON.stringify(error)}`);
  assert.equal(error.code, code, `错误码应为 ${code}，实际: ${JSON.stringify(error)}`);
  if (tool !== undefined) assert.equal(error.tool, tool);
  assert.equal(typeof error.message, "string");
  assert.ok(error.message.length > 0);
  if (message) assert.match(error.message, message);
  if (code === "INVALID_ARGUMENT") {
    assert.ok(Array.isArray(error.details) && error.details.length > 0, "入参校验错误必须带 details[]");
    for (const path of paths) {
      assert.ok(error.details.some((detail) => detail.path === path), `details 应包含路径 "${path}"，实际: ${JSON.stringify(error.details)}`);
      assert.ok(result.content[0].text.includes(path), `content.text 应包含路径 "${path}"，实际:\n${result.content[0].text}`);
    }
  } else {
    assert.equal(result.structuredContent.error.details, undefined, `${code} 不带 details`);
  }
  return error;
}

/** 递归断言 schema 节点形状：对象节点必须 additionalProperties:false 且 required ⊆ properties；每个属性都有 description。 */
function assertStrictSchemaShape(schema, path) {
  assert.ok(isPlainObject(schema), `${path} 必须是对象`);
  if (schema.type !== undefined) assert.ok(JSON_SCHEMA_TYPES.has(schema.type), `${path}.type 非法: ${schema.type}`);
  if (schema.enum !== undefined) {
    assert.ok(Array.isArray(schema.enum) && schema.enum.length > 0, `${path}.enum 必须是非空数组`);
    assert.equal(new Set(schema.enum).size, schema.enum.length, `${path}.enum 不得重复`);
    for (const value of schema.enum) assert.ok(["string", "number", "boolean"].includes(typeof value), `${path}.enum 元素必须是标量`);
  }
  if (schema.minimum !== undefined) assert.equal(typeof schema.minimum, "number");
  if (schema.maximum !== undefined) assert.equal(typeof schema.maximum, "number");
  if (schema.minimum !== undefined && schema.maximum !== undefined) assert.ok(schema.minimum <= schema.maximum, `${path} minimum<=maximum`);
  if (schema.type === "object") {
    assert.equal(schema.additionalProperties, false, `${path} 必须 additionalProperties: false`);
    assert.ok(isPlainObject(schema.properties), `${path}.properties 必须是对象`);
    assert.ok(Array.isArray(schema.required), `${path}.required 必须是数组`);
    for (const key of schema.required) assert.ok(Object.hasOwn(schema.properties, key), `${path}.required[${key}] 必须存在于 properties`);
    for (const [key, sub] of Object.entries(schema.properties)) {
      assert.equal(typeof sub.description, "string", `${path}.properties.${key} 必须带 description`);
      assertStrictSchemaShape(sub, `${path}.properties.${key}`);
    }
  }
  if (schema.type === "array") {
    assert.ok(isPlainObject(schema.items), `${path}.items 必须是 schema 对象`);
    assertStrictSchemaShape(schema.items, `${path}.items`);
  }
  for (const sub of schema.allOf ?? []) assertStrictSchemaShape(sub, `${path}.allOf[]`);
  for (const sub of schema.anyOf ?? []) assertStrictSchemaShape(sub, `${path}.anyOf[]`);
  if (schema.if) assertStrictSchemaShape(schema.if, `${path}.if`);
  if (schema.then) assertStrictSchemaShape(schema.then, `${path}.then`);
}

function numericBounds(property, path) {
  assert.equal(property.type, "integer", `${path} 必须是 integer`);
  return [property.minimum, property.maximum];
}

// ---- 1. initialize 协商 + tools/list schema 契约 ----

test("test_mcp_initialize_and_tools_list_schemas", { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const stateDir = makeTempDir(t, "cr-server-state-");
  const client = await startServer(t, { stateDir });
  try {
    const init = await client.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "cr-e2e", version: "0.0.0" },
    });
    assert.equal(init.jsonrpc, "2.0");
    assert.equal(init.id, 1);
    assert.equal(init.error, undefined);
    assert.equal(init.result.protocolVersion, "2025-06-18", "支持的版本应原样回显");
    assert.deepEqual(init.result.serverInfo, { name: "code-review", version: PLUGIN_PACKAGE.version }, "serverInfo 与 package.json 一致");
    assert.ok(isPlainObject(init.result.capabilities) && isPlainObject(init.result.capabilities.tools), "必须声明 tools 能力");
    assert.equal(typeof init.result.instructions, "string");
    for (const toolName of TOOL_NAMES) assert.ok(init.result.instructions.includes(toolName), `instructions 应提及 ${toolName}`);

    const legacy = await client.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "x", version: "0" } });
    assert.equal(legacy.result.protocolVersion, "2024-11-05");
    const unknownVersion = await client.request("initialize", { protocolVersion: "1999-01-01", capabilities: {}, clientInfo: { name: "x", version: "0" } });
    assert.equal(unknownVersion.result.protocolVersion, LATEST_PROTOCOL_VERSION, "不认识的版本应回落到服务端最新版本");

    // notifications/initialized 是通知：不得有任何响应，且不影响后续请求
    await client.notify("notifications/initialized", {});
    await client.notify("notifications/cancelled", { requestId: 99999, reason: "test" });
    const pong = await client.request("ping");
    assert.deepEqual(pong.result, {});
    assert.equal(pong.id, 4);
    assert.deepEqual(client.incoming, [], "通知不得产生响应，也不得出现无关消息");

    // tools/list：精确 4 个工具
    const listed = await client.request("tools/list");
    assert.equal(listed.error, undefined);
    assert.deepEqual(Object.keys(listed.result), ["tools"], "无分页时只返回 tools");
    const tools = listed.result.tools;
    assert.deepEqual(tools.map((tool) => tool.name), TOOL_NAMES);
    for (const tool of tools) {
      assert.equal(typeof tool.description, "string");
      assert.ok(tool.description.length > 0, `${tool.name} 忺带 description`);
      assert.ok(isPlainObject(tool.annotations), `${tool.name} 应带 annotations`);
      assert.equal(tool.annotations.openWorldHint, false, `${tool.name} 只操作本地仓库`);
      assertStrictSchemaShape(tool.inputSchema, `${tool.name}.inputSchema`);
      assert.equal(tool.inputSchema.type, "object");
      assert.equal(tool.inputSchema.additionalProperties, false);
      assert.ok(Array.isArray(tool.inputSchema.required) && tool.inputSchema.required.length > 0, `${tool.name} 必须声明 required`);
    }

    const [inventory, slice, blast, ledger] = tools;
    assert.deepEqual(inventory.inputSchema.required, ["repoPath", "mode"]);
    assert.deepEqual(Object.keys(inventory.inputSchema.properties).sort(), [
      "base", "effort", "excludeGlobs", "head", "includePaths", "maxSliceTokens", "mode", "relatedRepos", "repoPath", "sinceReviewId",
    ]);
    assert.deepEqual(inventory.inputSchema.properties.mode.enum, [...REVIEW_MODES]);
    assert.deepEqual(inventory.inputSchema.properties.effort.enum, [...EFFORT_LEVELS]);
    assert.deepEqual(numericBounds(inventory.inputSchema.properties.maxSliceTokens, "maxSliceTokens"), [MIN_SLICE_TOKENS, MAX_SLICE_TOKENS]);
    assert.equal(inventory.inputSchema.properties.maxSliceTokens.minimum, 4000);
    assert.equal(inventory.inputSchema.properties.maxSliceTokens.maximum, 48000);
    assert.ok(inventory.inputSchema.properties.maxSliceTokens.description.includes(String(DEFAULT_SLICE_TOKENS)));
    assert.equal(inventory.inputSchema.properties.relatedRepos.type, "array");
    assert.equal(inventory.annotations.readOnlyHint, false, "inventory 落盘台账，不是只读");
    assert.equal(inventory.annotations.idempotentHint, false, "每次 inventory 生成新 reviewId");

    assert.deepEqual(slice.inputSchema.required, ["reviewId"]);
    assert.deepEqual(Object.keys(slice.inputSchema.properties).sort(), ["format", "includeFullFileIfSmall", "maxTokens", "reviewId", "shuffleSeed", "sliceId", "sliceIds"]);
    assert.deepEqual(slice.inputSchema.properties.format.enum, [...SLICE_FORMATS]);
    assert.equal(slice.inputSchema.properties.includeFullFileIfSmall.type, "boolean");
    // sliceId / sliceIds 至少提供一个（anyOf），sliceIds 1..8 项，maxTokens 限定在 MIN..MAX 切片预算内
    assert.deepEqual(slice.inputSchema.anyOf.map((branch) => branch.required?.[0]).sort(), ["sliceId", "sliceIds"]);
    assert.equal(slice.inputSchema.properties.sliceIds.type, "array");
    assert.equal(slice.inputSchema.properties.sliceIds.minItems, 1);
    assert.equal(slice.inputSchema.properties.sliceIds.maxItems, MAX_BATCH_SLICE_IDS);
    assert.equal(slice.inputSchema.properties.sliceIds.items.type, "string");
    assert.deepEqual(numericBounds(slice.inputSchema.properties.maxTokens, "maxTokens"), [MIN_SLICE_TOKENS, MAX_SLICE_TOKENS]);
    assert.ok(slice.inputSchema.properties.maxTokens.description.includes(String(MAX_BATCH_SLICE_TOKENS)), "maxTokens 说明应写明默认总预算上限");
    assert.deepEqual(numericBounds(slice.inputSchema.properties.shuffleSeed, "shuffleSeed"), [0, 0xffffffff]);
    assert.match(slice.inputSchema.properties.reviewId.pattern, /\[A-Za-z0-9\]/);
    assert.equal(slice.annotations.readOnlyHint, true);
    assert.equal(slice.annotations.idempotentHint, true);

    assert.deepEqual(blast.inputSchema.required, ["reviewId"]);
    assert.deepEqual(Object.keys(blast.inputSchema.properties).sort(), [
      "files", "includeGitHistory", "includeSnippets", "maxMatchesPerSymbol", "offset", "repos", "reviewId", "sliceId", "symbols",
    ]);
    assert.equal(blast.inputSchema.properties.files.minItems, 1);
    assert.equal(blast.inputSchema.properties.files.items.type, "string");
    assert.equal(blast.inputSchema.properties.includeSnippets.type, "boolean");
    assert.deepEqual(numericBounds(blast.inputSchema.properties.offset, "offset"), [0, undefined]);
    assert.ok(blast.inputSchema.properties.offset.description.includes("单符号"), "offset 说明应写明仅单符号查询");
    assert.deepEqual(numericBounds(blast.inputSchema.properties.maxMatchesPerSymbol, "maxMatchesPerSymbol"), [MIN_MATCHES_PER_SYMBOL, MAX_MATCHES_PER_SYMBOL]);
    assert.equal(blast.inputSchema.properties.maxMatchesPerSymbol.minimum, 1);
    assert.equal(blast.inputSchema.properties.maxMatchesPerSymbol.maximum, 50);
    assert.ok(blast.inputSchema.properties.maxMatchesPerSymbol.description.includes(String(DEFAULT_MAX_MATCHES_PER_SYMBOL)));
    assert.equal(blast.inputSchema.properties.symbols.minItems, 1);
    assert.equal(blast.inputSchema.properties.repos.minItems, 1);
    assert.ok(Array.isArray(blast.inputSchema.anyOf), "sliceId / symbols 至少一个应以 anyOf 表达");
    const anyOfKeys = blast.inputSchema.anyOf.map((branch) => branch.required?.[0]);
    assert.deepEqual(anyOfKeys.sort(), ["sliceId", "symbols"]);
    assert.equal(blast.annotations.readOnlyHint, true);

    assert.deepEqual(ledger.inputSchema.required, ["action", "reviewId"]);
    assert.deepEqual(Object.keys(ledger.inputSchema.properties).sort(), [
      "action", "coverageEntries", "decisiveLocation", "entries", "findingId", "findingIds", "findings", "includeCoverage", "includeDetails", "lens", "limit", "markResolvedInherited", "minSeverity", "offset", "passId", "rationale",
      "requireVerification", "reviewId", "reviewerModel", "status", "verdict", "voterId", "votes",
    ]);
    const props = ledger.inputSchema.properties;
    assert.deepEqual(props.action.enum, [...LEDGER_ACTIONS]);
    assert.deepEqual([...LEDGER_ACTIONS].slice(-1), ["get_findings"], "get_findings 追加在末尾以保持既有 enum 报错正则兼容");
    assert.deepEqual(props.lens.enum, [...VOTE_LENSES]);
    assert.deepEqual(props.verdict.enum, [...VOTE_VERDICTS]);
    assert.deepEqual(props.status.enum, [...VERIFICATION_STATUSES]);
    assert.equal(props.findingIds.minItems, 1);
    assert.equal(props.findingIds.maxItems, MAX_GET_FINDINGS_IDS);
    assert.equal(props.findingIds.items.type, "string");
    assert.equal(props.includeDetails.type, "boolean");
    assert.equal(props.includeCoverage.type, "boolean");
    assert.deepEqual(numericBounds(props.offset, "offset"), [0, undefined]);
    assert.equal(props.offset.type, "integer");
    assert.deepEqual(numericBounds(props.limit, "limit"), [1, MAX_GET_FINDINGS_LIMIT]);
    assert.deepEqual(props.findings.items.properties.severity.enum, [...FINDING_SEVERITIES]);
    assert.deepEqual(props.findings.items.required, ["file", "startLine", "title", "category", "severity", "description", "evidence"]);
    assert.deepEqual(Object.keys(props.findings.items.properties).sort(), [
      "category", "description", "endLine", "evidence", "file", "repo", "severity", "startLine", "suggestedFix", "title",
    ]);
    assert.deepEqual(props.entries.items.properties.status.enum, ["scanned", "skipped"]);
    assert.deepEqual(Object.keys(props.entries.items.properties).sort(), ["reason", "repo", "status", "target"]);
    assert.deepEqual(props.markResolvedInherited.items.properties.status.enum, [...INHERITED_RESOLUTION_STATUSES]);
    assert.deepEqual(props.decisiveLocation.required, ["file", "line"]);
    assert.deepEqual(Object.keys(props.decisiveLocation.properties).sort(), ["file", "line", "repo"]);
    assert.deepEqual(props.minSeverity.enum, [...FINDING_SEVERITIES]);
    assert.equal(props.requireVerification.type, "boolean");
    // record_votes：votes 1..100 项，每项字段与 record_vote 一致；submit_candidates 可顺带 coverageEntries（与 mark_coverage 的 entries 同形）
    assert.equal(props.votes.type, "array");
    assert.equal(props.votes.minItems, 1);
    assert.equal(props.votes.maxItems, MAX_RECORD_VOTES);
    assert.deepEqual(props.votes.items.required, ["findingId", "lens", "verdict", "decisiveLocation", "rationale"]);
    assert.deepEqual(Object.keys(props.votes.items.properties).sort(), ["decisiveLocation", "findingId", "lens", "rationale", "verdict", "voterId"]);
    assert.deepEqual(props.votes.items.properties.lens.enum, [...VOTE_LENSES]);
    assert.deepEqual(props.votes.items.properties.verdict.enum, [...VOTE_VERDICTS]);
    assert.deepEqual([props.coverageEntries.type, props.coverageEntries.items], [props.entries.type, props.entries.items], "coverageEntries 条目与 mark_coverage 的 entries 同 schema");
    assert.equal(props.coverageEntries.description.includes("submit_candidates"), true);
    // 按 action 的必填字段以 if/then 表达
    const conditional = new Map((ledger.inputSchema.allOf ?? []).map((rule) => [rule.if?.properties?.action?.const, rule.then?.required]));
    assert.deepEqual(conditional.get("mark_coverage"), ["entries"]);
    assert.deepEqual(conditional.get("submit_candidates"), ["passId", "findings"]);
    assert.deepEqual(conditional.get("record_vote"), ["findingId", "lens", "verdict", "decisiveLocation", "rationale"]);
    assert.deepEqual(conditional.get("record_votes"), ["votes"]);
    assert.equal(conditional.get("render_report"), undefined);
    assert.ok(LEDGER_ACTIONS.includes("record_vote") && LEDGER_ACTIONS.includes("record_votes"), "record_vote 保留且新增 record_votes");
    assert.equal(ledger.annotations.readOnlyHint, false);
    assert.equal(ledger.annotations.destructiveHint, false, "台账只写状态目录，不改动被审仓库");

    // schema 本身必须可 JSON 序列化（宿主会把 inputSchema 原样交给模型）
    const reserialized = JSON.parse(JSON.stringify(tools.map((tool) => tool.inputSchema)));
    assert.deepEqual(reserialized, tools.map((tool) => tool.inputSchema));

    // 协议层错误：未知方法 → -32601（响应 id 与请求一致）
    const unknownMethod = await client.request("no/such_method", {});
    assert.equal(unknownMethod.error?.code, -32601);
    assert.equal(unknownMethod.error?.message.includes("no/such_method"), true);
    assert.equal(unknownMethod.id, 6);
    // 协议层错误：非法 JSON 行 → -32700，id 为 null
    const parseError = await client.rawLineThen('{"jsonrpc":"2.0","id":9001,"method":', (message) => message?.error?.code === -32700, "parse error 响应");
    assert.equal(parseError.id, null);
    assert.match(parseError.error.message, /JSON/);
    // 协议层错误：缺 jsonrpc / 非法 id / 批量数组 → -32600
    const noVersion = await client.rawLineThen(JSON.stringify({ id: 9002, method: "ping" }), (message) => message?.id === 9002, "-32600 响应");
    assert.equal(noVersion.error?.code, -32600);
    const badId = await client.rawLineThen(JSON.stringify({ jsonrpc: "2.0", id: { bad: true }, method: "ping" }), (message) => message?.id === null && message?.error?.code === -32600, "-32600 非法 id");
    assert.equal(badId.error?.code, -32600);
    const batch = await client.rawLineThen(JSON.stringify([{ jsonrpc: "2.0", id: 9003, method: "ping" }]), (message) => message?.id === null && message?.error?.code === -32600, "-32600 批量请求");
    assert.equal(batch.error?.code, -32600);
    assert.equal(client.malformed.length, 0, "server 输出必须全部是合法 JSON 行");

    // 空列表方法 + 服务仍存活
    assert.deepEqual((await client.request("resources/list")).result, { resources: [] });
    assert.deepEqual((await client.request("prompts/list")).result, { prompts: [] });
    assert.deepEqual((await client.request("ping")).result, {});
    assert.ok(client.alive());
    assert.equal(client.stderr, "", `正常会话不应有 stderr 输出:\n${client.stderr}`);
  } finally {
    await client.close();
  }
});

// ---- 2. 跨 2 仓完整生命周期 ----

test("test_mcp_full_cross_repo_review_lifecycle", { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const stateDir = makeTempDir(t, "cr-server-state-");
  const repoA = initRepo(makeTempDir(t, "cr-server-repo-a-"));
  const repoB = initRepo(makeTempDir(t, "cr-server-repo-b-"));
  write(repoA, "pricing.ts", "export function computeDiscount(price: number): number {\n  return price;\n}\n");
  commitAll(repoA, "chore: repoA 基线");
  write(repoB, "src/checkout.ts", [
    "// TODO: 迁移完成后改为 computeDiscount(price, rate)", // 注释噪声
    'export const label = "computeDiscount(price, rate)";', // 字符串噪声
    "export function checkout(price: number): number {",
    "  return computeDiscount(price, 1);", // 真实调用（第 4 行）
    "}",
    "",
  ].join("\n"));
  write(repoB, "AGENTS.md", "# repoB\n");
  commitAll(repoB, "chore: repoB 基线");
  // repoA：签名变更（dirty review）
  write(repoA, "pricing.ts", "export function computeDiscount(price: number, rate: number): number {\n  return price * rate;\n}\n");
  const headCommit = git(repoA, "rev-parse", "HEAD");

  const client = await startServer(t, { stateDir });
  try {
    const initialized = await client.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "cr-e2e", version: "0" } });
    assert.equal(initialized.error, undefined);
    await client.notify("notifications/initialized", {});

    // inventory
    const inventoryResult = await client.callTool("code_review_inventory", { repoPath: repoA, mode: "diff", relatedRepos: [repoB], effort: "max" });
    assert.equal(inventoryResult.isError, undefined, JSON.stringify(inventoryResult.structuredContent).slice(0, 800));
    const inventory = inventoryResult.structuredContent;
    assert.deepEqual(JSON.parse(inventoryResult.content[0].text), inventory, "content.text 与 structuredContent 必须一致");
    assert.match(inventory.reviewId, /^r-[0-9a-z]+-[0-9a-f]{6}$/);
    assert.equal(inventory.mode, "diff");
    assert.equal(inventory.effort, "max");
    assert.equal(inventory.repoPath, repoA);
    assert.deepEqual(inventory.relatedRepos, [repoB]);
    assert.equal(inventory.isWorkingTree, true);
    assert.equal(inventory.baseRef, "HEAD");
    assert.equal(inventory.headCommit, headCommit);
    assert.equal(inventory.maxSliceTokens, DEFAULT_SLICE_TOKENS);
    const pricing = inventory.files.find((file) => file.fileRef.path === "pricing.ts");
    assert.ok(pricing, `应包含 pricing.ts，实际: ${JSON.stringify(inventory.files.map((file) => file.fileRef))}`);
    assert.deepEqual(pricing.fileRef, { repo: repoA, path: "pricing.ts" });
    assert.ok(pricing.riskTags.includes("signature_change"));
    assert.ok(pricing.changedSymbols.some((symbol) => symbol.name === "computeDiscount" && symbol.signatureChanged));
    assert.ok(inventory.contextFiles.some((ref) => ref.repo === repoB && ref.path === "AGENTS.md"), "干净的关联仓应提供上下文文件");
    assert.ok(inventory.slices.length >= 1);
    assert.equal(inventory.recommendedStrategy.autoContracted, true, "小变更自动收缩为单路");
    assert.equal(inventory.recommendedStrategy.passes, 1);
    assert.equal(inventory.recommendedStrategy.shuffleSeeds.length, inventory.recommendedStrategy.passes);
    assert.equal(inventory.recommendedStrategy.requireBlastRadius, true, "effort=max 必跑 blast_radius");
    assert.equal(inventory.recommendedStrategy.sweepPass, true);
    assert.equal(inventory.recommendedStrategy.auditOverlay, false);
    for (const seed of inventory.recommendedStrategy.shuffleSeeds) assert.ok(Number.isInteger(seed) && seed >= 0 && seed <= 0xffffffff);
    assert.ok(inventory.coverage.pending > 0, "建账后覆盖应全部 pending");
    assert.equal(inventory.coverage.pending, inventory.coverage.total);
    assert.ok(isPlainObject(inventory.astRuntimeStatus) && ["wasm", "fallback"].includes(inventory.astRuntimeStatus.astMode));
    assert.ok(fileExists(join(stateDir, `${inventory.reviewId}.json`)), `台账应落在 CODE_REVIEW_STATE_DIR: ${readdirSync(stateDir).join(", ")}`);

    // slice（shuffleSeed: 42，确定性）
    const sliceId = inventory.slices[0].sliceId;
    const sliceResult = await client.callTool("code_review_slice", { reviewId: inventory.reviewId, sliceId, shuffleSeed: 42 });
    assert.equal(sliceResult.isError, undefined, JSON.stringify(sliceResult.structuredContent).slice(0, 800));
    const sliced = sliceResult.structuredContent;
    // content.text 为紧凑可读 Markdown（元信息头 + 带行号代码块），不再把整份内容 JSON.stringify 后二次转义
    const sliceText = sliceResult.content[0].text;
    assert.match(sliceText, /^# code_review_slice `/, "content.text 应为 Markdown 切片文本");
    assert.ok(sliceText.includes(`- reviewId: \`${inventory.reviewId}\``), `元信息头应含 reviewId:\n${sliceText.slice(0, 400)}`);
    assert.ok(sliceText.includes(`- sliceId: \`${sliceId}\``));
    assert.ok(sliceText.includes("- shuffleSeed: 42"));
    assert.ok(sliceText.includes(`- estimatedTokens: ${sliced.estimatedTokens}`));
    assert.ok(sliceText.includes("- truncated: false"));
    for (const target of sliced.coverageTargets) assert.ok(sliceText.includes(`\`${target}\``), `元信息头应列出 coverageTarget ${target}`);
    assert.match(sliceText, /\n\s*1\| export function computeDiscount/, "source 块应带行号直接可读");
    assert.ok(!sliceText.includes("\\n"), "不得出现被转义的换行符");
    assert.ok(!/"blocks":|"fileRef":/.test(sliceText), "content.text 不得再是 JSON");
    assert.match(sliceText, /```\n\s*1\| export function computeDiscount[\s\S]*?\n```/, "源码块应以围栏代码块呈现");
    assert.equal(sliced.reviewId, inventory.reviewId);
    assert.equal(sliced.sliceId, sliceId);
    assert.equal(sliced.shuffleSeed, 42);
    assert.equal(sliced.truncated, false);
    assert.ok(sliced.estimatedTokens <= DEFAULT_SLICE_TOKENS);
    assert.ok(sliced.items.some((item) => item.fileRef.path === "pricing.ts" && item.coordinateSpace === "new"));
    assert.deepEqual([...sliced.coverageTargets].sort(), [sliceId, ...inventory.slices[0].parts.map((part) => part.partId)].sort());
    assert.ok(sliced.items.flatMap((item) => item.blocks).some((block) => block.content.includes("computeDiscount")));
    const again = await client.callTool("code_review_slice", { reviewId: inventory.reviewId, sliceId, shuffleSeed: 42 });
    assert.deepEqual(again.structuredContent, sliced, "相同 shuffleSeed 的两次读取必须完全一致");
    const otherSeed = await client.callTool("code_review_slice", { reviewId: inventory.reviewId, sliceId, shuffleSeed: 7, format: "skeleton" });
    assert.equal(otherSeed.structuredContent.shuffleSeed, 7);
    assert.equal(otherSeed.structuredContent.format, "skeleton");
    const fullText = (await client.callTool("code_review_slice", { reviewId: inventory.reviewId, sliceId, format: "full", includeFullFileIfSmall: false })).structuredContent;
    assert.equal(fullText.format, "full");

    // blast_radius（跨仓）
    const blastResult = await client.callTool("code_review_blast_radius", { reviewId: inventory.reviewId, symbols: ["computeDiscount"], includeGitHistory: true });
    assert.equal(blastResult.isError, undefined, JSON.stringify(blastResult.structuredContent).slice(0, 800));
    const blast = blastResult.structuredContent;
    // blast_radius 的 content.text 改为多行紧凑 Markdown（structuredContent 仍为完整 BlastRadiusResult）
    const blastText = blastResult.content[0].text;
    assert.ok(blastText.startsWith("# code_review_blast_radius `"), blastText.slice(0, 200));
    assert.match(blastText, /## computeDiscount/);
    assert.match(blastText, /`src\/checkout\.ts:4`/);
    assert.match(blastText, /```ts[\s\S]*computeDiscount\(price, 1\)/);
    assert.doesNotMatch(blastText, /^\{"reviewId"/m, "不再是单行 JSON");
    const inventoryText = inventoryResult.content[0].text;
    assert.deepEqual(JSON.parse(inventoryText), inventory);
    if (inventoryText.length > 4096) {
      assert.ok(inventoryText.includes("\n"), "大体积 JSON 改为 0 缩进多行，便于宿主落盘后 read(offset/limit) 分页");
      assert.equal(inventoryText, compactMultilineJson(inventory), "jsonText 超过 4096 字符时改用 compactMultilineJson");
      assert.doesNotMatch(inventoryText, /\n {2}"/, "大体积 JSON 不应使用 2 空格缩进浪费 token");
    } else {
      assert.equal(inventoryText, JSON.stringify(inventory, null, 2), "小体积 JSON 仍为 2 空格缩进");
    }
    assert.equal(blast.reviewId, inventory.reviewId);
    assert.deepEqual(blast.reposSearched, [repoA, repoB]);
    assert.equal(blast.symbols.length, 1);
    const [symbol] = blast.symbols;
    assert.equal(symbol.name, "computeDiscount");
    assert.deepEqual(symbol.sourceFile, { repo: repoA, path: "pricing.ts" });
    assert.equal(symbol.signatureChanged, true);
    assert.equal(symbol.truncatedMatches, false);
    assert.equal(symbol.callers.some((caller) => caller.fileRef.repo === repoA && caller.fileRef.path === "pricing.ts" && caller.line === 1), true);
    const crossRepoCaller = symbol.callers.find((caller) => caller.fileRef.repo === repoB);
    assert.deepEqual(crossRepoCaller?.fileRef, { repo: repoB, path: "src/checkout.ts" });
    assert.equal(crossRepoCaller?.line, 4);
    assert.match(crossRepoCaller?.snippet, /computeDiscount\(price, 1\)/);
    if (inventory.astRuntimeStatus.astMode === "wasm") {
      assert.equal(blast.astFiltered, true, "WASM 运行时可用时应经 AST 过滤噪声");
      assert.equal(symbol.callers.length, 2, "注释与字符串噪声应被剔除");
      assert.equal(symbol.filteredOutNoiseCount, 2);
    }
    assert.ok(blast.gitHistory && Array.isArray(blast.gitHistory[canonicalFileKey({ repo: repoB, path: "src/checkout.ts" })]));
    const bySlice = (await client.callTool("code_review_blast_radius", { reviewId: inventory.reviewId, sliceId })).structuredContent;
    assert.ok(bySlice.symbols.some((item) => item.name === "computeDiscount" && item.signatureChanged));
    const onlyB = (await client.callTool("code_review_blast_radius", { reviewId: inventory.reviewId, symbols: ["computeDiscount"], repos: [repoB] })).structuredContent;
    assert.deepEqual(onlyB.reposSearched, [repoB]);
    assert.equal(onlyB.symbols[0].totalRawMatches, 3, "repoB 内注释 / 字符串 / 调用共 3 处原始命中");
    assert.equal(onlyB.symbols[0].callers.length, blast.astFiltered ? 1 : 3);
    assert.equal(onlyB.symbols[0].truncatedMatches, false);
    const truncated = (await client.callTool("code_review_blast_radius", { reviewId: inventory.reviewId, symbols: ["computeDiscount"], maxMatchesPerSymbol: 1 })).structuredContent;
    assert.equal(truncated.symbols[0].truncatedMatches, true);
    assert.equal(truncated.symbols[0].callers.length, 1);
    assert.equal(truncated.symbols[0].totalRawMatches, 4);
    const zero = (await client.callTool("code_review_blast_radius", { reviewId: inventory.reviewId, symbols: ["noSuchSymbolAnywhere"] })).structuredContent;
    assert.deepEqual(zero.symbols[0].callers, []);
    const blastError = await client.callTool("code_review_blast_radius", { reviewId: inventory.reviewId, symbols: ["computeDiscount"], repos: ["/"] });
    expectErrorCode(blastError, { code: "TOOL_ERROR", tool: "code_review_blast_radius", message: /未登记|越界/ });

    // ledger: submit_candidates
    const submitted = await client.callTool("code_review_ledger", {
      action: "submit_candidates",
      reviewId: inventory.reviewId,
      passId: "p1-cr-e2e",
      reviewerModel: "cr-e2e-model",
      findings: [
        {
          file: "pricing.ts",
          startLine: 1,
          endLine: 3,
          title: "computeDiscount 新增 rate 参数但未校验范围",
          category: "correctness",
          severity: "high",
          description: "rate 由调用方传入，负数或 NaN 会直接进入价格计算。",
          evidence: "pricing.ts:2 `return price * rate;`",
          suggestedFix: "在函数入口校验 0 <= rate <= 1。",
        },
      ],
    });
    assert.equal(submitted.isError, undefined, JSON.stringify(submitted.structuredContent).slice(0, 800));
    const submission = submitted.structuredContent;
    assert.equal(submission.action, "submit_candidates");
    assert.deepEqual(JSON.parse(submitted.content[0].text), submission);
    assert.deepEqual(Object.keys(submission).sort(), ["accepted", "action", "merged", "rejected"], "submit_candidates 不再回传完整 state");
    assert.equal(submission.accepted.length, 1);
    assert.deepEqual(Object.keys(submission.accepted[0]).sort(), [
      "endLine",
      "fileRef",
      "findingId",
      "reportedByPasses",
      "severity",
      "startLine",
      "title",
      "verificationStatus",
    ], "accepted[] 为紧凑摘要");
    assert.deepEqual(submission.accepted[0].fileRef, { repo: repoA, path: "pricing.ts" });
    assert.equal(submission.accepted[0].startLine, 1);
    assert.equal(submission.accepted[0].endLine, 3);
    assert.deepEqual(submission.accepted[0].reportedByPasses, ["p1-cr-e2e"]);
    assert.deepEqual(submission.rejected, []);
    assert.deepEqual(submission.merged, []);
    const findingId = submission.accepted[0].findingId;
    assert.match(findingId, /^F-[0-9a-f]{12}/);
    assert.equal(submission.accepted[0].verificationStatus, "unverified");
    // 同 passId 重提幂等
    const resubmitted = (await client.callTool("code_review_ledger", {
      action: "submit_candidates",
      reviewId: inventory.reviewId,
      passId: "p1-cr-e2e",
      findings: [{ file: "pricing.ts", startLine: 1, endLine: 3, title: "computeDiscount 新增 rate 参数但未校验范围", category: "correctness", severity: "high", description: "同 pass 重提", evidence: "pricing.ts:2" }],
    })).structuredContent;
    assert.equal(resubmitted.accepted.length, 0);
    assert.equal(resubmitted.merged.length, 1);
    // 重提合并附带 mergedDetails（同 pass 幂等重提标记 idempotent）
    assert.deepEqual(
      {
        findingId: resubmitted.mergedDetails[0].findingId,
        title: resubmitted.mergedDetails[0].title,
        candidateIndices: resubmitted.mergedDetails[0].candidateIndices,
        matchRule: resubmitted.mergedDetails[0].matchRule,
      },
      { findingId, title: "computeDiscount 新增 rate 参数但未校验范围", candidateIndices: [0], matchRule: "idempotent" },
    );
    // 越界行号进入 rejected[]，不影响进程
    const badLines = (await client.callTool("code_review_ledger", {
      action: "submit_candidates",
      reviewId: inventory.reviewId,
      passId: "p2-cr-e2e",
      findings: [{ file: "pricing.ts", startLine: 1, endLine: 999, title: "越界", category: "correctness", severity: "low", description: "x", evidence: "x" }],
    })).structuredContent;
    assert.equal(badLines.accepted.length, 0);
    assert.equal(badLines.rejected.length, 1);
    assert.deepEqual(Object.keys(badLines.rejected[0]).sort(), ["file", "index", "reason"], "rejected[] 保留 index / file / reason");
    assert.equal(badLines.rejected[0].index, 0);
    assert.equal(badLines.rejected[0].file, "pricing.ts");
    assert.match(badLines.rejected[0].reason, /越界|行数/);

    // ledger: 3× record_vote（三透镜、三个不同 voterId）
    const lenses = ["REACHABILITY", "IMPACT", "DEFENSES"];
    const expectedProgression = [
      { verificationStatus: "unverified", confidence: "unverified" }, // 1 票
      { verificationStatus: "verified", confidence: "medium" }, // 2/2 → 机械封顶 medium
      { verificationStatus: "verified", confidence: "high" }, // 3/3 → high
    ];
    let voted;
    for (const [index, lens] of lenses.entries()) {
      const voteResult = await client.callTool("code_review_ledger", {
        action: "record_vote",
        reviewId: inventory.reviewId,
        findingId,
        lens,
        verdict: "TRUE_POSITIVE",
        decisiveLocation: { file: "pricing.ts", line: 2 },
        rationale: `${lens}: 第 2 行直接使用 rate，无任何校验。`,
        voterId: `v${index + 1}-cr-e2e`,
      });
      assert.equal(voteResult.isError, undefined, JSON.stringify(voteResult.structuredContent).slice(0, 800));
      voted = voteResult.structuredContent;
      // record_vote 返回紧凑摘要（不再回传整条 finding 与 votes 字典）
      assert.deepEqual(Object.keys(voted).sort(), [
        "action",
        "confidence",
        "findingId",
        "fpVotes",
        "lens",
        "revision",
        "totalVotes",
        "tpVotes",
        "verdict",
        "verificationStatus",
      ]);
      assert.equal(voted.action, "record_vote");
      assert.equal(voted.findingId, findingId);
      assert.equal(voted.lens, lens);
      assert.equal(voted.verdict, "TRUE_POSITIVE");
      assert.equal(voted.revision, 1);
      assert.equal(voted.totalVotes, index + 1);
      assert.equal(voted.tpVotes, index + 1);
      assert.equal(voted.fpVotes, 0);
      assert.deepEqual({ verificationStatus: voted.verificationStatus, confidence: voted.confidence }, expectedProgression[index]);
    }
    assert.equal(voted.verificationStatus, "verified");
    assert.equal(voted.confidence, "high", "3/3 TRUE_POSITIVE → high");

    // render_report（覆盖未闭合）：verified 1 条，但 markdown 标 INCOMPLETE_COVERAGE
    const incompleteResult = await client.callTool("code_review_ledger", { action: "render_report", reviewId: inventory.reviewId });
    const incomplete = incompleteResult.structuredContent;
    assert.equal(incomplete.action, "render_report");
    assert.equal(incomplete.verifiedCount, 1);
    assert.equal(incomplete.verifiedFindings.length, 1);
    assert.equal(incompleteResult.content[0].text, incomplete.markdown, "content.text 直接输出 markdown 报告");
    assert.equal(incomplete.coverage.pending, inventory.coverage.total);
    assert.match(incomplete.markdown, /INCOMPLETE_COVERAGE/);
    assert.equal(incompleteResult.content[0].text.startsWith("# 代码审查报告"), true);

    // ledger: mark_coverage（切片返回的 coverageTargets 直接喂入）
    const entries = inventory.slices.flatMap((summary) => [
      { target: summary.sliceId, status: "scanned" },
      ...summary.parts.map((part) => ({ target: part.partId, status: "scanned" })),
    ]);
    const markedResult = await client.callTool("code_review_ledger", { action: "mark_coverage", reviewId: inventory.reviewId, entries });
    const marked = markedResult.structuredContent;
    assert.deepEqual(Object.keys(marked).sort(), ["action", "summary"], "mark_coverage 仅返回 action + summary，不回传完整 state");
    assert.equal(marked.action, "mark_coverage");
    assert.deepEqual(JSON.parse(markedResult.content[0].text), marked);
    assert.equal(marked.summary.pending, 0);
    assert.equal(marked.summary.scanned, marked.summary.total);
    assert.deepEqual(marked.summary.pendingTargets, []);
    const remark = (await client.callTool("code_review_ledger", { action: "mark_coverage", reviewId: inventory.reviewId, entries })).structuredContent;
    assert.deepEqual(remark, marked, "重复标记返回相同摘要");

    // ledger: render_report（最终）
    const reportResult = await client.callTool("code_review_ledger", { action: "render_report", reviewId: inventory.reviewId, requireVerification: true });
    assert.equal(reportResult.isError, undefined, JSON.stringify(reportResult.structuredContent).slice(0, 800));
    const report = reportResult.structuredContent;
    assert.equal(report.action, "render_report");
    assert.equal(reportResult.content[0].text, report.markdown, "content.text 直接输出 markdown 报告，不再二次转义");
    assert.equal(reportResult.content[0].text.startsWith("# 代码审查报告"), true);
    assert.deepEqual(Object.keys(report).sort(), [
      "action",
      "coverage",
      "filteredFalsePositives",
      "markdown",
      "renderedAt",
      "revisionStamp",
      "singleVoterWarnings",
      "unverifiedCount",
      "unverifiedFindings",
      "verifiedCount",
      "verifiedFindings",
    ], "render_report 不回传 state 与大段重复数组");
    assert.equal(report.verifiedCount, 1);
    assert.equal(report.unverifiedCount, 0);
    assert.equal(report.verifiedFindings.length, 1);
    assert.deepEqual(Object.keys(report.verifiedFindings[0]).sort(), [
      "category",
      "confidence",
      "endLine",
      "fileRef",
      "findingId",
      "fpVotes",
      "location",
      "severity",
      "startLine",
      "title",
      "totalVotes",
      "tpVotes",
      "verificationStatus",
    ], "verifiedFindings[] 为紧凑摘要");
    assert.equal(report.verifiedFindings[0].findingId, findingId);
    assert.ok(report.markdown.includes(`\`${findingId}\``), "报告 markdown 每条 finding 显式带 findingId");
    assert.match(report.markdown, new RegExp(`^### 1\\. \\[high\\] \`${findingId}\` computeDiscount 新增 rate 参数但未校验范围$`, "m"));
    assert.deepEqual(report.verifiedFindings[0].fileRef, { repo: repoA, path: "pricing.ts" });
    assert.equal(report.verifiedFindings[0].confidence, "high");
    assert.equal(report.verifiedFindings[0].verificationStatus, "verified");
    assert.equal(report.verifiedFindings[0].tpVotes, 3);
    assert.equal(report.verifiedFindings[0].totalVotes, 3);
    assert.equal(report.verifiedFindings[0].fpVotes, 0);
    assert.equal(report.verifiedFindings[0].location, locationKey({ repo: repoA, path: "pricing.ts" }, 1, 3), "紧凑摘要保留 locationKey 定位串");
    assert.equal(report.unverifiedFindings.length, 0);
    assert.equal(report.filteredFalsePositives, 0);
    assert.deepEqual(report.singleVoterWarnings, []);
    assert.equal(report.coverage.pending, 0);
    assert.equal(report.coverage.total, marked.summary.total);
    assert.doesNotMatch(report.markdown, /INCOMPLETE_COVERAGE/);
    assert.match(report.markdown, /computeDiscount/);
    assert.equal(report.state, undefined, "不再回传 state");
    assert.match(report.revisionStamp, new RegExp(`^${inventory.reviewId.slice(0, 8)}@${headCommit.slice(0, 7)}#r\\d+:[0-9a-f]{8}$`));
    assert.ok(report.markdown.includes(`revisionStamp: \`${report.revisionStamp}\``));
    assert.match(report.renderedAt, /^\d{4}-\d{2}-\d{2}T/);
    // 确定性：同状态重复渲染，revisionStamp 与 markdown 完全一致（renderedAt 为独立元数据）
    const rerendered = (await client.callTool("code_review_ledger", { action: "render_report", reviewId: inventory.reviewId })).structuredContent;
    assert.equal(rerendered.revisionStamp, report.revisionStamp);
    assert.equal(rerendered.markdown, report.markdown);
    assert.deepEqual(rerendered.verifiedFindings, report.verifiedFindings);
    const lenient = (await client.callTool("code_review_ledger", { action: "render_report", reviewId: inventory.reviewId, requireVerification: false, minSeverity: "high" })).structuredContent;
    assert.equal(lenient.revisionStamp, report.revisionStamp, "渲染选项不影响 revisionStamp");

    // ledger: get_findings（Verifier 两步查账）——紧凑索引（status 过滤 + 分页）→ 按 findingIds 批量取详情
    const indexResult = await client.callTool("code_review_ledger", { action: "get_findings", reviewId: inventory.reviewId, status: "verified" });
    assert.equal(indexResult.isError, undefined, JSON.stringify(indexResult.structuredContent).slice(0, 800));
    const index = indexResult.structuredContent;
    assert.equal(index.action, "get_findings");
    const indexText = indexResult.content[0].text;
    assert.ok(indexText.startsWith("# code_review_get_findings `"), "get_findings 的 content.text 直接输出 markdown（不重复进 structuredContent）");
    assert.deepEqual(Object.keys(index).sort(), [
      "action",
      "findings",
      "hasMore",
      "includeDetails",
      "limit",
      "offset",
      "reviewId",
      "revisionStamp",
      "totalMatched",
    ], "get_findings 不回传 state 与 markdown，findings 按模式为紧凑摘要或完整 RenderedFinding");
    assert.equal(index.markdown, undefined);
    assert.deepEqual([index.totalMatched, index.offset, index.limit, index.hasMore, index.includeDetails, index.findings.length], [1, 0, DEFAULT_GET_FINDINGS_LIMIT, false, false, 1]);
    assert.equal(index.findings[0].findingId, findingId);
    assert.equal(index.findings[0].description, undefined, "紧凑索引不含 description / evidence / votes");
    assert.ok(indexText.includes(`| \`${findingId}\` |`), "索引每行带 findingId");
    assert.equal(index.revisionStamp, report.revisionStamp);
    const detailResult = await client.callTool("code_review_ledger", { action: "get_findings", reviewId: inventory.reviewId, findingIds: [findingId] });
    assert.equal(detailResult.isError, undefined, JSON.stringify(detailResult.structuredContent).slice(0, 800));
    const detail = detailResult.structuredContent;
    assert.equal(detail.includeDetails, true, "传 findingIds 默认取详情");
    assert.equal(detail.findings[0].description, "rate 由调用方传入，负数或 NaN 会直接进入价格计算。");
    assert.equal(detail.findings[0].evidence, "pricing.ts:2 `return price * rate;`");
    assert.match(detailResult.content[0].text, new RegExp(`^### 1\\. \\[high\\] \`${findingId}\` computeDiscount 新增 rate 参数但未校验范围$`, "m"), "详情 markdown 复用 renderFindingBlock 且带 findingId");
    assert.match(detailResult.content[0].text, /- 投票明细:/);
    const paged = (await client.callTool("code_review_ledger", { action: "get_findings", reviewId: inventory.reviewId, offset: 5, limit: 1 })).structuredContent;
    assert.deepEqual([paged.totalMatched, paged.offset, paged.limit, paged.hasMore, paged.findings.length], [1, 5, 1, false, 0], "越界分页返回空页而不抛错");
    const missing = await client.callTool("code_review_ledger", { action: "get_findings", reviewId: inventory.reviewId, findingIds: [findingId, "F-000000000000"] });
    expectErrorCode(missing, { code: "TOOL_ERROR", tool: "code_review_ledger", message: /F-000000000000/ });

    // render_report(includeCoverage: false)：省略覆盖率明细表，revisionStamp 与结论不受影响
    const slimResult = await client.callTool("code_review_ledger", { action: "render_report", reviewId: inventory.reviewId, includeCoverage: false });
    assert.equal(slimResult.isError, undefined, JSON.stringify(slimResult.structuredContent).slice(0, 800));
    const slim = slimResult.structuredContent;
    assert.equal(slim.revisionStamp, report.revisionStamp, "includeCoverage 不影响 revisionStamp");
    assert.match(report.markdown, /## 覆盖率明细/);
    assert.doesNotMatch(slim.markdown, /## 覆盖率明细/);
    assert.ok(slim.markdown.includes(`\`${findingId}\``));
    assert.equal(slimResult.content[0].text, slim.markdown);
    assert.deepEqual(slim.coverage, report.coverage);

    // 服务仍存活且响应正常
    assert.deepEqual((await client.request("ping")).result, {});
    assert.ok(client.alive());
    assert.equal(client.stderr, "", `正常会话不应有 stderr 输出:\n${client.stderr}`);
  } finally {
    await client.close();
  }
});

function fileExists(path) {
  try {
    realpathSync(path);
    return true;
  } catch {
    return false;
  }
}

// ---- 3. 非法入参与未知工具：结构化错误、进程存活 ----

test("test_mcp_rejects_invalid_args_and_unknown_tools_cleanly", { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const stateDir = makeTempDir(t, "cr-server-state-");
  const repo = initRepo(makeTempDir(t, "cr-server-repo-"));
  write(repo, "a.ts", "export function alpha(): number {\n  return 1;\n}\n");
  commitAll(repo, "chore: 基线");

  const client = await startServer(t, { stateDir });
  try {
    await client.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "cr-e2e", version: "0" } });
    await client.notify("notifications/initialized", {});

    const finding = { file: "a.ts", startLine: 1, title: "t", category: "correctness", severity: "high", description: "d", evidence: "e" };
    const validVote = { action: "record_vote", reviewId: "r-x", findingId: "F-1", lens: "IMPACT", verdict: "TRUE_POSITIVE", decisiveLocation: { file: "a.ts", line: 1 }, rationale: "r" };
    const inventoryArgs = { repoPath: repo, mode: "diff" };

    /** [工具, 入参, 期望 details 路径, 期望 message 正则] */
    const invalid = [
      // 缺失必填字段
      ["code_review_inventory", { mode: "diff" }, ["repoPath"], /必填/],
      ["code_review_inventory", {}, ["repoPath", "mode"], /必填/],
      ["code_review_inventory", undefined, ["repoPath", "mode"], /必填/],
      ["code_review_slice", { reviewId: "r-x" }, [], /sliceId 或 sliceIds/],
      ["code_review_slice", { reviewId: "r-x", sliceIds: [] }, ["sliceIds"], /至少 1 项/],
      ["code_review_slice", { reviewId: "r-x", sliceIds: Array.from({ length: MAX_BATCH_SLICE_IDS + 1 }, (_, index) => `s-${index}`) }, ["sliceIds"], /最多 8 项/],
      ["code_review_slice", { reviewId: "r-x", sliceIds: [1] }, ["sliceIds[0]"], /string.*number/],
      ["code_review_slice", { reviewId: "r-x", sliceId: "s", sliceIds: ["s", ""] }, ["sliceIds[1]"], /minLength|长度/],
      ["code_review_slice", { reviewId: "r-x", sliceId: "s", maxTokens: MIN_SLICE_TOKENS - 1 }, ["maxTokens"], /4000\.\.48000/],
      ["code_review_slice", { reviewId: "r-x", sliceId: "s", maxTokens: MAX_SLICE_TOKENS + 1 }, ["maxTokens"], /4000\.\.48000/],
      ["code_review_blast_radius", { reviewId: "r-x" }, [], /sliceId 或 symbols/],
      ["code_review_ledger", { reviewId: "r-x" }, ["action"], /必填/],
      // 按 action 的必填字段（if/then）
      ["code_review_ledger", { action: "mark_coverage", reviewId: "r-x" }, ["entries"], /action=mark_coverage/],
      ["code_review_ledger", { action: "submit_candidates", reviewId: "r-x" }, ["passId", "findings"], /action=submit_candidates/],
      ["code_review_ledger", { action: "record_vote", reviewId: "r-x", lens: "IMPACT" }, ["findingId", "verdict", "decisiveLocation", "rationale"], /action=record_vote/],
      ["code_review_ledger", { action: "record_votes", reviewId: "r-x" }, ["votes"], /action=record_votes/],
      ["code_review_ledger", { action: "record_votes", reviewId: "r-x", votes: [] }, ["votes"], /至少 1 项/],
      ["code_review_ledger", { action: "record_votes", reviewId: "r-x", votes: Array.from({ length: MAX_RECORD_VOTES + 1 }, () => ({ ...validVote, action: undefined, reviewId: undefined })) }, ["votes"], /最多 100 项/],
      ["code_review_ledger", { action: "record_votes", reviewId: "r-x", votes: [{ ...validVote, action: undefined, reviewId: undefined, lens: "STYLE" }] }, ["votes[0].lens"], /REACHABILITY \/ IMPACT \/ DEFENSES/],
      ["code_review_ledger", { action: "record_votes", reviewId: "r-x", votes: [{ ...validVote, action: undefined, reviewId: undefined, decisiveLocation: undefined, rationale: undefined }] }, ["votes[0].decisiveLocation", "votes[0].rationale"], /必填/],
      ["code_review_ledger", { action: "record_votes", reviewId: "r-x", votes: [{ ...validVote, action: undefined, reviewId: undefined, verdict: undefined, voter: "x" }] }, ["votes[0].verdict", "votes[0].voter"], /必填[\s\S]*未知属性|未知属性[\s\S]*必填/],
      ["code_review_ledger", { action: "record_votes", reviewId: "r-x", votes: ["REACHABILITY"] }, ["votes[0]"], /object.*string/],
      ["code_review_ledger", { action: "submit_candidates", reviewId: "r-x", passId: "p", findings: [], coverageEntries: [{ target: "a.ts", status: "maybe" }] }, ["coverageEntries[0].status"], /scanned \/ skipped/],
      ["code_review_ledger", { action: "submit_candidates", reviewId: "r-x", passId: "p", findings: [], coverageEntries: "a.ts" }, ["coverageEntries"], /array.*string/],
      // 越界数值
      ["code_review_inventory", { ...inventoryArgs, maxSliceTokens: 100 }, ["maxSliceTokens"], /4000\.\.48000/],
      ["code_review_inventory", { ...inventoryArgs, maxSliceTokens: 48001 }, ["maxSliceTokens"], /4000\.\.48000/],
      ["code_review_inventory", { ...inventoryArgs, maxSliceTokens: 3999.5 }, ["maxSliceTokens"], /integer/],
      ["code_review_inventory", { ...inventoryArgs, maxSliceTokens: "9000" }, ["maxSliceTokens"], /integer.*string/],
      ["code_review_blast_radius", { reviewId: "r-x", symbols: ["a"], maxMatchesPerSymbol: 0 }, ["maxMatchesPerSymbol"], /1\.\.50/],
      ["code_review_blast_radius", { reviewId: "r-x", symbols: ["a"], maxMatchesPerSymbol: 51 }, ["maxMatchesPerSymbol"], /1\.\.50/],
      ["code_review_slice", { reviewId: "r-x", sliceId: "s", shuffleSeed: -1 }, ["shuffleSeed"], /0\.\.4294967295/],
      ["code_review_slice", { reviewId: "r-x", sliceId: "s", shuffleSeed: 4294967296 }, ["shuffleSeed"], /0\.\.4294967295/],
      ["code_review_ledger", { ...validVote, decisiveLocation: { file: "a.ts", line: 0 } }, ["decisiveLocation.line"], />= ?1|1\.\./],
      ["code_review_ledger", { action: "submit_candidates", reviewId: "r-x", passId: "p", findings: [{ ...finding, startLine: 0 }] }, ["findings[0].startLine"], />= ?1|1\.\./],
      // 未知枚举值
      ["code_review_inventory", { ...inventoryArgs, mode: "full" }, ["mode"], /diff \/ audit/],
      ["code_review_inventory", { ...inventoryArgs, effort: "ultra" }, ["effort"], /low \/ medium \/ high \/ max/],
      ["code_review_slice", { reviewId: "r-x", sliceId: "s", format: "diff" }, ["format"], /diff_ast \/ skeleton \/ full/],
      ["code_review_ledger", { action: "delete_everything", reviewId: "r-x" }, ["action"], /mark_coverage \/ submit_candidates \/ record_vote \/ record_votes \/ render_report/],
      ["code_review_ledger", { ...validVote, lens: "STYLE" }, ["lens"], /REACHABILITY \/ IMPACT \/ DEFENSES/],
      ["code_review_ledger", { ...validVote, verdict: "MAYBE" }, ["verdict"], /TRUE_POSITIVE \/ FALSE_POSITIVE/],
      ["code_review_ledger", { action: "mark_coverage", reviewId: "r-x", entries: [{ target: "a.ts", status: "done" }] }, ["entries[0].status"], /scanned \/ skipped/],
      ["code_review_ledger", { action: "submit_candidates", reviewId: "r-x", passId: "p", findings: [{ ...finding, severity: "blocker" }] }, ["findings[0].severity"], /info \/ low \/ medium \/ high \/ critical/],
      ["code_review_ledger", { action: "render_report", reviewId: "r-x", minSeverity: "blocker" }, ["minSeverity"], /info \/ low \/ medium \/ high \/ critical/],
      ["code_review_ledger", { action: "render_report", reviewId: "r-x", markResolvedInherited: [{ findingId: "F-1", status: "gone" }] }, ["markResolvedInherited[0].status"], /resolved \/ still_present \/ dismissed/],
      // get_findings / includeCoverage 新增 schema 键：未知枚举、越界、空数组、类型错误
      ["code_review_ledger", { action: "get_findings", reviewId: "r-x", status: "maybe" }, ["status"], /unverified \/ verified \/ rejected_false_positive/],
      ["code_review_ledger", { action: "get_findings", reviewId: "r-x", offset: -1 }, ["offset"], />= 0/],
      ["code_review_ledger", { action: "get_findings", reviewId: "r-x", offset: 1.5 }, ["offset"], /integer.*number/],
      ["code_review_ledger", { action: "get_findings", reviewId: "r-x", limit: 0 }, ["limit"], /1\.\.200/],
      ["code_review_ledger", { action: "get_findings", reviewId: "r-x", limit: MAX_GET_FINDINGS_LIMIT + 1 }, ["limit"], /1\.\.200/],
      ["code_review_ledger", { action: "get_findings", reviewId: "r-x", findingIds: [] }, ["findingIds"], /至少 1 项/],
      ["code_review_ledger", { action: "get_findings", reviewId: "r-x", findingIds: Array.from({ length: MAX_GET_FINDINGS_IDS + 1 }, (_, index) => `F-${index}`) }, ["findingIds"], /最多 20 项/],
      ["code_review_ledger", { action: "get_findings", reviewId: "r-x", findingIds: ["F-1", ""] }, ["findingIds[1]"], /minLength|长度/],
      ["code_review_ledger", { action: "get_findings", reviewId: "r-x", includeDetails: "yes" }, ["includeDetails"], /boolean.*string/],
      ["code_review_ledger", { action: "render_report", reviewId: "r-x", includeCoverage: 1 }, ["includeCoverage"], /boolean.*number/],
      // 类型错误
      ["code_review_inventory", { ...inventoryArgs, relatedRepos: "/tmp" }, ["relatedRepos"], /array.*string/],
      ["code_review_inventory", { ...inventoryArgs, relatedRepos: [repo, 42] }, ["relatedRepos[1]"], /string.*number/],
      ["code_review_inventory", { ...inventoryArgs, relatedRepos: [""] }, ["relatedRepos[0]"], / minLength |长度/],
      ["code_review_inventory", { ...inventoryArgs, base: "" }, ["base"], /minLength|长度/],
      ["code_review_slice", { reviewId: "r-x", sliceId: "s", includeFullFileIfSmall: "yes" }, ["includeFullFileIfSmall"], /boolean.*string/],
      ["code_review_blast_radius", { reviewId: "r-x", symbols: [] }, ["symbols"], /至少 1 项/],
      ["code_review_blast_radius", { reviewId: "r-x", symbols: ["a"], repos: [] }, ["repos"], /至少 1 项/],
      ["code_review_blast_radius", { reviewId: "r-x", sliceId: "s", symbols: ["a", ""] }, ["symbols[1]"], /minLength|长度/],
      ["code_review_ledger", { action: "mark_coverage", reviewId: "r-x", entries: { target: "a.ts", status: "scanned" } }, ["entries"], /array.*object/],
      ["code_review_ledger", { action: "mark_coverage", reviewId: "r-x", entries: ["a.ts"] }, ["entries[0]"], /object.*string/],
      ["code_review_ledger", { ...validVote, decisiveLocation: "a.ts:1" }, ["decisiveLocation"], /object.*string/],
      ["code_review_ledger", { ...validVote, rationale: "" }, ["rationale"], /minLength|长度/],
      // 未知多余属性（顶层与嵌套）
      ["code_review_slice", { reviewId: "r-x", sliceId: "s", shuffle_seed: 1 }, ["shuffle_seed"], /未知属性[\s\S]*shuffleSeed/],
      ["code_review_inventory", { ...inventoryArgs, maxTokens: 1000 }, ["maxTokens"], /未知属性[\s\S]*maxSliceTokens/],
      ["code_review_inventory", { ...inventoryArgs, repo: repo }, ["repo"], /未知属性[\s\S]*repoPath/],
      ["code_review_ledger", { action: "submit_candidates", reviewId: "r-x", passId: "p", findings: [{ ...finding, startLine: undefined, startline: 1 }] }, ["findings[0].startline", "findings[0].startLine"], /未知属性[\s\S]*startLine/],
      ["code_review_ledger", { ...validVote, decisiveLocation: { file: "a.ts", line: 1, column: 3 } }, ["decisiveLocation.column"], /未知属性[\s\S]*line/],
      ["code_review_ledger", { action: "render_report", reviewId: "r-x", format: "markdown" }, ["format"], /未知属性/],
      // reviewId 形态
      ["code_review_slice", { reviewId: "../etc", sliceId: "s" }, ["reviewId"], /reviewId|字母/],
      ["code_review_ledger", { action: "render_report", reviewId: "has space" }, ["reviewId"], /reviewId|字母/],
    ];

    for (const [name, args, paths, message] of invalid) {
      const before = client.nextId;
      const result = await client.callTool(name, args);
      assert.equal(client.nextId, before + 1, "非法入参不应影响请求序号");
      assert.ok(client.alive(), `${name} 入参 ${JSON.stringify(args)} 之后 server 不得退出\n${client.stderr}`);
      expectErrorCode(result, { code: "INVALID_ARGUMENT", tool: name, paths, message });
    }

    // 未知工具名
    const unknownTool = await client.callTool("code_review_review", { reviewId: "r-x" });
    const unknown = expectErrorCode(unknownTool, { code: "UNKNOWN_TOOL", message: /code_review_review/ });
    for (const toolName of TOOL_NAMES) {
      assert.ok(unknown.message.includes(toolName), `错误信息应列出全部可用工具，缺 ${toolName}`);
      assert.ok(unknownTool.content[0].text.includes(toolName));
    }
    const emptyTool = await client.callTool("", {});
    expectErrorCode(emptyTool, { code: "INVALID_REQUEST", message: /name/ });

    // tools/call 结构非法：缺少 name / arguments 不是对象
    const noName = await client.request("tools/call", { arguments: {} });
    assert.equal(noName.error, undefined);
    expectErrorCode(noName.result, { code: "INVALID_REQUEST", message: /name/ });
    const badArgs = await client.request("tools/call", { name: "code_review_slice", arguments: [] });
    expectErrorCode(badArgs.result, { code: "INVALID_REQUEST", tool: "code_review_slice", message: /arguments/ });
    const stringArgs = await client.request("tools/call", { name: "code_review_slice", arguments: "reviewId" });
    expectErrorCode(stringArgs.result, { code: "INVALID_REQUEST", message: /arguments/ });

    // 业务错误（通过 schema 但被模块拒绝）：同样结构化、不致命
    const noLedger = await client.callTool("code_review_slice", { reviewId: "r-no-such-review", sliceId: "s-1" });
    expectErrorCode(noLedger, { code: "TOOL_ERROR", tool: "code_review_slice", message: /台账|review/ });
    const badTarget = await client.callTool("code_review_ledger", { action: "mark_coverage", reviewId: "r-no-such-review", entries: [{ target: "a.ts", status: "scanned" }] });
    expectErrorCode(badTarget, { code: "TOOL_ERROR", tool: "code_review_ledger" });
    const badRepo = await client.callTool("code_review_inventory", { repoPath: join(repo, "does-not-exist"), mode: "diff" });
    expectErrorCode(badRepo, { code: "TOOL_ERROR", tool: "code_review_inventory" });

    // 错误恢复：之后合法调用照常工作
    assert.deepEqual((await client.request("ping")).result, {});
    const inventory = await client.callTool("code_review_inventory", inventoryArgs);
    assert.equal(inventory.isError, undefined, JSON.stringify(inventory.structuredContent).slice(0, 800));
    assert.match(inventory.structuredContent.reviewId, /^r-/);
    assert.deepEqual(inventory.structuredContent.files.map((file) => file.fileRef.path), ["a.ts"]);
    const report = await client.callTool("code_review_ledger", { action: "render_report", reviewId: inventory.structuredContent.reviewId });
    assert.equal(report.isError, undefined);
    assert.equal(report.structuredContent.verifiedFindings.length, 0);
    assert.equal(report.structuredContent.coverage.pending, 1);
    assert.match(report.structuredContent.markdown, /INCOMPLETE_COVERAGE/);

    assert.ok(client.alive());
    assert.equal(client.stderr, "", `入参错误只应产生结构化 isError，不应输出到 stderr:\n${client.stderr}`);
  } finally {
    await client.close();
  }
});

// ---- 4. 批量原语：sliceIds 一次读多切片、submit_candidates 顺带 coverageEntries、record_votes 一次投全部透镜 ----

test("test_mcp_batch_primitives_sliceIds_coverageEntries_and_record_votes_cut_turns", { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const stateDir = makeTempDir(t, "cr-server-state-batch-");
  const repo = initRepo(makeTempDir(t, "cr-server-repo-batch-"));
  const files = ["pricing.ts", "cart.ts", "shipping.ts", "promo.ts"];
  const source = (name) => `${Array.from({ length: 300 }, (_, index) => `export const ${name}${index + 1} = ${index + 1};`).join("\n")}\n`;
  // 每 5 行改 1 行：AST 扩展块覆盖整个文件，每个文件都超过 MIN_SLICE_TOKENS → 各成一个切片
  const mutateEvery = (text) => text.replace(/= (\d+);/g, (match, value) => (Number(value) % 5 === 0 ? `= ${Number(value) * 10};` : match));
  for (const name of files) write(repo, name, source(name.split(".")[0]));
  commitAll(repo, "chore: 基线");
  for (const name of files) write(repo, name, mutateEvery(source(name.split(".")[0])));

  const client = await startServer(t, { stateDir });
  try {
    await client.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "cr-batch", version: "0" } });
    await client.notify("notifications/initialized", {});

    // ① 批量读切片：一次调用取回全部切片，总输出受 maxTokens 预算保护，content.text 为分节 Markdown
    const inventory = (await client.callTool("code_review_inventory", { repoPath: repo, mode: "diff", maxSliceTokens: MIN_SLICE_TOKENS })).structuredContent;
    assert.ok(inventory.slices.length >= 2, `应装成多个切片（实际 ${inventory.slices.length}）`);
    const reviewId = inventory.reviewId;
    const sliceIds = inventory.slices.map((slice) => slice.sliceId);
    const batch = await client.callTool("code_review_slice", { reviewId, sliceIds, shuffleSeed: 42 });
    assert.equal(batch.isError, undefined, batch.content[0].text.slice(0, 500));
    const data = batch.structuredContent;
    assert.equal(data.reviewId, reviewId);
    assert.deepEqual(data.sliceIds, sliceIds);
    assert.equal(data.slices.length, sliceIds.length);
    assert.equal(data.shuffleSeed, 42);
    assert.equal(data.maxTokens, Math.min(MAX_SLICE_TOKENS, MIN_SLICE_TOKENS * 2, MAX_BATCH_SLICE_TOKENS));
    assert.equal(data.maxTokens, MAX_BATCH_SLICE_TOKENS - 10000, "默认 maxSliceTokens=4000 → 总预算 8000");
    assert.ok(data.estimatedTokens <= data.maxTokens);
    assert.equal(data.truncated, true, "4 个 MIN 切片超过 8000 总预算，必须被截断保护");
    const text = batch.content[0].text;
    assert.match(text, /^# code_review_slice/m);
    for (const slice of data.slices) {
      assert.ok(text.includes(`\`${slice.sliceId}\``), `Markdown 应分节并附 sliceId ${slice.sliceId}`);
      assert.ok(text.includes(slice.coverageTargets[0]), "Markdown 应附各切片的 coverageTargets");
    }
    assert.equal((text.match(/^## /gm) ?? []).length, sliceIds.length + 1, "每个切片一个分节 + 截断说明一节");
    assert.match(text, /截断|预算/);
    // 单 sliceId 100% 兼容：structuredContent 仍是单个 SliceResult（无 slices 键）
    const single = (await client.callTool("code_review_slice", { reviewId, sliceId: sliceIds[0], shuffleSeed: 42 })).structuredContent;
    assert.equal(single.sliceId, sliceIds[0]);
    assert.equal("slices" in single, false);
    assert.equal("maxTokens" in single, false, "单切片不附带批量预算字段");
    assert.deepEqual(single, data.slices[0] , "未截断的首个切片与单独读取一致");
    // 同时给 sliceId 与 sliceIds：结构化 TOOL_ERROR，进程存活
    const both = await client.callTool("code_review_slice", { reviewId, sliceId: sliceIds[0], sliceIds: [sliceIds[0]] });
    expectErrorCode(both, { code: "TOOL_ERROR", tool: "code_review_slice", message: /sliceId 与 sliceIds|只能提供一个/ });

    // ② Detector 收尾：一次 submit_candidates 同时交候选 + 闭合全部覆盖
    const finding = (file, line) => ({ file, startLine: line, endLine: line, title: `${file} 第 ${line} 行常量被改为 100`, category: "correctness", severity: "high", description: "常量被改动", evidence: `${file}:${line}` });
    const submitted = (
      await client.callTool("code_review_ledger", {
        action: "submit_candidates",
        reviewId,
        passId: "p1-batch",
        findings: [finding("pricing.ts", 1), finding("cart.ts", 2)],
        coverageEntries: sliceIds.map((sliceId) => ({ target: sliceId, status: "scanned" })),
      })
    ).structuredContent;
    assert.equal(submitted.action, "submit_candidates");
    assert.equal(submitted.accepted.length, 2);
    assert.deepEqual(Object.keys(submitted).sort(), ["accepted", "action", "coverageSummary", "merged", "rejected"], "传了 coverageEntries 时响应附 coverageSummary");
    assert.deepEqual(submitted.coverageSummary, { total: inventory.coverage.total, scanned: inventory.coverage.total, skipped: 0, pending: 0, pendingTargets: [] });
    const [f1, f2] = submitted.accepted.map((item) => item.findingId);
    // 非法 coverageEntries → 整批 TOOL_ERROR，候选不落盘
    const badCoverage = await client.callTool("code_review_ledger", {
      action: "submit_candidates",
      reviewId,
      passId: "p2-batch",
      findings: [finding("shipping.ts", 3)],
      coverageEntries: [{ target: sliceIds[0], status: "scanned" }, { target: "no-such", status: "scanned" }],
    });
    expectErrorCode(badCoverage, { code: "TOOL_ERROR", tool: "code_review_ledger", message: /未知 coverage target: no-such/ });
    let report = (await client.callTool("code_review_ledger", { action: "render_report", reviewId })).structuredContent;
    assert.equal(report.unverifiedFindings.length + report.verifiedFindings.length, 2, "被拒批次的候选不得落盘");

    // ③ Verifier：一次 record_votes 投满全部透镜，单条非法票进 rejected 不阻断其他票，voterId 由顶层继承
    const votes = [
      { findingId: f1, lens: "REACHABILITY", verdict: "TRUE_POSITIVE", decisiveLocation: { file: "pricing.ts", line: 1 }, rationale: "调用方可达" },
      { findingId: f1, lens: "IMPACT", verdict: "TRUE_POSITIVE", decisiveLocation: { file: "pricing.ts", line: 1 }, rationale: "影响价格" },
      { findingId: f1, lens: "DEFENSES", verdict: "FALSE_POSITIVE", decisiveLocation: { file: "pricing.ts", line: 9999 }, rationale: "越界票" },
      { findingId: f2, lens: "REACHABILITY", verdict: "TRUE_POSITIVE", decisiveLocation: { file: "cart.ts", line: 2 }, rationale: "调用方可达", voterId: "explicit-voter" },
    ];
    const voted = (await client.callTool("code_review_ledger", { action: "record_votes", reviewId, voterId: "verifier-batch", votes })).structuredContent;
    assert.equal(voted.action, "record_votes");
    assert.deepEqual(Object.keys(voted).sort(), ["action", "recorded", "rejected"], "record_votes 不回传 state");
    assert.deepEqual(
      voted.recorded.map((item) => [item.findingId, item.lens, item.verdict, item.revision, item.totalVotes, item.tpVotes, item.fpVotes, item.verificationStatus, item.confidence]),
      [
        [f1, "REACHABILITY", "TRUE_POSITIVE", 1, 1, 1, 0, "unverified", "unverified"],
        [f1, "IMPACT", "TRUE_POSITIVE", 1, 2, 2, 0, "verified", "medium"],
        [f2, "REACHABILITY", "TRUE_POSITIVE", 1, 1, 1, 0, "unverified", "unverified"],
      ],
    );
    assert.equal(voted.rejected.length, 1);
    assert.deepEqual([voted.rejected[0].index, voted.rejected[0].findingId, voted.rejected[0].lens], [2, f1, "DEFENSES"]);
    assert.match(voted.rejected[0].reason, /行号越界/);
    const state = JSON.parse(readFileSync(join(stateDir, `${reviewId}.json`), "utf8"));
    const stored = (id) => state.findings.find((item) => item.findingId === id);
    assert.equal(stored(f1).votes.REACHABILITY.voterId, "verifier-batch", "缺省继承顶层 voterId");
    assert.equal(stored(f2).votes.REACHABILITY.voterId, "explicit-voter");
    assert.equal(stored(f1).votes.DEFENSES, undefined);
    // 单票 record_vote 仍可用并与批量互通：补第三票 → f1 三透镜 2/3 TP → verified medium
    const third = (await client.callTool("code_review_ledger", { action: "record_vote", reviewId, findingId: f1, lens: "DEFENSES", verdict: "TRUE_POSITIVE", decisiveLocation: { file: "pricing.ts", line: 1 }, rationale: "无防线", voterId: "v3" })).structuredContent;
    assert.deepEqual([third.totalVotes, third.tpVotes, third.verificationStatus, third.confidence], [3, 3, "verified", "high"]);

    // ④ 收口：覆盖已全部闭合，报告无 INCOMPLETE_COVERAGE
    report = (await client.callTool("code_review_ledger", { action: "render_report", reviewId })).structuredContent;
    assert.deepEqual([report.coverage.pending, report.coverage.scanned, report.coverage.total], [0, inventory.coverage.total, inventory.coverage.total]);
    assert.ok(!report.markdown.includes("INCOMPLETE_COVERAGE"));
    assert.deepEqual([report.verifiedFindings.length, report.unverifiedFindings.length], [1, 1]);
    // verifier-batch 一个人投了 f1 的两个透镜 → 照常触发单投票者警告（批量接口不绕过透镜独立性检查）
    assert.equal(report.singleVoterWarnings.length, 1, JSON.stringify(report.singleVoterWarnings));
    assert.match(report.singleVoterWarnings[0], /verifier-batch.*2 个透镜/);
    assert.ok(client.alive());
    assert.equal(client.stderr, "", `批量原语不应产生 stderr 噪声:\n${client.stderr}`);
  } finally {
    await client.close();
  }
});

// ---- 5. blast_radius：omittedByFile 省略分布 + files / offset / includeSnippets 下钻 + 超长单行封顶 ----

test("test_blast_radius_omitted_by_file_drill_down_and_long_line_cap", { timeout: TEST_TIMEOUT_MS }, async (t) => {
  assert.equal(MAX_BLAST_SNIPPET_LINE_CHARS, 500);
  assert.equal(MAX_OMITTED_FILES_PER_SYMBOL, 20);
  const stateDir = makeTempDir(t, "cr-server-state-");
  const repo = initRepo(makeTempDir(t, "cr-server-repo-"));
  // 定义 1 处 + 两个文件各 8 处调用 + 1 个含 2000 字符单行的 minified 文件 = 18 处有效命中
  write(repo, "pricing.ts", "export function computeDiscount(price: number): number {\n  return price;\n}\n");
  const callSites = (prefix) => Array.from({ length: 8 }, (_, index) => `export const ${prefix}${index + 1} = (): number => computeDiscount(${index + 1});`).join("\n") + "\n";
  write(repo, "src/a.ts", callSites("a"));
  write(repo, "src/b.ts", callSites("b"));
  write(repo, "src/min.ts", `const m = computeDiscount(1); // ${"x".repeat(2000)}\n`);
  write(repo, "AGENTS.md", "# repo\n");
  commitAll(repo, "chore: baseline");
  const client = await startServer(t, { stateDir });
  const assertOmittedInvariant = (symbol, label) => {
    const listed = (symbol.omittedByFile ?? []).reduce((sum, item) => sum + item.omittedCount, 0);
    assert.equal(
      listed + (symbol.omittedFilesOverflowCallers ?? 0),
      symbol.omittedCallersCount,
      `${label}: sum(omittedByFile.omittedCount) + (omittedFilesOverflowCallers ?? 0) === omittedCallersCount`,
    );
    for (const item of symbol.omittedByFile ?? []) assert.ok(Number.isInteger(item.firstOmittedLine) && item.firstOmittedLine >= 1);
  };
  try {
    const inventoryResult = await client.callTool("code_review_inventory", { repoPath: repo, mode: "audit", effort: "low" });
    assert.equal(inventoryResult.isError, undefined, JSON.stringify(inventoryResult.structuredContent).slice(0, 800));
    const reviewId = inventoryResult.structuredContent.reviewId;
    const call = (args) => client.callTool("code_review_blast_radius", { reviewId, ...args });
    const at = (caller) => `${caller.fileRef.path}:${caller.line}`;

    // ① maxMatchesPerSymbol: 2 触发截断：nextOffset / omittedByFile 与精确不变量；Markdown 顶部「预算省略」+ 每节「省略分布」+ 下钻提示
    const cappedResult = await call({ symbols: ["computeDiscount"], maxMatchesPerSymbol: 2 });
    assert.equal(cappedResult.isError, undefined, JSON.stringify(cappedResult.structuredContent).slice(0, 800));
    const capped = cappedResult.structuredContent;
    assert.equal(capped.symbols.length, 1);
    const symbol = capped.symbols[0];
    assert.equal(symbol.totalRawMatches, 1 + 8 + 8 + 1);
    assert.equal(symbol.filteredOutNoiseCount, 0);
    assert.equal(symbol.truncatedMatches, true);
    assert.deepEqual(symbol.callers.map(at), ["pricing.ts:1", "src/a.ts:1"]);
    assert.equal(symbol.nextOffset, 2);
    assert.equal(symbol.omittedCallersCount, 16, "allValid(18) - skippedByOffset(0) - kept(2)");
    assertOmittedInvariant(symbol, "offset=0");
    assert.deepEqual(
      symbol.omittedByFile.map((item) => [item.fileRef.path, item.omittedCount, item.firstOmittedLine]),
      [
        ["src/a.ts", 7, 2],
        ["src/b.ts", 8, 1],
        ["src/min.ts", 1, 1],
      ],
    );
    assert.equal(symbol.omittedFilesOverflowCount, undefined);
    assert.equal(symbol.omittedFilesOverflowCallers, undefined);
    assert.equal(capped.truncatedOutput, undefined, "未触及总预算时不标 truncatedOutput");
    const text = cappedResult.content[0].text;
    assert.ok(text.startsWith("# code_review_blast_radius `"), text.slice(0, 200));
    assert.match(text, /预算省略/);
    assert.match(text, /### 省略分布（按需下钻）/);
    assert.match(text, /"offset": 2/);
    assert.match(text, /复用原查询.*maxMatchesPerSymbol/);
    assert.match(text, /"files": \["src\/a\.ts"\]/);
    assert.match(text, /includeSnippets/);
    assert.match(text, /```ts\n\s*1: export function computeDiscount/);
    assert.match(text, /签名/);

    // ② offset 分页与越界分页：不抛错且严格满足不变量
    const page2 = (await call({ symbols: ["computeDiscount"], maxMatchesPerSymbol: 2, offset: 2 })).structuredContent.symbols[0];
    assert.deepEqual(page2.callers.map(at), ["src/a.ts:2", "src/a.ts:3"]);
    assert.deepEqual([page2.nextOffset, page2.omittedCallersCount], [4, 14], "offset=2 跳过 2 条后：18 - 2 - 2 = 14");
    assertOmittedInvariant(page2, "offset=2");
    const beyond = (await call({ symbols: ["computeDiscount"], maxMatchesPerSymbol: 2, offset: 999 })).structuredContent.symbols[0];
    assert.deepEqual(beyond.callers, []);
    assert.equal(beyond.nextOffset, undefined);
    assert.equal(beyond.omittedCallersCount, 6, "越界分页时 skippedByOffset = pagePool 长度，仅剩单文件封顶溢出");
    assertOmittedInvariant(beyond, "offset=999");
    assert.deepEqual(
      beyond.omittedByFile.map((item) => [item.fileRef.path, item.omittedCount, item.firstOmittedLine]),
      [
        ["src/a.ts", 3, 6],
        ["src/b.ts", 3, 6],
      ],
    );
    // offset > 0 仅允许单符号查询
    const multi = await call({ symbols: ["computeDiscount", "noSuchSymbolAnywhere"], offset: 1 });
    expectErrorCode(multi, { code: "TOOL_ERROR", tool: "code_review_blast_radius", message: /单符号/ });

    // ③ files 下钻：仅返回该文件且放开单文件 5 处封顶；越界 / 穿越路径直接拒绝（绝不传给 rg）
    const drill = (await call({ symbols: ["computeDiscount"], files: ["src/b.ts"] })).structuredContent;
    const drilled = drill.symbols[0];
    assert.deepEqual(drilled.callers.map((c) => c.fileRef.path), Array(8).fill("src/b.ts"));
    assert.deepEqual(drilled.callers.map((c) => c.line), [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.deepEqual([drilled.totalRawMatches, drilled.filteredOutNoiseCount, drilled.omittedCallersCount, drilled.truncatedMatches, drilled.nextOffset], [8, 0, 0, false, undefined]);
    assert.equal(drilled.omittedByFile, undefined);
    const drillPrefixed = (await call({ symbols: ["computeDiscount"], files: [`${repo}:src/b.ts`] })).structuredContent;
    assert.deepEqual(drillPrefixed.symbols[0].callers, drilled.callers, "repo:relPath 显式带仓前缀等价");
    // files 与 offset 叠加：有 files 时 pagePool = 该文件全部有效调用点
    const drillPaged = (await call({ symbols: ["computeDiscount"], files: ["src/b.ts"], maxMatchesPerSymbol: 3, offset: 2 })).structuredContent.symbols[0];
    assert.deepEqual(drillPaged.callers.map((c) => c.line), [3, 4, 5]);
    assert.deepEqual([drillPaged.nextOffset, drillPaged.omittedCallersCount], [5, 3]);
    assertOmittedInvariant(drillPaged, "files+offset");
    for (const bad of ["/etc/hosts", "../outside.ts", "/nonexistent/dir/x.ts"]) {
      const rejected = await call({ symbols: ["computeDiscount"], files: [bad] });
      expectErrorCode(rejected, { code: "TOOL_ERROR", tool: "code_review_blast_radius", message: /越界|未登记/ });
    }

    // ④ includeSnippets: false：caller 集合不变、snippet 为空串、Markdown 无代码围栏
    const plain = (await call({ symbols: ["computeDiscount"], maxMatchesPerSymbol: 4, includeSnippets: false })).structuredContent.symbols[0];
    const withSnippets = (await call({ symbols: ["computeDiscount"], maxMatchesPerSymbol: 4 })).structuredContent.symbols[0];
    assert.deepEqual(plain.callers.map((c) => [c.fileRef, c.line, c.enclosingSymbol]), withSnippets.callers.map((c) => [c.fileRef, c.line, c.enclosingSymbol]));
    assert.ok(plain.callers.every((c) => c.snippet === ""));
    assert.ok(withSnippets.callers.every((c) => c.snippet.length > 0));
    assert.equal(plain.omittedCallersCount, withSnippets.omittedCallersCount, "省略口径不受 includeSnippets 影响");
    const plainText = (await call({ symbols: ["computeDiscount"], includeSnippets: false })).content[0].text;
    assert.doesNotMatch(plainText, /```/, "includeSnippets=false 时 Markdown 不含代码围栏");

    // ⑤ minified 2000 字符单行：snippet 单行截断到 MAX_BLAST_SNIPPET_LINE_CHARS 并加 …[truncated]，Markdown 任意单行 <= 600
    const minifiedResult = await call({ symbols: ["computeDiscount"], files: ["src/min.ts"] });
    const minified = minifiedResult.structuredContent.symbols[0];
    assert.equal(minified.callers.length, 1);
    assert.ok(minified.callers[0].snippet.includes("…[truncated]"));
    assert.ok(minified.callers[0].snippet.split("\n").every((line) => line.length <= MAX_BLAST_SNIPPET_LINE_CHARS), JSON.stringify(minified.callers[0].snippet.length));
    const minifiedText = minifiedResult.content[0].text;
    assert.ok(minifiedText.includes("…[truncated]"));
    const longest = Math.max(...minifiedText.split("\n").map((line) => line.length));
    assert.ok(longest <= 600, `Markdown 任意单行长度 <= 600，实际 ${longest}`);
    assert.ok(client.alive());
    assert.equal(client.stderr, "", `不应产生 stderr 噪声:\n${client.stderr}`);
  } finally {
    await client.close();
  }
});

// ---- 6. compactMultilineJson：大 JSON 0 缩进多行，消除单行 >50KB 陷阱（MCP content.text 与 CLI --raw-json 共用） ----

test("test_compact_multiline_json_eliminates_single_line_trap_without_indent_bloat", () => {
  // 构造超过 60KB 的模拟 inventory：120 个 files[]，含多字节中文说明与嵌套 changedSymbols[]
  const files = Array.from({ length: 120 }, (_, index) => ({
    fileRef: { repo: "/repos/app", path: `src/module-${String(index).padStart(3, "0")}/handler.ts` },
    status: index % 3 === 0 ? "added" : "modified",
    addedLines: 40 + index,
    deletedLines: 3,
    isBinary: false,
    lineCount: 800 + index * 7,
    astMode: "wasm",
    riskTags: ["signature_change", "hot_path"],
    changedSymbols: Array.from({ length: 6 }, (_, symbolIndex) => ({
      name: `handleCase${symbolIndex + 1}`,
      change: "modified",
      signatureChanged: symbolIndex % 2 === 0,
      oldSignature: `handleCase${symbolIndex + 1}(input: string): Promise<Result${symbolIndex}>`,
      newSignature: `handleCase${symbolIndex + 1}(input: string, ctx: Context): Promise<Result${symbolIndex} | Null>`,
    })),
    symbolCount: 6,
    partIds: [`src/module-${index}/handler.ts#part1`],
    coverageStatus: "pending",
    autoContracted: false,
    note: `第 ${index + 1} 个模块：处理订单结算与优惠叠加，含多字节字符“引号”与【括号】以校验 UTF-8 字节口径`,
  }));
  const payload = { reviewId: "r-big", mode: "audit", effort: "high", files, slices: [], coverage: { total: 120, scanned: 0, skipped: 0, pending: 120 } };
  assert.ok(Buffer.byteLength(JSON.stringify(payload), "utf8") > 60 * 1024, "夹具体积应超过 60KB");
  const text = compactMultilineJson(payload);
  assert.deepEqual(JSON.parse(text), payload, "往返无损");
  assert.doesNotMatch(text, /\n {2}"/, "不使用 2 空格缩进");
  assert.doesNotMatch(text, /\n /, "完全不缩进");
  const lines = text.split("\n");
  assert.ok(lines.length > 100, `总行数 > 100，实际 ${lines.length}`);
  const longest = Math.max(...lines.map((line) => Buffer.byteLength(line, "utf8")));
  assert.ok(longest < 4096, `每一行 UTF-8 字节数 < 4096，实际最长 ${longest}`);
  assert.ok(lines.filter((line) => line.length > 0).every((line) => /^(["{\[\]}]|[:,\]}])/u.test(line)), "0 缩进：每行以结构字符或键名开头");
  // 与单行紧凑 JSON 相比仅多出换行符，无缩进膨胀
  const compact = JSON.stringify(payload);
  assert.equal(Buffer.byteLength(text, "utf8"), Buffer.byteLength(compact, "utf8") + lines.length - 1, "仅多出换行符");

  // 边界：数组含 undefined / Date（toJSON）→ 与 JSON.stringify 语义严格一致
  const edge = { when: new Date("2026-12-07T00:00:00.000Z"), list: [undefined, 1, "x", null, { nested: [undefined, true] }, [undefined]], fn: undefined, missing: undefined };
  assert.deepEqual(JSON.parse(compactMultilineJson(edge)), JSON.parse(JSON.stringify(edge)));
  assert.deepEqual(JSON.parse(compactMultilineJson(edge)), { when: "2026-12-07T00:00:00.000Z", list: [null, 1, "x", null, { nested: [null, true] }, [null]] });
  // 小值仍单行（与 JSON.stringify 完全一致）；maxLineBytes 可调
  assert.equal(compactMultilineJson({ a: 1 }), '{"a":1}');
  assert.equal(compactMultilineJson("str"), '"str"');
  assert.equal(compactMultilineJson(null), "null");
  assert.equal(compactMultilineJson(undefined), "null");
  assert.equal(compactMultilineJson([1, [2, [3]]]), "[1,[2,[3]]]");
  assert.equal(compactMultilineJson({ a: "x".repeat(2100) }, 4096), JSON.stringify({ a: "x".repeat(2100) }), "未超 maxLineBytes 时整体单行");
  assert.deepEqual(compactMultilineJson({ a: "x".repeat(2100) }).split("\n"), ["{", `"a":"${"x".repeat(2100)}"`, "}"], "超 maxLineBytes 的对象换行：键值同行、逐键换行，单字符串值不再拆");
  // 单个超过 3000 字节的字符串值：受 JSON 语法限制只能保留为单行，其余兄弟字段正常换行
  const big = { head: "h", blob: `${"b".repeat(3000)}中文多字节`.repeat(3), tail: { n: 1, m: [1, 2, 3] } };
  const bigText = compactMultilineJson(big);
  assert.deepEqual(JSON.parse(bigText), big, "仍是合法 JSON 且等价");
  const bigLines = bigText.split("\n");
  assert.deepEqual(bigLines.map((line) => line.length < 100), [true, true, false, true, true], "括号与各兄弟字段各自单独成行，仅超长字符串值所在行无法再拆");
  assert.equal(bigLines[0], "{");
  assert.equal(bigLines[4], "}");
  assert.ok(Buffer.byteLength(bigLines[2], "utf8") > 3000, "超长字符串值所在行无法再拆");
  assert.equal(bigLines[3], '"tail":{"n":1,"m":[1,2,3]}', "短嵌套容器保持单行");
  // 多字节：行长按 UTF-8 字节而非 UTF-16 码元计
  const cjk = { k: "中".repeat(700) };
  assert.equal(compactMultilineJson(cjk).split("\n").length, 3, '700 个汉字 = 2100 字节 > 2048 → 换行');
  assert.equal(compactMultilineJson({ k: "中".repeat(600) }), JSON.stringify({ k: "中".repeat(600) }), '600 个汉字 = 1800 字节 ≤ 2048 → 单行');

  // 回归 F-4463f7e71617：超过 maxLineBytes 的稀疏数组仍生成合法 JSON（空洞转为 null）
  const sparse = new Array(2);
  sparse[1] = "x".repeat(3000);
  const sparseText = compactMultilineJson(sparse);
  assert.deepEqual(JSON.parse(sparseText), [null, "x".repeat(3000)], "稀疏数组空洞应按 JSON.stringify 归一为 null");

  // 回归 F-8d8ef22067c7：嵌套 toJSON(key) 仅调用一次、收到正确 key，且返回 undefined 时按 JSON.stringify 省略键
  let toJsonCalls = 0;
  let seenKey = "";
  const withToJson = {
    pad: "y".repeat(2500),
    nested: {
      toJSON(key) {
        toJsonCalls += 1;
        seenKey = key;
        return { kept: key, seq: toJsonCalls };
      },
    },
    dropped: {
      toJSON() {
        return undefined;
      },
    },
  };
  const toJsonText = compactMultilineJson(withToJson);
  assert.equal(toJsonCalls, 1, "toJSON 只应被调用一次");
  assert.equal(seenKey, "nested", "toJSON 应收到实际属性键名");
  assert.deepEqual(JSON.parse(toJsonText), { pad: "y".repeat(2500), nested: { kept: "nested", seq: 1 } });
});
