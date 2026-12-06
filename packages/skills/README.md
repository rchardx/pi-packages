# @rchardx/pi-skills

Zero-runtime-dependency workflow skills for the `pi-packages` suite.

## Install

Installed as part of the full repository suite; see
[Installation and Nightly Snapshots](../../docs/installation.md) for local
checkout and rolling nightly snapshot setup. The repository root is not an
installable Pi bundle.

## Skills

| Skill | Surface | Summary |
| --- | --- | --- |
| [deep-research](skills/deep-research/SKILL.md) | `deep-research` / `/skill:deep-research` (model-invocable) | Read-only, evidence-backed technical research across local code and external primary sources, composing `subagents`, `ask`, and opt-in `web-access` when active in the session |
| [talk-through](skills/talk-through/SKILL.md) | `/skill:talk-through` (`disable-model-invocation: true`) | Interactive pre-implementation design discussion that surfaces meaningful unsettled details, confirms trade-offs via `ask`, and delivers a concise settled brief without modifying files |
| [review-and-resolve](skills/review-and-resolve/SKILL.md) | `/skill:review-and-resolve` (`disable-model-invocation: true`) | Multi-round blind pull or merge request (PR/MR) review through `subagents` and `ask`, resolving findings via fixes, PR updates, or code-backed rebuttals until `CLEAR` |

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
      "model": "gpt-6.2-astra",
      "thinking": "medium"
    }
  }
}
```

Omitting `tools` restrictions keeps the reviewer flexible for codebase
investigation and targeted checks while instructed not to modify files or Git
state.

## Compatibility

Developed against Pi `1.8.0` with Node `>=22.19.0`. Package discovery and skill
loading have been verified on **Node 22.19.0 and Node 26.13.1 with Pi 1.8.0 on
Linux**.
