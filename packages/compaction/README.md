# @rchardx/pi-compaction

Global context compaction threshold for Pi across models, root sessions,
delegated subagents, and persistent swarm workers.

## Overview

Pi's built-in auto-compaction triggers from each model's ceiling
(`contextTokens > contextWindow - reserveTokens`), requiring per-model
`reserveTokens` overrides to compact large-window (for example `1M`) models
earlier without breaking smaller (`128k`–`200k`) models.

`@rchardx/pi-compaction` adds a single user-level token threshold in
`~/.pi/agent/compaction.json`, managed interactively with `/autocompact`:

$$\text{effectiveTrigger} = \min(\text{thresholdTokens},\ \text{contextWindow} - \text{reserveTokens})$$

- **Unset by default (`thresholdTokens: null`):** when `compaction.json` is
  absent or set to `null`, Pi's native `contextWindow - reserveTokens` behavior
  applies unchanged.
- **Safe across model switches:** when `thresholdTokens` is set (for example
  `400000`), models with larger native ceilings (`1M`) compact once projected
  context exceeds `400k`, while smaller models (`200k`) continue compacting at
  their tighter native `contextWindow - reserveTokens` ceiling (`184k`).
- **Single auto-compaction toggle:** honors Pi's `compaction.enabled` setting
  (and per-model `reserveTokens` / `keepRecentTokens` overrides).

## Configuration and `/autocompact`

Configure `~/.pi/agent/compaction.json` (honoring `--agent-dir` and
`PI_CODING_AGENT_DIR`), or use `/autocompact` to inspect and persist updates
atomically:

```json
{
  "thresholdTokens": 400000
}
```

```text
/autocompact        # Show configured threshold, effective trigger, and current tokens
/autocompact 400k   # Save {"thresholdTokens": 400000} (accepts integers or k/m suffixes)
/autocompact off    # Save {"thresholdTokens": null} (restore native model window ceiling)
```

Configuration is re-read on demand so edits apply immediately without `/reload`,
and updates from `/autocompact` notify `@rchardx/pi-statusline` in place.

## Lifecycle and mode coverage

- **Continuing turns:** in every mode, the extension checks the projected
  context at `turn_end` when tool results, queued messages, or an earlier
  extension request another model response. It uses Pi's `compact()` and
  commits a boundary draft before the next request. Edits already in the
  boundary preview apply to both the token estimate and the summary.
- **Final replies:** `tui`, `rpc`, and persistent swarm workers also compact
  at `turn_end`, before later handlers can continue the run or announce a
  waiting worker. One-shot subagents, `print`, and `json` skip final replies
  with no visible continuation. Managed children forward committed compaction
  usage to the parent alongside ordinary assistant usage.
- **Cancellation and hooks:** boundary summaries use the active run's abort
  signal and provider retry and timeout settings. Cancelling stops the run
  and discards the pending summary. These summaries do not enter Pi's
  standalone compaction UI or invoke `session_before_compact`. Pi retains
  control of manual, native-threshold, and overflow compaction.
- **Failure guards:** skips empty or non-compactable prefixes and pauses
  threshold summaries after three consecutive failures until a successful
  native compaction, a new session, or an `/autocompact` update.

## Platform and requirements

Works in `tui`, `rpc`, `print`, and `json` modes across Linux, macOS, and
Windows using Pi's public session, model registry, and compaction APIs. See the
[root compatibility matrix](../../README.md#compatibility) for verified Pi and
Node.js versions.
