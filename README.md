# harness-config

Qwen Code / Pi / Antigravity（AGY）个人配置与插件的多机同步仓库：含跨运行时的 Agent Plugins v1 插件与 skills，以及通用远程终端 `remote-terminal/`。

## 结构

| 路径 | 说明 |
|---|---|
| `init-qwen.sh` | Qwen 同步脚本：运行本机 `qwen update` 更新 Qwen Code 本体（`--skip-update` / `QWEN_SKIP_UPDATE=1` 跳过，`QWEN_UPDATE_PROXY` 覆盖代理）+ 合并设置 + 注入 HARNESS_CONFIG_ROOT + 链接插件 + 注册 shell 片段 + 链接全局 QWEN.md + 链接 agent 定义 + 注入 cliproxyapi 懒加载 SessionStart hook（清理旧版 SessionEnd 回收 hook）、清理 comfyui-draw 旧版 classic hooks（已迁 Mods）与旧版 codex-proxy hooks、迁移旧 codex-proxy 状态目录 |
| `init-pi.sh` | 同步到 Pi：按 `pi/version.json` 对齐 Pi 主版本（`--skip-install` / `PI_SKIP_INSTALL=1` 跳过；安装源强制为官方 `https://registry.npmjs.org`，禁用阿里/镜像源，`PI_NPM_REGISTRY` 仅可覆盖为非阿里合规源）+ 合并 `pi/settings.json` 并按序注入 `pi/extensions/*` 与 `skills/` 到 `~/.pi/agent/settings.json` + 链接 `pi/keybindings.json` + 链接 `pi/GLOBAL.md` 到 `~/.pi/agent/AGENTS.md` + 链接 `pi/agents/*.md` 到 `~/.pi/agent/agents/`（`PI_AGENTS_DIR` 可覆盖） + 幂等清理旧版遗留的 `~/.pi/agent/bin/apply_patch`（`apply_patch` 已改为纯 TS 扩展；`--dry-run` 仅预览，用户自建软链/目录仅告警不删除） + 链接跨运行时插件到 `~/.agents/plugins` + 注册 `pi/shell.zsh` 到 `~/.zshrc` + 自动软链本机 Pi 包文档到 `.agents/skills/pi-docs/` |
| `pi/settings.json` | Pi 跨机通用设置模板（`hideThinkingBlock`、`cacheWarming`、`defaultTools`、`npmCommand`（固定 Pi 扩展包安装走 `npm --registry=https://registry.npmjs.org`，禁用阿里/镜像源）与锁版社区包 `npm:@arhen/pi-core-ask@1.1.0` / `git:github.com/mhbzhy-lost/pi-dcp@v1.1.1`），深度合并进 `~/.pi/agent/settings.json`（保留本机模型、本地 packages 与非受管扩展） |
| `pi/version.json` | Pi 主版本精确锁定（`@earendil-works/pi-coding-agent@1.11.0`，仅 `package`/`version` 两键），`init-pi.sh` 默认自动 `npm install -g --registry https://registry.npmjs.org` 对齐（强制官方源、不继承本机 npm 配置，阿里/镜像源直接报错）：已锁定则幂等跳过，`--skip-install` / `PI_SKIP_INSTALL=1` 仅同步配置，`PI_NPM_REGISTRY` 仅可覆盖为非阿里合规源 |
| `pi/GLOBAL.md` | Pi 全局指令（Commit 规范、Pi bin 工具与 `bash_async` 约定），软链接为 `~/.pi/agent/AGENTS.md`（仓内不命名为 `AGENTS.md` 避免目录扫描误加载） |
| `pi/keybindings.json` | Pi 快捷键配置（`alt+p` / `shift+alt+p` 切换模型），软链接为 `~/.pi/agent/keybindings.json` |
| `pi/extensions/` | Pi 专属扩展（每个扩展 `<name>/<name>.ts`）：`agent-plugins`（Agent Plugins 1.0.0 加载 `~/.agents/plugins/`）、`ask-user-question`、`dcp`、`subagents`（pi-subagents 工具渲染器）、`compact-tools`、`output-guard`（`tool_result` 中间件：顶层大输出超 10,000 字符时头尾截断并把完整原文落盘到 `$TMPDIR/pi-output-guard`，`read` 仅保留头部并给出 `offset`/`limit` 分段建议；`PI_OUTPUT_GUARD_MAX_CHARS` 可调，嵌套 `codemode` 子调用不受影响）、`apply-patch`（跨多文件结构化补丁一等工具，纯 TS 两阶段应用：持锁后先在补丁内虚拟文件系统完成校验再写盘，无独立二进制；模型侧使用 `apply_patch` 工具，禁止经 `bash` 直接调用）、`bash-cwd`、`bash-async`、`endpoint-fallback`、`network-recovery`、`cliproxyapi`（懒加载 CLIProxyAPI 代理，与 Qwen 共用）、`security-gates`、`session-owner`、`tool-timing`、`tui-lite` |
| `pi/shell.zsh` + `pi/launcher.zsh` | Pi shell 包装与 `session-owner` 启动预检器（`pi/scripts/pi-session-owner.ts`），防止多窗口 `pi -c` 写坏同一会话 |
| `pi/interactive-packages.json` | 仅交互式 Pi 的锁版包清单（如 `npm:pi-subagents@0.90.0`），由 `launcher.zsh` 在 `pass`/`pin-session` 分支以 `-e <pkg>` 注入；不写入 `pi/settings.json`，因此 `pi-worker` 子代理与非交互 `bypass` 模式不加载 |
| `pi/agents/` | Pi 自定义 subagent 角色定义，逐文件软链接进 `~/.pi/agent/agents/`（pi-subagents 原生跟随软链扫描）：`harness-evaluator`（只读 Harness 评测，`model: inherit`、`excludeTools` 含 `write`/`edit`/`apply_patch`、`inheritSkills: false`、`acceptanceRole: read-only`） |
| `init-agy.sh` | 同步到 Antigravity（AGY）：合并 `agy/settings.json` + 链接插件到 `~/.gemini/config/plugins` + 注册 `skills/` 到 `skills.json` + 链接 `agy/rules/*.md` 到全局 rules + 链接 `agy/agents/*.md` 到全局 agents + 注入 `agy/hooks/` 到 `hooks.json` |
| `init-remote.sh` | 初始化通用远程终端 `remote-terminal/`（按需安装 `node-pty`/`xterm`/`ws`、检查 `tmux`、注册 `rt`/`rtctl` 包装进 `~/.zshrc`） |
| `remote-terminal/` | 通用 tmux Web 终端与公网中继客户端（兼容 ECS `pi-relay-server` v2 协议，支持承载 `pi`/`qwen`/`agy`/普通 shell 等任意会话；状态保存在 `~/.harness-remote/`） |
| `lib-plugins.sh` | 三个 init 脚本共享的插件链接逻辑 |
| `agy/settings.json` | AGY CLI 设置模板（跨机通用 UI 偏好：全屏 `altScreenMode: always`），深度合并进 `~/.gemini/antigravity-cli/settings.json` |
| `agy/rules/` | AGY 全局规则（带 `trigger: always_on`），逐文件软链接进 `~/.gemini/config/rules/`（对所有项目生效） |
| `agy/agents/` | AGY 自定义 subagent 定义（`test-runner` 只读验证与失败日志压缩，frontmatter 声明 `model: flash`；`harness-evaluator` 只读 Harness 评测，省略 `model` 以继承父模型），逐文件软链接进 `~/.gemini/config/agents/` |
| `agy/hooks/` | AGY 生命周期 hook（`pi-worker-session-injector.py`：为 `pi_worker_start` / `pi_worker_monitor` 调用自动补全 `parentSessionId` / `cwd` / `parentSessionTitle`，并机械强制 `pi_worker_start` 前须先经 `pi_worker_monitor` 完成当前会话绑定（未绑定即 deny，IDE/LS 重启换地址后自动要求重绑；缺会话 ID 或账本文件系统故障 fail-open），兼容直接调用与 `call_mcp_tool` 间接调用，失败不阻塞；`git-commit-guard.py`：校验 `git`/`git1 commit` 提交信息符合 Git Commit 规范（type 白名单、中文祈使句、≤50 字、禁句号/过去时/零信息词/AI 署名），拒绝 `-F`、缺省 `-m` 及 `$()`/反引号/`$'...'` 绕过，支持复合命令与 `sh -c` 嵌套解析，解析异常 fail-open），按名幂等注入 `~/.gemini/config/hooks.json` |
| `qwen/settings.json` | 设置模板（跨机通用偏好：TUI 精简 + 主题插值 + Explore 抽象 `fast` 档位） |
| `qwen/shell.zsh` | qwen shell 包装：主题随系统明暗（macOS light→Xcode / dark→Qwen Dark） |
| `qwen/QWEN.md` | 全局指令与子代理路由表，软链接为 `~/.qwen/QWEN.md`（对所有项目生效） |
| `qwen/agents/` | subagent 定义（test-runner 只读验证与失败日志压缩，frontmatter 声明 `model: fast`；review-agent 重模型覆盖；harness-evaluator 只读 Harness 评测，`model: inherit`；antigravity 外部执行器委托 `agy acp`），逐文件软链接进 `~/.qwen/agents/` |
| `qwen/extensions/` | 原生 Qwen extension（cliproxyapi：/cliproxyapi-login、/cliproxyapi-status + 生命周期脚本，CLIProxyAPI 多渠道 OAuth 桥接；comfyui-draw：`/draw` 生图命令，基于 Mods `hooks/register.js` 实现，需开启 `experimental.mods`），软链接进 `~/.qwen/extensions/` |
| `skills/` | 跨项目独立 skill（`writing-skills` / `writing-plans` / `clean-room-refactoring`），分别注入 Qwen `skills.directories`、AGY `skills.json` 与 Pi `skills` 加载 |
| `.agents/skills/` | 仅在本仓加载的项目级 skill：`pi-manage-provider`（安全管理 `~/.pi/agent/models.json` 与 `/dev/tty` 凭据录入）、`pi-docs`（Pi 官方文档索引，本机 `docs`/`examples`/`schemas`/`README.md` 软链由 `init-pi.sh` 自动生成且 gitignore）、`cliproxyapi-manage-models`（为走 CLIProxyAPI 的服务编写 Qwen Code 与 Pi 模型定义） |
| `plugins/` | Agent Plugins v1 插件：deepseek-search / home-connect / pi-worker / playwright |
| `harness-eval/` | 六大 Harness（AGY / Pi / Qwen Code / Claude Code / Codex / OpenCode）只读评测套件：零依赖 Node 脚本 + `guides/*.md` 评测规程。**私有、非技能**：严禁 `SKILL.md` / `skills/` 子目录，不注册进任何全局 skills，仅经三端 `harness-evaluator` 角色按需调用；见 `harness-eval/README.md` |

## 同步范围

本仓按运行时分为四块，各自由对应 init 脚本幂等同步；凭据与 per-machine 状态一律不入库：

- **Qwen Code（`./init-qwen.sh`）**：先运行本机 `qwen update` 更新 Qwen Code 本体（自动启用 `NODE_USE_ENV_PROXY=1`，无终端代理时探测 `127.0.0.1:7897` 仅监听时临时注入；`--skip-update` / `QWEN_SKIP_UPDATE=1` 跳过，`QWEN_UPDATE_PROXY=<url>` 覆盖、`off` 禁用，`QWEN_BIN` 覆盖可执行文件；未找到 qwen 时提示跳过不报错）；模板中定义的设置键；`plugins/*` → `~/.qwen/extensions/<name>` 软链接；`qwen/shell.zsh` 的 source 注册进 `~/.zshrc`；`qwen/QWEN.md` → `~/.qwen/QWEN.md` 软链接（全局指令）；`skills/` 经注入的 `skills.directories` 加载（user 级 skill）；`qwen/agents/*.md` → `~/.qwen/agents/<name>.md` 逐文件软链接（subagent 定义）；`qwen/extensions/*` → `~/.qwen/extensions/<name>` 软链接 + cliproxyapi 懒加载 `SessionStart` hook 注入 settings（同时清理旧版 `SessionEnd` 回收 hook、comfyui-draw 旧版 classic hooks 与旧版 codex-proxy hooks、旧 `codex-proxy` 软链，并迁移 `~/.qwen/codex-proxy` → `~/.qwen/cliproxyapi`）。
- **Pi（`./init-pi.sh`）**：按 `pi/version.json` 自动对齐 Pi 主版本（精确锁版 `@earendil-works/pi-coding-agent@1.11.0`；已锁定则零联网跳过，`--skip-install` / `PI_SKIP_INSTALL=1` 跳过安装；安装源强制为官方 `https://registry.npmjs.org`，阿里/镜像源直接报错退出，`PI_NPM_REGISTRY` 仅可覆盖为非阿里合规源）；`pi/settings.json`（`npmCommand` 锁定 Pi 扩展包安装源为官方 `https://registry.npmjs.org`）深度合并进 `~/.pi/agent/settings.json` 并按序注入 `pi/extensions/*` 与 `skills/`（保留本机模型、本地 packages 与非受管扩展；自动剔除已退役受管扩展的遗留路径）；`pi/keybindings.json`、`pi/GLOBAL.md`（→ `AGENTS.md`）软链接；`pi/agents/*.md` 逐文件软链到 `~/.pi/agent/agents/`（subagent 角色，`PI_AGENTS_DIR` 可覆盖；不写入 `pi/settings.json`）；`plugins/*` 逐插件软链到 `~/.agents/plugins/`（Pi 经 `agent-plugins` 扩展加载）；注册 `pi/shell.zsh`；软链本机 Pi 包文档到 `.agents/skills/pi-docs/`。
- **AGY（`./init-agy.sh`）**：`agy/settings.json` 深度合并进 `~/.gemini/antigravity-cli/settings.json`；`plugins/*` 软链到 `~/.gemini/config/plugins`；`skills/` 目录注册进 `skills.json`；`agy/rules/*.md`、`agy/agents/*.md` 逐文件软链；`agy/hooks/` 按名注入 `hooks.json`；注册 `agy/shell.zsh`。
- **remote-terminal（`./init-remote.sh`，可选）**：检查 Node >= 22.19 与 tmux、按需 `npm install`、注册 `rt` / `rtctl` 包装进 `~/.zshrc`；运行时状态与配置保存在 `~/.harness-remote/`，不入库。
- **不同步（per-machine）**：Qwen 的 `model`、`fastModel`、`agents.modelGrades`、`modelProviders`、`security.auth`、`env` 中的密钥、`providerMetadata`、`$version`、`ui.autoModeAcknowledged`，Pi 的模型选择、`models.json`、`auth.json`、`enabledModels`，AGY 的本机登录态与模型选择，以及各插件的 `.env` / `.ssh/` / `config/*.env` 凭据等机器本地状态。具体模型、轻量档位映射、提供商和认证在各机器自行配置；模板只写 `fast` / `inherit` 等抽象角色档位。

`init-qwen.sh` 还会向本机设置注入 `env.HARNESS_CONFIG_ROOT`（本仓库绝对路径）——per-machine 值，不入模板（Pi 与 AGY 侧不注入该变量）。Qwen 将设置 `env` 注入进程环境，插件可据此按相对路径定位仓内资源（如 home-connect 凭据在 `$HARNESS_CONFIG_ROOT/plugins/home-connect`）；无锚点时插件回退自定位。仓库移动后重跑脚本更新。

`init-qwen.sh` 同时确保 `skills.directories` 含 `<仓库根>/skills`（保留用户已有的其他目录条目）。不用软链、不入模板：设置插值先于 settings env 注入，`${HARNESS_CONFIG_ROOT}` 写法首次加载解析不了，故注入字面绝对路径。skill 以 user 级加载、不受文件夹信任门控，**重启 Qwen Code 生效**。仓库移动后重跑会追加新路径，旧路径条目需手动删除。

## 子代理路由与模型档位

- `qwen/QWEN.md` 是跨项目软路由：主模型负责调度、开发、集成和最终回复；广泛探索用 Explore，常规测试/构建/lint 与日志压缩用 test-runner，重噪声外部检索/长文档与大 JSON 抽取、Git 历史考古、基于最终 Diff 生成 PR/文档初稿用 general-purpose（优先轻量档位），未分类非开发任务用 general-purpose（继承主模型），完整审查用 `/review` medium/high。
- Explore（模板 `agents.builtin.exploreModel`）与 test-runner（frontmatter `model: fast`）均使用抽象档位 `fast`。各机器在本机 settings 配置 `fastModel`，模板不保存该档位对应的具体模型 ID；未配置 `fastModel` 时自动回退继承主模型。general-purpose 默认继承当前主模型，高噪声可核验任务按需传轻量档位（`fast` / `small`）。
- 原生 `/review` 暂不支持把 `high` 档静态绑定到 review-agent，因此 `review-agent.md` 保留 `qwen4-max` 作为唯一具体模型例外；其他机器须自行提供该模型。第一版不要求新增 `agents.modelGrades.high`。
- test-runner 不开放 `write_file` / `edit`，shell 仅用于运行检查，禁止用于修改项目文件。后者是提示词约束，不是只读沙箱；测试和构建产生的正常产物允许存在。
- `harness-evaluator`（三端：`agy/agents/`、`qwen/agents/`、`pi/agents/`）是只读 Harness 评测角色，仅在用户明确要求评测 / 诊断 Harness 时触发：先在 shell 解析 `EVAL_ROOT="${HARNESS_CONFIG_ROOT:-$HOME/harness-config}/harness-eval"` 并校验，再按需读取 `harness-eval/guides/<dim>.md`、执行 `harness-eval/scripts/<script>.mjs --json`，输出 4 节报告。规程与脚本不注册为技能、不进全局 skills；详见 `harness-eval/README.md`。
- 路由和模型设置均需新会话加载。配置验收命令：`python3 -m unittest discover -s tests -p 'test_*.py'`；真实路由是否命中仍须观察新会话中的实际 Agent 调用。

## 主题随系统明暗

`qwen/shell.zsh` 定义 `qwen()` 包装：启动时读 macOS 外观（`defaults read -g AppleInterfaceStyle`），dark→`Qwen Dark`、light→`Xcode`，把结果写入 `QWEN_THEME` 再调真实 `qwen`；非 macOS（无 `defaults`）回退 `auto`。模板里 `ui.theme="${QWEN_THEME}"` 由 Qwen 设置插值消费该变量。

- `init-qwen.sh` 用标记块 `# >>> harness-config qwen >>>` 把 source 行注册进 `~/.zshrc`（幂等；仓库移动后重跑更新路径；写入前备份）。
- 主题只在**启动时**确定：系统明暗切换后需重启 qwen 才跟随（引擎无实时监听）。
- 未注册包装的机器上 `QWEN_THEME` 未定义，插值保留字面量→主题查找失败→回退默认深色。
- **勿用 `/theme` 对话框选主题**：会把固定值写回 `ui.theme`，覆盖插值；误操作后改回 `"${QWEN_THEME}"`。

## 多渠道 OAuth 桥接（cliproxyapi）

CLIProxyAPI（`brew install cliproxyapi`）把 Codex（ChatGPT 订阅）、Claude、Antigravity、Copilot 等 OAuth 渠道暴露为本地 OpenAI 兼容端点（仅绑 `127.0.0.1:8317`），Qwen Code 与 Pi **双端统一懒加载**：任一端发现代理未运行即按需拉起，**退出不自动回收**（防止 Qwen 退出杀掉 Pi 正在使用的代理），需停止时手动 `python3 ~/.qwen/extensions/cliproxyapi/scripts/manager.py stop`。扩展原名 `codex-proxy`，`init-qwen.sh` 会幂等迁移旧 hooks、旧软链与旧状态目录。

- **架构**：`qwen/extensions/cliproxyapi/` 提供 `/cliproxyapi-login`、`/cliproxyapi-status` 命令与 `scripts/manager.py`（子命令 `start` | `stop` | `status` | `init-config`；环境变量 `CLIPROXYAPI_API_PORT` / `CLIPROXYAPI_UPSTREAM_PROXY`，旧 `CODEX_*` 名仍兼容）。Qwen 侧：标准 extension 不加载 hooks（实测），故 `SessionStart` hook（`hook.sh start`）由 `init-qwen.sh` 注入用户 settings（按 name 幂等管理，保留其他 hooks，同时清理旧的 `SessionEnd` `cliproxyapi-end`）。Pi 侧：`pi/extensions/cliproxyapi/` 扩展在加载时与 `before_agent_start` 时懒加载——先查 `<stateDir>/auth/*.json` 是否存在凭据（只读文件名）、再向 `127.0.0.1:<port>` 做短超时 TCP 探测，两级短路后仍未监听才调用 `manager.py start`（并发合并为单次 in-flight，异常全部吞掉，不注册退出回收）。
- **多进程安全**：`manager.py start` 持 `fcntl.flock` 串行化，已在运行或端口已监听直接返回；进程秒退立即清理 `proxy.pid` 不空等。`stop` 只终止 `proxy.pid` 中启动指纹匹配的进程（SIGTERM → SIGKILL 升级），不会误杀无关进程。
- **上游代理**：OpenAI 流量必须走代理——config `requests.proxy-url` 默认 `http://127.0.0.1:7897`（`CLIPROXYAPI_UPSTREAM_PROXY` 可覆盖），登录用 `-login-proxy` 同值。只作用于 cliproxyapi 进程，Qwen 自身流量不受影响。
- **一次性接入**：`brew install cliproxyapi` → 确保 7897 代理客户端在跑 → `/cliproxyapi-login`（先 `manager.py init-config` 生成 config.yaml，再按渠道执行 `-codex-login` / `-claude-login` / `-antigravity-login` / `-copilot-login` 等浏览器 OAuth，命令引导后续模型条目写入）。模型条目属 per-machine 配置，不入模板。
- **状态目录** `~/.qwen/cliproxyapi/`：config.yaml、auth/（OAuth 凭据，per-machine 秘密，不在仓内；Pi 扩展可用 `CLIPROXYAPI_STATE_DIR` 覆盖以便测试）、proxy.log（>5MB 轮转为 `proxy.log.1`）、proxy.pid。未安装/未登录时 hook 与 Pi 扩展均静默 no-op，不阻塞任何会话。
- **风险**：个人自用属各渠道当前默许的灰区；共享/转售触发风控。

## 新机器用法

```bash
git clone <repo-url> harness-config && cd harness-config
./init-qwen.sh    # 使用 Qwen Code：qwen update 更新本体 + 合并设置 + 注入 HARNESS_CONFIG_ROOT + 链接插件/shell/QWEN.md/agents/extensions
./init-pi.sh      # 使用 Pi：合并 settings + 注入扩展与 skills + 链接 keybindings/AGENTS.md/agents/插件 + 注册 shell + 软链 pi-docs
./init-agy.sh     # 使用 AGY：合并 settings + 链接插件/skills/rules/agents + 注入 hooks + 注册 shell
./init-remote.sh  # 可选：初始化通用远程终端 rt/rtctl（需要 Node >= 22.19 与 tmux；--skip-install 可跳过 npm install）
# 可选：playwright 依赖按需安装（首次 browser_start 返回 sdk-missing 时再执行也可以）
bash plugins/playwright/scripts/setup.sh
cp plugins/deepseek-search/.env.example plugins/deepseek-search/.env   # 填写密钥
# home-connect 凭据在 plugins/home-connect/ 内对应位置（已 gitignore）：
#   .env（ROOT_PWD=<sudo密码>）、.ssh/（密钥）、config/*.env（从 *.example 复制填写）
# 模型/提供商/认证在本机自行配置
```

## 设置合并语义

- 深度合并：模板键覆盖本机值，数组整体替换，本机其余已有键保留。
- 写入前自动备份为 `<目标>.bak.<时间戳>`；原子写入；权限 600。
- 内容已一致时不写入（幂等）。

## 插件链接语义

- 已是正确链接 → 跳过；指向别处的链接 → 重指；真实目录/文件 → 警告并跳过（不破坏）。
- pi 侧由 `init-pi.sh` 管理（`PI_PLUGINS_DIR` 可覆盖目标）；指向本仓 `plugins/` 的遗留整目录软链接会自动升级为逐插件链接，指向别处的整目录链接则拒绝处理。
- 凭据（`.env`）与 `node_modules/` 不入库；缺凭据时脚本会给出提示。自带 `scripts/setup.sh` 的插件按懒加载处理，init 阶段不提示安装，由对应 skill 在首次使用时报 `sdk-missing` 并引导执行 setup。
- 全局 QWEN.md 链接同语义（`QWEN_GLOBAL_MD` 可覆盖目标）：本机已有真实 `~/.qwen/QWEN.md` 时警告跳过，需手动备份后重跑。
- agent 定义同语义逐文件链接（`QWEN_AGENTS_DIR` 可覆盖目录）：只管理仓内有的文件，本机自建的其他 agent 不受影响。注意 `qwen/agents/review-agent.md` 的 `model` 钉死了具体模型 ID，会随仓同步——其他机器需有该模型，否则自行调整。`qwen/agents/antigravity.md` 是外部执行器（`executor: acp → agy acp`），需要本机安装 Antigravity CLI 并完成 `agy` 登录后才能派发，缺 CLI 时报 `spawn agy ENOENT`、不会回退到 Qwen 模型。Pi 侧 `pi/agents/*.md` 同语义逐文件链接到 `~/.pi/agent/agents/`（`PI_AGENTS_DIR` 可覆盖），由 pi-subagents 跟随软链扫描加载，不写入 `pi/settings.json`。

## 常用命令

```bash
./init-qwen.sh --dry-run    # 预览 Qwen 变更
./init-qwen.sh --skip-update # 仅同步 Qwen 配置，跳过 qwen update（等效 QWEN_SKIP_UPDATE=1）
QWEN_UPDATE_PROXY=http://127.0.0.1:7897 ./init-qwen.sh   # 覆盖 qwen update 使用的代理（off 禁用自动探测）
./init-pi.sh --dry-run      # 预览 Pi 变更
./init-pi.sh --skip-install # 仅同步 Pi 配置，跳过 Pi 本体版本对齐（等效 PI_SKIP_INSTALL=1）
./init-agy.sh --dry-run     # 预览 AGY 变更
./init-remote.sh --dry-run  # 预览 remote-terminal 变更
python3 -m unittest discover -s tests -p 'test_*.py'   # Qwen 路由、Qwen/Pi/AGY/remote-terminal 同步脚本与 pi-manage-provider 回归测试
node --test tests/test_*.mjs                           # JS 回归测试：Pi 扩展与 session-owner、pi-worker、home-connect 异步工具、remote-terminal
QWEN_SETTINGS_PATH=/tmp/t.json QWEN_EXTENSIONS_DIR=/tmp/ext QWEN_SHELL_RC=/tmp/zshrc QWEN_GLOBAL_MD=/tmp/QWEN.md QWEN_AGENTS_DIR=/tmp/agents QWEN_SKIP_UPDATE=1 ./init-qwen.sh   # 临时目录同步测试（离线，跳过 qwen update）
PI_AGENT_DIR=/tmp/pi-agent PI_PLUGINS_DIR=/tmp/pi-plugins PI_SHELL_RC=/tmp/pi-zshrc PI_AGENTS_DIR=/tmp/pi-agents ./init-pi.sh   # Pi 临时目录同步测试
AGY_SETTINGS_PATH=/tmp/agy-settings.json AGY_CONFIG_DIR=/tmp/agy-config ./init-agy.sh   # AGY 临时目录同步测试
```

## 更新

- 设置模板：Qwen 改 `qwen/settings.json`、Pi 改 `pi/settings.json`、AGY 改 `agy/settings.json`（勿加 per-machine 配置），提交推送；其他机器 `git pull` 后重跑对应 init 脚本合并进本机设置。
- 插件：直接改 `plugins/` 下内容（本机链接即时生效），提交推送；其他机器 `git pull` 即可。**新增插件**需按所用运行时重跑对应 init 脚本建链接：Qwen `./init-qwen.sh`、Pi `./init-pi.sh`（之后重启 Pi 让 `agent-plugins` 扩展重新扫描）、AGY `./init-agy.sh`。
- shell 包装：改 `qwen/shell.zsh` / `pi/shell.zsh` / `agy/shell.zsh` / `remote-terminal/shell.zsh`（source 即时生效于新终端），提交推送；其他机器 `git pull` 即可。
- 全局指令：Qwen 改 `qwen/QWEN.md`、Pi 改 `pi/GLOBAL.md`（软链接即时生效于新会话），AGY 改 `agy/rules/*.md`（新增文件需重跑 `./init-agy.sh` 建链接），提交推送；其他机器 `git pull` 即可。内容保持短而具体，项目专属内容写各项目自己的指令文件。
- skill：改 `skills/<name>/`（Qwen 重启生效，Pi 新会话生效，AGY 新会话生效），提交推送；其他机器 `git pull` 即可。新增 skill 无需重跑 init：Qwen / Pi / AGY 均按目录级注册，目录已被扫描。
- agent 定义：Qwen 改 `qwen/agents/<name>.md`、AGY 改 `agy/agents/<name>.md`、Pi 改 `pi/agents/<name>.md`（软链接即时生效于新会话），提交推送；新增 agent 文件需重跑对应 `./init-qwen.sh` / `./init-agy.sh` / `./init-pi.sh` 建链接。review-agent 提示词升级后需对照内置重同步。
- hooks 与扩展：AGY `agy/hooks/` 变更需重跑 `./init-agy.sh` 重新注入；Pi `pi/extensions/*` 由 `init-pi.sh` 扫描目录按序注入，新增扩展重跑 `./init-pi.sh` 后重启 Pi；Qwen `qwen/extensions/*` 变更即时生效，新增扩展需重跑 `./init-qwen.sh` 建链接。

## 注意

- 需要 bash + python3；插件运行依赖 node（playwright 依赖按需安装：`plugins/playwright/scripts/setup.sh`）；remote-terminal 需要 Node >= 22.19 与 tmux。
- 本机设置必须是标准 JSON；脚本不处理手写的 `//` 注释。
- 设置变更重启对应运行时生效（Qwen Code / Pi / AGY）；Qwen 插件变更可用 `/reload-plugins`，Pi 扩展变更需重启 Pi；shell 包装新开终端生效；全局指令（Qwen `QWEN.md` / Pi `AGENTS.md` / AGY `rules/`）新会话加载（Qwen 可用 `/memory` 查看）。
- 主题包装依赖 zsh（注册进 `~/.zshrc`）；bash-only 机器不生效，主题回退默认。
