# Development, Packaging, and Nightly Operations

See [CONTRIBUTING.md](../CONTRIBUTING.md) for feature proposal principles,
checkout setup, validation commands, and pull request rules, and
[AGENTS.md](../AGENTS.md) for execution and module boundaries.

## Local debugging before merging

After `npm ci`, try the whole package from the checkout root or load specific
entrypoints for one invocation. Use a fresh agent directory and avoid project
registrations that would load the same code twice:

```bash
pi --agent-dir "$(mktemp -d)" -e .
pi --agent-dir "$(mktemp -d)" -e ./extensions/subagents/index.ts -e ./extensions/swarm/index.ts
```

`--agent-dir` isolates Pi settings and sessions, not environment variables or
filesystem access. For persistent registration, see
[Installation and Nightly Snapshots](installation.md).

## Package layout and tarball checks

The root [`package.json`](../package.json) owns one version and one Pi manifest:

- `pi.extensions` lists each `extensions/<capability>/index.ts` explicitly.
  Each extension owns its lifecycle, runtime modules in `src/`, and tests in
  `test/`. The Subagents extension uses each selected tool's `sourceInfo.path`
  to reload its extension in child processes. Swarm passes its own entrypoint
  to workers, which register `swarm_post`, not the coordinator's `swarm` tool.
- Swarm uses only the [Subagents bridge](../extensions/subagents/src/bridge.ts)
  to start, message, and stop managed children. Subagents owns roles, limits,
  process cleanup, and IPC. Swarm owns the board, routing, and worker wakeups.
  Both use [session helpers](../shared/agents/session.ts) to select one role
  prompt. Background, Subagents and Swarm each bind the shared root delivery
  hooks to their own queue.
- `pi.skills` points to `./skills`. Each workflow lives in `skills/<name>/SKILL.md`.
- Extensions import rendering and panel helpers from `shared/ui/`, not from
  the UI extension. Shared modules do not import extensions or register session
  hooks. The [Ask form event](../shared/ui/ask-form.ts) carries only an open/closed
  flag; the UI extension owns the title, reminders, and listener cleanup.
  [Notification renderers](../shared/ui/notification.ts) connect through
  `pi.events` at TUI session start. Producers ask whether a message needs
  its own row at delivery time. The UI derives summaries and expanded
  details from the retained messages, not the producers' queues.
- Use relative imports for internal modules. Declare Pi-provided libraries as
  `"*"` peers and pin development versions in `devDependencies`.

When changing discovery or packaging, update the [root README](../README.md),
[extension](../extensions/README.md) and [skill](../skills/README.md) guides,
[capability matrix](ecosystem-trends.md), [issue forms](../.github/ISSUE_TEMPLATE),
and [discovery tests](../scripts/packages.test.ts) as applicable.

Inspect the root package with `npm pack --dry-run`. Keep `files` and the
[pack check](../scripts/nightly-pack.ts) aligned: ship only the root manifest,
README and [license](../LICENSE), extension entrypoints and runtime TypeScript
(including `extensions/subagents/src/child.ts`, `shared/agents/*.ts`, and
`shared/ui/*.ts`), skill files, and their guides.
Exclude tests, development scripts, local configuration, credentials, and
generated artifacts. Preserve third-party notices separately.

[CI](../.github/workflows/ci.yml) and [Nightly](../.github/workflows/nightly.yml)
run checks, tests, packing, and an [installed-package smoke test](../scripts/nightly-smoke.ts)
on both the minimum and development Node runtimes. CI does not publish.
To reproduce the packaging checks, use an absolute temporary directory outside
the checkout:

```bash
out=$(mktemp -d)
GITHUB_RUN_NUMBER=1 NIGHTLY_SHA="$(git rev-parse HEAD)" \
  node --experimental-strip-types scripts/nightly-pack.ts "$out"
node --import tsx scripts/nightly-smoke.ts "$out"
```

The packer stages only the inspected files and sets the staged version to
`<base>-nightly.<run_number>.g<full SHA>` without changing the checkout.
The smoke test installs `pi-packages-nightly.tgz` into a fresh prefix outside
the repository. It checks discovery, tool ownership, print-mode restrictions,
and an RPC Swarm round trip using the pinned Pi SDK, isolated settings, and a
loopback model without provider credentials. A real child Pi process loads the
installed worker extension and posts to the coordinator.

To debug that archive interactively, use a separate temporary prefix:

```bash
prefix=$(mktemp -d)
npm install --prefix "$prefix" --legacy-peer-deps --ignore-scripts \
  --no-audit --no-fund "$out/pi-packages-nightly.tgz" && (
    cd "$prefix" || exit
    pi --agent-dir "$prefix/agent" -e "$prefix/node_modules/@rchardx/pi-packages"
  )
```

Like a nightly installation, this tests a local Pi source, not an `npm:`
registry install.

## Binary assets

[`.gitattributes`](../.gitattributes) owns Git LFS patterns. Use lowercase file
extensions and `git lfs track '<pattern>'` for additional binary types. Commit
`.gitattributes` together with the asset, and verify tracking with
`git check-attr filter -- <path>` and `git lfs ls-files`. Do not force-add
ignored build output or caches.

## Nightly publishing and recovery

[`.github/workflows/nightly.yml`](../.github/workflows/nightly.yml) runs daily
at 08:08 UTC and supports `main`-only manual dispatch with an optional `force`
boolean (default `false`). One `main` SHA is pinned across all jobs; if that
SHA already has a published `nightly` prerelease and annotated `nightly` tag,
the run skips unless `force` is `true`.

Only the verified development-runtime archive is published.
The `publish` job alone requests `contents: write` (via `GITHUB_TOKEN`). It
re-checks `main` before staging and cutover, skipping without modifying the live
release or tag if `main` has moved or a newer `run_number` already published
that SHA (even when forced). It uploads the archive to a temporary draft
before recreating `nightly` and advancing the annotated `nightly` tag; promotion
sweeps any leftover drafts, while a pre-cutover failure deletes only that run's
temporary draft.

To publish a newer commit on `main`, start a fresh workflow run rather than
rerunning an older job. If publication fails partway through while `main` is
still at that SHA, rerun the workflow (or dispatch with `force: true`) to repair
the release.
