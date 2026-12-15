# Development, Packaging, and Nightly Operations

See [CONTRIBUTING.md](../CONTRIBUTING.md) for feature proposal principles,
checkout setup, validation commands, and pull request rules, and
[AGENTS.md](../AGENTS.md) for execution and package-boundary constraints.

## Local debugging before merging

Only pack or install locally when you need interactive debugging of uncommitted
changes:

- **Quick iteration:** pass `-e ./packages/<capability>` (for example,
  `pi -e ./packages/subagents -e ./packages/swarm` or `-e` for every directory
  under `./packages/*/`) in a clean `--agent-dir` without persistent
  registrations, loading TypeScript source directly from the checkout.
- **Packaging, peer resolution, or child-process debugging:** pack all workspace
  packages together (`npm pack --workspaces`) and install them in one command
  into an isolated prefix outside the checkout using the same install layout as
  a [nightly snapshot](installation.md#install-a-nightly-snapshot). Packing and
  installing the suite together ensures sibling dependencies (such as
  `@rchardx/pi-swarm` depending on `@rchardx/pi-subagents`) resolve from the
  local tarballs:

```bash
dev_root="$HOME/.local/share/pi-packages-dev"
mkdir -p "$dev_root/installs"
(
  set -e
  install_dir=$(mktemp -d "$dev_root/installs/local.XXXXXX")
  mkdir "$install_dir/archives"
  npm pack --workspaces --pack-destination "$install_dir/archives"
  npm install --prefix "$install_dir" --legacy-peer-deps \
    --ignore-scripts --no-audit --no-fund "$install_dir"/archives/*.tgz
  printf '\nInstalled local build: %s\n' "$install_dir"
)
```

To test without changing your normal Pi registrations, launch Pi with an
isolated agent directory (`--agent-dir` / `PI_CODING_AGENT_DIR` isolates
settings and sessions, not environment variables or filesystem permissions):

```bash
install_dir="$dev_root/installs/local.REPLACE_ME"
mkdir -p "$dev_root/agent" "$dev_root/work"
(
  cd "$dev_root/work" || exit
  args=()
  for pkg in "$install_dir"/node_modules/@rchardx/pi-*; do
    args+=(-e "$pkg")
  done
  pi --agent-dir "$dev_root/agent" "${args[@]}"
)
```

Both nightly and local tarball installs remain **local Pi sources**, not managed
`npm:` registry installs; do not claim npm registry coverage from them.

## Package layout and tarball checks

Each package under `packages/<capability>/` declares its own `pi` manifest.
Extension packages use `index.ts` for the extension entrypoint, `src/` for
supporting modules, and `test/*.test.ts` for tests; skill packages ship
`skills/<name>/SKILL.md` with validation tests under `test/*.test.ts`. Add
resource directories only when needed.

When adding or changing a package or installation entrypoint, update:

- [README.md](../README.md), [packages/README.md](../packages/README.md), and
  the package's own `README.md`
- [docs/ecosystem-trends.md](ecosystem-trends.md)
- package options in [`.github/ISSUE_TEMPLATE/*.yml`](../.github/ISSUE_TEMPLATE)
- workspace and smoke checks in
  [`scripts/packages.test.ts`](../scripts/packages.test.ts) and
  [`scripts/nightly-smoke.ts`](../scripts/nightly-smoke.ts)

The root [LICENSE](../LICENSE) owns the MIT terms. Include a copy in each
package, keep license metadata aligned, and preserve third-party notices
separately. Expose shared internal modules between sibling `@rchardx/pi-*`
packages via `package.json#exports` and declared workspace `dependencies`
(`scripts/nightly-pack.ts` maps sibling `@rchardx/*` dependency versions to
matching nightly versions during staging). When changing packaging, inspect the
affected tarball:

```bash
npm pack --workspace @rchardx/pi-web-access --dry-run
```

Ensure extension archives include `index.ts`, `src/`, `README.md`, `LICENSE`,
and `package.json`, and skill-only archives include `skills/<name>/SKILL.md`,
`README.md`, `LICENSE`, and `package.json` (`scripts/nightly-pack.ts` enforces
this exact allowlist from `package.json#pi`; extend it alongside `files` if a
skill later adds companion directories), while excluding local configuration,
credentials, tests, and generated artifacts.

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

Before publishing, both the minimum and development Node runtimes run checks,
tests, nightly tarball packing (`<base>-nightly.<run_number>.g<full SHA>`,
rewriting sibling `@rchardx/*` dependency versions while leaving source files
unchanged and `private: true`), and isolated installed-tarball smoke tests
against the pinned Pi SDK in the root `package.json`. The smoke checks cover
print-mode restrictions and an RPC swarm round trip. A real child Pi process
loads the installed worker extension and posts to the coordinator using a
loopback model with isolated settings and no provider credentials.

Only the `publish` job requests `contents: write` (via `GITHUB_TOKEN`). It
re-checks `main` before staging and cutover, skipping without modifying the live
release or tag if `main` has moved or a newer `run_number` already published
that SHA (even when forced). Archives are uploaded to a temporary draft release
before recreating `nightly` and advancing the annotated `nightly` tag; promotion
sweeps any leftover drafts, while a pre-cutover failure deletes only that run's
temporary draft.

To publish a newer commit on `main`, start a fresh workflow run rather than
rerunning an older job. If publication fails partway through while `main` is
still at that SHA, rerun the workflow (or dispatch with `force: true`) to repair
the release.
