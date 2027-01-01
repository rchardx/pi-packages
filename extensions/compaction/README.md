# Compaction

Automatic context maintenance for Pi. Replaces Pi's cold text-serialized
summarization with cache-preserving warm-prefix handoff compaction, trims heavy
or superseded tool outputs in place via `context_edit` when doing so avoids an
LLM pass without breaking a deep warm prompt cache, and spills elided tool
outputs to local `.log` files for on-demand recovery.

## Usage

Included in [`@rchardx/pi-packages`](../../README.md#quick-start).

The extension adds no model tools, slash commands, or configuration files. It
reads Pi's built-in `compaction` settings (`enabled`, `reserveTokens`,
`keepRecentTokens`, and `modelOverrides`) and operates automatically across
`tui`, `rpc`, `print`, and `json` sessions (including delegated
[subagents](../subagents/README.md) and [Swarm](../swarm/README.md) workers).

Manual `/compact` and `/compact <focus>` keep their native Pi meaning (in-place
session compaction) and automatically use warm-prefix handoff generation.

## Lifecycle behavior

### 1. Boundary tool-output reduction (`turn_end` Shake)

When a completed turn pushes projected context above `contextWindow - reserveTokens`:

- **Prompt-cache awareness:** uses `@earendil-works/pi-ai`'s
  `getPromptCacheTtlMs(model)` and the active branch's latest same-model
  response or `cache_warm` timestamp to check whether the prompt cache is warm.
  - **Warm cache:** candidates are restricted to the recent tail (`<= 16,000`
    post-candidate tokens and within Anthropic's 14-position lookback margin) so
    older cached prefixes are never invalidated before a handoff pass.
  - **Cold or uncached models:** candidates span the active post-compaction
    branch while protecting the most recent `16,000` tokens from full elision.
- **Signature and pairing safety:** only `toolResult` message contents are
  replaced via `ContextEditEntryDraft` (`assistant` reasoning signatures and
  `toolCall` arguments are never mutated, and tool call/result pairing stays
  intact).
- **Protected tool results:** `ask` answers, `SKILL.md` reads, and recovery
  reads of previously spilled `.log` files are never trimmed.
- **Reduction stages:**
  1. Superseded `read` outputs (where a newer complete `read` or identical range
     `read` of the same path exists in context) become
     `[Superseded by a newer read of this file]`.
  2. Tool outputs `>= 400` estimated tokens are structurally compacted to head
     lines, tail lines, and high-signal anchor lines (errors, diff headers,
     headings, top-level declarations) with a recovery path, escalating older
     non-tail outputs to single-line placeholders only when needed to reach the
     recovery band.
- **Commit gate:** edits and spill files are committed only when Shake reclaims
  at least `max(4,000, 20% of projected context)` tokens **and** drops context
  to `<= 80%` of the trigger threshold. Otherwise zero files and zero
  `context_edit` entries are written so the warm cache remains intact for
  `session_before_compact`.

### 2. Warm-prefix handoff (`session_before_compact`)

For `threshold` and `manual` compactions:

- Reuses the live projected conversation prefix (structured `SystemMessage`
  sections, tool declarations including `codemode: "only"` hidden-declaration
  filtering, prior `<handoff>` replay framing, and `blockImages` filtering) and
  appends an imperative structured handoff prompt (`## Goal`,
  `## Constraints & Preferences`, `## Progress`, `## Key Decisions`,
  `## Critical Context`, `## Next Steps`, plus optional `/compact <focus>`).
- Streams via `ctx.modelRegistry.streamSimple` over SSE with the session's
  cache key, `disableContinuation: true` (leaving Anthropic message threads and
  Codex WebSocket continuation untouched), and `toolChoice: "none"` (retrying
  once with `"auto"` if a provider rejects `"none"`). Anthropic models retain
  their default `maxTokens` so `thinking.budget_tokens` cache keys stay aligned.
- Validates that generation completed without `error` or `length` truncation and
  contains a `## Goal` section, appends `<read-files>` and `<modified-files>`,
  and persists clean Markdown in `CompactionEntry.summary` (`Ctrl+O` and
  `/export` readable).
- On subsequent requests, `context` frames handoff-authored compaction entries
  in `<handoff>...</handoff>` working-memory instructions; non-handoff
  compaction entries retain Pi's default `<summary>` framing.

### 3. Overflow rescue and fallback

- **`reason === "overflow"`:** when the live prefix already exceeds the context
  window, heavy `toolResult` messages (`>= 400` tokens) inside
  `messagesToSummarize` (and `turnPrefixMessages` on split turns) are spilled to
  a recovery `.log` file and compacted in memory before running standalone
  summarization so the recovery request itself does not overflow.
- **Fallback to Pi default compaction:** if the live window has insufficient
  headroom for a warm-prefix handoff, if the model returns malformed or
  truncated output, or if standalone overflow summarization fails without user
  cancellation, the handler returns `undefined` so Pi's built-in compaction
  takes over. Pressing `Escape` (`signal.aborted`) cancels immediately without
  falling back.

## Spill artifacts

Each Shake or overflow-trim pass writes at most one numbered multi-region log
file (`1.log`, `2.log`, ...) that the model can inspect on demand with `read` or
`grep`:

- **Persisted sessions:** `<sessionDir>/<sessionFileStem>-artifacts/<N>.log`
  beside the session `.jsonl` file, surviving `/resume` and `/tree`.
- **In-memory sessions (`--no-session`, such as subagents):**
  `<os.tmpdir()>/pi-compaction-<sessionId>-<suffix>/<N>.log`, removed on
  non-reload `session_shutdown` and process exit.

## Platform and requirements

Uses Pi's built-in session, extension boundary, and model-registry APIs with no
external dependencies or extra credentials. See the
[root compatibility matrix](../../README.md#compatibility) for verified Pi and
Node.js versions.
