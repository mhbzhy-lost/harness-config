# 能力持有成本 / ROI 审计规程（维度 2）

> 脚本：`harness-eval/scripts/leverage-roi-audit.mjs`（零外部依赖，仅 Node.js >= 22 内置模块，只读）。

## 用途

回答"我装的这些 Skills / MCP / 规则 / Hooks，值不值它们占用的上下文与维护成本"。对每个能力给出：

- **静态前缀税 h_c**：该能力在稳定前缀中占用的估算 Token（Skills 取 `SKILL.md` 估算；MCP 取 Schema Token；Instructions 取文件估算；Hooks 不进入前缀，记 0）。
- **复用率 r_c = n_c / N_P**：统计窗口内该能力被使用的请求数 / 总请求数（按 `(session, turn)` 去重）。
- **盈亏平衡净节省 Token**：`(α_c · h_c) / r_c`，即"每次调用至少要比通用方案少用多少 Token 才回本"。
- **30 天半衰期复用得分**：`Σ 2^(−Δt_i / 30 天)`，衡量近期是否还在用。
- **状态**：`active` / `low_reuse` / `unused_dead_weight` / `no_traffic`；Rules / Instructions / Hooks 恒为 `not_applicable`。
- **预算红线告警**：MCP > 64 工具或 > 27,500 Token；Skill 目录 > `min(2% · contextWindow, 5000)`；Hooks > 64 个或单超时 > 10 s。

## 调用方式

`<EVAL_ROOT>` 指仓内 `harness-eval/` 目录的绝对路径。

```bash
# 全量审计（默认 --harness all，读取 ~ 下各 Harness；默认输出 JSON，已统一脱敏）
node "<EVAL_ROOT>/scripts/leverage-roi-audit.mjs" --json > /tmp/leverage-roi.json

# Markdown 报告
node "<EVAL_ROOT>/scripts/leverage-roi-audit.mjs" --markdown

# 限定 Harness / 窗口 / 上下文窗口 / 缓存写放大系数
node "<EVAL_ROOT>/scripts/leverage-roi-audit.mjs" --harness pi,claude --days 30 --max-sessions 200 --context-window 200000 --cache-weight 0.2 --json

# 提供 MCP 工具清单以判定 Schema Token 与工具数红线
node "<EVAL_ROOT>/scripts/leverage-roi-audit.mjs" --mcp-inventory /tmp/mcp-inventory.json --json

# 封闭性 / 回归：以假 HOME 运行
node "<EVAL_ROOT>/scripts/leverage-roi-audit.mjs" --home /tmp/fake-home --json
```

`--mcp-inventory` 文件格式（服务名大小写不敏感；`toolCount` / `schemaTokens` 任一可缺省）：

```json
{
  "demo": { "toolCount": 70, "schemaTokens": 30000 },
  "idle": { "toolCount": 4 }
}
```

清单可由 MCP Inspector、`mcptools` 或各宿主的 `mcp list` 导出后手工整理；本仓不会为了得到 Schema 大小去连接任何 MCP 服务器。

## 判定规则

| 条件 | reuseRate | minBreakEvenSavingsTokens | status |
|---|---|---|---|
| `N_P = 0`（窗口内无请求） | `null` | `null` | `no_traffic` |
| `n_c = 0`（有流量但从未使用） | `0` | `null` | `unused_dead_weight` |
| `n_c < 3` 或 盈亏平衡 > 5000 | `n_c / N_P` | `(α_c · h_c) / r_c` | `low_reuse` |
| 其他 | `n_c / N_P` | `(α_c · h_c) / r_c` | `active` |
| Rules / Instructions / Hooks（无调用信号） | — | — | `not_applicable` |

- 示例：`h_c = 285`、`n_c = 1`、`N_P = 18`、`α_c = 0.2` → `r_c = 1/18`，盈亏平衡 `= 0.2 × 285 × 18 = 1026` Token，且 `n_c < 3` → `low_reuse`。
- `h_c` 未知（MCP 未提供 inventory）时盈亏平衡为 `null`，状态仅由 `n_c` 决定。
- 任何输入无效时按 `0` / `null` 处理，输出中绝不出现 `NaN` / `Infinity`。

## 指标解读表

| 指标 | 含义 | 健康范围 | 异常处置 |
|---|---|---|---|
| `harnesses[].totalRequests`（N_P） | 窗口内会话轮次总数 | — | 为 0 时所有能力 `no_traffic`，扩大 `--days` 或 `--max-sessions` |
| `skills[].status` | 见判定规则 | `active` | `low_reuse`：缩正文或合并；`unused_dead_weight`：确认无遥测 caveat 后再卸载 |
| `skills[].holdingTokens` | 常驻描述税（name+description 估算 Token，每请求注入） | 单个 < 300 | 超出则压缩描述，保留触发词即可被路由 |
| `skills[].fullFileTokens` | 整份 `SKILL.md` 估算上界（正文按需加载，非常驻） | 单个 < 1500 | 超出则精简正文 |
| `skills[].halfLifeScore` | 30 天半衰期复用得分 | ≥ 1（近 30 天内至少一次） | 持续衰减到 0 说明已不再使用 |
| `mcpServers[].reuseCount` / `status` | 按 `(session, turn)` 去重的使用请求数 | `active` | `unused_dead_weight` 且无 caveat：候选下线 |
| `mcpServers[].toolCountObserved` | 轨迹中观测到的不同工具名数（下界） | ≤ 64 | > 64 直接触发红线，无需 inventory |
| `mcpServers[].budget` | `{tools, schemaTokens}`：`within` / `exceeded` / `unknown` | `within` | `exceeded`：裁剪工具或拆分为多个按需服务器 |
| `instructions[].holdingTokens` | 规则文件估算 Token 与窗口占比 | 单文件占比 < 2% | 过大则拆分或下沉为 skill |
| `hooks.count` / `maxTimeoutMs` | 启用 Hook 数与最大超时 | ≤ 64 且 ≤ 10000 | 超限：合并 Hook、缩短超时 |
| `skillDirectory.tokens / limit` | 常驻描述税合计 / `min(2% · window, 5000)`；`fullFileTokens` 为全文上界（信息字段） | `within` | `exceeded`：压缩描述或删除 `low_reuse` 技能 |
| `prefixTax` | Instructions + Skills（常驻描述税）+ Agents 估算 Token 合计 | — | 作为整改前后的对照量 |
| `alerts[]` | `{level, code, subject, metric, value, limit}` | 空 | 按 code 处置 |

## 反事实诚实边界

- **MCP Schema Token 不在 IR 中。** 未提供 `--mcp-inventory` 时 `holdingTokens`、`minBreakEvenSavingsTokens` 为 `null`，`budget.schemaTokens` 为 `unknown`；`toolCountObserved` 只是轨迹中实际调用过的工具数下界，不等于工具总数。
- **逐技能调用遥测依赖宿主。** IR 的 `skillInvocations` 由适配器提供；当 `telemetry.skills` 为 `none`（无逐技能遥测）或 `aggregate`（只观测到技能加载工具调用）时，每个技能带 `caveat`，其 `unused_dead_weight` 不可作为卸载依据。此时只能把它当作"审计缺口"，结合宿主自身的技能使用记录复核。
- **Skills 的 h_c 是常驻描述税，不是全文。** `holdingTokens` 只计 name+description（每请求注入的稳定前缀）；整份 `SKILL.md` 的估算在 `fullFileTokens`，正文仅在调用时按需加载。目录红线与 `prefixTax.skillsTokens` 均按常驻口径判定。Instructions 仍为文件估算（全文常驻）。比较应在同一宿主、同一口径下进行。
- **N_P 以轮次代替请求。** IR 每轮至少一次 LLM 请求，但不含精确请求数，复用率是保守估计。
- **半衰期得分不是价值判断。** 低频但高价值的技能（例如只在发布时用）得分低是正常的，应结合盈亏平衡与实际收益解读。
- **Rules / Hooks 永远 `not_applicable`。** 它们没有调用信号，不会也不应被误判为 `unused_dead_weight`；它们的预算合规单独报告。

## 各 Harness 配置整改建议

| Harness | 能力来源 | 整改建议 |
|---|---|---|
| AGY | `~/.gemini/config/skills.json`（技能目录 / `SKILL.md` / 技能容器目录）、`config/plugins/<plugin>/skills/`、`~/.agents/skills/`、`settings.json.mcpServers`、`config/mcp_config.json`、`config/plugins/<plugin>/(mcp_config.json \|\| mcp.json)`（`config.json.plugins[<name>].enabled=false` 标记停用）、`config/rules/*.md`、`settings.json.hooks`、`config/hooks.json` 与插件 `hooks.json`（支持按 hook 名分组嵌套） | 清理 `low_reuse` 技能；MCP 按需拆分；Hook 超时 ≤ 10 s |
| Pi | `~/.pi/agent/settings.json` 的 `skills[]`（技能目录 / `SKILL.md` / 技能容器目录）、`<rootDir>/skills/`、`~/.agents/plugins/*/skills/`、`~/.agents/skills/`、`mcp.json`、`~/.agents/plugins/<plugin>/(mcp_config.json \|\| mcp.json)`、社区包、`AGENTS.md`、pi-worker `config.json` | `pi/settings.json` 只放锁版通用包；本机临时包不进模板；`AGENTS.md` 下沉为 skill |
| Qwen Code | `~/.qwen/settings.json` 的 MCP、`QWEN.md`、`agents/*.md` | 同上；`review-agent` 的模型依赖在目标机器自配，不扩大同步范围 |
| Claude Code | `~/.claude/skills/`、`agents/`、`~/.claude.json` 的 `mcpServers`、`settings.json` hooks | MCP 工具 > 64 的服务器改为按需启用；`CLAUDE.md` 与 skills 去重 |
| Codex | `~/.codex/skills/`、`config.toml` 的 `mcp_servers`、`hooks.json` | 同上 |
| OpenCode | `opencode.json(c)` 的 `mcp`、`AGENTS.md` | 同上 |

通用整改顺序：

1. 先处理 `alerts[]` 中的红线（MCP 工具数 / Schema Token、Skill 目录总量、Hook 数量与超时）。
2. 再看 `telemetry.skills`：若为 `none`，先补遥测或接受审计缺口，不要据此批量卸载。
3. 对无 caveat 的 `unused_dead_weight` MCP 服务器与技能，确认后禁用。
4. 对 `low_reuse`：先缩正文 / 裁剪工具，再考虑合并；每次整改后复跑比较 `prefixTax.totalTokens`。
5. `low_reuse` 但业务关键的技能，保留并在评审中注明理由，不追求全部 `active`。

## 退出码

- `0`：成功。
- `1`：参数或环境错误（`--home` 不存在、`--cache-weight` 越界、`--context-window` 非正整数、`--mcp-inventory` 文件不存在或非 JSON 对象、未知 harness 等），错误以 JSON 写入 stderr。
