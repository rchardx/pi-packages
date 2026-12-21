---
name: review-and-resolve
description: Review a pull or merge request for merge blockers only. Run independent blind reviews, verify blockers against source, and simplify the design to resolve their root causes until no verified blockers remain.
disable-model-invocation: true
---

# Review and Resolve

Drive a pull or merge request (PR below) to merge readiness. By default,
validate changes, modify code, and update the PR. If asked not to change code
or the PR, run one read-only review and triage pass instead.

## Principles

### Review for blockers, not improvements

The reviewer asks of each finding: **Would I block this PR on this issue
alone?** Report only defects that meet that bar. Give `file:line`, a concrete
trigger, the contract or mandatory requirement violated, and the resulting
impact. Order blockers by impact. Omit cleanup, refactoring opportunities,
speculative risks, and optional hardening. If none qualify, return `CLEAR`
without suggestions.

### Resolve by simplifying the design

As the main agent, group verified blockers by root cause. Trace ownership,
data flow, and invariants across affected paths. Prefer making invalid states
impossible by removing redundant state, split authority, or indirection over
adding guards, fallbacks, or special cases. Trust documented internal contracts;
validate at actual trust boundaries. Preserve correctness under concurrency
and cancellation, and respect resource limits.

Choose the simplest design that makes the required behavior clear over time,
not necessarily the smallest diff. Replace earlier fixes when warranted, but
avoid unrelated refactoring and abstractions for hypothetical needs.

### Treat tests as executable specifications

Would you write this case if designing the suite from scratch for today's
contract? Organize tests around observable behavior and invariants, not
implementation details or bug history. Review the affected suite as a whole:
reuse, rewrite, consolidate, or remove cases so each specifies something
distinct. Add a regression case only for a real coverage gap, never merely
because a finding was reported. Do not retest host or dependency guarantees.

## Workflow

1. **Verify prerequisites.** Require the target PR checked out and a clean tree
   (`git status --porcelain` empty). If dirty, stop and ask the user to
   commit or stash first.
2. **Run a fresh blind review.** Each round, launch a new read-only `subagent`
   (`reviewer` role when configured). Give it only the PR goal, current full
   diff against the base, applicable project rules, and the blocker standard
   above. Withhold round history, prior findings, fixes, rebuttals, and your
   rationale. Ask it to judge live source and contracts, not PR threads or
   commit history. Wait with `subagent_wait` without edits or mutating commands.
   On stall or failure, cancel with `subagent_cancel` and retry once; stop on
   repeated failure.
3. **Triage independently.** Verify both the defect and its blocking impact
   against live source and contracts. Dismiss false positives with `file:line`
   evidence. Drop valid but nonblocking observations without fixes, follow-up
   suggestions, or another review. Use `ask` for genuine trade-offs, ambiguous
   requirements, or recurring disputes. In read-only mode, report verified
   blockers and briefly explain dismissed false positives, then stop.
4. **Resolve and repeat.** Fix verified blockers using the design and test
   principles above. After any changes, pass relevant checks, update the PR,
   and return to step 2 for a full review of the new state.
5. **Finish** when the current PR has no verified blockers and all findings
   are accounted for. Pass full validation gates and summarize root-cause
   changes, dismissed false positives, and residual risks. Distinguish a
   reviewer `CLEAR` from closure by main-agent triage.
