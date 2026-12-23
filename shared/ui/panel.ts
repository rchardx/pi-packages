import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  getKeybindings,
  type KeybindingsManager,
  matchesKey,
  type TUI,
  type TuiAltScreen,
  type TuiMainScreen,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";

const INSPECTOR = "pi-ui:inspector";

type Inspector = Component & { dispose?(): void };

/** Share one above-editor slot. Pi dispatches keys to the focused component. */
export function showPanel(
  ctx: ExtensionContext,
  create: (tui: TUI, theme: Theme, keys: KeybindingsManager, close: () => void) => Inspector,
) {
  return new Promise<void>((resolve) => {
    const close = () => ctx.ui.setWidget(INSPECTOR, undefined);
    ctx.ui.setWidget(INSPECTOR, (tui, theme) => {
      // Both Pi renderers expose the focus target, unlike the narrower TUI interface.
      const screen = tui as TuiMainScreen | TuiAltScreen;
      const editor = screen.getFocusedComponent();
      const panel = create(tui, theme, getKeybindings(), close);
      // A form returns focus to the editor. The next key may precede the next
      // render, so restore focus before either, without reading or consuming keys.
      function resume() {
        if (screen.getFocusedComponent() === editor) screen.setFocus(widget);
        return undefined;
      }
      const widget = {
        capturesViewportInput: true,
        handleInput: (data: string) => panel.handleInput?.(data),
        invalidate: () => panel.invalidate(),
        render(width: number) {
          resume();
          return screen.getFocusedComponent() === widget ? panel.render(width) : [];
        },
        dispose() {
          stopWatching();
          if (screen.getFocusedComponent() === widget) screen.setFocus(editor);
          panel.dispose?.();
          resolve();
        },
      };
      const stopWatching = tui.addInputListener(resume);
      screen.setFocus(widget);
      return widget;
    });
  });
}

interface Panel {
  title: string;
  status?: string;
  lines: readonly string[];
  /** Most important first. Omit whole optional hints rather than clipping shortcuts. */
  hints: readonly string[];
}

/** One selectable heading. Keep room for the label before optional metadata. */
export function panelItem(
  theme: Theme,
  width: number,
  selected: boolean,
  label: string,
  metadata: string,
) {
  const room = width - visibleWidth(metadata) - 2;
  const title = theme.bold(label);
  const text = selected ? theme.fg("accent", `› ${title}`) : `  ${title}`;
  if (room < 16) return text;
  return truncateToWidth(text, room, "…", true) + theme.fg("muted", `  ${metadata}`);
}

/** One viewport per list. Scroll just enough to keep the selected item in view. */
export function panelList(keys: KeybindingsManager, itemHeight: number, arrows: "wrap" | "clamp") {
  let first = 0;
  let page = 1;
  return {
    render<T>(
      items: readonly T[],
      index: number,
      height: number,
      render: (item: T, selected: boolean) => [string, ...string[]],
    ) {
      // One blank row between items, none after the last. If even one item
      // won't fit, renderPanel clips its details but keeps the selected heading.
      page = Math.max(1, Math.floor((height + 1) / (itemHeight + 1)));
      first = Math.max(0, index - page + 1, Math.min(first, index, items.length - page));
      const lines: string[] = [];
      for (const [i, item] of items.slice(first, first + page).entries()) {
        const [heading, ...details] = render(item, first + i === index);
        if (lines.length) lines.push("");
        lines.push(heading, ...details.map((line) => `    ${line}`));
      }
      const position =
        items.length > page && index >= 0 ? `${index + 1}/${items.length}` : undefined;
      return { lines, position };
    },
    select(data: string, index: number, count: number) {
      const last = count - 1;
      if (keys.matches(data, "tui.select.up"))
        return index <= 0 && arrows === "wrap" ? last : Math.max(0, index - 1);
      if (keys.matches(data, "tui.select.down"))
        return index === last && arrows === "wrap" ? 0 : Math.min(last, index + 1);
      if (keys.matches(data, "tui.select.pageUp")) return Math.max(0, index - page);
      if (keys.matches(data, "tui.select.pageDown")) return Math.min(last, index + page);
      if (matchesKey(data, "home")) return 0;
      if (matchesKey(data, "end")) return last;
    },
  };
}

/** Reserve at most 40% of the terminal for the entire inspector, including its rules. */
export function renderPanel(
  theme: Theme,
  width: number,
  rows: number,
  layout: (width: number, height: number) => Panel,
) {
  const height = Math.max(1, Math.floor(rows * 0.4));
  const available = Math.max(1, height - 2);
  const { title, status, lines, hints } = layout(width, available);
  const body = lines.slice(0, available).map((line) => truncateToWidth(line, width, "…"));
  if (height === 1) return body;

  const rule = (count: number) => theme.fg("borderMuted", "─".repeat(count));
  function divider(label: string, color: "accent" | "dim", right?: string) {
    const gap = width - visibleWidth(label) - visibleWidth(right ?? "") - 8;
    if (right && gap > 0) {
      return `${rule(2)} ${theme.fg(color, label)} ${rule(gap)} ${theme.fg("muted", right)} ${rule(2)}`;
    }
    const text = right ?? label;
    const remaining = width - visibleWidth(text) - 4;
    if (remaining < 2) return theme.fg(color, truncateToWidth(text, width, "…"));
    return `${rule(2)} ${theme.fg(color, text)} ${rule(remaining)}`;
  }

  const header = divider(title, "accent", status);
  if (height === 2) return [header, ...body];
  let hint = "";
  for (const item of hints) {
    const next = hint ? `${hint} · ${item}` : item;
    if (hint && visibleWidth(next) > width - 6) break;
    hint = next;
  }
  return [header, ...body, divider(hint, "dim")];
}
