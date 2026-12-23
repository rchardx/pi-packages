import assert from "node:assert/strict";
import { test } from "node:test";
import { executeFetch } from "../src/fetch.ts";
import {
  DEEPSEEK_MAX_QUERY_CHARACTERS,
  fetchDeepSeek,
  searchDeepSeek,
} from "../src/providers/deepseek.ts";
import { fetchExa, searchExa } from "../src/providers/exa.ts";
import {
  fetchParallel,
  PARALLEL_MAX_QUERY_CHARACTERS,
  PARALLEL_MIN_MAX_AGE_SECONDS,
  searchParallel,
} from "../src/providers/parallel.ts";

test("DeepSeek fetch and search enforce endpoint payloads, pre-auth option/query bounds, snippet fallback, and HTTP diagnostics", async () => {
  const key = "deepseek-provider-key";
  let authCalls = 0;
  const resolveAuth = () => {
    authCalls++;
    return new Headers({ Authorization: `Bearer ${key}` });
  };
  const pageUrl = "https://example.test/article";

  // Pre-auth rejections on unsupported options, query lengths, invalid URLs, and pre-aborted signals.
  await assert.rejects(
    fetchDeepSeek(pageUrl, resolveAuth, undefined, undefined, { objective: "focus" }),
    /DeepSeek Fetch does not support objective/u,
  );
  await assert.rejects(
    fetchDeepSeek(pageUrl, resolveAuth, undefined, undefined, { maxAgeHours: 0 }),
    /DeepSeek Fetch does not support max_age_hours/u,
  );
  await assert.rejects(fetchDeepSeek("ftp://example.test", resolveAuth), /Only HTTP and HTTPS/u);
  await assert.rejects(
    searchDeepSeek({ query: "API", mode: "auto" }, resolveAuth),
    /DeepSeek Search does not support mode "auto"/u,
  );
  await assert.rejects(
    searchDeepSeek({ query: "API", max_age_hours: 24 }, resolveAuth),
    /DeepSeek Search does not support max_age_hours/u,
  );
  await assert.rejects(
    searchDeepSeek({ query: "API", include_domains: ["nodejs.org"] }, resolveAuth),
    /DeepSeek Search does not support include_domains/u,
  );
  for (const badQuery of ["   ", "x".repeat(DEEPSEEK_MAX_QUERY_CHARACTERS + 1)]) {
    await assert.rejects(
      searchDeepSeek({ query: badQuery }, resolveAuth),
      /1–128 Unicode characters/u,
    );
  }
  await assert.rejects(
    searchDeepSeek({ query: "API" }, resolveAuth, AbortSignal.abort(new Error("cancelled"))),
    /cancelled/u,
  );
  assert.equal(authCalls, 0);

  // Request formatting, single-line title normalization, and Markdown preservation.
  const fetched = await fetchDeepSeek(
    " HTTPS://EXAMPLE.test:443/article#frag ",
    resolveAuth,
    undefined,
    async (endpoint, init) => {
      assert.equal(endpoint, "https://api.deepseek.com/v1/tools/fetch");
      assert.equal(init?.body, '{"url":"https://example.test/article"}');
      return Response.json({ title: "  Page\r\nTitle  ", content: "# Heading\n\nParagraph." });
    },
  );
  assert.deepEqual(fetched.structuredContent, {
    provider: "deepseek",
    url: pageUrl,
    title: "Page Title",
    content: "# Heading\n\nParagraph.",
  });

  // Search snippet fallback, need_content handling, and invalid source URL filtering.
  const searched = await searchDeepSeek(
    { query: "site:nodejs.org ESM", count: 2, need_content: true },
    resolveAuth,
    undefined,
    async (endpoint, init) => {
      assert.equal(endpoint, "https://api.deepseek.com/v1/tools/search");
      assert.equal(init?.body, '{"query":"site:nodejs.org ESM","count":2,"need_content":true}');
      return Response.json({
        results: [
          {
            title: "Bad",
            url: "ftp://bad.example.test",
            summary: "",
            snippet: "",
            content: "",
            site_name: null,
            date: null,
          },
          {
            title: "   ",
            url: "https://nodejs.org/api/esm.html",
            summary: "   ",
            snippet: "Snippet fallback text.",
            content: "",
            site_name: "Node\nDocs",
            date: "2026-06-01",
          },
        ],
      });
    },
  );
  assert.equal(searched.details.omittedInvalidUrls, 1);
  assert.deepEqual(searched.structuredContent.results, [
    {
      title: "https://nodejs.org/api/esm.html",
      url: "https://nodejs.org/api/esm.html",
      siteName: "Node Docs",
      publishedDate: "2026-06-01",
      summary: "Snippet fallback text.",
    },
  ]);
  const searchedText = searched.content[0]?.text ?? "";
  assert.match(
    searchedText,
    /Published: 2026-06-01\nSummary: Snippet fallback text\.\nPage content:\nUnavailable for this result\./u,
  );
  assert.doesNotMatch(searchedText, /Untrusted|provider-reported|provider-returned/u);

  // Sanitized HTTP status mapping and schema/empty-content errors.
  for (const [status, expected] of [
    [401, "DeepSeek Fetch HTTP 401: Missing or invalid DeepSeek API key."],
    [402, "DeepSeek Fetch HTTP 402: Insufficient DeepSeek account balance."],
    [403, "DeepSeek Fetch HTTP 403: Fetch denied by the security policy."],
    [404, "DeepSeek Fetch HTTP 404: No usable page content could be retrieved."],
    [
      429,
      "DeepSeek Fetch HTTP 429: DeepSeek fetch rate limit exceeded. This may be transient; retry later.",
    ],
    [
      529,
      "DeepSeek Fetch HTTP 529: DeepSeek service is overloaded. This may be transient; retry later.",
    ],
  ] as const) {
    await assert.rejects(
      fetchDeepSeek(
        pageUrl,
        resolveAuth,
        undefined,
        async () => new Response(`PRIVATE ${key}`, { status }),
      ),
      { message: expected },
    );
  }
  await assert.rejects(
    fetchDeepSeek(pageUrl, resolveAuth, undefined, async () =>
      Response.json({ title: "Blank", content: "  \n " }),
    ),
    /no readable page content/u,
  );
  await assert.rejects(
    searchDeepSeek({ query: "API" }, resolveAuth, undefined, async () =>
      Response.json({ results: [{}] }),
    ),
    /invalid results schema/u,
  );
});

test("Exa fetch and search enforce single-view contents, lite/cache rules, crawl status diagnostics, and URL limits", async (t) => {
  const key = "exa-provider-key";
  const prevExaKey = process.env.EXA_API_KEY;
  process.env.EXA_API_KEY = key;
  t.after(() => {
    if (prevExaKey === undefined) delete process.env.EXA_API_KEY;
    else process.env.EXA_API_KEY = prevExaKey;
  });

  let authCalls = 0;
  const resolveAuth = () => {
    authCalls++;
    return new Headers({ "x-api-key": key });
  };
  const pageUrl = "https://docs.example.test/guide";

  // Pre-auth rejections (blank query, wrong mode, lite + max_age_hours, bare .edu filter, >2048 URL, blank objective).
  await assert.rejects(
    searchExa({ query: "   " }, resolveAuth),
    /Exa Search requires a non-blank query/u,
  );
  await assert.rejects(
    searchExa({ query: "API", mode: "fast" }, resolveAuth),
    /Exa Search mode must be one of lite, auto, deep-lite, deep; got "fast"/u,
  );
  await assert.rejects(
    searchExa({ query: "API", mode: "lite", max_age_hours: 24 }, resolveAuth),
    /mode "lite" uses cached content only and cannot be combined with max_age_hours/u,
  );
  await assert.rejects(
    searchExa({ query: "API", max_age_hours: 0 }, resolveAuth, { mode: "lite" }),
    /mode "lite" uses cached content only and cannot be combined with max_age_hours/u,
  );
  await assert.rejects(
    searchExa({ query: "API", include_domains: [".edu"] }, resolveAuth),
    /Exa Search include_domains entries must be bare domains or domain\/path prefixes/u,
  );
  await assert.rejects(
    fetchExa(`https://docs.example.test/${"a".repeat(2024)}`, resolveAuth),
    /Exa Fetch URL exceeds 2048 characters after normalization/u,
  );
  await assert.rejects(
    fetchExa(pageUrl, resolveAuth, { objective: "  \n " }),
    /Exa Fetch objective must not be blank/u,
  );
  assert.equal(authCalls, 0);

  // Search single-view contents (highlights vs text), configured defaults, lite override dropping maxAgeHours, and filters.
  const searchBodies: unknown[] = [];
  const searchHit = {
    url: pageUrl,
    title: "Exa API Guide",
    publishedDate: "2026-08-14T00:00:00.000Z",
    highlights: ["Highlight A.", "Highlight B."],
    text: "# Exa Guide\n\nFull text.",
  };
  const searchTransport: typeof fetch = async (endpoint, init) => {
    assert.equal(endpoint, "https://api.exa.ai/search");
    searchBodies.push(JSON.parse(String(init?.body)));
    return Response.json({ results: [searchHit] });
  };

  const defaultSearch = await searchExa(
    {
      query: "Node releases",
      include_domains: ["DOCS.Nodejs.org/api/"],
      after_date: "2025-01-01",
    },
    resolveAuth,
    {},
    undefined,
    searchTransport,
  );
  assert.equal(defaultSearch.structuredContent.results[0]?.summary, "Highlight A.\n\nHighlight B.");
  assert.equal(defaultSearch.structuredContent.results[0]?.content, undefined);

  const contentSearch = await searchExa(
    { query: "Node releases", count: 3, need_content: true },
    resolveAuth,
    { mode: "deep-lite", maxAgeHours: 24 },
    undefined,
    searchTransport,
  );
  assert.equal(contentSearch.structuredContent.results[0]?.content, "# Exa Guide\n\nFull text.");
  assert.equal(contentSearch.structuredContent.results[0]?.summary, undefined);

  const liteOverride = await searchExa(
    { query: "Node releases", mode: "lite" },
    resolveAuth,
    { mode: "auto", maxAgeHours: 24 },
    undefined,
    searchTransport,
  );
  assert.equal(liteOverride.details.mode, "lite");
  assert.equal(liteOverride.details.maxAgeHours, undefined);

  assert.deepEqual(searchBodies, [
    {
      query: "Node releases",
      type: "auto",
      numResults: 10,
      includeDomains: ["docs.nodejs.org/api"],
      startPublishedDate: "2025-01-01T00:00:00.000Z",
      contents: { highlights: true },
    },
    {
      query: "Node releases",
      type: "deep-lite",
      numResults: 3,
      contents: { text: true, maxAgeHours: 24 },
    },
    {
      query: "Node releases",
      type: "lite",
      numResults: 10,
      contents: { highlights: true },
    },
  ]);

  // Fetch objective highlights, crawl error status mapping, and cache-only (-1) recovery via max_age_hours: 0.
  let fetchBody: unknown;
  const focused = await fetchExa(
    pageUrl,
    resolveAuth,
    { maxAgeHours: 12, objective: "  LTS\ndates  " },
    undefined,
    async (endpoint, init) => {
      assert.equal(endpoint, "https://api.exa.ai/contents");
      fetchBody = JSON.parse(String(init?.body));
      return Response.json({
        results: [{ url: pageUrl, title: "Releases", highlights: ["22.x LTS.", "April 2027."] }],
      });
    },
  );
  assert.deepEqual(fetchBody, {
    urls: [pageUrl],
    highlights: { query: "LTS dates" },
    maxAgeHours: 12,
  });
  assert.equal(focused.structuredContent.content, "22.x LTS.\n\nApril 2027.");
  assert.match(focused.content[0]?.text ?? "", /\n\nExcerpts:\n\n22\.x LTS\./u);
  assert.doesNotMatch(focused.content[0]?.text ?? "", /Untrusted/u);

  for (const [payload, options, expected] of [
    [
      {
        results: [],
        statuses: [{ id: pageUrl, status: "error", error: { tag: "SOURCE_NOT_AVAILABLE" } }],
      },
      {},
      /access restricted or unavailable/u,
    ],
    [
      {
        results: [],
        statuses: [{ id: pageUrl, status: "error", error: { tag: "CRAWL_HTTP_404" } }],
      },
      {},
      /HTTP 404/u,
    ],
    [
      {
        results: [],
        statuses: [{ id: pageUrl, status: "error", error: { tag: "CRAWL_LIVECRAWL_TIMEOUT" } }],
      },
      {},
      /timed out while retrieving.*retry later/u,
    ],
    [
      {
        results: [],
        statuses: [{ id: pageUrl, status: "error", error: { tag: "CRAWL_HTTP_503" } }],
      },
      {},
      /upstream HTTP 503/u,
    ],
    [
      { results: [{ url: pageUrl, title: "Cached", highlights: [] }] },
      { maxAgeHours: -1, objective: "unmatched" },
      /found no excerpts matching the requested objective/u,
    ],
  ] as const) {
    await assert.rejects(
      fetchExa(pageUrl, resolveAuth, options, undefined, async () => Response.json(payload)),
      expected,
    );
  }

  const cacheOnlyTarget = { provider: "exa" as const, options: { maxAgeHours: -1 } };
  const cacheVsLive: typeof fetch = async (_endpoint, init) => {
    const body = JSON.parse(String(init?.body)) as { maxAgeHours?: number };
    return body.maxAgeHours === -1
      ? Response.json({ results: [] })
      : Response.json({ results: [{ url: pageUrl, title: "Live", text: "Live content." }] });
  };
  await assert.rejects(
    executeFetch(cacheOnlyTarget, { url: pageUrl }, undefined, cacheVsLive),
    /pass max_age_hours: 0/u,
  );
  const liveFetched = await executeFetch(
    cacheOnlyTarget,
    { url: pageUrl, max_age_hours: 0 },
    undefined,
    cacheVsLive,
  );
  assert.equal(liveFetched.structuredContent.content, "Live content.");
});

test("Parallel fetch and search enforce mode/freshness policies, turbo filter limits, excerpts fallback, and sanitized extract errors", async () => {
  const key = "parallel-provider-key";
  let authCalls = 0;
  const resolveAuth = () => {
    authCalls++;
    return new Headers({ "x-api-key": key });
  };
  const pageUrl = "https://docs.example.test/parallel-guide";

  // Provider constraints still apply before auth if the configured provider changes before reload.
  await assert.rejects(
    searchParallel({ query: "API", mode: "deep" }, resolveAuth),
    /Parallel Search mode must be one of turbo, fast, basic, advanced; got "deep"/u,
  );
  await assert.rejects(
    searchParallel({ query: "API", need_content: true }, resolveAuth),
    /does not support need_content/u,
  );
  await assert.rejects(
    searchParallel({ query: "API", count: 21 }, resolveAuth),
    /at most 20 results/u,
  );
  for (const badQuery of ["   ", "x".repeat(PARALLEL_MAX_QUERY_CHARACTERS + 1)]) {
    await assert.rejects(
      searchParallel({ query: badQuery }, resolveAuth),
      /1–200 Unicode characters/u,
    );
  }
  await assert.rejects(
    searchParallel({ query: "API", include_domains: ["docs.parallel.ai/search"] }, resolveAuth, {
      mode: "turbo",
    }),
    /mode "turbo" does not support domain\/path prefix filters/u,
  );
  await assert.rejects(
    fetchParallel(pageUrl, resolveAuth, { maxAgeHours: -1 }),
    /Parallel Fetch does not support cache-only mode \(-1\)/u,
  );
  await assert.rejects(
    fetchParallel(pageUrl, resolveAuth, { objective: "   " }),
    /Parallel Fetch objective must not be blank/u,
  );
  assert.equal(authCalls, 0);

  // Search query trimming, 600s floor for max_age_hours: 0, omitted fetch_policy on -1, and .gov bare extensions.
  const searchBodies: unknown[] = [];
  const searchTransport: typeof fetch = async (endpoint, init) => {
    assert.equal(endpoint, "https://api.parallel.ai/v1/search");
    searchBodies.push(JSON.parse(String(init?.body)));
    return Response.json({
      results: [
        {
          url: pageUrl,
          title: "Parallel Guide",
          publish_date: "2026-09-12",
          excerpts: ["Part 1", "Part 2"],
        },
      ],
    });
  };

  await searchParallel(
    {
      query: `  ${"x".repeat(200)}  `,
      count: 20,
      mode: "advanced",
      max_age_hours: 0,
      include_domains: ["DOCS.Python.org/3/", ".gov"],
    },
    resolveAuth,
    { mode: "fast", maxAgeHours: 24 },
    undefined,
    searchTransport,
  );
  await searchParallel(
    { query: "Parallel API", mode: "turbo", max_age_hours: -1 },
    resolveAuth,
    { mode: "fast", maxAgeHours: 24 },
    undefined,
    searchTransport,
  );

  assert.deepEqual(searchBodies, [
    {
      mode: "advanced",
      search_queries: ["x".repeat(200)],
      advanced_settings: {
        max_results: 20,
        source_policy: { include_domains: ["docs.python.org/3", ".gov"] },
        fetch_policy: { max_age_seconds: PARALLEL_MIN_MAX_AGE_SECONDS },
      },
    },
    {
      mode: "turbo",
      search_queries: ["Parallel API"],
      advanced_settings: { max_results: 10 },
    },
  ]);

  // Fetch full_content, excerpts fallback when full_content is null, objective payloads, and sanitized extract errors.
  const excerptFallback = await fetchParallel(pageUrl, resolveAuth, {}, undefined, async () =>
    Response.json({
      results: [{ url: pageUrl, title: "Excerpts only", excerpts: ["A", "B"], full_content: null }],
      errors: [],
    }),
  );
  assert.equal(excerptFallback.details.excerpts, true);
  assert.equal(excerptFallback.structuredContent.content, "A\n\nB");

  let objectiveBody: unknown;
  const focused = await fetchParallel(
    pageUrl,
    resolveAuth,
    { objective: "  rate\nlimits  ", maxAgeHours: 0 },
    undefined,
    async (endpoint, init) => {
      assert.equal(endpoint, "https://api.parallel.ai/v1/extract");
      objectiveBody = JSON.parse(String(init?.body));
      return Response.json({
        results: [{ url: pageUrl, title: "Limits", excerpts: ["600 rpm."], full_content: null }],
        errors: [],
      });
    },
  );
  assert.deepEqual(objectiveBody, {
    urls: [pageUrl],
    objective: "rate limits",
    advanced_settings: { fetch_policy: { max_age_seconds: PARALLEL_MIN_MAX_AGE_SECONDS } },
  });
  assert.equal(focused.structuredContent.objective, "rate limits");

  for (const [payload, expected] of [
    [
      {
        results: [],
        errors: [{ url: pageUrl, error_type: "fetch_error", http_status_code: 403, raw: key }],
      },
      /access restricted or unavailable/u,
    ],
    [
      {
        results: [],
        errors: [{ url: pageUrl, error_type: "fetch_error", http_status_code: 404, raw: key }],
      },
      /HTTP 404/u,
    ],
    [
      { results: [], errors: [{ url: pageUrl, error_type: "timeout", http_status_code: null }] },
      /timed out while retrieving.*retry later/u,
    ],
  ] as const) {
    await assert.rejects(
      fetchParallel(pageUrl, resolveAuth, {}, undefined, async () => Response.json(payload)),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, expected);
        assert.equal(error.message.includes(key), false);
        return true;
      },
    );
  }
});
