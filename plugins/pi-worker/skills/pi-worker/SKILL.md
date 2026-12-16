---
name: pi-worker
description: Use when delegating routed subagent tasks (broad exploration, test/build log compression, noisy retrieval/diff drafting, independent code review) or multi-file / multi-step coding tasks to an isolated local Pi subagent with abstract model tiers (fast/default/heavy), readOnly concurrency, worktree-based write parallelism, tail context compression, and suspend-resume Q&A. Do NOT use inside a Pi session itself or for 1-3 file localized direct edits.
disable-slash-command: true
---

# pi-worker：跨 Harness 通用子代理

通过 MCP 将本地自定义 Pi 封装为可异步执行、支持抽象档位映射、只读并发、内部尾部 DCP 压缩与挂起提问续跑（Suspend-Resume）的跨 Harness 通用子代理，统一承接探索、验证、审查与多步编码任务，不污染主会话上下文。

## 子进程加载约束（严格白名单）

worker 子进程始终以 `--no-extensions` + `--no-context-files` 启动，只显式注入白名单资源，与本机交互式 Pi 配置解耦：

- **扩展**：仅 `-e` 注入内置 `builtin:mcp` 与显式锁定双态的 `codemode`（默认读写注入 `codemode-on-ext.ts` 锁定 `mode: "on"`、`inlineBudget: 0`；`readOnly: true` 注入 `codemode-only-ext.ts` 锁定 `mode: "only"`、`inlineBudget: 0`，对齐 Pi 1.9.0+ 默认值；`only` 模式下被隐藏的原 direct 工具由 Pi 1.9.0+ 内联豁免，预算 0 不影响其声明完整列出），且显式传入 `--tools +codemode` 强制激活、`--exclude-tools` 纳入 `tool_search`、不再加载 `builtin:tool-search`；其余注入 `pi/settings.json` 锁版的 `pi-dcp` 包、仓内受管扩展（`agent-plugins`、`apply-patch`、`bash-cwd`、`endpoint-fallback`、`network-recovery`、`cliproxyapi`、`security-gates`、`tool-timing`）与 `worker-ext.ts`；`builtin:llama.cpp`、`builtin:tool-search`、`ask-user-question`、`bash-async`、`compact-tools`、`session-owner`、`tui-lite`、`pi-core-ask`、`pi-subagents` 等交互式/TUI/子代理扩展一律不加载（`--exclude-tools` 作为纵深防御继续屏蔽 `ask_question` / `bash_async` / `tool_search` 等）。
- **上下文文件**：跳过 Pi 原生 `AGENTS.md` / `CLAUDE.md` 发现，由 `discoverProjectContextFiles` 仅收集目标项目自身的上下文文件（git 根 → `cwd` 每层，`AGENTS.md` 优先于 `CLAUDE.md`；非 git 目录仅 `cwd` 自身），再以 `--append-system-prompt <path>` 按序注入；`~/.pi/agent/AGENTS.md`（即 `pi/GLOBAL.md`）**绝不加载**，worker 适用的通用偏好（`fd`/`rg`、`apply_patch` 一等工具、`codemode` 批处理优先、中文回复、不改无关代码）已内置于 `PROTOCOL_APPEND_PROMPT`。

## 何时使用 vs 何时不要使用

- **适用场景**：
  1. **只读子代理任务（`readOnly: true`，支持同 `cwd` 并发 2–4 路）**：
     - 跨目录广泛探索、调用链调查、仓库调研 → `tier: "fast"` + `readOnly: true`；
     - 常规测试、构建、lint、类型检查与报错日志压缩 → `tier: "fast"` + `readOnly: true`；
     - 多源网络调研/查外部技术文档、重噪声外部检索/长文档与大 JSON 抽取、Git 历史考古、基于最终 Diff 生成 PR/文档初稿 → `tier: "fast"` + `readOnly: true`；
     - 独立代码审查（只读审查） → 统一经 `code-review` 技能编排，由其 Detector / Verifier 派发步骤显式传入隐藏内部角色 `profile: "reviewer"`（不在 `pi_worker_start` 公开目录列出；默认 `tier: "heavy"` + `readOnly: true`，仅挂载 `code-review` 技能与 MCP）。
  2. **多步编码与大范围实现任务（默认 `readOnly: false`，同 `cwd` 独占写锁；跨独立 `git worktree` 支持真并发）**：
     - **无明确计划（未走 `writing-plans`）**：超出 1–3 个文件小范围定向修改的跨多文件实现、大文件重构、批量迁移或预计多轮改测闭环 → 默认直接委派 `tier: "default"`（复杂任务可传 `heavy`），不得因已拿到 `file:line` 锚点就由主会话包揽全部写入；
     - **有明确计划（如 `writing-plans`）**：由用户在 **执行者（`pi-worker` vs `Native`）× 模式（`串行` vs `并发`）** 中选择；选 `pi-worker + 并发` 时，由主代理为无文件重叠的独立任务组分别创建 `git worktree` 并将各自 worktree 路径作为 `cwd` 并发派发，逐路验收后再合并并清理 worktree。
- **不要使用**：
  - 1–3 个文件、已有明确锚点且无需多轮改测试错的小范围定向修改或局部集成收口 → 主会话直接完成；
  - 需求高度模糊、需要和人类边聊边改方向的探索开发 → 先澄清需求，或直接打开 Pi 交互式 TUI 窗口；
  - 用户显式指定其他原生 subagent（如 `browser`）时按用户指定执行；
  - **当前已经处在 Pi 会话内部 → 严禁自我委派嵌套**。

## MCP 工具

- `pi_worker_start(cwd, prompt, parentSessionId?, title?, parentSessionTitle?, profile?, extraSkills?, tier?, readOnly?, model?, provider?, thinking?, excludeTools?, waitSeconds?)`：在独立隔离 Session 启动任务（不设总墙钟超时）。
  - `parentSessionId`：父会话标识（如宿主的对话/会话 ID；缺省时回退 `PI_WORKER_PARENT_SESSION_ID` 环境变量），用于公有核心层的父会话分组与作用域过滤。凡宿主上下文提供会话 ID 时，派单与打开监控均应透传，避免多项目/多会话任务混杂。
  - `title` / `parentSessionTitle`：任务与父会话的简短可读标题（清洗并截断到 48 字），供监控面板下拉与分组展示。建议派单时传入简短 `title`；未传时自动从 `prompt` 首条有意义文本行提取。AGY 下 `parentSessionTitle` 由 PreToolUse hook 自动注入（ConversationService 优先，降级取最近用户输入），显式传入则原样保留。
  - `profile`：角色 profile 名（缺省 `coding`），决定子进程加载的技能面（`--no-skills` 后逐个 `--skill <SKILL.md>` 显式注入，`full` 除外）与插件 MCP 白名单；可选公开角色目录（含本机 `config.json` 未隐藏自定义角色；隐藏内部角色不列出）实时出现在工具描述中，详见下方「角色 profile」。
  - `extraSkills`：在角色技能面之后按技能名或路径追加 1–2 个技能的逃生口（可越过 `excludeSkills`），不需要为此改用 `full`。
  - `tier`：抽象模型档位 `fast` / `default` / `heavy`，按本机独立配置文件映射到实际模型；未传时取 `profile` 的 `defaultTier`（内置角色仅 `reviewer` 为 `heavy`，其余为 `default`）；显式传入时覆盖角色默认，且显式传 `model` 而未传 `tier` 时不继承 `defaultTier`。
  - `readOnly`：设为 `true` 时机械禁用 `write` / `edit` / `apply_patch` 工具并追加只读约束，且不占 `cwd` 写锁，允许同工作区多路只读任务并发；未传时取 `profile` 的 `defaultReadOnly`（`coding` 为 `false`，同 `cwd` 独占写锁；`reviewer` 为 `true`）。
  - 在 Antigravity 下自动作为后台任务执行并在本轮结束时唤醒主会话；其他 Harness 下立即返回 `taskId`。
- `pi_worker_status(taskId, waitSeconds?)`：查看实时进度（`turnCount`/`lastTool`/`lastActivityAt`/`recentEvents`）、挂起问题或最终摘要与 `gitChanges`；非 Antigravity 环境下可传 `waitSeconds: 0–30` 短等。
- `pi_worker_reply(taskId, reply, tier?, model?, provider?, thinking?, waitSeconds?)`：向非运行中的任务（`needs_input`/`done`/`blocked`/`failed`/`cancelled`）发送回复沿原隔离 Session 续跑，支持按需切换 `tier` 或覆盖模型与思考档位；在 Antigravity 下同样作为后台任务异步唤醒。
- `pi_worker_steer(taskId, message)`：向**运行中**（`status: "running"`）的任务实时插话纠偏：同步入队立即返回（非阻塞），消息在当前 turn 工具执行完、下一次 LLM 请求前注入运行中的 worker，不打断当前工具执行；支持跨进程 steer 其他 MCP server 启动的 detached 任务。仅限运行中任务；非运行态请改用 `pi_worker_reply` 续跑。AGY 监控侧面板底部也提供运行态实时插话输入栏（Enter 发送 / Shift+Enter 换行），插话记录以 🧭 事件展示在时间线中。
- `pi_worker_cancel(taskId)`：优雅取消运行中或挂起的任务。
- `pi_worker_list(status?, cwd?, parentSessionId?, limit?)`：列出任务摘要及按父会话聚合的 `groups`（未标记 `parentSessionId` 的旧任务按 `cwd` 回退归组）。
- `pi_worker_monitor(taskId?, parentSessionId?, parentSessionTitle?, cwd?)`（仅 AGY 模式）：打开右侧实时进度监控面板，传入 `parentSessionId` 时严格锁定到本会话（仅按会话过滤，不叠加 `cwd`，同会话跨 worktree 任务不会漏掉）；仅传 `cwd` 时按项目过滤。AGY 会话首次派发 `pi_worker_start` 时，应同步顺带调用一次本工具（<10ms 同步返回）将当前会话侧面板绑定到本会话 `parentSessionId`。

## 抽象档位与本机模型映射配置（per-machine，不入库）

路由表与调用侧**只使用抽象档位**（`fast` / `default` / `heavy`），不在仓内规则或模板里写死具体模型 ID；抽象档位到实际 `provider` / `model` / `thinking` 的映射统一放在独立本机配置文件中维护：

- **配置文件路径**：`~/.pi/agent/pi-worker/config.json`（受 `PI_WORKER_STATE_DIR` / `PI_CODING_AGENT_DIR` 覆盖，不提交入库；结构模板见 `plugins/pi-worker/config.example.json`）。
- **配置结构示例**（支持有序模型列表自动顺延，同时 100% 向后兼容旧单对象写法）：

```json
{
  "default": [
    {
      "provider": "example-provider-primary",
      "model": "example-default-model",
      "thinking": "medium"
    },
    {
      "provider": "example-provider-backup",
      "model": "example-default-backup-model",
      "thinking": "medium"
    }
  ],
  "tiers": {
    "fast": [
      {
        "provider": "example-provider-primary",
        "model": "example-fast-model",
        "thinking": "low"
      },
      {
        "provider": "example-provider-backup",
        "model": "example-fast-backup-model",
        "thinking": "low"
      }
    ],
    "default": [
      {
        "provider": "example-provider-primary",
        "model": "example-default-model",
        "thinking": "medium"
      },
      {
        "provider": "example-provider-backup",
        "model": "example-default-backup-model",
        "thinking": "medium"
      }
    ],
    "heavy": [
      {
        "provider": "example-provider-primary",
        "model": "example-heavy-model",
        "thinking": "high"
      },
      {
        "provider": "example-provider-backup",
        "model": "example-heavy-backup-model",
        "thinking": "high"
      }
    ]
  }
}
```

- **解析优先级**（从高到低）：
  1. **显式入参**：本次 `pi_worker_start` / `pi_worker_reply` 传入的 `provider`、`model`、`thinking`（显式指定 `model` 时锁定该单模型，不跨模型顺延；仅显式传 `model` 而不传 `provider` 时，不会混用下层默认或档位里的 `provider`）；
  2. **抽象档位映射（`tier`）**：按 `PI_WORKER_TIER_<TIER>_{PROVIDER,MODEL,THINKING}`（支持 `FAST` / `DEFAULT` / `HEAVY`）环境变量覆盖 `config.json` 中对应的 `tiers.<tier>`（仅设 `THINKING` 覆盖整条候选链，设 `MODEL` 替换首项并保留后续备用项去重）；
  3. **默认配置（`default`）**：按 `PI_WORKER_DEFAULT_{PROVIDER,MODEL,THINKING}` 环境变量覆盖 `config.json` 中的 `default`（兼容顶层直接写 `provider`/`model`/`thinking` 的扁平写法与数组写法）；
  4. **Pi 自身默认模型**：以上均未配置时，沿用本机 Pi 默认设置。
- **缺省回退与校验**：
  - 若本机未配置 `tiers.fast` 或 `tiers.heavy`，调用对应 `tier` 时**自动继承 `default` 完整候选链**（新机器零报错）；若某档位仅以单对象配置了 `thinking` 而未配 `model`，则继承 `default` 候选链并应用该档位的思考级别。
  - 数组不能为空且数组每项必须指定 `model`；任何层级指定了 `provider` 时必须同时指定 `model`；`thinking` 须为合法档位（`off`/`minimal`/`low`/`medium`/`high`/`xhigh`/`max`）；重复的 `(provider, model, thinking)` 自动保序去重。
- **自动顺延（Fallback）策略**：
  - **起点与范围**：每个新任务严格从对应档位列表的首个模型开始（无跨任务冷却状态）。当子进程遇到以下三类错误时，在同一 `taskId` 内保持 `running` 与工作区写锁不释放，自动顺延到列表下一个候选模型：
    1. **额度/限流**（`quota_or_rate_limit`）：HTTP 429/529、quota、rate limit、overloaded、余额/额度不足、限流等；
    2. **链路/上游服务异常**（`network_or_upstream`）：断网、连接重置/超时、`fetch failed`、HTTP 500/502/503/504、Pi 内置重试耗尽等；
    3. **鉴权/模型不可用**（`auth_or_unavailable`）：HTTP 401/403、API key 缺失/无效、Model/Provider not found 等。
  - **绝不顺延**：用户取消、任意进程信号终止、`spawnError`、业务终态（`done`/`needs_input`/`blocked`）、上下文超限（`context_length_exceeded`/HTTP 413 等）以及显式单模型锁均不顺延。
  - **上下文接力与可观测性**：首轮零有效进展失败时精准清理本任务空/失败 session 并重发原始 prompt；已有工具调用或有效回复进展时保留同 `--session-id` 换新模型并发送续跑提示无缝接力（同时经 `${steerPath}.cursor` 保留未消费插话且不重放已消费插话）。顺延轨迹记录在 `TaskRecord.fallbackAttempts`、回执核验提醒与 `events.jsonl`（`kind: "fallback"`，监控面板以 🔀 事件与 `fallback ×N` 标签展示）。

## 角色 profile（技能面与 MCP 白名单）

`profile` 决定子进程加载的技能面（`--no-skills` 后逐个 `--skill <SKILL.md>` 显式注入，`full` 除外）与插件 MCP 白名单（经 `AGENT_PLUGINS_MCP_ALLOWLIST` 传给 `agent-plugins` 并由 `worker-ext` 在调用管道二次拦截），缺省 `coding`；任务记录会保存 `profile` / `extraSkills`，解析不到的技能以 `missingSkills` 随 `pi_worker_start` 返回值与任务记录透出（仅非空时写入），`pi_worker_reply` 续跑沿原角色，无 `profile` 的旧记录按 `full` 续跑。显式 `tier` / `readOnly` / `model` 始终覆盖角色默认值。

| profile | 技能面 | 插件 MCP | 默认档位 / 只读 | 适用 |
| --- | --- | --- | --- | --- |
| `coding`（默认） | `all` 减去无头 worker 禁用的主会话编排技能（`pi-worker`、`pi-worker-monitor`、`pi-subagents`、`council-mode`）+ 项目技能 | 全部 | `default` / 读写 | 通用编码、探索、测试与构建 |
| `reviewer`（隐藏内部角色，不在公开目录） | 仅 `code-review` + 项目技能 | 仅 `code-review__code-review` | `heavy` / 只读 | 仅供 `code-review` 技能的 Detector/Verifier 与只读计划评审显式传入的审查叶子执行器；只产出结论不改代码，不作为顶层独立审查角色直接外包 |
| `browser` | 仅 `playwright` | 仅 `playwright__playwright` | `default` / 读写 | 浏览器自动化、截图、登录态复用 |
| `home-media` | `home-connect`、`comfyui`、`comfyui-download` | `home-connect__home`、`home-connect__comfyui` | `default` / 读写 | 家中机器连接、ComfyUI 生图与模型下载 |
| `full` | 不过滤（Pi 原生技能发现） | 全部 | `default` / 读写 | 窄角色无法覆盖时的无过滤兜底 |

- **公开目录与隐藏内部角色**：`pi_worker_start` 工具描述仅列出未隐藏角色（内置 `coding`、`browser`、`home-media`、`full` + 本机未隐藏自定义角色）；内置 `reviewer` 为隐藏内部角色（`hidden: true`），不出现在公开目录，但显式传入 `profile: "reviewer"` 照常启动（默认 `heavy` + 只读、仅挂载 `code-review` 技能与 MCP），仅供 `code-review` 技能 Detector/Verifier 与只读计划评审内部调用，不作为顶层独立审查角色直接外包。

- **技能来源与解析顺序**：`coding` 的 `all` 自动枚举全局技能目录（`~/.agents/skills`、`~/.pi/agent/skills`、`~/.claude/skills`，尊重 `HOME` / `PI_CODING_AGENT_DIR`）、`settings.json` 的 `skills` 数组（相对路径以 `settings.json` 所在目录为基准，条目可为技能目录或单文件 `.md`）、仓内 `<git 根>/skills`、**本机已安装**插件的 `AGENT_PLUGINS_HOME/*/skills` 及项目技能（git 根 → `cwd` 递归扫描 `.agents/skills`、`.pi/skills`、`.claude/skills`，跳过 `.git` / `node_modules`，软链环安全），按 `realpath` 去重；仅存在于仓内 `<git 根>/plugins` 而未安装的插件技能不会被 `coding` 自动加载。白名单角色与 `extraSkills` 的技能名按 `skillRoots` → `~/.agents/role-skills` → 全局技能目录 → `settings.json` `skills` → 仓内 `skills` → 已安装插件 → 仓内 `<git 根>/plugins/*/skills` 顺序解析（`skillRoots` 亦可直接指向单文件 `.md`）；解析不到的名字不阻断启动，经 `missingSkills` 透出。**裸名只按名查索引，绝不回退匹配 `cwd` 下的同名目录或文件**；显式路径（绝对 / `./` / `../` / 含 `/`）相对 `cwd` 解析，目录必须含 `SKILL.md`（单文件直接命中），否则进入 `missingSkills`。
- **MCP 隔离（白名单角色）**：`mcpServers` 白名单在注册阶段由 `agent-plugins` 跳过非白名单插件 MCP server（避免拉起进程）；Pi 1.10.0 的 `builtin:mcp` 会独立读取用户 `~/.pi/agent/mcp.json` 与项目 `.pi/mcp.json`，因此 `worker-ext` 同时在 `tool_call` 管道拦截不在白名单内的 `mcp__<server>__*` 工具调用（含 `mcp.json` 来源、直调与 codemode 内调用；`AGENT_PLUGINS_MCP_ALLOWLIST` 非法时 fail-closed 全部拦截，未设置时不过滤）；`mcpServers: []` 直接跳过 `builtin:mcp` 并传 `--no-mcp`，子进程不读取任何 `mcp.json`、无 MCP 工具。
- **`~/.agents/role-skills`**：机器专属技能的隔离目录，仅供白名单角色与 `extraSkills` 按需引用；`coding` / `full` 的 `all` 不会自动枚举，需在角色 `skillRoots` 显式声明。

### 在本机 `config.json` 中扩展 `profiles`

同一本机配置文件的 `profiles` 字段可覆写内置角色或新增自定义角色：同名内置角色按字段覆写（未指定字段保留内置值，`excludeSkills` 取并集）；自定义角色名以小写字母或数字开头，仅含小写字母、数字、`-`、`_`、`.`（≤64 字符），必须提供 `description`（进入工具描述），未指定的 `skills` / `mcpServers` 默认为空、`includeProjectSkills` 默认 `false`。字段含未知键或类型非法时 `config.json` 整体加载失败（派单时报错，工具描述回退为内置目录）。模板见 `plugins/pi-worker/config.example.json`：

```json
{
  "profiles": {
    "coding": { "excludeSkills": ["example-noisy-skill"] },
    "example-specialist": {
      "description": "示例自定义角色：仅加载指定技能与 MCP，按本机需要改名与调整",
      "skills": ["example-skill-a", "example-skill-b"],
      "skillRoots": ["~/.agents/role-skills"],
      "excludeSkills": [],
      "includeProjectSkills": true,
      "mcpServers": ["example-plugin__example-server"],
      "defaultTier": "heavy",
      "defaultReadOnly": true,
      "appendPrompt": "示例：只处理某一领域的任务，输出结论前先核对证据，不改动其他代码。"
    }
  }
}
```

- 字段含义：`skills` 为 `"all"`（配合 `excludeSkills` 做 denylist）或技能名数组（白名单）；`mcpServers` 为 `"all"` 或 `<plugin>__<server>` 数组（空数组即不加载任何 MCP：跳过 `builtin:mcp` 并传 `--no-mcp`）；`skillRoots` 为优先解析的额外技能根目录（支持 `~`，可指向单文件 `.md`）；`defaultTier` / `defaultReadOnly` 为未显式传参时的档位与只读；`appendPrompt` 为追加到系统提示词末尾的角色约束；`hidden` 为布尔值（可选），`true` 时该角色不进入工具描述的公开目录但仍可显式传入 `profile` 调用（内置 `reviewer` 即默认隐藏；本机可用 `hidden: false` 覆写内置角色将其重新公开，或把自定义角色设为仅内部调用的隐藏角色）。
- 调整后用离线捕获验证角色的真实技能面与工具面（零网络、零 token，参数与 `launch-spec.ts` 同源）：`node plugins/pi-worker/scripts/dump-prompt.ts --profile reviewer --format sections`；`--format text` 另给出工具数、显式技能数与完整 system prompt，`--extra-skill <name-or-path>` 可重复以预览逃生口效果，`--profile` 可填本机自定义角色。

## 标准派单模板（`prompt` 必须包含 4 要素）

1. **目标与范围**：明确要完成什么、不做什么；
2. **精确文件锚点**：给出相关文件/计划路径，避免子进程盲搜；
3. **硬性约束与红线**：禁止破坏的契约、只读约束、代码风格或提交纪律；
4. **验收命令 / 返回证据要求**：编码任务写明必跑验收命令；只读探索/验证/审查任务写明要求的证据格式（文件行号、真实退出码、失败栈帧等）。

## 磁盘证据核验（跨 Harness 工具边界机制，禁止轻信 Pi 自述）

`summary` 与 `verifiedCommands` 均由 Pi 通过 `worker_finish` 自述填报，存在遗漏失败、弱化 skip 或行号失真风险。该核验机制位于 `pi-worker` 工具边界（所有 Harness 共用，非某个宿主专属）：每次任务进入非运行态时，`pi_worker_start` / `pi_worker_reply` / `pi_worker_status` 均会返回防篡改磁盘证据并在回执中附带核验提醒，主代理向用户汇报结论前必须交叉核验：

1. **机器记录的命令索引（`executedCommands`）**：
   - `TaskRecord.executedCommands` 由 `runner.ts` 直接从 Pi 真实 `tool_execution_start`/`tool_execution_end` 机械提取（含 `{ round, startSeq, endSeq, command, isError, durationMs }`），Pi 无法篡改。先核对其中真实跑过的命令与 `isError`，再对比 `verifiedCommands`。
2. **未截断原始执行轨迹（`eventsPath`）**：
   - 路径在回执 `eventsPath` 中（`~/.pi/agent/pi-worker/logs/<taskId>.events.jsonl`），完整记录每条 `tool_start`（完整参数）与 `tool_end`（未截断完整 stdout/stderr、`isError`、耗时）。
   - 需要查证某次命令真实输出、报错栈帧或探索过程时，直接读取 `eventsPath`（或结合 `executedCommands` 的 `endSeq` 定向检索 / 运行 `node plugins/pi-worker/src/stream.ts <taskId> --json` 抽取对应 `seq`）。
3. **工作区真实文件与 Diff**：
   - **编码任务**：对 `gitChanges` 执行 `git diff` 或直接读取改动文件，确认代码契约与测试真实落地；
   - **验证任务**：以 `executedCommands` 及 `eventsPath` 对应 `tool_end` 的原始退出码与输出为准，不直接照抄 `summary`；
   - **探索 / 代码审查任务**：对 Pi 汇报的核心结论与高风险 finding，按其引用的 `file:line` 直接读取对应源码核实后再向用户定论。

## Suspend-Resume 协作协议

1. **读写隔离与真并发**：非 `readOnly` 任务运行期间，主会话严禁同时修改同一 `cwd` 的文件；`readOnly: true` 任务允许同 `cwd` 并行 2–4 路；多个读写任务需要真并发时，由主会话为无文件重叠的任务组分别建立独立 `git worktree` 并传入各自 worktree 路径作为 `cwd` 并发派发，完成后逐路验收、合并并清理 worktree。
2. **收到 `status: "needs_input"` 时二级接球**：
   - 先检查主会话上下文是否已有明确答案（如用户早前拍板的取舍）；**能自答就直接 `pi_worker_reply` 秒答续跑**（在几分钟内续跑可命中 Pi 的前缀缓存，省成本且不打扰用户）；
   - 若确实属于需要人类拍板的产品/架构歧义，向用户简明呈现 `question` 与 `options`，拿到答复后再 `pi_worker_reply` 续跑。
3. **收到 `status: "done"` 后核验交付**：主会话必须按上方“磁盘证据核验”核对 `executedCommands`、`eventsPath`、`gitChanges`/diff 与关键 `file:line`，必要时再以 `tier: "heavy"` + `readOnly: true` 对最终 diff 发起独立代码审查。
4. **收到 `status: "blocked"` 或 `"failed"`**：先查看 `error`、`stopReason`、`fallbackAttempts`、`executedCommands` 与 `eventsPath`；非显式锁任务失败后直接 `pi_worker_reply`（不传新 `model`/`tier`）会重新读取当前 `config.json` 并从该档位首个模型重试，也可显式切换 `tier`/模型续跑或改由主会话接手处理。
