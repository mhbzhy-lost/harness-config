# 前缀缓存稳定性审计规程（维度 1）

> 脚本：`harness-eval/scripts/prefix-cache-audit.mjs`（零外部依赖，仅 Node.js >= 22 内置模块，只读）。
> 算法移植自 `MiniMax-AI/minimax-code` v0.8.5（`787f87a`，MIT License）的前缀比较 / 请求指纹算法，本仓为自包含重实现。

## 用途

回答"我的上下文前缀是否稳定、缓存是否在被无谓打断"。三个子度量：

1. **静态动态注入风险**：只读扫描各 Harness 的规则 / 指令文件，按固定模式表识别会把日期、时间、git 动态输出、环境变量、随机数等易变内容写进稳定前缀的写法。输出只有模式名与行号，绝不输出规则原文。
2. **动态缓存命中率**：基于轨迹 IR 中 `tokenSource = provider` 的轮次计算 `Σ cacheRead / Σ input`。AGY 没有 `cache_write` 字段，汇总为 `null`；没有 provider 用量时命中率为 `null`（不是 `0`）。
3. **`--payloads` 逐 Call 前缀漂移**：对导出的 LLM 请求 JSONL 逐 Call 比较，输出关系、epoch 原因、RFC 6901 首个不等指针、各段 SHA-256 与字节 / Token 长度、失效前缀 Token 与未命中加权损失 Δτ。

## 调用方式

`<EVAL_ROOT>` 指仓内 `harness-eval/` 目录的绝对路径。

```bash
# 全量审计（默认 --harness all，读取 ~ 下各 Harness；默认输出 JSON，已统一脱敏）
node "<EVAL_ROOT>/scripts/prefix-cache-audit.mjs" --json > /tmp/prefix-cache.json

# Markdown 报告
node "<EVAL_ROOT>/scripts/prefix-cache-audit.mjs" --markdown

# 限定 Harness / 窗口 / 缓存写放大系数
node "<EVAL_ROOT>/scripts/prefix-cache-audit.mjs" --harness agy,pi --days 30 --max-sessions 200 --cache-weight 0.2 --json

# 逐 Call 前缀漂移（requestJson 可为 JSON 字符串或直接对象）
node "<EVAL_ROOT>/scripts/prefix-cache-audit.mjs" --payloads /tmp/llm-requests.jsonl --json
node "<EVAL_ROOT>/scripts/prefix-cache-audit.mjs" --payloads /tmp/llm-requests.jsonl --markdown

# 封闭性 / 回归：以假 HOME 运行，不触碰真实配置
node "<EVAL_ROOT>/scripts/prefix-cache-audit.mjs" --home /tmp/fake-home --json
```

`--payloads` 文件为 JSONL，每行一个 Call：

```json
{"callId":"k0","providerId":"anthropic","modelId":"claude-x","apiId":"messages","captureEpoch":1,"requestJson":"{\"system\":\"...\",\"tools\":[],\"messages\":[]}"}
{"callId":"k1","providerId":"anthropic","modelId":"claude-x","apiId":"messages","captureEpoch":1,"requestJson":{"system":"...","tools":[],"messages":[]},"baselineCallId":"k0"}
```

- `providerId` / `modelId` / `apiId` / `captureEpoch` 任一不一致 → `EPOCH_START`（原因分别为 `PROVIDER_CHANGED` / `MODEL_CHANGED` / `API_CHANGED` / `CAPTURE_RESUMED`）。
- `baselineCallId` 可选；缺省与上一行比较。
- `requestJson` 不是合法 JSON 对象 → `NOT_COMPARABLE`。

## 判定规则（移植算法）

1. 无基线 → `EPOCH_START / SESSION_START`。
2. 依次比较 `providerId`、`modelId`、`apiId`、`captureEpoch`，不一致即 `EPOCH_START`。
3. 解析两侧 `requestJson`，任一无效 → `NOT_COMPARABLE`。
4. 递归收集所有 `cache_control` 的位置（JSON Pointer）与值，序列化后 SHA-256 得到缓存策略指纹；不一致 → `EPOCH_START / CACHE_POLICY_CHANGED`（移动或新增 `cache_control` 同样算新 epoch，不会误报 `DIVERGED`）。
5. 剔除 `cache_control` 后按 `system|instructions → tools → thinking|output_config|reasoning|reasoning_effort → messages|input` 顺序比较：
   - 四段全部一致 → `IDENTICAL`；
   - 前三段一致且基线 `messages` 是当前 `messages` 的严格前缀 → `APPEND_ONLY`；
   - 否则 `DIVERGED`，并递归定位首个不等字段的 RFC 6901 指针（如 `/tools/0/description`、`/messages/1/content/0/text`；`~` → `~0`，`/` → `~1`；数组长度差异指向首个多出的元素；键顺序不同视为序列化字节不同，指向该对象）。
6. `temperature`、`max_tokens` 等非前缀参数不参与比较：它们不影响前缀缓存。

## 指标解读表

| 指标 | 含义 | 健康范围 | 异常处置 |
|---|---|---|---|
| `harnesses[].staticInjectionRisk.riskLevel` | 规则文件动态注入风险：`high`（shell 替换 / git 动态输出 / env 变量 / 随机数）> `medium`（日期占位符 / 时钟关键词）> `low`（仅硬编码日期）> `none` | `none` ~ `low` | 按 `findings[].line` 定位行，把动态内容移出规则文件；git 模式只命中真实动态形态，散文提及不算 |
| `staticInjectionRisk.findings[]` | `{path, line, pattern}`，不含原文 | 空 | 对照模式名整改（见下表） |
| `cacheHitRate.weightedHitRate` | `Σ cacheRead / Σ input`（仅 provider 轮次） | ≥ 0.5 | 偏低：先查动态注入，再查工具清单抖动、system 文案漂移 |
| `cacheHitRate.turnMeanHitRate` | 逐轮命中率均值 | 与加权值同量级 | 两者差异大说明长短会话分布不均 |
| `cacheHitRate.inputTokenDrops` | 同一会话相邻 provider 轮次输入 Token 下降的次数（疑似上下文重建 / 压缩 / epoch 切换） | 0 | 结合 `sessions[]` 定位会话，核对是否发生压缩或 subagent 切换 |
| `cacheHitRate.cacheWriteTokens` | `cache_write` 合计；AGY 恒为 `null` | — | `null` 表示宿主不上报，不是 0 |
| `cacheHitRate.tokenSource` | `provider` / `estimated` / `mixed` / `none` | `provider` | 非 `provider` 时命中率可信度下降 |
| `payloads.relations` | 五种关系计数 | `APPEND_ONLY` + `IDENTICAL` 占绝大多数 | `EPOCH_START` 多 → 模型 / 供应商 / 缓存策略切换频繁 |
| `payloads.epochReasons` | 六种 epoch 原因计数 | 仅 `SESSION_START` | 其他非零 → 对应整改 |
| `payloads.divergencePoints[]` | 按首个不等指针聚合 | 空 | 见下表"指针 → 整改" |
| `calls[].invalidatedPrefixTokens` | 自裂口所在段起至请求末尾的估算 Token；`EPOCH_START` 为整段请求 | 0 | — |
| `calls[].weightedMissPenaltyTokens` | Δτ = (1 − α_c) · L_invalidated | 0 | 汇总值用于横向比较整改前后 |

指针 → 整改段：

| 首个不等指针 | 裂口所在段 | 常见原因 |
|---|---|---|
| `/system`、`/system/N/text`、`/instructions/...` | system / instructions | 规则文件含动态内容、被自动追加时间戳、工具说明注入 system |
| `/tools/N/...` | 工具清单 | MCP 服务器增减、工具顺序变化、schema 描述含易变字段 |
| `/thinking`、`/output_config`、`/reasoning_effort` | 思考预算 | 逐请求改动思考参数 |
| `/messages/N/...` | 历史消息 | 历史被改写 / 压缩、工具结果回填、消息顺序变化 |

模式名 → 整改：

| 模式名 | 典型写法 | 整改 |
|---|---|---|
| `shell-date-time-substitution` | `` `date +%F` ``、`$(date)`、`` `time` `` | 删除；日期由宿主注入消息或由工具在需要时提供 |
| `git-dynamic-output` | 仅限真实动态形态：命令替换 `$(git rev-parse HEAD)`、模板插值 `{{git status}}` / `{% git log %}`、Claude Code `` !`git status` ``、注入的实时 git 状态快照头（`On branch …`、`HEAD detached at …`、`Your branch is …`、`Changes not staged for commit:`、`Untracked files:`、`gitStatus:`、`Current branch: <name>`、`Latest commit: <sha>`） | 分支 / 提交信息改在任务消息中给出，不写进规则。普通文档提及（如“核对实际 `git diff` / `git status`”）不命中 |
| `env-or-shell-substitution` | `$HOME`、`$USER`、`$RANDOM`、`` `whoami` `` | 用固定文案或 `qwen/shell.zsh` 等运行时 shell 逻辑代替 |
| `date-time-placeholder` | `{date}`、`{{today}}`、`<current_date>` | 移除占位符 |
| `clock-keyword` | `current date`、`new Date()` | 改为不依赖当前时间的表述 |
| `date-literal` | `2026-12-01` | 删除硬编码日期或改为相对表述 |
| `random-or-uuid` | `uuidgen`、`Math.random` | 移出规则文件 |

## 反事实诚实边界

- **命中率只来自 provider 上报用量。** 估算轮次（`tokenSource = estimated`）不参与命中率，不以估算冒充实测；没有 provider 用量就是 `null`。
- **Token 是估算，不是账单。** `estimatedTokens` 由 `estimateTokens` 按字符估算；`bytes` 为 UTF-8 字节数；Δτ 是归一化的估算量，仅用于横向比较，不能换算成供应商计费。
- **静态扫描是模式匹配。** `clock-keyword`、`date-literal` 存在误报可能；未命中也不代表前缀稳定（例如 hooks 把动态内容写进 system 的情况，IR 不含 hooks 命令，静态扫描覆盖不到）。
- **`CACHE_POLICY_CHANGED` 是预期语义。** Anthropic 式"把 `cache_control` 挪到最新消息"的用法每次都会被判为新 epoch；应结合 `cacheHitRate` 与 `invalidatedPrefixTokens` 解读，而不是只看 relation 计数。
- **非前缀参数不参与比较。** `temperature`、`max_tokens`、`metadata` 等变化不会导致裂口，这是字节级前缀缓存语义下的正确行为。
- **AGY 的 `cacheWriteTokens` 为 `null`。** 这是宿主能力差异，不是数据缺失错误。

## 各 Harness 配置整改建议

| Harness | 规则 / 指令注入位置 | 常见前缀不稳定来源 | 整改建议 |
|---|---|---|---|
| AGY | `~/.gemini/GEMINI.md`、`~/.gemini/AGENTS.md`、`~/.gemini/config/rules/*.md` | 规则中写入日期 / 分支名；hooks 输出注入 system | 固定文案；动态信息放会话消息；hooks 不改写 system |
| Pi | `~/.pi/agent/AGENTS.md`、项目 `AGENTS.md` / `CLAUDE.md`、skills 描述 | `AGENTS.md` 含时间戳；`packages` / 扩展版本漂移导致 system 变化 | 移除时间戳；`pi/version.json` 锁版；`pi/settings.json` 不写本机状态 |
| Qwen Code | `~/.qwen/QWEN.md`、项目 `QWEN.md` / `AGENTS.md` | `QWEN.md` 动态内容 | 同上；shell 变量逻辑放 `qwen/shell.zsh`，不进规则 |
| Claude Code | `~/.claude/CLAUDE.md`、项目 `CLAUDE.md`、`~/.claude/skills/`、`agents/` | `CLAUDE.md` 嵌入 `` !`date` ``、git 输出；MCP 工具数变化；`cache_control` 断点漂移 | 删除 pre-command 注入；固定 MCP 清单与顺序；断点位置稳定 |
| Codex | `~/.codex/AGENTS.md`、项目 `AGENTS.md`、`~/.codex/skills/` | `AGENTS.md` 动态内容；`config.toml` 中 MCP 增减 | 固定文案；MCP 清单变更后重新审计 `/tools` 裂口 |
| OpenCode | `$XDG_CONFIG_HOME/opencode/opencode.json(c)`、项目 `AGENTS.md` | MCP 增减导致工具清单变化；`AGENTS.md` 动态内容 | 固定 MCP 清单；规则文件去动态化 |

通用整改顺序：

1. 先清 `high` 风险命中（shell 替换、git 输出、env 变量）。
2. 再删规则文件中的日期 / 时间占位符与硬编码日期。
3. 固定工具清单与顺序，消除 `/tools` 裂口。
4. 若 `/messages/N` 裂口集中，检查历史改写 / 压缩策略或 subagent 切换。
5. 整改后用同一 `--payloads` 文件复跑，比较 `weightedMissPenaltyTokens` 与 `relations` 分布。

## 退出码

- `0`：成功（`--payloads` 文件缺失只记入 `warnings`，不失败）。
- `1`：参数或环境错误（`--home` 不存在、`--cache-weight` 越界、未知 harness、`--payloads` 缺少路径等），错误以 JSON 写入 stderr。
