import type { Message, Model } from "@earendil-works/pi-ai";

export const MAX_BTW_TOPICS = 32;

export type BtwStatus = "running" | "complete" | "cancelled" | "error";
export type BtwPhase = "thinking" | "reading" | "responding";

export interface BtwTurn {
  question: string;
  promptText: string;
  answer: string;
  status: BtwStatus;
  phase?: BtwPhase;
  error?: string;
  startedAt: number;
  finishedAt?: number;
}

export interface BtwTopic {
  id: number;
  turns: BtwTurn[];
  /**
   * Full side-turn messages (including read-only tool calls and results) across cleanly
   * completed turns on the same model. Cleared after cancel/error/truncation or model change
   * so follow-ups fall back to visible question/answer pairs.
   */
  replay?: Message[];
  replayModelKey?: string;
}

export function latestTurn(topic: BtwTopic): BtwTurn {
  const turn = topic.turns.at(-1);
  if (!turn) throw new Error("BTW topic has no turns");
  return turn;
}

export function modelKeyOf(model: Pick<Model<string>, "provider" | "id" | "api">): string {
  return `${model.provider}/${model.id}/${model.api}`;
}

export function fallbackHistoryMessages(
  turns: readonly BtwTurn[],
  model: Pick<Model<string>, "provider" | "id" | "api">,
): Message[] {
  const messages: Message[] = [];
  for (const turn of turns) {
    messages.push({
      role: "user",
      content: [{ type: "text", text: turn.promptText }],
      timestamp: turn.startedAt,
    });
    const text = turn.answer.trim();
    if (!text) continue;
    messages.push({
      role: "assistant",
      content: [{ type: "text", text }],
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
  private nextId = 1;
  private activeAbort: AbortController | undefined;
  private readonly listeners = new Set<(event: "update" | "reset") => void>();

  watch(listener: (event: "update" | "reset") => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  notify(event: "update" | "reset" = "update"): void {
    for (const listener of this.listeners) listener(event);
  }

  createTopic(question: string, promptText: string, now = Date.now()): BtwTopic {
    const turn: BtwTurn = {
      question,
      promptText,
      answer: "",
      status: "running",
      phase: "thinking",
      startedAt: now,
    };
    const topic: BtwTopic = { id: this.nextId++, turns: [turn] };
    this.topics.unshift(topic);
    if (this.topics.length > MAX_BTW_TOPICS) this.topics.length = MAX_BTW_TOPICS;
    return topic;
  }

  appendFollowUp(topic: BtwTopic, question: string, promptText: string, now = Date.now()): BtwTurn {
    const turn: BtwTurn = {
      question,
      promptText,
      answer: "",
      status: "running",
      phase: "thinking",
      startedAt: now,
    };
    topic.turns.push(turn);
    return turn;
  }

  beginRequest(): AbortController {
    this.activeAbort?.abort();
    const controller = new AbortController();
    this.activeAbort = controller;
    return controller;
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
