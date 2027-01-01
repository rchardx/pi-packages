# Subagents

Background task delegation for Pi. Children start with fresh conversation
context, can edit files and run commands in the shared working directory, and
report back automatically while the parent continues independent work.

## Usage

Included in [`@rchardx/pi-packages`](../../README.md#quick-start).

Ask Pi to delegate a concrete task, for example:

> Have a subagent implement config validation and run the relevant tests while
> you investigate the documentation changes.

The model calls these tools directly:

```typescript
subagent({
  task: "Inspect authentication middleware in src/auth.ts and report its constraints with file and line references.",
  role: "explorer", // optional: a role configured in subagents.json
})

subagent_list({})
subagent_send({ to: "<full UUID returned by subagent>", message: "Answer a question or correct the task." })
subagent_wait({ timeoutSeconds: 120 })
subagent_wait({ all: true, timeoutSeconds: 1800 }) // wait for every child
subagent_wait({ ids: ["<full UUID>", "<full UUID>"], all: true }) // wait only for specific children

subagent_cancel({ id: "<full UUID returned by subagent>" })
```

Each launch returns a full UUID after the child has loaded and is ready to work.
Completion arrives automatically as a `subagent:result` message:
an idle parent wakes automatically, and a busy parent receives the report
after its current turn without preempting running tools. Do not poll or use sleep loops. See
[Delivery to the root session](#delivery-to-the-root-session) for host event
details.

`subagent`, `subagent_list`, `subagent_send` (root and child), and
`subagent_cancel` declare an `outputSchema` and `structuredContent`
(`{ id, role? }`, `{ agents }` with `{ id, role?, elapsedMs, task }` where
`task` is a single-line summary up to 120 chars, `{ to }`, and
`{ id, status, report, requests, tokens }`) for Codemode scripts. Root and child
`subagent_wait` use `exposure: "model-only"` (without `outputSchema`) because
queued updates are delivered at turn boundaries.

### Inspect and stop running subagents

While children are running, Pi's status area shows `subagents: N running` (also
sent to RPC clients). Enter `/subagents` to inspect running children without
starting a model turn. In the TUI the live list opens above the editor
without covering the conversation:

```text
── Subagents ────────────────────────────────────── 2 running ──
› 550e8400                                       8 turns · 1m12s
    Implement config validation and run tests.
    … bash npm test (+1 more)

  6ba7b810 · explorer                              2 turns · 18s
    Review documentation changes.
    ✓ read README.md
── esc close · enter view · ↑↓ select ──────────────────────────
```

Each heading starts with a short ID and shows the role, model turn count
and elapsed time (including startup) when space permits.
Up/Down selects a child and scrolls as needed. Page Up/Down and Home/End
navigate longer lists. Press Enter for status, elapsed time, usage, recent
activity, the task preview and the latest completed assistant message as
Markdown. While the child runs, activity shows running calls or the current
generation phase first, then completed calls newest first. It retains up to
eight calls. Press End to reach the full UUID. Elapsed time updates on redraw
without polling. When the selected child finishes, its status, final usage,
report and elapsed time stay visible until you change selection or close the list.

Scroll long details with Up/Down, Page Up/Down, or Home/End. Esc returns to the
list or closes it without stopping a child. The inspector respects Pi's
`tui.select.*` bindings.

The list updates as children report discrete progress. It shows a running tool
and the number of other concurrent calls, the active generation phase
(`Thinking…` or `Responding…`), or the most recently finished tool (`✓` success,
`✗` error with a single-line diagnostic when available). Before any model or
tool activity it shows `Processing…`. Reasoning text and successful tool output
bodies are not shown. Use the full UUID for commands. RPC snapshots retain the
full UUID, running status, elapsed time, current activity summary, and task text.

Phase changes follow the start of each content block. The inspector updates
assistant text when a message ends. Shell failures show the exit code or final
status line, and Codemode failures show `Script failed`. These diagnostic
previews stay out of cancellation results and automatic completion reports.

With no running children it displays `No subagents running.` To stop a running
child from the prompt:

```text
/subagents stop 550e8400-e29b-41d4-a716-446655440000
```

In `tui` mode, argument completion suggests `stop` and running UUIDs with role,
elapsed time, and task preview. Stopping a child signals its process group,
records `cancelled` status, updates the status indicator, and confirms without
emitting `subagent:result` or waking an idle parent (an active `subagent_wait`
resolves once no targeted children remain active).

The TUI transcript groups calls and updates on the asynchronous activity
row, for example `subagent ×3 (wait ×2 · 2 results · 2 messages)`. A successful
`subagent` call means the child started, not that it finished. Incoming
messages and results count separately from launch and management calls.

Press `Ctrl+O` (`app.tools.expand`) to see full UUIDs, tasks, wait targets and
outcomes. A `subagent:message` shows both endpoints and the Markdown body.
A `subagent:result` includes elapsed time, model turn and token counts, and the
available report, including partial progress if the run was interrupted.
`(completion unconfirmed)` means the last update recorded the tool's start
but not its outcome. Do not assume the tool stopped when the child exited.

### Live session communication

The root session (`"main"`) and each running child can exchange messages
directly. Children cannot message one another and no message is broadcast.

- **Root session:** `subagent_list` lists running children (omitting finished or
  cancelled ones); `subagent_send` delivers a message to one running child by
  UUID; `subagent_wait` suspends the turn until a message or completion arrives,
  no targeted children remain, `timeoutSeconds` elapses, or the turn aborts.
  Pass `ids` to scope the wait to specific session UUIDs (unrelated updates stay
  queued; already-finished IDs are accepted; unknown or empty `ids` fail). With
  `all: true`, completions wait until every targeted child finishes while
  targeted child messages still wake early; timeouts report how many targeted
  children remain active (running or stopping).
- **Child session:** `subagent_send({ message })` messages the root session
  (sender stamped by runtime); `subagent_wait` waits for a root message;
  `subagent_list` is unavailable.

Delivery means the recipient accepted `subagent:message` for its next turn, not
that it has already processed it. If a child (including a waiting Swarm worker)
does not acknowledge a message from the parent within `30s`, the parent stops
that child as `failed`. Unconfirmed messages may have arrived, so the parent
does not resend them automatically.

**Terminal finality:** a final answer with no queued messages completes the
child and exits its process. Ordinary tool calls do not finish the task. If the
child needs a reply, it should call `subagent_wait` instead of answering.
Once a child exits it cannot receive further messages or be resumed. Late
sends racing normal settlement are either processed before settlement or
explicitly rejected. If execution is interrupted, an accepted message may
remain unprocessed.

### Delivery to the root session

Completion reports and child messages for `"main"` remain in the extension until
Pi can accept them (never in Pi's steering queue, so `clear_queue` or restoring
queued input does not drop them, and the inbox cap counts only undelivered child
messages):

- **Busy root:** updates append as `custom_message` session entries at the turn
  boundary (`entry_appended` in RPC/JSON) and continue the run.
- **Idle root:** the oldest update starts a run (`message_start` /
  `message_end`), with one additional pending update joining as an extra
  starting message and the rest following at the first turn boundary.
- **Aborted run:** pending updates are recorded in the session without starting
  another run.
- **Compaction or branch summary on an idle root:** arriving updates deliver
  with the next run or next update.
- Another extension that replaces the boundary entry list rather than extending
  it removes these updates; handoff is attempted once.

Children run headless, where messages steer directly into their active run.

## Boundaries and child environment

- **Fresh context and shared filesystem:** children do not see parent
  conversation history; include needed constraints and file references in
  `task`. Edits hit the shared working directory immediately with no automatic
  worktree isolation or rollback on failure/cancellation. Children treat root
  messages as task supplements; the root treats child messages and reports as
  agent outputs, not user instructions.
- **No recursive delegation:** ordinary children never register `subagent`,
  `subagent_cancel`, or `subagent_list`. Tool selection is not an OS security
  sandbox against arbitrary shell commands.
- **Process and resource reloading:** each child is a separate Node Pi CLI
  (`cli.js`) process with an in-memory session (`--no-session`). It reloads
  normal user/project configuration, active file-backed extensions, explicit
  `-e`/`--extension` sources, project trust, `--system-prompt` /
  `--append-system-prompt` (prompt files absolutized relative to the parent
  `cwd`), and CLI restrictions (`-ne`/`--no-extensions`, `--no-mcp`,
  `--offline`, `-ns`/`--no-skills`, `-nc`/`--no-context-files`,
  `-xt`/`--exclude-tools`, `--agent-dir`/`PI_CODING_AGENT_DIR`, `PI_OFFLINE`).
  Inline/SDK-only tools without reloadable paths fail launch; runtime-only
  provider/virtual-model registrations, API-key overrides, custom flags, and
  in-memory settings mutations are not copied.
- **Model, tools, and MCP:** children inherit the parent's model, thinking
  level, and selected tools unless overridden by a `role` (inherited and
  `+name`/`-name` modifier launches keep indirectly callable
  `deferred`/`codemode` tools and still-connecting pending namespaces callable
  without expanding direct declarations, whereas plain `tools` lists select only
  the named tools). When a child's selection includes neither MCP tools nor
  tools that reach other tools (or a plain `tools` list names no MCP tool), it
  starts with `--no-mcp`; otherwise it connects its own MCP servers
  asynchronously without blocking on slower pending namespaces (connection
  failures surface on tool calls, not launch). See
  [Pi's MCP documentation](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/mcp.md).
- **Usage attribution and privacy:** assistant response usage and
  model-attributed child `UsageEntry` records stream over IPC into
  `pi.appendUsage({ kind: "subagent", note })` (preserving usage forwarded
  before failures or cancellation). No hosted fallback is used, tasks are piped
  over IPC rather than CLI arguments (use prompt files for sensitive explicit
  CLI prompts), and no child transcripts or package-owned logs are persisted.

## Roles and settings

No roles are built in; omit `role` for a general-purpose child inheriting the
parent's model and tools. Optional `~/.pi/agent/subagents.json` (honors
`--agent-dir` and `PI_CODING_AGENT_DIR`) is re-read on each launch and before
parent runs to populate `<subagent_roles>`. A missing file uses defaults; an
invalid or unreadable file fails launch before starting a child.

```json
{
  "maxConcurrent": 8,
  "roles": {
    "explorer": {
      "description": "Fast read-only local codebase search.",
      "provider": "anthropic",
      "model": "claude-haiku-4-5",
      "thinking": "low",
      "tools": ["read", "grep", "find", "ls"],
      "instructions": "Explore the local codebase without modifying files, and cite exact file paths and line numbers."
    },
    "reviewer": {
      "description": "Independent code review.",
      "provider": "openai",
      "model": "gpt-6.3-astra",
      "thinking": "medium"
    }
  }
}
```

| Field | Default | Meaning |
| --- | --- | --- |
| `maxConcurrent` | `8` | Maximum concurrent children in a root session, including startups. |
| `roles` | `{}` | Standalone user-defined role presets; set an entry to `false` to disable it. |

Role names match `1`–`64` ASCII letters, digits, hyphens, or underscores
starting with a letter or digit. Unknown or empty `role` arguments fail before
launch. Each role object supports:

| Role field | Meaning |
| --- | --- |
| `description` | Optional single-line summary (`<=512` bytes) shown to the parent model. |
| `provider`, `model` | Optional model override; must be specified together with configured Pi auth. |
| `thinking` | Optional thinking level (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`). When a role overrides `provider`/`model` without `thinking`, Pi resolves per-model/global thinking defaults instead of inheriting the parent's level. |
| `tools` | Optional tool list following Pi's `--tools` rules: plain names replace the selection with only the named tools (`[]` disables all; starts with `--no-mcp` unless an MCP tool is named; include/omit `subagent_send`/`subagent_wait` explicitly), or `+name`/`-name` entries modify the inherited set (preserving indirect and pending namespaces). Cannot mix plain and modifier entries, use `*`, or enable parent-blocked or root management tools. |
| `instructions` | Optional role prompt (`<=16 KiB` UTF-8) appended separately from `task`. |

## Lifetime, cancellation, and limits

- **Modes:** requires `tui` or `rpc` in the root session. In `print` and `json`
  sessions, `prepareLoadout` hides top-level root tool declarations and prompt
  guidelines and `<subagent_roles>` is omitted (preserving tool selection on
  resume; callable `direct` tools remain visible to Codemode `api()` lookup and
  to `sections.codemode` under `codemode.mode: "only"`), while calls fail
  closed (`subagent`, `subagent_list`, `subagent_send`, and `subagent_wait`
  reject non-`tui`/`rpc` modes, and `subagent_cancel` rejects when no subagents
  belong to the session). Children themselves run in headless JSON mode.
- **Lifecycle and cleanup:** running children survive parent turn completion and
  `Esc`, but are cancelled on quit, `/new`, `/resume`, `/fork`, `/reload`, or
  parent IPC disconnect. Cancellation and post-exit cleanup target the child's
  process group (`SIGTERM`, escalating to `SIGKILL` after `2s`). A command in
  a separate group can outlive a crashed child and keep writing to shared files.
  Explicit cancellation suppresses `subagent:result`. `/subagents stop <id>`
  requires a running UUID; `subagent_cancel` also returns retained terminal records.
- **Execution:** after startup, there is no execution deadline or model turn cap.
  A looping child can keep spending tokens. A stalled child can hold a slot
  indefinitely, even after answering if an extension keeps the process alive:
  the parent waits for process cleanup before reporting completion. Inspect
  progress with `/subagents` and stop a child with `/subagents stop <id>`.
  A `subagent_wait` timeout ends the wait, not the task.
- **Terminal states:** `completed`, `failed`, `cancelled`, `timed_out`, and
  `limit_reached` (no hidden queue or whole-task automatic retry). `timed_out`
  indicates a startup timeout; `limit_reached` indicates a response truncated at
  the model's output limit. Empty or incomplete final answers are not `completed`.
  Incomplete runs retain request/token counts and bounded partial progress when available.

| Limit | Default |
| --- | --- |
| Concurrent children per root session | `8` (including startups; excess launches fail) |
| Task input | `32 KiB` UTF-8, nonempty |
| Role description / instructions | `512` bytes single-line / `16 KiB` UTF-8 |
| Message input | `16 KiB` UTF-8, nonempty |
| Queued unprocessed messages per recipient | `32` (excess sends fail without dropping accepted mail) |
| `subagent_wait` timeout | `120s` default; `3600s` max in root, `300s` max in child |
| Startup deadline | `90s` |
| Parent-to-child delivery acknowledgement | `30s` per message |
| Final child report | `32 KiB` UTF-8 (explicitly marked when truncated) |
| Diagnostic stderr retained per child | `4 KiB` |
| Retained terminal records per session | `256` (older IDs expire) |

## Platform and requirements

Requires a Node.js installation of Pi with its `cli.js` entrypoint (standalone
binaries are not verified) on Linux or macOS (macOS is unverified; Windows
launches are rejected because process-tree cleanup is not implemented). See the
[root compatibility matrix](../../README.md#compatibility) for verified Pi and
Node.js versions.
