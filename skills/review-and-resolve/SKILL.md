---
name: review-and-resolve
description: Use independent blind reviews to identify and resolve blockers in a pull or merge request.
disable-model-invocation: true
---

# Review and Resolve

## Principles

### Report only blockers

**Would you block this PR on this issue alone?** For each blocker, give
`file:line`, trigger, violated requirement, and impact. Rank by impact.
Omit cleanup, preferences, and speculative risks. If none qualify, return
`CLEAR` without suggestions.

### Fix root causes

Trace related blockers to shared causes across ownership, data flow, and
invariants. Favor long-term clarity over a small diff. Simplify when helpful;
avoid unrelated refactoring. Trust internal contracts,
validate at trust boundaries, and avoid speculative defenses. Preserve
concurrency, cancellation, and resource guarantees.

### Treat tests as executable specifications

Would you write this case for today's contract? Organize the affected suite
around behavior and invariants, not bug history. Consolidate redundant cases.
Add tests only for distinct coverage gaps, never one per finding by default.
Do not retest host or dependency guarantees.

## Workflow

1. Start on the target PR with a clean tree (`git status --porcelain` empty).
   If dirty, stop and ask the user to commit or stash.
2. Each round, launch a fresh read-only `subagent` (`reviewer` role if
   configured). Share only the PR goal, full diff against base, project rules,
   and reporting standard above. Have it judge live source, not prior rounds,
   PR threads, or commit history. Wait with `subagent_wait` without mutations.
   On stall or failure, cancel (`subagent_cancel`) and retry once, then halt
   if unsuccessful.
3. Independently verify each defect and its blocking impact against source.
   Rebut false positives with `file:line` evidence. Drop nonblockers without
   fixes, suggestions, or further review. Use `ask` for ambiguous requirements,
   trade-offs, or recurring disputes. If asked not to change code or the PR,
   report verified blockers and rebuttals after this single pass and stop.
4. Fix verified blockers, run relevant checks, update the PR, and repeat
   from step 2 after any changes.
5. Once all findings are resolved or dismissed, pass full validation and
   summarize fixes, rebuttals, and residual risks. Distinguish reviewer
   `CLEAR` from closure by triage.
