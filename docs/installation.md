# Installation and Nightly Snapshots

`@rchardx/pi-packages` is a private Pi package, not published to npm. Register
**one directory** for all six [extensions](../extensions/README.md) and both
[skills](../skills/README.md). Pi loads that directory in place, so keep it
where it is. If replacing an installation, follow
[Migration and rollback](#migration-and-rollback) before running `pi install`.

## Prerequisites

Install Node.js (`>=22.19.0`), npm, and the [Pi CLI](https://github.com/earendil-works/pi)
so `pi --version` works on your `PATH`. A checkout also requires Git and
[Git LFS](https://git-lfs.com/).

The examples register Pi sources for your user. For a project instead, run
`pi install --local <absolute-package-root>` from the **target project**.
Pi loads project sources only after you trust the project.

## Install from a local checkout

```bash
git clone https://github.com/rchardx/pi-packages.git
cd pi-packages
npm ci
pi install .
pi list
```

For updates to the same checkout, stop Pi, pull the changes, run `npm ci` if
dependencies changed, and restart. You don't need to register the same path
again. For temporary `-e` usage without a persistent registration, see
[Local debugging](development.md#local-debugging-before-merging).

## Install a nightly snapshot

Download `pi-packages-nightly.tgz` from the rolling
[Nightly prerelease](https://github.com/rchardx/pi-packages/releases/tag/nightly).
This is a development build of `main`, not a stable release. Release replacement
is not atomic; wait for publication to finish before downloading.

Install the archive into a **fresh prefix outside any checkout** on every
update. `--legacy-peer-deps` leaves the host libraries to Pi.

```bash
archive="/absolute/path/to/pi-packages-nightly.tgz"
installs="$HOME/.local/share/pi-packages/installs"
mkdir -p "$installs" &&
  prefix=$(mktemp -d "$installs/nightly.XXXXXX") &&
  npm install --prefix "$prefix" --legacy-peer-deps \
    --ignore-scripts --no-audit --no-fund "$archive"
```

After npm succeeds, register the installed package root in the same shell.
Do not pass the archive or the prefix itself to `pi install`.

```bash
pi install "$prefix/node_modules/@rchardx/pi-packages"
pi list
```

## Migration and rollback

1. Run `pi list` in each affected project. Save the original `packages` entries
   from the user and project settings (`~/.pi/agent/settings.json` by default
   and `.pi/settings.json`). `pi list` shows scopes and paths but not the rules
   behind `(filtered)`. Keep the old checkout or install prefix for rollback.
   Stop background jobs, child agents, and affected Pi sessions.
2. Prepare a separate checkout through `npm ci` or a fresh nightly prefix
   through `npm install` as above. Do not register it yet.
3. Remove the old sources in their original scopes. When migrating from the
   per-capability layout, remove **all seven** registrations, including skills.
   Never load old and new sources together.
4. Register the new package root in the same scope. A fresh registration enables
   all resources. Before restarting, reapply any selections with `pi config`
   (or `pi config --local` for a project). Extension filters now refer to
   `extensions/<capability>/index.ts` rather than `index.ts`.
5. Run `pi list` to confirm one source for this package, then restart Pi.
   `/reload` does not update already-running child processes.

| Scope | Remove a source | Register a root |
| --- | --- | --- |
| User | `pi remove <absolute-path>` | `pi install <absolute-path>` |
| Project (run in that project) | `pi remove --local <absolute-path>` | `pi install --local <absolute-path>` |

**To roll back**, stop jobs and sessions again, remove the new source, then
restore the saved `packages` entries in their original scopes, including any
filters. Verify with `pi list` and restart Pi.
