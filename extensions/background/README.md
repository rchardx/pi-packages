# Background

Background execution for Pi's `bash` tool with reactive completion
notifications. Pass `background: true` to let long commands or servers run
without blocking the turn: Pi receives a `job_id` immediately and is woken with
the exit code and output tail when the job finishes.

## What changes

This extension replaces Pi's built-in `bash` tool with a same-named override that
adds an optional `background` parameter, and registers `bash_cancel` for
stopping running background jobs in interactive (`tui`) and RPC sessions:

- **Foreground calls (`background` omitted or `false`)** use Pi's built-in
  `bash` parameters and execution, including output truncation, temp-file
  handling, `timeout`, and `Esc` cancellation. Both modes use Pi's configured
  shell, command prefix, working directory and session environment.
- **Explicit background calls (`background: true`)** in `tui` and `rpc` modes
  return `{ job_id }` immediately while the command runs in its own process
  group. Up to **16** background jobs may run concurrently per session.
- **`bash_cancel({ job_id })`** stops one running background job owned by the
  current session, waits for process-tree cleanup, and returns the command
  summary and captured output tail without emitting a `bash-job:notification`
  wake-up.

When a background job finishes on its own (or hits an explicit `timeout`), Pi
receives a `bash-job:notification` message with the exit status, duration and
sanitized output tail. An idle session resumes automatically. If Pi is busy,
the TUI footer counts undelivered results alongside running jobs, for example
`background: 2 running · 3 done · 1 failed`. Timeouts and errors count as failed;
aborted results count as cancelled. Each result leaves the count when Pi takes
its notification. The model receives the results at the next turn boundary,
without interrupting the current request.

In the TUI transcript, `bash` calls count as regular operations. The
asynchronous activity row shows `bash_cancel` on its own or beside completions:
`background ×7 (cancel ×2)` means seven completion notifications and two
stop requests. Press `Ctrl+O` (`app.tools.expand`) to see
each job ID, outcome, command summary, elapsed time, error and captured tail.
A cancellation measures the stop request; a completion measures the job's
lifetime.

Each background job retains the last **64KiB** of sanitized UTF-8 output in a
fixed circular buffer (no automatic background log files are written to disk);
notifications and cancellation results include up to the last **40 lines / 4,000
characters** with terminal escape and control sequences stripped across UTF-8
stream chunks and `CR`/`CRLF` progress updates normalized to newlines. To keep
a full log, redirect `stdout`/`stderr` to a file in the shell command itself
(for example `npm run dev > /tmp/dev.log 2>&1`) and inspect it with `read` or
`grep`.

## Usage

Included in [`@rchardx/pi-packages`](../../README.md#quick-start).

### Inspect and stop running jobs

While jobs are running, Pi's status area shows `background: N running`. The
count updates on lifecycle changes and clears when no jobs remain or the session
shuts down. RPC clients receive the corresponding status update.

Enter `/background` to inspect this session's running jobs without starting
a model turn. In the TUI, a full-width picker above the editor shows each
command and its last nonblank output line:

```text
── Background ───────────────────────────────────── 2 running ──
› npm run build                                            1m23s
    bg_6f6bb444 · Compiling…

  npm test                                                   18s
    bg_a812c903 · No output yet.
── escape close · enter view · up/down select ──────────────────
```

Up/Down selects a job and scrolls as needed. Page Up/Down and Home/End
navigate longer lists. Enter follows the selected job's output. Esc returns
to the same selection; Esc again closes the picker. The list is a
snapshot that refreshes on return. If the selected job has exited, choose
another job. These actions use Pi's configured selection keys.

RPC receives the job list as text. With no running jobs, `/background`
displays `No background jobs running.`

To follow a job directly:

```text
/background tail bg_6f6bb444
```

In the TUI, either path opens the same live view of captured stdout and stderr.
Only the open detail refreshes as output arrives and elapsed time changes.
Buffered or redirected output may be absent.

- Scroll up to pause. Use Up/Down or Page Up/Page Down to scroll and Home to
  jump to the oldest retained output. **End resumes following.** While paused,
  the view flags new output and warns if the 64 KiB buffer discarded your place.
- If the job exits, times out or is stopped, the view keeps the final status,
  duration and captured output until you leave. Finished jobs are not archived.
- Esc closes a directly opened view. Closing never stops the job. Viewing does
  not change completion notifications or cause a manual stop to wake the model.

RPC receives a one-time text snapshot of the running job instead.

To stop a running job from the prompt or from the model:

```text
/background stop bg_6f6bb444
```

```typescript
bash_cancel({ job_id: "bg_6f6bb444" })
```

In interactive TUI mode, argument completion on `/background` suggests `tail`
and `stop`, then running job IDs with elapsed durations and single-line command
previews. Stopping a job kills its process tree (`SIGKILL` on Unix,
`taskkill /F /T` on Windows), updates the `background` status indicator, and
confirms the stop without waking the model.

## Behavior notes

- **`Esc` kills foreground commands only.** Interrupting a turn kills a
  foreground `bash` command as usual; an already-started background job runs
  independently of the turn and survives `Esc`. Completions arriving during an
  active run are delivered at the next turn boundary rather than queued as
  steering messages, completions arriving during an `Esc`-aborted run are
  recorded in the session without starting a new turn, and completions arriving
  during manual compaction or branch summarization on an idle session deliver
  with the next run or next completion.
- **Print and JSON modes have no background execution.** `background: true` and
  `bash_cancel` calls fail closed, while `prepareLoadout` hides top-level
  `bash_cancel` declarations without removing `bash_cancel` from the session's
  selected tools (preserving selection if resumed in `tui` or `rpc`), and
  `bash` switches its `<rules>` guidance to foreground-only in `print`/`json`
  sessions (including headless subagent and swarm worker processes). Both
  `bash` and `bash_cancel` carry `tui`/`rpc`-only backgrounding descriptions,
  including when surfaced through Codemode.
- **Session end kills jobs.** Quit, `/reload`, `/new`, resume, and fork all emit
  `session_shutdown`, which kills all remaining background jobs owned by the
  session and awaits process-tree exit before returning.
- **Structured output:** `bash`'s `outputSchema` accepts either the built-in
  foreground result or `{ job_id }` for a background launch; `bash_cancel`
  declares `{ job_id, command, output }`. Codemode scripts receive these
  structured objects directly.
- If another extension also replaces `bash`, the last one registered wins (Pi
  emits no warning). Do not combine this extension with other `bash` overrides.

## Platform and requirements

Process-tree cleanup uses Unix process groups (`SIGKILL`) on Linux and macOS
and `taskkill /F /T` on Windows (macOS and Windows are not continuously tested).
See the [root compatibility matrix](../../README.md#compatibility) for verified
Pi and Node.js versions.
