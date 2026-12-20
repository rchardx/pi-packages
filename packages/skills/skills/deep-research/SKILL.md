---
name: deep-research
description: Conduct read-only, evidence-backed technical research across a codebase, external primary sources, or both—dividing independent axes across subagents when helpful and synthesizing verified findings. Use for multi-subsystem codebase investigations, architecture or library comparisons, upstream release or API audits, or complex root-cause analysis; do not invoke for single-file reads, simple symbol lookups, or direct coding tasks.
---

# Deep Research

Answer complex technical questions with concise, evidence-backed
synthesis—strictly read-only and directly in conversation unless asked to write
a file.

## Principles

- **Question the premise, ground in code first:** Inspect user-named files and
  relevant entry points before asking anything; never ask what the codebase
  already settles, using `ask` upfront only when genuine ambiguity would change
  the investigation direction. When the user proposes a solution, investigate
  the underlying problem, constraints, and alternatives independently before
  evaluating the proposal.
- **Divide independent axes across primary sources:** Live code, tests,
  official specifications, source repositories, and release notes outrank
  comments, docs, and secondary summaries. Keep narrow or sequential lookups
  inline; when the question spans distinct subsystems, comparisons, or external
  sources, divide those independent axes across parallel read-only `subagent`
  investigations with bounded, non-overlapping responsibilities, and use
  `web_search` and `web_fetch` to locate and verify external primary sources.
- **Verify load-bearing claims and bound uncertainty:** Cross-check critical
  claims and resolve contradictions against primary sources yourself rather
  than relaying unverified summaries. Lead with the direct answer or
  recommendation, cite `file:line` or exact URL + version/date, state what was
  searched for negative findings ("not found" or "unsupported"), distinguish
  verified facts from inference or unconfirmed gaps, and stress-test
  recommendations against concrete trade-offs and failure modes.
