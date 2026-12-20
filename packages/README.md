# Packages

Each direct child directory is a workspace package under
`@rchardx/pi-<capability>`, installed together as one suite.

## Available packages

| Package | Entrypoint | Surface | User config (optional) | Modes | Guide |
| --- | --- | --- | --- | --- | --- |
| `@rchardx/pi-ask` | `packages/ask/index.ts` | `ask` tool | None | `tui`, `rpc` (hidden in `print`/`json`) | [ask/README.md](ask/README.md) |
| `@rchardx/pi-web-access` | `packages/web-access/index.ts` | `web_fetch`, `web_search` tools | `~/.pi/agent/web-access.json` (required to enable tools) | `tui`, `rpc`, `print`, `json` | [web-access/README.md](web-access/README.md) |
| `@rchardx/pi-background` | `packages/background/index.ts` | `bash` tool override, `bash_cancel`, `/background` | None | Backgrounding and `bash_cancel` in `tui`/`rpc`; foreground-only in `print`/`json` | [background/README.md](background/README.md) |
| `@rchardx/pi-compaction` | `packages/compaction/index.ts` | `/autocompact`, global threshold trigger | `~/.pi/agent/compaction.json` | Mid-turn boundary compaction in `tui`, `rpc`, `print`, `json`; idle post-turn compaction in `tui`/`rpc` and `swarm` workers | [compaction/README.md](compaction/README.md) |
| `@rchardx/pi-subagents` | `packages/subagents/index.ts` | `subagent`, `subagent_cancel`, `subagent_list`, `subagent_send`, `subagent_wait`, `/subagents` | `~/.pi/agent/subagents.json` | `tui`, `rpc` on Linux/macOS (hidden in `print`/`json`) | [subagents/README.md](subagents/README.md) |
| `@rchardx/pi-swarm` | `packages/swarm/index.ts` | `swarm`, `/swarm` (plus worker `swarm_post`) | `~/.pi/agent/subagents.json` (optional roles) | `tui`, `rpc` on Linux/macOS (hidden in `print`/`json`) | [swarm/README.md](swarm/README.md) |
| `@rchardx/pi-statusline` | `packages/statusline/index.ts` | Custom 2-line footer | `~/.pi/agent/compaction.json` (optional threshold indicator) | `tui` only | [statusline/README.md](statusline/README.md) |
| `@rchardx/pi-skills` | `packages/skills/skills/` | `/skill:design-review`, `/skill:review-and-resolve` | `~/.pi/agent/subagents.json` (optional `reviewer` role) | `tui`, `rpc` | [skills/README.md](skills/README.md) |

All user configuration paths honor `--agent-dir` and `PI_CODING_AGENT_DIR` when
set.

## Installation and boundaries

See [Installation and Nightly Snapshots](../docs/installation.md) for checkout
and nightly tarball installation, [Compatibility](../README.md#compatibility)
for verified Pi and Node.js versions, and [AGENTS.md](../AGENTS.md) before
adding or modifying a package. Create a directory only when it contains a
working capability.
