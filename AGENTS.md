# 项目维护规则

## 目录与指令归属

- Qwen Code 专属配置放在 `qwen/`，包括设置模板、shell 包装、agent 定义和原生扩展；AGY 专属配置放在 `agy/`（设置模板 `agy/settings.json`、shell 包装 `agy/shell.zsh`、全局规则 `agy/rules/`、subagent 定义 `agy/agents/` 与生命周期 hook `agy/hooks/`；设置模板同样只放跨机通用偏好，不写入本机状态或凭据，自定义 subagent 通过 frontmatter 绑定抽象档位，受管 hooks 通过 `hooks.json` 按名幂等注入）；Pi 专属配置放在 `pi/`（设置模板 `pi/settings.json`、快捷键 `pi/keybindings.json`、shell 包装 `pi/shell.zsh` + `pi/launcher.zsh`、仅交互式 Pi 经 `launcher.zsh` 以 `-e` 注入的锁版包清单 `pi/interactive-packages.json`（如 `pi-subagents`；不写入 `settings.json`，`pi-worker` 与非交互 `bypass` 模式不加载；`pi-worker` 子进程以 `--no-extensions` 严格白名单仅注入内置 `mcp`/`codemode`（读写将读/检索/`bash` 收口进 `codemode`、顶层仅保留 `edit`/`write`/`apply_patch` 写工具，只读锁定 `mode:"only"`，不加载 `tool-search`）、锁版 `pi-dcp` 与仓内非交互扩展，并以 `--no-context-files` 排除 `pi/GLOBAL.md`、仅注入目标项目自身的 `AGENTS.md`/`CLAUDE.md`）、预检脚本 `pi/scripts/` 与扩展 `pi/extensions/`；其中 `apply-patch` 为纯 TS 实现的一等 `apply_patch` 工具，不依赖任何二进制，`init-pi.sh` 会幂等清理旧版复制到 `~/.pi/agent/bin/` 的遗留 `apply_patch`，用户自建的软链/目录仅告警不删除）。跨运行时的插件、跨项目独立技能和通用远程终端分别放在根目录的 `plugins/`、`skills/` 和 `remote-terminal/`（由 `init-remote.sh` 独立初始化，运行时状态与凭据保存在本机 `~/.harness-remote/`，不入库）；仅在本仓维护配置时使用的项目级技能放在 `.agents/skills/`（如 `pi-manage-provider`、`pi-docs`、`cliproxyapi-manage-models`；其中 `pi-docs` 指向本机 Pi 包的文档软链由 `init-pi.sh` 按本机路径自动创建并纳入 `.gitignore`，不入库）。
- Pi 自定义 subagent 角色放在 `pi/agents/`（`init-pi.sh` 逐文件软链到 `~/.pi/agent/agents/`）；`harness-eval/` 是三端只读角色 `harness-evaluator` 专用的私有评测套件（脚本 + 无 frontmatter 的 `guides/`），不是技能：严禁 `SKILL.md` / `skills/`，不进任何全局 skills，详见 `harness-eval/README.md`。
- Pi 扩展遵循严格命名约定：每个扩展位于 `pi/extensions/<name>/`，入口文件必须与扩展名一致，命名为 `pi/extensions/<name>/<name>.ts`；扩展的私有辅助模块放在同一扩展目录内，不在 `pi/extensions/` 下放置无同名入口的独立目录。`pi/settings.json` 同样只放跨机通用偏好与锁版的社区 `npm:` / `git:` 包，不写入本机模型、认证、本地路径 packages、代理或运行时状态；`init-pi.sh` 合并模板（对 `packages` 与 `defaultTools` 增量合并、同包名/同仓库按模板版本原地更新）并按序注入仓内扩展与 `skills/` 绝对路径，保留本机已有非受管扩展、本地 packages、skills 与配置。Pi 主版本由 `pi/version.json` 精确锁定（当前 `@earendil-works/pi-coding-agent@1.11.0`，禁止范围/浮动 tag），`init-pi.sh` 默认自动对齐该锁定版本：已是锁定版本时幂等零联网；`--skip-install` / `PI_SKIP_INSTALL=1` 跳过安装仅同步配置。Pi 本体、Pi 扩展包（`packages`、`-e npm:...`、`pi install`/`pi update`、`git:` 包依赖）及仓内 Pi 相关子工程的 npm 依赖**严格固定走官方源 `https://registry.npmjs.org`，严禁使用阿里源或镜像源**（含 `registry.anpm.alibaba-inc.com`、`registry.npmmirror.com`、`registry.npm.taobao.org` 及任何 `*.alibaba-inc.com` / `*.npmmirror.com` / `*.taobao.org` / `*.aliyun.com` / `*.alibabacloud.com` 域名），不继承本机 `~/.npmrc` 的默认阿里源：(1) `init-pi.sh` 默认强制传 `--registry https://registry.npmjs.org`（`PI_NPM_REGISTRY` 仅允许非阿里合规源覆盖，传入阿里/镜像源直接报错退出）；(2) `pi/settings.json` 固定配置 `"npmCommand": ["npm", "--registry=https://registry.npmjs.org"]`（严禁向 `pi` 进程全局导出 `npm_config_registry`，以免污染 Pi `bash` 工具在业务项目中的内网包安装）；(3) 仓内所有入库 `package-lock.json` 严禁混入阿里/镜像源 `resolved` 地址，维护依赖或查询 Pi 上游版本时须显式指定 `--registry=https://registry.npmjs.org`。
- 本仓规则写在根目录 `AGENTS.md`；跨项目的个人偏好按运行时分别维护在 `qwen/QWEN.md`（由 `init-qwen.sh` 软链接到 `~/.qwen/QWEN.md`）、`agy/rules/harness-config.md`（由 `init-agy.sh` 逐文件软链接到 `~/.gemini/config/rules/`）和 `pi/GLOBAL.md`（由 `init-pi.sh` 软链接到 `~/.pi/agent/AGENTS.md`）；AGY 与 Pi 侧仓内源文件均不命名为 `AGENTS.md` 以免被目录扫描误加载，不用复制文件或通过 `context.includeDirectories` 扩大加载范围。
- 支撑跨机器偏好的 shell 逻辑应留在仓内（例如 `qwen/shell.zsh`）；用户的 shell 配置只由初始化脚本幂等注册加载入口，不内联实现。

## Qwen Code 设置的同步范围

- `qwen/settings.json` 只放跨机器通用的偏好。具体模型选择、`fastModel`、`agents.modelGrades`、模型提供商（包括自定义 provider）、认证方式、API Key 等凭据，以及 `providerMetadata` 等本机状态，均由各机器在本机配置，不写入同步模板，也不由 `init-qwen.sh` 分发。模板可以配置 `fast` / `inherit` 等抽象角色档位，但不写这些档位对应的具体模型 ID。同步时须保留本机已有配置。
- 仓内资源统一以 `HARNESS_CONFIG_ROOT` 为锚点按相对路径定位，不新增各插件专用的仓库根变量。该绝对路径由 `init-qwen.sh` 注入本机设置，不写入模板。`skills.directories` 同样由脚本注入仓内 `skills/` 的绝对路径，并保留已有目录条目。
- 仓内同步的 agent 定义若引用具体模型 ID，应注明目标机器需要自行配置对应模型和提供商，不要为满足该依赖扩大设置同步范围。当前仅 `review-agent` 为原生 `/review` 保留 `qwen4-max` 例外，其他 agent 不复制这一做法。覆盖内置 agent 时，除有意调整的字段外，应保留上游工具和提示词；升级 Qwen Code 后对照内置定义检查。

## 插件与初始化

- `init-qwen.sh`、`init-pi.sh` 和 `init-agy.sh` 分别管理各自运行时的插件链接，复用 `lib-plugins.sh`。pi 默认从 `~/.agents/plugins` 加载，AGY 默认从 `~/.gemini/config/plugins` 加载；不要为旧目录新增临时反向软链接。
- 仓内插件遵循 Agent Plugins 1.0.0（`plugin.json` + `mcp.json` + `skills/`），同时在插件根目录提供兼容 AGY 原生模式的 `mcp_config.json`（使用 `${PLUGIN_ROOT}`，与 `mcp.json` 保持核心 server 启动定义同步）。需要使用 AGY 专属能力（如 `timeoutSeconds`、`tools.*.background`、`env` 开关、MCP App 侧面板）的插件在 `<plugin>/.antigravity-plugin/plugin.json` 提供 AGY 原生清单（覆盖根 Agent Plugins `$schema` 以确保 AGY 走 `mcp_config.json` 加载，同时保持根 `plugin.json`/`mcp.json` 对 Qwen/Pi 完全纯净）。
- 初始化须幂等。受管链接已正确时跳过，目标错误时重指，遇到同名真实文件或目录则警告并跳过；不要覆盖用户已有文件或改动未受管条目。
- 插件凭据放在仓内对应插件约定的位置，并纳入 `.gitignore`；只提交不含真实凭据的示例，不把凭据放到 `~/.pi` 再做兼容链接。这与模型通道凭据留在本机 Qwen Code 配置是两回事。
- ComfyUI 与 home-connect 保持同一个插件，共用连接层，但各自提供独立的 skill 和 MCP server 入口；不要把两组工具合并进同一个 `server.ts`。
- 更新从 superpowers 改编的 skills 时，核对最新上游发布版，不以本机旧缓存为准。保留版本来源和许可证说明，移除对未随仓库分发的上游 skills 的依赖，保证改编版可以独立使用。
- `cliproxyapi`（原名 `codex-proxy`，由 `init-qwen.sh` 幂等迁移旧 hooks、旧软链与 `~/.qwen/codex-proxy` 状态目录）为 Qwen Code 与 Pi 共享的懒加载代理：Qwen 侧 `SessionStart` hook 由 `init-qwen.sh` 按名称幂等管理（并清理旧的 `SessionEnd` 回收 hook），Pi 侧由 `pi/extensions/cliproxyapi` 扩展在加载与 `before_agent_start` 时按需拉起；两端共用 `qwen/extensions/cliproxyapi/scripts/manager.py` 与 `~/.qwen/cliproxyapi` 状态目录，代理只监听回环地址，**退出不自动回收**，需停止时手动 `manager.py stop`。未安装或未登录不应阻塞任何会话。
- 升级 Qwen Code 或 Pi 版本时，必须先静态检查新版本的系统提示词（身份声明句、内置 `<docs>` 等分段）是否仍与 `qwen/extensions/cliproxyapi/scripts/manager.py`（及本机 `~/.qwen/cliproxyapi/config.yaml`）中 `oauth.providers.antigravity` 的 `sensitive-words-replace` / `sensitive-patterns-replace` 替换逻辑兼容（Pi 侧同时核对 `pi/extensions/cliproxyapi` 对 `supportsStrictMode: false` 的兜底行为）；若上游提示词文案或结构变化，先同步更新规则并确认匹配后再经 Antigravity 通道发起请求。

## Git 命令

- 本仓 Git 操作优先使用 `git1` 命令；确认 `git1` 不可用后再回退到 `git`。

## Git 提交身份

- 本仓用 `git config --local` 固定提交身份为 `gh` 当前登录账号；账号未公开邮箱时使用 GitHub 的 `noreply` 地址，不使用全局私人邮箱。新克隆或切换 GitHub 账号后，在提交前核对本仓的 `user.name` 和 `user.email`。
