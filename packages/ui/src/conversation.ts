import type {
  ExtensionAPI,
  ExtensionContext,
  SessionEntry,
  Theme,
  ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { type Component, Container } from "@earendil-works/pi-tui";
import { type Activity, activityLine } from "./activity.ts";
import { codemodeActivity } from "./codemode-activity.ts";
import { padComponent } from "./compact.ts";
import { isCompactTool, resolveCompactToolRenderer } from "./tools.ts";

const empty = new Container();
const hidden: string[] = [];
const suiteTools = new Set([
  "ask",
  "bash_cancel",
  "subagent",
  "subagent_cancel",
  "subagent_list",
  "subagent_send",
  "subagent_wait",
  "swarm",
  "web_fetch",
  "web_search",
]);

function participates(name: string) {
  return isCompactTool(name) || suiteTools.has(name);
}

// A slot belongs to the original call, not to a render pass. Only the first
// contributing slot paints the line. Expanding it leaves its siblings visible.
class Segment {
  private readonly slots = new Map<Slot, Activity[]>();
  private layout: { width: number; anchor: Slot | undefined; lines: string[] } | undefined;

  add(): Slot {
    const slot = {
      update: (items: Activity[]) => {
        this.slots.set(slot, items);
        this.layout = undefined;
      },
      view: (theme: Theme, pad: number) =>
        padComponent(
          {
            invalidate: () => {
              this.layout = undefined;
            },
            render: (width) => {
              if (this.layout?.width !== width) {
                const items: Activity[] = [];
                let anchor: Slot | undefined;
                for (const [member, part] of this.slots) {
                  if (part.length) anchor ??= member;
                  for (const item of part) items.push(item);
                }
                const line = activityLine(items, theme, width);
                this.layout = { width, anchor, lines: line ? [line] : [] };
              }
              return this.layout.anchor === slot ? this.layout.lines : hidden;
            },
          },
          pad,
        ),
    };
    slot.update([]);
    return slot;
  }
}

interface Slot {
  update(items: Activity[]): void;
  view(theme: Theme, pad: number): Component;
}

type History = Pick<
  ExtensionContext["sessionManager"],
  "getLeafEntry" | "getEntry" | "buildContextEntries"
>;

// Read the same retained entries Pi uses to lay out the transcript. Order comes
// from assistant content, never from parallel tools' completion order.
export class Conversation {
  private readonly calls = new Map<string, Slot>();
  private messages = new WeakMap<object, Slot>();
  private segment = new Segment();
  private leaf: string | undefined;

  private readonly history: History;

  constructor(history: History) {
    this.history = history;
  }

  private append(entry: SessionEntry) {
    if (entry.type === "compaction" || entry.type === "branch_summary") {
      this.segment = new Segment();
    } else if (
      entry.type === "custom_message" &&
      entry.display &&
      entry.details &&
      typeof entry.details === "object"
    ) {
      this.messageSlot(entry.details);
    } else if (entry.type === "message") {
      const { message } = entry;
      if (message.role === "user" || message.role === "bashExecution") {
        this.segment = new Segment();
      } else if (message.role === "assistant") {
        if (message.stopReason === "error" || message.stopReason === "aborted") {
          this.segment = new Segment();
          return;
        }
        if (message.content.some((c) => c.type === "text" && c.text.trim()))
          this.segment = new Segment();
        for (const call of message.content) {
          if (call.type !== "toolCall") continue;
          if (call.name === "ask") this.calls.set(call.id, new Segment().add());
          else if (participates(call.name)) this.calls.set(call.id, this.segment.add());
          else this.segment = new Segment();
        }
      }
    }
  }

  private sync() {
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
      this.calls.clear();
      this.messages = new WeakMap();
      this.segment = new Segment();
      const entries = this.history.buildContextEntries();
      // Kept entries follow the summary on replay but precede it at live compaction.
      const summary = entries[0]?.type === "compaction" ? entries[0] : undefined;
      for (const entry of entries) {
        if (summary && entry.parentId === summary.id) this.segment = new Segment();
        this.append(entry);
      }
      if (summary && leaf?.id === summary.id) this.segment = new Segment();
    }
    this.leaf = leaf?.id;
  }

  // Pi passes the same details object to the renderer and the retained entry.
  // A live message_start can mount the row before message_end persists it.
  private messageSlot(details: object) {
    let slot = this.messages.get(details);
    if (!slot) {
      slot = this.segment.add();
      this.messages.set(details, slot);
    }
    return slot;
  }

  message(details: object) {
    this.sync();
    return this.messageSlot(details);
  }

  tool(id: string) {
    this.sync();
    return this.calls.get(id);
  }
}

function summarize(name: string, status: Activity["status"], details?: unknown): Activity[] {
  return name === "codemode" ? codemodeActivity(details, status) : [{ name, status }];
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
        slot.update([]);
        return renderCall(args, theme, ctx);
      }
      if (ctx.isPartial) slot.update(summarize(name, "running"));
      return slot.view(theme, ctx.outputPad);
    },
    renderResult(result, options, theme, ctx) {
      const conversation = binding.current;
      if (conversation && !ctx.expanded && ctx.state.conversation) {
        const slot = conversation.tool(ctx.toolCallId);
        if (
          slot &&
          name === "ask" &&
          !ctx.isError &&
          !ctx.isPartial &&
          (result.details as { cancelled?: boolean } | undefined)?.cancelled
        ) {
          slot.update([{ name, status: "cancelled" }]);
          return empty;
        }
        if (slot) {
          slot.update(
            summarize(
              name,
              ctx.isError ? "error" : ctx.isPartial ? "running" : "ok",
              result.details,
            ),
          );
          return empty;
        }
      }
      return renderResult(result, options, theme, ctx);
    },
  };
}

export function registerConversation(pi: ExtensionAPI) {
  const binding: Binding = { current: undefined, pending: new Set() };
  pi.on("session_start", (_event, ctx) => {
    binding.current = ctx.mode === "tui" ? new Conversation(ctx.sessionManager) : null;
    if (binding.current) for (const refresh of binding.pending) refresh();
    binding.pending.clear();
  });
  pi.on("session_shutdown", () => {
    binding.current = null;
    binding.pending.clear();
  });
  pi.events.on("pi-ui:conversation", (connect) => {
    if (binding.current === null || typeof connect !== "function") return;
    connect(binding.current);
    if (!binding.current) binding.pending.add(() => connect(binding.current));
  });
  pi.registerToolRenderer((name, next) => {
    const original = resolveCompactToolRenderer(name, next);
    return original && participates(name) ? grouped(binding, name, original) : original;
  });
}
