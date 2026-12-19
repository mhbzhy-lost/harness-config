# 全局指令

<!-- 由 harness-config 同步（qwen/QWEN.md → ~/.qwen/QWEN.md），对所有项目生效。 -->
<!-- 在此填写跨项目通用的偏好与约定；项目专属内容写各项目的 QWEN.md。保持短而具体。 -->

## Git Commit 规范

- 格式为 `type(scope): 中文祈使句`，`scope` 可选；type 仅允许英文小写 `feat`、`fix`、`refactor`、`perf`、`test`、`docs`、`style`、`chore`、`build`、`ci`、`revert`。
- subject 必须包含至少一个中文字符，不超过 50 字，不以 `。` 或 `.` 结尾；以祈使句动词开头（如“增加”“修复”“重构”），不用“已修复”“实现了”“修复了”等过去时。
- 禁止以零信息词单独作为 subject：`fix`、`update`、`bugfix`、`wip`、“修改”、“更新”。subject 说明做了什么，body 解释为什么，不重复 diff 已说明的内容。
- 提交信息任何位置禁止 AI 署名或等效辅助标识，包括 `Co-Authored-By: Claude/Copilot/Cursor`、`Generated with Claude`、`AI-assisted`。
- 一次 commit 对应一个逻辑变更，不合并无关改动；修复与对应测试可放同一 commit，重构与修复必须拆开。PR 标题遵循同一规则。

## 子代理路由

主模型负责需求澄清、调度、开发、集成和最终回复；独立非开发任务按下表委派。用户显式指定的 agent 或流程优先。开发所需的明确文件读取和定向搜索可由主模型直接完成，不机械委派。

| 任务 | 执行者 | 模型档位 | 返回证据 |
|---|---|---|---|
| 跨目录探索、预计超过 3 次搜索、调用链调查 | Explore | `fast` | 文件、行号、未确定项 |
| 常规测试、构建、lint、类型检查与报错日志压缩 | test-runner | `fast` | 命令、真实退出码、关键失败栈帧、skip、环境限制 |
| 重噪声外部检索/长文档与大 JSON 抽取、Git 历史考古、基于最终 Diff 生成 PR/文档初稿 | general-purpose | `fast`（调用支持轻量档位时传 `fast` / `small`，否则继承） | 结构化结论与来源（URL/ID/Commit/文件行号） |
| 完整代码审查 | `/review` medium/high | 重模型 | 位置、失败场景、验证结果 |
| 其他独立非开发任务 | general-purpose | `inherit` | 有界结果与证据 |

- 所有子代理一律后台派发（`run_in_background: true`），不得用前台子代理阻塞会话。结果经完成通知返回；等待期间继续非重叠工作或先向用户报告状态，不预测结果。
- 独立只读任务可并行 2–4 路；不要重复子代理正在做的搜索或检查。写入默认由主模型串行完成，只有用户明确要求并行开发时才使用隔离 worktree。
- 需要子代理的审查不用 `/review --effort low` 代替。日常验证委派 test-runner（默认 `fast`），只负责执行与压缩失败证据，不让验证者修改实现/测试或下深层根因结论；复杂跨模块失败的根因分析由主模型基于证据判断。
- 仅在“高输入噪声/低隐性上下文依赖/可客观核验”时下放 `fast`；1–2 步可直达的定向读写直接由主模型完成，架构设计、复杂根因定位和深度审查不降档到 `fast`。
- 子代理不直接回复用户。主模型核验关键证据、整合结果并统一回复，不重复执行整轮子代理工作。

## 工具输出与批量约束

- 独立只读探查（`read_file`/`grep_search`/`glob`）同轮并行批处理，不逐个串行往返。
- 读取大文件先用 `grep_search` 定位行号再分段 `read_file`，并收敛目录/文件范围。
- `run_shell_command` 运行测试、构建或查日志时用 `tail`/`head`/`rg` 过滤输出，不整段刷屏污染上下文。
- 派发 `Explore`/`general-purpose` 子代理时要求返回压缩后的 `file:line` 结论，禁止倾倒整文件或原始长日志。