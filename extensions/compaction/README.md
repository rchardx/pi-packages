# Compaction

[Install the package](../../README.md#quick-start) to enable automatic context
maintenance in TUI, RPC, print and JSON sessions. The extension uses Pi's
`compaction` settings, including model overrides. It adds no commands, tools or
configuration files. Manual `/compact` and `/compact <focus>` remain available
when automatic compaction is disabled.

## Reducing tool output

After a completed turn, Pi's context usage must exceed
`contextWindow - reserveTokens` before the extension considers a reduction.
If the model advertises a prompt cache lifetime or the response reports cache
reads or writes, only the current batch of tool results is eligible. These
results have yet to enter a request. Otherwise earlier results in the active
projection are also eligible, oldest first.

A digest keeps the beginning, end and selected diagnostic or structural lines
of text outputs of at least 400 estimated tokens. Each digest starts with a
recovery path and region number. The extension leaves images, answers from
`ask`, skill instructions, reads of recovery logs and previously edited results
alone. Repeated reads are treated separately, even for the same path.

Pi recomputes context size after a `context_edit`. The extension uses the same
estimate of the current system message and projected conversation to evaluate
the actual replacements. It commits only when the reduction saves at least
4,000 estimated tokens and 20% of that projection, and leaves at most 80% of
the trigger threshold. Otherwise Pi handles compaction as usual. These are
local policy thresholds. Provider token counts can differ from estimates.

## Handoff and fallback

For manual and threshold compaction, the extension appends a handoff request
to the active session projection. It uses Pi's resolved hidden tool list,
image blocking setting, session ID, thinking settings and default tool choice.
It uses SSE with continuation disabled so the side request leaves the live
provider thread alone. Prefix reuse depends on the provider. Other extensions'
request-time transformations are outside the session projection.

Only a completed text response with a populated `## Goal` and no tool calls
becomes a handoff. Pi retains the recent tail according to `keepRecentTokens`.
The checkpoint carries cumulative read and modified file lists and replays as
`<handoff>` working memory. Native summaries keep Pi's usual framing.

Pi generates its own summary when there is no current prompt loadout (for
example, immediately after resume), a forced prompt replaces the transcript
prompt, space is insufficient, or the handoff fails. Cancellation ends the
attempt without another request.

For overflow recovery the extension applies the same digest rules to the
history and split-turn prefix Pi has selected for summarization. Pi's
`compact()` generates the summary and the extension appends the recovery path.
Pi's own summary input limits still apply.

## Recovery logs

Use `read` or `grep` with the path in the digest to inspect the original text.
Each successful reduction writes one private, uniquely named `.log` file
containing numbered regions. A failed write leaves the original input intact.

- Persistent sessions keep logs beside the session file under
  `<sessionFileStem>-artifacts/`. Keep this directory with the session.
- In-memory sessions use a private temporary directory, removed at session
  shutdown or process exit. Reload preserves access to existing logs.

Logs can contain sensitive tool output. New directories use owner-only access
and files use mode `0600` on POSIX systems.
