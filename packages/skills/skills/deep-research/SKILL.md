---
name: deep-research
description: Conduct read-only, evidence-backed technical research across a codebase, external primary sources, or both—optionally fanning out independent axes to parallel subagents, then synthesizing verified findings. Use for multi-subsystem codebase investigations, architecture or library comparisons, upstream release or API audits, or complex root-cause analysis; do not invoke for single-file reads, simple symbol lookups, or direct coding tasks.
---

# Deep Research

Answer complex technical questions with concise, evidence-backed
synthesis—read-only and directly in conversation unless asked to write a file.

## Workflow

1. **Orient and scope:** Inspect user-named files and relevant code entry points
   first; never ask what the codebase already answers. If genuine ambiguity
   would change the investigation direction and `ask` is active, clarify upfront
   via `ask`. When the user proposes a solution, investigate the underlying
   problem, constraints, and alternatives independently before evaluating the
   proposal.
2. **Gather primary evidence:** Keep narrow or sequential lookups inline. When
   `subagent` is active, fan out parallel read-only `subagent` tasks
   (`subagent_wait` / `subagent_cancel`) only when the question splits into
   independent axes whose retrieval noise would clutter the main context, giving
   each child non-overlapping questions and a bounded scope (return verified
   findings plus `UNVERIFIED:` gaps rather than looping). Use active
   `web_search` to find primary sources and active `web_fetch` to verify known
   URLs—preferring official specs, source repositories, and release notes over
   secondary summaries.
3. **Verify and synthesize:** Live code and tests outrank comments and docs.
   Spot-check load-bearing claims and resolve contradictions against primary
   sources yourself. Lead with the direct answer or recommendation, cite
   `file:line` or exact URL + version/date, state what was searched for negative
   findings ("not found" or "unsupported"), group unconfirmed items under
   `UNVERIFIED:`, and stress-test recommendations against concrete trade-offs
   and failure modes.
