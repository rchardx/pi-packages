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
  relevant entry points first. Never ask what the codebase already settles.
  If a remaining ambiguity would change the investigation, use `ask` when
  available or state your assumptions when working non-interactively.
  When the user proposes a solution, investigate the underlying problem,
  constraints, and alternatives independently before evaluating the proposal.
- **Parallelize independent questions:** Investigate inline by
  default. When `subagent` is active, delegate independent questions about
  distinct subsystems, alternatives, or sources in parallel. Give each
  read-only investigation a bounded, non-overlapping scope.
- **Prefer primary evidence:** Trust live code and tests over comments and
  docs. For external claims, use available web tools (`web_search` for
  discovery, `web_fetch` for known URLs) to check official specifications,
  source repositories, and release notes rather than relying on summaries.
- **Verify load-bearing claims and bound uncertainty:** Cross-check critical
  claims and resolve contradictions against primary sources yourself rather
  than relaying unverified summaries. Lead with the direct answer or
  recommendation, cite `file:line` or exact URL + version/date, state what was
  searched for negative findings ("not found" or "unsupported"), distinguish
  verified facts from inference or unconfirmed gaps, and stress-test
  recommendations against concrete trade-offs and failure modes.
