# Workflow skills

Both skills ship with [`@rchardx/pi-packages`](../README.md#quick-start).
Invoke them explicitly with `/skill:<name>`.

## Skills

| Skill | Surface | Summary |
| --- | --- | --- |
| [design-review](design-review/SKILL.md) | `/skill:design-review` (`disable-model-invocation: true`) | Interactive pre-implementation design review that challenges weak premises, settles consequential trade-offs via `ask`, and delivers a concise settled brief without modifying files |
| [review-and-resolve](review-and-resolve/SKILL.md) | `/skill:review-and-resolve` (`disable-model-invocation: true`) | Independent blind PR/MR reviews, root-cause fixes for verified blockers, and tests as executable specifications |

## Runtime modes and configuration

- **`tui` and `rpc` modes:** [`ask`](../extensions/ask/README.md) and
  [`subagents`](../extensions/subagents/README.md) support
  `/skill:design-review` and `/skill:review-and-resolve`.
- **`print` and `json` root sessions:** `ask` and `subagent*` declarations are
  hidden; both bundled skills are explicit interactive workflows
  (`disable-model-invocation: true`).
- **Web tools:** [Web Access](../extensions/web-access/README.md) enables
  `web_search` and `web_fetch` independently through `~/.pi/agent/web-access.json`.
- **PR review prerequisites:** `/skill:review-and-resolve` requires a clean Git
  working tree checked out on an open PR. Optionally configure a `reviewer` role
  in `~/.pi/agent/subagents.json` (honors `--agent-dir` and
  `PI_CODING_AGENT_DIR`) to route reviews to a dedicated model or thinking level
  (falls back to a general-purpose `subagent` when omitted):

```json
{
  "roles": {
    "reviewer": {
      "description": "Independent code reviewer",
      "provider": "openai",
      "model": "gpt-6.3-astra",
      "thinking": "medium"
    }
  }
}
```

Omitting `tools` restrictions keeps the reviewer flexible for codebase
investigation and targeted checks while instructed not to modify files or Git
state.

## Platform and requirements

Pure Markdown skills with no runtime dependencies; runtime requirements follow
the extensions active in the session (`ask`, `subagents`, and optional
`web-access`). See the [root compatibility matrix](../README.md#compatibility)
for verified Pi and Node.js versions.
