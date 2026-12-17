# 非劣效门禁与韧性清单（维度 5）：`change-gate-eval.mjs`

用 A/B 配对任务数据判定一次配置变更是否"安全可合并"：按 `taskId` 内连接后，对质量差 $\Delta q$ 做确定性 bootstrap 得到 95% CI，再按**严格有序的 6 态判定表**给出裁决；同时可输出 Harness 配置快照的韧性六项清单。严格按 Spec §4.5。

## 何时使用

- 变更 Harness 配置（模型、提示词、工具权限、子代理策略）前后各跑一批任务，判断是否可以合并；
- 需要一个**可复现**（同 seed 字节一致）的门禁结论，而不是一次性的均值比较；
- 盘点某个 Harness 的韧性能力缺口（自动压缩、按需召回、子代理隔离、权限门禁、Hook 守卫、故障恢复）。

## 命令

```bash
# A/B 门禁（默认 --json）
node "<EVAL_ROOT>/scripts/change-gate-eval.mjs" --baseline /path/baseline.json --candidate /path/candidate.json

# 指定 seed / 迭代次数 / 非劣效边界 ε，输出 Markdown
node "<EVAL_ROOT>/scripts/change-gate-eval.mjs" --baseline /path/baseline.json --candidate /path/candidate.json --seed 42 --iterations 2000 --epsilon 0.05 --markdown

# 韧性清单（静态配置快照，不读轨迹）
node "<EVAL_ROOT>/scripts/change-gate-eval.mjs" --harness pi --home /path/to/home

# 门禁 + 全部 Harness 韧性清单一并输出：{ gate, resilience }
node "<EVAL_ROOT>/scripts/change-gate-eval.mjs" --baseline /path/baseline.json --candidate /path/candidate.json --harness all
```

| 参数 | 默认 | 说明 |
|---|---|---|
| `--baseline <json>` / `--candidate <json>` | 必须同时给出 | A/B 任务结果文件 |
| `--seed <N>` | `42` | mulberry32 种子 |
| `--iterations <N>` | `2000` | bootstrap 重采样次数 |
| `--epsilon <x>` | `0.05` | 非劣效边界 $\varepsilon$ |
| `--harness <name\|all>` | 不默认 | 仅显式给出时输出韧性清单；`all` 为全部六端 |
| `--home <dir>` | 真实 HOME | 读取配置快照的 HOME |
| `--json` / `--markdown` | `--json` | 输出格式 |

退出码：`0` 成功；`2` 用法错误（只给一侧文件、既无 A/B 也无 `--harness`）、文件不存在 / 非法 JSON、`--harness` 不受支持或 `--home` 不存在。

## 输入格式

每个文件是数组（或 `{ tasks: [...] }`），每项：

```json
{ "taskId": "t-001", "score": 2, "accepted": true, "cost": 137 }
```

- `taskId`：字符串或数字，按 `String(taskId).trim()` 匹配；缺失则剔除该条并告警；
- `score`：有限数值，质量 $q_i$；
- `accepted`：可选，缺省按 `score >= 1` 推导；
- `cost`：有限非负数值（Token、秒或金额，口径自定但 A/B 必须一致）。

同一侧重复的 `taskId` 保留首次出现并计入 `duplicate*TaskIds`；非法条目计入 `invalid*Items`。两者都在 `warnings` 中逐条列出。

## 计算口径

1. **内连接**：取两侧都存在的 `taskId`（排序后处理，输入顺序不影响结果），输出 `matchedCount`、`unmatchedBaselineCount`、`unmatchedCandidateCount` 及具体 ID。`matchedCount === 0` → `verdict: 'insufficient_data'`，`ci95 / gainRatio / decision` 为 `null`。
2. **总量比**（仅基于配对任务）：$W(h) = \sum \mathbb{1}[\text{accepted}]$，$C(h) = \sum \text{cost}$，$\eta(h) = C(h) > 0 ? W(h)/C(h) : \text{null}$，增益比 $G = (\eta_0 > 0 \land \eta_1 \ne \text{null}) ? \eta_1/\eta_0 : \text{null}$。
3. **质量差与 bootstrap**：$\Delta q_i = q_i(h_1) - q_i(h_0)$；用 `mulberry32(seed)` 单条随机流，每次重采样 `matchedCount` 次求均值，共 `iterations` 次，排序后取 `sorted[Math.floor(q * (n - 1))]`（$q = 0.025, 0.975$）得 95% CI $[\ell, u]$。
4. **判定表**（记 `costLower = C(h1) < C(h0)`，`costNotHigher = C(h1) <= C(h0)`，按顺序 `if / else if`，无重叠）：

| 规则 | 条件 | `verdict` | 含义 |
|---|---|---|---|
| 1 | `l > 0 && costNotHigher` | `valid_optimization` | 质量显著提升且成本未增 |
| 2 | `l > -ε && l <= 0 && costLower` | `valid_optimization` | 通过非劣效门禁且成本严格下降 |
| 3 | `l > 0 && !costNotHigher` | `quality_cost_tradeoff` | 质量提升但成本更高 |
| 4 | `u <= -ε && costLower` | `cost_quality_tradeoff` | 省成本但质量显著劣化，**绝不宣称优化** |
| 5 | `l <= -ε && u > -ε` | `inconclusive` | CI 跨越 $-\varepsilon$，门禁未决 |
| 6 | 其余 | `regression_or_no_gain` | 质量未提升且成本未降 |

`decision.matchedRule` 给出命中的规则号，`rationale` 给出一句话理由。

### 退化与边界（已在测试中固化）

- `baseline === candidate`：所有 $\Delta q = 0$ → CI `[0, 0]`，$C_1 = C_0$ → 规则 6 `regression_or_no_gain`。
- 全部失败（`accepted` 全为 false）：$W = 0$，$\eta = 0$，$G = 0$（不是 `null`）。
- 零成本：$C = 0$ → $\eta = \text{null}$，$G = \text{null}$；裁决表照常执行。任何情况下输出都不会出现 `NaN` / `Infinity`。
- 可复现：输出不含时间戳；同 seed 两次运行**字节一致**。改变 `--seed` 只改变 bootstrap 噪声，不改变 $W / C / \eta / G$。

## 韧性清单（`--harness`）

输出 `ConfigSnapshot.resilience` 六项：`hasAutoCompaction`、`hasOnDemandRecall`、`hasSubagentIsolation`、`hasPermissionGate`、`hasHookGuard`、`hasRecovery`。

- `status`：`true`（present）/ `false`（missing）/ `'unknown'`（适配器无法判定，IR 为 `null`）；
- `gap`：非 `true` 时的缺口建议；`gaps[]` 汇总全部建议；`summary` 给出 present / missing / unknown 计数。
- 六项均只由**配置证据**确定性映射，不推测：AGY 由 `hooks`（`BeforeTool` / `PreToolUse` → 权限门禁）、`config/agents` 与已装插件 / MCP 名（`pi-worker` / `subagent` → 子代理隔离，`shared-memory` / `memory` / `recall` → 按需召回）判定；Pi 由 `settings.extensions` / `packages` 标识名（`security-gates` / `guard` / `hook`、`permission`、`subagents`、`dcp` / `compact-tools` / `memory`、`network-recovery` / `endpoint-fallback`）、`mcpServers` 名与 pi-worker `workerModeExtensions` / 档位候选数判定。
- 无配置证据的项保持 `'unknown'`（如 AGY 的 `hasAutoCompaction` / `hasRecovery`）——这是诚实边界，不是缺失；请人工核对后再下结论。

## 输出结构（`--json`）

```
# 仅 A/B：直接输出门禁结果
schema: harness-eval/change-gate/1
seed, iterations, epsilon
matchedCount, unmatchedBaselineCount, unmatchedCandidateCount, unmatchedBaselineTaskIds[], unmatchedCandidateTaskIds[]
invalidBaselineItems, invalidCandidateItems, duplicateBaselineTaskIds, duplicateCandidateTaskIds
totals         { baseline: { W, C, eta }, candidate: { W, C, eta } }
gainRatio
tasks[]        { taskId, scoreBaseline, scoreCandidate, deltaQ, acceptedBaseline, acceptedCandidate, costBaseline, costCandidate }
qualityDelta   { mean, min, max, sampleCount }
bootstrap      { method, resamples, quantile, lowerQ, upperQ, lower, upper }
ci95           [l, u]
decision       { costLower, costNotHigher, matchedRule, verdict, rationale }
verdict, warnings[]

# 仅 --harness：{ schema: harness-eval/resilience-checklist/report/1, results: { <harness>: 清单 } }
# 两者同时：{ schema: harness-eval/change-gate-eval/report/1, gate, resilience }
```

清单项字段：`{ id, label, status, gap }`（字段不叫 `key`，因为 JSON 中的 `"key":"..."` 会命中脱敏规则）。所有输出已经 `redactDeep`。

## 解读与行动

1. 只有 `valid_optimization` 可以宣称"可合并"；`quality_cost_tradeoff` 需要人决定是否接受成本；`cost_quality_tradeoff` 禁止当作优化宣传。
2. `inconclusive` 时优先增加配对任务数，而不是调 `--iterations`；`regression_or_no_gain` 说明变更没有收益，应回滚或重新设计。
3. 先看 `unmatched*` 与 `warnings`：大量未配对或非法条目会让结论失去代表性。
4. `$G$（增益比）是"每单位成本换来多少接受率"的相对变化，与 CI 裁决结合使用；$\eta_0 = 0$ 或 `null` 时 $G$ 为 `null`，不要解读为"无变化"。

## 程序化调用

```js
import { evaluateChangeGate, auditResilienceChecklist, mulberry32 } from '<EVAL_ROOT>/scripts/change-gate-eval.mjs';

const gate = evaluateChangeGate(baselineTasks, candidateTasks, { seed: 42, iterations: 2000, epsilon: 0.05 });
const checklist = auditResilienceChecklist({ harness: 'pi', homeDir: '/path/to/home' }); // 或传 config: ConfigSnapshot
```

同模块还导出 `DEFAULTS`、`VERDICTS`、`RESILIENCE_ITEMS`、`renderMarkdown`、`runCli`。
