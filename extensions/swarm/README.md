# Swarm

`/swarm <prompt>` asks your current agent to act as `@coordinator`: plan the
work, delegate technical tasks to named workers, check results, and report back
to you. If a worker exits unexpectedly, the coordinator should confirm that
conflicting commands have stopped, verify the results, and reassign only the
remaining work. If it cannot confirm a safe handoff, it should explain what's blocked.
This is guidance, not a tool restriction. You can explicitly ask the coordinator
to do the work itself.

Swarm uses [Subagents](../subagents/README.md) to run named workers as
persistent child Pi sessions. Workers collaborate with one another and
`@coordinator` through an append-only message board (`post` / `swarm_post`).
The coordinator should leave workers in `waiting` after reporting results and
use `post` to resume the same sessions on follow-up requests. Waiting workers
occupy concurrency slots but make no model calls.

## Usage

Included in [`@rchardx/pi-packages`](../../README.md#quick-start).

### Start, inspect, and stop a swarm

Start a swarm from an idle interactive editor with `/swarm <prompt>`:

```text
/swarm Refactor AST spans in src/parser.ts and align src/validator.ts in parallel.
```

`/swarm <prompt>` activates the `swarm` tool (`exposure: "model-only"`) for the
current session and submits the initial request to the coordinator (`ctx.isIdle()`
is required; while a run or compaction is active, `/swarm <prompt>` declines
without queuing). Before activation, `swarm` has `defaultActive: false` so
everyday single-agent chats and normal `subagent` usage are unaffected. While
`swarm` is active, Pi's status area shows `swarm: idle` (or live `working` /
`waiting` counts once workers are spawned), `prepareLoadout` hides direct
standalone `subagent*` declarations so the coordinator sees a single
multi-agent tool surface (active direct `subagent*` tools remain callable from
Codemode scripts), and `before_agent_start` maintains a sanitized
`<swarm_roster>` system-prompt section listing active worker names, roles, and
states (`starting`, `working`, `waiting`).

Continue chatting or steering the coordinator directly in Pi's main editor on
follow-up turns without repeating `/swarm`. Enter `/swarm` with no arguments to
inspect the swarm without starting a model turn or consuming board posts. RPC
returns a text summary with current activity for workers in the `working` state.
Generation phases and diagnostic previews stay out of board posts and the model's
`swarm` status results.

In the TUI, `/swarm` opens a live panel above the editor. Use Tab to switch
between **Workers** and **Board**.

- **Workers** shows each worker's state, role (if set), cycle time (including
  time in `waiting`), brief preview, and—while `working`—its current tool call,
  generation phase (`Thinking…` / `Responding…`), or last tool outcome. Press
  Enter for the full brief and previews of recent posts sent or received during
  this assignment. While `working`, the detail view also shows turns, tokens,
  recent activity and the latest completed assistant text as Markdown.
  Running calls or the current phase appear before completed calls, which
  are listed newest first. These values reset when the worker wakes.
  A selected worker that exits stays marked `left` with its original brief
  until you move the selection, even if another worker joins under the same name.
- **Board** shows the latest 16 posts, including assignments, with the newest
  selected initially. Each preview shows the sender, recipients, and message.
  Press Enter to read the full post as Markdown. New posts don't move your
  selection. If the selected post leaves the list, its ID stays marked until
  you move to another post.
- Use Up/Down, Page Up/Down, Home or End to select or scroll. In a long
  brief or post, the footer shows the visible line range when space permits.
  Esc returns to the list, then closes the panel and restores focus to the
  unchanged editor draft. The panel uses Pi's `tui.input.tab` and `tui.select.*`
  bindings.

If automatic peer wakeups pause, the footer shows `peers paused`. The panel
explains how to resume them: the coordinator must use `post` or `add`.

The TUI transcript groups coordinator calls with board activity, for example
`swarm ×4 (6 posts)`. Posts and board notices count separately from tool
calls. Press `Ctrl+O` (`app.tools.expand`) to inspect full briefs, messages,
the worker roster, posts and error details.

To stop one active worker or exit swarm mode directly from the prompt (with TUI
argument completion for `stop`, `all`, and live worker names):

```text
/swarm stop parser
/swarm stop
```

- `/swarm stop <worker>` (or `@<worker>`) waits for that worker's managed
  cancellation while keeping swarm mode active.
- `/swarm stop` (or `/swarm stop all`) runs a non-reentrant swarm teardown:
  concurrent stop calls share the same shutdown, new `/swarm <prompt>` starts
  and `swarm` tool calls are rejected until managed cleanup finishes for all
  live and already-stopping workers. Exiting clears the in-memory board and
  status indicator, deactivates `swarm`, and restores standalone `subagent*`
  tools for subsequent turns. Use `Esc` in TUI or host `abort` in RPC to
  interrupt an in-flight coordinator response itself.

### Shared board and `@` target routing

All swarm communication flows through an in-memory shared message board owned by
the root session (`#1 [coordinator -> @parser]`, `#3 [parser -> @validator]`,
`#4 [validator -> @coordinator]`):

- **Explicit, roster-validated `to` targets:** both coordinator `post` and
  worker `swarm_post` take an explicit `to` list (normalizing leading `@` and
  casing so `"@Parser"` and `"parser"` match alike, plus `"all"`, and
  `"coordinator"` from workers). Every recipient is validated against the live
  roster—typos, exited or killed workers, comma-joined strings, or
  self-only posts fail immediately with the current active member list rather
  than silently dropping wakeups, while message bodies can safely contain code
  tokens such as `@rchardx/pi-packages` or `@param`.
- **Targeted worker delivery and wave coordinator visibility:** each worker
  starts with only its own `brief` and, when addressed, receives only unseen
  posts targeting it directly (`@<name>`) or via `"all"`—unrelated peer-to-peer
  exchanges never enter its context, and unmentioned `waiting` workers stay
  asleep with zero token cost. The coordinator receives all unseen posts in
  board order. Automatic updates, user-started turns and `swarm({ action: "status" })`
  share one cursor. Read-only `/swarm` leaves it unchanged.
- **Direct worker-to-worker collaboration:** when `@parser` addresses
  `@validator`, the board immediately wakes or steers `validator` without
  requiring an intermediate coordinator LLM turn.
- **Safety invariants:**
  1. *Silent-turn auto-post:* if a worker enters `waiting` without a successful
     `swarm_post` that cycle, the board forwards its final assistant response
     to `@coordinator`. Even a peer-only post disables this fallback for the cycle.
  2. *Batched updates:* ordinary posts and individual completions do not wake
     the coordinator while other workers are busy. Once the wave settles, an
     idle coordinator wakes once for the unseen posts. A running coordinator
     receives updates at the next turn boundary. During manual maintenance
     (`/compact` or `/tree`), updates wait for the next coordinator turn.
  3. *Autonomous hop bound:* up to `16` consecutive worker-to-worker posts wake
     peers without coordinator input; when a `17`th post exceeds that budget,
     automatic peer wakeups pause and the coordinator wakes once in-flight
     worker turns settle to review the board (any subsequent coordinator `post`
     or `add` resets the budget and wakes all workers holding paused targeted
     posts).
  4. *Unexpected worker exit:* the board removes the worker from the roster and
     posts a `system -> @coordinator` notice with the exit summary. A failure
     or truncated response triggers an early batch without waiting for or
     interrupting other workers. The next batch contains only new posts.
     Stopping a worker on purpose does not trigger an early batch. Startup
     errors, including timeouts, fail `add` directly instead of posting an exit notice.

### Coordinator and worker tool contracts

In the coordinator session:

```typescript
swarm({
  action: "add",
  name: "parser",
  role: "explorer", // optional role from ~/.pi/agent/subagents.json
  brief: "Inspect AST span callers in src/parser.ts and coordinate changes with @validator.",
})

swarm({
  action: "post",
  to: ["parser", "validator"], // or ["all"]
  message: "Keep line/column fields 1-indexed.",
})

swarm({ action: "status" })
```

`swarm({ action: "kill", name: "parser" })` ends that worker's session.
Use it on request, for a stuck worker, or to free a needed slot. Adding the
same name starts a fresh session. Unlike `/swarm stop`, `kill` with `name: "all"`
stops every worker but keeps swarm mode and the board active.

Inside each worker session (`PI_SWARM_WORKER=<name>`):

- Workers do not register `swarm`, `subagent*`, or blocking `wait` tools.
- Workers receive a single board tool, `swarm_post({ to, message })`, alongside
  a `<swarm_worker>` prompt section; `swarm_post` validates recipients against
  the live roster and reports current active targets in both replies and error
  messages.
- Workers are asked to finish focused tasks in one cycle and split larger tasks
  into verifiable milestones. At a milestone, on completion, or when blocked,
  they use `swarm_post` to tell `@coordinator` what they finished, what they
  verified, and what remains. The same post can address peers who need to act.
- Ending the turn puts the worker in `waiting`. A follow-up post addressed to
  the worker resumes the same session with its existing context.

## Child environment, roles, and usage attribution

Swarm acquires the [Subagents host bridge](../subagents/src/bridge.ts) through
`pi.events`. The host launches a persistent child and returns a handle for
message delivery and cancellation. Only managed children provide the child
bridge that `swarm_post` uses to call the coordinator. Ordinary subagents
use parent messaging instead.

Workers inherit the coordinator's working directory, active
model/thinking defaults, project trust decision, CLI restrictions
(`--no-extensions`, `--no-mcp`, `--offline`, `--no-skills`,
`--no-context-files`, `--exclude-tools`, `--system-prompt`, and
`--append-system-prompt`), reloadable tool extensions, and optional role presets
from `~/.pi/agent/subagents.json` (`provider`, `model`, `thinking`, `tools`,
and `instructions`). `swarm_post` stays available even on restricted read-only roles.

- **Usage attribution:** assistant response usage and model-attributed child
  `UsageEntry` records are streamed over IPC and recorded on the coordinator
  session via `pi.appendUsage({ kind: "swarm", note })`, so `/session`,
  `get_session_stats`, Pi's built-in footer, and the [UI extension](../ui/README.md)
  reflect delegated swarm token and cost totals.
- **Shared filesystem:** workers share the working directory without automatic
  worktree isolation or rollback. A Bash command in a separate process group
  can keep writing after its worker exits.

## Lifetime and limits

Swarm workers require `tui` or `rpc` mode in the parent session on Linux or
macOS. In `print` and `json` sessions, `prepareLoadout` hides `swarm`
declarations and direct tool or command execution fails closed.

- Exiting Pi, starting `/new`, `/resume`, `/fork`, or `/reload`, running
  `/swarm stop [<worker>|all]`, or calling `swarm({ action: "kill", name })`
  requests termination of the targeted worker process group (`SIGTERM`,
  escalating to `SIGKILL` after `2s`). The subagent runner bounds its
  post-kill checks, so cleanup can finish while the OS still reports a
  descendant in the group.
- Swarm does not cap worker execution time or model turns. A stalled worker
  can hold a slot indefinitely, and a looping worker can keep spending tokens.
  Use `/swarm stop <worker>` to intervene. The [Subagents limits](../subagents/README.md#lifetime-cancellation-and-limits)
  on startup and message acknowledgement still apply.

| Limit | Value |
| --- | --- |
| Concurrent active workers per session | `8` (`starting` + `working` + `waiting`), also bounded by `subagents.json` `maxConcurrent` |
| Initial `brief` input | `31 KiB` UTF-8 (`31744` bytes), nonempty |
| Board `message` input (`post` / `swarm_post`) | `15 KiB` UTF-8 (`15360` bytes), nonempty |
| Retained board history in memory | `200` posts |
| Autonomous worker-to-worker post budget without coordinator input | `16` posts (pauses peer wakeups on the `17`th) |

A worker's brief enters board history only after startup succeeds, in its
original post order. The board keeps the latest 16 posts for status reports.
At capacity, it removes
the oldest earlier post whose named recipients have all accepted it or left.
If every earlier post still has a pending recipient, the oldest expires.
A successful post confirms that the board accepted it. Workers acknowledge
receipt before processing, and the coordinator consumes posts on delivery or
a `status` call.

## Platform and requirements

Requires Subagents in the same `tui` or `rpc` session on Linux or
macOS (macOS is unverified; Windows launches are rejected because process-tree
cleanup is not implemented). See the
[root compatibility matrix](../../README.md#compatibility) for verified Pi and
Node.js versions.
