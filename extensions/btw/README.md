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
  follow-up input (`Enter` submits, `Escape` cancels editing).

Topic history lives strictly in memory for the active session and clears on
`/new`, `/resume`, `/fork`, `/reload`, and session shutdown.

## Warm-prefix projection and read-only lookups

Each `/btw` request reuses the active session projection (including `<handoff>`
compaction replay, hidden tool declarations, image-blocking rules, thinking
configuration, session ID, and provider retry/timeout settings) via SSE with
continuation disabled so provider thread state in the main conversation stays
untouched. When the main agent is mid-response, `/btw` attaches the current
streamed assistant text as `<in_flight_response>` inside the trailing `<btw>`
prompt without mutating the cached prefix. On an empty session with no prior
turns, `/btw` builds the initial system message from the active prompt and
visible tool declarations.

Side turns may run as many rounds of local read-only lookups (`read`, `grep`,
`find`, `ls`, intersected with the tools already declared in the session
transcript) as needed until the model answers, cancels, errors, hits a `length`
stop, or exhausts the model context window. Any other tool call receives an
immediate read-only refusal result without modifying the workspace or session.

Cleanly completed turns preserve their full side-turn tool transcript for
follow-ups on the same model; after a cancelled, failed, or truncated turn—or
after a model switch—follow-ups fall back to replaying visible question and
answer text pairs. The inspector body shows only questions and rendered Markdown
answers while the header status tracks `Thinking…`, `Reading…`, `Responding…`,
and completion status. Each settled LLM round records token and cost usage
through `pi.appendUsage({ kind: "btw" })`.
