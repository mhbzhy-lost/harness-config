# 轨迹效率审计（维度 3）：`trajectory-efficiency-audit.mjs`

用统一 IR 回答三个问题：一个 Harness 跑完任务花了多少请求（$N$、步均增量 $g$）、有多少请求本可以批处理掉（只读链 $\Delta N$）、以及压缩是否真的释放了上下文并能被找回（压缩-检索闭环）。

## 何时使用

- 评估某个 Harness / 某套配置（权限、工具集、子代理策略）在真实轨迹上的请求效率；
- 对比两组配置（如"只读工具免审批"开启前后）的 $N$、$g$、$\Delta N$ 与大输出污染；
- 审查压缩策略：是否出现"压缩了但没变小"或"压缩了却找不回"的高危组合。

## 命令

```bash
# 单个 Harness，默认 --json
node "<EVAL_ROOT>/scripts/trajectory-efficiency-audit.mjs" --harness pi

# 全部 Harness（默认），指定 HOME、窗口与数量上限，输出 Markdown
node "<EVAL_ROOT>/scripts/trajectory-efficiency-audit.mjs" --harness all --home /path/to/home --days 30 --max-sessions 200 --markdown

# 调整阈值
node "<EVAL_ROOT>/scripts/trajectory-efficiency-audit.mjs" --harness agy --large-output-chars 12000 --early-compaction-turns 5 --min-chain-length 3
```

| 参数 | 默认 | 说明 |
|---|---|---|
| `--harness <name\|all>` | `all` | `agy \| pi \| qwen \| claude \| codex \| opencode`，逗号分隔或 `all` |
| `--home <dir>` | 真实 HOME | 适配器严格在该目录下定位配置与轨迹 |
| `--days <N>` | `30` | 时间窗口 |
| `--max-sessions <N>` | `200` | 每个 Harness 最多加载的会话数 |
| `--large-output-chars <N>` | `12000` | 大输出阈值（字符） |
| `--early-compaction-turns <N>` | `5` | 压缩发生时已开始轮数低于该值视为"早压缩" |
| `--min-chain-length <N>` | `3` | 只读链的最小长度 |
| `--json` / `--markdown` | `--json` | 输出格式（`--format md` 等价） |

退出码：`0` 成功；`2` 参数错误、`--home` 不存在或适配器加载失败（见 stderr）。

## 输入口径（全部从 IR 推导）

| 量 | 定义 |
|---|---|
| 总请求数 $N$ | 窗口内所有会话的 turn 总数（每个 turn ≈ 一次模型请求）；同时给出主会话 $N$ 与会话级 p50 / p90 |
| 步均输入增量 $g$ | 每个会话内相邻 turn `inputTokens` 的**正增量**，取全体正增量的中位数（另给 p50 / p90 / 样本数） |
| 可批处理只读链 | 同一会话内**连续 ≥ 3** 轮满足：含 ≥ 1 个工具调用且全部为只读（`search` 类别整体只读；`file` 类别仅 `read / readfile / readfilecontent / view / viewfile / cat`），且 `hadApprovalOrAsk !== true`、`userWriteChars === 0`。写入、shell、mcp、审批/提问、用户输入、纯文本轮都会打断链。$\Delta N = \sum(\text{chainLen} - 1)$ |
| 大输出污染 | 单次输出 `> largeOutputChars` 的频次与 Top 工具（见下节"数据源"） |
| 压缩-检索闭环 | `compactions` 频次、平均 `tokensBefore`、`not_smaller`（`tokensAfter >= tokensBefore`）计数、早压缩数、自动压缩数（`trigger` 含 `auto`） |

分位数统一取 `sorted[Math.floor(q * (n - 1))]`，与维度 5 的 bootstrap 分位数口径一致。

### 大输出的数据源（显式标注，绝不隐瞒）

`toolCalls[]` 当前并不保证携带单次输出字符数，因此按以下优先级判定，并在 `largeOutput.source` 标注：

| `source` | 含义 |
|---|---|
| `tool_call` | 所有含工具调用的轮次都精确使用了 `toolCall.outputChars`（或 `toolOutputChars`） |
| `turn_fallback` | 所有含工具调用的轮次都缺该字段，回退用该轮 `assistantVisibleChars` 判定，并把轮内全部工具计入 Top 工具 |
| `mixed` | 两种轮次都存在 |
| `none` | 没有任何含工具调用的轮次 |

- 同一轮内**部分**调用缺字段时，仅评估已知项，缺失调用计入 `unknownToolCalls`，不回退。
- 只要发生回退或存在未知调用，`warnings` 会写明"已按轮次可见输出保守回退"。
- 无工具调用的纯文本轮即使很长也不计入（它不是"输出污染"）。
- 当前回填 `outputChars` 的适配器：Pi（`toolResult` 按 `toolCallId` 回填，仅存整数字符数）与 AGY（`PLANNER_RESPONSE` 后的 `GENERIC` 工具返回行按顺序回填，缺行的调用保留 `undefined`）；其余宿主仍走回退。

### 高危告警

`alerts[]` 按严重度给出，最重要的是：

- `no_on_demand_recall`（**high**）：存在早压缩、自动压缩或配置开启了自动压缩，**且** `resilience.hasOnDemandRecall === false` —— 被压缩掉的上下文无法按需找回。`hasOnDemandRecall` 未知（`null`）时**不**误报高危，只在 `warnings` 提示补齐配置快照。
- `compaction_not_smaller`（medium）：压缩后 token 未减少。
- `large_output_pollution`（medium）：大输出事件及 Top 工具。
- `batchable_read_only_chains`（low）：可省请求 $\Delta N$ 及其占 $N$ 的比例。

## 输出结构（`--json`）

```
schema: harness-eval/trajectory-efficiency/report/1
window, thresholds
results.<harness>:
  schema: harness-eval/trajectory-efficiency/1
  sessionCount / mainSessionCount / subagentSessionCount
  requests        { N, mainSessionN, subagentN, p50, p90, maxTurnsPerSession, perSession[] }
  stepGrowth      { g, p50, p90, sampleCount, perSession[] }
  readOnlyChains  { minChainLength, chainCount, totalChainTurns, maxChainLength, savedRequestsDeltaN, chains[] }
  largeOutput     { threshold, count, affectedTurns, source, toolCallTurns, fallbackTurns, unknownToolCalls, topTools[] }
  compaction      { count, avgTokensBefore, notSmallerCount, earlyCount, autoCount, undatedCount, meanReductionRate, ... }
  resilience      六项布尔 / null
  alerts[], warnings[]
```

输出已经 `redactDeep`；不含任何时间戳。

## 解读与行动

1. **先看高危告警**：`no_on_demand_recall` 出现时，优先补"按需召回"能力（摘要检索、记忆工具）或关闭早压缩，再谈效率。
2. **再看 $\Delta N / N$**：比例高说明大量请求花在可合并的只读探测上，考虑批处理只读工具、放宽只读工具权限以减少审批打断、或提示词层面要求"一次读够"。
3. **$g$ 异常大**：每步输入增量远超单次工具输出时，通常是工具结果整段回灌；结合 Top 工具判断是否该截断或分页。
4. **`not_smaller` > 0**：压缩未释放上下文，检查压缩触发阈值与摘要提示词。
5. 对比两组配置时固定 `--days`、`--max-sessions` 与阈值，逐项比较 `requests.N`、`stepGrowth.g`、`readOnlyChains.savedRequestsDeltaN`、`largeOutput.count`。

## 已知边界

- 只读判定是**保守**的：`mcp` / `shell` / `web` 类别一律不视为只读，因此 $\Delta N$ 是下界。
- 回退模式下的大输出按轮次粒度判定，一个轮次只计 1 次，比逐工具口径偏少。
- AGY 轨迹中的 `GENERIC` 工具返回在日志里会被截断（实测上限约 4k 字符），`outputChars` 只是下界：被截断的会话在 `TrajectorySession.warnings` 中给出"仅为下界"告警，超阈值的大输出可能因此漏计，需结合宿主侧日志复核。
- 早压缩依赖 turn 与 compaction 的时间戳；compaction 无时间戳时按"会话全部轮次都已开始"处理并计入 `undatedCount`。
- 统计口径是会话内连续轮次，跨会话的只读序列不计入链。

## 程序化调用

```js
import { auditTrajectoryEfficiency, findReadOnlyChains, isReadOnlyToolCall } from '<EVAL_ROOT>/scripts/trajectory-efficiency-audit.mjs';

const report = auditTrajectoryEfficiency({
  sessions,                       // TrajectorySession[]；或改传 harness 让脚本自行加载
  resilience,                     // ConfigSnapshot.resilience；缺省按 harness 读取
  largeOutputChars: 12000, earlyCompactionTurns: 5, minChainLength: 3,
});
```

同模块还导出 `isReadOnlyToolTurn`、`isChainEligibleReadOnlyTurn`、`resolveSessionInputs`、`resolveResilience`、`percentile`、`renderMarkdown`、`runCli`、`emitReport`、`DEFAULTS`。
