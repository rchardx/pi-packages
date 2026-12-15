import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";

export async function waitFor(condition: () => boolean, description: string) {
  const deadline = Date.now() + 25_000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, `Timed out waiting for ${description}`);
    await delay(25);
  }
}

export interface Turn {
  text: string;
  tools: string[];
  results: string[];
}

export type Reply = string | { name: string; args: Record<string, unknown> }[];

/** Serve scripted responses to Pi sessions and their child processes on loopback only. */
export async function startMockModel(respond: (turn: Turn) => Reply) {
  let callId = 0;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const {
      messages,
      tools = [],
    }: {
      messages: { role: string; content: string | { text: string }[] | null }[];
      tools?: { function: { name: string } }[];
    } = JSON.parse(body);
    const texts = messages.map(({ content }) =>
      Array.isArray(content) ? content.map((part) => part.text).join("\n") : (content ?? ""),
    );
    const reply = respond({
      text: texts.join("\n"),
      tools: tools.map((tool) => tool.function.name).sort(),
      results: texts.filter((_, i) => messages[i]?.role === "tool"),
    });
    const delta =
      typeof reply === "string"
        ? { content: reply }
        : {
            tool_calls: reply.map(({ name, args }, index) => ({
              index,
              id: `call-${++callId}`,
              type: "function",
              function: { name, arguments: JSON.stringify(args) },
            })),
          };
    const header = { id: "mock", object: "chat.completion.chunk", created: 1, model: "test-model" };
    const first = {
      ...header,
      choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: null }],
    };
    const last = {
      ...header,
      choices: [
        { index: 0, delta: {}, finish_reason: typeof reply === "string" ? "stop" : "tool_calls" },
      ],
      usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
    };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`data: ${JSON.stringify(first)}\n\ndata: ${JSON.stringify(last)}\n\ndata: [DONE]\n\n`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;
  const modelsJson = JSON.stringify({
    providers: {
      mock: {
        baseUrl,
        api: "openai-completions",
        apiKey: "test-only",
        models: [
          { id: "test-model", cost: { input: 1000, output: 2000, cacheRead: 0, cacheWrite: 0 } },
        ],
      },
    },
  });
  return {
    baseUrl,
    modelsJson,
    close() {
      server.closeAllConnections();
      return server[Symbol.asyncDispose]();
    },
  };
}
