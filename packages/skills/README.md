# @rchardx/pi-skills

Zero-runtime-dependency workflow skills for the `pi-packages` suite.

## Usage

Installed as part of the `pi-packages` suite; see
[Installation and Nightly Snapshots](../../docs/installation.md) for local
checkout and nightly snapshot setup.

## Skills

| Skill | Surface | Summary |
| --- | --- | --- |
| [deep-research](skills/deep-research/SKILL.md) | `deep-research` / `/skill:deep-research` (model-invocable) | Read-only, evidence-backed technical research across local code and external primary sources, composing `subagents`, `ask`, and opt-in `web-access` when active in the session |
| [talk-through](skills/talk-through/SKILL.md) | `/skill:talk-through` (`disable-model-invocation: true`) | Interactive pre-implementation design discussion that surfaces meaningful unsettled details, confirms trade-offs via `ask`, and delivers a concise settled brief without modifying files |
| [review-and-resolve](skills/review-and-resolve/SKILL.md) | `/skill:review-and-resolve` (`disable-model-invocation: true`) | Multi-round blind pull or merge request (PR/MR) review through `subagents` and `ask`, resolving findings via root-cause fixes, PR updates, or source-backed rebuttals until no verified defects remain |

## Runtime modes and configuration

All suite packages are installed together; tool availability depends only on the
session mode and explicit user configuration:

- **`tui` and `rpc` modes:** [`ask`](../ask/README.md) and
  [`subagents`](../subagents/README.md) are active, supporting `deep-research`,
  `/skill:talk-through`, and `/skill:review-and-resolve`.
- **`print` and `json` root sessions:** `ask` and `subagent*` declarations are
  hidden; `deep-research` runs with Pi's built-in read-only tools (plus any
  enabled `web-access` tool).
- **Web tools:** [`web-access`](../web-access/README.md) enables `web_search`
  and `web_fetch` independently through `~/.pi/agent/web-access.json`.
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
the suite tools active in the session (`ask`, `subagents`, and optional
`web-access`). See the [root compatibility matrix](../../README.md#compatibility)
for verified Pi and Node.js versions.
