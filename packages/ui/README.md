# @rchardx/pi-ui

Interactive TUI customization for Pi: single-line borderless collapsed tool rows
and a fixed two-line footer with inline extension statuses.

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
  call, `…` streaming partial output, `✓` completed, `✗` failed), tool title,
  arguments, outcome summary (`+added / -removed` diff counts for `edit`, output
  line counts, background job start notices, or single-line error diagnostics),
  and execution duration onto a single backgroundless row aligned to Pi's
  `outputPad` horizontal margin. Non-error collapsed rows omit trailing
  expand-keybinding text. Failed rows keep a short diagnostic and the configured
  `app.tools.expand` shortcut when space permits. Narrow rows prioritize the
  target and outcome over previews, secondary counts, and duration. Failed file
  rows reserve space for the path, range or count, and a short diagnostic
  before adding the shortcut or duration.
  File and directory arguments keep their full path when it fits. Narrower
  rows favor the filename and distinguishing parents, such as
  `subagents/…/render.ts` for `packages/subagents/src/render.ts`. If the
  filename alone is too wide, its ending stays visible. Expand for the full
  path. This shortening does not apply to shell commands, URLs, or other text.
  When Pi reports incomplete output, the row shows the match limit or clipped
  long lines for `grep`, the result limit for `find`, or the entry limit for
  `ls`. For `bash`, `powershell`, and `codemode`, a saved path confirms that
  the full output was saved. Shell save failures take priority even on failed
  commands. A missing path alone never means a save failed. Other truncation
  shows as `truncated`, with line counts for `read`. Expand for Pi's original
  notices and recovery paths.
- **Expanded (`Ctrl+O` globally, or left-click on an individual row in
  fullscreen TUI mode):** renders full syntax-highlighted file content
  (`write`/`read`), full intra-line diffs via Pi's `renderDiff` (`edit`),
  complete `codemode` scripts, nested call rows, and full command or MCP output
  with a collapse shortcut hint.
- **Codemode:** once Pi reports nested calls, the collapsed row replaces the
  code preview with up to three tool names and their counts, for example
  `read ×5 · grep ×2 · bash · +2 tools`. Failed and cancelled calls come
  first, then successful `edit` and `write` calls, in first-seen order within
  each group. The leading glyph describes the script; `✗ read` means a nested
  read failed. `✓ write` still marks a successful write if the script fails.
  The row does not infer changes from shell commands or script output. While running,
  `2/3 done/seen` means two calls have finished out of three seen so far,
  not that the script will make exactly three calls.
- **Suite passthrough:** compact renderers owned by sibling suite packages
  (`ask`, `bash_cancel`, `subagent*`, `swarm`, `web_fetch`, `web_search`) and
  other custom tools pass through unchanged, including Pi's default rendering
  for tools without dedicated handlers.

The `@rchardx/pi-ui/compact` subpath exports these presentation helpers without
loading the extension. Spread `compactTool({ call, result, expandedCall })` into
a tool definition: `call` supplies a label and optional target, path, preview, or
suffix; `result` supplies a summary, optional secondary metadata and expanded
body. Use `expandedCall` only when the full arguments need a different view.
For a standalone notification, `compactMessage(message, options, theme)` accepts
the same fields together with status and optional duration. It supports `→`
for messages, `!` for warnings and `-` with a cancelled or skipped summary.
The label and path are plain text. Sanitize untrusted values with `sanitizeToolText`
before styling other fields or building unpadded expanded components.

### Inspector panels

The `/background`, `/subagents`, `/context` and `/trace` inspectors open above the
editor. They span the terminal width without covering the conversation or
replacing the draft. The panel takes at most 40% of the rows (minimum one).
The title and shortcuts sit in horizontal rules when space allows. A `›`
marks the selection without a background highlight.

The panel owns navigation until closed. A blocking question temporarily
takes its place; the panel resumes when focus returns to the editor.
Closing the panel returns keyboard input to the unchanged draft.

The `@rchardx/pi-ui/panel` subpath provides `showPanel` for mounting and
focus, `renderPanel` for layout and `panelItem` for selectable rows.
Callers own selection, scrolling and updates.

### Request trace

Run `/trace` in the TUI for the last 12 assistant responses recorded on the
current branch, newest selected. This is a snapshot of history, including
failed and aborted attempts, not a log of HTTP retries. It does not start a
request or include separate usage records. Compactions and changes of the
responding model separate rows. Times are local. Bars share the longest
duration in the snapshot as their scale.

Use Up/Down, Page Up/Down or Home/End to navigate. Enter opens details; Esc
returns or closes. Details include the responding provider and model,
requested thinking level, stop reason, token counts and tool names, never
arguments, response bodies or reasoning text. Prompt includes cache reads
and writes. Reasoning tokens, when reported, are part of output. The tok/s
column divides reported output by the full response duration, **including**
initial wait time. Missing timing, failed or cancelled responses and
unavailable rates show a dash rather than an inferred speed.

For requests observed in this TUI, **TTFT** estimates the wait from Pi's
request timestamp to the first nonblank text, thinking or tool argument
delta. The bar separates this wait (`▒`) from the rest of the response
(`█`). Unsampled durations stay unsegmented (`─`). Only timing observations
for the latest 12 sampled responses are kept in memory, keyed to the
assistant entries. Reloading or switching sessions clears them.

Details estimate **TPOT** as remaining milliseconds divided by output tokens
after the first, and generation speed as its reciprocal in tokens per second.
These are client observations, not server decoding measurements: buffering,
hidden processing and stream finalization can affect them. No generation
estimate is made for one chunk, fewer than two tokens, inconsistent timing,
image or reasoning output, or unreported reasoning when thinking may be on.

### Two-line inline statusline footer

Pi's built-in footer renders extension statuses from `ctx.ui.setStatus()` on a
separate third line sorted alphabetically by key. In interactive `tui` sessions,
`@rchardx/pi-ui` replaces the footer with a fixed two-line layout:

- **Line 1:** working directory (with `~` home shortening), Git branch, optional
  session name (`• <name>`), and active extension statuses joined by ` · `.
  Statuses take priority over the session name, branch, and directory. The
  footer drops the session name and branch before shortening the directory
  like a tool path. When the statuses alone are too wide, it omits the
  directory, keeps statuses in order, and clips the last visible one.
- **Line 2:** model and context usage (`?` when unknown) take priority. As
  space permits, the footer adds the thinking level, context window size,
  positive cumulative cost, provider (when multiple are available), automatic
  compaction indicator, and token/cache counters. If space remains, a suffix
  such as `×2` counts manual and automatic compactions on the active session
  branch, even when usage is unknown. The footer omits zero counts and
  shows optional fields whole or not at all.
  Long model IDs are shortened with `…` to keep usage visible.

```text
~/projects/pi-packages (main) · swarm: 1 working · subagents: 2 running · background: 1 running
claude-opus-4-6 • high (anthropic) · 9.9%/1.0M (auto) · $0.809 · ↑208k ↓25k R1.4M CH97.4%
```

Extension statuses are ordered with `swarm` first, `subagents` second,
`background` third, and any remaining extension keys sorted alphabetically.
Empty or whitespace-only statuses are omitted; when no extension status is
active, line 1 shows only the path, branch, and optional session name.

### Context snapshot

Run `/context` in the TUI to inspect the active branch without starting a
model request. Press Tab to switch between the overview and **Tool results**,
Up/Down or Page Up/Page Down to scroll, and Esc to close. These keys follow
Pi's `tui.input.tab` and `tui.select.*` bindings. Both views use the same
snapshot until you close the panel.

- **Window capacity** uses Pi's usage estimate and counts compactions on the
  active branch. The bar shows used tokens (`█`), space available before
  auto-compaction (`░`) and the unused part of the active model's reserve
  (`▒`). The label shows the full configured reserve even when available
  space reaches zero. With auto-compaction off, the bar shows only used and
  free space. Unknown usage (for example, immediately after compaction)
  stays unknown, with no bar.
- **Estimated composition** ranks nonzero categories by Pi's local estimates
  for retained messages after context edits and compaction. Bars and percentages
  show shares of this estimated total, not window usage or billed tokens.
  Conversation includes user and assistant messages, reasoning text and tool
  arguments. System and tool declarations are counted once after updates.
  Other includes summaries and delivered custom messages, not separate child
  usage records.
- **Tool results** breaks down retained output by tool. It shows the four
  largest types by estimated tokens and groups the rest as **Other tools**.
  Each row shows a result count and its share of tool-result tokens. Codemode
  contributes only its final returned content, never separate nested results.
  Model-visible `!` commands count separately as **! shell**, including the
  command even when output is empty. `!!` commands are excluded.
- **Largest retained tool results** lists up to three nonempty outputs in the
  overview and five in **Tool results**, largest first with ties in conversation
  order. A matching tool call can add a common project filename, an exact
  command like `npm test`, or a complete Codemode nested call count. Otherwise
  the row shows just the tool name and any failure status, not result text or
  arbitrary arguments.

## Usage

Installed as part of the `pi-packages` suite; see
[Installation and Nightly Snapshots](../../docs/installation.md) for local
checkout and nightly snapshot setup. Press `Ctrl+O` (or your configured
`app.tools.expand` keybinding) in regular or fullscreen TUI mode to expand or
collapse all tool rows, or left-click any completed tool row in fullscreen TUI
mode to toggle it individually.

## Behavior notes

- **Working indicator.** The existing spinner shows the current phase and its
  elapsed time, for example `Thinking · 1m 23s`. A turn starts as `Working`,
  then shows `Waiting for response` when Pi prepares the provider request.
  Reasoning and text stream events select `Thinking` and `Responding`; tool
  arguments use `Working` until execution starts. `Running tools` covers the
  whole batch, including parallel and nested calls. Repeated events in the
  same phase do not reset the clock. These are activity labels, not timeout
  warnings. Pi retains its own retry and compaction indicators.
- **Terminal title.** Pi sets its native idle title after binding the root TUI
  on startup and session switches, and restores it on reload. On a rename or
  activity change, this package shows the project basename and optional session
  name, prefixed with `…` while running, `?` while the `ask` form is open, `✓`
  after completion, or `!` after a final error. Idle and cancelled runs have no
  prefix. Completion refers to the main run, not detached work. Passive panels
  do not change the title. Pi's OSC 7501 program status remains independent.
- **Terminal notifications.** In the TUI, a successful main run lasting at
  least 30 seconds sends `Ready for input`, a final error sends `Run failed`,
  and an `ask` form still open after 5 seconds sends `Question waiting` once.
  Retries, queued follow-ups and manual cancellation do not trigger separate
  alerts. Notifications include only the sanitized project basename and that
  fixed text. Direct Kitty sessions use OSC 99; Ghostty, WezTerm and iTerm2
  use OSC 777. Unknown terminals and multiplexers are skipped. Pi does not
  always forward window focus reports. Notifications are suppressed on known
  focus, and Kitty is asked to show them only when unfocused. Otherwise,
  display depends on your terminal's notification settings.
- **Hidden thinking.** When thinking is hidden, the TUI omits the `Thinking...`
  placeholder and its spacing. Use `Ctrl+T` (or your `app.thinking.toggle`
  binding) to show thinking again; there is no hidden row to click. This does
  not change reasoning effort, message history, or context usage.
- **Presentation-only.** No tools or system-prompt sections are
  added or modified. Print, JSON, and RPC sessions do not install a custom
  footer; RPC clients continue receiving raw `setStatus` updates through Pi's
  extension UI protocol, and `/export` HTML session exports inherit the compact
  collapsed/expanded views for non-template tools (`codemode`, `grep`, `find`,
  `powershell`, `tool_search`, and MCP tools). Since HTML toggles only results,
  expanded results also include the full call for these tools.
- **Single footer owner.** Pi allows one custom footer at a time
  (`ctx.ui.setFooter`). Do not combine this package with another extension that
  replaces the footer.
- **Public host data.** Footer line 2 computes token, cache, Pi-reported
  cumulative cost (shown when positive regardless of credential or billing
  plan), context, and model state from Pi's public session and settings APIs.
  Host-internal fields not exposed to extensions (such as active virtual-model
  routing targets) are not displayed.

## Platform and requirements

Interactive (`tui`) presentation (plus HTML session export for non-template tool renderers);
uses Pi's public renderer, footer, session, and settings APIs with no external
binaries or network access. See the
[root compatibility matrix](../../README.md#compatibility) for verified Pi and
Node.js versions.
