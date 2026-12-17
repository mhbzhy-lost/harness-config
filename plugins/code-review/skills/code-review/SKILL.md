---
name: code-review
description: 跨仓通用代码审查与全量模块审计的执行细则——AST 短窗口切片、确定性审查台账、Recall-first 多路检测与三透镜（REACHABILITY / IMPACT / DEFENSES）对抗投票，底层为 code_review_inventory / code_review_slice / code_review_blast_radius / code_review_ledger 四个 MCP 工具（未挂载 MCP 的只读子代理经薄 CLI `src/cli.ts` 直调同一台账）。Use when performing a code review of a diff, PR, MR or whole branch, a cross-repo blast-radius analysis, or a full-module audit in any harness (AGY pi-worker / swarm, Pi pi-subagents reviewer, Qwen Code). 触发词：代码审查、审一下、审查 PR/MR、分支验收、跨仓影响面、全量模块审计、审计、审查报告、三透镜投票、覆盖率台账、code review、PR review、MR review、blast radius、audit。
---

# code-review：四阶段审查编排与三透镜验证（执行细则）

> **分层**：本技能只写执行细则（工具契约、派单模板、阶段流、跨 Harness 适配）；**编排权威**（何时必须走本插件、派给谁、何时让用户选模型）在宿主规则——AGY 见 `agy/rules/harness-config.md`「子代理路由」，Pi 见 `pi/GLOBAL.md`「Pi 主会话工作流与子代理路由」。两者冲突以宿主规则为准。
>
> **一句话流程**：主 Agent `code_review_inventory` 建账切片 → 独立只读 Detector 经 `code_review_slice(sliceIds 批量)` / `code_review_blast_radius` 自主深挖，收尾用一次 `submit_candidates(…, coverageEntries)` 同时交候选并闭合覆盖 → 另一组独立只读 Verifier 用一次 `record_votes` 批量投三透镜（纯 `low` / `info` 候选在 `low` / `medium` 档免起 Verifier，主 Agent 快核收口）→ 主 Agent `render_report` 确定性裁决并核验 `file:line`。**所有结论只认台账，不认子代理自述。**
>
> **轮次预算（高思考模型必读）**：每个子代理的每一轮思考都很贵，编排以「压缩 turn 数」为第一目标——Detector 读切片用 `sliceIds` 一次拉多个小切片、收尾一次 `submit_candidates + coverageEntries`；Verifier 一次 `record_votes` 投完所有票，**禁止**逐条串行 `record_vote`。

## 致谢与设计来源

- **Anthropic `claude-security`（Apache-2.0）**：借鉴其覆盖率台账思想（未覆盖目标必须显式列出，报告顶部标 `INCOMPLETE_COVERAGE`，不得宣称完整）与三透镜确定性验证思想（由代码计票、2 票机械封顶 `medium`、`decisiveLocation` 必须真实存在，不信任模型自述置信度）。
- **Cursor Bugbot**：借鉴其随机化 diff 顺序的多路并行检测（每路独立上下文 + 不同 `shuffleSeed`，提升召回多样性）与「宽进严出」原则（检测端宽进、验证端严出）。
- 本插件为独立实现，未包含上述项目的代码，仅借鉴方法论。

## 角色分工与红线

| 角色 | 由谁担任 | 职责 | 红线 |
| --- | --- | --- | --- |
| **Coordinator** | 主 Agent / 主会话 | 调 `code_review_inventory` 建账；按 `recommendedStrategy` 派单；收口 `render_report`；核验关键 `file:line`；统一向用户汇报 | 禁止直接盲读整仓 diff 自称完成审查；禁止绕过台账自称「高置信度」；未经用户同意不代为执行 `setup.sh` |
| **Detector**（检测者） | 独立只读子代理，每路一个，`passId` 各异 | 经 `code_review_slice(sliceIds)` / `code_review_blast_radius` Recall-first 自主深挖；收尾一次 `submit_candidates(…, coverageEntries)` 写回同一 `reviewId` | 不改文件、不投票、不 `render_report`；不通读整仓源码；不逐条 `mark_coverage` |
| **Verifier**（验证者） | 另一组独立只读子代理，`voterId` 不同于任何 Detector | 经 `get_findings` 两步查账（紧凑索引 → 按需批量详情）取候选，按 `REACHABILITY` / `IMPACT` / `DEFENSES` 核验源码并一次 `record_votes` 批量投票 | 不改文件、不新增 finding；`decisiveLocation` 必须亲自核对；**禁止逐条串行 `record_vote`** |

- 检测与验证**必须**是相互隔离的只读会话（fresh context），并带不同 `voterId`；允许跨执行器混搭（例如 `pi-worker heavy` 检测、`swarm` 模型验证），全部收敛到同一 `reviewId` 由台账确定性计票。
- **三透镜投票独立性**：同一 `voterId` 投满多个透镜不阻断流程，但报告会附 `singleVoterWarnings`，主 Agent 汇报时须如实转述。`high` / `max` 档优先拆出独立 Verifier（或按透镜分派不同 `voterId`，如 `v-reach-*` / `v-impact-*` / `v-def-*`），避免单代理连投三票；至少保证 Verifier 与所有 Detector 不同 `voterId`。

## 运行时降级指引

看 `code_review_inventory` 返回的 `astRuntimeStatus` 与各 `files[].astMode` / `fallbackReason`：

| `fallbackReason` | 含义 | 处置 |
| --- | --- | --- |
| `missing_runtime` | tree-sitter WASM 运行时未安装（返回带 `setupHint`） | **提示用户**在插件目录执行 `bash <plugin_root>/scripts/setup.sh`（幂等）；用户同意后可代为执行，完成后**重新** `code_review_inventory`（旧 `reviewId` 台账作废） |
| `load_error` | 运行时 / 语法 wasm 加载阶段失败（`detail` 为脱敏错误，返回带 `setupHint`；如语法 wasm 损坏或 ABI 高于锁版运行时） | 同上提示，并建议 `bash <plugin_root>/scripts/setup.sh --force` 重装 |
| `unsupported_language` | 文件类型不在语言映射内：描述性 / 数据 / 纯配置语言（如 `.idl` / `.yaml` / `.json` / `.toml` / `.md` / `.html` / `.css` / `.xml` / `.ini` / `.csv`）按文本行号兜底；`.sh` / `.bash` / `.zsh` / `.dart` / `.proto` 等 **已开启** 的编程语言不再降级 | 正常降级为文本行号兜底，**不提示** `setup.sh` |
| `traversal_error` | 语法已加载但 `parser.parse` / 树遍历阶段抛错（插件规则缺陷或语法运行时不兼容；`detail` 为脱敏错误，**不附** `setupHint`） | 按文本行号兜底继续审查；在汇报中附 `detail` 反馈给插件维护者，重装依赖无济于事 |

- `<plugin_root>` = 本技能所在插件根目录（本文件位于 `<plugin_root>/skills/code-review/SKILL.md`）。
- 语言覆盖：锁定 `web-tree-sitter@0.27.3 + tree-sitter-wasm@2.0.5`，已开启三客户端（iOS / Android / HarmonyOS / Flutter）与前后端的全部非描述性编程语言（TS/JS/TSX、Kotlin/Java/Groovy/Gradle、Swift/ObjC、Dart、C/C++/ObjC++/CUDA/GLSL、C#、Go、Rust、Python、Ruby、PHP、Scala、Bash、Lua、Zig、Elixir/Erlang、Haskell、OCaml、ReScript、Elm、Clojure、PowerShell、Perl、Solidity、GraphQL、Protobuf、SQL、Prisma、Terraform/HCL、CMake、Make、Nix、Dockerfile、Just 等）；前端 SFC（`.vue` / `.svelte` / `.astro`）对 `<script>` / frontmatter 块按 `lang` 属性（默认 TS/JS）子解析，符号行号已回映到 SFC 文件。映射表见 `src/ast.ts` 的 `LANGUAGE_BY_EXTENSION` / `LANGUAGE_BY_BASENAME`。
- 降级态仍可完成审查（`astMode: "fallback"`，`blast_radius` 退化为文本匹配 `astFiltered: false`），不阻塞流程；但报告须注明 AST 未生效。
- Node.js >= 22.18.0 为硬性下限；`code_review_*` 工具整体不可用时按宿主规则如实报告阻塞，**不静默改为人工通读**。

## MCP 优先、无 MCP 回退 CLI

四个工具既可经 MCP 调用，也可经插件自带薄 CLI 直调（零外部依赖）：CLI 直接复用 server 的 `callTool`，与 MCP 共享同一份 Schema 校验、业务分发与跨进程台账排他锁，读写同一 `reviewId`。只读子代理（如 AGY Swarm `carbon` / Claude 系列 worker）未挂载外部 MCP 时用 CLI，**仍由子代理自身直调同一台账，不改由主 Agent 中继**，Detector / Verifier 保持独立上下文。

```bash
# 用法：node <plugin_root>/src/cli.ts <tool> [--json '<json>' | --json-file <path>] [--raw-json]
# 未传 --json / --json-file 且 stdin 非 TTY 时从 stdin 读 JSON；工具名可用短别名 inventory / slice / blast-radius / blast_radius / ledger 或完整名
node ~/.gemini/config/plugins/code-review/src/cli.ts inventory --json '{"repoPath": "/abs/repo", "mode": "diff", "effort": "high"}'
# 批量读多个小切片（一次调用，可选 maxTokens 总预算，默认 min(48000, maxSliceTokens*2, 18000)）
node ~/.gemini/config/plugins/code-review/src/cli.ts slice --json '{"reviewId": "r-xxx", "sliceIds": ["slice-1", "slice-2", "slice-3"], "shuffleSeed": 42}'
node ~/.gemini/config/plugins/code-review/src/cli.ts blast-radius --json '{"reviewId": "r-xxx", "symbols": ["computeDiscount"]}'
# Detector 收尾：候选 + 覆盖闭合一次完成（同一次锁，任一 coverage 非法整批报错不落盘）
node ~/.gemini/config/plugins/code-review/src/cli.ts ledger --json '{"action": "submit_candidates", "reviewId": "r-xxx", "passId": "p1-x", "findings": [...], "coverageEntries": [{"target": "slice-1", "status": "scanned"}, {"target": "slice-2", "status": "scanned"}]}'
# Verifier：一次批量投三透镜（voterId 由顶层继承；单条非法进 rejected[]，其余票照常入账）
node ~/.gemini/config/plugins/code-review/src/cli.ts ledger --json '{"action": "record_votes", "reviewId": "r-xxx", "voterId": "v1-x", "votes": [{"findingId": "F-...", "lens": "REACHABILITY", "verdict": "TRUE_POSITIVE", "decisiveLocation": {"file": "src/a.ts", "line": 3}, "rationale": "..."}, {"findingId": "F-...", "lens": "IMPACT", "verdict": "TRUE_POSITIVE", "decisiveLocation": {"file": "src/a.ts", "line": 3}, "rationale": "..."}, {"findingId": "F-...", "lens": "DEFENSES", "verdict": "FALSE_POSITIVE", "decisiveLocation": {"file": "src/a.ts", "line": 7}, "rationale": "..."}]}'
# 单票 record_vote 仍 100% 兼容（仅用于补票 / 覆盖同 lens）
node ~/.gemini/config/plugins/code-review/src/cli.ts ledger --json '{"action": "record_vote", "reviewId": "r-xxx", "findingId": "F-...", "lens": "REACHABILITY", "verdict": "TRUE_POSITIVE", "decisiveLocation": {"file": "src/a.ts", "line": 3}, "rationale": "...", "voterId": "v1-x"}'
```

- 成功：stdout 输出 `content[0].text`（切片 / 影响面 / 报告 / `get_findings` 为多行紧凑 Markdown，其余为 JSON；`--raw-json` 改为 `structuredContent` 的 0 缩进多行紧凑 JSON），退出 0；参数错误或工具 `isError`：错误信息在 stderr，退出 1。`--help` 查看全部别名与下钻 / 查账示例。
- AGY 侧插件路径为 `~/.gemini/config/plugins/code-review`（由 `init-agy.sh` 软链到仓内 `plugins/code-review`）；其他宿主按各自插件目录替换。

## MCP 工具速查

Server 名 `code-review`。下文统一写短名 `code_review_*`；宿主暴露的全名带前缀（AGY：`mcp_code-review_code-review_code_review_inventory`；Pi：`mcp__code_review__code_review__code_review_inventory`），以宿主 `tools/list` 实际名称为准。所有工具入参均 `additionalProperties: false`。

### `code_review_inventory` — 建账与切片

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `repoPath` | 是 | 主仓路径（内部 `realpath` 规范化） |
| `mode` | 是 | `"diff"`（增量差异）/ `"audit"`（全量模块审计叠加层） |
| `relatedRepos?` | 否 | 关联仓路径数组，用于跨仓影响面 |
| `base?` / `head?` | 否 | 显式基准；给了就不再做「脏工作区 → 上一提交」回退 |
| `sinceReviewId?` | 否 | 增量复审：继承上次 finding（`inheritedFindings[]`，保留原 `findingId`） |
| `includePaths?` / `excludeGlobs?` | 否 | 范围过滤 |
| `maxSliceTokens?` | 否 | `4000..48000`，默认 `9000`；单文件最多拆 `16` 个 part（`MAX_PARTS_PER_FILE`，末尾 part 附 note 标明剩余行范围 `[nextLine..lineCount]` 可按需 `read_file`） |
| `effort?` | 否 | `low` / `medium` / `high` / `max`，默认 `medium` |

默认基准解析（未传 `base` / `head` / `sinceReviewId`）：工作区 dirty → 对 `HEAD` 的工作区差异 + 未跟踪文件（`isWorkingTree: true`，按快照校验行号）；工作区干净 → `HEAD~1..HEAD`（无提交时对空树）。

关键返回：`reviewId`、`baseRef`、`headCommit`、`isWorkingTree`、`astRuntimeStatus`、`files[]`（`fileRef{repo,path}`、`status`、`isBinary`、`isGitlink?`、`lineCount`、`astMode`、`fallbackReason?`、`riskTags[]`、`changedSymbols[]`、`partIds[]`、`coverageStatus`、`skipReason?`（`binary` / `gitlink`））、`slices[]`（`sliceId`、`parts[]`、`format`、`estimatedTokens`、`lineCount`、`riskTags`、`truncated`）、`contextFiles[]`、`coverage`、`inheritedFindings?`、`recommendedStrategy`、`totalChangedLines`、`coreChangedLines`、`coreChangedFileCount`、`totalEstimatedTokens`。git submodule / 嵌套仓（gitlink）自动记 `coverageStatus: "skipped"`（`skipReason: "gitlink"`），不读内容、不计行数、不会因读目录崩溃。

`recommendedStrategy`：`passes`（检测路数）、`shuffleSeeds[]`（与 `passes` 对应、由 `reviewId` 确定性派生）、`requireBlastRadius`（`high` / `max` 为 true）、`sweepPass`（`max`）、`auditOverlay`（`audit`）、`autoContracted`、`note?`。**派单直接照此执行，不自定路数。**

### `code_review_slice` — 读取切片（单读 / 批量）

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `reviewId` | 是 | |
| `sliceId` / `sliceIds` | 至少一个（互斥） | `sliceId` 单切片；`sliceIds` 批量：`1..8` 个 `sliceId`（去重保序），一次调用取回多个切片 |
| `shuffleSeed?` | 否 | 传本路 `shuffleSeeds[i]`：决定 items / blocks 呈现顺序（多路多样性的来源；批量时对各切片统一生效） |
| `includeFullFileIfSmall?` | 否 | 默认 `true`：文件 ≤ 150 行时附完整带行号源码（`diff` 模式下被修改的**测试文件**例外：只保留 hunk + AST 扩展块，防止单测文件撑爆切片） |
| `format?` | 否 | `"diff_ast"`（默认，hunk 扩展到完整 AST 节点）/ `"skeleton"`（签名级摘要，audit 叠加层用）/ `"full"`（整文件） |
| `maxTokens?` | 否 | 仅批量生效：整份输出总预算，`4000..48000`，默认 `min(48000, maxSliceTokens×2, 18000)`；超出按顺序截断并标 `truncated` |

返回（单切片）：`estimatedTokens`、`truncated`、`items[]`（`fileRef`、`partId`、`coordinateSpace: "new" | "old"`、`astMode`、`blocks[]`，每个 block 带 1-based 闭区间 `startLine` / `endLine`）、`coverageTargets[]`（本切片对应的 `sliceId` 与各 `partId`，可直接喂给 `submit_candidates(coverageEntries)` / `mark_coverage`）。`deleted` 文件的行号在 `old` 坐标空间。MCP 的 `content[0].text` 为可直接阅读的 Markdown（元信息头 + 带行号代码块），`structuredContent` 为上述结构化对象。

返回（批量 `sliceIds`）：`{ reviewId, sliceIds[], shuffleSeed, estimatedTokens, truncated, maxTokens, slices[] }`，`slices[]` 顺序与 `sliceIds` 一致、每项即单切片结构；`content[0].text` 为紧凑 Markdown 分节（每节附自己的 `sliceId` 与 `coverageTargets`，被预算截断 / 省略的切片在末尾「预算截断说明」列出，需单独补读）。

**宿主截断指引**：工具默认批量预算 `18000` 兼容大上下文宿主；但在单次 MCP 输出上限约 `20KB`（≈ `5,000` tokens）的宿主（如 Pi / `pi-worker`）中，批量 `sliceIds` **仅合并合计 `<= 4500` tokens 的小切片**，大切片单独读取；遇到 `[Full output: ... (read it with offset/limit)]` 落盘提示时，**必须**用 `read(offset/limit)` 分页读完，**禁止**用 `codemode` 原样打包多切片造成二次截断。

### `code_review_blast_radius` — 跨仓影响面

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `reviewId` | 是 | |
| `sliceId?` / `symbols?` | 至少一个 | `symbols` 为符号名数组 |
| `repos?` | 否 | 必须是 `[repoPath, ...relatedRepos]` 的子集 |
| `maxMatchesPerSymbol?` | 否 | `1..50`，默认 `20` |
| `includeGitHistory?` | 否 | 附带 `gitHistory`（键 `${repo}:${path}`） |
| `files?` | 否 | 只看这些文件的调用点（相对 / 绝对路径或 `repo:relPath`，逐项经仓边界校验，越界 / 未登记直接报错）；指定后放开单文件 `5` 处封顶，用于按 `omittedByFile` 下钻 |
| `offset?` | 否 | 单符号分页起点（默认 `0`；仅 `symbols` 恰好 1 个且不传 `sliceId` 时允许 `> 0`），跳过前 `offset` 条有效调用点，配合 `nextOffset` 翻页 |
| `includeSnippets?` | 否 | 默认 `true` 附带代码片段（单行超 `500` 字符截断并标 `…[truncated]`）；`false` 置空以压缩输出 |

返回：`astFiltered`（`false` = 仅文本匹配，降级）、`astRuntimeStatus?`、`reposSearched[]`、`symbols[]`（`name`、`sourceFile`、`signatureChanged`、`oldSignature?` / `newSignature?`、`totalRawMatches`、`truncatedMatches`、`filteredOutNoiseCount`、`omittedCallersCount`、`callers[]{fileRef, line, enclosingSymbol?, snippet}`，存在省略时另附 `omittedByFile[]{fileRef, omittedCount}`（每符号最多 `20` 个文件，超出折叠进 `omittedFilesOverflowCount` / `omittedFilesOverflowCallers`）与 `nextOffset?`）。0 命中返回空 `callers`，不是错误。MCP 的 `content[0].text` 默认为多行紧凑 Markdown（可直接阅读），`structuredContent` / `--raw-json` 为同一份数据的 JSON。

输出封顶（避免响应体撑爆宿主上下文）：每个符号每个文件最多保留 `5` 处行号最小的典型调用点；全部 `callers` 合计按 `8000` token 总预算封顶（多符号按剩余符号数公平分配）。被省略时 `truncatedMatches: true` 与 `omittedCallersCount` 如实标记，总预算截断另在顶层返回 `truncatedOutput: true` + `omittedCallersCount`；**下钻**：按 `omittedByFile` 传 `files=[...]` 看指定文件全部调用点，或单符号传 `offset=nextOffset` 翻页，或缩小 `symbols` / `repos`，`includeSnippets=false` 可压缩输出。

触发规则：`riskTags` 含 `signature_change` / `deleted_file` / `renamed` 的文件，其变更符号**必查**；`recommendedStrategy.requireBlastRadius` 为 true 时每个切片至少查一次。

### `code_review_ledger` — 台账（按 `action` 分派，per-review 跨进程排他锁）

| `action` | 入参 | 契约 |
| --- | --- | --- |
| `mark_coverage` | `reviewId`、`entries: [{ target, repo?, status: "scanned" \| "skipped", reason? }]` | `target` 为 `sliceId` / `partId` / 已登记文件相对路径（文件路径会联动其 `file` 条目与全部 `partId`；不存在的 `path#partN` 直接报错，不回退为整文件）；多仓同名路径须给 `repo` 消歧；`skipped` 必须给非空 `reason`（如 `binary` / `generated` / `unsupported_language`）；未知 target 报错并附合法 `sliceId` 与最多 10 个待覆盖 `partId` 样例。返回仅 `{ action, summary }`；`files[].coverageStatus` 随之实时回写（全 `skipped` → `skipped`，无 `pending` 且含 `scanned` → `scanned`，否则 `pending`）。Detector 优先改用 `submit_candidates(coverageEntries)` 一次完成，无需单独调本动作 |
| `submit_candidates` | `reviewId`、`passId`、`reviewerModel?`、`findings: [{ repo?, file, startLine, endLine?, title, category, severity, description, evidence, suggestedFix? }]`、`coverageEntries?` | `file` 为仓库相对路径或已登记仓内绝对路径；`severity`：`info` / `low` / `medium` / `high` / `critical`；机械校验文件属已登记仓、realpath 不越界、`1 <= startLine <= endLine <= lineCount`（committed 按 blob、dirty 按快照），非法项进 `rejected[{index, file, reason}]`；确定性去重：同文件 + 行区间重叠或相距 ≤ 5 行 + 标题 token Jaccard ≥ 0.4 且同 `category`，**或**同文件 + 相距 ≤ 25 行 + 标题 Jaccard ≥ 0.8（不要求 `category` 相同）→ 合并入既有 finding；**跨 passId** 额外放宽：相距 ≤ 3 行且共享至少 1 个**具体**代码标识符（完整出现的驼峰 / 下划线 / 点号复合标识符，如 `buildDualBasePrompt`、`KVStorage.setItem`；点号链 receiver 需末段成员有交集或成员以普通词出现在另一侧，如 `LAYOUT_SPECS.starter` vs `LAYOUT_SPECS.top_bottom 的 starter`）→ 合并，相距 ≤ 25 行且 Jaccard ≥ 0.75 → 合并（**不合并**：与文件名容器词干同名的裸类名，如 `KVStorage.swift` 中的 `KVStorage`；同 receiver 互斥成员，如 `FileEnv.useDownloader` vs `FileEnv.deinit`、`CacheStore.read` vs `CacheStore.evict`；同 pass 保持严格门槛，不误合同一 pass 故意报的不同缺陷）；合并后严重度取更高、行区间取并集；`reportedByPasses` 按 `passId` 幂等。`coverageEntries` 与 `entries` 同形，在同一次锁内**先写候选再标覆盖**；任一条非法（未知 target / `skipped` 无 `reason`）整批报错、候选也不落盘（不留半写状态）。返回 `{ action, accepted[](紧凑摘要: findingId / fileRef / startLine / endLine / title / severity / reportedByPasses / verificationStatus), merged, rejected, coverageSummary? }`（仅传了非空 `coverageEntries` 时附 `coverageSummary: { total, scanned, skipped, pending, pendingTargets }`）；**发生合并时另附 `mergedDetails[]`**（按被并入的 findingId 去重：`findingId` / `matchRule`（`idempotent` 同 pass 重提 / `rule1_same_category` / `rule2_high_similarity` / `rule3_cross_pass_identifier`）/ `candidateIndices`（`findings[]` 原始下标）/ 合并后的 `startLine` / `endLine` / `title` / `category`），供 Detector / 主 Agent 核验合并是否合理，完整内容留在台账 |
| `record_vote` | `reviewId`、`findingId`、`lens`、`verdict`、`decisiveLocation: { repo?, file, line }`、`rationale`、`voterId?` | 单票（仅用于补票 / 覆盖同 lens，**不要用它串行投全部票**）。`lens`：`REACHABILITY` / `IMPACT` / `DEFENSES`；`verdict`：`TRUE_POSITIVE` / `FALSE_POSITIVE`；`decisiveLocation` 必须存在且行号合法（否则拒绝）；同 `(findingId, lens)` 只保留最新票并递增 `revision`。返回紧凑摘要 `{ action, findingId, lens, verdict, revision, totalVotes, tpVotes, fpVotes, verificationStatus, confidence }` |
| `record_votes` | `reviewId`、`votes: [{ findingId, lens, verdict, decisiveLocation, rationale, voterId? }]`（`1..100` 条）、`voterId?` | **Verifier 唯一推荐投票方式**：单次锁内逐条校验并写入全部合法票，整批只提交一次；单条非法（`findingId` 不存在 / 行号越界 / `lens` 非法等）记入 `rejected[{index, findingId, lens, reason}]`，不阻断同批其他票（全部非法时返回 `recorded: []` + 全部 `rejected`，台账不变）；票级 `voterId` 缺省继承顶层。返回 `{ action, recorded[](每项与 record_vote 摘要同形), rejected }`，不回传 `state`。与 `record_vote` 互通：同 `(findingId, lens)` 后写覆盖先写 |
| `render_report` | `reviewId`、`requireVerification?`（默认 `true`）、`minSeverity?`、`includeCoverage?`（默认 `true`）、`markResolvedInherited?: [{ findingId, status: "resolved" \| "still_present" \| "dismissed", reason? }]` | 返回 `{ action, revisionStamp, renderedAt, coverage, verifiedCount, unverifiedCount, verifiedFindings[] / unverifiedFindings[](紧凑摘要，含 `location` 定位串与票数), filteredFalsePositives, singleVoterWarnings, markdown }`；MCP 的 `content[0].text` 直接为 markdown 报告，**每条 finding 标题行已内置 `findingId`**（如 ``### 1. [medium] `F-xxxx` title``，方括号为 `confidence`；可直接用于 `get_findings` / `record_votes`）；`pending > 0` 时 markdown 顶部标 `INCOMPLETE_COVERAGE` + 遗漏清单；`includeCoverage: false` 可省略覆盖率明细表与逐条遗漏清单（仅保留告警与待覆盖计数）；同状态重复渲染产物完全一致（`renderedAt` 为独立元数据） |
| `get_findings` | `reviewId`、`findingIds?`（`1..20` 个）、`status?`（`unverified` / `verified` / `rejected_false_positive`）、`minSeverity?`、`includeDetails?`、`offset?`、`limit?`（`1..200`，默认 `50`） | **Verifier 只读增量查账**（不改写台账，与 `render_report` 共用确定性排序与 `revisionStamp`）：索引模式（不传 `findingIds`，`includeDetails` 缺省 `false`）按 `status` / `minSeverity` 过滤后返回紧凑索引并分页（`{ action, reviewId, revisionStamp, totalMatched, offset, limit, hasMore, includeDetails, findings[](每行带 `findingId` / `fileRef` / 行区间 / `title` / `severity` / 票数 / 状态) }`）；详情模式按 `findingIds` 批量取完整 `RenderedFinding`（含 `description` / `evidence` / `suggestedFix` / 投票明细；`includeDetails` 缺省 `true`），任何缺失 ID 报错并列出（若属 `inheritedFindings` 另给提示）。MCP 的 `content[0].text` 为多行紧凑 Markdown（索引为表格、详情复用报告的 finding 块）。**两步用法**：先 `get_findings(status="unverified")` 取索引，再按需 `get_findings(findingIds=[4..6 条], includeDetails=true)` 分批取详情 |

**验证状态机（由台账代码计票，任何提示词都不能覆盖）**：

| 票型 | `verificationStatus` | `confidence` |
| --- | --- | --- |
| `totalVotes <= 1` | `unverified` | `unverified` |
| `totalVotes >= 2 && tpVotes >= 2` | `verified` | 3/3 → `high`；2/3 或 2/2 → `medium`（机械封顶） |
| `totalVotes >= 2 && tpVotes < 2` | `rejected_false_positive` | `low` |

台账落盘于 `~/.local/state/harness-code-review/<reviewId>.json`（可用 `CODE_REVIEW_STATE_DIR` 覆盖）；`reviewId` 仅允许字母、数字、`-`、`_`。MCP 与 CLI 对同一 `reviewId` 的写入共用跨进程排他锁，可混合使用。

## Effort 四档与模式叠加

| `effort` | 检测路数 `passes` | 必跑 blast_radius | Sweep 补盲 | 适用 |
| --- | --- | --- | --- | --- |
| `low` | 1 | 否 | 否 | 小改动、快速过一遍 |
| `medium`（默认） | 2（不同 `shuffleSeed`） | 否 | 否 | 常规 PR / MR |
| `high` | 2（可异构模型） | **是** | 否 | 核心模块、跨仓公共接口变更 |
| `max` | 3 | **是** | 是 | 安全审计、发布前整分支验收；`high` / `critical` 候选须尝试执行项目自带测试或最小反证（只读） |

- **小变更自动收缩**：`diff` 模式下以**核心源码**（非测试、非文档、非二进制）口径判定——核心源码变更 `< 200` 行且 `<= 4` 个文件，或没有任何核心源码变更（纯测试 / 文档 / 配置）且非二进制文件 `<= 6` 个 → `autoContracted: true`，`passes` 收缩为 1、单次读窗口；大量单测 / 文档改动不再阻止收缩（`totalChangedLines` 仍统计全部非二进制文件，`coreChangedLines` / `coreChangedFileCount` 为收缩依据）。**只收缩检测路数，不降验证标准**：三透镜投票、状态机与覆盖率闭合要求完全不变。
- **纯 `low` / `info` 候选门控（省掉重型三透镜 Verifier）**：在 `low` / `medium` 档，Detector 全部候选的最高严重度 `<= low`（无 `medium` / `high` / `critical`）时，**免起独立三透镜 Verifier**，主 Agent 直接对每条候选读 `file:line` 快核后在汇报中原样给出（它们本就被状态机判为 `unverified`，不计入 verified）；一旦出现 `medium+` 候选，或处于 `high` / `max` 档（发版前整分支验收），**必须**起独立三透镜 Verifier 并用一次 `record_votes` 投完。
- **高思考模型选型**：`carbon-high` 等高推理模型每轮代价高，日常增量改动优先 `effort=low` 或依赖 `autoContracted` 单路 + 批量接口（`sliceIds` / `submit_candidates(coverageEntries)` / `record_votes`），把 turn 数压到个位数；仅在发版前整分支验收、安全审计时开 `high` / `max`。
- **`mode: "audit"` 叠加层**：在对应 effort 路数之上，对 `includePaths` 范围内**未变更文件**建立全覆盖台账（`slices` 含 `skeleton` 格式），流程为 `skeleton` 威胁/缺陷假设 → `full` 分片精审 → 补盲 Sweep；覆盖率按目录/文件闭合，不得只审变更文件。
- **异构模型**：`high` / `max` 的多路检测与验证可由不同执行器承担（如一路 `pi-worker heavy`、一路 `swarm`），只需写同一 `reviewId`。

## 四阶段标准流

### Stage 1 — 主 Agent 建账与分发

1. 明确范围：`repoPath`、`mode`、`relatedRepos`（跨仓时）、`base` / `head` 或 `sinceReviewId`（增量复审）、`effort`（用户未指定按上表选，默认 `medium`）。
2. 调 `code_review_inventory`，记录 `reviewId`、`baseRef`、`headCommit`、`isWorkingTree`、`slices[]`、`contextFiles[]`、`inheritedFindings?`、`recommendedStrategy`。
3. 按上文「运行时降级指引」处理 `astRuntimeStatus`。
4. 分发：按 `recommendedStrategy.passes` × `shuffleSeeds[i]` 准备 Detector 派单。各路都拿到**全部**切片，只是阅读顺序不同（`shuffleSeed` 不同）；切片过多时也可按路分片，但所有切片的总覆盖率必须闭合。`high` / `max` 把 `signature_change` 等风险标签写进派单。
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
- **一次 `record_votes` 提交全部票**（全部 finding × 三透镜拼成一个 `votes[]`，顶层 `voterId`；`> 100` 条时按 100 分批）：每票 `decisiveLocation` 必须是验证者亲自核对过的 `file:line`；响应 `rejected[]` 中的票按 `reason` 修正后用同一 `record_votes` 重提（已入账的票不必重投，同 lens 重投只覆盖）。**禁止**逐条串行 `record_vote`。
- `max` 档：对 `high` / `critical` 候选尝试运行项目自带测试或最小反证命令（只读）再投票。
- Verifier 不新增 finding；发现的新问题写入返回，由主 Agent 决定是否追加一路 Detector（新 `passId`）。

### Stage 4 — 主 Agent 收口与确定性裁决

1. 调 `render_report`（默认 `requireVerification: true`）；增量复审时先对 `inheritedFindings` 逐条 `markResolvedInherited`（`resolved` / `still_present` / `dismissed` + `reason`）再渲染。
2. 检查 `coverage.pending`：不为 0 则回到 Stage 2 补齐（或对确实无法审查的目标 `skipped` + `reason`），**不得**带着 `INCOMPLETE_COVERAGE` 宣称审查完成；如实汇报时必须原样转述遗漏清单。
3. 抽查：对每条 `verified` 的 `high` / `critical` finding，主 Agent 直接读取 `file:line` 源码核实；对 `singleVoterWarnings` 逐条说明。
4. 汇报结构：`revisionStamp` → 覆盖率 → 已验证问题（按 severity）→ 待验证问题 → 已过滤误报数 → 投票独立性提示 → 继承 finding 处置 → 覆盖率明细（可折叠）。**严禁**绕过台账、凭子代理总结或主观印象自称「高置信度」；`confidence` 只引用报告字段。
5. 汇报后附 `reviewId` 与 `revisionStamp`，便于后续增量复审经 `sinceReviewId` 继承。

## 子代理派单模板

两套模板均自带全部执行细则（子代理可能不继承 skills），把 `{{...}}` 替换后直接作为 `prompt` / `task`。

### Detector 模板

```text
你是代码审查的独立只读 Detector。passId={{PASS_ID}}，shuffleSeed={{SHUFFLE_SEED}}，reviewerModel="{{REVIEWER_MODEL}}"。
硬性约束：严禁修改任何文件、严禁 git 写操作、严禁向用户提问；只通过 code-review 插件的工具工作，需要核对源码时只用只读命令。

## 工具调用方式（MCP 优先，无 MCP 回退 CLI）
- 优先用宿主暴露的 code_review_* MCP 工具（工具全名以宿主 tools 列表为准）。在 Pi / pi-worker 中 `code-review` 以 `codemode` 暴露，直接通过 `codemode` 脚本调用 `tools.mcp__code_review__code_review__code_review_*`（可先 `await describeNamespace("code-review__code-review")` 确认完整签名）；确认宿主既无顶层 `code_review_*` 也无法经 `codemode` 触达后再回退 CLI。
- 若无法通过 MCP 或 `codemode` 触达 `code_review_*`，改用薄 CLI（与 MCP 共享同一台账与锁，参数完全相同；AGY 用 `~/.gemini/config/plugins/code-review/src/cli.ts`，Pi/Qwen 用 `~/.agents/plugins/code-review/src/cli.ts`）：
  node ~/.gemini/config/plugins/code-review/src/cli.ts <inventory|slice|blast-radius|ledger> --json '<参数 JSON>'
  例：node ~/.gemini/config/plugins/code-review/src/cli.ts slice --json '{"reviewId": "{{REVIEW_ID}}", "sliceIds": ["slice-1", "slice-2"], "shuffleSeed": {{SHUFFLE_SEED}}}'
  成功时 stdout 即结果（切片 / 影响面 / 报告为 Markdown），失败时 stderr 给出原因且退出 1；--help 查看别名。不得因无 MCP 而改由主 Agent 中继。

## 台账
- reviewId: {{REVIEW_ID}}（mode={{MODE}} effort={{EFFORT}}；基准 {{BASE_REF}} → {{HEAD_COMMIT}}，{{WORKING_TREE_NOTE}}）
- 切片清单（按 shuffleSeed 顺序阅读，不要自行重排）: {{SLICE_IDS}}
- 风险提示（signature_change / deleted_file / renamed 的变更符号必须查跨仓调用方）: {{RISK_NOTES}}
- {{BLAST_RADIUS_RULE}}

## 工作流（Recall-first，无固定 checklist）
1. 批量读切片：把分配给你的 sliceId 按总预算分组（各切片 estimatedTokens 之和 <= 18000 一组；在单次 MCP 输出上限约 20KB（≈ 5,000 tokens）的宿主（如 Pi / pi-worker）中改为仅合并合计 <= 4500 tokens 的小切片，大切片单独读取），每组一次 code_review_slice(reviewId, sliceIds=[...], shuffleSeed) 拉回；单个大切片才用 sliceId 单读。文件 ≤150 行时会附完整源码（diff 模式下的测试文件只给 hunk）；行号均为 1-based 闭区间。遇到 [Full output: ... (read it with offset/limit)] 落盘提示时必须用 read(offset/limit) 分页读完，禁止用 codemode 原样打包多切片造成二次截断。
2. 从变更符号出发自主追线索：调 code_review_blast_radius(reviewId, sliceId 或 symbols) 查跨仓调用方（默认返回多行紧凑 Markdown，只需位置时传 includeSnippets=false；被省略的调用点按 omittedByFile 用 files=[...] 过滤、单符号用 offset=nextOffset 翻页）；对可疑调用方再取其切片或用只读命令核对源码。不要等待指令，不要询问用户。
3. 宽进严出的「宽进」：只要能写出具体失败路径（输入 → 代码路径 → 错误结果）就作为候选提交。
4. 抑制噪音：纯风格/排版/命名偏好、注释拼写、编译器或 lint 已能捕获的告警、没有具体失败路径的建议，一律不提交。
5. 收尾一次调用同时交候选 + 闭合覆盖（禁止拆成 submit_candidates + mark_coverage 两次）：code_review_ledger(action="submit_candidates", reviewId, passId="{{PASS_ID}}", reviewerModel="{{REVIEWER_MODEL}}", findings=[...], coverageEntries=[...])。每条 finding：file（仓库相对路径，多仓时附 repo）、startLine/endLine（不得超过 headCommit 或快照行数）、title、category、severity（info|low|medium|high|critical）、description（失败场景）、evidence（引用的源码片段 + file:line）、suggestedFix。coverageEntries：分配给你的每个 sliceId / partId 标 scanned；确实无法审查的标 skipped 并给非空 reason（binary / generated / unsupported_language）。返回的 rejected[] 按 reason 修正后用同一 passId 重提（幂等）；若 coverageEntries 报错则整批未落盘，修正后整批重提。响应有 mergedDetails[] 时逐条核对 matchRule / candidateIndices，发现误合并（如同 receiver 不同成员被并入）在返回中如实说明。
6. 不要 record_vote / record_votes，不要 render_report。

## 返回给主 Agent
- 提交结果：各 finding 的 title + findingId + accepted / merged / rejected 情况
- coverageSummary（pending 必须为 0）
- 实际调用过的工具清单（slice 批次 / blast_radius / 只读命令）
```

### Verifier 模板

```text
你是代码审查的独立只读 Verifier，voterId={{VOTER_ID}}（与所有 Detector 不同）。硬性约束：严禁修改任何文件；只通过 code-review 插件的工具工作；需要核对源码时只用只读命令；不向用户提问。

## 工具调用方式（MCP 优先，无 MCP 回退 CLI）
- 优先用宿主暴露的 code_review_* MCP 工具；在 Pi / pi-worker 中 `code-review` 以 `codemode` 暴露，直接通过 `codemode` 脚本调用 `tools.mcp__code_review__code_review__code_review_ledger`（可先 `await describeNamespace("code-review__code-review")` 确认签名）。确认既无顶层 `code_review_*` 也无法经 `codemode` 触达后再回退薄 CLI（与 MCP 共享同一台账与锁；AGY 用 `~/.gemini/config/plugins/code-review/src/cli.ts`，Pi/Qwen 用 `~/.agents/plugins/code-review/src/cli.ts`）：
  node ~/.gemini/config/plugins/code-review/src/cli.ts ledger --json '{"action": "get_findings", "reviewId": "{{REVIEW_ID}}", "status": "unverified"}'  # 第一步：紧凑索引（hasMore 时按 offset / limit 翻页）
  node ~/.gemini/config/plugins/code-review/src/cli.ts ledger --json '{"action": "get_findings", "reviewId": "{{REVIEW_ID}}", "findingIds": ["F-...", "F-..."], "includeDetails": true}'  # 第二步：按需每批 4..6 条取完整详情
  node ~/.gemini/config/plugins/code-review/src/cli.ts ledger --json '{"action": "record_votes", "reviewId": "{{REVIEW_ID}}", "voterId": "{{VOTER_ID}}", "votes": [{"findingId": "F-...", "lens": "REACHABILITY", "verdict": "TRUE_POSITIVE", "decisiveLocation": {"file": "src/a.ts", "line": 3}, "rationale": "..."}, {"findingId": "F-...", "lens": "IMPACT", "verdict": "TRUE_POSITIVE", "decisiveLocation": {"file": "src/a.ts", "line": 3}, "rationale": "..."}, {"findingId": "F-...", "lens": "DEFENSES", "verdict": "FALSE_POSITIVE", "decisiveLocation": {"file": "src/a.ts", "line": 7}, "rationale": "..."}]}'
  成功时 stdout 即结果（get_findings 为 Markdown），失败时 stderr 给出原因且退出 1。不得因无 MCP 而改由主 Agent 中继。

## 台账
- reviewId: {{REVIEW_ID}}（headCommit / 快照: {{HEAD_COMMIT}}，{{WORKING_TREE_NOTE}}）
- 待验证 finding: {{FINDING_IDS}}（两步查账：先 code_review_ledger(action="get_findings", reviewId, status="unverified") 取紧凑索引，再按需 get_findings(findingIds=[4..6 条], includeDetails=true) 分批取 description / evidence / 投票明细；均为只读，不改变状态）
- effort={{EFFORT}}

## 工作流（三透镜对抗验证，独立于 Detector 的结论重新核验）
先把全部待验证 finding 逐一核完源码，再把全部票拼成一个 votes[] 一次提交：
- REACHABILITY：decisiveLocation 所在代码在 headCommit / 快照下是否真实存在、是否可被触发（调用链是否可达、分支条件是否成立）。
- IMPACT：若成立，实际影响是否与 severity 相称（数据丢失 / 安全 / 崩溃 / 行为回归 vs 仅理论 / 风格）。
- DEFENSES：是否已有防御使其不成立（上游校验、异常捕获、测试覆盖、feature flag、默认关闭）——有则 FALSE_POSITIVE。
每个 finding 产生三票 {findingId, lens, verdict="TRUE_POSITIVE"|"FALSE_POSITIVE", decisiveLocation={repo?, file, line}, rationale}，decisiveLocation 必须是你亲自核对过的 file:line（行号非法会被拒绝，不得照抄 Detector 的 evidence）。
提交：code_review_ledger(action="record_votes", reviewId, voterId="{{VOTER_ID}}", votes=[...全部票...])——**一次调用投完，禁止逐条 record_vote 串行**；超过 100 条时按 100 条一批。响应 rejected[] 中的非法票按 reason 修正后用同一 action 重提（已入账的票不必重投；同 lens 重投只覆盖）。
{{MAX_EFFORT_RULE}}
不要新增 finding（新发现写入返回，由主 Agent 决定是否另开一路 Detector）；不要 mark_coverage。

## 返回给主 Agent
record_votes 的 recorded / rejected 摘要：每个 finding 的三票结论 + decisiveLocation + 一句 rationale；实际读过的文件与行号。
```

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
