---
name: review-and-resolve
description: Drive a pull or merge request (PR/MR) to merge-ready quality through fresh independent blind reviewer subagents—eliminating root causes through simplification, keeping test suites coherent, dismissing false positives or speculative defenses with source evidence, escalating genuine trade-offs, and updating the PR until no verified defects remain.
disable-model-invocation: true
---

# Review and Resolve

Drive a pull or merge request (PR/MR, referred to as PR below) to merge-ready
quality through fresh, independent blind `subagent` reviews and root-cause
resolution. Runs closed-loop by default with authority to validate, modify
code, and update the PR; run a single read-only review and triage pass only
when asked not to change code or the PR. Require a clean working tree
(`git status --porcelain` empty) checked out on the target PR before
starting—if dirty, stop immediately and ask the user to commit or stash first.

## Principles

- **Fresh blind review every round:** Every review pass—initial and post-fix
  alike—launches a new read-only reviewer `subagent` (using the `reviewer` role
  when configured) with objective context only: PR goal, current full diff
  against its base, applicable project rules, and the root-cause simplification
  and test-coherence standards below. Withhold prior findings, fix summaries,
  rebuttals, round history, and your own rationale, and ask the reviewer to
  judge the live code and contracts directly rather than anchoring on PR
  threads or commit history. Each reviewer answers anew whether the current PR
  is merge-ready, returning either concrete impact-ordered findings
  (`file:line`, trigger, broken contract or concrete maintenance hazard—no
  stylistic nits or speculative preferences) or `CLEAR`. Wait for completion
  (`subagent_wait`) without concurrent edits or mutating commands; on stall or
  failure, cancel (`subagent_cancel`) and retry once, halting on repeated
  failure rather than assuming `CLEAR`.
- **Think globally, simplify at the root:** Evaluate both findings and fixes
  across the affected design—ownership boundaries, data flow, state invariants,
  and neighboring paths—while keeping changes deliberately scoped to the PR's
  problem rather than unrelated churn. Synthesize verified findings by shared
  root cause instead of patching item-by-item, and freely replace or delete an
  earlier round's fix when a cleaner design supersedes it. Eliminate defects by
  removing the redundant state, cache, indirection, fallback, or split
  authority that makes failure possible rather than layering local guards or
  special-case branches. Optimize for long-term maintainability and cognitive
  clarity over minimal diff size, and trust documented internal contracts
  instead of adding speculative defenses—never cutting real correctness,
  concurrency, cancellation, resource, or external-boundary guarantees.
- **Keep test suites coherent:** Treat tests as an executable specification of
  current contracts and invariants, not an append-only history of past fixes.
  Refactor, consolidate, update, or prune affected suites as a whole, adding
  cases only for genuine behavioral gaps and avoiding mechanical
  one-test-per-finding additions or re-testing host and dependency guarantees.
- **Source-backed triage and honest convergence:** You hold cross-round memory
  and design accountability; verify every reviewer claim against live source
  rather than treating findings as orders. In read-only mode, report verified
  issues and brief notes on dismissed false positives, then stop. Otherwise,
  whenever code changes, pass relevant checks, update the PR, and run a fresh
  full blind review on the updated state. Escalate genuine design trade-offs,
  ambiguous requirements, or recurring contested calls via `ask`. Converge once
  no verified defects remain—either a fresh blind review of the current PR
  returns `CLEAR`, or any remaining findings are conclusively disproved by
  `file:line` and contract evidence (never add defensive clutter just to
  appease a repeated false positive, and distinguish rebuttal-closed
  convergence from reviewer `CLEAR`)—then pass full validation gates and
  summarize root-cause changes, dismissed findings, and residual risks.
