# pi-packages

[![CI](https://img.shields.io/github/actions/workflow/status/rchardx/pi-packages/ci.yml?branch=main&style=flat-square&label=CI&logo=githubactions&logoColor=white)](https://github.com/rchardx/pi-packages/actions/workflows/ci.yml?query=branch%3Amain)
[![Nightly](https://img.shields.io/github/actions/workflow/status/rchardx/pi-packages/nightly.yml?branch=main&style=flat-square&label=Nightly&logo=githubactions&logoColor=white)](https://github.com/rchardx/pi-packages/actions/workflows/nightly.yml)
[![Nightly Release](https://img.shields.io/github/release-date-pre/rchardx/pi-packages?style=flat-square&label=Nightly%20Release&logo=github&logoColor=white&color=0969da)](https://github.com/rchardx/pi-packages/releases/tag/nightly)
[![Pi](https://img.shields.io/github/package-json/dependency-version/rchardx/pi-packages/dev/@earendil-works%2Fpi-coding-agent?style=flat-square&label=Pi&color=6e56cf)](#compatibility)
[![Node.js](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2Frchardx%2Fpi-packages%2Fmain%2Fpackage.json&query=%24.engines.node&style=flat-square&label=Node.js&logo=nodedotjs&logoColor=white&color=5fa04e)](#compatibility)
[![License](https://img.shields.io/github/license/rchardx/pi-packages?style=flat-square&label=License&color=0969da)](LICENSE)

`@rchardx/pi-packages` is one private [Pi coding agent](https://github.com/earendil-works/pi)
package with eight [extensions](extensions/README.md) and two [workflow skills](skills/README.md).
Install it from Git with Pi, from a local checkout, or from the rolling
[Nightly prerelease](https://github.com/rchardx/pi-packages/releases/tag/nightly).
It is not published to npm.

## Extensions and skills

| Guide | Surface | Summary |
| --- | --- | --- |
| [ask](extensions/ask/README.md) | `ask` | Ask 1–4 multiple-choice questions in TUI or RPC sessions |
| [background](extensions/background/README.md) | `bash` (override), `bash_cancel`, `/background` | Run and cancel background commands, inspect output tails, and receive completion notifications |
| [btw](extensions/btw/README.md) | `/btw` | Ask ephemeral side questions in TUI sessions with warm-prefix reuse, read-only lookups, and in-memory follow-up history |
| [compaction](extensions/compaction/README.md) | Automatic context maintenance (`/compact` upgrade) | Compact via cache-friendly warm-prefix handoff and trim heavy tool outputs into recoverable local logs |
| [subagents](extensions/subagents/README.md) | `subagent`, `subagent_cancel`, `subagent_list`, `subagent_send`, `subagent_wait`, `/subagents` | Delegate tasks to child Pi agents with fresh context, role presets, and live messaging |
| [swarm](extensions/swarm/README.md) | `swarm`, `/swarm` | Coordinate persistent workers through a shared board with `@` routing |
| [ui](extensions/ui/README.md) | Interactive TUI presentation | Summarize activity between messages and show extension statuses in a two-line footer |
| [web-access](extensions/web-access/README.md) | `web_fetch`, `web_search` | Opt in to hosted search and page or excerpt fetching via Exa, Parallel, and DeepSeek |
| [skills](skills/README.md) | `/skill:design-review`, `/skill:review-and-resolve` | Review designs before implementation or run independent rounds of code review |

## Quick start

**Upgrading?** Follow the [migration and rollback instructions](https://github.com/rchardx/pi-packages/blob/main/docs/installation.md#migration-and-rollback)
before registering the new source. Do not load old and new copies together.

For a first install, put [Pi](https://github.com/earendil-works/pi) on your
`PATH` and install Git and Node.js (`>=22.19.0`). Install directly from Git:

```bash
pi install git:github.com/rchardx/pi-packages
pi list
```

Update later with `pi update --extensions`, or pin a revision with
`git:github.com/rchardx/pi-packages@<ref>`. For a
[local checkout](https://github.com/rchardx/pi-packages/blob/main/docs/installation.md#install-from-a-local-checkout)
or a
[nightly snapshot](https://github.com/rchardx/pi-packages/blob/main/docs/installation.md#install-a-nightly-snapshot),
see [Installation and Nightly Snapshots](https://github.com/rchardx/pi-packages/blob/main/docs/installation.md).

## Compatibility

| Target | Version |
| --- | --- |
| Pi development target | `@earendil-works/pi-coding-agent@1.12.0` |
| Verified Pi compatibility | Pi `1.12.0` — package discovery, extension loading, and representative tool execution |
| Node.js minimum (`engines.node`) | `>=22.19.0` |
| Default development runtime (`.node-version`) | Node `26.13.1` |
| Verified Node.js runtimes | Node `22.19.0` and Node `26.13.1` on Linux |

The [extension guide](extensions/README.md) lists session modes and configuration
files. Each extension documents its platform and provider requirements.

## Contributing and license

Please follow the [Code of Conduct](https://github.com/rchardx/pi-packages/blob/main/CODE_OF_CONDUCT.md) and report vulnerabilities
privately as described in the [Security Policy](https://github.com/rchardx/pi-packages/blob/main/SECURITY.md).

See [CONTRIBUTING.md](https://github.com/rchardx/pi-packages/blob/main/CONTRIBUTING.md) for feature proposal principles,
validation gates, and pull request conventions, and [AGENTS.md](https://github.com/rchardx/pi-packages/blob/main/AGENTS.md) for
repository execution rules.

Licensed under the [MIT License](LICENSE). Third-party dependencies retain their
own licenses.
