import assert from "node:assert/strict";
import { once } from "node:events";
import fs, { access, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type RequestListener } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { gzipSync } from "node:zlib";
import {
  DefaultResourceLoader,
  initTheme,
  keyHint,
  SettingsManager,
  ToolExecutionComponent,
  type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import {
  CURSOR_MARKER,
  KeybindingsManager,
  setKeybindings,
  type Terminal,
  TUI_KEYBINDINGS,
  TuiMainScreen,
} from "@earendil-works/pi-tui";
import { Check } from "typebox/value";
import {
  ansiTheme,
  assertCardLines,
  assertClippedTitle,
} from "../../../scripts/card-assertions.ts";
import {
  DEEPSEEK_API_ORIGIN,
  EXA_API_ORIGIN,
  PARALLEL_API_ORIGIN,
  resolveDeepSeekHeaders,
  resolveExaHeaders,
  resolveParallelHeaders,
} from "../src/auth.ts";
import { loadConfig, parseConfig, resolveFetchTarget, resolveSearchTarget } from "../src/config.ts";
import { fetchParameters, MAX_FETCH_OBJECTIVE_CHARACTERS } from "../src/fetch.ts";
import { fetchDeepSeek, searchDeepSeek } from "../src/providers/deepseek.ts";
import { searchExa } from "../src/providers/exa.ts";
import { fetchParallel, searchParallel } from "../src/providers/parallel.ts";
import { displayText, renderWebCall } from "../src/render.ts";
import {
  FETCH_TIMEOUT_MS,
  MAX_RESPONSE_BYTES,
  postJson,
  SEARCH_TIMEOUT_MS,
  withDeadline,
} from "../src/request.ts";
import { searchParameters } from "../src/search.ts";
import {
  normalizeFetchUrl,
  normalizeSearchFilters,
  normalizeSourceUrl,
  selectUsableResults,
} from "../src/url.ts";

const ESC = "\u001b";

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

function preserveEnv(
  t: TestContext,
  name: "DEEPSEEK_API_KEY" | "EXA_API_KEY" | "PARALLEL_API_KEY" | "PI_CODING_AGENT_DIR",
) {
  const previous = process.env[name];
  delete process.env[name];
  t.after(() => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  });
}

test("auth headers, hardcoded origins, and web-access.json parsing enforce strict consent invariants", async (t) => {
  assert.equal(DEEPSEEK_API_ORIGIN, "https://api.deepseek.com");
  assert.equal(EXA_API_ORIGIN, "https://api.exa.ai");
  assert.equal(PARALLEL_API_ORIGIN, "https://api.parallel.ai");

  for (const [envVar, resolver, headerName, formatValid, invalidValue] of [
    [
      "DEEPSEEK_API_KEY",
      resolveDeepSeekHeaders,
      "authorization",
      "Bearer valid-key",
      "bad-secret\r\nx-injected: 1",
    ],
    ["EXA_API_KEY", resolveExaHeaders, "x-api-key", "valid-key", "exa-secret-密钥"],
    ["PARALLEL_API_KEY", resolveParallelHeaders, "x-api-key", "valid-key", "parallel-secret-密钥"],
  ] as const) {
    preserveEnv(t, envVar);
    assert.throws(() => resolver(), new RegExp(`Configure ${envVar}`, "u"));
    process.env[envVar] = "  \t\n ";
    assert.throws(() => resolver(), new RegExp(`Configure ${envVar}`, "u"));
    process.env[envVar] = "  valid-key  ";
    assert.deepEqual(Object.fromEntries(resolver()), { [headerName]: formatValid });
    process.env[envVar] = invalidValue;
    assert.throws(
      () => resolver(),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(
          error.message,
          `Invalid ${envVar} header value; check the environment variable.`,
        );
        assert.equal(error.message.includes("secret"), false);
        return true;
      },
    );
  }

  assert.deepEqual(parseConfig({}), {});
  for (const valid of [
    { search: { providers: { exa: {} } } },
    { search: { providers: { parallel: {} } } },
    { search: { providers: { deepseek: {} } } },
    { fetch: { providers: { exa: { maxAgeHours: -1 } } } },
    { fetch: { providers: { parallel: { maxAgeHours: 0 } } } },
    {
      search: {
        providers: {
          exa: { mode: "auto", maxAgeHours: 24 },
          parallel: { mode: "fast", maxAgeHours: -1 },
          deepseek: {},
        },
        defaultProvider: "exa",
      },
      fetch: {
        providers: {
          exa: { maxAgeHours: 0 },
          parallel: { maxAgeHours: 12 },
          deepseek: {},
        },
        defaultProvider: "parallel",
      },
    },
  ]) {
    assert.deepEqual(parseConfig(valid), valid);
  }

  for (const badTop of [null, [], true, "text", { unknown: true }]) {
    assert.throws(() => parseConfig(badTop));
  }
  for (const key of ["search", "fetch"] as const) {
    for (const [setting, pattern] of [
      [null, new RegExp(`${key} must be an object`, "u")],
      [{}, new RegExp(`${key}\\.providers must be`, "u")],
      [{ provider: "exa" }, new RegExp(`Unknown field in ${key}`, "u")],
      [{ providers: {} }, new RegExp(`${key}\\.providers must enable at least one`, "u")],
      [{ providers: { anthropic: {} } }, /Unsupported .* provider "anthropic"/u],
      [{ providers: { deepseek: { apiKey: "x" } } }, /providers\.deepseek must be \{\}/u],
      [{ providers: { exa: { apiKey: "x" } } }, /Unknown field in .*\.providers\.exa/u],
      [{ providers: { parallel: { apiKey: "x" } } }, /Unknown field in .*\.providers\.parallel/u],
      [{ providers: { exa: { maxAgeHours: -2 } } }, /integer between -1 and 720/u],
      [{ providers: { exa: { maxAgeHours: 721 } } }, /integer between -1 and 720/u],
      [{ providers: { exa: { maxAgeHours: 1.5 } } }, /integer between -1 and 720/u],
      [{ providers: { deepseek: {}, exa: {} } }, /defaultProvider is required/u],
      [
        { providers: { deepseek: {} }, defaultProvider: "parallel" },
        /defaultProvider "parallel" must also be enabled/u,
      ],
      [
        { providers: { exa: {} }, defaultProvider: "invalid" },
        /defaultProvider must be one of the supported providers/u,
      ],
    ] as const) {
      assert.throws(() => parseConfig({ [key]: setting }), pattern);
    }
  }

  assert.throws(
    () => parseConfig({ search: { providers: { exa: { mode: "fast" } } } }),
    /search\.providers\.exa\.mode must be one of lite, auto, deep-lite, deep/u,
  );
  assert.throws(
    () => parseConfig({ search: { providers: { parallel: { mode: "auto" } } } }),
    /search\.providers\.parallel\.mode must be one of turbo, fast, basic, advanced/u,
  );
  assert.throws(
    () => parseConfig({ search: { providers: { exa: { mode: "lite", maxAgeHours: 24 } } } }),
    /cannot combine mode "lite" with maxAgeHours/u,
  );
  assert.throws(
    () => parseConfig({ fetch: { providers: { parallel: { maxAgeHours: -1 } } } }),
    /fetch\.providers\.parallel\.maxAgeHours must be an integer between 0 and 720/u,
  );

  assert.throws(() => resolveSearchTarget(undefined), /Search is disabled/u);
  assert.throws(() => resolveFetchTarget(undefined), /Fetch is disabled/u);
  for (const defaultProvider of ["exa", "parallel", "deepseek"] as const) {
    const parsed = parseConfig({
      search: { providers: { exa: {}, parallel: {}, deepseek: {} }, defaultProvider },
      fetch: { providers: { exa: {}, parallel: {}, deepseek: {} }, defaultProvider },
    });
    assert.equal(resolveSearchTarget(parsed.search).provider, defaultProvider);
    assert.equal(resolveFetchTarget(parsed.fetch).provider, defaultProvider);
  }

  const dir = await mkdtemp(join(tmpdir(), "pi-web-config-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configPath = join(dir, "web-access.json");
  assert.deepEqual(await loadConfig(configPath), {});
  await writeFile(configPath, "{");
  await assert.rejects(loadConfig(configPath), /Invalid web access configuration/u);
  assert.equal(await readFile(configPath, "utf8"), "{");
  await assert.rejects(loadConfig(dir), /Cannot read web access configuration/u);
});

test("tool parameter schemas, URL normalization, usable-result selection, and search filter validation uphold boundary rules", () => {
  const sampleUrl = "https://example.test/article";
  const exaFetchSchema = fetchParameters({ provider: "exa", options: {} });
  const parallelFetchSchema = fetchParameters({ provider: "parallel", options: {} });
  const deepSeekFetchSchema = fetchParameters({ provider: "deepseek" });
  const disabledFetchSchema = fetchParameters();

  for (const args of [
    { url: sampleUrl },
    { url: `${sampleUrl}#${"x".repeat(2048)}` },
    { url: sampleUrl, objective: "extract headers" },
    { url: sampleUrl, objective: "x".repeat(MAX_FETCH_OBJECTIVE_CHARACTERS), max_age_hours: 0 },
    { url: sampleUrl, max_age_hours: -1 },
    { url: sampleUrl, max_age_hours: 720 },
  ]) {
    assert.equal(Check(exaFetchSchema, args), true);
  }
  assert.equal(Check(parallelFetchSchema, { url: sampleUrl, max_age_hours: 0 }), true);
  assert.equal(Check(parallelFetchSchema, { url: sampleUrl, max_age_hours: -1 }), false);
  for (const narrow of [deepSeekFetchSchema, disabledFetchSchema]) {
    assert.equal(Check(narrow, { url: sampleUrl }), true);
    assert.equal(Check(narrow, { url: sampleUrl, objective: "focus" }), false);
    assert.equal(Check(narrow, { url: sampleUrl, max_age_hours: 0 }), false);
  }
  for (const args of [
    {},
    { url: "" },
    { url: "x".repeat(8193) },
    { url: sampleUrl, objective: "" },
    { url: sampleUrl, objective: "x".repeat(MAX_FETCH_OBJECTIVE_CHARACTERS + 1) },
    { url: sampleUrl, max_age_hours: -2 },
    { url: sampleUrl, max_age_hours: 721 },
    { url: sampleUrl, apiKey: "secret" },
  ]) {
    assert.equal(Check(exaFetchSchema, args), false);
  }

  const exaSearchSchema = searchParameters({ provider: "exa", options: {} });
  const parallelSearchSchema = searchParameters({ provider: "parallel", options: {} });
  const deepSeekSearchSchema = searchParameters({ provider: "deepseek" });
  const disabledSearchSchema = searchParameters();

  for (const args of [
    { query: "API" },
    { query: "API", need_content: true },
    { query: "API", mode: "lite" },
    { query: "API", mode: "deep", max_age_hours: 0 },
    {
      query: "API",
      include_domains: ["nodejs.org", "github.com/nodejs/node"],
      exclude_domains: ["nodejs.org/dist"],
      after_date: "2025-01-01",
    },
  ]) {
    assert.equal(Check(exaSearchSchema, args), true);
  }
  for (const [schema, maximum] of [
    [exaSearchSchema, 50],
    [parallelSearchSchema, 20],
    [deepSeekSearchSchema, 50],
  ] as const) {
    for (const count of [0, 1, maximum, maximum + 1]) {
      assert.equal(Check(schema, { query: "API", count }), count >= 1 && count <= maximum);
    }
  }
  assert.equal(Check(exaSearchSchema, { query: "API", mode: "advanced" }), false);

  assert.equal(
    Check(parallelSearchSchema, {
      query: `  ${"x".repeat(200)}  `,
      mode: "advanced",
      max_age_hours: -1,
      include_domains: [".edu"],
      after_date: "2025-01-01",
    }),
    true,
  );
  assert.equal(Check(parallelSearchSchema, { query: "API", need_content: true }), false);
  assert.equal(Check(parallelSearchSchema, { query: "API", mode: "lite" }), false);

  const deepSeekQuery = "🌍".repeat(128);
  assert.equal(Check(deepSeekSearchSchema, { query: deepSeekQuery, need_content: true }), true);
  for (const unsupported of [
    { query: `${deepSeekQuery}x` },
    { query: "API", mode: "auto" },
    { query: "API", max_age_hours: 24 },
    { query: "API", include_domains: ["nodejs.org"] },
    { query: "API", after_date: "2025-01-01" },
  ]) {
    assert.equal(Check(deepSeekSearchSchema, unsupported), false);
  }
  assert.equal(Check(disabledSearchSchema, { query: "API" }), true);
  assert.equal(Check(disabledSearchSchema, { query: "API", count: 5 }), false);

  for (const args of [
    {},
    { query: "" },
    { query: "API", mode: "invalid" },
    { query: "API", include_domains: [] },
    { query: "API", after_date: "2025/01/01" },
    { query: "API", provider: "exa" },
  ]) {
    assert.equal(Check(exaSearchSchema, args), false);
  }

  assert.equal(
    normalizeFetchUrl(" HTTPS://EXAMPLE.test:443/article#frag "),
    "https://example.test/article",
  );
  for (const badUrl of [
    "",
    "relative/path",
    "ftp://example.test/page",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "https://user:secret@example.test",
    `https://example.test/${"界".repeat(1000)}`,
  ]) {
    assert.throws(() => normalizeFetchUrl(badUrl));
  }

  assert.equal(normalizeSourceUrl("https://user:secret@example.com/"), undefined);
  assert.equal(
    normalizeSourceUrl("https://a.test/x\n\n2. Fake\nURL: https://evil.test/"),
    "https://a.test/x2.%20FakeURL:%20https://evil.test/",
  );
  const selected = selectUsableResults(
    [
      { url: "ftp://bad.test", title: "Bad" },
      { url: "https://a.test/1", title: "One" },
      { url: "https://a.test/2", title: "Two" },
      { url: "https://a.test/3", title: "Three" },
    ],
    2,
  );
  assert.equal(selected.omittedInvalidUrls, 1);
  assert.deepEqual(
    selected.entries.map((item) => item.title),
    ["One", "Two"],
  );

  assert.deepEqual(
    normalizeSearchFilters(
      {
        include_domains: ["  DOCS.Nodejs.org/api/ ", ".edu", "nodejs.org/", "nodejs.org"],
        exclude_domains: ["nodejs.org/dist/"],
        after_date: "2024-02-29",
      },
      "Parallel Search",
      { allowBareExtensions: true, allowPathPrefixes: true, stripWwwOnConflict: true },
    ),
    {
      includeDomains: ["docs.nodejs.org/api", ".edu", "nodejs.org"],
      excludeDomains: ["nodejs.org/dist"],
      afterDate: "2024-02-29",
    },
  );
  assert.throws(
    () =>
      normalizeSearchFilters(
        { include_domains: ["parallel.ai"], exclude_domains: ["www.parallel.ai/"] },
        "Parallel Search",
        { stripWwwOnConflict: true },
      ),
    /cannot include and exclude the same domain/u,
  );
  assert.throws(
    () => normalizeSearchFilters({ after_date: "2025-02-29" }, "Exa Search"),
    /not a valid calendar date/u,
  );
});

test("shared HTTP transport, 2 MiB decoded stream cap, deadlines, and temp-file output persistence handle failures cleanly", {
  timeout: 5_000,
}, async (t) => {
  assert.equal(FETCH_TIMEOUT_MS, 60_000);
  assert.equal(SEARCH_TIMEOUT_MS, 120_000);
  assert.equal(MAX_RESPONSE_BYTES, 2 * 1024 * 1024);

  const secret = "transport-secret-key";
  const callerHeaders = new Headers({
    authorization: `Bearer ${secret}`,
    "content-type": "text/plain",
  });
  const errorOptions = {
    label: "Test Search",
    providerLabel: "Test",
    tool: "search" as const,
  };

  // 1. Refuses HTTP redirects without following or leaking credentials, and leaves caller Headers unmutated.
  let mode:
    | "redirect"
    | "html"
    | "len_exceeded"
    | "gzip_bomb"
    | "chunk_bomb"
    | "stalled_body"
    | "disconnect" = "redirect";
  let closed: Promise<unknown[]> | undefined;
  let disconnect: (() => void) | undefined;
  const compressedBomb = gzipSync(JSON.stringify({ ok: "x".repeat(MAX_RESPONSE_BYTES) }));
  assert.ok(compressedBomb.byteLength < MAX_RESPONSE_BYTES);

  let redirectRequests = 0;
  const port = await startHttpFixture(t, (req, reply) => {
    assert.equal(req.headers.authorization, `Bearer ${secret}`);
    assert.equal(req.headers["content-type"], "application/json");
    closed = once(reply, "close");
    if (mode === "redirect") {
      redirectRequests++;
      if (req.url === "/leak") {
        reply.writeHead(200, { "content-type": "application/json" }).end('{"leaked":true}');
        return;
      }
      reply.writeHead(302, { location: "/leak" }).end();
      return;
    }
    if (mode === "html") {
      reply.writeHead(200, { "content-type": "text/html" }).write("<html>unfinished");
      return;
    }
    if (mode === "len_exceeded") {
      reply
        .writeHead(200, {
          "content-type": "application/json",
          "content-length": String(MAX_RESPONSE_BYTES + 1),
        })
        .write('{"partial":');
      return;
    }
    if (mode === "gzip_bomb") {
      reply
        .writeHead(200, {
          "content-type": "application/json",
          "content-encoding": "gzip",
          "content-length": compressedBomb.byteLength,
        })
        .end(compressedBomb);
      return;
    }
    if (mode === "chunk_bomb") {
      reply.writeHead(200, { "content-type": "application/json" });
      reply.write(Buffer.alloc(MAX_RESPONSE_BYTES));
      reply.write(Buffer.alloc(1));
      return;
    }
    if (mode === "stalled_body") {
      reply.writeHead(200, { "content-type": "application/json" }).write('{"results":[');
      return;
    }
    disconnect = () => reply.destroy();
    reply.writeHead(200, { "content-type": "application/json" }).write('{"results":[');
  });
  const endpoint = `http://127.0.0.1:${port}/v1/search`;
  const runPost = (signal?: AbortSignal, customFetch: typeof fetch = fetch) =>
    withDeadline("Test Search", 60_000, signal, (combined) =>
      postJson({
        endpoint,
        resolveHeaders: () => callerHeaders,
        body: { query: "API" },
        signal: combined,
        maxBytes: MAX_RESPONSE_BYTES,
        request: customFetch,
        errorOptions,
      }),
    );

  await assert.rejects(runPost(), /Cannot reach Test Search; network or redirect failure\./u);
  assert.equal(redirectRequests, 1);
  assert.equal(callerHeaders.get("content-type"), "text/plain");

  for (const [nextMode, pattern] of [
    ["html", /non-JSON response/u],
    ["len_exceeded", /exceeds the 2 MiB limit/u],
    ["gzip_bomb", /exceeds the 2 MiB limit/u],
    ["chunk_bomb", /exceeds the 2 MiB limit/u],
  ] as const) {
    mode = nextMode;
    await assert.rejects(runPost(), pattern);
    assert.ok(closed);
    await closed;
  }

  mode = "disconnect";
  await assert.rejects(
    runPost(undefined, async (target, init) => {
      const res = await fetch(target, init);
      disconnect?.();
      return res;
    }),
    { message: "Test Search response stream failed (UND_ERR_SOCKET)." },
  );

  // 2. Empty body, invalid JSON/UTF-8, whitelisted transport codes, caller cancellation, and deadline timeout.
  for (const [makeRes, pattern] of [
    [
      () => new Response(null, { headers: { "content-type": "application/json" } }),
      /empty response/u,
    ],
    [
      () => new Response("{", { headers: { "content-type": "application/json" } }),
      /invalid UTF-8 or JSON/u,
    ],
    [
      () =>
        new Response(new Uint8Array([0xff]), { headers: { "content-type": "application/json" } }),
      /invalid UTF-8 or JSON/u,
    ],
  ] as const) {
    await assert.rejects(
      runPost(undefined, async () => makeRes()),
      pattern,
    );
  }

  for (const [err, suffix] of [
    [new Error(secret, { cause: { code: "PRIVATE_SECRET" } }), ""],
    [Object.assign(new Error(secret), { code: "ECONNRESET" }), " (ECONNRESET)"],
    [new Error(secret, { cause: { code: "ENOTFOUND", message: secret } }), " (ENOTFOUND)"],
  ] as const) {
    await assert.rejects(
      runPost(undefined, async () => {
        throw err;
      }),
      { message: `Cannot reach Test Search; network or redirect failure${suffix}.` },
    );
  }

  t.mock.timers.enable({ apis: ["setTimeout"] });
  let markStarted: (() => void) | undefined;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const timedOutHeaders = assert.rejects(
    runPost(undefined, async (_url, init) => {
      markStarted?.();
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      });
    }),
    /Test Search timed out after 60 seconds/u,
  );
  await started;
  t.mock.timers.tick(60_000);
  await timedOutHeaders;

  // Total deadline also aborts a response whose 200 headers arrived but body stalled mid-stream.
  mode = "stalled_body";
  await assert.rejects(
    runPost(undefined, async (target, init) => {
      const res = await fetch(target, init);
      setImmediate(() => t.mock.timers.tick(60_000));
      return res;
    }),
    /Test Search timed out after 60 seconds/u,
  );
  assert.ok(closed);
  await closed;
  t.mock.timers.reset();

  // 3. Truncated output writes 0700/0600 temp files, cleans up partial writes on abort, and degrades on ENOSPC.
  const credentials = () => new Headers({ Authorization: `Bearer ${secret}` });
  const longText = `${"世界\n".repeat(12_000)}TailMarker`;
  const saved = await fetchDeepSeek("https://example.test/long", credentials, undefined, async () =>
    Response.json({ title: "Long", content: longText }),
  );
  const fullPath = saved.details.fullOutputPath;
  assert.ok(fullPath);
  t.after(() => rm(dirname(fullPath), { recursive: true, force: true }));
  assert.doesNotMatch(saved.content[0]?.text ?? "", /\uFFFD/u);
  assert.ok((await readFile(fullPath, "utf8")).endsWith("TailMarker"));
  if (process.platform !== "win32") {
    assert.equal((await stat(fullPath)).mode & 0o777, 0o600);
    assert.equal((await stat(dirname(fullPath))).mode & 0o777, 0o700);
  }

  const origWriteFile = fs.writeFile;
  const withFsMock = async <K extends "writeFile" | "mkdtemp">(
    method: K,
    impl: (typeof fs)[K],
    run: () => Promise<void>,
  ) => {
    const mocked = t.mock.method(fs, method, impl);
    syncBuiltinESMExports();
    try {
      await run();
    } finally {
      mocked.mock.restore();
      syncBuiltinESMExports();
    }
  };

  let partialPath: string | undefined;
  const abortController = new AbortController();
  await withFsMock(
    "writeFile",
    async (...args: Parameters<typeof origWriteFile>) => {
      partialPath = String(args[0]);
      await origWriteFile(...args);
      abortController.abort(new Error("caller cancelled"));
    },
    async () => {
      await assert.rejects(
        fetchDeepSeek("https://example.test/long", credentials, abortController.signal, async () =>
          Response.json({ title: "Long", content: "line\n".repeat(2100) }),
        ),
        { message: "caller cancelled" },
      );
      assert.ok(partialPath);
      await assert.rejects(access(dirname(partialPath)), { code: "ENOENT" });
    },
  );

  let enospcPath: string | undefined;
  await withFsMock(
    "writeFile",
    async (...args: Parameters<typeof origWriteFile>) => {
      enospcPath = String(args[0]);
      await origWriteFile(...args);
      throw Object.assign(new Error("ENOSPC /private/tmp/x"), { code: "ENOSPC" });
    },
    async () => {
      const degraded = await fetchDeepSeek(
        "https://example.test/long",
        credentials,
        undefined,
        async () => Response.json({ title: "Long", content: longText }),
      );
      assert.ok(enospcPath);
      await assert.rejects(access(dirname(enospcPath)), { code: "ENOENT" });
      assert.equal(degraded.details.fullOutputPath, undefined);
      assert.equal(degraded.structuredContent.content, longText);
      assert.match(
        degraded.content[0]?.text ?? "",
        /\[Output truncated\. Full fetched content could not be saved to a temporary file \(ENOSPC\)\.\]$/u,
      );
    },
  );

  await withFsMock(
    "mkdtemp",
    async () => {
      throw Object.assign(new Error("unwritable /secret/tmp"), { code: "bad/code" });
    },
    async () => {
      const degradedNoCode = await fetchDeepSeek(
        "https://example.test/long",
        credentials,
        undefined,
        async () => Response.json({ title: "Long", content: longText }),
      );
      assert.equal(degradedNoCode.details.fullOutputPath, undefined);
      assert.equal(degradedNoCode.structuredContent.content, longText);
      const noCodeText = degradedNoCode.content[0]?.text ?? "";
      assert.match(
        noCodeText,
        /\[Output truncated\. Full fetched content could not be saved to a temporary file\.\]$/u,
      );
      assert.doesNotMatch(noCodeText, /bad\/code|\/secret\/tmp/u);
    },
  );
});

test("TUI call/result cards render normalized fetch URLs, wrap expanded headings, omit empty-search expand hints, and strip VT500 controls", async (t) => {
  preserveEnv(t, "PI_CODING_AGENT_DIR");
  const directory = await mkdtemp(join(tmpdir(), "pi-web-render-"));
  process.env.PI_CODING_AGENT_DIR = directory;
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(
    join(directory, "web-access.json"),
    JSON.stringify({
      fetch: { providers: { deepseek: {} } },
      search: { providers: { deepseek: {} } },
    }),
  );

  const loader = new DefaultResourceLoader({
    cwd: directory,
    agentDir: directory,
    settingsManager: SettingsManager.inMemory(),
    additionalExtensionPaths: [fileURLToPath(new URL("../", import.meta.url))],
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await loader.reload();
  assert.deepEqual(loader.getExtensions().errors, []);
  const tools = new Map<string, ToolRenderers>();
  for (const extension of loader.getExtensions().extensions) {
    for (const [name, tool] of extension.tools) tools.set(name, tool.definition);
  }

  const terminal: Terminal = {
    columns: 80,
    rows: 24,
    kittyProtocolActive: false,
    start() {},
    stop() {},
    write() {},
    moveBy() {},
    hideCursor() {},
    showCursor() {},
    clearLine() {},
    clearFromCursor() {},
    clearScreen() {},
    setTitle() {},
    setProgress() {},
    setProgramStatus() {},
    async drainInput() {},
  };
  const ui = new TuiMainScreen(terminal);
  t.after(() => ui.stop());
  initTheme("dark");
  setKeybindings(
    new KeybindingsManager(
      { ...TUI_KEYBINDINGS, "app.tools.expand": { defaultKeys: "ctrl+o" } },
      { "app.tools.expand": "ctrl+g" },
    ),
  );

  const url = "https://example.test/article";
  const dsAuth = () => new Headers({ Authorization: "Bearer render-fixture" });
  const exaAuth = () => new Headers({ "x-api-key": "exa-render-key" });
  const parallelAuth = () => new Headers({ "x-api-key": "parallel-render-key" });

  const card = (
    kind: "fetch" | "search",
    args: unknown = kind === "fetch" ? { url } : { query: "release notes" },
  ) => {
    const def = tools.get(`web_${kind}`);
    assert.ok(def?.renderCall && def.renderResult);
    return new ToolExecutionComponent(
      `web_${kind}`,
      "render-fixture",
      args,
      { outputPad: 0 },
      def,
      ui,
      directory,
    );
  };
  const lines = (component: ToolExecutionComponent, expanded = false, width = 100) => {
    component.setExpanded(expanded);
    return component
      .render(width)
      .map((line) => stripVTControlCharacters(line).trimEnd())
      .filter(Boolean);
  };
  const text = (component: ToolExecutionComponent, expanded = false, width = 100) =>
    lines(component, expanded, width).join("\n");

  // 1. Streaming args, error cards, and VT500 display sanitizer (including APC BEL CURSOR_MARKER, non-SGR CSI, DCS, C1).
  assert.equal(displayText(`before${CURSOR_MARKER}after`), "beforeafter");
  assert.equal(
    displayText(
      `${ESC}[1Aerror: missing file | ${ESC}Pqfoo\u0007bar${ESC}\\ok | ${ESC}_Gf=100;ok${ESC}\\img | \u009d0;title\u009cdone`,
    ),
    "error: missing file | ok | img | done",
  );

  assertClippedTitle(renderWebCall("fetch", {}, ansiTheme));
  const fetchCard = card("fetch", {});
  assert.match(text(fetchCard), /^web_fetch/u);
  fetchCard.updateArgs({ url: `${url}#ignored-fragment` });
  fetchCard.setArgsComplete();
  fetchCard.markExecutionStarted();

  const errorSearchCard = card("search");
  for (const errCard of [fetchCard, errorSearchCard]) {
    errCard.updateResult({
      content: [{ type: "text", text: `${ESC}[2JHTTP 401: invalid API key` }],
      isError: true,
    });
    assert.equal(errCard.render(100).join("\n").includes(`${ESC}[2J`), false);
    for (const expanded of [false, true]) {
      const errRendered = text(errCard, expanded);
      assert.match(errRendered, /HTTP 401: invalid API key/u);
      assert.doesNotMatch(errRendered, /results|to expand|to collapse/u);
    }
  }

  const longTitle = "Comprehensive Architecture Guide for Distributed Event-Driven Storage Engines";
  const fetched = await fetchDeepSeek(`${url}#ignored-fragment`, dsAuth, undefined, async () =>
    Response.json({ title: longTitle, content: "# Body heading\n\nA **bold** paragraph." }),
  );
  fetchCard.updateResult({ ...fetched, isError: false, durationMs: 2400 });
  assert.deepEqual(lines(fetchCard), [
    `web_fetch  ${url}#ignored-fragment`,
    longTitle,
    "DeepSeek · 2.4s · ctrl+g to expand",
  ]);
  const hint = keyHint("app.tools.expand", "to expand");
  const metadata = fetchCard.render(100).join("");
  assert.ok(["39", "22;39"].some((sgr) => metadata.includes(` · ${ESC}[${sgr}m${hint}`)));
  // Narrow collapsed truncates title; narrow expanded wraps full title AND reveals normalized requested URL!
  assert.doesNotMatch(text(fetchCard, false, 42), /Storage Engines/u);
  const narrowExpandedFetch = lines(fetchCard, true, 42).join(" ");
  assert.ok(narrowExpandedFetch.includes("Storage Engines"));
  const wideExpandedFetch = lines(fetchCard, true, 100);
  assert.deepEqual(wideExpandedFetch.slice(0, 4), [
    `web_fetch  ${url}#ignored-fragment`,
    longTitle,
    "DeepSeek · 2.4s · ctrl+g to collapse",
    url,
  ]);
  assert.match(wideExpandedFetch.join("\n"), /Body heading[\s\S]*A bold paragraph\./u);
  assert.doesNotMatch(wideExpandedFetch.join("\n"), /Provider:|Requested URL:|Title:/u);

  // Raw rendered card output strips terminal sequences (while leaving model content untouched).
  const unsafePayload = `safe${ESC}[2J${ESC}]52;c;YQ==\u0007${CURSOR_MARKER}\u0000\u0007text`;
  const unsafeFetched = await fetchDeepSeek(url, dsAuth, undefined, async () =>
    Response.json({ title: unsafePayload, content: unsafePayload }),
  );
  const unsafeCard = card("fetch", { url: unsafePayload });
  unsafeCard.updateResult({ ...unsafeFetched, isError: false });
  unsafeCard.setExpanded(true);
  const rawRendered = unsafeCard.render(100).join("\n");
  for (const seq of [`${ESC}[2J`, `${ESC}]52;`, CURSOR_MARKER, "\u0000", "\u0007"]) {
    assert.equal(rawRendered.includes(seq), false);
  }
  assert.match(stripVTControlCharacters(rawRendered), /safetext/u);
  assert.equal(unsafeFetched.content[0]?.text.includes(unsafePayload), true);

  // Theme invalidation, background-preserving truncation, and strict width bounds across narrow Unicode layouts.
  for (const themeName of ["dark", "light"] as const) {
    initTheme(themeName);
    fetchCard.invalidate();
    for (const expanded of [false, true]) {
      fetchCard.setExpanded(expanded);
      for (const width of [20, 40, 80]) {
        assertCardLines(fetchCard.render(width), width);
      }
    }
  }
  initTheme("dark");

  // 2. Exa & Parallel cards: mode, excerpts, compact ISO dates, filter call hints, and legacy bodyLabels fallback.
  const focusedFetched = await fetchParallel(
    url,
    parallelAuth,
    { objective: "authentication headers" },
    undefined,
    async () =>
      Response.json({
        results: [
          {
            url,
            title: "Parallel auth",
            publish_date: "2026-10-05T00:00:00.000Z",
            excerpts: ["Send `x-api-key` in every request."],
            full_content: null,
          },
        ],
        errors: [],
      }),
  );
  const focusedCard = card("fetch", { url, objective: "authentication headers" });
  focusedCard.updateResult({ ...focusedFetched, isError: false, durationMs: 400 });
  assert.deepEqual(lines(focusedCard), [
    `web_fetch  ${url}  authentication headers`,
    "Parallel auth",
    "Parallel · excerpts · 0.4s · ctrl+g to expand",
  ]);
  assert.match(
    text(focusedCard, true),
    new RegExp(`${url}\\n2026-10-05 · Objective: authentication headers\\nSend x-api-key`, "u"),
  );

  const exaSearched = await searchExa(
    {
      query: "release notes",
      mode: "deep-lite",
      include_domains: ["nodejs.org", "github.com", "exa.ai"],
      exclude_domains: ["nodejs.org/dist"],
      after_date: "2025-01-01",
    },
    exaAuth,
    {},
    undefined,
    async () =>
      Response.json({
        results: [
          {
            url: "https://example.test/exa-1",
            title: "Exa result",
            publishedDate: "2026-10-01T00:00:00.000Z",
            highlights: ["Key highlight snippet."],
          },
        ],
      }),
  );
  const searchCard = card("search", {
    query: "release notes",
    include_domains: ["nodejs.org", "github.com", "exa.ai"],
    exclude_domains: ["nodejs.org/dist"],
    after_date: "2025-01-01",
  });
  searchCard.updateResult({ ...exaSearched, isError: false, durationMs: 1400 });
  assert.deepEqual(lines(searchCard), [
    "web_search  release notes  nodejs.org, github.com +1 · -nodejs.org/dist · ≥2025-01-01",
    "Exa · deep-lite · 1 result · 1.4s · ctrl+g to expand",
  ]);
  assert.match(
    text(searchCard, true),
    /1\. Exa result\nhttps:\/\/example\.test\/exa-1\n2026-10-01\nHighlights\nKey highlight snippet\./u,
  );

  const parallelSearched = await searchParallel(
    { query: "release notes" },
    parallelAuth,
    {},
    undefined,
    async () =>
      Response.json({
        results: [
          {
            url: "https://example.test/p-1",
            title: "Parallel result",
            publish_date: "2026-10-05",
            excerpts: ["Parallel Markdown excerpt."],
          },
        ],
      }),
  );
  searchCard.updateResult({ ...parallelSearched, isError: false, durationMs: 700 });
  assert.match(text(searchCard, true), /Excerpts\nParallel Markdown excerpt\./u);

  const dsWithContent = await searchDeepSeek(
    { query: "release notes", need_content: true },
    dsAuth,
    undefined,
    async () =>
      Response.json({
        results: [
          {
            title: "DeepSeek item",
            url: "https://example.test/ds-1",
            summary: "DeepSeek summary.",
            snippet: "",
            content: "## DeepSeek body",
            site_name: "Example",
            date: "2026-11-09",
          },
        ],
      }),
  );
  const legacySectionsDetails = {
    ...dsWithContent.details,
    display: {
      ...dsWithContent.details.display,
      sections: dsWithContent.details.display.sections.map(
        ({ bodyLabels: _omitted, ...rest }) => rest,
      ),
    },
  };
  searchCard.updateResult({
    content: dsWithContent.content,
    details: legacySectionsDetails,
    isError: false,
    durationMs: 500,
  });
  assert.match(
    text(searchCard, true),
    /Summary\nDeepSeek summary\.[\s\S]*Page content\nDeepSeek body/u,
  );

  // 3. Zero-result searches (empty or all-invalid URLs) omit misleading to expand / to collapse hints!
  for (const invalidOnly of [false, true]) {
    const emptySearch = await searchDeepSeek({ query: "nothing" }, dsAuth, undefined, async () =>
      Response.json({
        results: invalidOnly
          ? [
              {
                title: "Bad",
                url: "ftp://example.test",
                summary: "",
                snippet: "",
                content: "",
                site_name: null,
                date: null,
              },
            ]
          : [],
      }),
    );
    const emptyCard = card("search", { query: "nothing" });
    emptyCard.updateResult({ ...emptySearch, isError: false, durationMs: 300 });
    for (const expanded of [false, true]) {
      const rendered = text(emptyCard, expanded);
      assert.match(rendered, invalidOnly ? /No usable results remain\./u : /No results found\./u);
      assert.doesNotMatch(rendered, /to expand|to collapse/u);
    }
  }

  // 4. Truncated preview never re-reads deleted fullOutputPath; invalid/legacy details delegate to Pi's native raw-text fallback.
  const truncatedFetch = await fetchDeepSeek(url, dsAuth, undefined, async () =>
    Response.json({ title: "Long", content: `${"Line\n".repeat(2200)}OutsidePreview` }),
  );
  const savedPath = truncatedFetch.details.fullOutputPath;
  assert.ok(savedPath);
  await rm(dirname(savedPath), { recursive: true, force: true });
  fetchCard.updateResult({ ...truncatedFetch, isError: false });
  assert.match(text(fetchCard, true), /Output truncated; use read to continue/u);
  assert.doesNotMatch(text(fetchCard, true), /OutsidePreview/u);

  const { fullOutputPath: _omittedPath, ...unsavedDetails } = truncatedFetch.details;
  fetchCard.updateResult({
    content: [
      {
        type: "text",
        text: (truncatedFetch.content[0]?.text ?? "").slice(
          0,
          truncatedFetch.details.display.previewLength,
        ),
      },
    ],
    details: unsavedDetails,
    isError: false,
  });
  for (const expanded of [false, true]) {
    const unsavedRendered = text(fetchCard, expanded);
    assert.match(unsavedRendered, /Output truncated; full output could not be saved\./u);
    assert.doesNotMatch(unsavedRendered, /use read to continue|Full output:/u);
  }

  const legacyCard = card("fetch");
  legacyCard.updateResult({
    content: [{ type: "text", text: `${"Legacy\n".repeat(12)}Last line` }],
    isError: false,
  });
  assert.match(text(legacyCard, false), /ctrl\+g to expand/u);
  assert.doesNotMatch(text(legacyCard, false), /Last line/u);
  assert.match(text(legacyCard, true), /Last line/u);
});
