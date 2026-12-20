# @rchardx/pi-statusline

Two-line interactive footer for Pi that renders extension statuses inline on the
path line instead of adding a third status row below token and model statistics.

## What changes

Pi's built-in footer renders extension statuses from `ctx.ui.setStatus()` on a
separate third line sorted alphabetically by key. This package replaces the
interactive footer with a fixed two-line layout:

- **Line 1:** working directory (with `~` home shortening), Git branch, optional
  session name (`• <name>`), and active extension statuses joined by ` · `.
  When terminal width is constrained, active statuses are preserved first by
  truncating the location prefix with `...` (or omitting it when no room remains
  for a shortened prefix).
- **Line 2:** left-aligned segments joined by ` · ` in priority order — active
  model, thinking level, and multi-provider suffix (`(<provider>)`), followed by
  context-window usage (`(auto <threshold>)` when `@rchardx/pi-compaction` caps
  the active model below its native trigger, with warning/error coloring scaled
  to the active cap), Pi-reported cumulative cost (when positive), and
  cumulative token/cache counters — right-truncated with `...` when narrow so
  active model details and context usage precede cost and cumulative token/cache
  counters.

```text
~/projects/pi-packages (main) · swarm: 1 working · subagents: 2 running · background: 1 running
claude-opus-4-6 • high (anthropic) · 9.9%/1.0M (auto 400k) · $0.809 · ↑208k ↓25k R1.4M CH97.4%
```

Extension statuses are ordered with `swarm` first, `subagents` second,
`background` third, and any remaining extension keys sorted alphabetically.
Empty or whitespace-only statuses are omitted; when no extension status is
active, line 1 shows only the path, branch, and optional session name.

## Usage

Installed as part of the `pi-packages` suite; see
[Installation and Nightly Snapshots](../../docs/installation.md) for local
checkout and nightly snapshot setup. Active statuses from
`@rchardx/pi-swarm`, `@rchardx/pi-subagents`, and `@rchardx/pi-background`
render inline on line 1 without shifting the layout when work starts or
finishes.

## Behavior notes

- **Interactive (`tui`) mode only.** Print, JSON, and RPC sessions do not install
  a custom footer; RPC clients continue receiving raw `setStatus` updates through
  Pi's extension UI protocol.
- **Single footer owner.** Pi allows one custom footer at a time (`ctx.ui.setFooter`).
  Do not combine this package with another extension that replaces the footer.
- **Public host data.** Line 2 computes token, cache, Pi-reported cumulative
  cost (shown when positive regardless of credential or billing plan), context,
  and model state from Pi's public session and settings APIs. Host-internal
  fields not exposed to extensions (such as active virtual-model routing
  targets) are not displayed.

## Platform and requirements

Interactive (`tui`) mode only; uses Pi's public footer, session, and settings
APIs with no external binaries or network access. See the
[root compatibility matrix](../../README.md#compatibility) for verified Pi and
Node.js versions.
