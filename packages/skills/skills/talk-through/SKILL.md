---
name: talk-through
description: Clarify and settle consequential design details with the user before implementation—inspecting code first, surfacing only meaningful unsettled trade-offs, confirming until no objections remain, and delivering a concise settled brief without modifying files.
disable-model-invocation: true
---

# Talk Through

Align on consequential design decisions before implementation—strictly read-only
(no code edits, plan files, or Git changes), grounded in source facts, ending
with a concise settled brief in conversation.

## Workflow

1. **Ground in source first:** Inspect relevant code, types, and tests before
   asking anything; never ask what the codebase or primary docs already settle
   (use read-only `subagent` or `web_search` / `web_fetch` only when broad
   lookups would add noise). Push back with `file:line` or contract evidence
   when a premise conflicts with existing code or adds unnecessary abstraction
   or configuration.
2. **Surface only consequential forks:** Filter strictly for unsettled choices
   that change observable behavior, public contracts,
   failure/timeout/cancellation semantics, state or lifecycle boundaries, or
   explicit non-goals. Skip routine implementation mechanics and naming.
3. **Converge and brief:** Resolve open trade-offs in focused rounds with `ask`
   (stop immediately without a brief if the user cancels or pauses). Check each
   answer against existing code for new tensions until no contested points
   remain, then present the settled brief—covering agreed behavior and edge
   cases, affected scope, explicit non-goals, and verification criteria—and stop
   without a redundant confirmation prompt.
