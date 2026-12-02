---
name: pi-worker-monitor
description: Open the Pi Worker real-time monitor side pane for the current conversation.
---

# 打开 Pi Worker 监控侧面板

立即无参调用 `pi_worker_monitor`（即 `mcp_pi-worker_pi-worker_pi_worker_monitor({})`）以打开或刷新当前会话的 Pi Worker 监控侧面板。

- `PreToolUse` Hook 会自动补全当前会话的 `parentSessionId`、`parentSessionTitle` 与 `cwd`，无需额外查询或手动拼接参数。
- 不要执行任何其他工具调用或代码操作；调用完成后简洁告知用户已打开面板即可。
