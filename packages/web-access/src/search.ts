import { Type } from "typebox";
import { resolveDeepSeekHeaders, resolveExaHeaders, resolveParallelHeaders } from "./auth.ts";
import {
  DEFAULT_EXA_SEARCH_MODE,
  DEFAULT_PARALLEL_SEARCH_MODE,
  DEFAULT_SEARCH_COUNT,
  EXA_SEARCH_MODES,
  MAX_MAX_AGE_HOURS,
  MIN_MAX_AGE_HOURS,
  PARALLEL_SEARCH_MODES,
  type ResolvedSearchTarget,
  type SearchInput,
} from "./config.ts";
import { DEEPSEEK_MAX_QUERY_CHARACTERS, searchDeepSeek } from "./providers/deepseek.ts";
import { searchExa } from "./providers/exa.ts";
import {
  PARALLEL_MAX_QUERY_CHARACTERS,
  PARALLEL_MAX_SEARCH_COUNT,
  PARALLEL_MIN_MAX_AGE_SECONDS,
  searchParallel,
} from "./providers/parallel.ts";
import { MAX_DOMAIN_FILTERS } from "./url.ts";

const MAX_SEARCH_COUNT = 50;

export function searchDescription(target?: ResolvedSearchTarget): string {
  switch (target?.provider) {
    case "exa":
      return "Search the public web via Exa and return ordered sources with highlights or full page text.";
    case "parallel":
      return "Search the public web via Parallel and return ordered sources with Markdown excerpts.";
    case "deepseek":
      return "Search the public web via DeepSeek and return ordered sources with summaries and optional page content.";
    default:
      return "Search the public web through a hosted provider and return ordered sources.";
  }
}

function domainFilter(description: string) {
  return Type.Optional(
    Type.Array(Type.String({ minLength: 1 }), {
      minItems: 1,
      maxItems: MAX_DOMAIN_FILTERS,
      description,
    }),
  );
}

export function searchParameters(target?: ResolvedSearchTarget) {
  if (!target) {
    return Type.Object(
      { query: Type.String({ minLength: 1, description: "Concise search terms." }) },
      { additionalProperties: false },
    );
  }

  const parallel = target.provider === "parallel";
  const count = Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: parallel ? PARALLEL_MAX_SEARCH_COUNT : MAX_SEARCH_COUNT,
      description: `Maximum results (default: ${DEFAULT_SEARCH_COUNT})${parallel ? "." : "; request fewer with need_content."}`,
    }),
  );
  if (target.provider === "deepseek") {
    return Type.Object(
      {
        query: Type.String({
          minLength: 1,
          maxLength: DEEPSEEK_MAX_QUERY_CHARACTERS,
          description: "Concise search terms; supports inline operators such as site:.",
        }),
        count,
        need_content: Type.Optional(
          Type.Boolean({
            description: "Include page content alongside summaries (default: false).",
          }),
        ),
      },
      { additionalProperties: false },
    );
  }

  const defaultMode =
    target.options.mode ?? (parallel ? DEFAULT_PARALLEL_SEARCH_MODE : DEFAULT_EXA_SEARCH_MODE);
  const defaultMaxAge =
    target.options.maxAgeHours !== undefined
      ? `${target.options.maxAgeHours}h`
      : parallel
        ? "index cache"
        : "provider policy";
  const terms = parallel
    ? `Concise search terms (up to ${PARALLEL_MAX_QUERY_CHARACTERS} characters after trimming)`
    : "Concise search terms";
  const domains = parallel ? "Domain, domain/path, or bare TLD" : "Domain or domain/path";
  return Type.Object(
    {
      query: Type.String({
        minLength: 1,
        description: `${terms}; prefer include_domains, exclude_domains, or after_date over inline operators.`,
      }),
      count,
      ...(parallel
        ? {}
        : {
            need_content: Type.Optional(
              Type.Boolean({
                description: "Return full page text instead of highlights (default: false).",
              }),
            ),
          }),
      mode: Type.Optional(
        parallel
          ? Type.Enum([...PARALLEL_SEARCH_MODES], {
              description: `Search tier (default: "${defaultMode}"; "turbo" does not support domain/path prefixes).`,
            })
          : Type.Enum([...EXA_SEARCH_MODES], {
              description: `Search tier (default: "${defaultMode}"; "lite" is cache-only and cannot be combined with max_age_hours).`,
            }),
      ),
      max_age_hours: Type.Optional(
        Type.Integer({
          minimum: MIN_MAX_AGE_HOURS,
          maximum: MAX_MAX_AGE_HOURS,
          description: parallel
            ? `Content freshness in hours (default: ${defaultMaxAge}; -1 uses cached index only, 0 uses a ${PARALLEL_MIN_MAX_AGE_SECONDS}-second live window).`
            : `Content freshness in hours (default: ${defaultMaxAge}; 0 requests a live fetch, -1 uses cache only).`,
        }),
      ),
      include_domains: domainFilter(
        `${domains} allowlist such as ["nodejs.org", "github.com/nodejs/node"${parallel ? ', ".edu"' : ""}].`,
      ),
      exclude_domains: domainFilter(
        `${domains} blocklist such as ["reddit.com", "youtube.com/shorts"].`,
      ),
      after_date: Type.Optional(
        Type.String({
          pattern: "^\\d{4}-\\d{2}-\\d{2}$",
          description: "Publication start date in YYYY-MM-DD format.",
        }),
      ),
    },
    { additionalProperties: false },
  );
}

export function executeSearch(
  target: ResolvedSearchTarget,
  args: SearchInput,
  signal?: AbortSignal,
  request: typeof fetch = globalThis.fetch,
) {
  switch (target.provider) {
    case "deepseek":
      return searchDeepSeek(args, resolveDeepSeekHeaders, signal, request);
    case "exa":
      return searchExa(args, resolveExaHeaders, target.options, signal, request);
    case "parallel":
      return searchParallel(args, resolveParallelHeaders, target.options, signal, request);
  }
}
