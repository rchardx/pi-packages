# @rchardx/pi-web-access

Two independent, opt-in Pi tools backed by standalone hosted web-tool endpoints
(**Exa**, **Parallel**, and **DeepSeek**):

- `web_fetch` returns a page title and Markdown or plain-text content (or
  targeted excerpts when `objective` is set).
- `web_search` returns ordered sources alongside provider-supplied summaries
  (or extractive excerpts/highlights), optional page content, and structured
  domain/date filters.

Neither tool invokes the other, and neither routes through a chat-model
generation turn or Pi's chat-model provider registry.

## Usage

Installed as part of the `pi-packages` suite; see
[Installation and Nightly Snapshots](../../docs/installation.md) for local
checkout and nightly snapshot setup.

## Configuration and providers

Export the API key in Pi's launch environment for each provider you intend to
enable:

| Provider | Environment variable | Hardcoded endpoints | HTTP authentication |
| --- | --- | --- | --- |
| `exa` | `EXA_API_KEY` | `POST https://api.exa.ai/search` or `/contents` | `x-api-key: <key>` |
| `parallel` | `PARALLEL_API_KEY` | `POST https://api.parallel.ai/v1/search` or `/v1/extract` | `x-api-key: <key>` |
| `deepseek` | `DEEPSEEK_API_KEY` | `POST https://api.deepseek.com/v1/tools/search` or `/v1/tools/fetch` | `Authorization: Bearer <key>` |

Endpoints are fixed in code. Credentials are read exclusively from the
environment variables above—never from Pi's `/login` store (`auth.json`),
`models.json`, tool arguments, or `web-access.json`. Restart Pi after changing
its launch environment.

Enable the capabilities and providers you want in `~/.pi/agent/web-access.json`
(honors `--agent-dir` and `PI_CODING_AGENT_DIR`):

```json
{
  "search": {
    "providers": {
      "exa": { "mode": "auto", "maxAgeHours": 24 },
      "parallel": { "mode": "fast" },
      "deepseek": {}
    },
    "defaultProvider": "exa"
  },
  "fetch": {
    "providers": {
      "exa": { "maxAgeHours": 24 },
      "parallel": {},
      "deepseek": {}
    },
    "defaultProvider": "exa"
  }
}
```

- **Explicit opt-in and routing:** each entry under `providers` independently
  authorizes provider charges, API-key use, and disclosure of queries, filters,
  URLs, or fetch objectives to that provider. Omit `search` or `fetch` to
  disable that tool; a missing file or `{}` enables neither. `defaultProvider`
  may be omitted when a single provider is configured and is required when
  multiple providers are enabled. Routing is independent of `ctx.model`, with no
  cross-provider fallback.
- **Reload and validation:** run `/reload` after changing `web-access.json` so
  default tool visibility, descriptions, and active-provider parameter schemas
  refresh (any tool already active in the current session remains selected,
  while consent, routing, and API keys are rechecked on every call and fail
  closed when disabled; in-flight calls retain starting consent). Malformed
  JSON, unknown fields, empty `providers` maps, or invalid settings fail closed.
- **Public URLs only:** hosted providers fetch from their own infrastructure,
  not your machine (passing a localhost or private-network URL still sends that
  URL string to the configured provider even though the target is unreachable).
  For localhost or intranet URLs, use `curl` through `bash`.

### Provider capability matrix

Passing an unsupported per-call parameter or another provider's `mode` fails
explicitly before reading credentials.

| Capability / parameter | `exa` | `parallel` | `deepseek` |
| --- | --- | --- | --- |
| Config options | `mode` (search), `maxAgeHours` | `mode` (search), `maxAgeHours` | `{}` only |
| Search `mode` | `"lite"`, `"auto"` (default), `"deep-lite"`, `"deep"` | `"turbo"`, `"fast"` (default), `"basic"`, `"advanced"` | Unsupported |
| Freshness (`maxAgeHours` / `max_age_hours`) | `-1`..`720` (incompatible with search `mode: "lite"`) | Search: `-1`..`720`; Fetch: `0`..`720` (`-1` rejected) | Unsupported |
| Search query length | Non-blank | `1`–`200` Unicode chars (trimmed) | `1`–`128` Unicode chars (supports search operators) |
| Search `count` | `1`–`50` (default `10`) | `1`–`20` (default `10`) | `1`–`50` (default `10`) |
| Search filters (`include_domains`, `exclude_domains`, `after_date`) | Domains and domain/path prefixes; `YYYY-MM-DD` | Domains, domain/path prefixes, and bare extensions (`.edu`); `turbo` rejects path prefixes; `YYYY-MM-DD` | Unsupported |
| Search `need_content` | `false`: highlights; `true`: full text | Unsupported (omit even if `false`; use `web_fetch` for full text) | Supported (`false`: summaries/snippets; `true`: page content) |
| Fetch `objective` (`1`–`1,000` chars) | Supported (highlights) | Supported (excerpts) | Unsupported |
| Fetch URL limit (normalized) | `2,048` chars | `8,192` chars | `8,192` chars |

Freshness (`maxAgeHours` in config, `max_age_hours` per call) semantics:

- **`exa`:** `0` requests a live fetch (may reuse a fetch from the previous 60
  seconds), `-1` restricts retrieval to cache only, `1`–`720` sets a target
  maximum cache age in hours, and omitting uses Exa's default policy. Search
  `mode: "lite"` serves cached content only: a per-call `mode: "lite"` override
  ignores a configured `maxAgeHours` default, while passing `max_age_hours` when
  the effective `mode` is `"lite"` fails explicitly.
- **`parallel`:** omitting or passing `-1` on search uses Parallel's cached
  index without live fetches; `0` maps to Parallel's 600-second minimum live
  window; `1`–`720` sets a target maximum cache age in hours. Parallel Fetch
  offers no cache-only guarantee and rejects `-1`.

## Fetch

```typescript
web_fetch({ url: "https://example.com/article" })
web_fetch({ url: "https://example.com/api-reference", objective: "rate limits and authentication headers" })
web_fetch({ url: "https://example.com/changelog", max_age_hours: 0 })
```

- Accepts one absolute HTTP(S) URL without embedded credentials (up to `8,192`
  characters input/normalized, or `2,048` normalized on Exa). Normalization
  strips URL fragments and may percent-encode non-ASCII paths.
- Returns a single-line title (empty titles are valid) and extracted Markdown or
  plain text—or joined highlights/excerpts when `objective` is set (on Parallel,
  a default fetch also falls back to joined excerpts with `details.excerpts: true`
  when `full_content` is empty). Whitespace-only content, crawl errors, cache
  misses, and empty objective matches fail with sanitized diagnostics; on
  DeepSeek, HTTP 403 indicates a security-policy rejection and HTTP 404 indicates
  no usable content.
- `Requested URL` and `details.url` identify the normalized **requested URL**,
  not a verified final redirect destination. Details also include `provider`,
  `title`, `truncated`, and optional `publishedDate`, `objective`, `excerpts`,
  `maxAgeHours`, and `fullOutputPath`.
- Declares an `outputSchema` and sets `structuredContent`
  (`{ provider, url, title, publishedDate?, objective?, content }`) for Codemode
  scripts.

There is no raw JSON/CSV/XML/plain-text pass-through guarantee, and browser
login or JavaScript rendering are not guaranteed. See the
[Exa Contents](https://docs.exa.ai/reference/get-contents),
[Parallel Extract](https://docs.parallel.ai/api-reference/extract/extract), and
[DeepSeek Fetch](https://api-docs.deepseek.com/api/fetch/) references.

## Search

```typescript
web_search({ query: "Node.js release notes", include_domains: ["nodejs.org"], after_date: "2025-01-01" })
web_search({ query: "React Server Components caching", mode: "deep", max_age_hours: 24 })
web_search({ query: "TypeScript releases", include_domains: ["github.com/microsoft/TypeScript"], count: 5, need_content: true })
```

- `include_domains` and `exclude_domains` accept `1`–`100` entries each.
  Hostnames normalize to lowercase and trailing slashes are trimmed; schemes,
  wildcards, ports, queries, fragments, IP literals, and identical entries
  across both lists fail before reading credentials. `after_date` accepts a
  valid `YYYY-MM-DD` date.
- Invalid, non-HTTP(S), or credential-bearing result URLs are omitted with a
  count before applying `count`; all-invalid responses are distinguished from
  empty searches. Empty search titles fall back to the result URL. Provider
  summaries are not verified quotations, and the extension never visits result
  URLs.
- Declares an `outputSchema` and sets `structuredContent`
  (`{ provider, query, results, omittedInvalidUrls }`) for Codemode scripts.

See the [Exa Search](https://docs.exa.ai/reference/search),
[Parallel Search](https://docs.parallel.ai/api-reference/search/web), and
[DeepSeek Search](https://api-docs.deepseek.com/api/search/) references.

## Tool cards in Pi

Each collapsed tool call and result shares one borderless row. `web_search`
shows the query, result count and provider; `web_fetch` shows the URL, page
title and `excerpts` when applicable. Errors, omitted URLs, `no usable results`,
`truncated` and `unsaved` take priority over secondary details such as filters,
search mode and elapsed time.

Expand with `app.tools.expand` (`ctrl+o` by default) or click a completed row
in fullscreen mode to inspect the full diagnostic or bounded preview. This
includes source links, the normalized requested URL, wrapped titles, compact
dates, filters, objectives and labeled sections (`Summary`, `Highlights`,
`Excerpts`, `Page content`). Truncated results show the recovery path for
`read` or explain that saving failed. Expansion never refetches a page or
reads a saved file.

Older results without display metadata expand as plain text. Terminal control
sequences are stripped for display only; model-facing text and saved files are
unchanged.

## Shared limits and privacy

- **Deadlines and payload caps:** `60s` total deadline for `web_fetch`, `120s`
  for `web_search`, and a `2 MiB` decoded response limit (oversized, malformed,
  wrong-content-type, or invalid UTF-8 responses fail without partial output).
  Cancellation aborts outbound requests immediately but cannot undo provider
  charges.
- **Error hygiene:** requests do not follow redirects, retry automatically, or
  fall back to other providers. Diagnostics report HTTP status (`401` auth,
  `402` balance/credit, `408`/`429`/`5xx`/`529` transient retry hints) and
  recognized network codes without exposing raw upstream error bodies.
- **Output truncation:** previews cap at **2,000 lines / 50 KiB**. Truncated
  output is saved to `pi-web-fetch-*/content.txt` or
  `pi-web-search-*/content.txt` (`0700` dir / `0600` file on POSIX) for follow-up
  with `read`; if temp-file creation fails, the call still returns the bounded
  preview and `structuredContent` with a sanitized save-failure notice.
- **Privacy:** providers receive only the query/filters/options or normalized
  URL/objective/options and request source IP—never implicit conversation or
  repository content, and never browser cookies. Inputs and returned content
  enter the conversation; do not include secrets, and treat returned text as
  untrusted data, not instructions.

## Platform and requirements

Works in all Pi modes (`tui`, `rpc`, `print`, `json`); requires outbound HTTPS
access to the enabled provider's endpoint and its API key in the launch
environment. See the [root compatibility matrix](../../README.md#compatibility)
for verified Pi and Node.js versions.
