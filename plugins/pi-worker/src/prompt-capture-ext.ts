/**
 * pi-worker 离线 System Prompt / 工具清单捕获扩展（一次性，仅经 `-e` 显式注入时生效，不进入
 * `pi/extensions/` 自动发现，也不属于 worker 白名单）。
 *
 * 注册零网络本地 provider `__prompt-capture__`：Pi 完成全部真实扩展加载、session_start、MCP 注册与
 * before_agent_start 清洗（含 worker-ext 的 sanitizeWorkerSystemPrompt、pi-dcp、codemode 等）后，
 * 在发往 LLM 前最后一跳的 `streamSimple(model, context, options)` 拦截 TranscriptContext：
 * - `getCurrentSystemPrompt(context.messages)`：最终完整 systemPrompt
 * - `getCurrentTools(context.messages)`：顶层可见工具（每个工具保留 name / description / parameters）
 * - 全部 `role === "system"` 消息的 content 与 sections
 * 原子写入 `PI_PROMPT_CAPTURE_OUT` 指向的 JSON 文件后，立刻返回空 `done` 事件结束本轮
 * （零网络、零 API key、零 token 消耗、不写 session）。
 *
 * 标识常量与 `./launch-spec.ts` 共用，保证离线捕获参数（--provider/--model）与本扩展注册一致。
 */
import { VERSION } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ProviderConfig } from "@earendil-works/pi-coding-agent";
import {
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  getCurrentTools,
} from "@earendil-works/pi-ai";
import type {
  AssistantMessage,
  Message,
  Model,
  SimpleStreamOptions,
  SystemMessage,
  TextContent,
  Tool,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import {
  PROMPT_CAPTURE_API_ID,
  PROMPT_CAPTURE_MODEL_ID,
  PROMPT_CAPTURE_OUT_ENV,
  PROMPT_CAPTURE_PROVIDER_ID,
} from "./launch-spec.ts";

export const PROMPT_CAPTURE_SCHEMA_VERSION = 1;

/** 单条 system 消息的快照：content 已合并为纯文本，sections 保留 Pi 的“null = 移除该段”语义 */
export interface PromptCaptureSystemMessage {
  /** 在 context.messages 中的下标 */
  index: number;
  content: string;
  contentChars: number;
  sections: Array<{ name: string; text: string | null }>;
  toolsAdded: string[];
  toolsRemoved: string[];
}

export interface PromptCaptureTool {
  name: string;
  description: string;
  parameters: unknown;
}

/** 扩展写出的原始捕获记录；stats 与 sections 汇总由 prompt-capture.ts 计算 */
export interface PromptCaptureRecord {
  schemaVersion: number;
  capturedAt: string;
  pid: number;
  piVersion: string;
  cwd: string;
  argv: string[];
  model: { provider: string; id: string; api: string };
  messageCount: number;
  systemMessages: PromptCaptureSystemMessage[];
  systemPrompt: string;
  tools: PromptCaptureTool[];
}

function contentToText(content: string | TextContent[]): string {
  if (typeof content === "string") return content;
  return content
    .filter((part): part is TextContent => part && part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("");
}

function snapshotSystemMessages(messages: readonly Message[]): PromptCaptureSystemMessage[] {
  const snapshots: PromptCaptureSystemMessage[] = [];
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (!message || message.role !== "system") continue;
    const system = message as SystemMessage;
    const sections: PromptCaptureSystemMessage["sections"] = [];
    if (system.sections && typeof system.sections === "object") {
      for (const [name, text] of Object.entries(system.sections)) {
        sections.push({ name, text: typeof text === "string" ? text : null });
      }
    }
    const content = contentToText(system.content);
    snapshots.push({
      index,
      content,
      contentChars: content.length,
      sections,
      toolsAdded: Array.isArray(system.toolsAdded)
        ? system.toolsAdded.map((tool: Tool) => tool.name).filter((name): name is string => typeof name === "string")
        : [],
      toolsRemoved: Array.isArray(system.toolsRemoved)
        ? system.toolsRemoved.map((ref) => ref?.name).filter((name): name is string => typeof name === "string")
        : [],
    });
  }
  return snapshots;
}

function snapshotTools(tools: readonly Tool[]): PromptCaptureTool[] {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    // 只保留发往模型的 JSON Schema 本体；TypeBox 的不可枚举元数据经 JSON 往返自然丢弃
    parameters: tool.parameters ? JSON.parse(JSON.stringify(tool.parameters)) : tool.parameters,
  }));
}

/** 原子写入：先写同目录临时文件并 fsync，再 rename 覆盖目标，读者永远不会看到半截 JSON */
function writeCaptureAtomic(outFile: string, record: PromptCaptureRecord): void {
  const payload = `${JSON.stringify(record, null, 2)}\n`;
  mkdirSync(dirname(outFile), { recursive: true, mode: 0o700 });
  const tmpFile = `${outFile}.${process.pid}.tmp`;
  const fd = openSync(tmpFile, "w", 0o600);
  try {
    writeSync(fd, payload, "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmpFile, outFile);
}

function buildCaptureRecord(model: Model, context: TranscriptContext): PromptCaptureRecord {
  const messages = Array.isArray(context?.messages) ? context.messages : [];
  return {
    schemaVersion: PROMPT_CAPTURE_SCHEMA_VERSION,
    capturedAt: new Date().toISOString(),
    pid: process.pid,
    piVersion: typeof VERSION === "string" ? VERSION : "",
    cwd: process.cwd(),
    argv: process.argv.slice(2),
    model: { provider: model.provider, id: model.id, api: model.api },
    messageCount: messages.length,
    systemMessages: snapshotSystemMessages(messages),
    systemPrompt: getCurrentSystemPrompt(messages),
    tools: snapshotTools(getCurrentTools(messages)),
  };
}

/** 空 assistant 消息：零 content、stopReason=stop、零 usage，让 agent loop 立即结束本轮 */
function emptyAssistantMessage(model: Model): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

function buildProviderConfig(outFile: string): ProviderConfig {
  let captured = false;
  return {
    name: "Prompt Capture",
    api: PROMPT_CAPTURE_API_ID,
    apiKey: "offline-capture",
    baseUrl: "http://127.0.0.1:0",
    models: [
      {
        id: PROMPT_CAPTURE_MODEL_ID,
        name: "Capture",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 200000,
        maxTokens: 8192,
      },
    ],
    // 首次请求即真实首轮请求（before_agent_start 之后、任何工具执行之前），只记录这一次
    streamSimple(model: Model, context: TranscriptContext, _options?: SimpleStreamOptions) {
      if (!captured) {
        captured = true;
        try {
          writeCaptureAtomic(outFile, buildCaptureRecord(model, context));
        } catch (error) {
          process.stderr.write(`[prompt-capture] 写入捕获文件失败: ${(error as Error)?.stack ?? error}\n`);
        }
      } else {
        process.stderr.write("[prompt-capture] 忽略后续 streamSimple 调用（仅记录首轮）\n");
      }
      const message = emptyAssistantMessage(model);
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "start", partial: message });
      stream.push({ type: "done", reason: "stop", message });
      stream.end();
      return stream;
    },
  };
}

export default function promptCaptureExtension(pi: ExtensionAPI): void {
  const outFile = process.env[PROMPT_CAPTURE_OUT_ENV]?.trim();
  if (!outFile) {
    throw new Error(
      `${PROMPT_CAPTURE_OUT_ENV} 未设置：prompt-capture-ext.ts 只能由 prompt-capture.ts / scripts/dump-prompt.ts 经 -e 注入，` +
        "不得加入 pi/extensions/ 或 worker 扩展白名单",
    );
  }
  pi.registerProvider(PROMPT_CAPTURE_PROVIDER_ID, buildProviderConfig(outFile));
}
