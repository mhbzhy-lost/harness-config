# 跨 Harness 编排适配与设计来源

> 属于 `code-review` skill（[../SKILL.md](../SKILL.md)）。何时读取：在 AGY（Antigravity）/ Pi 主会话 / Qwen Code 任一宿主派发子代理前，需要各宿主的 Coordinator / Detector / Verifier 派发方式、并发与隔离约束、收口核验方式与通用前置检查时。编排权威在宿主规则（AGY `agy/rules/harness-config.md`、Pi `pi/GLOBAL.md`），本文件只做执行层适配。

## 跨 Harness 编排适配

| 宿主 | Coordinator | Detector 派发 | Verifier 派发 | 并发与隔离 | 收口 |
| --- | --- | --- | --- | --- | --- |
| **AGY**（Antigravity） | 主 Agent | 用户选 `pi-worker heavy`：`pi_worker_start(tier: "heavy", readOnly: true, cwd: <repo>, prompt: <Detector 模板>)`，每路一个 task；选 `swarm carbon` / `swarm claude opus 5.5`：向对应只读 worker 下发 Detector 模板（worker 未挂载外部 MCP 时经薄 CLI `node ~/.gemini/config/plugins/code-review/src/cli.ts` 直调同一 `reviewId` 台账，不改由主 Agent 中继） | 另起 `pi_worker_start`（新 task 即新会话）或另一 swarm worker，`voterId` 不同于所有 Detector；`high` / `max` 优先拆出独立 Verifier 或按透镜分派不同 `voterId` | `readOnly: true` 同 `cwd` 可并发 2–4 路；swarm 多 worker 并发；首次派发前先 `pi_worker_monitor` 绑定会话；等待回执不轮询 | 主 Agent `render_report` + 按 `executedCommands` / `eventsPath` / `file:line` 核验（见 `pi-worker` skill「磁盘证据核验」） |
| **Pi 主会话** | 主会话 | 按规则先 `subagent({ action: "models" })` + `ask_user_question` 选定审查模型；再 `subagent({ agent: "reviewer", model, task: <Detector 模板>, workflow: "parallel" })` 多路 `shuffleSeed` 并行，或 `workflow: true` 写检测→验证流水线脚本 | 第二阶段再派 `reviewer`（新 run、不同 `voterId`）用 Verifier 模板 | `reviewer` 必须 fresh context（默认不 fork）且 `async: true`（前台子会话不加载 ambient 扩展，拿不到插件 MCP）；`reviewer` 默认 `tools` 不含 MCP，需本机 `subagents.agentOverrides.reviewer.tools` 含 `mcp:code_review__code_review`（即 server `code-review__code-review`，或逐项 `mcp:code_review__code_review/code_review_inventory` 等 4 个）并保留 `read, grep, find, ls`；`reviewer` 不继承 skills，故模板必须自含细则 | 主会话 `render_report` + 核验 `file:line`；经 `subagent_supervisor` 应答子代理提问 |
| **Qwen Code** | 主模型 | 后台子代理（`run_in_background: true`，派单显式只读约束；可沿用 `/review` 的 `review-agent` 或 `general-purpose`），每路独立 `passId`；无 MCP 时同 AGY 以 `~/.agents/plugins/code-review/src/cli.ts` 回退 | 另一组后台子代理，独立 `voterId` | 只读任务并行 2–4 路；`code_review_*` 以实际暴露的工具名为准 | 主模型 `render_report` + 核验后统一回复 |

通用前置检查（任一宿主）：

1. `code-review` 插件已链接到该宿主的插件目录（Pi `~/.agents/plugins`、AGY `~/.gemini/config/plugins`，由 `init-pi.sh` / `init-qwen.sh` / `init-agy.sh` 幂等维护）；子代理回报「没有 `code_review_*` 工具」时先修链接，不改用人工通读；链接正常但该子代理确实拿不到外部 MCP（如 Swarm 只读 worker）时改走薄 CLI。
2. 子代理的 `cwd` 传仓库根（多仓审查时传主仓根），避免 `file` 相对路径解析错位。
3. 多个子代理共享同一 `reviewId` 时台账自带跨进程排他锁，主 Agent 不需要串行化投票。

## 致谢与设计来源

- **Anthropic `claude-security`（Apache-2.0）**：借鉴其覆盖率台账思想（未覆盖目标必须显式列出，报告顶部标 `INCOMPLETE_COVERAGE`，不得宣称完整）与三透镜确定性验证思想（由代码计票、2 票机械封顶 `medium`、`decisiveLocation` 必须真实存在，不信任模型自述置信度）。
- **Cursor Bugbot**：借鉴其随机化 diff 顺序的多路并行检测（每路独立上下文 + 不同 `shuffleSeed`，提升召回多样性）与「宽进严出」原则（检测端宽进、验证端严出）。
- 本插件为独立实现，未包含上述项目的代码，仅借鉴方法论。
