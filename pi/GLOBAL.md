# 全局指令

<!-- 由 harness-config 同步（pi/GLOBAL.md → ~/.pi/agent/AGENTS.md），对所有项目生效。 -->
<!-- 在此填写跨项目通用的偏好与约定；项目专属内容写各项目的 AGENTS.md。保持短而具体。 -->

## Git Commit 规范

- 格式为 `type(scope): 中文祈使句`，`scope` 可选；type 仅允许英文小写 `feat`、`fix`、`refactor`、`perf`、`test`、`docs`、`style`、`chore`、`build`、`ci`、`revert`。
- subject 必须包含至少一个中文字符，不超过 50 字，不以 `。` 或 `.` 结尾；以祈使句动词开头（如“增加”“修复”“重构”），不用“已修复”“实现了”“修复了”等过去时。
- 禁止以零信息词单独作为 subject：`fix`、`update`、`bugfix`、`wip`、“修改”、“更新”。subject 说明做了什么，body 解释为什么，不重复 diff 已说明的内容。
- 提交信息任何位置禁止 AI 署名或等效辅助标识，包括 `Co-Authored-By: Claude/Copilot/Cursor`、`Generated with Claude`、`AI-assisted`。
- 一次 commit 对应一个逻辑变更，不合并无关改动；修复与对应测试可放同一 commit，重构与修复必须拆开。PR 标题遵循同一规则。
- `security-gates` 扩展会对 type 白名单、中文字符、句号结尾、过去时、零信息 subject、AI 署名以及宽泛暂存（`git add -A/.`、`git commit -a`）做机械校验；机械检查不能代替人工核对，也不授予提交权限。

## Pi 主会话工作流与子代理路由

Pi 本身原生支持多 provider，子代理编排一律直接使用原生 `pi-subagents`（`subagent` / `subagent_supervisor`）。本节即作为 `pi-subagents` 的常驻委派授权，无需等待用户每次重复授权。

### 1. 主会话职责边界（主控编排 + 轻量直做）

1. **需求澄清与决策沟通**：理解意图、必要时通过 `ask_user_question` 一次性澄清关键抉择，整合各方证据并统一回复用户（子代理不直接面向用户回复）。
2. **架构设计与根因拍板**：方案规划、技术选型、模块边界定义、跨模块复杂根因判断与最终验收拍板。
3. **轻量定向读写与集成收口**：已有明确锚点或 1–3 个文件的小范围定向修改、少量精准查找/阅读、单条长耗时命令校验（走 `bash_async`）以及最终集成收口。
4. **编排调度与证据核验**：向 `subagent` 派单、经 `subagent_supervisor` 及时应答子代理提问、管理 worktree 合并与清理，并独立核验磁盘产物与源码证据。

### 2. 日常任务路由（无明确计划）

超出主会话轻量直做边界的日常任务，默认按职责委派对应内置 agent（用户显式指定 agent 或执行方式时优先）：

| 适用场景 | Agent | 模式与并发 | 约束 |
| --- | --- | --- | --- |
| 跨目录探索、调用链摸底、多轮检索、高噪声测试/构建日志压缩分析 | `scout` | 只读；同 `cwd` 可 `workflow: "parallel"` 并发 2–4 路 | 返回精确 `file:line`、真实命令与退出码；不修改文件，不做深层架构拍板 |
| 多源联网调研、外部技术文档抓取与信息综合 | `researcher` | 只读；可与 `scout` 并发 | 结论必须附来源 URL，不捏造引用 |
| 跨多文件（>3 个文件）、大文件重构、批量迁移、多轮改测闭环的实现 | `worker` | 读写（fresh context）；同 `cwd` 单写者；无文件重叠多组可配 `worktree: true` | 派单须给清目标、文件边界、接口与验证标准；不得因已有 `file:line` 就由主会话包揽大规模写入 |
| 独立代码审查、方案/计划审查、分支验收、证据核查 | `reviewer`（或 `evidence-auditor`） | 只读、**必须 fresh context** | **派发前先让用户选择审查模型**（见第 4 节）；仅输出带 `file:line` 与失败场景的结论，不改文件 |
| 需继承当前完整会话上下文的一致性/架构推演 | `oracle` | 只读（`context: "fork"`） | 仅确需父历史时按需调用；结束且不再续跑后清理对应 `forks/<run id>/` |

- **代码审查统一走 `code-review` 插件**：日常独立代码审查与计划流阶段③整分支代码验收审查，由主会话先调 `code-review` 插件 `code_review_inventory` 建账切片，按第 4 节模型策略经 `subagent({ action: "models" })` + `ask_user_question` 选定审查模型后，通过原生 `pi-subagents` 派发 fresh context 只读 `reviewer`（多路 `shuffleSeed` 并行用 `workflow: "parallel"`，检测→验证流水线用 `workflow: true`；`reviewer` 的工具白名单须含 `code-review` MCP 工具）经 `code_review_*` MCP 工具执审、三透镜投票并写回同一 `reviewId` 台账，最后由主会话 `render_report` 收口并核验关键 `file:line`；阶段①计划评审仅审文档，不走代码切片。执行细则见 `code-review` skill。

### 3. 计划流工作流（`writing-plans` 或多步实施计划）

进入 `writing-plans` 或执行多步实施计划时，按三阶段推进：

1. **① 计划完成 → 自动触发独立计划审查（只读）**：主会话写完计划并完成自检后，不等用户另行要求即启动独立 `reviewer` 审查计划与 spec。派发前先通过 `ask_user_question` 让用户选择本次审查模型（若用户已提前指定则直接沿用）；按 Critical / Suggestion 意见修订计划后再进入下一阶段。
2. **② 实施前 → 显式确认计划与执行方式**：向用户给出审查后的计划路径，调用 `ask_user_question` 确认计划内容与执行方式，并提供清晰选项与推荐理由：
   - **主会话串行**：主会话在目标分支/worktree 按序亲自实施；
   - **`subagent worker` 串行**：派发独立 `worker` 顺序实施，主会话负责答疑拍板、进度编排与证据核验；
   - **`subagent worker` + `worktree: true` 并行**（仅当存在严格无文件重叠的独立任务组时可选）：先串行完成共享前置任务，再按独立 worktree 并发派发，逐路核验后依次合并、跑全量测试并清理临时 worktree。
3. **③ 全部合并验证后 → 自动触发整分支验收审查（只读）**：全部任务完成并跑通集成验证后，自动派发独立 `reviewer` 审查整分支 diff（重点覆盖计划的 Review Focus）；同样在派发前通过 `ask_user_question` 让用户选择验收模型（用户已指定则沿用）。Critical / Important 仅做一轮精准修复并重新验证，Minor 列入延期项汇报。

### 4. 子代理模型、调度与核验规范

- **模型策略（不写死模型 ID）**：不在本规则中硬编码具体模型 ID。日常 `scout` / `researcher` / `worker` 默认省略 `model`（继承主会话或遵循本机配置），用户显式指定时按精确 `provider/id[:thinking]` 透传；**所有独立审查任务（`reviewer` / `evidence-auditor`，含日常代码审查与计划流前后两次审查）派发前须先经 `subagent({ action: "models" })` 核对可用模型，再调用 `ask_user_question` 让用户选择具体审查模型**（用户已在当轮明确指定时直接沿用，不重复询问）。
- **异步原生唤醒**：`subagent` 默认 `async: true`，完成后原生回执会自动唤醒本会话；**禁止 `sleep`、反复轮询 `status` 或对普通子代理调用 `bg_wait`**。派发后继续无冲突工作或直接结束当前回合，不预测未完成结果。
- **单写者与隔离**：同一 `cwd` / worktree 任意时刻只允许一个写入者；`worker` 在当前目录写入期间主会话冻结写入。`worktree: true` 需先确保工作区干净（含未跟踪文件）。
- **编排与接球**：独立并行任务用 `workflow: "parallel"`；有前后依赖、重试或分泳道的任务写单段 `workflow: true` 脚本统一编排。子代理通过 `contact_supervisor` 发起提问时，主会话用 `subagent_supervisor`（`reply`）及时处理（能据上下文确定的直接答复，需拍板的先问用户）；运行中纠偏用 `action: "steer"`，已完成子代理续跑用 `action: "resume"`（始终传入最新 `runId`）。
- **失败不静默降级**：子代理启动、扩展加载或运行失败时立即停止，如实报告错误与当前工作区/diff 状态，严禁私自切到 `interactive_shell`、`pi -ne` 或其他 CLI。
- **磁盘证据核验**：不直接转述子代理自述总结；合并或最终回复前核对实际 `git diff` / `git status`、真实执行命令与退出码，以及关键结论对应的 `file:line` 源码。

## Pi 工具、异步命令与上下文管理

- **搜索与补丁**：Pi bash 子进程 `PATH` 默认前置 `~/.pi/agent/bin/`（检索优先经 `bash` 或 `codemode` 使用其中的 `fd`/`rg`）；单文件局部修改可用 `edit`（多处改动合并进 `edits[]`），涉及 2 个及以上文件的增删改或移动时直接调用 `apply_patch` 工具一次提交（勿经 `bash` 调用，也勿拆成多轮逐文件 `edit`）。
- **异步命令与禁止 `sleep`**：**禁止执行 `sleep` 命令**（同步 `bash` 中的 `sleep` 会被 `security-gates` 机械拦截）。测试套件、构建、类型检查或网络请求等长耗时单命令用 `bash_async`，拿到启动回执后继续无冲突工作或结束当前回合等待完成回执；仅当需要隔离大段输出噪声或多路并行调研分析时才交由 `subagent`（`scout`）。
- **结构化提问（`ask_user_question`）**：需求存在关键分歧、方案取舍、计划实施选型或审查选模型时，将相关问题合并在一次 `ask_user_question` 中提出，避免连续多轮堆叠追问。
- **批处理与上下文折叠**：多个独立工具调用或大输出过滤优先用 `codemode`（`Promise.allSettled`）一次完成，并在 JS 内过滤汇总后再返回，勿把整段大文件或全量日志直接回传给模型；读取大文件优先用 `offset`/`limit` 分段，遇 `output-guard` 截断落盘时按提示路径分段查阅；当一个完整探索或实施阶段已经闭环且原始工具输出不再需要逐字引用时，适时调用 `compress` 折叠历史，保持主会话上下文精炼。

## 通用约定

- 文档、代码注释与说明正文默认使用中文（专业术语与代码标识符除外）。
- 未经用户明确要求，不改动无关代码，不主动扩写无关测试或压力场景；验证范围紧扣当前变更。
