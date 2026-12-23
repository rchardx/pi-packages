import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  type BeforeAgentStartEvent,
  type ExtensionAPI,
  type ExtensionContext,
  type MessageRenderer,
  type MessageRenderOptions,
  type SessionEntry,
  sessionEntryToContextMessages,
  type Theme,
  type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { type Component, Container, Spacer } from "@earendil-works/pi-tui";
import type { UpdatePosition } from "../../../shared/agents/session.ts";
import { padComponent } from "../../../shared/ui/compact.ts";
import { notificationRenderers } from "../../../shared/ui/notification.ts";
import { type Activity, activityLines, secondaryTools } from "./activity.ts";
import { codemodeActivity } from "./codemode-activity.ts";
import { isCompactTool, resolveCompactToolRenderer } from "./tools.ts";

const startingRow = Symbol("notification row");
const empty = new Container();
const hidden: string[] = [];
const suiteTools = new Set(["ask", "web_fetch", "web_search", ...secondaryTools]);

function participates(name: string) {
  return isCompactTool(name) || suiteTools.has(name);
}

type Message = Parameters<MessageRenderer>[0];

interface Notice {
  message: Message;
  render: MessageRenderer;
  activity: Activity[];
}

// A slot belongs to a mounted call or notification. An expanded slot shows its
// own details instead of contributing to the first collapsed slot's summary.
class Slot {
  items: Activity[] | undefined = [];
  readonly notices: Notice[] = [];
  private readonly segment: Segment;
  private readonly interruption: Activity[] | undefined;

  constructor(segment: Segment, interruption?: Activity[]) {
    this.segment = segment;
    this.interruption = interruption;
  }

  update(items: Activity[] | undefined) {
    this.items = items === undefined ? undefined : (this.interruption ?? items);
    this.segment.invalidate();
  }

  notify(notice: Notice) {
    this.notices.push(notice);
    this.segment.invalidate();
  }

  view(theme: Theme, pad: number) {
    return padComponent(
      {
        invalidate: () => this.segment.invalidate(),
        render: (width) => this.segment.render(this, theme, width),
      },
      pad,
    );
  }

  // A boundary can deliver more notices while the user has Ctrl+O open.
  expanded(
    { outputPad, keyHint, keyText }: MessageRenderOptions,
    theme: Theme,
    result?: Component,
  ): Component {
    this.update(undefined);
    const body = new Container();
    if (result) body.addChild(result);
    let shown = 0;
    return {
      invalidate: () => body.invalidate(),
      render: (width) => {
        this.segment.prepare(this);
        while (shown < this.notices.length) {
          const notice = this.notices[shown++];
          if (!notice) break;
          const detail = notice.render(
            notice.message,
            { expanded: true, outputPad, keyHint, keyText },
            theme,
          );
          if (!detail) continue;
          if (body.children.length) body.addChild(new Spacer(1));
          body.addChild(detail);
        }
        return body.render(width);
      },
    };
  }
}

class Segment {
  private readonly slots: Slot[] = [];
  private readonly retained: Notice[] = [];
  private layout: { width: number; anchor: Slot | undefined; lines: string[] } | undefined;

  private readonly conversation: Conversation;

  constructor(conversation: Conversation) {
    this.conversation = conversation;
  }

  // A folded notification doesn't mount a renderer. Include newly committed
  // entries on the next paint, even when the provider hasn't replied yet.
  prepare(slot: Slot) {
    if (slot === this.slots[0]) this.conversation.sync(this);
  }

  get last() {
    return this.slots.at(-1);
  }

  add(interruption?: Activity[]) {
    const slot = new Slot(this, interruption);
    this.slots.push(slot);
    for (const notice of this.retained.splice(0)) slot.notify(notice);
    return slot;
  }

  notify(notice: Notice) {
    // Compaction may keep a folded notice but drop the row it followed.
    // Never let a missing row become the anchor for later tools.
    if (this.last) this.last.notify(notice);
    else this.retained.push(notice);
  }

  invalidate() {
    this.layout = undefined;
  }

  render(slot: Slot, theme: Theme, width: number) {
    this.prepare(slot);
    if (this.layout?.width !== width) {
      const items: Activity[] = [];
      let anchor: Slot | undefined;
      for (const member of this.slots) {
        if (!member.items || !(member.items.length || member.notices.length)) continue;
        anchor ??= member;
        for (const item of member.items) items.push(item);
        for (const notice of member.notices) items.push(...notice.activity);
      }
      this.layout = { width, anchor, lines: activityLines(items, theme, width) };
    }
    return this.layout.anchor === slot ? this.layout.lines : hidden;
  }
}

type History = Pick<
  ExtensionContext["sessionManager"],
  "getLeafEntry" | "getEntry" | "buildContextEntries"
>;

// Read the same retained entries Pi uses to lay out the transcript. Order comes
// from assistant content, never from parallel tools' completion order.
export class Conversation {
  private readonly slots = new Map<string | object, Slot>();
  private segment = new Segment(this);
  private leaf: string | undefined;
  private readonly history: History;
  private readonly renderers: ReturnType<typeof notificationRenderers>;

  constructor(history: History, renderers: ReturnType<typeof notificationRenderers> = new Map()) {
    this.history = history;
    this.renderers = renderers;
  }

  // Pi serializes deferred wakes. Only now is the preceding transcript known.
  beforeStart(event: BeforeAgentStartEvent) {
    if (event.messageType === "custom" && this.renderers.has(event.message.customType)) {
      event.message.display = this.display([]);
    }
  }

  display(position: UpdatePosition) {
    if (!Array.isArray(position)) {
      if (position.messageType === "custom" && this.renderers.has(position.message.customType))
        return false;
      // Starting messages have no shared draft list. Scope the row reservation
      // to Pi's mutable run options, not a producer or a previous run.
      if (startingRow in position.systemPromptOptions) return false;
      Object.defineProperty(position.systemPromptOptions, startingRow, { value: true });
      return true;
    }
    // Earlier extensions may already have proposed a row at this boundary.
    for (let i = position.length - 1; i >= 0; i--) {
      const entry = position[i];
      if (entry?.type === "compaction") return true;
      if (entry?.type === "custom_message" && entry.display && this.renderers.has(entry.customType))
        return false;
    }
    this.sync();
    return !this.segment.last;
  }

  // Live message_start can mount a visible notification before persistence.
  // Pi passes the same details to its renderer and the retained entry.
  private notification(message: Message) {
    const { details } = message;
    if (!details || typeof details !== "object") return;
    const existing = this.slots.get(details);
    if (existing) return existing;
    const renderer = this.renderers.get(message.customType);
    if (!renderer) return;
    const activity = renderer.activity(details);
    if (!activity.length) return;
    if (message.display) {
      this.slots.set(details, this.segment.add());
    }
    this.segment.notify({ message, render: renderer.render, activity });
    return this.segment.last;
  }

  renderMessage(message: Message, options: MessageRenderOptions, theme: Theme) {
    this.sync();
    const slot = this.notification(message);
    if (!slot) return;
    if (options.expanded) return slot.expanded(options, theme);
    slot.update([]);
    return slot.view(theme, options.outputPad);
  }

  // Pi synthesizes an error result for every unfinished call before persisting
  // the assistant message. None ran; show one response outcome, not tool failures.
  private assistant(message: AssistantMessage) {
    const interrupted = message.stopReason === "aborted" || message.stopReason === "error";
    const truncated = message.stopReason === "length";
    const calls = message.content.filter((part) => part.type === "toolCall");
    if (interrupted && calls.some((call) => this.slots.has(call.id))) return;
    if (
      truncated ||
      (interrupted && !calls.length) ||
      message.content.some((part) => part.type === "text" && part.text.trim())
    ) {
      this.segment = new Segment(this);
    }
    // Pi already shows its own truncation notice when the token limit prevented execution.
    let outcome: Activity[] | undefined = truncated
      ? []
      : interrupted
        ? [{ name: "response", status: message.stopReason === "aborted" ? "cancelled" : "error" }]
        : undefined;
    for (const call of calls) {
      if (participates(call.name)) {
        this.slots.set(call.id, this.segment.add(outcome));
        if (outcome) outcome = [];
      } else this.segment = new Segment(this);
    }
  }

  messageEnd(message: AssistantMessage) {
    if (message.stopReason !== "error" && message.stopReason !== "aborted") return;
    this.sync();
    this.assistant(message);
  }

  private append(entry: SessionEntry) {
    if (entry.type === "compaction" || entry.type === "branch_summary") {
      this.segment = new Segment(this);
    } else if (entry.type === "custom_message" && this.renderers.has(entry.customType)) {
      const [message] = sessionEntryToContextMessages(entry);
      if (message?.role === "custom") this.notification(message);
    } else if (entry.type === "message") {
      const { message } = entry;
      if (message.role === "user" || message.role === "bashExecution") {
        this.segment = new Segment(this);
      } else if (message.role === "assistant") this.assistant(message);
    }
  }

  sync(segment?: Segment) {
    if (segment && segment !== this.segment) return;
    const leaf = this.history.getLeafEntry();
    if (leaf?.id === this.leaf) return;
    let cursor = leaf;
    const added: SessionEntry[] = [];
    while (this.leaf && cursor && cursor.id !== this.leaf && cursor.type !== "compaction") {
      added.push(cursor);
      cursor = cursor.parentId ? this.history.getEntry(cursor.parentId) : undefined;
    }
    if (cursor && cursor.id === this.leaf) {
      for (const entry of added.reverse()) this.append(entry);
    } else {
      this.slots.clear();
      this.segment = new Segment(this);
      const entries = this.history.buildContextEntries();
      // Kept entries follow the summary on replay but precede it at live compaction.
      const summary = entries[0]?.type === "compaction" ? entries[0] : undefined;
      for (const entry of entries) {
        if (summary && entry.parentId === summary.id) this.segment = new Segment(this);
        this.append(entry);
      }
      if (summary && leaf?.id === summary.id) this.segment = new Segment(this);
    }
    this.leaf = leaf?.id;
  }

  tool(id: string) {
    this.sync();
    return this.slots.get(id);
  }
}

function summarize(name: string, status: Activity["status"], details?: unknown): Activity[] {
  const items = name === "codemode" ? codemodeActivity(details, status) : [{ name, status }];
  return items.filter((item) => item.name !== "ask" || item.status === "error");
}

// Pi can mount replay components before session_start on reload or rebind.
interface Binding {
  current: Conversation | null | undefined;
  pending: Set<() => void>;
}

function grouped(binding: Binding, name: string, original: ToolRenderers): ToolRenderers {
  const { renderCall, renderResult } = original;
  if (!renderCall || !renderResult) return original;
  return {
    renderShell: "self",
    renderCall(args, theme, ctx) {
      // A TUI row is mounted before execution, including during history replay.
      // Standalone renderers (HTML export) receive an already started call.
      if (!ctx.executionStarted && !ctx.state.conversation) {
        ctx.state.conversation = true;
        if (binding.current === undefined) binding.pending.add(ctx.invalidate);
      }
      if (!ctx.state.conversation) return renderCall(args, theme, ctx);
      const slot = binding.current?.tool(ctx.toolCallId);
      if (!ctx.executionStarted && ctx.isPartial) {
        // Live calls complete their arguments before launch; replay skips that step.
        return ctx.expanded || (slot && !ctx.argsComplete) ? renderCall(args, theme, ctx) : empty;
      }
      if (!slot) return renderCall(args, theme, ctx);
      if (ctx.expanded) {
        slot.update(undefined);
        return renderCall(args, theme, ctx);
      }
      if (ctx.isPartial) slot.update(summarize(name, "running"));
      return slot.view(theme, ctx.outputPad);
    },
    renderResult(result, options, theme, ctx) {
      const slot = ctx.state.conversation ? binding.current?.tool(ctx.toolCallId) : undefined;
      if (!slot) return renderResult(result, options, theme, ctx);
      if (ctx.expanded) return slot.expanded(ctx, theme, renderResult(result, options, theme, ctx));
      slot.update(
        summarize(name, ctx.isError ? "error" : ctx.isPartial ? "running" : "ok", result.details),
      );
      return empty;
    },
  };
}

export function registerConversation(pi: ExtensionAPI) {
  const binding: Binding = { current: undefined, pending: new Set() };
  pi.on("session_start", (_event, ctx) => {
    binding.current =
      ctx.mode === "tui"
        ? new Conversation(
            ctx.sessionManager,
            notificationRenderers(pi.events, {
              render: (message, options, theme) =>
                binding.current?.renderMessage(message, options, theme),
              display: (position) => binding.current?.display(position) ?? true,
            }),
          )
        : null;
    if (binding.current) for (const refresh of binding.pending) refresh();
    binding.pending.clear();
  });
  pi.on("before_agent_start", (event) => binding.current?.beforeStart(event));
  pi.on("message_end", ({ message }) => {
    if (message.role === "assistant") binding.current?.messageEnd(message);
  });
  pi.on("session_shutdown", () => {
    binding.current = null;
    binding.pending.clear();
  });
  pi.registerToolRenderer((name, next) => {
    const original = resolveCompactToolRenderer(name, next);
    return original && participates(name) ? grouped(binding, name, original) : original;
  });
}
