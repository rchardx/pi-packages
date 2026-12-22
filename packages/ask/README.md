# @rchardx/pi-ask

Structured pre-execution user clarification for Pi coding agent. Gives the model
an `ask` tool to batch 1–4 multiple-choice questions before editing files or
committing to ambiguous trade-offs.

## Usage

Installed as part of the `pi-packages` suite; see
[Installation and Nightly Snapshots](../../docs/installation.md) for local
checkout and nightly snapshot setup.

Example call:

```typescript
ask({
  questions: [
    {
      id: "auth",
      header: "Auth",
      question: "Which authentication flow should the CLI use?",
      options: [
        {
          label: "Device code (Recommended)",
          description: "Works over SSH and headless terminals without localhost redirects.",
        },
        {
          label: "Localhost OAuth callback",
          description: "Opens the system browser and listens on 127.0.0.1.",
        },
      ],
    },
    {
      id: "scopes",
      header: "Scopes",
      question: "Which token scopes should be requested by default?",
      multiSelect: true,
      options: [
        { label: "read:org" },
        { label: "repo" },
        { label: "workflow" },
      ],
    },
  ],
})
```

## Schema and limits

- **`questions`:** 1–4 questions per `ask` call (`executionMode: "sequential"`).
  Duplicate question `id` values are rejected.
- **`options`:** 2–5 distinct choices per question (`label` plus optional
  `description`). Duplicate labels and explicit `"Other"` / `"Other..."` /
  `"Other…"` labels are rejected because every question automatically provides
  a built-in `Other…` free-text input.
- **`multiSelect`:** optional boolean (default `false`). Single-select submits
  as soon as an option or non-empty `Other…` answer is confirmed; multi-select
  toggles option rows with `Space` or `Enter` and submits on `✓ Confirm selection`.

## Host mode behavior

- **Interactive (`tui`):** opens a keyboard-driven component via
  `ctx.ui.custom()` with OSC 7501 `blocked: { kind: "question" }` status,
  single-line `Input` with hardware cursor / CJK IME positioning for `Other…`,
  remappable TUI keybindings (`tui.select.*` and `tui.input.submit`), and
  `Tab` / `Shift+Tab` / `←` / `→` tab navigation across multi-question prompts
  before final review on `✓ Submit`. Returning to a single-select question
  places the cursor (`>`) on the saved answer. A `✓` marks that answer even
  when you move the cursor. Confirming `Other…` reopens the saved text for
  editing. Press `Escape` (or your configured `tui.select.cancel` key) to
  leave the `Other…` editor without saving, or to cancel the entire prompt
  from the option list (`cancelled: true`, `answers: []`).
- **RPC (`rpc`):** falls back to sequential `ctx.ui.select()` and
  `ctx.ui.input()` dialogs with numbered option rows, preserving single-select,
  multi-select toggling, `Other…` free-text entry, and `AbortSignal`
  cancellation.
- **Headless (`print`, `json`, including delegated subagent runs):** `ask` stays
  active in the session loadout so resuming a session across `print` and `tui`
  modes preserves tool selection, while `prepareLoadout` hides `ask` from model
  declarations and prompt guidelines whenever no interactive UI is bound. Direct
  calls in non-interactive modes fail closed with an explicit error.

## Transcript in Pi

The interactive form stays open until you submit or cancel. In the transcript,
each collapsed `ask` shows one row with the question (or batch count and tab
labels), the answer or answer count, cancellation, or a short error. Long
answers are clipped only in the preview. Expand the row with `Ctrl+O` (or your
configured `app.tools.expand` binding) to see each question with its full
selection and any `Other…` text, or the complete error.

## Platform and requirements

Uses Pi's built-in TUI and RPC UI APIs with no external binaries or network
access. See the [root compatibility matrix](../../README.md#compatibility) for
verified Pi and Node.js versions.
