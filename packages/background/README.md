# @rchardx/pi-background

Background execution for Pi's `bash` tool with reactive completion
notifications. Pass `background: true` to let long commands or servers run
without blocking the turn: Pi receives a `job_id` immediately and is woken with
the exit code and output tail when the job finishes.

## What changes

This package replaces Pi's built-in `bash` tool with a same-named override that
adds an optional `background` parameter, and registers `bash_cancel` for
stopping running background jobs in interactive (`tui`) and RPC sessions:

- **Foreground calls (`background` omitted or `false`)** delegate directly to
  Pi's built-in `bash` tool with identical output truncation, temp-file
  handling, `timeout`, and `Esc` cancellation.
- **Explicit background calls (`background: true`)** in `tui` and `rpc` modes
  return `{ job_id }` immediately while the command runs in its own process
  group. Up to **16** background jobs may run concurrently per session. Print
  and JSON modes support foreground execution only (`bash` and `bash_cancel`
  descriptions state `tui`/`rpc`-only backgrounding, `prepareLoadout` hides
  top-level `bash_cancel` declarations while `codemode` still lists callable
  tools with that mode restriction, and background/cancel calls fail closed).
- **`bash_cancel({ job_id })`** stops one running background job owned by the
  current session, waits for process-tree cleanup, and returns the command
  summary and captured output tail without emitting a `bash-job:notification`
  wake-up.

When a background job finishes on its own (or hits an explicit `timeout`), Pi
receives a `bash-job:notification` message (rendered as a compact, collapsible
card in the TUI) with the exit status, duration, and sanitized output tail, and
resumes automatically.

Each background job retains the last **64KiB** of sanitized UTF-8 output in a
fixed circular buffer (no automatic background log files are written to disk);
notifications and cancellation results include up to the last **40 lines / 4,000
characters** with 7-bit terminal escape/control sequences (and decoded Unicode
C0/C1 controls) stripped across UTF-8 stream chunks and `CR`/`CRLF` progress
updates normalized to newlines. When a workflow needs live server logs or full
untruncated output, redirect `stdout`/`stderr` to a file in the shell command
itself (for example `npm run dev > /tmp/dev.log 2>&1`) and inspect it with
`read` or `grep`.

## Usage

Installed as part of the `pi-packages` suite; see
[Installation and Nightly Snapshots](../../docs/installation.md) for local
checkout and nightly snapshot setup.

### Inspect and stop running jobs

While jobs are running, Pi's status area shows `background: N running`. The
count updates on lifecycle changes and clears when no jobs remain or the session
shuts down. RPC clients receive the corresponding status update.

Enter `/background` in Pi to show a read-only snapshot of this session's running
background jobs without starting a model turn:

```text
Background jobs · 2 running

bg_6f6bb444  running  1m23s
  npm run build

bg_a812c903  running  18s
  npm test
```

With no running jobs, `/background` displays `No background jobs running.`

To stop a running job from the prompt or from the model:

```text
/background stop bg_6f6bb444
```

```typescript
bash_cancel({ job_id: "bg_6f6bb444" })
```

In interactive TUI mode, argument completion on `/background` suggests `stop`
and running `bg_<hex>` job ids with elapsed durations and single-line command
previews. Stopping a job kills its process tree (`SIGKILL` on Unix,
`taskkill /F /T` on Windows), updates the `background` status indicator, and
confirms the stop without waking the model.

## Behavior notes

- **`Esc` kills foreground commands only.** Interrupting a turn kills a
  foreground `bash` command as usual; an already-started background job runs
  independently of the turn and survives `Esc`.
- **Print and JSON mode have no background execution.** `background: true` and
  `bash_cancel` calls are rejected, and top-level `bash_cancel` declarations are
  hidden via `prepareLoadout` (preserving tool selection if the session resumes
  in `tui` or `rpc`; under `codemode.mode: "only"`, `codemode` still lists
  callable tools with their `tui`/`rpc`-only description).
- **Session end kills jobs.** Quit, `/reload`, `/new`, resume, and fork all emit
  `session_shutdown`, which kills all remaining background jobs owned by the
  session and awaits process-tree exit before returning.
- **Structured output:** `bash`'s `outputSchema` accepts either the built-in
  foreground result or `{ job_id }` for a background launch; `bash_cancel`
  declares `{ job_id, command, output }`. Codemode scripts receive these
  structured objects directly.
- If another extension also replaces `bash`, the last one registered wins (Pi
  emits no warning). Do not combine this package with other `bash` overrides.

## Compatibility

With **Pi 1.8.0 on Linux**, package discovery, extension loading, foreground
delegation, background job execution, cancellation, and notifications were
verified on **Node 22.19.0 and 26.13.1**. Process-tree cleanup also covers macOS
(process groups) and Windows (`taskkill /T`), though those platforms are not
continuously tested.
