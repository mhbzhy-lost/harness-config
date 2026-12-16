#!/usr/bin/env node
/**
 * 一键导出 pi-worker（或交互式 Pi 对照）离线捕获的最终 System Prompt 与工具清单。
 *
 * 用法：
 *   node plugins/pi-worker/scripts/dump-prompt.ts [--mode worker|worker-readonly|interactive] [--read-only]
 *       [--profile <name>] [--extra-skill <name-or-path>] [--cwd <dir>]
 *       [--format text|json|prompt|tools|sections] [--no-mcp] [--save <path>] [-h]
 *
 * 全程离线：真实 pi 进程在发往 LLM 前被本地捕获 provider 截获，不发起任何 LLM 请求、不消耗 token、
 * 不写 session；参数与环境变量和真实 pi-worker 完全同源（src/launch-spec.ts）。
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CAPTURE_PI_PROMPT_MODES,
  DEFAULT_CAPTURE_TIMEOUT_MS,
  capturePiPrompt,
} from "../src/prompt-capture.ts";
import type { CapturePiPromptMode, CapturedPiPrompt } from "../src/prompt-capture.ts";
import { validateWorkerProfileName } from "../src/profiles.ts";

const FORMATS = ["text", "json", "prompt", "tools", "sections"] as const;
type DumpFormat = (typeof FORMATS)[number];

const HELP = `用法：node plugins/pi-worker/scripts/dump-prompt.ts [options]

离线捕获 pi-worker（或交互式 Pi 对照）发给模型前的最终 System Prompt 与工具清单（零网络、零 token）。

选项：
  --mode <worker|worker-readonly|interactive>  捕获形态（默认 worker）
  --profile <name>                              角色 profile（默认 coding；可为本机 config.json 自定义角色），决定技能面与 MCP 白名单
  --extra-skill <name-or-path>                  在角色技能面之后追加技能，可重复（逃生口）
  --read-only                                   等价于 --mode worker-readonly
  --cwd <dir>                                   目标工作区（默认当前目录）
  --format <text|json|prompt|tools|sections>    输出格式（默认 text）
      text      头部统计 + 顶层可见工具明细 + 分段字节分布 + 完整 systemPrompt
      prompt    仅输出纯净 systemPrompt（方便 diff）
      tools     工具与 schema 字节数明细
      sections  分段名与各段字符数 / 字节数 / 预览
      json      完整结构化 JSON
  --no-mcp                                      关闭 MCP（跳过 builtin:mcp / --no-mcp），加速纯本地调试
  --timeout-ms <n>                              子进程超时毫秒数（默认 ${DEFAULT_CAPTURE_TIMEOUT_MS}）
  --save <path>                                 将输出写入指定文件（0600），同时在 stderr 打印简短摘要
  -h, --help                                    显示本帮助
`;

interface CliOptions {
  mode: CapturePiPromptMode;
  cwd: string | undefined;
  format: DumpFormat;
  includeMcp: boolean;
  timeoutMs: number | undefined;
  save: string | undefined;
  /** 角色 profile 名（未指定时由 capturePiPrompt 按 coding 解析） */
  profile: string | undefined;
  /** --extra-skill 收集的技能名或路径（按出现顺序） */
  extraSkills: string[];
}

function usageError(message: string): never {
  process.stderr.write(`错误: ${message}\n\n${HELP}`);
  process.exit(2);
}

function parseMode(value: unknown): CapturePiPromptMode {
  if (!CAPTURE_PI_PROMPT_MODES.includes(value as CapturePiPromptMode)) {
    usageError(`--mode 必须是 ${CAPTURE_PI_PROMPT_MODES.join(" | ")}`);
  }
  return value as CapturePiPromptMode;
}

/** 从命令行参数解析（供 CLI 与测试复用） */
export function parseCliOptions(argv: readonly string[]): CliOptions {
  let mode: CapturePiPromptMode | undefined;
  let readOnly = false;
  let cwd: string | undefined;
  let format: DumpFormat | undefined;
  let includeMcp = true;
  let timeoutMs: number | undefined;
  let save: string | undefined;
  let profile: string | undefined;
  const extraSkills: string[] = [];

  const takeValue = (flag: string, index: number): string => {
    const value = argv[index + 1];
    if (value === undefined || !value.trim()) usageError(`${flag} 缺少参数值`);
    return value;
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "-h" || arg === "--help") {
      process.stdout.write(HELP);
      process.exit(0);
    } else if (arg === "--mode") {
      mode = parseMode(takeValue("--mode", index));
      index += 1;
    } else if (arg === "--read-only") {
      readOnly = true;
    } else if (arg === "--profile") {
      const name = validateWorkerProfileName(takeValue("--profile", index));
      if (!name) usageError(`profile 名非法: ${argv[index + 1]}（仅允许小写字母、数字、-、_、.）`);
      profile = name;
      index += 1;
    } else if (arg === "--extra-skill") {
      const value = takeValue("--extra-skill", index).trim();
      if (!extraSkills.includes(value)) extraSkills.push(value);
      index += 1;
    } else if (arg === "--cwd") {
      cwd = takeValue("--cwd", index);
      index += 1;
    } else if (arg === "--format") {
      const value = takeValue("--format", index);
      if (!FORMATS.includes(value as DumpFormat)) usageError(`--format 必须是 ${FORMATS.join(" | ")}`);
      format = value as DumpFormat;
      index += 1;
    } else if (arg === "--no-mcp") {
      includeMcp = false;
    } else if (arg === "--timeout-ms") {
      const value = Number(takeValue("--timeout-ms", index));
      if (!Number.isFinite(value) || value <= 0) usageError("--timeout-ms 必须是正整数");
      timeoutMs = value;
      index += 1;
    } else if (arg === "--save") {
      save = takeValue("--save", index);
      index += 1;
    } else {
      usageError(`未知参数: ${arg}`);
    }
  }

  if (readOnly && mode !== undefined && mode !== "worker-readonly") {
    usageError("--read-only 与 --mode 不能同时指定不同的形态");
  }
  return {
    mode: readOnly ? "worker-readonly" : (mode ?? "worker"),
    cwd,
    format: format ?? "text",
    includeMcp,
    timeoutMs,
    save,
    profile,
    extraSkills,
  };
}

function pad(value: string | number, width: number): string {
  const text = String(value);
  return text.length >= width ? text : `${text}${" ".repeat(width - text.length)}`;
}

function truncate(text: string, maxChars: number): string {
  const collapsed = text.trim().replace(/\s+/g, " ");
  return collapsed.length > maxChars ? `${collapsed.slice(0, maxChars)}…` : collapsed;
}

function formatToolsTable(result: CapturedPiPrompt): string {
  const nameWidth = Math.max(4, ...result.tools.map((tool) => tool.name.length));
  const header = `${pad("name", nameWidth)}  ${pad("schemaBytes", 11)}  ${pad("descChars", 9)}  description`;
  const rows = result.tools.map((tool) =>
    `${pad(tool.name, nameWidth)}  ${pad(tool.schemaBytes, 11)}  ${pad(tool.description.length, 9)}  ${truncate(tool.description, 100)}`
  );
  const total = `${pad("合计", nameWidth)}  ${pad(result.stats.totalToolSchemaBytes, 11)}  ${pad(result.tools.reduce((sum, tool) => sum + tool.description.length, 0), 9)}  ${result.stats.toolCount} 个工具，≈${result.stats.estimatedToolsTokens} tokens`;
  return [header, ...rows, total].join("\n");
}

function formatSectionsTable(result: CapturedPiPrompt): string {
  if (result.sections.length === 0) return "（无分段）";
  const nameWidth = Math.max(4, ...result.sections.map((section) => section.name.length));
  const header = `${pad("name", nameWidth)}  ${pad("origin", 11)}  ${pad("chars", 7)}  ${pad("bytes", 7)}  preview`;
  const rows = result.sections.map((section) =>
    `${pad(section.name, nameWidth)}  ${pad(section.origin, 11)}  ${pad(section.chars, 7)}  ${pad(section.bytes, 7)}  ${truncate(section.preview, 100)}`
  );
  return [header, ...rows].join("\n");
}

function formatSummaryLine(result: CapturedPiPrompt): string {
  const { stats } = result;
  const missing = missingSkillsSummary(result);
  return `mode=${result.mode} profile=${result.profile || "-"} pi=${result.piVersion || "?"} 显式技能 ${stats.skillCount} 个；systemPrompt ${stats.systemPromptChars} chars / ${stats.systemPromptBytes} bytes / ≈${stats.estimatedSystemPromptTokens} tokens；工具 ${stats.toolCount} 个 / schema ${stats.totalToolSchemaBytes} bytes / ≈${stats.estimatedToolsTokens} tokens；耗时 ${result.durationMs} ms${missing ? `；${missing}` : ""}`;
}

/** 按格式渲染捕获结果（供 CLI 与测试复用） */
export function renderCapturedPiPrompt(result: CapturedPiPrompt, format: DumpFormat): string {
  switch (format) {
    case "json":
      return `${JSON.stringify(result, null, 2)}\n`;
    case "prompt":
      return result.systemPrompt.endsWith("\n") ? result.systemPrompt : `${result.systemPrompt}\n`;
    case "tools":
      return [`--- 顶层可见工具明细（mode=${result.mode}）---`, missingSkillsSummary(result), formatToolsTable(result), ""].filter(isPresent).join("\n");
    case "sections":
      return [`--- 分段字节分布（mode=${result.mode}）---`, missingSkillsSummary(result), formatSectionsTable(result), ""].filter(isPresent).join("\n");
    case "text":
    default:
      return [
        `=== pi 离线 Prompt 捕获（mode=${result.mode}，profile=${result.profile || "-"}）===`,
        `Pi 版本         : ${result.piVersion || "?"}`,
        `profile         : ${result.profile || "-"}`,
        `显式技能        : ${result.stats.skillCount} 个（经 --skill 传入）`,
        missingSkillsSummary(result) ? `missingSkills    : ${(result.missingSkills ?? []).join(", ")}` : undefined,
        `cwd             : ${result.cwd}`,
        `耗时            : ${result.durationMs} ms（exitCode=${result.exitCode ?? "-"}）`,
        `System Prompt   : ${result.stats.systemPromptChars} chars / ${result.stats.systemPromptBytes} bytes / ≈${result.stats.estimatedSystemPromptTokens} tokens`,
        `工具            : ${result.stats.toolCount} 个，schema 合计 ${result.stats.totalToolSchemaBytes} bytes / ≈${result.stats.estimatedToolsTokens} tokens`,
        `顶层可见工具    : ${result.stats.toolNames.join(", ") || "（无）"}`,
        "",
        "--- 顶层可见工具明细 ---",
        formatToolsTable(result),
        "",
        "--- 分段字节分布 ---",
        formatSectionsTable(result),
        "",
        "--- System Prompt（完整）---",
        result.systemPrompt,
        "",
      ].filter(isPresent).join("\n");
  }
}

/** 非空 missingSkills 的摘要片段（`missingSkills: a, b`）；为空 / 缺省时返回 undefined，不打印 */
function missingSkillsSummary(result: CapturedPiPrompt): string | undefined {
  const missing = result.missingSkills ?? [];
  return missing.length > 0 ? `missingSkills: ${missing.join(", ")}` : undefined;
}

function isPresent<T>(value: T | undefined): value is T {
  return value !== undefined;
}

async function main(argv: readonly string[]): Promise<number> {
  const options = parseCliOptions(argv);
  const result = await capturePiPrompt({
    mode: options.mode,
    cwd: options.cwd,
    includeMcp: options.includeMcp,
    timeoutMs: options.timeoutMs,
    profile: options.profile,
    // 空数组是未传 --extra-skill 的缺省，不传入：interactive 对照不因此被误判为显式指定
    ...(options.extraSkills.length > 0 ? { extraSkills: options.extraSkills } : {}),
  });
  const output = renderCapturedPiPrompt(result, options.format);
  if (options.save) {
    mkdirSync(dirname(options.save), { recursive: true });
    writeFileSync(options.save, output, { encoding: "utf8", mode: 0o600 });
    process.stderr.write(`已写入 ${options.save}（${formatSummaryLine(result)}）\n`);
  } else {
    process.stdout.write(output);
  }
  return 0;
}

const isMain = Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (error) => {
      process.stderr.write(`${(error as Error)?.stack ?? error}\n`);
      process.exitCode = 1;
    },
  );
}
