# Packages

Each direct child directory is an independently owned Pi package and npm
workspace. Install only the capabilities you need; the repository root is not an
installable Pi bundle.

## Available packages

| Package | Entrypoint | Surface | User config (optional) | Modes | Guide |
| --- | --- | --- | --- | --- | --- |
| `@rchardx/pi-ask` | `packages/ask/index.ts` | `ask` tool | None | `tui`, `rpc` (hidden in `print`/`json`) | [ask/README.md](ask/README.md) |
| `@rchardx/pi-web-access` | `packages/web-access/index.ts` | `web_fetch`, `web_search` tools | `~/.pi/agent/web-access.json` (required to enable tools) | `tui`, `rpc`, `print`, `json` | [web-access/README.md](web-access/README.md) |
| `@rchardx/pi-background` | `packages/background/index.ts` | `bash` tool override, `bash_cancel`, `/background` | `~/.pi/agent/background.json` | Backgrounding and `bash_cancel` in `tui`/`rpc`; foreground-only in `print`/`json` | [background/README.md](background/README.md) |
| `@rchardx/pi-subagents` | `packages/subagents/index.ts` | `subagent`, `subagent_cancel`, `subagent_list`, `subagent_send`, `subagent_wait`, `/subagents` | `~/.pi/agent/subagents.json` | `tui`, `rpc` on Linux/macOS (hidden in `print`/`json`) | [subagents/README.md](subagents/README.md) |
| `@rchardx/pi-swarm` | `packages/swarm/index.ts` | `swarm`, `/swarm` (plus worker `swarm_post`) | `~/.pi/agent/subagents.json` (optional roles; requires `@rchardx/pi-subagents`) | `tui`, `rpc` on Linux/macOS (hidden in `print`/`json`) | [swarm/README.md](swarm/README.md) |
| `@rchardx/pi-statusline` | `packages/statusline/index.ts` | Custom 2-line footer | None | `tui` only | [statusline/README.md](statusline/README.md) |
| `@rchardx/pi-skills` | `packages/skills/skills/` | `deep-research`, `/skill:talk-through`, `/skill:review-and-resolve` | `~/.pi/agent/subagents.json` (optional `reviewer` role) | Depends on skill (all modes for `deep-research`; `tui`/`rpc` for `talk-through` and `review-and-resolve`) | [skills/README.md](skills/README.md) |

All user configuration paths honor `--agent-dir` and `PI_CODING_AGENT_DIR` when
set.

## Summaries

- **[ask](ask/README.md):** collects structured pre-execution clarification
  through 1–4 multiple-choice questions (2–5 options each, optional
  `multiSelect`, plus automatic `Other…` free-text input) with a custom TUI
  prompt and RPC dialog fallback.
- **[web-access](web-access/README.md):** provides opt-in hosted `web_fetch`
  (full-page or `objective`-focused excerpt extraction) and `web_search` (with
  structured domain and publication-date filters) across standalone tool
  endpoints (**Exa**, **Parallel**, and **DeepSeek**) using dedicated
  environment API keys, independent of Pi's chat-model registry and without
  cross-provider fallback.
- **[background](background/README.md):** replaces `bash` with a same-named
  override that supports explicit `background: true` and automatic backgrounding
  after a configurable threshold (default `120s` when no explicit `timeout` is
  set), adds `bash_cancel` for stopping running jobs, logs up to `8MiB` of raw
  command output per job (plus truncation and lifecycle markers), and delivers
  collapsible completion notifications.
- **[subagents](subagents/README.md):** delegates tasks to child Pi CLI
  processes with fresh context, configurable limits and roles, cancellation,
  and live bidirectional messaging between the root session and running
  children.
- **[swarm](swarm/README.md):** coordinates persistent named workers over a
  shared message board on top of `@rchardx/pi-subagents`, activated via
  `/swarm <prompt>` with roster-validated `to` (`@`) routing, worker-to-worker
  `swarm_post` collaboration, `subagents.json` role support, and
  `waiting`-session reuse.
- **[statusline](statusline/README.md):** replaces Pi's interactive footer with
  a fixed two-line layout that renders `swarm`, `subagents`, `background`, and
  other extension statuses inline on line 1 above model, context, cost, and
  token/cache statistics on line 2.
- **[skills](skills/README.md):** bundles zero-runtime-dependency workflow
  skills, including `deep-research` (read-only codebase and external research
  with optional `subagents`, `web-access`, and `ask`), `talk-through`
  (read-only design clarification and confirmation ending in a concise settled
  brief), and `review-and-resolve` (multi-round blind pull or merge request
  review orchestrated through `@rchardx/pi-subagents` and optional
  `@rchardx/pi-ask`).

## Installation and boundaries

See [Installation and Nightly Snapshots](../docs/installation.md) for checkout
and nightly tarball installation, and [AGENTS.md](../AGENTS.md#package-boundaries)
before adding or modifying a package. Create a directory only when it contains a
working capability.
