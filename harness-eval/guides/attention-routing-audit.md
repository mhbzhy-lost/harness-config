# 注意力与路由审计（维度 4）：`attention-routing-audit.mjs`

把一组轨迹折算成**人类阅读时间**（分钟），在 45 个阅读/写作速度参数点上评估 `A` 与回顾占比 `γ`，并诊断模型路由是否出现"弱协调 + 强执行"的角色反转。公式来自论文 §4.2 式 (14)，网格与主算例严格按 Spec §4.4。

## 何时使用

- 评估某 Harness 的输出对人的阅读负担，并在两组配置间做**方向稳健性**比较（全部 45 点是否一致变小）；
- 检查父子会话 Token 分配、按模型名聚合的 Token 分布，以及只读轮的审批/打断噪音；
- 用户明确知道哪些是重型模型时，判定是否存在角色反转反模式。

## 命令

```bash
# 单个 Harness，默认 --json；未传 --strong-models 时 roleReversalDetected 恒为 null
node "<EVAL_ROOT>/scripts/attention-routing-audit.mjs" --harness pi

# 全部 Harness（默认），指定 HOME / 窗口，输出 Markdown（含 9×5 网格表）
node "<EVAL_ROOT>/scripts/attention-routing-audit.mjs" --harness all --home /path/to/home --days 30 --max-sessions 200 --markdown

# 显式标记强模型集合后，才判定角色反转
node "<EVAL_ROOT>/scripts/attention-routing-audit.mjs" --harness agy --strong-models "glm-5.4,claude-opus-4"
```

| 参数 | 默认 | 说明 |
|---|---|---|
| `--harness <name\|all>` | `all` | 同维度 3 |
| `--home <dir>` / `--days <N>` / `--max-sessions <N>` | 真实 HOME / `30` / `200` | 同维度 3 |
| `--strong-models <csv>` | 不传 | 重型模型 ID 列表（大小写不敏感；与轨迹中的模型名**相等或包含**即匹配，兼容 `provider/model` 前缀）。**不传时 `roleReversalDetected === null`**，脚本不猜测、不硬编码任何模型 ID |
| `--json` / `--markdown` | `--json` | 输出格式 |

退出码：`0` 成功；`2` 参数错误、`--home` 不存在或适配器加载失败。

## 45 点注意力折算

网格 $\nu_r \in \{200, 300, 500\}$ tok/min × $\nu_w \in \{20, 30, 60\}$ tok/min × $\bar r \in \{0, 5, 15, 30, 60\}$ s，共 45 点；主算例 A 为 `300 / 30 / 5s`。

$$A_{\text{read}} = \frac{\text{readTokens}}{\nu_r},\quad A_{\text{write}} = \frac{\text{writeTokens}}{\nu_w},\quad A_{\text{recap}} = \frac{\text{recapTokens}}{\nu_r} + \text{switches}\cdot\frac{\bar r}{60}$$
$$A = A_{\text{read}} + A_{\text{write}} + A_{\text{recap}},\quad \gamma = A > 0 ? 1 - \frac{A_{\text{recap}}}{A} : \text{null}$$

$\gamma$ 是"回顾/切换"占注意力的比例：越接近 0，注意力越花在真正的新内容上。

## 输入口径（从 IR 推导）

字符数 → Token 统一按 ASCII 0.25 tok/字符向上取整，与 `ir.estimateTokens` 完全一致。

| 输入 | 定义 |
|---|---|
| `readTokens` | 所有主会话（`parentSessionId === null`）`assistantVisibleChars` 估算之和 |
| `writeTokens` | 所有主会话中**除首条用户消息外**的后续 `userWriteChars` 估算之和（被排除的首条消息量在 `firstUserMessageTokens` 中单独给出） |
| `recapTokens` | 子会话汇总文本 + 多会话间状态回顾（见下节），`recapTokens = subagentRecapTokens + multiSessionRecapTokens` |
| `subagentRecapTokens` | 每个子会话"末轮"（最后一个有可见文本的轮；若全部为空则取字面最后一轮）`assistantVisibleChars` 估算，**每个子会话上限 1600 tok**（触顶次数见 `subagentRecapCappedCount`） |
| `switches` | 同一窗口内按时间排序后，**主会话** `sessionId` 变化次数（`mainSessionSwitches`）+ 有 ≥ 1 轮的**子会话数**（`subagentInterventions`）；无时间戳的轮次不参与并计入 `undatedTurns` |

### `recapTokens` 是保守下界（B1 裁定）

"多会话间状态回顾"在 IR 中没有可观测的汇总文本字段。脚本**不脑补代理变量**：`multiSessionRecapTokens = 0`，并以 `multiSessionRecapSource: 'unobservable'`、`recapBoundary: 'conservative_lower_bound'` 显式标注。因此 `A_recap` 与 `A` 都是下界，跨配置比较时只要两边口径相同即不受影响。

> 命名说明：该来源标注字段刻意不含 `token` 子串（`redactDeep` 会把键名含 `token` 的字符串值整体替换为 `[REDACTED]`），语义与裁定中的 `multiSessionRecapTokensSource` 相同。

## `compareAttention45Grid(baseline, candidate)`

对全部 45 点计算 `ratio = cand.A / ctrl.A`：

| 结果 | 条件 |
|---|---|
| `directionallyRobust: true` | 所有 45 点 `ctrl.A > 0` **且** `ratio < 1`（候选在所有参数点都更省注意力） |
| `directionallyRobust: false` | 可比较但不全小于 1；若 `minRatio < 1 < maxRatio` 则 `crossesOne: true`（`verdict: 'mixed'`），否则 `'not_robust'` |
| `directionallyRobust: null` | **任一点** `ctrl.A === 0` 无法求比值 → `verdict: 'incomparable'`，`zeroBaselinePoints` 给出零点数 |

输入既可以是 `{ readTokens, writeTokens, recapTokens, switches }`，也可以是 `computeAttention45Grid` 的输出。

## 非对称路由诊断

| 输出 | 定义 |
|---|---|
| `tokenShare` | 父会话 vs 子会话的 Token（`inputTokens + outputTokens`）与占比；总量为 0 时占比为 `null` |
| `modelTokenDistribution[]` | 按模型名（`turn.model ?? session.model ?? 'unknown'`）聚合的 Token、会话数、占比，按 Token 降序 |
| `coordinatorModel` | 主会话中 Token 占比最高的模型 |
| `readOnlyNoise` | 主会话只读轮（≥ 1 个工具调用且全部只读）中，`hadApprovalOrAsk === true`（审批/提问）或非首轮出现 `userWriteChars > 0`（用户打断）的占比 `noiseRatio`；会话首轮的用户输入是任务本身，不计为打断 |
| `roleReversalDetected` | **仅当传入 `--strong-models`**：子代理强模型 Token 占全量执行 Token（所有子会话 Token）`> 85%` **且** 协调器模型不在强模型集合中 → `true`（`pattern: 'role_reversal_antipattern'`，并产生 high 告警）；否则 `false`（`'no_role_reversal'`）。未传入 → `null`（`'not_assessed'`），`strongExecutionShare / coordinatorIsStrong` 亦为 `null` |

显式传入但没有任何匹配时，`strongExecutionShare` 为 `0`、`roleReversalDetected` 为 `false`（已评估、未反转），而不是 `null`。

## 输出结构（`--json`）

```
schema: harness-eval/attention-routing/report/1
window, strongModelsProvided
results.<harness>:
  schema: harness-eval/attention-routing/1
  sessionCount / mainSessionCount / subagentSessionCount
  inputs   { readTokens, writeTokens, firstUserMessageTokens, subagentRecapTokens, subagentRecapCappedCount,
             multiSessionRecapTokens, multiSessionRecapSource, recapTokens, recapBoundary,
             mainSessionSwitches, subagentInterventions, switches, undatedTurns }
  grid     { inputs, points[45], mainCase, minA, maxA }
  routing  { tokenShare, modelTokenDistribution[], coordinatorModel, readOnlyNoise, strongModels,
             executionTokens, strongExecutionTokens, strongExecutionShare, coordinatorIsStrong,
             roleReversalThreshold, roleReversalDetected, pattern }
  alerts[], warnings[]
```

输出已经 `redactDeep`；不含任何时间戳。

## 解读与行动

1. 先看 `inputs.undatedTurns` 与 `warnings`：时间戳缺失会让 `switches` 偏小。
2. 用 `grid.mainCase` 快速汇报（主算例 A），用 `minA / maxA` 说明对参数的敏感度；不要只报单点。
3. 两组配置比较请调用 `compareAttention45Grid`：只有 `directionallyRobust === true` 才能宣称"一致更省注意力"；`null` 说明对照组存在 $A = 0$ 的点，应先说明不可比较的原因。
4. `roleReversalDetected === true` 时建议反转路由：强模型做协调、弱模型做执行；`null` 不是"没问题"，而是"未评估"。
5. `readOnlyNoise.noiseRatio > 0.5` 会触发 `read_only_approval_noise`（medium）：为只读工具放行权限通常能直接降低噪音。

## 已知边界

- Token 由字符数估算（ASCII 口径），中英混排会略微低估；只用于横向比较，不作为计费口径。
- `switches` 把"一个子会话介入"记为 1 次，不区分该子会话内部来回多少轮。
- 只读判定与维度 3 相同：`mcp / shell / web` 一律不算只读。

## 程序化调用

```js
import {
  ATTENTION_GRID, computeAttentionPoint, computeAttention45Grid, compareAttention45Grid, auditAttentionRouting,
} from '<EVAL_ROOT>/scripts/attention-routing-audit.mjs';

const grid = computeAttention45Grid({ readTokens: 3000, writeTokens: 300, recapTokens: 600, switches: 2 });
const cmp = compareAttention45Grid(grid, { readTokens: 1500, writeTokens: 300, recapTokens: 300, switches: 1 });
const report = auditAttentionRouting({ sessions, strongModels: ['glm-5.4'] }); // strongModels 省略 → roleReversalDetected: null
```

同模块还导出 `MAIN_CASE`、`SUBAGENT_RECAP_CAP_TOKENS`、`ROLE_REVERSAL_THRESHOLD`、`charsToEstimatedTokens`、`parseStrongModels`、`renderMarkdown`、`runCli`。
