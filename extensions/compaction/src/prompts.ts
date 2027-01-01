export function renderHandoffPrompt(customInstructions?: string): string {
  const focus = customInstructions?.trim();
  return `Write a handoff for another instance of yourself continuing the user's task.
Use the conversation above. Do not call tools. Output only the handoff, starting with
## Goal
State what the user wants.
## Constraints & Preferences
Preserve the user's requirements and boundaries.
## Progress
Describe completed, in-progress and pending work, with commands and test results.
## Key Decisions
Explain decisions and their rationale.
## Critical Context
Keep exact paths, symbols, errors and recovery links needed to continue.
## Next Steps
Give concrete next actions for the task. Omit the handoff itself from the plan.${focus ? `\n\nAdditional focus: ${focus}` : ""}`;
}

export function renderHandoffSummaryContext(summary: string): string {
  return `The following handoff records your prior work. Check it against the latest user
instructions and the retained messages before continuing. Resume the task from there.

<handoff>
${summary}
</handoff>`;
}
