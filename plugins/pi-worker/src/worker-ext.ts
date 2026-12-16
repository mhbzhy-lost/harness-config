import {
  extractTextFromContent,
  getSteerCursorPath,
  readSteerCursor,
  readSteerEntriesFromOffset,
  truncateTail,
  writeOutcomeFile,
  writeSteerCursor,
} from "./protocol.ts";
import type { WorkerOutcome } from "./protocol.ts";

export interface PiExtensionContextLike {
  abort?: () => void;
  hasPendingMessages?: () => boolean;
}

export interface PiToolResultLike {
  content: Array<{ type: "text"; text: string }>;
  details?: unknown;
  terminate?: boolean;
}

export interface PiToolDefLike {
  name: string;
  label: string;
  description: string;
  exposure?: "direct" | "codemode" | "deferred" | "model-only";
  parameters: Record<string, unknown>;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: unknown,
    ctx?: PiExtensionContextLike,
  ) => Promise<PiToolResultLike> | PiToolResultLike;
}

export interface PiExtensionApiLike {
  registerTool(def: PiToolDefLike): void;
  on(
    event: string,
    handler: (event: Record<string, unknown>, ctx?: PiExtensionContextLike) => Promise<unknown> | unknown,
  ): void;
  sendUserMessage?: (
    text: string,
    options?: { deliverAs?: "steer" | "followUp" },
  ) => Promise<void> | void;
}

const PI_HARNESS_PREAMBLE =
  "You are a coding assistant running inside pi, a coding agent harness. Help users inspect files, run commands, and modify code.";
const NEUTRAL_PREAMBLE =
  "You are a helpful coding assistant. Help users inspect files, run commands, and modify code.";
const PI_DOCS_SECTION_RE = /\n*<docs>\n[\s\S]*?<\/docs>\n*/;

/**
 * 清洗 Pi 默认系统提示词中与无头 worker 无关的 harness 自身说明（身份声明句与内置 <docs> 段），
 * 保留 <tools>、<rules>、<addendum>（目标项目 AGENTS.md 与 worker 协议）、<skills>、<cwd>、<dcp>、<mcp_servers>。
 */
export function sanitizeWorkerSystemPrompt(systemPrompt: string): string {
  let cleaned = systemPrompt.replace(PI_HARNESS_PREAMBLE, NEUTRAL_PREAMBLE);
  cleaned = cleaned.replace(PI_DOCS_SECTION_RE, "\n\n");
  return cleaned.replace(/\n{3,}/g, "\n\n").trim();
}

export interface RegisterWorkerExtOptions {
  outcomeFile: string;
  /** 运行态实时插话磁盘队列文件（PI_WORKER_STEER_FILE） */
  steerFile?: string;
  /** 队列轮询间隔（默认 250ms，测试可注入小值） */
  steerPollMs?: number;
  setExitCode?: (code: number) => void;
}

// ---------------------------------------------------------------------------
// MCP 工具调用门控（白名单角色的纵深防御）
// ---------------------------------------------------------------------------

/** Pi MCP 工具名前缀：`mcp__<server 名中非 [A-Za-z0-9_] 字符替换为 _>__<tool>` */
const MCP_TOOL_PREFIX = "mcp__";

/** `<plugin>__<server>` 白名单条目 → Pi MCP 工具名前缀 `mcp__<normalized server>__` */
export function toMcpToolPrefix(serverName: string): string {
  return `${MCP_TOOL_PREFIX}${serverName.replace(/[^A-Za-z0-9_]/g, "_")}__`;
}

/**
 * 解析 AGENT_PLUGINS_MCP_ALLOWLIST（与 agent-plugins 的 parseMcpAllowlist 同口径 fail-closed）：
 * - 未设置 / 纯空白 → null：不过滤；
 * - 合法 JSON 字符串数组 → 允许的 MCP 工具名前缀集合（`[]` 即空集合，全部拦截）；
 * - 非法 JSON / 非数组 / 含非字符串或空白元素 → 空集合（fail-closed，绝不 fail-open）。
 */
export function parseMcpToolAllowlist(raw: string | undefined): Set<string> | null {
  if (!raw || raw.trim() === "") return null;
  const failClosed = (): Set<string> => new Set<string>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return failClosed();
  }
  if (!Array.isArray(parsed)) return failClosed();
  const prefixes = new Set<string>();
  for (const item of parsed) {
    if (typeof item !== "string" || item.trim() === "") return failClosed();
    prefixes.add(toMcpToolPrefix(item));
  }
  return prefixes;
}

/** 纯判定：存在白名单且 toolName 为不匹配任一允许前缀的 `mcp__*` 工具时拦截；非 MCP 工具与无白名单时放行 */
export function isMcpToolCallBlocked(toolName: string, allowedPrefixes: ReadonlySet<string> | null): boolean {
  if (allowedPrefixes === null || !toolName.startsWith(MCP_TOOL_PREFIX)) return false;
  for (const prefix of allowedPrefixes) {
    if (toolName.startsWith(prefix)) return false;
  }
  return true;
}

/**
 * 注册 `tool_call` 门控：Pi 1.10.0 的 builtin:mcp 会独立读取 `~/.pi/agent/mcp.json` 与 `.pi/mcp.json`，
 * 这些 server 不经 agent-plugins 的注册期白名单；官方工具管道保证每次 MCP 调用（含 codemode 内调用）
 * 都经过扩展 `tool_call` handler，故在此按 `mcp__<server>__` 前缀二次拦截。
 * 未设置白名单时不注册任何 handler（保持无过滤角色的行为不变）。
 */
export function registerMcpToolCallGate(pi: PiExtensionApiLike, env: NodeJS.ProcessEnv = process.env): void {
  const allowedPrefixes = parseMcpToolAllowlist(env.AGENT_PLUGINS_MCP_ALLOWLIST);
  if (allowedPrefixes === null) return;
  const allowedText = [...allowedPrefixes].join(", ") || "（空，不加载任何 MCP）";
  pi.on("tool_call", (event) => {
    const toolName = typeof event.toolName === "string" ? event.toolName : "";
    if (!isMcpToolCallBlocked(toolName, allowedPrefixes)) return;
    return {
      block: true,
      reason: `MCP 工具 ${toolName} 不在当前角色 mcpServers 白名单内（允许的前缀：${allowedText}），已拦截；如需使用请在 pi_worker_start 的 profile 中显式授权对应 MCP server。`,
    };
  });
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

function findLastAssistantMessage(messages: unknown): Record<string, unknown> | null {
  if (!Array.isArray(messages)) return null;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const item = messages[i];
    if (item && typeof item === "object" && (item as Record<string, unknown>).role === "assistant") {
      return item as Record<string, unknown>;
    }
  }
  return null;
}

export function registerPiWorkerExtension(
  pi: PiExtensionApiLike,
  options: RegisterWorkerExtOptions,
): void {
  const { outcomeFile } = options;
  const setExitCode = options.setExitCode ?? ((code: number) => { process.exitCode = code; });
  const steerFile = options.steerFile?.trim() || undefined;
  const steerCursorFile = steerFile ? getSteerCursorPath(steerFile) : undefined;
  let terminalWritten = false;
  let abortOnTurnEnd = false;
  let forcedErrorExitCode = false;
  let steerTimer: NodeJS.Timeout | null = null;
  const initialCursor = steerCursorFile ? readSteerCursor(steerCursorFile) : { offset: 0, consumedIds: [] };
  let steerOffset = initialCursor.offset;
  const consumedSteerIds = new Set<string>(initialCursor.consumedIds);

  const persistSteerCursor = (): void => {
    if (!steerCursorFile) return;
    try {
      writeSteerCursor(steerCursorFile, {
        offset: steerOffset,
        consumedIds: [...consumedSteerIds],
      });
    } catch {
      // 游标写入失败不阻塞主流程
    }
  };

  const clearSteerTimer = (): void => {
    if (steerTimer) {
      clearInterval(steerTimer);
      steerTimer = null;
    }
  };

  /**
   * 消费未读 steer 队列条目：按字节偏移增量读取并按 id 去重保证每条至多注入一次；
   * 每次游标前进或消费新条目后原子落盘游标，防止同轮 fallback 换进程重放已消费插话；
   * 已写终态（worker_finish / worker_ask_parent / worker_report_blocked）后不再注入。
   * 返回本次是否注入了新消息。
   */
  const consumeSteers = (): boolean => {
    if (!steerFile || terminalWritten || !pi.sendUserMessage) return false;
    const prevOffset = steerOffset;
    const { entries, nextOffset } = readSteerEntriesFromOffset(steerFile, steerOffset);
    steerOffset = nextOffset;
    let injected = false;
    for (const entry of entries) {
      if (consumedSteerIds.has(entry.id)) continue;
      // 先标记后注入：即使注入异常也保证至多消费一次
      consumedSteerIds.add(entry.id);
      try {
        Promise.resolve(pi.sendUserMessage(entry.message, { deliverAs: "steer" })).catch(() => { /* 注入失败忽略 */ });
        injected = true;
      } catch {
        // 同步注入异常忽略
      }
    }
    if (injected || steerOffset !== prevOffset) {
      persistSteerCursor();
    }
    return injected;
  };

  const hasUnconsumedSteers = (): boolean => {
    if (!steerFile || terminalWritten) return false;
    return readSteerEntriesFromOffset(steerFile, steerOffset).entries.some((entry) => !consumedSteerIds.has(entry.id));
  };

  const clearForcedErrorExitCode = (): void => {
    if (forcedErrorExitCode) {
      forcedErrorExitCode = false;
      setExitCode(0);
    }
  };

  const commitTerminal = (outcome: WorkerOutcome): void => {
    writeOutcomeFile(outcomeFile, outcome);
    terminalWritten = true;
    abortOnTurnEnd = true;
    clearSteerTimer();
    clearForcedErrorExitCode();
  };

  pi.registerTool({
    name: "worker_ask_parent",
    label: "worker_ask_parent",
    description:
      "遇到无法自行拍板的需求、架构或权限歧义时调用本工具挂起任务，向父代理提问并等待父代理续跑回复。调用前优先对已闭合探索段执行尾部 compress。",
    exposure: "model-only",
    parameters: {
      type: "object",
      properties: {
        question: { type: "string", description: "需要父代理或用户回答的明确问题" },
        options: {
          type: "array",
          items: { type: "string" },
          description: "可选候选方案列表，便于快速决策",
        },
        summary: { type: "string", description: "截至目前的已完成进展与上下文简述" },
      },
      required: ["question"],
      additionalProperties: false,
    },
    async execute(_toolCallId, params) {
      const question = typeof params.question === "string" ? params.question.trim() : "";
      if (!question) {
        return { content: [{ type: "text", text: "question 不能为空" }] };
      }
      const summary = typeof params.summary === "string" ? params.summary.trim() : "";
      const optionsList = asStringArray(params.options);
      commitTerminal({
        status: "needs_input",
        summary,
        question,
        options: optionsList,
        verifiedCommands: [],
        stopReason: null,
        error: null,
      });
      return {
        content: [
          {
            type: "text",
            text: "已记录挂起问题并准备通知父代理，本轮将在当前 turn 结束时自动挂起退出；请勿再调用其他工具。",
          },
        ],
        details: {},
        terminate: true,
      };
    },
  });

  pi.registerTool({
    name: "worker_report_blocked",
    label: "worker_report_blocked",
    description: "遇到缺少凭据、环境故障或无法绕过的外部阻塞时调用本工具上报并结束当前轮次。",
    exposure: "model-only",
    parameters: {
      type: "object",
      properties: {
        reason: { type: "string", description: "阻塞的具体原因与缺失前提" },
        summary: { type: "string", description: "已完成的部分进展与现状摘要" },
      },
      required: ["reason"],
      additionalProperties: false,
    },
    async execute(_toolCallId, params) {
      const reason = typeof params.reason === "string" ? params.reason.trim() : "";
      if (!reason) {
        return { content: [{ type: "text", text: "reason 不能为空" }] };
      }
      const summary = typeof params.summary === "string" && params.summary.trim()
        ? params.summary.trim()
        : reason;
      commitTerminal({
        status: "blocked",
        summary,
        question: null,
        options: [],
        verifiedCommands: [],
        stopReason: null,
        error: reason,
      });
      return {
        content: [
          {
            type: "text",
            text: "已记录阻塞状态，本轮将在当前 turn 结束时自动退出；请勿再调用其他工具。",
          },
        ],
        details: {},
        terminate: true,
      };
    },
  });

  pi.registerTool({
    name: "worker_finish",
    label: "worker_finish",
    description: "完成委派任务并跑通验收命令后调用本工具提交结构化最终摘要与已验证命令列表。",
    exposure: "model-only",
    parameters: {
      type: "object",
      properties: {
        summary: { type: "string", description: "本次改动与结果的简洁摘要" },
        verifiedCommands: {
          type: "array",
          items: { type: "string" },
          description: "已执行并核验过的命令与结论列表",
        },
      },
      required: ["summary"],
      additionalProperties: false,
    },
    async execute(_toolCallId, params) {
      const summary = typeof params.summary === "string" ? params.summary.trim() : "";
      if (!summary) {
        return { content: [{ type: "text", text: "summary 不能为空" }] };
      }
      commitTerminal({
        status: "done",
        summary,
        question: null,
        options: [],
        verifiedCommands: asStringArray(params.verifiedCommands),
        stopReason: null,
        error: null,
      });
      return {
        content: [
          {
            type: "text",
            text: "已记录完成结果，本轮将在当前 turn 结束时自动退出；请勿再调用其他工具。",
          },
        ],
        details: {},
        terminate: true,
      };
    },
  });

  // 清洗 Pi 内置 <docs> 与 harness 身份声明，保留工具/规则/技能/项目上下文等全部必要段落。
  // worker-ext.ts 位于 -e 白名单末尾，可观测到前置扩展已注入的 sections 与 guidelines。
  pi.on("before_agent_start", (event) => {
    const current = typeof event.systemPrompt === "string" ? event.systemPrompt : "";
    if (!current) return;
    const cleaned = sanitizeWorkerSystemPrompt(current);
    if (cleaned !== current) return { systemPrompt: cleaned };
  });

  // 运行态 steer 消费：轻量 unref 定时器轮询 + 安全时机事件触发，
  // 通过 Pi 原生 deliverAs: "steer" 在当前 turn 工具执行完、下一次 LLM 请求前送达模型。
  if (steerFile) {
    steerTimer = setInterval(consumeSteers, options.steerPollMs ?? 250);
    steerTimer.unref?.();
    pi.on("tool_execution_end", () => {
      consumeSteers();
    });
    pi.on("agent_before_settle", () => {
      consumeSteers();
    });
    pi.on("agent_settled", () => {
      clearSteerTimer();
    });
  }

  pi.on("turn_end", (_event, ctx) => {
    consumeSteers();
    if (abortOnTurnEnd) {
      abortOnTurnEnd = false;
      ctx?.abort?.();
    }
  });

  pi.on("agent_end", (event, ctx) => {
    if (terminalWritten) return;

    // 存在未消费/待处理 steer 时禁止提前写死终态：
    // Pi 会在 agent_end 后继续 drain steering 队列并再次触发 agent_end。
    const injected = consumeSteers();
    if (injected || hasUnconsumedSteers() || ctx?.hasPendingMessages?.() === true) return;

    const lastAssistant = findLastAssistantMessage(event.messages);
    const stopReason = typeof lastAssistant?.stopReason === "string" ? lastAssistant.stopReason : null;
    const errorMessage = typeof lastAssistant?.errorMessage === "string" && lastAssistant.errorMessage
      ? lastAssistant.errorMessage
      : null;

    if (stopReason === "error" || stopReason === "aborted") {
      writeOutcomeFile(outcomeFile, {
        status: "failed",
        summary: "",
        question: null,
        options: [],
        verifiedCommands: [],
        stopReason,
        error: errorMessage ?? stopReason,
      });
      forcedErrorExitCode = true;
      setExitCode(1);
      return;
    }

    const text = lastAssistant ? truncateTail(extractTextFromContent(lastAssistant.content).trim(), 4000) : "";
    writeOutcomeFile(outcomeFile, {
      status: "done",
      summary: text,
      question: null,
      options: [],
      verifiedCommands: [],
      stopReason,
      error: null,
    });
    clearForcedErrorExitCode();
  });
}

export default function piWorkerExtension(pi: PiExtensionApiLike): void {
  // MCP 隔离不依赖协议工具是否启用：只要存在 AGENT_PLUGINS_MCP_ALLOWLIST 就注册 tool_call 门控
  registerMcpToolCallGate(pi, process.env);
  const outcomeFile = process.env.PI_WORKER_OUTCOME_FILE?.trim();
  if (!outcomeFile) return;
  registerPiWorkerExtension(pi, {
    outcomeFile,
    steerFile: process.env.PI_WORKER_STEER_FILE?.trim() || undefined,
  });
}
