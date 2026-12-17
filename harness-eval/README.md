# harness-eval — 六大 Harness 只读评测套件

`harness-eval/` 是 harness-config 的**私有**评测套件：用零外部依赖的 Node.js ESM 脚本（Node >= 22，无 `package.json` / `node_modules`）确定性审计 AGY、Pi / pi-worker、Qwen Code、Claude Code、Codex、OpenCode 六大 Harness 的配置与轨迹，回答"这套 Harness 在上下文、Token 与注意力上花得值不值"。

- 设计规格：`docs/plans/2026-12-17-harness-evaluator-spec.md`；实施计划：`docs/plans/2026-12-17-harness-evaluator-plan.md`
- 核心原则：**代码算指标 + LLM 做归因**——所有数值由脚本确定性计算，模型只负责解读；禁止拍脑袋打分，禁止伪造不可观测的反事实量
- 上游灵感：`MiniMax-AI/minimax-code`（v0.8.5，commit `787f87a`，MIT License；arXiv:2612.13801 技术报告及 `prefix-comparator.ts` / `request-fingerprint.ts` 移植算法）

## 目录结构

```
harness-eval/
├── README.md                            # 本文件
├── guides/                              # 五维评测规程（无 frontmatter，不是技能）
│   ├── prefix-cache-audit.md            # 维度 1：前缀缓存与动态注入税
│   ├── leverage-roi-audit.md            # 维度 2：杠杆 ROI 与复用率
│   ├── trajectory-efficiency-audit.md   # 维度 3：轨迹效率
│   ├── attention-routing-audit.md       # 维度 4：注意力路由与折算税
│   └── change-gate-eval.md              # 维度 5：变更门禁
└── scripts/
    ├── prefix-cache-audit.mjs
    ├── leverage-roi-audit.mjs
    ├── trajectory-efficiency-audit.mjs
    ├── attention-routing-audit.mjs
    ├── change-gate-eval.mjs
    └── lib/
        ├── ir.mjs                       # 统一配置/轨迹 IR：Token 估算、redactDeep / assertNoSecrets、只读 SQLite、--home 封闭
        └── adapters/                    # agy / pi / qwen / claude / codex / opencode
```

规程与脚本按同名基线一一对应：`guides/<dim>.md` 说明如何解读 `scripts/<dim>.mjs` 的输出（指标解读表、反事实诚实边界与各 Harness 配置整改建议）。

## 使用方式

脚本只读、离线、零依赖，统一支持 `--harness <agy|pi|qwen|claude|codex|opencode|all>`、`--home <dir>`、`--days <N>`（默认 30）、`--max-sessions <N>`（默认 200）、`--json`（默认）/ `--markdown`，输出前统一经过 `redactDeep` 脱敏：

```bash
EVAL_ROOT="${HARNESS_CONFIG_ROOT:-$HOME/harness-config}/harness-eval"
node "$EVAL_ROOT/scripts/prefix-cache-audit.mjs" --json --harness all --days 30 --max-sessions 200
```

| 脚本 | 回答的问题 |
|---|---|
| `prefix-cache-audit.mjs` | 系统提示词里有多少静态前缀税、哪些动态注入（日期/时间/git 输出）在破坏缓存；配 `--payloads <jsonl>` 可逐 Call 比对前缀漂移并估算未命中加权损失 Δτ |
| `leverage-roi-audit.mjs` | MCP 工具、skills、rules 等杠杆的引入成本是多少、实际复用率与 ROI 如何，哪些是"死重" |
| `trajectory-efficiency-audit.mjs` | 会话轨迹的 Token / 轮次 / 时延效率如何，缓存命中与上下文折算是否合理 |
| `attention-routing-audit.mjs` | 请求间的注意力在多大比例上被路由/折算规则吞掉，注意力税有多重 |
| `change-gate-eval.mjs` | 一次配置变更是否该放行：对比变更前后快照并给出门禁判定与韧性清单 |

`--home <dir>` 会以该目录为唯一根，忽略 `CODEX_HOME`、`CLAUDE_CONFIG_DIR`、`XDG_CONFIG_HOME`、`XDG_DATA_HOME`、`PI_CODING_AGENT_DIR`，便于离线测试与指定目录审计。

## 如何调用评测角色

**不要**把本目录注册为技能。三端各有一条只读 subagent 角色 `harness-evaluator`，仅在你明确要求评测 / 诊断 Harness 时触发，日常只占一条 ≤ 300 字符的 description：

| 运行时 | 角色源文件 | 同步脚本 | 落点 |
|---|---|---|---|
| AGY | `agy/agents/harness-evaluator.md` | `init-agy.sh` | `~/.gemini/config/agents/`（`AGY_AGENTS_DIR` 可覆盖） |
| Qwen Code | `qwen/agents/harness-evaluator.md` | `init-qwen.sh` | `~/.qwen/agents/`（`QWEN_AGENTS_DIR` 可覆盖） |
| Pi | `pi/agents/harness-evaluator.md` | `init-pi.sh` | `~/.pi/agent/agents/`（`PI_AGENTS_DIR` 可覆盖） |

角色先在 shell 中解析 `EVAL_ROOT="${HARNESS_CONFIG_ROOT:-$HOME/harness-config}/harness-eval"` 并 `test -d` 校验，再按需读取 `guides/<dim>.md`、执行 `node "$EVAL_ROOT/scripts/<script>.mjs" --json ...`，最后输出固定 4 节报告：执行与数据可用性 / 确定性指标 / 归因与整改建议 / 边界与未决。角色不写入任何文件，整改建议由你自行决定是否实施。

## 隔离与安全约束

- **最小持有成本**：本目录严禁出现任何 `SKILL.md` 或 `skills/` 子目录，`guides/*.md` 不带 `name:` / `description:` frontmatter，因此五个维度的规程在三端全局技能目录中占用 0 Token。
- **不进全局技能登记**：不得向 `skills/`、`.agents/skills/`、`plugins/*/skills/`、`pi/settings.json`、`qwen/settings.json`、`~/.gemini/config/skills.json` 写入任何指向本目录的条目或软链（由 `tests/test_pi_sync.py`、`tests/test_agy_sync.py`、`tests/test_qwen_routing.py` 回归保障）。
- **只读访问**：SQLite 先把目标 `.db`（及 `-wal`）复制到 OS 临时目录再只读打开并在 `finally` 清理；Codex `.jsonl.zst` 经 `zstd -dc` 子进程读取，缺 `zstd` 或截断时降级记录 `warnings[]` 且退出码 0。
- **零密钥与私密正文泄露**：适配器不读取凭据文件与私密正文（`auth.json`、`.env`、`service.json`、`.ssh`、`credentials`、cookies、`~/.claude.json` 的 `projects.*.history`、`pi-worker/tasks/*.json` 的 `prompt`、Codex TOML 的 `env` / `http_headers`、OpenCode 的 `mcp.*.environment` 与 `provider.*.options.apiKey`）；`hooks[].command` 与 MCP 命令只输出可执行文件 basename + 参数个数；`--payloads` 只输出 RFC 6901 pointer、SHA-256 哈希与字节 / Token 长度。

## 测试

```bash
python3 -m unittest tests.test_pi_sync tests.test_agy_sync tests.test_qwen_routing   # 三端角色与结构隔离
node --test tests/test_harness_eval_*.mjs                                            # IR 与六大适配器
```
