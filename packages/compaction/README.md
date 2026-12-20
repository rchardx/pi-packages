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

- **Mid-turn step boundaries (`turn_end`):** across `tui`, `rpc`, `print`,
  `json`, `@rchardx/pi-subagents`, and `@rchardx/pi-swarm`, whenever a completed
  turn will continue into another model request (for example after tool results
  or queued messages) and projected context exceeds the global threshold, the
  extension summarizes the prefix via Pi's `compact()` and commits a boundary
  `CompactionEntryDraft` before the next request without aborting the active run.
- **Persistent swarm workers (`agent_before_settle`):** workers compact before
  entering `waiting` so the next `@worker` board turn starts with compacted
  context; summarization usage in child processes is attributed through
  `pi.appendUsage({ kind: "compaction", ... })`.
- **Idle settlement (`agent_settled` in `tui`/`rpc`):** if a final non-tool
  assistant reply pushes context past the threshold, the extension triggers Pi's
  native `ctx.compact()` once idle (after deferred settlement wakeups), reusing
  Pi's interactive progress indicator, `Escape` compaction cancellation, and
  input queue buffering. One-shot `subagent`, `print`, and `json` runs skip
  post-final-reply compaction on exit.
- **Loop and failure guards:** skips empty/non-compactable prefixes, avoids
  re-triggering on the same session leaf after cancellation, and trips a
  3-failure circuit breaker until a subsequent compaction succeeds or `/autocompact`
  is updated.

## Platform and requirements

Works in `tui`, `rpc`, `print`, and `json` modes across Linux, macOS, and
Windows using Pi's public session, model registry, and compaction APIs. See the
[root compatibility matrix](../../README.md#compatibility) for verified Pi and
Node.js versions.
