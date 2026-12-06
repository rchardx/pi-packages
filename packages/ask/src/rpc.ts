import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import {
  type AskDetails,
  type AskOption,
  type AskQuestion,
  OTHER_OPTION_LABEL,
  type QuestionAnswer,
  singleLine,
} from "./schema.ts";

type RpcDialogUI = Pick<ExtensionUIContext, "select" | "input">;

const CONFIRM_MULTI_LABEL = "✓ Confirm selection";

function formatOptionRow(index: number, option: AskOption): string {
  const body = option.description ? `${option.label} — ${option.description}` : option.label;
  return `${index + 1}. ${body}`;
}

async function askQuestionRpc(
  question: AskQuestion,
  title: string,
  ui: RpcDialogUI,
  signal?: AbortSignal,
): Promise<QuestionAnswer | undefined> {
  const selectedIndices = new Set<number>();
  const dialogOptions = signal ? { signal } : undefined;
  const dialogTitle = question.multiSelect ? `${title} (select one or more)` : title;
  let customText = "";

  for (;;) {
    const optionRows = question.options.map((option, index) => {
      const numbered = formatOptionRow(index, option);
      return question.multiSelect
        ? `${selectedIndices.has(index) ? "[✓]" : "[ ]"} ${numbered}`
        : numbered;
    });
    const otherRow = question.multiSelect
      ? customText
        ? `[✓] Other: ${customText}`
        : `[ ] ${OTHER_OPTION_LABEL}`
      : OTHER_OPTION_LABEL;
    const hasSelection = selectedIndices.size > 0 || customText.length > 0;
    const choices = [
      ...optionRows,
      otherRow,
      ...(question.multiSelect && hasSelection ? [CONFIRM_MULTI_LABEL] : []),
    ];

    const choice = await ui.select(dialogTitle, choices, dialogOptions);
    signal?.throwIfAborted();
    if (choice === undefined) return undefined;

    if (question.multiSelect && choice === CONFIRM_MULTI_LABEL) {
      return {
        id: question.id,
        header: question.header,
        question: question.question,
        selected: question.options
          .filter((_, index) => selectedIndices.has(index))
          .map((option) => option.label),
        ...(customText ? { customText } : {}),
      };
    }

    if (choice === otherRow) {
      const placeholder = question.multiSelect
        ? "Type your answer (leave empty to clear)…"
        : "Type your answer…";
      const custom = await ui.input(title, placeholder, dialogOptions);
      signal?.throwIfAborted();
      if (custom !== undefined) {
        const trimmed = singleLine(custom);
        if (!question.multiSelect) {
          if (!trimmed) continue;
          return {
            id: question.id,
            header: question.header,
            question: question.question,
            selected: [],
            customText: trimmed,
          };
        }
        customText = trimmed;
      }
      continue;
    }

    const rowIndex = optionRows.indexOf(choice);
    const picked = question.options[rowIndex];
    if (!picked) continue;
    if (!question.multiSelect) {
      return {
        id: question.id,
        header: question.header,
        question: question.question,
        selected: [picked.label],
      };
    }
    if (selectedIndices.has(rowIndex)) selectedIndices.delete(rowIndex);
    else selectedIndices.add(rowIndex);
  }
}

export async function runRpcAsk(
  questions: readonly AskQuestion[],
  ui: RpcDialogUI,
  signal?: AbortSignal,
): Promise<AskDetails> {
  const answers: QuestionAnswer[] = [];
  const total = questions.length;
  for (const [index, question] of questions.entries()) {
    const prefix = total > 1 ? `[${index + 1}/${total} · ${question.header}] ` : "";
    const answer = await askQuestionRpc(question, `${prefix}${question.question}`, ui, signal);
    if (!answer) {
      return { cancelled: true, answers: [] };
    }
    answers.push(answer);
  }
  return { cancelled: false, answers };
}
