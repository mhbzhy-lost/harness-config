# Effort 四档、模式叠加与运行时降级

> 属于 `code-review` skill（[../SKILL.md](../SKILL.md)）。何时读取：选择 `effort` 档位、处理 `code_review_inventory` 返回的 `astRuntimeStatus` / `fallbackReason`、了解语言覆盖范围，或需要 `autoContracted` / 纯 `low` / `info` 门控 / `audit` 叠加层的完整规则时。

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
