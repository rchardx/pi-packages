# Contributing

Please follow the [Code of Conduct](CODE_OF_CONDUCT.md) and report vulnerabilities
privately as described in the [Security Policy](SECURITY.md).

This guide owns feature-scoping rules, validation gates, and commit/PR
conventions. [AGENTS.md](AGENTS.md) defines design philosophy and execution
constraints. Use English across code, comments, docs, issues, commits, and PRs.

## Feature proposal principles

1. **Start from concrete user friction, not feature parity.** See
   [Ecosystem Trends and Capability Radar](docs/ecosystem-trends.md) for current scope stances.
2. **Verify host and existing extension coverage first** before proposing new code.
3. **Target the 80% workflow with clear defaults** rather than configuration switches or speculative modes.
4. **Cut surface area, never correctness** (preserve data safety, cancellation, concurrency, and resource bounds).
5. **Prefer extending an existing extension or docs** over adding a new extension.
6. **Measure cost by maintenance surface, not line count** (persistent state, child processes, custom TUI editors, and lifecycle hooks cost far more than pure helpers).
7. **State explicit non-goals and observable acceptance criteria.**

## Setup and validation

Install Git, Git LFS, and the Node runtime in [`.node-version`](.node-version).
`npm run hooks:install` sets local `core.hooksPath` to `.githooks` (overriding
any previously configured custom hooks path—inspect existing hooks first):

```bash
npm ci
npm run hooks:install
git lfs pull
```

`main` requires verified Git commit signatures; preserve existing `.githooks`
(including Git LFS hooks). See [Installation and Nightly Snapshots](docs/installation.md)
and [Development, Packaging, and Nightly Operations](docs/development.md) for
local debugging and packaging details.

For code, dependency, CI, or tooling changes, run separately:

```bash
npm run check
npm test
git diff --check
```

For documentation-only changes, run `npm run lint:docs` and `git diff --check`.
CI validates both the minimum (`engines.node`) and default (`.node-version`)
Node runtimes; keep `check` and `pr-message` green.

## Commit and PR conventions

Use this structure for both signed commits and the PR title + body (enforced by
[`scripts/check-commit-message.ts`](scripts/check-commit-message.ts)):

```text
<type>[(scope)][!]: <imperative subject>

<single-paragraph purpose, context, validation actually run, and known limitations>

Key changes:
- <concrete change>
```

- Allowed types: `chore`, `docs`, `feat`, `fix`, `test`, `refactor`. The complete first line (including the `<type>...:` prefix) must be under 72 characters (at most 71).
- Leave one blank line between sections and no blank lines between `Key changes:` and its bullets.
- Breaking changes (`!` or `BREAKING CHANGE:`) must include a `Rebuild:` section.
- Validate with `npm run check:commit -- <file>` and `git diff --cached --check`; keep each PR focused (typically one squashed signed commit) and never merge without authorization.

## License

Contributions are licensed under the [MIT License](LICENSE). The package remains
`private: true` unless maintainers explicitly approve publication.
