import { Type } from "typebox";
import { resolveDeepSeekHeaders, resolveExaHeaders, resolveParallelHeaders } from "./auth.ts";
import { MAX_MAX_AGE_HOURS, MIN_MAX_AGE_HOURS, type ResolvedFetchTarget } from "./config.ts";
import { fetchDeepSeek } from "./providers/deepseek.ts";
import { fetchExa } from "./providers/exa.ts";
import { fetchParallel } from "./providers/parallel.ts";
import { MAX_FETCH_URL_CHARACTERS } from "./url.ts";

export const MAX_FETCH_OBJECTIVE_CHARACTERS = 1000;

export interface FetchInput {
  url: string;
  objective?: string;
  max_age_hours?: number;
}

export function fetchDescription(target?: ResolvedFetchTarget): string {
  switch (target?.provider) {
    case "exa":
      return "Fetch a public web page via Exa and return its title and text (or targeted highlights when objective is set). Localhost and private-network URLs are unreachable.";
    case "parallel":
      return "Fetch a public web page via Parallel and return its title and Markdown (or targeted excerpts when objective is set). Localhost and private-network URLs are unreachable.";
    case "deepseek":
      return "Fetch a public web page via DeepSeek and return its title and Markdown or text content. Localhost and private-network URLs are unreachable.";
    default:
      return "Fetch a public web page through a hosted provider. Localhost and private-network URLs are unreachable.";
  }
}

export function fetchParameters(target?: ResolvedFetchTarget) {
  const url = Type.String({
    minLength: 1,
    maxLength: MAX_FETCH_URL_CHARACTERS,
    description: "Absolute public HTTP(S) URL.",
  });

  if (!target || target.provider === "deepseek") {
    return Type.Unsafe<FetchInput>(Type.Object({ url }, { additionalProperties: false }));
  }

  const defaultMaxAge =
    target.options.maxAgeHours !== undefined ? `${target.options.maxAgeHours}h` : "provider policy";

  if (target.provider === "parallel") {
    return Type.Unsafe<FetchInput>(
      Type.Object(
        {
          url,
          objective: Type.Optional(
            Type.String({
              minLength: 1,
              maxLength: MAX_FETCH_OBJECTIVE_CHARACTERS,
              description:
                "Natural-language focus to extract relevant excerpts instead of full page content; prefer on large pages.",
            }),
          ),
          max_age_hours: Type.Optional(
            Type.Integer({
              minimum: 0,
              maximum: MAX_MAX_AGE_HOURS,
              description: `Content freshness in hours (default: ${defaultMaxAge}; 0 uses a 600-second live window, 1–720 sets max cache age).`,
            }),
          ),
        },
        { additionalProperties: false },
      ),
    );
  }

  return Type.Unsafe<FetchInput>(
    Type.Object(
      {
        url,
        objective: Type.Optional(
          Type.String({
            minLength: 1,
            maxLength: MAX_FETCH_OBJECTIVE_CHARACTERS,
            description:
              "Natural-language focus to extract relevant highlights instead of full page text; prefer on large pages.",
          }),
        ),
        max_age_hours: Type.Optional(
          Type.Integer({
            minimum: MIN_MAX_AGE_HOURS,
            maximum: MAX_MAX_AGE_HOURS,
            description: `Content freshness in hours (default: ${defaultMaxAge}; 0 requests a live fetch, -1 uses cache only, 1–720 sets max cache age).`,
          }),
        ),
      },
      { additionalProperties: false },
    ),
  );
}

export function executeFetch(
  target: ResolvedFetchTarget,
  args: FetchInput,
  signal?: AbortSignal,
  request: typeof fetch = globalThis.fetch,
) {
  switch (target.provider) {
    case "deepseek":
      return fetchDeepSeek(args.url, resolveDeepSeekHeaders, signal, request, {
        ...(args.max_age_hours !== undefined ? { maxAgeHours: args.max_age_hours } : {}),
        ...(args.objective !== undefined ? { objective: args.objective } : {}),
      });
    case "exa": {
      const maxAgeHours = args.max_age_hours ?? target.options.maxAgeHours;
      return fetchExa(
        args.url,
        resolveExaHeaders,
        {
          ...(maxAgeHours !== undefined ? { maxAgeHours } : {}),
          ...(args.objective !== undefined ? { objective: args.objective } : {}),
        },
        signal,
        request,
      );
    }
    case "parallel": {
      const maxAgeHours = args.max_age_hours ?? target.options.maxAgeHours;
      return fetchParallel(
        args.url,
        resolveParallelHeaders,
        {
          ...(maxAgeHours !== undefined ? { maxAgeHours } : {}),
          ...(args.objective !== undefined ? { objective: args.objective } : {}),
        },
        signal,
        request,
      );
    }
  }
}
