# @rchardx/pi-ui

Interactive TUI customization for Pi: single-line borderless collapsed tool rows
and a two-row statusline embedded directly in the prompt editor's top and bottom
borders.

## What changes

### Single-line collapsed tool rows

Pi's built-in tool renderers wrap tool output in padded background boxes and
display multi-line previews even when tool output is collapsed (`edit` renders
the full diff, `write` previews 10 source lines, `codemode` previews 10 script
lines plus recent nested calls and output, and `bash`/`grep`/`find`/`ls`/MCP
tools preview multi-line output).

`@rchardx/pi-ui` registers a non-intrusive `pi.registerToolRenderer` resolver
(`renderShell: "self"`) that leaves tool execution, schemas, and system prompts
untouched while folding built-in, `codemode`, and MCP tool calls onto compact
rows:

- **Collapsed (`expanded: false`, default):** merges status glyph (`•` pending
  call, `◌` streaming partial output, `✓` completed, `✗` failed), tool title,
  arguments, outcome summary (`+added / -removed` diff counts for `edit`, output
  line counts, background job start notices, or single-line error diagnostics),
  and execution duration onto a single backgroundless row aligned to Pi's
  `outputPad` horizontal margin. Non-error collapsed rows omit trailing
  expand-keybinding text; failed rows keep the configured `app.tools.expand`
  shortcut hint.
- **Expanded (`Ctrl+O` globally, or left-click on an individual row in
  fullscreen TUI mode):** renders full syntax-highlighted file content
  (`write`/`read`), full intra-line diffs via Pi's `renderDiff` (`edit`),
  complete `codemode` scripts, nested call rows, and full command or MCP output
  with a collapse shortcut hint.
- **Suite passthrough:** compact renderers owned by sibling suite packages
  (`ask`, `bash_cancel`, `subagent*`, `swarm`, `web_fetch`, `web_search`) and
  other custom tools pass through unchanged, including Pi's default rendering
  for tools without dedicated handlers.

### Editor-border statusline

Pi's built-in footer renders two to three lines below the prompt editor. In
interactive `tui` sessions, `@rchardx/pi-ui` replaces the footer with an empty
zero-row component and embeds both statusline rows directly into a `CustomEditor`
with `embedWorkingStatus: true`:

- **Top border:** active working/compaction/retry indicator (collapsing the
  routine working message to its compact spinner when terminal width is
  constrained, while preserving compaction and retry alerts), working directory
  (with `~` home shortening), Git branch, optional session name (`• <name>`),
  and active extension statuses joined by ` · `, plus `↑ N more` when scrolling
  a multi-line prompt. When width is constrained, active statuses are preserved
  first by truncating the location prefix with `...` (or omitting it when no
  room remains for a shortened prefix).
- **Bottom border:** left-aligned segments joined by ` · ` in priority order —
  active model, thinking level, and multi-provider suffix (`(<provider>)`),
  followed by context-window usage, Pi-reported cumulative cost (when positive),
  and cumulative token/cache counters — right-truncated with `...` when narrow,
  plus `↓ N more` when multi-line prompt lines remain below the viewport.

```text
── ~/projects/pi-packages (main) · swarm: 1 working · subagents: 2 running ──
Write a migration test
── claude-opus-4-6 • high (anthropic) · 9.9%/1.0M (auto) · $0.809 · ↑208k ───
```

Extension statuses are ordered with `swarm` first, `subagents` second,
`background` third, and any remaining extension keys sorted alphabetically.
Empty or whitespace-only statuses are omitted; when no extension status is
active, the top border shows only any active working indicator, path, branch,
and optional session name.

## Usage

Installed as part of the `pi-packages` suite; see
[Installation and Nightly Snapshots](../../docs/installation.md) for local
checkout and nightly snapshot setup. Press `Ctrl+O` (or your configured
`app.tools.expand` keybinding) in regular or fullscreen TUI mode to expand or
collapse all tool rows, or left-click any completed tool row in fullscreen TUI
mode to toggle it individually.

## Behavior notes

- **Presentation-only.** No tools, slash commands, or system-prompt sections are
  added or modified. Print, JSON, and RPC sessions do not install a custom
  footer or editor component; RPC clients continue receiving raw `setStatus`
  updates through Pi's extension UI protocol, and `/export` HTML session exports
  inherit the compact collapsed/expanded views for non-template tools
  (`codemode`, `grep`, `find`, `powershell`, `tool_search`, and MCP tools).
  Since HTML toggles only results, expanded results also include the full call
  for these tools.
- **Single footer and editor-chrome owner.** Pi allows one custom footer
  (`ctx.ui.setFooter`) and one custom editor component
  (`ctx.ui.setEditorComponent`) at a time. Do not combine this package with
  another extension that replaces the footer or main editor component. Active
  session user prompts remain recallable via Up/Down across startup, `/resume`,
  `/fork`, and `/reload`; ephemeral non-message history (such as `!` shell
  commands or prompts from a prior `/new` session) is not transferred when Pi
  recreates custom editors.
- **Public host data.** The bottom border computes token, cache, Pi-reported
  cumulative cost (shown when positive regardless of credential or billing
  plan), context, and model state from Pi's public session and settings APIs.
  Host-internal fields not exposed to extensions (such as active virtual-model
  routing targets) are not displayed.

## Platform and requirements

Interactive (`tui`) presentation (plus HTML session export for non-template tool
renderers); uses Pi's public renderer, editor, footer, session, and settings
APIs with no external binaries or network access. See the
[root compatibility matrix](../../README.md#compatibility) for verified Pi and
Node.js versions.
