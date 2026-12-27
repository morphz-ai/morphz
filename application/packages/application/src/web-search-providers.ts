import { createHmac, randomBytes } from "node:crypto";
import { isIP } from "node:net";
import {
  webSearchApiKeySchema,
  webSearchProviders,
  type WebSearchProvider,
} from "../../core/src/web-search-settings.js";

/** Fixed, provider-specific search only. No scraping, discovery, callbacks,
 * browser access, redirects, or automatic retry. */
const endpoints = {
  exa: "https://api.exa.ai/search",
  firecrawl: "https://api.firecrawl.dev/v2/search",
  deepseek: "https://api.deepseek.com/v1/tools/search",
};
export const WEB_SEARCH_SAFETY_LIMITS = {
  maxBodyBytes: 8 * 1024 * 1024,
  maxUrlBytes: 4096,
  maxTitleChars: 300,
  maxSnippetChars: 800,
  exaHighlightMaxChars: 800,
  maxInFlightPerScope: 128,
  maxTotalActive: 512,
  requestTimeoutMs: 120_000,
  firecrawlTimeoutMs: 60_000,
  defaultRateLimitCooldownSeconds: 5,
  maxCooldownEntries: 1024,
} as const;
const NON_PUBLIC_DOMAIN_SUFFIXES = [
  ".local",
  ".localhost",
  ".internal",
  ".home.arpa",
  ".lan",
  ".test",
  ".invalid",
  ".onion",
] as const;
export const nativeWebSearchSources = webSearchProviders.map((provider) => ({
  namespace: `host:${provider}` as const,
  protocol: 1,
}));

export type WebSearchOptions = {
  maxInFlightPerScope?: number;
  maxTotalActive?: number;
  maxBodyBytes?: number;
  requestTimeoutMs?: number;
};

type Hit = { title: string; url: string; snippet: string };
type Status =
  | "ok"
  | "disabled"
  | "credentials_unavailable"
  | "auth_failed"
  | "insufficient_credits"
  | "invalid_query"
  | "rate_limited"
  | "unavailable"
  | "invalid_response";
export type WebSearchReply = {
  protocol: 1;
  source: `host:${WebSearchProvider}`;
  status: Status;
  hits: Hit[];
  retry_after_seconds?: number;
};

export function webSearchPage(
  provider: WebSearchProvider,
  status: Status,
  hits: Hit[] = [],
  delay?: number,
): WebSearchReply {
  return {
    protocol: 1,
    source: `host:${provider}`,
    status,
    hits,
    ...(delay === undefined ? {} : { retry_after_seconds: delay }),
  };
}

class UpstreamFailure extends Error {
  constructor(
    readonly status: Exclude<Status, "ok">,
    readonly delay?: number,
    readonly reason?: string,
  ) {
    super(status);
  }
}

function object(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === "object" && !Array.isArray(value))
    return value as Record<string, unknown>;
}

function urlFromWire(value: string): string | undefined {
  const raw = value.trim();
  if (
    !raw ||
    raw.length > WEB_SEARCH_SAFETY_LIMITS.maxUrlBytes ||
    raw.includes("\\") ||
    /[\s\u0000-\u001f\u007f]/u.test(raw)
  )
    return;
  const schemeEnd = raw.indexOf("://");
  if (schemeEnd === -1) return;
  const rest = raw.slice(schemeEnd + 3);
  const authority = rest.split(/[/?#]/, 1)[0] ?? "";
  if (!authority || authority.includes("@")) return;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return;
  }
  if (
    !["https:", "http:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.port ||
    url.href.length > WEB_SEARCH_SAFETY_LIMITS.maxUrlBytes
  )
    return;
  const host = url.hostname
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "")
    .toLowerCase();
  if (
    !host.includes(".") ||
    isIP(host) !== 0 ||
    host === "home.arpa" ||
    NON_PUBLIC_DOMAIN_SUFFIXES.some((suffix) => host.endsWith(suffix))
  )
    return;
  url.hash = "";
  return url.href;
}

function short(text: string, limit: number) {
  return Array.from(text.replace(/[\s\u0000-\u001f\u007f]+/g, " ").trim())
    .slice(0, limit)
    .join("");
}

function containsSecret(
  node: unknown,
  apiKey: string,
  encodedApiKey: string,
  depth = 0,
): boolean {
  if (depth > 4 || node == null) return false;
  if (typeof node === "string")
    return (
      node.includes(apiKey) ||
      (encodedApiKey !== apiKey && node.includes(encodedApiKey))
    );
  if (Array.isArray(node))
    return node.some((item) =>
      containsSecret(item, apiKey, encodedApiKey, depth + 1),
    );
  if (typeof node === "object")
    return Object.values(node as Record<string, unknown>).some((value) =>
      containsSecret(value, apiKey, encodedApiKey, depth + 1),
    );
  return false;
}

async function jsonResponse(
  response: Response,
  maxBodyBytes: number,
): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader)
    throw new UpstreamFailure("invalid_response", undefined, "missing_body");
  let bytes = 0;
  let text = "";
  const decode = new TextDecoder("utf-8", { fatal: true });
  try {
    if (
      response.headers
        .get("content-type")
        ?.split(";")[0]
        ?.trim()
        .toLowerCase() !== "application/json"
    )
      throw new UpstreamFailure(
        "invalid_response",
        undefined,
        "unexpected_content_type",
      );
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maxBodyBytes)
        throw new UpstreamFailure(
          "invalid_response",
          undefined,
          "response_too_large",
        );
      text += decode.decode(chunk.value, { stream: true });
    }
    return JSON.parse(text + decode.decode());
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError)
      throw new UpstreamFailure("invalid_response", undefined, "invalid_json");
    throw error;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function jsonHits(
  value: unknown,
  provider: WebSearchProvider,
  limit: number,
  apiKey: string,
): Hit[] {
  const body = object(value);
  if (provider === "firecrawl" && body?.success === false)
    throw new UpstreamFailure(
      "unavailable",
      undefined,
      "firecrawl_unsuccessful",
    );
  const rows =
    provider === "firecrawl"
      ? body?.success === true
        ? object(body.data)?.web
        : undefined
      : body?.results;
  if (!Array.isArray(rows))
    throw new UpstreamFailure(
      "invalid_response",
      undefined,
      "missing_rows_array",
    );
  const encodedApiKey = encodeURIComponent(apiKey);
  // Reject a faulty provider echo across all rows before trimming or skipping.
  if (containsSecret(rows, apiKey, encodedApiKey))
    throw new UpstreamFailure("invalid_response", undefined, "credential_echo");
  const hits = new Map<string, Hit>();
  let structuredRows = 0;
  for (const row of rows) {
    if (hits.size >= limit) break;
    const hit = object(row);
    if (!hit || typeof hit.url !== "string") continue;
    structuredRows++;
    const url = urlFromWire(hit.url);
    if (!url) continue;
    if (url.includes(encodedApiKey))
      throw new UpstreamFailure(
        "invalid_response",
        undefined,
        "credential_echo",
      );
    const cleanTitle =
      typeof hit.title === "string"
        ? short(hit.title, WEB_SEARCH_SAFETY_LIMITS.maxTitleChars)
        : "";
    const title = cleanTitle || new URL(url).hostname;
    const rawSnippet =
      provider === "firecrawl"
        ? typeof hit.description === "string"
          ? hit.description
          : ""
        : provider === "deepseek"
          ? typeof hit.snippet === "string"
            ? hit.snippet
            : ""
          : Array.isArray(hit.highlights)
            ? (hit.highlights.find(
                (item): item is string =>
                  typeof item === "string" && item.trim().length > 0,
              ) ?? "")
            : "";
    if (!hits.has(url))
      hits.set(url, {
        title,
        url,
        snippet: short(rawSnippet, WEB_SEARCH_SAFETY_LIMITS.maxSnippetChars),
      });
  }
  if (rows.length > 0 && structuredRows === 0)
    throw new UpstreamFailure("invalid_response", undefined, "malformed_rows");
  return [...hits.values()];
}

function logSearchFailure(
  provider: WebSearchProvider,
  status: Exclude<Status, "ok">,
  reason?: string,
) {
  console.warn(
    `[web-search] provider=${provider} status=${status}${reason ? ` reason=${reason}` : ""}`,
  );
}

function safeErrorReason(error: unknown): string {
  if (error && typeof error === "object") {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(code))
      return code;
    const name = (error as { name?: unknown }).name;
    if (typeof name === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(name))
      return name;
  }
  return "transport_error";
}

export function createWebSearch(
  fetcher: typeof fetch = fetch,
  now = Date.now,
  options: WebSearchOptions = {},
) {
  const maxInFlightPerScope =
    options.maxInFlightPerScope ?? WEB_SEARCH_SAFETY_LIMITS.maxInFlightPerScope;
  const maxTotalActive =
    options.maxTotalActive ?? WEB_SEARCH_SAFETY_LIMITS.maxTotalActive;
  const maxBodyBytes =
    options.maxBodyBytes ?? WEB_SEARCH_SAFETY_LIMITS.maxBodyBytes;
  const requestTimeoutMs =
    options.requestTimeoutMs ?? WEB_SEARCH_SAFETY_LIMITS.requestTimeoutMs;
  const scopeSecret = randomBytes(32);
  const active = new Map<string, number>();
  const cooldowns = new Map<string, number>();
  let totalActive = 0;
  return async (
    provider: WebSearchProvider,
    apiKey: string,
    query: string,
    limit: number,
  ): Promise<WebSearchReply> => {
    if (!webSearchApiKeySchema.safeParse(apiKey).success)
      return webSearchPage(provider, "credentials_unavailable");
    if (!query.trim()) return webSearchPage(provider, "invalid_query");
    const scope = createHmac("sha256", scopeSecret)
      .update(provider + "\0" + apiKey)
      .digest("hex");
    const cooldown = Math.ceil(((cooldowns.get(scope) ?? 0) - now()) / 1000);
    if (cooldown > 0)
      return webSearchPage(provider, "rate_limited", [], cooldown);
    cooldowns.delete(scope);
    const inFlight = active.get(scope) ?? 0;
    if (inFlight >= maxInFlightPerScope || totalActive >= maxTotalActive) {
      logSearchFailure(provider, "rate_limited", "safety_concurrency_ceiling");
      return webSearchPage(provider, "rate_limited");
    }
    active.set(scope, inFlight + 1);
    totalActive++;
    try {
      const signal = AbortSignal.timeout(requestTimeoutMs);
      const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: "application/json",
        ...(provider === "exa"
          ? { "x-api-key": apiKey }
          : { authorization: `Bearer ${apiKey}` }),
      };
      async function post(message: Record<string, unknown>) {
        let attempt = 0;
        while (true) {
          const response = await fetcher(endpoints[provider], {
            method: "POST",
            headers,
            body: JSON.stringify(message),
            signal,
            redirect: "error",
            credentials: "omit",
          });
          if (response.ok) return response;
          await response.body?.cancel().catch(() => {});
          if (
            attempt === 0 &&
            (response.status === 500 ||
              response.status === 502 ||
              response.status === 503 ||
              response.status === 504)
          ) {
            attempt++;
            await new Promise((resolve) => setTimeout(resolve, 300));
            continue;
          }
          if (response.status === 429) {
            const value = response.headers.get("retry-after");
            const seconds =
              value && /^\d+$/.test(value)
                ? Number(value)
                : value
                  ? Math.ceil((Date.parse(value) - now()) / 1000)
                  : NaN;
            const delay =
              Number.isSafeInteger(seconds) && seconds >= 0
                ? Math.min(seconds, 86_400)
                : undefined;
            throw new UpstreamFailure("rate_limited", delay, "http_429");
          }
          if (response.status === 400 || response.status === 422)
            throw new UpstreamFailure(
              "invalid_query",
              undefined,
              `http_${response.status}`,
            );
          if (response.status === 401 || response.status === 403)
            throw new UpstreamFailure(
              "auth_failed",
              undefined,
              `http_${response.status}`,
            );
          if (response.status === 402)
            throw new UpstreamFailure(
              "insufficient_credits",
              undefined,
              `http_${response.status}`,
            );
          throw new UpstreamFailure(
            "unavailable",
            undefined,
            `http_${response.status}`,
          );
        }
      }
      const request =
        provider === "firecrawl"
          ? {
              query,
              limit,
              sources: [{ type: "web" }],
              enrichment: false,
              domainTools: false,
              highlights: false,
              timeout: WEB_SEARCH_SAFETY_LIMITS.firecrawlTimeoutMs,
            }
          : provider === "deepseek"
            ? {
                query,
                count: limit,
                need_content: false,
              }
            : {
                query,
                numResults: limit,
                type: "auto",
                contents: {
                  highlights: {
                    maxCharacters:
                      WEB_SEARCH_SAFETY_LIMITS.exaHighlightMaxChars,
                  },
                },
              };
      return webSearchPage(
        provider,
        "ok",
        jsonHits(
          await jsonResponse(await post(request), maxBodyBytes),
          provider,
          limit,
          apiKey,
        ),
      );
    } catch (error) {
      if (!(error instanceof UpstreamFailure)) {
        logSearchFailure(provider, "unavailable", safeErrorReason(error));
        return webSearchPage(provider, "unavailable");
      }
      if (error.status === "rate_limited") {
        if (
          cooldowns.size >= WEB_SEARCH_SAFETY_LIMITS.maxCooldownEntries &&
          !cooldowns.has(scope)
        )
          cooldowns.delete(cooldowns.keys().next().value!);
        cooldowns.set(
          scope,
          Math.max(
            cooldowns.get(scope) ?? 0,
            now() +
              (error.delay ??
                WEB_SEARCH_SAFETY_LIMITS.defaultRateLimitCooldownSeconds) *
                1000,
          ),
        );
      }
      logSearchFailure(provider, error.status, error.reason);
      return webSearchPage(provider, error.status, [], error.delay);
    } finally {
      totalActive--;
      const remaining = active.get(scope)! - 1;
      if (remaining === 0) active.delete(scope);
      else active.set(scope, remaining);
    }
  };
}
