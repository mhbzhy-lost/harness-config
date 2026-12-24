# 四阶段标准流逐步细则

> 属于 `code-review` skill（[../SKILL.md](../SKILL.md)）。何时读取：进入任一 Stage 前，需要 Detector / Verifier 的完整职责、红线全表、每一步的参数与核对项，或入口中被压缩掉的操作细节时。派单模板见 [dispatch-templates.md](dispatch-templates.md)。

## 架构与分层（原文）

> **分层**：本技能只写执行细则（工具契约、派单模板、阶段流、跨 Harness 适配）；**编排权威**（何时必须走本插件、派给谁、何时让用户选模型）在宿主规则——AGY 见 `agy/rules/harness-config.md`「子代理路由」，Pi 见 `pi/GLOBAL.md`「Pi 主会话工作流与子代理路由」。两者冲突以宿主规则为准。
>
> **一句话流程**：主 Agent `code_review_inventory` 建账切片 → 独立只读 Detector 经 `code_review_slice(sliceIds 批量)` / `code_review_blast_radius` 自主深挖，收尾用一次 `submit_candidates(…, coverageEntries)` 同时交候选并闭合覆盖 → 另一组独立只读 Verifier 用一次 `record_votes` 批量投三透镜（纯 `low` / `info` 候选在 `low` / `medium` 档免起 Verifier，主 Agent 快核收口）→ 主 Agent `render_report` 确定性裁决并核验 `file:line`。**所有结论只认台账，不认子代理自述。**
>
> **轮次预算（高思考模型必读）**：每个子代理的每一轮思考都很贵，编排以「压缩 turn 数」为第一目标——Detector 读切片用 `sliceIds` 一次拉多个小切片、收尾一次 `submit_candidates + coverageEntries`；Verifier 一次 `record_votes` 投完所有票，**禁止**逐条串行 `record_vote`。

## 角色分工与红线

| 角色 | 由谁担任 | 职责 | 红线 |
| --- | --- | --- | --- |
| **Coordinator** | 主 Agent / 主会话 | 调 `code_review_inventory` 建账；按 `recommendedStrategy` 派单；收口 `render_report`；核验关键 `file:line`；统一向用户汇报 | 禁止直接盲读整仓 diff 自称完成审查；禁止绕过台账自称「高置信度」；未经用户同意不代为执行 `setup.sh` |
| **Detector**（检测者） | 独立只读子代理，每路一个，`passId` 各异 | 经 `code_review_slice(sliceIds)` / `code_review_blast_radius` Recall-first 自主深挖；收尾一次 `submit_candidates(…, coverageEntries)` 写回同一 `reviewId` | 不改文件、不投票、不 `render_report`；不通读整仓源码；不逐条 `mark_coverage` |
| **Verifier**（验证者） | 另一组独立只读子代理，`voterId` 不同于任何 Detector | 经 `get_findings` 两步查账（紧凑索引 → 按需批量详情）取候选，按 `REACHABILITY` / `IMPACT` / `DEFENSES` 核验源码并一次 `record_votes` 批量投票 | 不改文件、不新增 finding；`decisiveLocation` 必须亲自核对；**禁止逐条串行 `record_vote`** |

- 检测与验证**必须**是相互隔离的只读会话（fresh context），并带不同 `voterId`；允许跨执行器混搭（例如 `pi-worker heavy` 检测、`swarm` 模型验证），全部收敛到同一 `reviewId` 由台账确定性计票。
- **三透镜投票独立性**：同一 `voterId` 投满多个透镜不阻断流程，但报告会附 `singleVoterWarnings`，主 Agent 汇报时须如实转述。`high` / `max` 档优先拆出独立 Verifier（或按透镜分派不同 `voterId`，如 `v-reach-*` / `v-impact-*` / `v-def-*`），避免单代理连投三票；至少保证 Verifier 与所有 Detector 不同 `voterId`。

## 四阶段标准流

### Stage 1 — 主 Agent 建账与分发

1. 明确范围：`repoPath`、`mode`、`relatedRepos`（跨仓时）、`base` / `head` 或 `sinceReviewId`（增量复审）、`effort`（用户未指定按上表选，默认 `medium`）。
2. 调 `code_review_inventory`，记录 `reviewId`、`baseRef`、`headCommit`、`isWorkingTree`、`slices[]`、`contextFiles[]`、`inheritedFindings?`、`recommendedStrategy`、`ruleGroups[]`、`excludedFiles[]` / `excludedTotal`、`recommendedGroups?`、`warnings?`。需要自定义规则时传 `ruleConfigPath`（须位于 `repoPath` / `relatedRepos` 内），不解析规则传 `includeRules: false`。
   - **全部排除兜底**：`files: []` 且 `excludedTotal > 0` 表示所有变更均被排除（`.env` / 凭据、`node_modules` 等）。不派 Detector、不调 `render_report`，直接向用户汇报「本次变更无可审查文件」，列出 `excludedFiles[]` 的 `reason` 分布与 `warnings[]`，不得表述为「审查通过 / 无问题」。
3. 按上文「运行时降级指引」处理 `astRuntimeStatus`。
4. 分发：按 `recommendedStrategy.passes` × `shuffleSeeds[i]` 准备 Detector 派单。各路都拿到**全部**切片，只是阅读顺序不同（`shuffleSeed` 不同）；切片过多时也可按路分片，但所有切片的总覆盖率必须闭合。`high` / `max` 把 `signature_change` 等风险标签写进派单。变更 **> 10 文件**时 inventory 返回 `recommendedGroups[]`（`header_source` / `test_source` / `i18n_variant` / `shared_symbol` / `same_directory` 语义亲和分组）：以 `groupId` 为单位并发派单，每组从其 `sliceIds[]` 起读并轮转覆盖其余分组；总覆盖率仍须闭合。
5. 记录每路 `passId`（建议 `p{i}-<执行器>`）与 `voterId` 命名（`v{j}-<执行器>`），Detector 与 Verifier 严禁复用。

### Stage 2 — 独立只读 Detector：Recall-first 自主深挖

- 每路一个独立只读子代理，使用下方 **Detector 模板**，显式传入 `reviewId`、切片清单、`shuffleSeed`、`passId`、`reviewerModel`。
- **无固定 checklist**：不给子代理「检查 X/Y/Z」清单，让它从变更符号出发自主追线索（调用方、被调方、类型/接口变更、错误处理路径、并发与资源释放、输入校验边界），先用 `code_review_blast_radius` 查跨仓调用方，再读对应切片或用只读命令核对源码。
- **批量读切片**：`estimatedTokens` 之和不超默认总预算（`min(48000, maxSliceTokens×2, 18000)`）的小切片用一次 `code_review_slice(sliceIds: [...])` 全部拉回，不要逐个 `sliceId` 串行；超预算时按预算分组批量读，或对单个大切片单独读。**宿主截断**：在单次 MCP 输出上限约 `20KB`（≈ `5,000` tokens）的宿主（如 Pi / `pi-worker`）中仅合并合计 `<= 4500` tokens 的小切片；遇到 `[Full output: ... (read it with offset/limit)]` 落盘提示时必须用 `read(offset/limit)` 分页读完，禁止用 `codemode` 原样打包多切片造成二次截断。
- **影响面下钻**：`code_review_blast_radius` 默认返回多行紧凑 Markdown（`structuredContent` / `--raw-json` 为 JSON）；被省略的调用点按 `omittedByFile` 传 `files=[...]` 过滤、单符号按 `offset=nextOffset` 翻页，只需调用方位置时传 `includeSnippets=false` 压缩输出。
- **抑噪音**：纯风格/排版/命名偏好、注释拼写、编译器或 lint 已能捕获的告警、无具体失败路径的「建议」一律不提交。
- **宽进**：只要能指出具体失败路径（输入 → 代码路径 → 错误结果）就作为候选提交，由 Stage 3 严出。
- 子代理收尾**一次** `submit_candidates(…, coverageEntries: [...])`：候选与覆盖率闭合在同一调用完成（`coverageEntries` 为分配切片的 `sliceId` / `partId` → `scanned`，确实无法审查的 → `skipped` + `reason`）；**不投票**。响应 `coverageSummary.pending` 必须为 0（仅就本路分配的切片而言）。
- Detector 返回后主 Agent 只核对：`coverageSummary` / `coverage.pending` 是否清零、`rejected[]` 是否有需补正的坐标错误（可让同路 `passId` 重提，幂等）。

### Stage 3 — 独立只读 Verifier：三透镜对抗投票（`medium+` 候选或 `high` / `max` 档）

- **门控**：`low` / `medium` 档且全部候选最高严重度 `<= low` → 不起 Verifier，主 Agent 逐条读 `file:line` 快核后在汇报中原样转述（保持 `unverified`）；否则另派独立验证子代理（fresh context、`voterId` 不同于所有 Detector），使用下方 **Verifier 模板**。
- **两步查账（只读，不改变状态）**：先 `get_findings(status="unverified")` 取紧凑索引（`hasMore` 时按 `offset` / `limit` 翻页），再按需 `get_findings(findingIds=[4..6 条], includeDetails=true)` 分批取 `description` / `evidence` 等完整详情；`render_report(requireVerification: false)` 仍可用但输出更大，不作为首选。
- 对每个 finding 独立重新核验源码后分别投三票：`REACHABILITY`（决定性位置在 `headCommit` / 快照下是否存在、是否可触发）、`IMPACT`（成立时的实际影响是否与 `severity` 相称）、`DEFENSES`（上游校验、捕获、测试、开关等既有防御是否使其不成立 → `FALSE_POSITIVE`）。
- **不对称错误成本（P3）**：漏删一条误报只多花人工几秒钟，误杀一条真实缺陷则永远丢失。`FALSE_POSITIVE` 票（尤其 `DEFENSES`）的 `rationale` 必须给出磁盘可核验的防御代码位置或证伪路径，严禁以「看起来没问题 / 无法确认」投否决票；无法核实则投 `TRUE_POSITIVE` 并写明疑点交主 Agent 裁决。`decisiveLocation` 可附 `existingCode`（唯一片段，≤ 2000 字符）自动校准行号，因歧义被拒时加长唯一片段后重提。
- **一次 `record_votes` 提交全部票**（全部 finding × 三透镜拼成一个 `votes[]`，顶层 `voterId`；`> 100` 条时按 100 分批）：每票 `decisiveLocation` 必须是验证者亲自核对过的 `file:line`；响应 `rejected[]` 中的票按 `reason` 修正后用同一 `record_votes` 重提（已入账的票不必重投，同 lens 重投只覆盖）。**禁止**逐条串行 `record_vote`。
- `max` 档：对 `high` / `critical` 候选尝试运行项目自带测试或最小反证命令（只读）再投票。
- Verifier 不新增 finding；发现的新问题写入返回，由主 Agent 决定是否追加一路 Detector（新 `passId`）。

### Stage 4 — 主 Agent 收口与确定性裁决

1. 调 `render_report`（默认 `requireVerification: true`）；增量复审时先对 `inheritedFindings` 逐条 `markResolvedInherited`（`resolved` / `still_present` / `dismissed` + `reason`）再渲染。
2. 检查 `coverage.pending`：不为 0 则回到 Stage 2 补齐（或对确实无法审查的目标 `skipped` + `reason`），**不得**带着 `INCOMPLETE_COVERAGE` 宣称审查完成；如实汇报时必须原样转述遗漏清单。
3. 抽查：对每条 `verified` 的 `high` / `critical` finding，主 Agent 直接读取 `file:line` 源码核实；对 `singleVoterWarnings` 逐条说明。
4. 汇报结构：`revisionStamp` → 覆盖率 → 已验证问题（按 severity）→ 待验证问题 → 已过滤误报数 → 投票独立性提示 → 继承 finding 处置 → 覆盖率明细（可折叠）。**严禁**绕过台账、凭子代理总结或主观印象自称「高置信度」；`confidence` 只引用报告字段。
5. 汇报后附 `reviewId` 与 `revisionStamp`，便于后续增量复审经 `sinceReviewId` 继承。
