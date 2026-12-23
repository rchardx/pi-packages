# AGENTS.md — pi-packages

Read [CONTRIBUTING.md](CONTRIBUTING.md) for workflow, validation gates, and
commit/PR conventions.

## Philosophy

- **Simplify first.** Fix defects and changes by removing the state, cache,
  indirection, or fallback that makes failure possible rather than adding guards.
- **One authority per fact.** Keep a single source of truth across execution,
  state, UI, and docs; derive views from actual state and results, never
  parallel projections or display text.
- **Trust internal contracts.** Trust Pi's documented API/types, committed
  manifests, and full-suite installation; fix host contract bugs upstream rather
  than wrapping them.
- **Refactor tests as a whole.** Consolidate affected test suites around current
  contracts and invariants instead of appending isolated regression tests or
  re-testing host guarantees.

## Constraints

- Ask before adding major runtime dependencies, subsystems, or runtime support changes.
- Do not add provenance, hashes, or identity tracking unless requested.
- Never commit secrets, personal settings, or machine-specific paths.
- Never send data to hosted fallbacks or reuse cookies or Pi credentials without explicit consent.
- Do not commit, rewrite history, push, merge, publish, or post to GitHub unless requested.
- Keep permanent docs about current contracts only; omit plans, task logs, and speculative features.
- Keep one private Pi package with separate `extensions/<capability>/index.ts` entrypoints. Use explicit relative imports for internal modules and keep host libraries as `"*"` `peerDependencies` aligned with pinned `devDependencies`.
