import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type RequestListener, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  createCodemodeExtension,
  type ExtensionContext,
  type ExtensionFactory,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";
import { WEB_ACCESS_GUIDELINE } from "../index.ts";

const nativeFetch = globalThis.fetch;
const webAccessPath = fileURLToPath(new URL("../index.ts", import.meta.url));
const ENV_KEYS = [
  "HOME",
  "USERPROFILE",
  "PI_OFFLINE",
  "PI_CODING_AGENT_DIR",
  "DEEPSEEK_API_KEY",
  "EXA_API_KEY",
  "PARALLEL_API_KEY",
] as const;

async function startHttpFixture(t: TestContext, handler: RequestListener) {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  t.after(
    () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  );
  return address.port;
}

function writeSseTurn(
  reply: ServerResponse,
  id: string,
  delta: Record<string, unknown>,
  finishReason: "tool_calls" | "stop",
) {
  reply.writeHead(200, { "content-type": "text/event-stream" });
  reply.end(
    `data: ${JSON.stringify({ id, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n` +
      `data: ${JSON.stringify({
        id,
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      })}\n\n` +
      "data: [DONE]\n\n",
  );
}

async function loadSession(
  t: TestContext,
  options: {
    config?: string;
    extensionFactories?: ExtensionFactory[];
    modelsConfig?: object;
    tools?: string[];
  } = {},
) {
  const previous = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
  delete process.env.DEEPSEEK_API_KEY;
  delete process.env.EXA_API_KEY;
  delete process.env.PARALLEL_API_KEY;
  t.mock.method(globalThis, "fetch", async () => {
    throw new Error("Unexpected network call");
  });

  const directory = await mkdtemp(join(tmpdir(), "pi-web-extension-"));
  process.env.HOME = directory;
  process.env.USERPROFILE = directory;
  process.env.PI_OFFLINE = "1";
  process.env.PI_CODING_AGENT_DIR = directory;

  if (options.config !== undefined)
    await writeFile(join(directory, "web-access.json"), options.config);
  const modelsPath = options.modelsConfig ? join(directory, "models.json") : null;
  if (modelsPath) await writeFile(modelsPath, JSON.stringify(options.modelsConfig));

  let boundCtx: ExtensionContext | undefined;
  const runtime = await createAgentSessionRuntime(
    async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
      const settingsManager = SettingsManager.inMemory();
      const modelRuntime = await ModelRuntime.create({
        authPath: join(agentDir, "auth.json"),
        modelsPath,
        modelsStorePath: join(agentDir, "catalog.json"),
        refreshOnCreate: false,
        allowModelNetwork: false,
      });
      const services = await createAgentSessionServices({
        cwd,
        agentDir,
        settingsManager,
        modelRuntime,
        resourceLoaderOptions: {
          additionalExtensionPaths: [webAccessPath],
          extensionFactories: [
            ...(options.extensionFactories ?? []),
            (pi) => {
              pi.on("session_start", (_event, ctx) => {
                boundCtx = ctx;
              });
            },
          ],
          noExtensions: true,
          noSkills: true,
          noPromptTemplates: true,
          noThemes: true,
          noContextFiles: true,
        },
      });
      const created = await createAgentSessionFromServices({
        services,
        sessionManager,
        ...(sessionStartEvent ? { sessionStartEvent } : {}),
        ...(options.tools ? { tools: options.tools } : {}),
      });
      return { ...created, services, diagnostics: services.diagnostics };
    },
    { cwd: directory, agentDir: directory, sessionManager: SessionManager.inMemory(directory) },
  );
  t.after(async () => {
    await runtime.dispose();
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  assert.deepEqual(runtime.diagnostics, []);
  const loader = runtime.services.resourceLoader;
  assert.deepEqual(loader.getExtensions().errors, []);

  const session = runtime.session;
  await session.bindExtensions({ mode: "print" });

  const executeTool = (
    name: "web_search" | "web_fetch",
    id: string,
    args: Record<string, unknown>,
  ) => {
    const definition = session.getToolDefinition(name);
    assert.ok(definition && boundCtx);
    return definition.execute(id, args as never, undefined, undefined, {
      ...boundCtx,
      tools: [],
      executeTool: async () => {
        throw new Error("Nested tool execution unused");
      },
    });
  };

  return { session, directory, modelRuntime: runtime.services.modelRuntime, loader, executeTool };
}

test("default visibility, independent search/fetch consent, live revocation, API key rotation, and malformed config reload", async (t) => {
  const { session, directory, loader, executeTool } = await loadSession(t);
  assert.equal(session.getActiveToolNames().includes("web_fetch"), false);
  assert.equal(session.getActiveToolNames().includes("web_search"), false);
  assert.doesNotMatch(session.systemPrompt, /web_fetch|web_search|hosted provider/u);

  await writeFile(join(directory, "web-access.json"), '{"search":false}');
  await session.reload();
  assert.equal(loader.getExtensions().errors.length, 1);
  assert.match(loader.getExtensions().errors[0]?.error ?? "", /Invalid web access configuration/u);
  assert.equal(
    session.getAllTools().some((tool) => ["web_fetch", "web_search"].includes(tool.name)),
    false,
  );

  await writeFile(
    join(directory, "web-access.json"),
    JSON.stringify({ fetch: { providers: { deepseek: {} } } }),
  );
  await session.reload();
  assert.equal(session.getActiveToolNames().includes("web_fetch"), true);
  assert.equal(session.getActiveToolNames().includes("web_search"), false);
  assert.match(
    session.systemPrompt,
    /- web_fetch: Fetch a public web page through a hosted provider/u,
  );
  assert.doesNotMatch(session.systemPrompt, /- web_search:/u);
  assert.equal(session.systemPrompt.split(WEB_ACCESS_GUIDELINE).length - 1, 1);

  session.setActiveToolsByName(["web_fetch", "web_search"]);

  let expectedKey = "sdk-key-1";
  let calls = 0;
  const port = await startHttpFixture(t, (incoming, reply) => {
    assert.equal(incoming.headers.authorization, `Bearer ${expectedKey}`);
    reply
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ title: "SDK fixture", content: "# Hosted\n\nBody." }));
  });
  t.mock.method(globalThis, "fetch", async (url: unknown, init?: RequestInit) => {
    calls++;
    assert.equal(url, "https://api.deepseek.com/v1/tools/fetch");
    return nativeFetch(`http://127.0.0.1:${port}/v1/tools/fetch`, init);
  });

  process.env.DEEPSEEK_API_KEY = expectedKey;
  await assert.rejects(
    executeTool("web_search", "s-disabled", { query: "API" }),
    /Search is disabled/u,
  );
  assert.equal(calls, 0);

  const first = await executeTool("web_fetch", "f-1", {
    url: "https://EXAMPLE.test:443/guide#section",
  });
  assert.match(first.content[0]?.type === "text" ? first.content[0].text : "", /SDK fixture/u);
  expectedKey = "sdk-key-2";
  process.env.DEEPSEEK_API_KEY = expectedKey;
  await executeTool("web_fetch", "f-2", { url: "https://example.test/guide" });
  assert.equal(calls, 2);

  await writeFile(join(directory, "web-access.json"), "{}");
  await assert.rejects(
    executeTool("web_fetch", "f-revoked", { url: "https://example.test/guide" }),
    /Fetch is disabled/u,
  );
  assert.equal(calls, 2);
});

test("DeepSeek, Exa, and Parallel expose active-provider descriptions and schemas, deduplicate guidelines, ignore Pi ModelRegistry credentials, and never fall back across providers", async (t) => {
  const configFor = (defaultProvider: "deepseek" | "exa" | "parallel") =>
    JSON.stringify({
      search: {
        providers: { deepseek: {}, exa: { mode: "deep", maxAgeHours: 24 }, parallel: {} },
        defaultProvider,
      },
      fetch: {
        providers: { deepseek: {}, exa: { maxAgeHours: 12 }, parallel: { maxAgeHours: 6 } },
        defaultProvider,
      },
    });

  const { session, directory, modelRuntime, executeTool } = await loadSession(t, {
    config: configFor("deepseek"),
    tools: ["web_search", "web_fetch"],
    modelsConfig: {
      providers: {
        deepseek: {
          baseUrl: "https://gateway.example.test/v1",
          apiKey: "gateway-chat-key-must-be-ignored",
          headers: { Authorization: "Bearer gateway-header-must-be-ignored" },
          models: [{ id: "gateway-chat-model" }],
        },
      },
    },
  });
  await modelRuntime.login("deepseek", "api_key", {
    prompt: async () => "stored-login-key-must-be-ignored",
    notify: () => {},
  });

  const seenUrls: string[] = [];
  let failProvider: "deepseek" | "exa" | "parallel" | undefined;
  t.mock.method(globalThis, "fetch", async (url: unknown, init?: RequestInit) => {
    const target = String(url);
    seenUrls.push(target);
    const headers = new Headers(init?.headers);
    if (target.startsWith("https://api.deepseek.com/")) {
      assert.equal(headers.get("authorization"), "Bearer env-deepseek-key");
      if (failProvider === "deepseek") return new Response("rate limit", { status: 429 });
      return target.endsWith("/search")
        ? Response.json({
            results: [
              {
                title: "DeepSeek Docs",
                url: "https://api-docs.deepseek.com",
                summary: "Summary.",
                snippet: "",
                content: "",
                site_name: null,
                date: null,
              },
            ],
          })
        : Response.json({ title: "DeepSeek Docs", content: "Body." });
    }
    if (target.startsWith("https://api.exa.ai/")) {
      assert.equal(headers.get("x-api-key"), "env-exa-key");
      if (failProvider === "exa") return new Response("rate limit", { status: 429 });
      return target.endsWith("/search")
        ? Response.json({
            results: [
              { url: "https://exa.ai/docs", title: "Exa Docs", highlights: ["Highlight."] },
            ],
          })
        : Response.json({
            results: [{ url: "https://exa.ai/docs", title: "Exa Docs", text: "Body." }],
          });
    }
    assert.equal(headers.get("x-api-key"), "env-parallel-key");
    if (failProvider === "parallel") return new Response("rate limit", { status: 429 });
    return target.endsWith("/v1/search")
      ? Response.json({
          results: [{ url: "https://docs.parallel.ai", title: "Parallel", excerpts: ["Excerpt."] }],
        })
      : Response.json({
          results: [
            {
              url: "https://docs.parallel.ai",
              title: "Parallel",
              excerpts: ["Excerpt."],
              full_content: "Body.",
            },
          ],
          errors: [],
        });
  });

  // Live routing changes before the registered DeepSeek schema refreshes.
  const args = { query: "API", need_content: false };
  const registered = session.getToolDefinition("web_search");
  assert.ok(registered && Check(registered.parameters, args));
  await writeFile(join(directory, "web-access.json"), configFor("parallel"));
  await assert.rejects(
    executeTool("web_search", "before-reload", args),
    /Parallel Search .*does not support need_content/u,
  );
  assert.deepEqual(seenUrls, []);

  for (const spec of [
    {
      provider: "deepseek" as const,
      envVar: "DEEPSEEK_API_KEY" as const,
      envValue: "env-deepseek-key",
      searchEndpoint: "https://api.deepseek.com/v1/tools/search",
      fetchEndpoint: "https://api.deepseek.com/v1/tools/fetch",
      searchDescription: /via DeepSeek/u,
      fetchDescription: /via DeepSeek/u,
      searchKeys: ["count", "need_content", "query"],
      fetchKeys: ["url"],
      rateLimitPattern: /DeepSeek Search HTTP 429/u,
    },
    {
      provider: "exa" as const,
      envVar: "EXA_API_KEY" as const,
      envValue: "env-exa-key",
      searchEndpoint: "https://api.exa.ai/search",
      fetchEndpoint: "https://api.exa.ai/contents",
      searchDescription: /via Exa/u,
      fetchDescription: /via Exa/u,
      searchKeys: [
        "after_date",
        "count",
        "exclude_domains",
        "include_domains",
        "max_age_hours",
        "mode",
        "need_content",
        "query",
      ],
      fetchKeys: ["max_age_hours", "objective", "url"],
      searchMode: "deep",
      searchAge: "24h",
      fetchAge: "12h",
      rateLimitPattern: /Exa Search HTTP 429/u,
    },
    {
      provider: "parallel" as const,
      envVar: "PARALLEL_API_KEY" as const,
      envValue: "env-parallel-key",
      searchEndpoint: "https://api.parallel.ai/v1/search",
      fetchEndpoint: "https://api.parallel.ai/v1/extract",
      searchDescription: /via Parallel/u,
      fetchDescription: /via Parallel/u,
      searchKeys: [
        "after_date",
        "count",
        "exclude_domains",
        "include_domains",
        "max_age_hours",
        "mode",
        "query",
      ],
      fetchKeys: ["max_age_hours", "objective", "url"],
      searchMode: "fast",
      searchAge: "index cache",
      fetchAge: "6h",
      rateLimitPattern: /Parallel Search HTTP 429/u,
    },
  ]) {
    process.env.DEEPSEEK_API_KEY = "env-deepseek-key";
    process.env.EXA_API_KEY = "env-exa-key";
    process.env.PARALLEL_API_KEY = "env-parallel-key";
    delete process.env[spec.envVar];

    await writeFile(join(directory, "web-access.json"), configFor(spec.provider));
    await session.reload();
    if (spec.provider !== "deepseek")
      assert.equal(modelRuntime.getProvider(spec.provider), undefined);
    assert.equal(session.systemPrompt.split(WEB_ACCESS_GUIDELINE).length - 1, 1);
    assert.doesNotMatch(
      session.systemPrompt,
      /Active search provider|Active fetch provider|web-access\.json/u,
    );

    const tools = session.getAllTools();
    const searchTool = tools.find((tool) => tool.name === "web_search");
    const fetchTool = tools.find((tool) => tool.name === "web_fetch");
    assert.ok(searchTool?.outputSchema && fetchTool?.outputSchema);
    const searchSchema = searchTool.outputSchema;
    const fetchSchema = fetchTool.outputSchema;
    assert.match(searchTool.description, spec.searchDescription);
    assert.match(fetchTool.description, spec.fetchDescription);
    type ToolSchema = { properties: Record<string, { description: string }> };
    const search = (searchTool.parameters as ToolSchema).properties;
    const fetch = (fetchTool.parameters as ToolSchema).properties;
    assert.deepEqual(Object.keys(search).sort(), spec.searchKeys);
    assert.deepEqual(Object.keys(fetch).sort(), spec.fetchKeys);
    if (spec.provider === "exa") {
      assert.match(fetch.url?.description ?? "", /2048 characters after normalization/u);
    }
    if (spec.provider !== "deepseek") {
      assert.ok(search.mode?.description.includes(`default: "${spec.searchMode}"`));
      assert.ok(search.max_age_hours?.description.includes(`default: ${spec.searchAge}`));
      assert.ok(fetch.max_age_hours?.description.includes(`default: ${spec.fetchAge}`));
    }

    seenUrls.length = 0;
    await assert.rejects(
      executeTool("web_search", `${spec.provider}-missing`, { query: "Node.js" }),
      new RegExp(`Configure ${spec.envVar}`, "u"),
    );
    assert.deepEqual(seenUrls, []);

    process.env[spec.envVar] = spec.envValue;
    failProvider = undefined;
    const searched = await executeTool("web_search", `${spec.provider}-s`, { query: "Node.js" });
    assert.equal(Check(searchSchema, searched.structuredContent), true);
    const fetched = await executeTool("web_fetch", `${spec.provider}-f`, {
      url: "https://example.test/docs",
    });
    assert.equal(Check(fetchSchema, fetched.structuredContent), true);
    assert.deepEqual(seenUrls, [spec.searchEndpoint, spec.fetchEndpoint]);

    seenUrls.length = 0;
    failProvider = spec.provider;
    await assert.rejects(
      executeTool("web_search", `${spec.provider}-429`, { query: "Node.js" }),
      spec.rateLimitPattern,
    );
    assert.deepEqual(seenUrls, [spec.searchEndpoint]);
  }
});

test("web_search and web_fetch expose structuredContent matching outputSchema to codemode scripts", async (t) => {
  let mockTurn = 0;
  const code = `
    const [searched, page] = await Promise.all([
      tools.web_search({ query: "Node 26", need_content: true }),
      tools.web_fetch({ url: "https://nodejs.org/en/blog" }),
    ]);
    return {
      provider: searched.provider,
      firstUrl: searched.results[0].url,
      omitted: searched.omittedInvalidUrls,
      pageTitle: page.title,
      rawBody: page.content,
    };
  `;
  const llmPort = await startHttpFixture(t, (_req, reply) => {
    if (mockTurn++ === 0) {
      writeSseTurn(
        reply,
        "cmpl_1",
        {
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id: "call_cm",
              type: "function",
              function: { name: "codemode", arguments: JSON.stringify({ code }) },
            },
          ],
        },
        "tool_calls",
      );
      return;
    }
    writeSseTurn(reply, "cmpl_2", { role: "assistant", content: "Done." }, "stop");
  });

  const { session, modelRuntime } = await loadSession(t, {
    config: JSON.stringify({
      search: { providers: { deepseek: {} } },
      fetch: { providers: { deepseek: {} } },
    }),
    extensionFactories: [createCodemodeExtension({ mode: "on" })],
    tools: ["web_search", "web_fetch", "codemode"],
    modelsConfig: {
      providers: {
        mock: {
          baseUrl: `http://127.0.0.1:${llmPort}/v1`,
          apiKey: "mock-key",
          api: "openai-completions",
          models: [
            {
              id: "mock-model",
              name: "Mock",
              reasoning: false,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 32000,
              maxTokens: 4096,
            },
          ],
        },
      },
    },
  });

  process.env.DEEPSEEK_API_KEY = "cm-deepseek-key";
  t.mock.method(globalThis, "fetch", async (url: unknown, init?: RequestInit) => {
    if (String(url).startsWith(`http://127.0.0.1:${llmPort}/`))
      return nativeFetch(String(url), init);
    if (url === "https://api.deepseek.com/v1/tools/search") {
      return Response.json({
        results: [
          {
            title: "Node 26 Release",
            url: "https://nodejs.org/en/blog/release/v26.0.0",
            summary: "Major V8 update.",
            snippet: "",
            content: "Detailed changelog content.",
            site_name: "Node.js",
            date: "2026-04-21",
          },
          {
            title: "Invalid",
            url: "ftp://invalid.example.test",
            summary: "",
            snippet: "",
            content: "",
            site_name: null,
            date: null,
          },
        ],
      });
    }
    assert.equal(url, "https://api.deepseek.com/v1/tools/fetch");
    return Response.json({
      title: "Node 26 Guide",
      content: "# Node 26\n\nBody without wrapper header.",
    });
  });

  const mockModel = modelRuntime.getProvider("mock")?.getModels()[0];
  assert.ok(mockModel);
  await session.setModel(mockModel);
  await session.prompt("Run codemode web search and fetch");

  const cmResult = session.messages.find(
    (msg) => msg.role === "toolResult" && msg.toolName === "codemode",
  );
  assert.ok(cmResult && cmResult.role === "toolResult");
  assert.equal(cmResult.isError, false, JSON.stringify(cmResult.content));
  const payloadPart = cmResult.content.at(1);
  assert.ok(payloadPart && payloadPart.type === "text");
  assert.deepEqual(JSON.parse(payloadPart.text), {
    provider: "deepseek",
    firstUrl: "https://nodejs.org/en/blog/release/v26.0.0",
    omitted: 1,
    pageTitle: "Node 26 Guide",
    rawBody: "# Node 26\n\nBody without wrapper header.",
  });
});
