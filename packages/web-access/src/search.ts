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
import { searchDeepSeek } from "./providers/deepseek.ts";
import { searchExa } from "./providers/exa.ts";
import { searchParallel } from "./providers/parallel.ts";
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

export function searchParameters(target?: ResolvedSearchTarget) {
  if (!target) {
    return Type.Unsafe<SearchInput>(
      Type.Object(
        {
          query: Type.String({ minLength: 1, description: "Concise search terms." }),
        },
        { additionalProperties: false },
      ),
    );
  }

  if (target.provider === "deepseek") {
    return Type.Unsafe<SearchInput>(
      Type.Object(
        {
          query: Type.String({
            minLength: 1,
            description:
              "Concise search terms (1–128 characters); supports inline operators such as site:.",
          }),
          count: Type.Optional(
            Type.Integer({
              minimum: 1,
              maximum: MAX_SEARCH_COUNT,
              description: `Maximum results (default: ${DEFAULT_SEARCH_COUNT}); request fewer with need_content.`,
            }),
          ),
          need_content: Type.Optional(
            Type.Boolean({
              description: "Include page content alongside summaries (default: false).",
            }),
          ),
        },
        { additionalProperties: false },
      ),
    );
  }

  const afterDate = Type.Optional(
    Type.String({
      pattern: "^\\d{4}-\\d{2}-\\d{2}$",
      description: "Publication start date in YYYY-MM-DD format.",
    }),
  );

  if (target.provider === "parallel") {
    const defaultMode = target.options.mode ?? DEFAULT_PARALLEL_SEARCH_MODE;
    const defaultMaxAge =
      target.options.maxAgeHours !== undefined ? `${target.options.maxAgeHours}h` : "index cache";
    return Type.Unsafe<SearchInput>(
      Type.Object(
        {
          query: Type.String({
            minLength: 1,
            description:
              "Concise search terms (1–200 characters); prefer include_domains, exclude_domains, or after_date over inline operators.",
          }),
          count: Type.Optional(
            Type.Integer({
              minimum: 1,
              maximum: MAX_SEARCH_COUNT,
              description: `Maximum results (default: ${DEFAULT_SEARCH_COUNT}).`,
            }),
          ),
          mode: Type.Optional(
            Type.Enum([...PARALLEL_SEARCH_MODES], {
              description: `Search tier (default: "${defaultMode}"; domain/path prefixes require "fast", "basic", or "advanced", not "turbo").`,
            }),
          ),
          max_age_hours: Type.Optional(
            Type.Integer({
              minimum: MIN_MAX_AGE_HOURS,
              maximum: MAX_MAX_AGE_HOURS,
              description: `Content freshness in hours (default: ${defaultMaxAge}; -1 uses cached index only, 0 uses a 600-second live window, 1–720 sets max cache age).`,
            }),
          ),
          include_domains: Type.Optional(
            Type.Array(Type.String({ minLength: 1 }), {
              minItems: 1,
              maxItems: MAX_DOMAIN_FILTERS,
              description:
                'Domain, domain/path, or bare TLD allowlist such as ["nodejs.org", "github.com/nodejs/node", ".edu"].',
            }),
          ),
          exclude_domains: Type.Optional(
            Type.Array(Type.String({ minLength: 1 }), {
              minItems: 1,
              maxItems: MAX_DOMAIN_FILTERS,
              description:
                'Domain, domain/path, or bare TLD blocklist such as ["reddit.com", "youtube.com/shorts"].',
            }),
          ),
          after_date: afterDate,
        },
        { additionalProperties: false },
      ),
    );
  }

  const defaultMode = target.options.mode ?? DEFAULT_EXA_SEARCH_MODE;
  const defaultMaxAge =
    target.options.maxAgeHours !== undefined ? `${target.options.maxAgeHours}h` : "provider policy";
  return Type.Unsafe<SearchInput>(
    Type.Object(
      {
        query: Type.String({
          minLength: 1,
          description:
            "Concise search terms; prefer include_domains, exclude_domains, or after_date over inline operators.",
        }),
        count: Type.Optional(
          Type.Integer({
            minimum: 1,
            maximum: MAX_SEARCH_COUNT,
            description: `Maximum results (default: ${DEFAULT_SEARCH_COUNT}); request fewer with need_content.`,
          }),
        ),
        need_content: Type.Optional(
          Type.Boolean({
            description: "Return full page text instead of highlights (default: false).",
          }),
        ),
        mode: Type.Optional(
          Type.Enum([...EXA_SEARCH_MODES], {
            description: `Search tier (default: "${defaultMode}"; "lite" is cache-only and cannot be combined with max_age_hours).`,
          }),
        ),
        max_age_hours: Type.Optional(
          Type.Integer({
            minimum: MIN_MAX_AGE_HOURS,
            maximum: MAX_MAX_AGE_HOURS,
            description: `Content freshness in hours (default: ${defaultMaxAge}; 0 requests a live fetch, -1 uses cache only, 1–720 sets max cache age).`,
          }),
        ),
        include_domains: Type.Optional(
          Type.Array(Type.String({ minLength: 1 }), {
            minItems: 1,
            maxItems: MAX_DOMAIN_FILTERS,
            description:
              'Domain or domain/path allowlist such as ["nodejs.org", "github.com/nodejs/node"].',
          }),
        ),
        exclude_domains: Type.Optional(
          Type.Array(Type.String({ minLength: 1 }), {
            minItems: 1,
            maxItems: MAX_DOMAIN_FILTERS,
            description:
              'Domain or domain/path blocklist such as ["reddit.com", "youtube.com/shorts"].',
          }),
        ),
        after_date: afterDate,
      },
      { additionalProperties: false },
    ),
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
