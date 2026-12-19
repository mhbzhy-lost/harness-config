---
name: writing-skills
description: Use when creating new skills, editing existing skills, or verifying skills work before deployment
---

# Writing Skills

<!-- Adapted from superpowers v7.0.2 (obra/superpowers, MIT). Self-contained rewrite: no dependencies on other superpowers skills. -->

## Overview

**Writing skills IS TDD applied to process documentation:** write test cases (pressure scenarios with subagents), watch them fail (baseline), write the skill, watch tests pass (agents comply), refactor (close loopholes).

**Core principle:** If you didn't watch an agent fail without the skill, you don't know if the skill teaches the right thing.

## The Iron Law (Same as TDD)

```
NO SKILL WITHOUT A FAILING TEST FIRST
```

This applies to NEW skills AND EDITS to existing skills.

Write skill before testing? Delete it. Start over.
Edit skill without testing? Same violation.

**No exceptions:**
- Not for "simple additions"
- Not for "just adding a section"
- Not for "documentation updates"
- Don't keep untested changes as "reference"
- Don't "adapt" while running tests
- Delete means delete

**Why this matters:** A skill written before its baseline test encodes what you ASSUME agents get wrong, not what they actually get wrong. Watching the failure first is the only way to know the skill teaches the right thing — the same reason TDD forbids code before tests.

## TDD Mapping for Skills

| TDD Concept | Skill Creation |
|-------------|----------------|
| **Test case** | Pressure scenario with subagent |
| **Production code** | Skill document (SKILL.md) |
| **Test fails (RED)** | Agent violates rule without skill (baseline) |
| **Test passes (GREEN)** | Agent complies with skill present |
| **Refactor** | Close loopholes while maintaining compliance |
| **Write test first** | Run baseline scenario BEFORE writing skill |
| **Watch it fail** | Document exact rationalizations agent uses |
| **Minimal code** | Write skill addressing those specific violations |
| **Watch it pass** | Verify agent now complies |
| **Refactor cycle** | Find new rationalizations → plug → re-verify |

## RED-GREEN-REFACTOR for Skills

1. **RED — baseline:** run the pressure scenario WITHOUT the skill; document choices and verbatim rationalizations. Test design per skill type and wording micro-tests: [references/testing-and-checklist.md](references/testing-and-checklist.md).
2. **GREEN — minimal skill:** address those specific rationalizations, nothing for hypothetical cases; re-run WITH the skill.
3. **REFACTOR — close loopholes:** new rationalization → explicit counter → re-test until bulletproof. Discipline failures: read [references/bulletproofing.md](references/bulletproofing.md) first.

## Match the Form to the Failure

Classify the baseline failure first — the form that bulletproofs one type backfires on another.

| Baseline failure | Right form | Wrong form |
|---|---|---|
| Skips/violates a rule under pressure (knows better, does it anyway) | Prohibition + rationalization table + red flags (see references/bulletproofing.md) | Soft guidance ("prefer...", "consider...") |
| Complies, but output has the wrong shape (bloated prompt, buried verdict, restated spec) | Positive recipe or contract: state what the output IS — its parts, in order | Prohibition list ("don't restate", "never narrate") |
| Omits a required element from something they already produce | Structural: REQUIRED field or slot in the template they fill in | Prose reminders near the template |
| Behavior should depend on a condition | Conditional keyed to an observable predicate ("if the brief exists, reference it") | Unconditional rule + exemption clauses |

**Why prohibitions backfire on shaping problems:** under a competing incentive agents negotiate with "don't X"; in head-to-head wording tests the prohibition arm produced clearly more unwanted content than the recipe arm — micro-test your own case, but never default to a prohibition.

**Rules:** **No nuance clauses** ("don't X unless it matters" reopens the negotiation; express a real exception as its own conditional). **Exemption clauses don't scope** (a carve-out still suppresses what it carves out; restructure so the rule can't reach it).

## STOP: Before Moving to Next Skill

**After writing ANY skill, you MUST STOP and complete the deployment process.** Do NOT batch multiple skills without testing each, move on before the current one is verified, or skip testing because "batching is efficient" — deploying untested skills = deploying untested code. **The deployment checklist is MANDATORY for EACH skill** (a todo per item): [references/testing-and-checklist.md](references/testing-and-checklist.md).

## References

| When | Read |
| --- | --- |
| Anthropic best practices | [anthropic-best-practices.md](references/anthropic-best-practices.md) |
| Frontmatter, naming, size | [discovery.md](references/discovery.md) |
| Flowcharts | [flowcharts.md](references/flowcharts.md) |
| Skill types, layout, examples | [structure-and-examples.md](references/structure-and-examples.md) |
| Test design, micro-tests, checklist | [testing-and-checklist.md](references/testing-and-checklist.md) |
| Full testing methodology | [testing-skills-with-subagents.md](references/testing-skills-with-subagents.md) |
| Loopholes, red flags | [bulletproofing.md](references/bulletproofing.md) |
| Persuasion principles | [persuasion-principles.md](references/persuasion-principles.md) |
| CLAUDE.md docs testing | [CLAUDE_MD_TESTING.md](references/CLAUDE_MD_TESTING.md) |
