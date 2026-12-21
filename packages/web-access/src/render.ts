import { getMarkdownTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import { compactTool } from "@rchardx/pi-ui/compact";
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

function inline(value: unknown): string {
  return typeof value === "string" ? singleLine(displayText(value)) : "";
}

function domains(value: unknown, prefix = ""): string {
  return Array.isArray(value)
    ? value
        .map(inline)
        .filter(Boolean)
        .map((entry) => prefix + entry)
        .join(", ")
    : "";
}

function compactMetadataItem(value: string): string {
  const match = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u.exec(
    value,
  );
  return match?.[1] ?? value;
}

function expandedBody(
  kind: Kind,
  details: Static<typeof Details>,
  read: (range: { start: number; end: number }) => string,
  theme: Theme,
) {
  const view = new Container();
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
  for (const section of details.display.sections) {
    if (section.heading.start >= details.display.previewLength) break;
    if (view.children.length) view.addChild(new Spacer(1));
    if (kind === "search") {
      const heading = theme.fg("toolTitle", theme.bold(singleLine(read(section.heading))));
      view.addChild(new Text(heading, 0, 0));
    }
    if (section.url) view.addChild(new Text(theme.fg("muted", read(section.url)), 0, 0));
    const metadata = section.metadata
      .map(read)
      .map(compactMetadataItem)
      .filter(Boolean)
      .join(" · ");
    if (metadata) view.addChild(new Text(theme.fg("dim", metadata), 0, 0));
    if (kind === "fetch" && (section.url || metadata)) view.addChild(new Spacer(1));
    for (const [index, range] of section.body.entries()) {
      const body = read(range);
      if (!body) continue;
      if (kind === "search") {
        const label = section.bodyLabels?.[index] ?? (index > 0 ? "Page content" : "Summary");
        view.addChild(new Spacer(1));
        view.addChild(new Text(theme.fg("dim", label), 0, 0));
      }
      view.addChild(new Markdown(body, 0, 0, getMarkdownTheme()));
    }
  }
  return view.children.length ? { body: view } : {};
}

export function webRenderer(kind: Kind) {
  return compactTool({
    call(args, theme) {
      const label = `web_${kind}`;
      if (!args || typeof args !== "object") return { label };
      const input = args as Record<string, unknown>;
      const after = inline(input.after_date);
      const hints =
        kind === "fetch"
          ? [inline(input.objective)]
          : [
              domains(input.include_domains),
              domains(input.exclude_domains, "-"),
              after && `≥${after}`,
            ];
      const target = inline(kind === "search" ? input.query : input.url);
      const preview = hints.filter(Boolean).join(" · ");
      return {
        label,
        target: target && theme.fg("muted", target),
        preview: preview && theme.fg("dim", preview),
      };
    },
    result({ content, details }, { isError, expanded, isPartial }, theme) {
      const text = content.flatMap((item) => (item.type === "text" ? [item.text] : [])).join("\n");
      if (isError || !Check(Details, details)) {
        // Errors, streaming updates and older sessions can lack display ranges.
        const output =
          displayText(text).trim() || (isError ? "Error" : isPartial ? "Working" : "No output");
        const summary = expanded ? output : (output.split("\n", 1)[0] ?? "");
        return { summary: theme.fg(isError ? "error" : "toolOutput", summary) };
      }
      const { display, resultCount, omittedInvalidUrls, truncated, fullOutputPath } = details;
      const read = (range: { start: number; end: number }) =>
        displayText(text.slice(range.start, Math.min(range.end, display.previewLength)));
      const warnings: string[] = [];
      if (truncated) warnings.push(fullOutputPath ? "truncated" : "truncated, unsaved");
      if (omittedInvalidUrls) {
        if (resultCount === 0) warnings.push("no usable results");
        warnings.push(`${omittedInvalidUrls} URL${omittedInvalidUrls === 1 ? "" : "s"} omitted`);
      }
      const summary = warnings.map((warning) => theme.fg("warning", warning));
      const provider = PROVIDER_LABELS[details.provider];
      if (kind === "search") {
        if (resultCount !== undefined && (resultCount || !omittedInvalidUrls)) {
          summary.push(`${resultCount} ${resultCount === 1 ? "result" : "results"}`);
        }
        summary.push(theme.fg("dim", provider));
      } else {
        if (details.excerpts || details.objective) summary.push("excerpts");
        const title = display.sections[0] && singleLine(read(display.sections[0].heading));
        if (title) summary.push(theme.fg("toolTitle", theme.bold(title)));
      }
      const meta = kind === "search" ? inline(details.mode) : provider;
      return {
        summary: summary.join(theme.fg("dim", " · ")),
        ...(warnings.length ? { status: "warning" } : {}),
        ...(meta ? { meta: theme.fg("dim", meta) } : {}),
        ...(expanded ? expandedBody(kind, details, read, theme) : {}),
      };
    },
  });
}
