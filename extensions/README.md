# Extensions

[Install `@rchardx/pi-packages` once](../README.md#quick-start). The root
[`package.json`](../package.json) lists eight independent entrypoints in
`pi.extensions` and loads the [workflow skills](../skills/README.md) from
`./skills`. Do not register the extension directories separately.

| Guide | Entrypoint | Session modes | Configuration |
| --- | --- | --- | --- |
| [Ask](ask/README.md) | [`ask/index.ts`](ask/index.ts) | `tui`, `rpc`; hidden in `print` and `json` | None |
| [Background](background/README.md) | [`background/index.ts`](background/index.ts) | Background jobs and `bash_cancel` in `tui` and `rpc`; foreground `bash` only in `print` and `json` | None |
| [BTW](btw/README.md) | [`btw/index.ts`](btw/index.ts) | `tui` only | None |
| [Compaction](compaction/README.md) | [`compaction/index.ts`](compaction/index.ts) | `tui`, `rpc`, `print`, `json` | Uses Pi's `compaction` settings |
| [Subagents](subagents/README.md) | [`subagents/index.ts`](subagents/index.ts) | `tui`, `rpc` on Linux and macOS | Optional `subagents.json` for limits and roles |
| [Swarm](swarm/README.md) | [`swarm/index.ts`](swarm/index.ts) | `tui`, `rpc` with Subagents on Linux and macOS | Uses the same `subagents.json` |
| [UI](ui/README.md) | [`ui/index.ts`](ui/index.ts) | `tui`, plus HTML export for non-template tool renderers | None |
| [Web Access](web-access/README.md) | [`web-access/index.ts`](web-access/index.ts) | `tui`, `rpc`, `print`, `json` | `web-access.json` and provider API keys required to enable tools |

Configuration files live in Pi's agent directory (`~/.pi/agent` by default;
`--agent-dir` overrides `PI_CODING_AGENT_DIR`). See the [compatibility matrix](../README.md#compatibility)
for verified Pi and Node.js versions.
