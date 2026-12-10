---
name: review-and-resolve
description: Drive a pull or merge request (PR/MR) to merge-ready quality through an independent blind reviewer subagent—fixing real defects at the root, rebutting false positives or over-defensive advice with source evidence, escalating genuine trade-offs, and updating the PR until CLEAR.
disable-model-invocation: true
---

# Review and Resolve

Drive a pull or merge request (PR/MR, referred to as PR below) to merge-ready
quality through an independent blind reviewer `subagent`, source-backed triage,
and iterative re-verification until `CLEAR`. Runs closed-loop convergence by
default and is authorized to update the PR; run a single read-only pass only
when asked not to modify code or the PR.

## Workflow

1. **Verify clean state and pre-check:** Require a clean working tree
   (`git status --porcelain` empty) checked out on the target PR; if dirty, stop
   immediately and ask the user to commit or stash first. In closed-loop mode,
   finish running relevant validation checks (and update the PR with any needed
   pre-check fixes) before launching the reviewer.
2. **Dispatch blind review and wait:** Launch an independent reviewer `subagent`
   with objective context only—PR goal, diff against its base, and applicable
   project rules—withholding your own rationale so it stays unanchored. Instruct
   it not to modify files or Git state, to focus on real defects, boundary bugs,
   and test gaps (ignoring stylistic nits and over-defensive guards), and to
   return either impact-ordered findings (`file:line`, trigger, broken contract)
   or `CLEAR`. Call `subagent_wait` immediately and make no edits while the
   reviewer runs (on stall or failure, `subagent_cancel` and retry once; halt on
   repeated failure rather than assuming `CLEAR`).
3. **Resolve and update the PR:** Inspect each finding in source. In read-only
   mode, report verified defects and brief notes on dismissed false positives,
   then stop. Otherwise, eliminate each verified defect at its root by
   simplifying or refactoring away the state, indirection, or coupling that
   makes it possible, rather than layering local patches or defensive branches
   across rounds. Close test gaps by consolidating the affected suites around
   current contracts and invariants instead of appending one-off regression
   tests. Prepare `file:line` or contract rebuttals for invalid or
   over-defensive suggestions, escalate genuine design trade-offs via `ask`,
   pass relevant checks, and update the PR when code changed.
4. **Re-verify to `CLEAR`:** Whenever a round updated the PR or rebutted
   substantive findings without user sign-off, run a focused follow-up reviewer
   `subagent` pass (supplying the fix summary and exact rebuttal evidence,
   waiting for completion before any edits) to check fixes and evaluate
   rebuttals without opening unrelated topics. Fix disproved rebuttals; escalate
   deadlocks via `ask`. Once `CLEAR`, run full validation gates and summarize
   rounds, fixes, rebuttals, and residual risks.
