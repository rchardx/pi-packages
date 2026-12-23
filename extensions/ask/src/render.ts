import { Text } from "@earendil-works/pi-tui";
import { compactTool } from "../../../shared/ui/compact.ts";
import {
  type AskDetails,
  formatAnswerChoice,
  type RawAskQuestion,
  sanitizeDisplayText,
} from "./schema.ts";

type CallArgs = { questions?: Partial<RawAskQuestion>[] } | undefined;

function field(value: unknown): string {
  return typeof value === "string" ? sanitizeDisplayText(value).trim() : "";
}

function questionsOf(args: CallArgs) {
  return Array.isArray(args?.questions) ? args.questions : [];
}

function header(question: Partial<RawAskQuestion> | undefined): string {
  return field(question?.header) || field(question?.id);
}

export const askRenderer = compactTool<CallArgs, AskDetails | undefined>({
  call(args, theme) {
    const questions = questionsOf(args);
    const [first] = questions;
    if (questions.length <= 1) {
      const question = field(first?.question) || header(first);
      return { label: "ask", target: question ? theme.fg("muted", question) : "" };
    }
    const headers = questions.map(header).filter(Boolean).join(" · ");
    return {
      label: "ask",
      target: theme.fg("accent", `${questions.length} questions`),
      preview: headers ? theme.fg("muted", headers) : "",
    };
  },
  result({ content, details }, { args, expanded, isError, isPartial }, theme) {
    const answers = details?.answers;
    if (isError || isPartial || !answers?.length) {
      // A cancelled batch or a failed call has no answer records to show its questions.
      const questions = questionsOf(args);
      const lines =
        expanded && questions.length > 1 ? questions.map((q) => field(q?.question)) : [];
      const cancelled = !isError && !isPartial && details?.cancelled;
      const text = content
        .flatMap((item) => (item.type === "text" ? [field(item.text)] : []))
        .join("\n")
        .trim();
      if (expanded && isError && text) lines.push(theme.fg("error", text));
      const body = lines.length ? { body: new Text(lines.join("\n"), 0, 0) } : {};

      if (cancelled) return { status: "cancelled", summary: "cancelled", ...body };
      if (isError) {
        const diagnostic = expanded ? "Error" : text.split("\n", 1)[0] || "Error";
        return { summary: theme.fg("error", diagnostic), ...body };
      }
      return { summary: text || (isPartial ? "Waiting for answers" : "No answers"), ...body };
    }

    const [only] = answers;
    if (!expanded && answers.length === 1 && only) {
      const choice =
        only.selected.length === 0 && only.customText ? only.customText : formatAnswerChoice(only);
      return { summary: theme.fg("toolOutput", sanitizeDisplayText(choice)) };
    }
    const summary = `${answers.length} answered`;
    if (!expanded) return { summary };

    const lines = answers.flatMap((answer) => [
      `${theme.fg("accent", header(answer))} — ${theme.fg("muted", field(answer.question))}`,
      theme.fg("toolOutput", `  → ${sanitizeDisplayText(formatAnswerChoice(answer))}`),
    ]);
    return { summary, body: new Text(lines.join("\n"), 0, 0) };
  },
});
