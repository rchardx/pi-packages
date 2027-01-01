import type { Message, Model } from "@earendil-works/pi-ai";

export const MAX_BTW_TOPICS = 32;

export type BtwStatus = "running" | "complete" | "truncated" | "cancelled" | "error";
export type BtwPhase = "thinking" | "reading" | "responding";

export interface BtwTurn {
  question: string;
  /** Visible text so far, with one blank line between nonempty rounds. */
  answer: string;
  status: BtwStatus;
  phase?: BtwPhase;
  error?: string;
  startedAt: number;
  finishedAt?: number;
}

export interface BtwTopic {
  turns: BtwTurn[];
  /** Only a cleanly finished exchange has a reusable tool transcript. */
  replay?: Message[];
}

export function latestTurn(topic: BtwTopic): BtwTurn {
  const turn = topic.turns.at(-1);
  if (!turn) throw new Error("BTW topic has no turns");
  return turn;
}

export function topicHistory(topic: BtwTopic, model: Model<string>): Message[] {
  const last = topic.replay?.at(-1);
  // The last assistant message identifies the physical model that completed the exchange.
  if (
    topic.replay &&
    last?.role === "assistant" &&
    last.provider === model.provider &&
    last.model === model.id &&
    last.api === model.api
  )
    return topic.replay;

  const messages: Message[] = [];
  for (const turn of topic.turns) {
    messages.push({
      role: "user",
      content: [{ type: "text", text: turn.question }],
      timestamp: turn.startedAt,
    });
    if (!turn.answer) continue;
    messages.push({
      role: "assistant",
      content: [{ type: "text", text: turn.answer }],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: turn.finishedAt ?? turn.startedAt,
    });
  }
  return messages;
}

export class BtwStore {
  readonly topics: BtwTopic[] = [];
  private activeAbort: AbortController | undefined;
  private readonly listeners = new Set<(event: "update" | "reset") => void>();

  watch(listener: (event: "update" | "reset") => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  notify(event: "update" | "reset" = "update"): void {
    for (const listener of this.listeners) listener(event);
  }

  beginTurn(question: string, existing?: BtwTopic) {
    this.cancelActive();
    const topic: BtwTopic = existing ?? { turns: [] };
    if (!existing) {
      this.topics.unshift(topic);
      if (this.topics.length > MAX_BTW_TOPICS) this.topics.length = MAX_BTW_TOPICS;
    }
    const turn: BtwTurn = {
      question,
      answer: "",
      status: "running",
      phase: "thinking",
      startedAt: Date.now(),
    };
    delete topic.replay;
    topic.turns.push(turn);
    const controller = new AbortController();
    this.activeAbort = controller;
    return { topic, turn, controller };
  }

  finishRequest(controller: AbortController): void {
    if (this.activeAbort === controller) this.activeAbort = undefined;
  }

  cancelActive(): void {
    this.activeAbort?.abort();
    this.activeAbort = undefined;
  }

  reset(): void {
    this.cancelActive();
    this.topics.length = 0;
    this.notify("reset");
  }
}
