---
name: writing-plans
description: Use when you have a spec or requirements for a multi-step task, before touching code
---

# Writing Plans

<!-- Adapted from superpowers v7.0.2 (obra/superpowers, MIT). Self-contained rewrite: execution protocols inlined, no dependencies on other superpowers skills. -->

## Overview

Write plans for an engineer who has not seen this codebase or spec: pin what they cannot know — files, names, signatures, spec values, the test that proves each task — and assume idiomatic code elsewhere. Bite-sized tasks. DRY. YAGNI. TDD. Frequent commits.

**Announce at start:** "I'm using the writing-plans skill to create the implementation plan." **Save plans to:** `docs/plans/YYYY-MM-DD-<feature-name>.md` (user preferences override).

## Write the Plan

Read [references/plan-template.md](references/plan-template.md) first — plan header, task structure, worked example. Rules:

- **Scope:** independent subsystems → one plan per subsystem, each producing working, testable software alone.
- **Header (mandatory):** Goal / Architecture / Tech Stack / Spec path, plus **Global Constraints** (spec-wide requirements, exact values verbatim, implicit in every task) and **Review Focus** (the five uncovered input classes most likely to bite, each with a test pinned to the owning task).
- **File structure first:** decide which files change and each one's responsibility before tasks; files that change together live together; follow existing patterns.
- **Task right-sizing:** smallest unit with its own test cycle and a fresh reviewer's gate; fold setup, config and docs into the task that needs them; split only where a reviewer could reject one but approve its neighbor.
- **Steps:** one action with a checkable result — failing test → run, see it fail → implement minimally → run, see it pass → commit; done when the implementer can write exactly one reasonable thing from it ("TBD"-style lines are gaps; a plan longer than the code it describes is a transcript).

**Self-Review** against the spec yourself (not a subagent) — spec coverage, step scan, type consistency, Review Focus, proportion: [references/self-review.md](references/self-review.md). Fix inline; add a task for any gap.

## Independent Plan Review (Stage ①)

After Self-Review, before Execution Handoff, always run one fresh-context, read-only independent review of plan and spec — unprompted, before asking for an execution method — via a fresh read-only reviewer (`pi-worker` `tier: "heavy"` + `readOnly: true`, or a fresh `review-agent` / `general-purpose`); it does not replace the final review. Give the reviewer both document paths and confirmed decisions; findings must cite file:line and a concrete failure scenario; the reviewer does not edit files. Apply Critical/Suggestion findings (or record why deferred) and record the reviewer and unresolved findings with the plan; no reviewer available → disclose that, never call the plan reviewed.

## Execution Handoff (Stage ②)

Link the plan for your human partner and **ask explicitly via the host's ask tool (`ask_question` / `ask_user_question`) — never default the choice.**

**When no execution method has been supplied:**

**"Plan complete and saved to `docs/plans/<filename>.md`. Please review the plan. Which execution approach would you prefer? Please choose both Executor and Mode:**

1. **Executor:**
   - **`pi-worker`** *(when available)* — delegate to isolated `pi-worker` session(s) (`tier: "default"` or requested, read-write); I rule, orchestrate and accept.
   - **`Native`** — execute in this harness: Serial (I implement every task here) or Parallel (fresh native subagents in isolated workspaces per task group).
2. **Mode:**
   - **`Serial`** — strictly in order in one branch/worktree, each task's tests passing before the next; default when tasks share files or interfaces.
   - **`Parallel`** *(only with independent task groups with disjoint file ownership)* — concurrent isolated `git worktree`s, verify each branch, merge sequentially, run the full suite, clean up.

**For this plan I recommend `<Executor> + <Mode>`, because `<one sentence: task dependencies, file-ownership disjointness, task count, risk>`. Does the plan capture what you want, and which Executor + Mode should we use?"**

**When an execution method has already been supplied:**

**"Plan complete and saved to `docs/plans/<filename>.md`. Please review the plan. Does it capture what you want?"**

## Execution Protocol (common to all approaches)

Full protocol and per-approach details (`pi-worker` / `Native` × Serial / Parallel) — read before dispatching or implementing: [references/execution-handoff.md](references/execution-handoff.md). Core rules:

- Isolated worktree (created before execution) or feature branch; never main/master without consent. The spec is authority.
- Git-ignored ledger: `Task <N>: complete (commits <base7>..<head7>)` per task, `Ruling: <decision> — <why> — <cost if wrong>` per deviation; after compaction trust the ledger and `git log`, not memory.
- Continuous execution — stop only for irreversible/destructive or security-sensitive actions, side effects outside the workspace (merge, push, publish), or a hopelessly broken plan; TDD per step.
- **Final review (Stage ③)** after all tasks (and parallel merges): one fresh-context whole-branch review (e.g. `pi-worker` `tier: "heavy"` + `readOnly: true`) covering Review Focus; Critical/Important → ONE fix pass (each fix RED→GREEN + green full suite); Minor → deferred list.
