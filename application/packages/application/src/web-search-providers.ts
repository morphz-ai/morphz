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
const maxBodyBytes = 256 * 1024;
export const nativeWebSearchSources = webSearchProviders.map((provider) => ({
  namespace: `host:${provider}` as const,
  protocol: 1,
}));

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
  ) {
    super(status);
  }
}

function object(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === "object" && !Array.isArray(value))
    return value as Record<string, unknown>;
}

function urlFromWire(value: string): string | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return;
  }
  if (
    !["https:", "http:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.port ||
    !url.hostname.includes(".") ||
    isIP(url.hostname) !== 0 ||
    url.href.length > 2048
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

async function jsonResponse(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new UpstreamFailure("invalid_response");
  let bytes = 0;
  let text = "";
  const decode = new TextDecoder("utf-8", { fatal: true });
  try {
    if (
      response.headers.get("content-type")?.split(";")[0]?.trim() !==
      "application/json"
    )
      throw new UpstreamFailure("invalid_response");
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maxBodyBytes) throw new UpstreamFailure("invalid_response");
      text += decode.decode(chunk.value, { stream: true });
    }
    return JSON.parse(text + decode.decode());
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError)
      throw new UpstreamFailure("invalid_response");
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
    throw new UpstreamFailure("unavailable");
  const rows =
    provider === "firecrawl"
      ? body?.success === true && object(body.data)?.web
      : body?.results;
  if (!Array.isArray(rows) || rows.length > limit)
    throw new UpstreamFailure("invalid_response");
  const hits = new Map<string, Hit>();
  for (const row of rows) {
    const hit = object(row);
    const url = typeof hit?.url === "string" ? urlFromWire(hit.url) : undefined;
    const title = hit?.title;
    const highlights = hit?.highlights;
    const snippet =
      provider === "firecrawl"
        ? hit?.description
        : provider === "deepseek"
          ? hit?.snippet
          : Array.isArray(highlights)
            ? highlights[0]
            : undefined;
    if (
      !url ||
      typeof title !== "string" ||
      !title.trim() ||
      (snippet != null && typeof snippet !== "string") ||
      (provider === "exa" && highlights != null && !Array.isArray(highlights))
    )
      throw new UpstreamFailure("invalid_response");
    // Reject a faulty provider echo before trimming or canonicalizing fields.
    const rawUrl = String(hit?.url);
    if (
      [title, rawUrl, snippet ?? ""].some((part) => part.includes(apiKey)) ||
      url.includes(encodeURIComponent(apiKey))
    )
      throw new UpstreamFailure("invalid_response");
    if (!hits.has(url))
      hits.set(url, {
        title: short(title, 120),
        url,
        snippet: short(snippet ?? "", 180),
      });
  }
  return [...hits.values()];
}

export function createWebSearch(fetcher: typeof fetch = fetch, now = Date.now) {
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
    if (
      provider === "deepseek"
        ? Array.from(query).length > 128
        : provider === "firecrawl" && query.length > 500
    )
      return webSearchPage(provider, "invalid_query");
    const scope = createHmac("sha256", scopeSecret)
      .update(provider + "\0" + apiKey)
      .digest("hex");
    const cooldown = Math.ceil(((cooldowns.get(scope) ?? 0) - now()) / 1000);
    if (cooldown > 0)
      return webSearchPage(provider, "rate_limited", [], cooldown);
    cooldowns.delete(scope);
    const inFlight = active.get(scope) ?? 0;
    if (inFlight >= 2 || totalActive >= 12)
      return webSearchPage(provider, "rate_limited");
    active.set(scope, inFlight + 1);
    totalActive++;
    try {
      const signal = AbortSignal.timeout(12_000);
      const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: "application/json",
        ...(provider === "exa"
          ? { "x-api-key": apiKey }
          : { authorization: `Bearer ${apiKey}` }),
      };
      async function post(message: Record<string, unknown>) {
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
          throw new UpstreamFailure("rate_limited", delay);
        }
        if (response.status === 401 || response.status === 403)
          throw new UpstreamFailure("auth_failed");
        if (response.status === 402)
          throw new UpstreamFailure("insufficient_credits");
        throw new UpstreamFailure("unavailable");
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
              timeout: 10_000,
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
                contents: { highlights: { maxCharacters: 300 } },
              };
      return webSearchPage(
        provider,
        "ok",
        jsonHits(
          await jsonResponse(await post(request)),
          provider,
          limit,
          apiKey,
        ),
      );
    } catch (error) {
      if (!(error instanceof UpstreamFailure))
        return webSearchPage(provider, "unavailable");
      if (error.status === "rate_limited") {
        if (cooldowns.size >= 256 && !cooldowns.has(scope))
          cooldowns.delete(cooldowns.keys().next().value!);
        cooldowns.set(
          scope,
          Math.max(
            cooldowns.get(scope) ?? 0,
            now() + (error.delay ?? 30) * 1000,
          ),
        );
      }
      return webSearchPage(provider, error.status, [], error.delay);
    } finally {
      totalActive--;
      const remaining = active.get(scope)! - 1;
      if (remaining === 0) active.delete(scope);
      else active.set(scope, remaining);
    }
  };
}
