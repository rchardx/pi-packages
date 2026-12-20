import {
  type AgentToolResult,
  getMarkdownTheme,
  type Theme,
  type ToolDefinition,
  type ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Container,
  Markdown,
  Spacer,
  sliceByColumn,
  Text,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import { WEB_PROVIDERS, type WebProviderId } from "./config.ts";
import { Display, singleLine } from "./output.ts";

type VtState = "ground" | "esc" | "esc_int" | "csi" | "osc" | "osc_esc" | "dcs" | "dcs_esc";

const Details = Type.Object({
  provider: Type.Enum([...WEB_PROVIDERS]),
  mode: Type.Optional(Type.String()),
  objective: Type.Optional(Type.String()),
  excerpts: Type.Optional(Type.Boolean()),
  display: Display,
  truncated: Type.Boolean(),
  fullOutputPath: Type.Optional(Type.String()),
  resultCount: Type.Optional(Type.Integer()),
  omittedInvalidUrls: Type.Optional(Type.Integer()),
});
type Kind = "fetch" | "search";
type RenderContext = Parameters<NonNullable<ToolDefinition["renderResult"]>>[3];

const PROVIDER_LABELS: Readonly<Record<WebProviderId, string>> = {
  deepseek: "DeepSeek",
  exa: "Exa",
  parallel: "Parallel",
};

// Provider text must not introduce terminal control sequences. Model-facing content is untouched.
export function displayText(value: string): string {
  let state: VtState = "ground";
  let pendingCr = false;
  let out = "";
  const emitWhitespace = (code: number) => {
    if (code === 0x0a && pendingCr) {
      pendingCr = false;
      return;
    }
    pendingCr = code === 0x0d;
    out += code === 0x09 ? "\t" : "\n";
  };
  const emitChar = (ch: string) => {
    pendingCr = false;
    out += ch;
  };

  for (let i = 0; i < value.length; ) {
    if (state === "ground" && !pendingCr) {
      let end = i;
      while (end < value.length) {
        const unit = value.charCodeAt(end);
        if ((unit >= 0x20 && unit <= 0x7e) || unit === 0x09 || unit === 0x0a || unit >= 0xa0) {
          end++;
        } else {
          break;
        }
      }
      if (end > i) {
        out += i === 0 && end === value.length ? value : value.slice(i, end);
        i = end;
        continue;
      }
    }
    const code = value.codePointAt(i) ?? 0;
    const step = code > 0xffff ? 2 : 1;
    const ch = value.slice(i, i + step);
    i += step;

    if (state === "osc_esc" || state === "dcs_esc") {
      if (code === 0x5c) {
        state = "ground";
        continue;
      }
      state = "esc";
    }
    if (code === 0x18 || code === 0x1a) {
      state = "ground";
      continue;
    }
    if (code === 0x1b) {
      state = state === "osc" ? "osc_esc" : state === "dcs" ? "dcs_esc" : "esc";
      continue;
    }
    if (code >= 0x80 && code <= 0x9f) {
      if (code === 0x9b) state = "csi";
      else if (code === 0x9d || code === 0x9f) state = "osc";
      else if (code === 0x90 || code === 0x98 || code === 0x9e) state = "dcs";
      else state = "ground";
      continue;
    }
    if (state === "osc") {
      if (code === 0x07) state = "ground";
      continue;
    }
    if (state === "dcs") {
      continue;
    }
    if (state === "esc") {
      if (code >= 0x20 && code <= 0x2f) state = "esc_int";
      else if (code === 0x5b) state = "csi";
      else if (code === 0x5d || code === 0x5f) state = "osc";
      else if (code === 0x50 || code === 0x58 || code === 0x5e) state = "dcs";
      else if (code >= 0x30 && code <= 0x7e) state = "ground";
      else if (code === 0x09 || code === 0x0a || code === 0x0d) emitWhitespace(code);
      else if (code >= 0xa0) {
        state = "ground";
        emitChar(ch);
      }
      continue;
    }
    if (state === "esc_int") {
      if (code >= 0x30 && code <= 0x7e) state = "ground";
      else if (code === 0x09 || code === 0x0a || code === 0x0d) emitWhitespace(code);
      else if (code >= 0xa0) {
        state = "ground";
        emitChar(ch);
      }
      continue;
    }
    if (state === "csi") {
      if (code >= 0x40 && code <= 0x7e) state = "ground";
      else if (code === 0x09 || code === 0x0a || code === 0x0d) emitWhitespace(code);
      else if (code >= 0xa0) {
        state = "ground";
        emitChar(ch);
      }
      continue;
    }
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      emitWhitespace(code);
    } else if (code >= 0x20 && code !== 0x7f) {
      emitChar(ch);
    }
  }
  return out;
}

function compactMetadataItem(value: string): string {
  const match = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u.exec(
    value,
  );
  return match?.[1] ?? value;
}

function formatDomainCallHint(value: unknown, prefix = ""): string | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value
    .flatMap((entry) => (typeof entry === "string" ? [singleLine(displayText(entry))] : []))
    .filter(Boolean);
  if (items.length === 0) return undefined;
  const head = items
    .slice(0, 2)
    .map((entry) => `${prefix}${entry}`)
    .join(", ");
  return items.length > 2 ? `${head} +${items.length - 2}` : head;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

const INLINE_SGR_RESET = "\u001b[22;23;24;25;27;28;29;39m";

function oneLineText(text: string, theme: Pick<Theme, "fg">): Component {
  const line = (text.split("\n", 1)[0] ?? "").replaceAll("\t", "   ");
  const ellipsis = theme.fg("dim", "…");
  return {
    invalidate() {},
    render(width: number): string[] {
      if (width <= 0) return [""];
      if (visibleWidth(line) <= width) return [line];
      const ellipsisWidth = visibleWidth(ellipsis);
      if (width <= ellipsisWidth) return [sliceByColumn(ellipsis, 0, width, true)];
      return [
        `${sliceByColumn(line, 0, width - ellipsisWidth, true)}${INLINE_SGR_RESET}${ellipsis}`,
      ];
    },
  };
}

export function renderWebCall(kind: Kind, args: unknown, theme: Theme) {
  const record = isPlainObject(args) ? args : undefined;
  const rawPrimary = kind === "search" ? record?.query : record?.url;
  const argument = typeof rawPrimary === "string" ? singleLine(displayText(rawPrimary)) : "";
  const hints: string[] = [];
  if (kind === "fetch") {
    const rawObjective = record?.objective;
    const objective = typeof rawObjective === "string" ? singleLine(displayText(rawObjective)) : "";
    if (objective) hints.push(objective);
  } else {
    const included = formatDomainCallHint(record?.include_domains);
    if (included) hints.push(included);
    const excluded = formatDomainCallHint(record?.exclude_domains, "-");
    if (excluded) hints.push(excluded);
    const rawAfter = record?.after_date;
    const afterDate = typeof rawAfter === "string" ? singleLine(displayText(rawAfter)) : "";
    if (afterDate) hints.push(`≥${afterDate}`);
  }
  return oneLineText(
    theme.fg("toolTitle", theme.bold(`web_${kind}`)) +
      (argument ? `  ${theme.fg("muted", argument)}` : "") +
      (hints.length ? `  ${theme.fg("dim", hints.join(" · "))}` : ""),
    theme,
  );
}

export function renderWebResult(
  kind: Kind,
  result: AgentToolResult<unknown>,
  { expanded }: ToolRenderResultOptions,
  theme: Theme,
  context: RenderContext,
) {
  const text = result.content
    .flatMap((item) => (item.type === "text" ? [item.text] : []))
    .join("\n");
  if (context.isError) return new Text(theme.fg("error", displayText(text)), 0, 0);
  const details = result.details;
  if (!Check(Details, details)) {
    throw new Error("Invalid web tool result details");
  }
  const { display } = details;
  const read = (range: { start: number; end: number }) =>
    displayText(text.slice(range.start, Math.min(range.end, display.previewLength)));
  const sections = display.sections.filter(
    (section) => section.heading.start < display.previewLength,
  );
  const view = new Container();
  const heading = (section: Static<typeof Display>["sections"][number], wrap: boolean) => {
    const styled = theme.fg("toolTitle", theme.bold(singleLine(read(section.heading))));
    return wrap ? new Text(styled, 0, 0) : oneLineText(styled, theme);
  };
  if (kind === "fetch" && sections[0]) view.addChild(heading(sections[0], expanded));
  const dimItems = [PROVIDER_LABELS[details.provider]];
  if (kind === "fetch" && (details.excerpts || Boolean(details.objective))) {
    dimItems.push("excerpts");
  }
  if (kind === "search" && details.mode) dimItems.push(singleLine(displayText(details.mode)));
  if (kind === "search" && details.resultCount !== undefined) {
    dimItems.push(`${details.resultCount} ${details.resultCount === 1 ? "result" : "results"}`);
  }
  if (context.durationMs !== undefined) dimItems.push(`${(context.durationMs / 1000).toFixed(1)}s`);
  const metadata = dimItems.filter(Boolean).map((item) => theme.fg("dim", item));
  if (sections.length > 0) {
    metadata.push(context.keyHint("app.tools.expand", expanded ? "to collapse" : "to expand"));
  }
  view.addChild(new Text(metadata.join(theme.fg("dim", " · ")), 0, 0));
  if (details.omittedInvalidUrls) {
    view.addChild(
      new Text(
        theme.fg("warning", `Omitted ${details.omittedInvalidUrls} unusable source URL(s).`),
        0,
        0,
      ),
    );
  }
  if (details.truncated) {
    const notice = details.fullOutputPath
      ? "Output truncated; use read to continue."
      : "Output truncated; full output could not be saved.";
    view.addChild(new Text(theme.fg("warning", notice), 0, 0));
  }
  if (details.fullOutputPath) {
    view.addChild(
      new Text(theme.fg("muted", `Full output: ${displayText(details.fullOutputPath)}`), 0, 0),
    );
  }
  if (kind === "search" && details.resultCount === 0) {
    view.addChild(
      new Text(
        theme.fg(
          "muted",
          details.omittedInvalidUrls ? "No usable results remain." : "No results found.",
        ),
        0,
        0,
      ),
    );
  }
  if (expanded) {
    for (const section of sections) {
      view.addChild(new Spacer(1));
      if (kind === "search") view.addChild(heading(section, true));
      if (section.url) view.addChild(new Text(theme.fg("muted", read(section.url)), 0, 0));
      const sectionMetadata = section.metadata
        .map((range) => compactMetadataItem(read(range)))
        .filter(Boolean)
        .join(" · ");
      if (sectionMetadata) {
        view.addChild(new Text(theme.fg("dim", sectionMetadata), 0, 0));
      }
      if (kind === "fetch" && (section.url || sectionMetadata)) {
        view.addChild(new Spacer(1));
      }
      for (const [index, range] of section.body.entries()) {
        const body = read(range);
        if (body) {
          if (kind === "search") {
            const label = section.bodyLabels?.[index] ?? (index > 0 ? "Page content" : "Summary");
            view.addChild(new Spacer(1));
            view.addChild(new Text(theme.fg("dim", label), 0, 0));
          }
          view.addChild(new Markdown(body, 0, 0, getMarkdownTheme()));
        }
      }
    }
  }
  return view;
}
