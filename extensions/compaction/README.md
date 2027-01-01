# Compaction

[Install the package](../../README.md#quick-start) to enable automatic context
maintenance in TUI, RPC, print and JSON sessions. The extension uses Pi's
`compaction` settings, including model overrides. It adds no commands, tools or
configuration files. Manual `/compact` and `/compact <focus>` remain available
when automatic compaction is disabled.

## Reducing tool output

After a completed turn, Pi's context usage must exceed
`contextWindow - reserveTokens` before the extension considers a reduction.
Pi reports the window of the model that answered the turn and resolves
the reserve for the selected model, including virtual selections.
If the response reports cache reads or writes, only the current batch of tool
results is eligible. These results have yet to enter a request. Otherwise
earlier results in the active projection are also eligible, oldest first.

A digest keeps the beginning, end and evenly sampled diagnostic or structural
lines of text outputs of at least 400 estimated tokens. Each digest starts with
a recovery path and region number. The extension leaves images, answers from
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
to the active session projection. It uses Pi's hidden tool list at the start of
the run, image blocking setting, session ID, thinking settings, provider
timeout and retry limits, and default tool choice.
It uses SSE with continuation disabled so the side request leaves the live
provider thread alone. Prefix reuse depends on the provider. Other extensions'
request-time transformations and changes to visibility that leave the active
tool names unchanged are outside the session projection.

Only a completed text response with a populated `## Goal` and no tool calls
becomes a handoff. Pi retains the recent tail according to `keepRecentTokens`.
The checkpoint carries cumulative read and modified file lists and replays as
`<handoff>` working memory. Native summaries keep Pi's usual framing.

Pi handles overflow recovery and compaction for virtual models. It also
generates its own summary when there is no current prompt loadout (for
example, immediately after resume or after an in-run tool-set change), a
forced prompt replaces the transcript prompt, space is insufficient, or the
handoff fails. Cancellation ends the attempt without another request.

## Recovery logs

Use `read` or `grep` with the path in the digest to inspect the original text.
Each successful reduction writes one private, uniquely named `.log` file
containing numbered regions. A failed write leaves the original input intact.

- Persistent sessions keep logs beside the session file. For example,
  `abc.jsonl` uses `abc-artifacts/`. Forks can still reference that directory.
  Pi does not remove it when deleting the session file.
- Sessions without a file write `pi-compaction-<uuid>.log` directly in the
  system temporary directory. Links survive cloning and reload until the
  files are removed by the user or the system.

Logs can contain sensitive tool output. New directories use owner-only access
and files use mode `0600` on POSIX systems.
