---
name: clean-room-refactoring
description: Use when rewriting or replacing a heavily coupled legacy module, migrating across languages or architectures, or eliminating entrenched technical debt where reading old code would anchor or contaminate the new design
---

# Clean-Room Refactoring

## Overview

Clean-room refactoring replaces a legacy subsystem by separating **understanding what the old system does** from **designing and building the new system**, using a strict information barrier between two rooms.

**Core principle:** Its engineering purpose is breaking architectural inertia and cognitive anchoring — not merely legal IP hygiene. **Violating the letter of the isolation wall is violating the spirit of clean-room.**

## When to Use

Use when:
- A legacy module is entangled with global state, implicit side effects, or rigid abstractions that resist incremental refactoring.
- Rewriting across languages, runtimes, or architectural paradigms while preserving external behavior.
- You need a clean core free of historical workarounds and structural debt.

**When NOT to use:**
- Localized cleanup, renaming, or extracting helpers where the existing architecture is sound.
- Unstable features whose external behavior is still changing daily and has no baseline to preserve.
- Throwaway prototypes or one-off scripts.

## The Two-Room Model

```
Legacy System (Code + Runtime)
        │
        ▼
┌───────────────────────────────────────────┐
│ Room 1: Extraction Room (Allowed to Read) │
│ Reads legacy code, logs, and live traffic │
└───────────────────────────────────────────┘
        │  ONLY sanitized artifacts cross the wall
        ▼
═══ Isolation Wall (Spec Sanitization Gate) ═══
  • Black-box Behavioral Spec (What, not How)
  • Public Interface Contract & Non-Goals
  • Implementation-Agnostic Test Vectors
        │
        ▼
┌───────────────────────────────────────────┐
│ Room 2: Clean Room (Forbidden to Read Old)│
│ Fresh context / agent / engineer          │
│ Designs & implements strictly from spec   │
└───────────────────────────────────────────┘
        │
        ▼
Legacy Callers ──▶ Thin Compat Adapter ──▶ Clean Core
```

**Mandatory context isolation:** Room 1 and Room 2 MUST NOT share the same person or AI conversation context. Once a session has read legacy source code, it is permanently in Room 1 — switch to a fresh session/subagent with zero legacy exposure for Room 2.

## Room 1 Contract (Extraction Room)

Room 1 is the **only** side allowed to inspect legacy code, trace execution, or probe live behavior.

**REQUIRED outputs crossing the wall:**
1. **Observable Behavioral Spec:** public API signatures, input domains, outputs, error semantics, concurrency/idempotency guarantees, and explicit **observable** side effects.
2. **Explicit Non-Goals:** legacy bugs or accidental quirks intentionally NOT preserved (signed off by stakeholders).
3. **Black-Box Test Vectors:** executable input → expected output / observable effect cases derived from characterization tests and real traffic, runnable against both old and new implementations.

**Spec Sanitization Gate (must pass before handoff to Room 2):**
- Zero legacy source code snippets or pseudocode translations.
- Zero legacy internal class names, private helper names, internal state-machine enums, or control-flow instructions.
- Describe **external observable states and transitions**, never the legacy internal state machine's structure.

## Room 2 Contract (Clean Room)

Room 2 receives **only** the sanitized spec, interface contract, and black-box test vectors.

1. **Zero legacy reading:** Never open, grep, or "briefly peek at" legacy source files.
2. **Spec Gap Round-Trip (no guessing):** When the spec is ambiguous or missing an edge case (e.g., `ttl == 0` or empty input):
   - Do **NOT** peek at legacy code.
   - Do **NOT** invent a "conservative default" or ship with a `TODO` — guessing creates silent behavioral divergence from production.
   - **STOP** and send a concrete **Spec Gap Query** back to Room 1. Room 1 observes/extracts the real legacy behavior, updates the sanitized spec + test vectors, and returns them across the wall.
3. **Strict Adapter Boundary:** Keep the clean core 100% free of legacy singletons, global contexts, and old caller quirks. Isolate all backwards compatibility in a thin outer adapter/facade:
   `Legacy Callers → Thin Compat Adapter → Clean Core` (strictly one-way dependency).

## Equivalence Verification

Verify **external behavioral equivalence**, never structural similarity:
1. **Dual-run characterization vectors:** Run the exact same black-box test vector suite against both legacy and new implementations.
2. **Shadow / traffic replay diff:** Replay recorded production or staging request sequences against both implementations and diff outputs, error codes, and observable side effects.
3. **Progressive cutover:** Shadow traffic → canary callers via the compat adapter → migrate callers directly to the clean core → retire adapter and legacy code.

## Rationalization Table

| Excuse | Reality |
|--------|---------|
| "I'll just peek at the legacy file for 2 seconds to check one edge case, without copying code" | Reading legacy code irreversibly contaminates Room 2 context and anchors your design. File a Spec Gap Query back to Room 1. |
| "Deadline is tight; I'll pick a conservative default and leave a TODO" | Guessing breaks behavioral equivalence in production. A missing edge case is a spec bug — resolve it via Room 1, never by guessing. |
| "I'll ask the PM instead of checking the legacy system" | PMs rarely know 5-year-old edge-case semantics. Room 1's job is to extract ground-truth behavior from the legacy system into the spec. |
| "I'll include the legacy internal state machine table in the spec so nothing is missed" | Internal state enums and transitions are implementation details that force the clean room to replicate old structure. Specify only externally observable behavior. |
| "I just wrote the spec from the legacy code; I'll implement the new module right here while it's fresh" | Same context = no isolation wall. Hand off the sanitized spec to a fresh session/subagent that has never seen legacy code. |
| "Let the clean core read the legacy global singleton temporarily; we'll decouple later" | Once legacy coupling enters the clean core, the clean-room rewrite has failed. Put all legacy glue in an outer thin adapter. |

## Red Flags — STOP Immediately

- Opening any legacy source file while inside Room 2.
- Implementing an unspecified edge case by guessing a "safe default" and shipping.
- Copying legacy internal class names, private enums, or code snippets into the spec.
- Letting the same conversation/agent that read legacy code write clean-room core code.
- Importing a legacy global singleton or host context directly into the clean core.

**Any red flag means: STOP, restore the isolation boundary, and route the gap through Room 1.**
