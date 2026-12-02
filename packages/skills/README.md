# @rchardx/pi-skills

Zero-runtime-dependency workflow skills designed to work with the packages in
this repository.

## Install

From the repository root, try it for one session:

```bash
pi -e ./packages/skills
```

To enable it persistently for your Pi user instead:

```bash
pi install ./packages/skills
```

For a checkout-free development snapshot, follow the
[nightly tarball installation guide](../../docs/installation.md#install-a-nightly-snapshot).
Nightlies are rolling prereleases, not npm registry publications.

The local install refers to this checkout; keep it in place and reload Pi after
changes. Do not install both `-e` and `pi install` for the same package. The
repository root is not an installable Pi bundle.

## Skills

| Skill | Surface | Summary |
| --- | --- | --- |
| [deep-research](skills/deep-research/SKILL.md) | `deep-research` / `/skill:deep-research` (model-invocable) | Read-only, evidence-backed technical research across local code and external primary sources, with optional parallel `subagents` fan-out, `web-access`, and `ask` clarification |
| [talk-through](skills/talk-through/SKILL.md) | `/skill:talk-through` (`disable-model-invocation: true`) | Read-only pre-implementation design discussion that surfaces meaningful unsettled details, confirms trade-offs, and delivers a concise settled brief without modifying files |
| [review-and-resolve](skills/review-and-resolve/SKILL.md) | `/skill:review-and-resolve` (`disable-model-invocation: true`) | Multi-round blind pull or merge request (PR/MR) review resolving findings through fixes, PR updates, or code-backed rebuttals until `CLEAR` |

### Optional companions for `deep-research`

- Works out of the box with Pi's built-in read-only tools in any mode.
- [`@rchardx/pi-subagents`](../subagents/README.md) (optional, `tui`/`rpc`) for
  isolating broad independent research axes in parallel child sessions.
- [`@rchardx/pi-web-access`](../web-access/README.md) (optional) for primary
  external documentation, release notes, and specification lookups.
- [`@rchardx/pi-ask`](../ask/README.md) (optional, `tui`/`rpc`) for upfront
  scope clarification when a research question is ambiguous.

### Optional companions for `talk-through`

- Works in interactive (`tui`) and `rpc` sessions with Pi's built-in read-only
  tools.
- [`@rchardx/pi-ask`](../ask/README.md) (optional, `tui`/`rpc`) for structured
  clarification and confirmation of consequential unsettled details; falls back
  to concise plain-text questions when unavailable.
- [`@rchardx/pi-subagents`](../subagents/README.md) (optional, `tui`/`rpc`) for
  isolating cross-subsystem codebase lookups without cluttering the discussion.
- [`@rchardx/pi-web-access`](../web-access/README.md) (optional) for verifying
  external APIs, specifications, or upstream behavior before settling a design.

### Prerequisites and optional companions for `review-and-resolve`

- A clean Git working tree checked out on an open PR.
- [`@rchardx/pi-subagents`](../subagents/README.md) active in an interactive
  (`tui`) or `rpc` session.
- [`@rchardx/pi-ask`](../ask/README.md) (optional) for escalating genuine design
  or contract trade-offs.
- Optional `reviewer` role in `~/.pi/agent/subagents.json` (honors `--agent-dir`
  and `PI_CODING_AGENT_DIR`) to route reviews to a dedicated model or thinking
  level (falls back to a general-purpose `subagent` when omitted):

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

Developed against Pi `1.7.0` with Node `>=22.19.0`. Package discovery and skill
loading have been verified on **Node 22.19.0 and Node 26.13.1 with Pi 1.7.0 on
Linux**.
