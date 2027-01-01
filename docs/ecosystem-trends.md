# Ecosystem Trends and Capability Radar

Scope radar tracking upstream [Pi](https://github.com/earendil-works/pi), peer
coding harnesses, protocols, and model/tool APIs to decide what `pi-packages`
should maintain, delegate to Pi, hold, or reject (see
[CONTRIBUTING.md](../CONTRIBUTING.md#feature-proposal-principles)).

- **Signals:** `Introduced` (early, unproven) · `Strengthening` (multi-harness convergence) · `Attenuating` (simplifying or offloaded) · `Retired` (obsolete client pattern).
- **Stances:** `Maintain` / `Refine` / `Shrink` (in an existing extension or skill) · `Delegate to host` (use Pi, skills, or `bash`) · `Hold` (wait for real friction) · `Reject` (out of local package scope).

## Tracked baselines

| Layer | Sources | Baseline / watermark |
| --- | --- | --- |
| Upstream host | [`earendil-works/pi`](https://github.com/earendil-works/pi), [`badlogic/pi-skills`](https://github.com/badlogic/pi-skills) | Pi `1.12.0`, `pi-skills@90bb51c` (`2026-12-26T12:36:00Z`) |
| Peer CLIs | `anthropics/claude-code`, `openai/codex`, `CognitionAI/devin-cli`, `google-gemini/gemini-cli`, `anomalyco/opencode` | `2026-12-26T12:36:00Z` |
| Hybrid harnesses | Cursor (`cursor.com/changelog`), Google Antigravity (`antigravity.google/docs/changelog.md`) | `2026-12-26T12:36:00Z` |
| Protocols | `agentsmd/agents.md` (`d001185`), `agentskills/agentskills` (`83021e2`), `modelcontextprotocol`, `agent-client-protocol` | `2026-12-26T12:36:00Z` |
| Provider & web APIs | Anthropic, OpenAI, Google Gemini, DeepSeek, Exa, Parallel release notes and tool docs | `2026-12-26T12:36:00Z` |

## Capability matrix

| Domain | Signal | Pi `1.12.0` host | `pi-packages` stance |
| --- | --- | --- | --- |
| Pre-execution clarification | `Strengthening` | `ctx.ui` dialogs + OSC 7501; no model tool | **`Maintain`** in [`ask`](../extensions/ask/README.md) (`tui`/`rpc`, hidden in `print`/`json`) |
| Ephemeral side questions | `Strengthening` | Slash commands run during active turns + `pi.appendUsage()`; no built-in `/btw` | **`Maintain`** in [`btw`](../extensions/btw/README.md) (`tui` `/btw` inspector with warm-prefix reuse, read-only lookups, and in-memory topic follow-ups) |
| Hosted web search & fetch | `Strengthening` | None | **`Maintain`** in [`web-access`](../extensions/web-access/README.md) for opt-in text search and page extraction (Exa, Parallel, DeepSeek; no image search or chat-model wrappers) |
| Async shell & reactive wakeup | `Strengthening` | Foreground `bash`/`powershell` only; native Bash definition owns foreground execution and timeout diagnostics | **`Maintain`** in [`background`](../extensions/background/README.md) (extend Pi's Bash schema with `background: true`; provide `bash_cancel` and completion wakeup) |
| Steerable subagents | `Strengthening` | `pi.appendUsage()` (counted in `/session`, `/export`, `/share`), `ModelRuntime.dispose()`; no built-in subagent | **`Maintain`** in [`subagents`](../extensions/subagents/README.md) (isolated child sessions, live messaging, role overrides, usage attribution) |
| Shared-board worker swarms | `Strengthening` | `pi.events` + `pi.appendUsage()`; no coordinator | **`Maintain`** in [`swarm`](../extensions/swarm/README.md) (`/swarm` persistent workers and `@`-routed board over `subagents`) |
| Compact TUI presentation & telemetry | `Strengthening` | `pi.registerToolRenderer`, `ScrollView`, 2–3 line footer + `ctx.ui.setFooter`, incremental `getSessionName()`, cost-paced frames & lazy `ChildLines` reuse | **`Maintain`** in [`ui`](../extensions/ui/README.md) (single-line collapsed tool rows, `/context` & title telemetry, fixed 2-line footer with inline extension statuses) |
| Multi-step workflow playbooks | `Strengthening` | Native `SKILL.md` loader; no bundled workflows | **`Maintain`** in [`skills`](../skills/README.md) (`design-review`, `review-and-resolve`) |
| Programmatic tool composition | `Strengthening` | Native `builtin:codemode` (`api()` lookup, `codemode` prompt section, `ToolInfo.outputSchema`, `ToolDefinition.directCallError`, pending namespaces) | **`Delegate to host`**; expose `outputSchema` / `structuredContent` on data tools, keep blocking/UI orchestration `model-only` |
| Instruction & skill loading | `Strengthening` | Native `AGENTS.md` / `SKILL.md` discovery (realpath/case-deduped) | **`Delegate to host`**; no custom loaders or persona parsers |
| Session state, caching & compaction | `Strengthening` | Native message threads, delta patching, idle cache warming, `context_edit` & `compact()` | **`Maintain`** in [`compaction`](../extensions/compaction/README.md) (handoff generation & recoverable tool-output reduction); **`Delegate to host`** for cache warming, message threads, cut points, overflow summarization & recovery |
| Editor/headless protocols (ACP/RPC) | `Strengthening` | Native `rpc`/`json`/`print` modes, SDK, OSC 7501/7577 | **`Delegate to host`**; support `tui` + `rpc` in interactive extensions and hide cleanly in `print`/`json` |
| Codebase search | `Strengthening` | Built-in `grep`, `find`, `read`, `bash`; file tools try literal `@` and Unicode-space paths first | **`Delegate to host`** (paired with read-only subagents when broad); no local RAG/vector indexers |
| Session branching & resume | `Strengthening` | Native `/tree`, `fork`, OSC 7577 resume | **`Delegate to host`** |
| Upfront static MCP catalogs | `Attenuating` | Stateless MCP `2026-07-28`, `tool_search`, `0`-budget `codemode` + `api()` (non-blocking pending MCP namespaces; auto-routes undeclarable MCP schemas) | **`Delegate to host`**; keep package tool surfaces narrow |
| Workspace & OS sandboxing | `Strengthening` | Trust prompt + manual `git worktree` via `bash` | **`Hold`**; OS/network sandboxing belongs in the host/OS boundary |
| Automatic per-turn model routing | `Strengthening` | `ctx.modelRegistry.classify()`, `models.json` `classifier`/`image` declarations, `pi.registerVirtualModel()`, `Provider.getDefaultModelId()`, `rank`/`label` | **`Hold`**; explicit `subagents.json` role models cover deterministic tiering |
| Scheduled & persistent runs | `Strengthening` | Single-session runs | **`Hold`**; use bounded loops in `skills` and OS `cron`/`systemd` with `pi -p` |
| Local-to-cloud session handoff | `Strengthening` | Local sessions only | **`Reject`**; requires vendor cloud sandboxes |
| Agent-managed CLI LSP | `Strengthening` | Project CLI checks via `bash` | **`Reject`**; stateful LSP drifts across shell/formatter/subagent edits—use `rg` + `tsc --noEmit` |

## Updating this radar

Refresh when upgrading Pi, evaluating a new capability, or checking upstream deltas since the recorded watermarks:

1. Inspect changes since each layer's watermark, ignoring product, pricing, and UI churn.
2. Update the [Capability matrix](#capability-matrix) and `Pi <version>` column in place to reflect current state only (confirming stance changes with the maintainer); advance watermarks only for layers fully checked, and rely on Git history rather than an inline changelog.
