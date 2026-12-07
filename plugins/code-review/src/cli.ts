#!/usr/bin/env node
/**
 * `plugins/code-review/src/cli.ts` — code-review 插件的薄 CLI 入口（零外部依赖，erasable TypeScript）。
 *
 * 面向未挂载外部 MCP 的只读子代理（如 AGY Swarm `carbon` / `opus`）：直接复用 `server.ts` 导出的 `callTool`，
 * 与 MCP 服务共享同一份 Schema 校验、业务分发与跨进程台账排他锁，读写同一 `reviewId` 的台账，
 * 不需要主 Agent 中继，Detector / Verifier 仍保持独立上下文。
 *
 * 用法：
 *   node <plugin_root>/src/cli.ts <tool> [--json '<json>' | --json-file <path>] [--raw-json]
 *   未传 --json / --json-file 且 stdin 非 TTY 时，从 stdin 读取 JSON（允许尾行无换行；为空视为 `{}`）。
 * 工具名支持短别名（inventory / slice / blast-radius / blast_radius / ledger）与完整名（code_review_*）。
 * 批量原语与 MCP 完全一致：`slice` 可传 `sliceIds` 一次读多个切片；`ledger` 的 `submit_candidates` 可顺带 `coverageEntries`，
 * `record_votes` 可一次提交全部三透镜投票（Verifier 禁止逐条 `record_vote` 串行）；`get_findings` 为只读增量查账。
 * 输出：成功时把 `result.content[0].text`（`--raw-json` 时为 `compactMultilineJson(result.structuredContent)`，0 缩进多行）写到 stdout 并退出 0；
 *      切片 / 影响面 / 报告 / get_findings 的 text 为可读 Markdown，其余为 JSON；
 *      参数错误或 `result.isError` 时把错误信息写到 stderr 并退出 1。stdout 只承载结果，不输出诊断。
 *
 * 注意：Node 版本校验、工具定义自检与 server 完全一致（import `server.ts` 时不会启动 stdio 循环）；
 * 本文件同样仅在直接执行时运行，被 import 时不产生副作用。
 */

import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { callTool, compactMultilineJson } from "./server.ts";

type ToolAlias = "inventory" | "slice" | "blast-radius" | "blast_radius" | "ledger";

/** 短别名 → MCP 工具名；完整工具名原样透传。 */
const ALIASES: Readonly<Record<ToolAlias, string>> = {
  inventory: "code_review_inventory",
  slice: "code_review_slice",
  "blast-radius": "code_review_blast_radius",
  blast_radius: "code_review_blast_radius",
  ledger: "code_review_ledger",
};

const USAGE = [
  "用法：node <plugin_root>/src/cli.ts <tool> [--json '<json>' | --json-file <path>] [--raw-json]",
  "      未传 --json / --json-file 且 stdin 非 TTY 时，从 stdin 读取 JSON 参数",
  "",
  "工具（短别名 → MCP 工具名；完整名 code_review_* 同样可用）：",
  ...Object.entries(ALIASES).map(([alias, name]) => `  ${alias.padEnd(14)} → ${name}`),
  "",
  "批量原语（压缩轮次，推荐）：",
  "  slice   --json '{\"reviewId\":\"r-...\",\"sliceIds\":[\"slice-1\",\"slice-2\"]}'   一次读多个切片（可选 maxTokens 总预算）",
  "  ledger  --json '{\"action\":\"submit_candidates\",...,\"coverageEntries\":[{\"target\":\"slice-1\",\"status\":\"scanned\"}]}'   候选 + 覆盖闭合一次完成",
  "  ledger  --json '{\"action\":\"record_votes\",\"reviewId\":\"r-...\",\"voterId\":\"v\",\"votes\":[{\"findingId\":\"F-...\",\"lens\":\"IMPACT\",\"verdict\":\"TRUE_POSITIVE\",\"decisiveLocation\":{\"file\":\"a.ts\",\"line\":1},\"rationale\":\"...\"}]}'   一次批量投票",
  "",
  "下钻与查账（防宿主截断，输出默认为多行紧凑 Markdown，--raw-json 为 JSON）：",
  "  blast-radius --json '{\"reviewId\":\"r-...\",\"symbols\":[\"computeDiscount\"],\"includeSnippets\":false}'   只看调用方不看 snippet",
  "  blast-radius --json '{\"reviewId\":\"r-...\",\"symbols\":[\"computeDiscount\"],\"files\":[\"src/a.ts\"],\"offset\":20}'   按 omittedByFile 以 files 过滤下钻；offset>0 仅限单个 symbol，nextOffset 给出下一页",
  "  ledger  --json '{\"action\":\"get_findings\",\"reviewId\":\"r-...\",\"status\":\"unverified\",\"offset\":0,\"limit\":50}'   紧凑索引（status / minSeverity 过滤 + 分页）",
  "  ledger  --json '{\"action\":\"get_findings\",\"reviewId\":\"r-...\",\"findingIds\":[\"F-...\"],\"includeDetails\":true}'   按 findingIds（最多 20 个）批量取完整详情",
  "",
  "选项：",
  "  --json <json>      直接给出参数 JSON（单引号包裹，避免 shell 展开）",
  "  --json-file <path> 从文件读取参数 JSON",
  "  --raw-json         成功时输出 structuredContent 的 0 缩进多行紧凑 JSON（默认输出 content[0].text：切片 / 影响面 / 报告 / get_findings 为 Markdown，其余为 JSON）",
  "  --help, -h         显示本帮助",
  "",
  "退出码：0 成功；1 参数错误或工具返回 isError（错误信息在 stderr）",
].join("\n");

class CliUsageError extends Error {}

function fail(message: string): never {
  throw new CliUsageError(message);
}

function resolveToolName(input: string | undefined): string {
  if (input === undefined || input === "") fail(`缺少工具名。\n${USAGE}`);
  if (Object.hasOwn(ALIASES, input)) return ALIASES[input as ToolAlias];
  return input;
}

interface ParsedArgs {
  tool: string;
  jsonLiteral: string | undefined;
  jsonFile: string | undefined;
  rawJson: boolean;
}

function parseArgs(argv: readonly string[]): ParsedArgs | { help: true } {
  const [tool, ...rest] = argv;
  if (tool === undefined || tool === "--help" || tool === "-h") return { help: true };
  let jsonLiteral: string | undefined;
  let jsonFile: string | undefined;
  let rawJson = false;
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === "--help" || arg === "-h") return { help: true };
    const value = (): string => {
      const next = rest[index + 1];
      if (next === undefined || next.startsWith("--")) fail(`选项 ${arg} 需要一个值`);
      index += 1;
      return next;
    };
    if (arg === "--json") jsonLiteral = value();
    else if (arg === "--json-file") jsonFile = value();
    else if (arg === "--raw-json") rawJson = true;
    else fail(`未知参数: ${arg}（参数必须经 --json / --json-file / stdin 传入）\n${USAGE}`);
  }
  if (jsonLiteral !== undefined && jsonFile !== undefined) fail("--json 与 --json-file 只能提供一个");
  return { tool: resolveToolName(tool), jsonLiteral, jsonFile, rawJson };
}

async function readStdinText(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
  return Buffer.concat(chunks).toString("utf8");
}

function parseJsonArguments(text: string, source: string): Record<string, unknown> {
  const trimmed = text.trim();
  if (trimmed === "") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    fail(`${source} 不是合法 JSON: ${(error as Error).message}`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) fail(`${source} 必须是 JSON 对象（实际 ${Array.isArray(parsed) ? "array" : typeof parsed}）`);
  return parsed as Record<string, unknown>;
}

async function main(): Promise<number> {
  const parsed = parseArgs(process.argv.slice(2));
  if ("help" in parsed) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const { tool, jsonLiteral, jsonFile, rawJson } = parsed;
  const args: Record<string, unknown> =
    jsonLiteral !== undefined
      ? parseJsonArguments(jsonLiteral, "--json")
      : jsonFile !== undefined
        ? parseJsonArguments(readFileSync(jsonFile, "utf8"), `--json-file ${jsonFile}`)
        : process.stdin.isTTY
          ? {}
          : parseJsonArguments(await readStdinText(), "stdin");
  const result = await callTool(tool, args);
  const text = result.content[0]?.text ?? "";
  if (result.isError) {
    process.stderr.write(`${text}\n`);
    return 1;
  }
  // --raw-json：0 缩进多行 JSON（与 MCP 大体积 content.text 同一口径），避免单行 >50KB 落盘后无法分页读取
  const output = rawJson ? `${compactMultilineJson(result.structuredContent)}\n` : text.endsWith("\n") ? text : `${text}\n`;
  process.stdout.write(output);
  return 0;
}

/** 与 server.ts / types.ts 一致：仅直接执行时运行；被 import 时不产生副作用。 */
const executedDirectly = (() => {
  try {
    const entry = process.argv[1];
    return typeof entry === "string" && entry !== "" && realpathSync(resolve(entry)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (executedDirectly) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      const message = error instanceof CliUsageError ? error.message : `cli 执行失败：${error instanceof Error ? error.message : String(error)}`;
      process.stderr.write(`${message}\n`);
      process.exitCode = 1;
    },
  );
}
