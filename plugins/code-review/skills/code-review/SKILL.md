---
name: code-review
description: 跨仓通用代码审查与全量模块审计（AST 短窗口切片、确定性审查台账、三透镜对抗验证）。Use when the user asks for a code review, diff/MR review, full-module audit, blast-radius analysis or a review report. 触发词：代码审查、审一下、review、审计、影响面、审查报告。当前为骨架占位，完整编排流程与工具接线在后续任务补齐。
---

# 代码审查（骨架占位）

> 本文件为 Task 1 最小合法占位，仅保证插件发现校验通过；四阶段编排（Inventory → Recall-first 线索深挖 → 三透镜验证 → 覆盖率收口）在 Task 6 补齐，MCP 工具在 Task 7 接线。

## 环境准备

- 需要 Node.js >= 22.18.0（type stripping 下限）。
- 首次使用前安装锁定的 AST 运行时：`bash <plugin_root>/scripts/setup.sh`（幂等，`--force` 可强制重装）。
- MCP server：`code-review`（`node ./src/server.ts`，stdio），规划工具：`code_review_inventory` / `code_review_slice` / `code_review_blast_radius` / `code_review_ledger`。
