import {
  type ExtensionContext,
  getMarkdownTheme,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Container,
  getKeybindings,
  getSelectPageIndex,
  isFocusable,
  type KeybindingsManager,
  Markdown,
  matchesKey,
  ScrollView,
  Text,
  type TUI,
  type TuiAltScreen,
  type TuiMainScreen,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { sanitizeToolText } from "./inline.ts";

const INSPECTOR = "pi-ui:inspector";

type Inspector = Component & { dispose?(): void; focused?: boolean };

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
      const widget: Component & {
        capturesViewportInput: true;
        dispose(): void;
        focused?: boolean;
      } = {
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
      if (isFocusable(panel)) {
        Object.defineProperty(widget, "focused", {
          enumerable: true,
          get: () => Boolean(panel.focused),
          set: (value: boolean) => {
            panel.focused = value;
          },
        });
      }
      const stopWatching = tui.addInputListener(resume);
      screen.setFocus(widget);
      return widget;
    });
  });
}

interface Panel {
  title: string;
  /** Object or active tab to keep when the full title and status won't fit. */
  shortTitle?: string;
  status?: string;
  elapsed?: string;
  lines: readonly string[];
  /** Most important first. Omit whole optional hints rather than clipping shortcuts. */
  hints: readonly string[];
}

/** Use the same bindings for navigation and the shortcuts shown in the panel. */
export function panelNavigation(keys: KeybindingsManager) {
  const cancel = keys.getKeys("tui.select.cancel")[0];
  const exit = !cancel || cancel === "escape" ? "esc" : cancel;
  const confirm = keys.getKeys("tui.select.confirm")[0];
  const tab = keys.getKeys("tui.input.tab")[0];
  const up = keys.getKeys("tui.select.up")[0];
  const down = keys.getKeys("tui.select.down")[0];
  const arrows = up === "up" && down === "down" ? "↑↓" : [up, down].filter(Boolean).join("/");
  const close = `${exit} close`;
  const scroll = arrows ? `${arrows} scroll` : undefined;
  return {
    confirm,
    tab,
    close,
    back: `${exit} back`,
    cancel: `${exit} cancel`,
    scroll,
    scrollHints(position?: string) {
      return position ? [scroll, position].filter((item): item is string => Boolean(item)) : [];
    },
    isCancel(data: string) {
      return keys.matches(data, "tui.select.cancel") || (!cancel && matchesKey(data, "escape"));
    },
    list(
      count: number,
      position?: string,
      options: { tab?: string; canView?: boolean; hasSelection?: boolean } = {},
    ) {
      const hints = [close];
      if (tab && options.tab) hints.push(`${tab} ${options.tab}`);
      if (!count) return hints;
      const { hasSelection = true, canView = true } = options;
      if (confirm && hasSelection && canView) hints.push(`${confirm} view`);
      if (arrows && (!hasSelection || count > 1)) hints.push(`${arrows} select`);
      if (position) hints.push(position);
      return hints;
    },
  };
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

export function panelSelection(
  keys: KeybindingsManager,
  data: string,
  index: number,
  count: number,
  page: number,
  arrows: "wrap" | "clamp",
) {
  if (!count) return;
  const last = count - 1;
  if (keys.matches(data, "tui.select.up"))
    return index <= 0 && arrows === "wrap" ? last : Math.max(0, index - 1);
  if (keys.matches(data, "tui.select.down"))
    return index === last && arrows === "wrap" ? 0 : Math.min(last, index + 1);
  const next = getSelectPageIndex(keys, data, index, count, page);
  if (next !== undefined) return next;
  if (matchesKey(data, "home")) return 0;
  if (matchesKey(data, "end")) return last;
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
      return panelSelection(keys, data, index, count, page, arrows);
    },
  };
}

/** Keep the parsed Markdown across progress and clock updates in the same detail. */
export function panelMarkdown(theme: Theme) {
  const heading = new Text("", 0, 0);
  const body = new Markdown("", 0, 0, getMarkdownTheme());
  let previous = "";
  return (label: string, text?: string): Component[] => {
    if (!text) return [];
    heading.setText(theme.fg("accent", label));
    if (text !== previous) {
      body.setText(sanitizeToolText(text));
      previous = text;
    }
    return [heading, body];
  };
}

/** One scrollable detail viewport. Keeps a Container child so Pi preserves scroll anchors on resize. */
export function panelScroll(tui: TUI, keys: KeybindingsManager, follow: "none" | "end" = "none") {
  const body = new Container();
  const text = new Text("", 0, 0);
  const createView = () => new ScrollView(body, { scrollbar: "hidden", follow });
  let view = createView();

  function setChildren(children: readonly Component[]) {
    if (
      body.children.length === children.length &&
      body.children.every((child, index) => child === children[index])
    ) {
      return;
    }
    body.clear();
    for (const child of children) body.addChild(child);
  }

  return {
    reset() {
      // A resize can leave a reading anchor even at row zero. Keep it only within one detail.
      view = createView();
    },
    scrollToEnd: () => view.scrollToEnd(),
    invalidate: () => view.invalidate(),
    handleInput(data: string) {
      if (keys.matches(data, "tui.select.up")) view.scrollBy(-1);
      else if (keys.matches(data, "tui.select.down")) view.scrollBy(1);
      else if (keys.matches(data, "tui.select.pageUp")) view.scrollBy(-view.viewportHeight);
      else if (keys.matches(data, "tui.select.pageDown")) view.scrollBy(view.viewportHeight);
      else if (matchesKey(data, "home")) view.scrollToStart();
      else if (matchesKey(data, "end")) view.scrollToEnd();
    },
    render(width: number, height: number, content: string | readonly Component[]) {
      if (typeof content === "string") {
        text.setText(content);
        setChildren([text]);
      } else {
        setChildren(content);
      }
      const lines = view.render(width);
      view.updateLayout(lines.length, height, () => tui.requestRender());
      const start = view.scrollTop;
      const end = Math.min(lines.length, start + height);
      return {
        lines: lines.slice(start, end),
        position: lines.length > height ? `${start + 1}–${end}/${lines.length}` : undefined,
      };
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
  const { title, shortTitle, status, elapsed, lines, hints } = layout(width, available);
  const body = lines.slice(0, available).map((line) => truncateToWidth(line, width, "…"));
  if (height === 1) return body;

  const rule = (count: number) => theme.fg("borderMuted", "─".repeat(count));
  function divider(label: string, color: "accent" | "dim") {
    const remaining = width - visibleWidth(label) - 4;
    if (remaining < 2) return theme.fg(color, truncateToWidth(label, width, "…"));
    return `${rule(2)} ${theme.fg(color, label)} ${rule(remaining)}`;
  }

  function renderHeader() {
    if (!status) return divider(title, "accent");
    const full = elapsed ? `${status} · ${elapsed}` : status;
    const compact = visibleWidth(title) + visibleWidth(full) + 9 > width;
    const label = compact && shortTitle ? shortTitle : title;
    const room = width - visibleWidth(label);
    if (room < 4) return divider(label, "accent");
    const right = visibleWidth(full) + 2 <= room ? full : status;
    const gap = room - visibleWidth(right) - 8;
    const left = theme.fg("accent", label);
    const value = theme.fg("muted", truncateToWidth(right, room - 2, "…"));
    if (gap < 1) return `${left}  ${value}`;
    return `${rule(2)} ${left} ${rule(gap)} ${value} ${rule(2)}`;
  }

  const header = renderHeader();
  if (height === 2) return [header, ...body];
  let hint = "";
  for (const item of hints) {
    const next = hint ? `${hint} · ${item}` : item;
    if (hint && visibleWidth(next) > width) continue;
    hint = next;
  }
  return [header, ...body, divider(hint, "dim")];
}
