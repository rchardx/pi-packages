# BTW

[Install the package](../../README.md#quick-start) to ask ephemeral side
questions with `/btw` in interactive TUI sessions without appending messages to
the main conversation or interrupting an in-flight turn. The extension adds no
model tools or configuration files. In `rpc`, `print`, and `json` modes, `/btw`
notifies that it is interactive-only.

## Asking side questions and browsing history

- `/btw <question>` opens the above-editor inspector directly on the new topic
  and streams the answer. Pressing `Escape` while a request is running cancels
  the request and retains any partial text; pressing `Escape` once settled
  closes the panel and returns focus to the editor without interrupting an
  active main-session turn.
- `/btw` with no arguments opens the session's newest-first topic list (up to
  32 topics kept in memory). Select a topic to read its turns or ask a
  follow-up, press `Escape` to return to the list, and press `Escape` again to
  close. When no topics exist yet, `/btw` prints usage instructions.
- On a settled topic detail view, press `f` or `Enter` to open the single-line
  follow-up input (`Enter` submits, `Escape` cancels editing). The inspector and
  input follow Pi's configured keybindings. If you unbind cancel, `Escape`
  still cancels editing unless you assign it to an input or editor action.

Topic history lives strictly in memory for the active session and clears on
`/new`, `/resume`, `/fork`, `/reload`, and session shutdown.

## Warm-prefix projection and read-only lookups

Each `/btw` request reuses the active session projection (including `<handoff>`
compaction replay, hidden tool declarations, image-blocking rules, thinking
configuration, session ID, and provider retry/timeout settings) via SSE with
continuation disabled so provider thread state in the main conversation stays
untouched. When the main agent is mid-response, `/btw` attaches the current
streamed assistant text as `<in_flight_response>` inside the trailing `<btw>`
prompt without mutating the cached prefix. Before the first main turn, it builds
the system message from the current prompt and visible tools, retaining any
earlier shell output.

Local lookups are limited to Pi's built-in `read`, `grep`, `find`, and `ls`.
Each must be declared in the request and still active and visible when called.
Disabled tools and same-named extension overrides are unavailable. Lookups run
directly in the local working directory. Pi's command API does not run other
extensions' `tool_call` or `tool_result` hooks for these lookups.

There is no fixed round limit. Lookups stop on an answer, cancellation, error,
truncation, or context exhaustion. The window check uses the responding model
and counts fresh tool results on top of the reported usage.

Cleanly completed exchanges preserve their tool transcript for follow-ups on
the same physical model. After cancellation, failure, truncation, or a model
change, follow-ups use the visible questions and answers. Virtual selections
also use text history because each request can route to a different model.
The current image-blocking setting applies to the entire request, including
replayed tool results.

The inspector shows questions and Markdown answers. The header tracks
`Thinking…`, `Reading…`, `Responding…`, and completion status. Each LLM round
with reported usage contributes to session totals through
`pi.appendUsage({ kind: "btw" })`.
