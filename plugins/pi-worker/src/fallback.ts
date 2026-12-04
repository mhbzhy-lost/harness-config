import type { WorkerOutcomeStatus } from "./protocol.ts";

export type FallbackCategory =
  | "quota_or_rate_limit"
  | "network_or_upstream"
  | "auth_or_unavailable";

export interface WorkerModelProfile {
  provider?: string;
  model?: string;
  thinking?: string;
}

export interface FallbackAttemptRecord {
  attempt: number;
  round: number;
  provider?: string;
  model?: string;
  thinking?: string;
  category: FallbackCategory;
  error: string;
  timestamp: string;
}

export interface ClassifyFallbackInput {
  cancelled: boolean;
  spawnError: Error | null;
  outcomeStatus: WorkerOutcomeStatus | null;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stopReason: string | null;
  errorMessage: string | null;
  stderr: string;
  sawRetryFailed: boolean;
}

export interface FallbackClassification {
  shouldFallback: boolean;
  category?: FallbackCategory;
  reason: string;
}

const CONTEXT_OVERFLOW_RE =
  /context[_\s-]?length[_\s-]?exceeded|maximum context length|too many tokens|prompt is too long|input is too long|request too large|(?:context|input[\s_-]?token|prompt[\s_-]?token|token)[\s_-]?limit[\s_-]?(?:exceeded|reached)|max(?:imum)?[\s_-]?(?:input[\s_-]?)?tokens?[\s_-]?(?:exceeded|reached|limit)|context window|exceeds(?: the)? context|payload too large|(?:status(?:\s*code)?|http(?:\/\d(?:\.\d)?)?|error|code)[^0-9\n]{0,16}\b413\b|\b413\s+(?:payload|request entity) too large/i;

const QUOTA_OR_RATE_LIMIT_RE =
  /(?:status(?:\s*code)?|http(?:\/\d(?:\.\d)?)?|error|code)[^0-9\n]{0,16}\b429\b|\b429\s+(?:too many|rate|quota|resource|error)|too many requests|rate[\s_-]?limit|insufficient[\s_-]?(?:quota|balance|credit|funds)|credit balance|billing|(?:usage|spending|plan|monthly|daily|weekly|hourly)[\s_-]?limit|exceeded your current quota|quota|resource_exhausted|\bexhausted\b|overloaded(?:_error)?|(?:status(?:\s*code)?|http(?:\/\d(?:\.\d)?)?|error|code)[^0-9\n]{0,16}\b529\b|\b529\s+(?:overloaded|error)|server is busy|too busy|at capacity|\bcapacity\b|throttl(?:ed|ing)|(?:rate|quota|usage|spending|plan|monthly|daily|weekly|hourly|request|credit)[\s_-]?limit[\s_-]?reached|(?:(?:status(?:\s*code)?|http(?:\/\d(?:\.\d)?)?|error|code)[^0-9\n]{0,16}\b402\b|\b402\s+payment)[^\n]{0,80}(?:payment|quota|credit|billing|balance|insufficient)|额度|配额|限流|余额不足|并发超限/i;

const NETWORK_OR_UPSTREAM_RE =
  /fetch failed|\bconnection error\b|connect(?:ion)?[\s_-]?(?:refused|reset|closed|timed?[\s_-]?out|aborted|dropped|terminated|failed)|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE|EPROTO|ERR_TLS|CERT_[A-Z0-9_]+|UNABLE_TO_VERIFY_LEAF_SIGNATURE|socket hang up|network[\s_-]?(?:error|timeout|unreachable)|request[\s_-]?timed?[\s_-]?out|stream[\s_-]?(?:closed|ended|aborted|error|timeout)|UND_ERR_[A-Z0-9_]+|upstream[\s_-]?(?:error|timeout|unavailable|failed|reset)|proxy[\s_-]?error|(?:status(?:\s*code)?|http(?:\/\d(?:\.\d)?)?|error|code)[^0-9\n]{0,16}\b50[0234]\b|\b50[0234]\s+(?:internal server error|bad gateway|service unavailable|gateway time-?out|error)|internal server error|bad gateway|service unavailable|gateway time-?out/i;

const LOCAL_FS_PERMISSION_RE =
  /\b(?:EACCES|EPERM)\b|(?:open|mkdir|unlink|chmod|stat|lstat|scandir|read|write|rename|spawn|exec)[^\n]{0,40}permission denied/i;

const AUTH_OR_UNAVAILABLE_RE =
  /(?:status(?:\s*code)?|http(?:\/\d(?:\.\d)?)?|error|code)[^0-9\n]{0,16}\b40[13]\b|\b40[13]\s+(?:unauthorized|forbidden|authentication|permission|access)|\bunauthorized\b|authentication[\s_-]?(?:failed|error)|invalid[\s_-]?api[\s_-]?key|api[\s_-]?key[\s_-]?(?:missing|invalid|expired|not found|required)|no api key|missing (?:api key|credentials|auth)|token expired|invalid[\s_-]?token|permission[\s_-]?denied|access[\s_-]?denied|account[\s_-]?(?:suspended|disabled|banned)|model[\s_-]?not[\s_-]?found|unknown model|invalid model|model [^\n]{0,60} not (?:found|available|supported|exist)|no model matching|provider[\s_-]?not[\s_-]?found|unknown provider|model is deprecated|model unavailable|not available in your region|unsupported_country_region_territory/i;

const CATEGORY_LABELS: Record<FallbackCategory, string> = {
  quota_or_rate_limit: "额度用满或限流",
  network_or_upstream: "链路或上游服务异常",
  auth_or_unavailable: "鉴权失败或模型不可用",
};

/**
 * 判断一次候选模型执行失败是否应该触发自动顺延。
 * 先拦截绝不顺延的硬条件与上下文超限，再匹配三类可顺延错误，兜底不顺延。
 */
export function classifyFallbackError(input: ClassifyFallbackInput): FallbackClassification {
  if (input.cancelled) {
    return { shouldFallback: false, reason: "cancelled" };
  }
  if (input.spawnError !== null) {
    return { shouldFallback: false, reason: "spawn_error" };
  }
  if (
    input.outcomeStatus === "done"
    || input.outcomeStatus === "needs_input"
    || input.outcomeStatus === "blocked"
  ) {
    return { shouldFallback: false, reason: "terminal_outcome" };
  }
  if (input.signal !== null) {
    return { shouldFallback: false, reason: "terminated_by_signal" };
  }

  const combined = [input.errorMessage?.trim(), input.stderr.trim()].filter(Boolean).join("\n");
  if (!combined && !input.sawRetryFailed && input.exitCode === 0 && input.stopReason !== "error") {
    return { shouldFallback: false, reason: "no_error" };
  }

  if (combined && CONTEXT_OVERFLOW_RE.test(combined)) {
    return { shouldFallback: false, reason: "context_overflow" };
  }

  if (combined && QUOTA_OR_RATE_LIMIT_RE.test(combined)) {
    return { shouldFallback: true, category: "quota_or_rate_limit", reason: "matched_quota_or_rate_limit" };
  }

  if (combined && NETWORK_OR_UPSTREAM_RE.test(combined)) {
    return { shouldFallback: true, category: "network_or_upstream", reason: "matched_network_or_upstream" };
  }

  if (combined && !LOCAL_FS_PERMISSION_RE.test(combined) && AUTH_OR_UNAVAILABLE_RE.test(combined)) {
    return { shouldFallback: true, category: "auth_or_unavailable", reason: "matched_auth_or_unavailable" };
  }

  if (input.sawRetryFailed) {
    return { shouldFallback: true, category: "network_or_upstream", reason: "auto_retry_exhausted" };
  }

  return { shouldFallback: false, reason: "unclassified_error" };
}

/** 按 (provider, model, thinking) 保序去重，保留首次出现 */
export function dedupeModelProfiles(profiles: readonly WorkerModelProfile[]): WorkerModelProfile[] {
  const result: WorkerModelProfile[] = [];
  const seen = new Set<string>();
  for (const item of profiles) {
    const provider = item.provider?.trim() || undefined;
    const model = item.model?.trim() || undefined;
    const thinking = item.thinking?.trim() || undefined;
    const key = `${provider ?? ""}\0${model ?? ""}\0${thinking ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
      ...(thinking ? { thinking } : {}),
    });
  }
  return result;
}

export function formatModelLabel(
  profile: Pick<WorkerModelProfile, "provider" | "model" | "thinking">,
  options: { includeThinking?: boolean } = {},
): string {
  const includeThinking = options.includeThinking ?? true;
  const base = [profile.provider, profile.model].filter(Boolean).join("/") || "默认模型";
  if (includeThinking && profile.thinking) {
    return `${base} (thinking=${profile.thinking})`;
  }
  return base;
}

export function buildFallbackResumePrompt(input: {
  fromModel: string;
  toModel: string;
  category: FallbackCategory;
}): string {
  const reasonLabel = CATEGORY_LABELS[input.category];
  return `上一模型（${input.fromModel}）因${reasonLabel}中断，系统已自动切换至备用模型（${input.toModel}）继续执行。请基于当前会话已有的上下文与已完成进展继续完成原任务，不要重复已经完成的步骤。`;
}

export function formatExhaustedFallbackError(
  attempts: readonly FallbackAttemptRecord[],
  lastError: string,
): string {
  const cleanedLast = lastError.trim() || "agent execution failed";
  if (attempts.length === 0) return cleanedLast;
  const chain = attempts
    .map((item) => {
      const label = formatModelLabel(item, { includeThinking: false });
      return `${label} [${item.category}]`;
    })
    .join(" → ");
  return `已顺延尝试 ${attempts.length} 个模型均失败（${chain}）；最后错误：${cleanedLast}`;
}
