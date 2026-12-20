---
name: design-review
description: Review and settle consequential design decisions with the user before implementation—inspecting code first, challenging weak premises, surfacing only meaningful unsettled trade-offs, and delivering a concise settled brief without modifying files.
disable-model-invocation: true
---

# Design Review

Review and settle consequential design decisions before implementation—strictly read-only
(no code edits, plan files, or Git changes), grounded in source facts, ending
with a concise settled brief in conversation.

## Principles

- **Ground in source and challenge weak premises:** Inspect relevant code,
  types, and tests before asking anything. Use read-only `subagent`
  investigations or available web tools for broader context. Never ask what
  the codebase or primary docs already settle. When a premise conflicts with
  existing code or introduces unnecessary state, abstraction, or configuration
  switches, push back with `file:line` or contract evidence and propose a
  simpler alternative.
- **Surface only consequential forks:** Filter strictly for unsettled choices
  that change observable behavior, public contracts,
  failure/timeout/cancellation semantics, state or lifecycle ownership, or
  explicit non-goals. Skip routine implementation mechanics and naming.
- **Converge iteratively, hand off cleanly:** Resolve open trade-offs in
  focused rounds with `ask`, checking each answer against existing code for
  newly exposed tensions (if the user cancels or pauses, stop immediately
  without producing a brief). Once no contested points remain, present the
  settled brief—agreed behavior and edge cases, affected scope, explicit
  non-goals, and verification criteria—and stop without a redundant
  confirmation question.
