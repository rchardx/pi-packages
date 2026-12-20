import type {
  AgentToolResult,
  Theme,
  ToolDefinition,
  ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Container,
  Spacer,
  sliceByColumn,
  Text,
  visibleWidth,
} from "@earendil-works/pi-tui";
import {
  type AskDetails,
  type AskInput,
  formatAnswerChoice,
  sanitizeDisplayText,
  singleLine,
} from "./schema.ts";

type RenderContext = Parameters<NonNullable<ToolDefinition["renderResult"]>>[3];

type PartialQuestion = Partial<{
  id: string;
  header: string;
  question: string;
}>;

const INLINE_SGR_RESET = "\u001b[22;23;24;25;27;28;29;39m";

function clipLine(line: string, width: number, ellipsis: string): string {
  if (width <= 0) return "";
  if (visibleWidth(line) <= width) return line;
  const ellipsisWidth = visibleWidth(ellipsis);
  if (width <= ellipsisWidth) return sliceByColumn(ellipsis, 0, width, true);
  return `${sliceByColumn(line, 0, width - ellipsisWidth, true)}${INLINE_SGR_RESET}${ellipsis}`;
}

function oneLineText(text: string, theme: Pick<Theme, "fg">): Component {
  const line = (text.split("\n", 1)[0] ?? "").replaceAll("\t", "   ");
  const ellipsis = theme.fg("dim", "…");
  return {
    invalidate() {},
    render(width: number): string[] {
      return [clipLine(line, width, ellipsis)];
    },
  };
}

function errorText(result: AgentToolResult<unknown>, theme: Theme): Text {
  const text = result.content
    .flatMap((item) => (item.type === "text" ? [item.text] : []))
    .join("\n");
  return new Text(theme.fg("error", sanitizeDisplayText(text)), 0, 0);
}

export function renderAskCall(
  args: Partial<{ questions: PartialQuestion[] }> | Partial<AskInput> | undefined,
  theme: Theme,
) {
  const rawQuestions = Array.isArray(args?.questions) ? args.questions : [];
  const title = theme.fg("toolTitle", theme.bold("ask"));
  if (rawQuestions.length === 0) {
    return oneLineText(title, theme);
  }
  if (rawQuestions.length === 1) {
    const first = rawQuestions[0];
    const preview = typeof first?.question === "string" ? singleLine(first.question) : "";
    return oneLineText(title + (preview ? `  ${theme.fg("muted", preview)}` : ""), theme);
  }
  const headers = rawQuestions
    .flatMap((question) => {
      const header =
        typeof question?.header === "string"
          ? singleLine(question.header)
          : typeof question?.id === "string"
            ? singleLine(question.id)
            : "";
      return header ? [header] : [];
    })
    .join(" · ");
  const badge = theme.fg("accent", `(${rawQuestions.length} questions)`);
  return oneLineText(`${title} ${badge}${headers ? `  ${theme.fg("muted", headers)}` : ""}`, theme);
}

export function renderAskResult(
  result: AgentToolResult<AskDetails>,
  { expanded }: ToolRenderResultOptions,
  theme: Theme,
  context: RenderContext,
) {
  if (context.isError) return errorText(result, theme);
  const { cancelled, answers } = result.details;
  const sep = theme.fg("dim", " · ");
  const timing =
    context.durationMs !== undefined
      ? [theme.fg("dim", `${(context.durationMs / 1000).toFixed(1)}s`)]
      : [];
  if (cancelled) {
    return oneLineText([theme.fg("dim", "Cancelled"), ...timing].join(sep), theme);
  }

  const expandHint = context.keyHint("app.tools.expand", expanded ? "to collapse" : "to expand");
  const [onlyAnswer] = answers;
  if (!expanded && answers.length === 1 && onlyAnswer) {
    const prefix = theme.fg("dim", "Answered: ");
    const choice = theme.fg("toolOutput", singleLine(formatAnswerChoice(onlyAnswer)));
    const suffix = `${sep}${[...timing, expandHint].join(sep)}`;
    const full = `${prefix}${choice}${suffix}`;
    const ellipsis = theme.fg("dim", "…");
    const minChoiceCols = visibleWidth(ellipsis) + 1;
    return {
      invalidate() {},
      render(width: number): string[] {
        if (visibleWidth(full) <= width) return [full];
        const choiceBudget = width - visibleWidth(prefix) - visibleWidth(suffix);
        if (choiceBudget >= minChoiceCols) {
          return [`${prefix}${clipLine(choice, choiceBudget, ellipsis)}${suffix}`];
        }
        return [clipLine(full, width, ellipsis)];
      },
    };
  }

  const summary = theme.fg(
    "dim",
    expanded && answers.length === 1
      ? "Answered 1 question"
      : `Answered ${answers.length} questions`,
  );
  const headerLine = [summary, ...timing, expandHint].join(sep);
  if (!expanded) {
    return oneLineText(headerLine, theme);
  }

  const view = new Container();
  view.addChild(new Text(headerLine, 0, 0));
  view.addChild(new Spacer(1));
  for (const answer of answers) {
    const header = singleLine(answer.header);
    const question = singleLine(answer.question);
    const choice = singleLine(formatAnswerChoice(answer));
    view.addChild(
      new Text(`${theme.fg("accent", header)}${theme.fg("muted", ` — ${question}`)}`, 0, 0),
    );
    view.addChild(new Text(theme.fg("toolOutput", `  → ${choice}`), 0, 0));
  }
  return view;
}
