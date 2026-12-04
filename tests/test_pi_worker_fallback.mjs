import assert from "node:assert/strict";
import test from "node:test";
import {
  buildFallbackResumePrompt,
  classifyFallbackError,
  dedupeModelProfiles,
  formatExhaustedFallbackError,
  formatModelLabel,
} from "../plugins/pi-worker/src/fallback.ts";

function baseInput(overrides = {}) {
  return {
    cancelled: false,
    spawnError: null,
    outcomeStatus: "failed",
    exitCode: 1,
    signal: null,
    stopReason: "error",
    errorMessage: null,
    stderr: "",
    sawRetryFailed: false,
    ...overrides,
  };
}

test("classifyFallbackError: 识别额度/限流/过载类错误为 quota_or_rate_limit", () => {
  const cases = [
    { errorMessage: "HTTP 429 Too Many Requests" },
    { errorMessage: "Error: 429 rate_limit_error" },
    { errorMessage: "RESOURCE_EXHAUSTED: Quota exceeded for quota metric" },
    { errorMessage: "insufficient_quota: You exceeded your current quota" },
    { errorMessage: "rate limit exceeded, please retry later" },
    { errorMessage: "status 529 overloaded_error: Overloaded" },
    { errorMessage: "HTTP 402 Payment Required: insufficient credit balance" },
    { errorMessage: "请求失败：当前账号额度已用完" },
    { stderr: "API error: 余额不足，请充值" },
    { errorMessage: "并发超限，请稍后重试" },
  ];

  for (const overrides of cases) {
    const res = classifyFallbackError(baseInput(overrides));
    assert.equal(res.shouldFallback, true, `预期触发顺延: ${JSON.stringify(overrides)}`);
    assert.equal(res.category, "quota_or_rate_limit", `预期归类 quota_or_rate_limit: ${JSON.stringify(overrides)}`);
  }
});

test("classifyFallbackError: 识别断网/传输/5xx/重试耗尽为 network_or_upstream", () => {
  const cases = [
    { errorMessage: "TypeError: fetch failed" },
    { errorMessage: "read ECONNRESET" },
    { errorMessage: "connect ETIMEDOUT 1.2.3.4:443" },
    { errorMessage: "socket hang up" },
    { errorMessage: "Error: Connection error." },
    { errorMessage: "HTTP 502 Bad Gateway" },
    { errorMessage: "status 503 Service Unavailable" },
    { errorMessage: "504 Gateway Timeout" },
    { errorMessage: "HTTP 500 Internal Server Error" },
    { errorMessage: "upstream gateway returned unexpected empty body", sawRetryFailed: true },
    { errorMessage: "UND_ERR_CONNECT_TIMEOUT" },
  ];

  for (const overrides of cases) {
    const res = classifyFallbackError(baseInput(overrides));
    assert.equal(res.shouldFallback, true, `预期触发顺延: ${JSON.stringify(overrides)}`);
    assert.equal(res.category, "network_or_upstream", `预期归类 network_or_upstream: ${JSON.stringify(overrides)}`);
  }
});

test("classifyFallbackError: 识别鉴权失败与模型/provider 不可用为 auth_or_unavailable", () => {
  const cases = [
    { errorMessage: "HTTP 401 Unauthorized" },
    { errorMessage: "status 403 Forbidden" },
    { errorMessage: "invalid_api_key: Incorrect API key provided" },
    { stderr: "No API key found for provider example-provider" },
    { stderr: "Model not found: provider-a/missing-model" },
    { stderr: "Unknown provider: nonexistent" },
    { errorMessage: "unsupported_country_region_territory" },
    { errorMessage: "Your token expired, please re-authenticate" },
  ];

  for (const overrides of cases) {
    const res = classifyFallbackError(baseInput(overrides));
    assert.equal(res.shouldFallback, true, `预期触发顺延: ${JSON.stringify(overrides)}`);
    assert.equal(res.category, "auth_or_unavailable", `预期归类 auth_or_unavailable: ${JSON.stringify(overrides)}`);
  }
});

test("classifyFallbackError: 取消、spawnError、业务终态与任意信号终止绝不顺延", () => {
  const nonFallbackCases = [
    baseInput({ cancelled: true, errorMessage: "HTTP 429 Too Many Requests" }),
    baseInput({ spawnError: new Error("spawn pi ENOENT"), errorMessage: "HTTP 503 Service Unavailable" }),
    baseInput({ outcomeStatus: "done", exitCode: 0, stopReason: "stop", errorMessage: "429" }),
    baseInput({ outcomeStatus: "needs_input", exitCode: 0, errorMessage: "503" }),
    baseInput({ outcomeStatus: "blocked", exitCode: 0, errorMessage: "401 Unauthorized" }),
    baseInput({ signal: "SIGTERM", errorMessage: "HTTP 503 Service Unavailable", sawRetryFailed: true }),
    baseInput({ signal: "SIGHUP", stderr: "HTTP 503 Service Unavailable", sawRetryFailed: true }),
    baseInput({ signal: "SIGQUIT", errorMessage: "read ECONNRESET", sawRetryFailed: true }),
    baseInput({ signal: "SIGKILL", errorMessage: "429 Too Many Requests" }),
  ];

  for (const input of nonFallbackCases) {
    const res = classifyFallbackError(input);
    assert.equal(res.shouldFallback, false, `预期绝不顺延: ${JSON.stringify(input)}`);
    assert.equal(res.category, undefined);
  }
});

test("classifyFallbackError: 上下文超限优先拦截，绝不误判为 quota 或限流", () => {
  const overflowCases = [
    { errorMessage: "This model's maximum context length is 128000 tokens. However, your messages resulted in 150000 tokens." },
    { errorMessage: "context_length_exceeded: prompt exceeds context window" },
    { errorMessage: "token limit exceeded for this request" },
    { errorMessage: "Context limit reached" },
    { errorMessage: "Input token limit reached" },
    { errorMessage: "HTTP 413 Payload Too Large" },
    { errorMessage: "input is too long for requested model", sawRetryFailed: true },
    { errorMessage: "prompt is too long: 210000 tokens > 200000 maximum" },
  ];

  for (const overrides of overflowCases) {
    const res = classifyFallbackError(baseInput(overrides));
    assert.equal(res.shouldFallback, false, `上下文超限不应顺延: ${JSON.stringify(overrides)}`);
    assert.equal(res.reason, "context_overflow");
  }
});

test("classifyFallbackError: 无关行号/耗时数字与普通业务错误不误触发 HTTP 状态码", () => {
  const safeCases = [
    { stderr: "SyntaxError: Unexpected token at plugins/pi-worker/src/runner.ts:500:12" },
    { errorMessage: "Command failed after 429ms with non-zero exit code" },
    { stderr: "AssertionError at tests/foo.mjs line 401: expected true" },
    { stderr: "Unknown CLI option --bad-flag" },
    { stderr: "Error: EACCES: permission denied, open '/etc/shadow'" },
    { stderr: "EPERM: operation not permitted, unlink '/tmp/locked'" },
    { errorMessage: "HTTP 400 Bad Request: invalid parameter temperature" },
    { outcomeStatus: null, exitCode: 0, stopReason: "stop", errorMessage: null, stderr: "" },
  ];

  for (const overrides of safeCases) {
    const res = classifyFallbackError(baseInput(overrides));
    assert.equal(res.shouldFallback, false, `不应误判为可顺延错误: ${JSON.stringify(overrides)}`);
  }
});

test("dedupeModelProfiles: 按 provider/model/thinking 保序去重", () => {
  const input = [
    { provider: "p1", model: "m1", thinking: "low" },
    { provider: "p2", model: "m2", thinking: "low" },
    { provider: "p1", model: "m1", thinking: "low" },
    { provider: "p1", model: "m1", thinking: "high" },
    { model: "m3" },
    { model: "m3" },
  ];
  assert.deepEqual(dedupeModelProfiles(input), [
    { provider: "p1", model: "m1", thinking: "low" },
    { provider: "p2", model: "m2", thinking: "low" },
    { provider: "p1", model: "m1", thinking: "high" },
    { model: "m3" },
  ]);
});

test("formatModelLabel / buildFallbackResumePrompt / formatExhaustedFallbackError 格式化清晰", () => {
  assert.equal(formatModelLabel({ provider: "p1", model: "m1", thinking: "low" }), "p1/m1 (thinking=low)");
  assert.equal(formatModelLabel({ model: "m2" }), "m2");
  assert.equal(formatModelLabel({}), "默认模型");

  const resume = buildFallbackResumePrompt({
    fromModel: "p1/m1",
    toModel: "p2/m2",
    category: "quota_or_rate_limit",
  });
  assert.match(resume, /p1\/m1/);
  assert.match(resume, /p2\/m2/);
  assert.match(resume, /继续/);

  const exhausted = formatExhaustedFallbackError(
    [
      {
        attempt: 1,
        round: 1,
        provider: "p1",
        model: "m1",
        category: "quota_or_rate_limit",
        error: "HTTP 429",
        timestamp: "2026-12-04T00:00:00.000Z",
      },
      {
        attempt: 2,
        round: 1,
        provider: "p2",
        model: "m2",
        category: "network_or_upstream",
        error: "read ECONNRESET",
        timestamp: "2026-12-04T00:00:05.000Z",
      },
    ],
    "read ECONNRESET",
  );
  assert.match(exhausted, /已顺延尝试 2 个模型均失败/);
  assert.match(exhausted, /p1\/m1 \[quota_or_rate_limit\] → p2\/m2 \[network_or_upstream\]/);
  assert.match(exhausted, /read ECONNRESET/);
});
