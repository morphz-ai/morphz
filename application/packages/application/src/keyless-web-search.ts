/** Optional Platform adapter for Exa's documented anonymous MCP service.
 * This is not a general MCP client: no remote tool discovery, callbacks,
 * browser access, redirects, authentication, or automatic retry. */
const endpoint = "https://mcp.exa.ai/mcp";
const protocol = "2025-03-26";
const maxBodyBytes = 256 * 1024;
export const anonymousWebSearchSource = {
  namespace: "host:exa",
  protocol: 1,
} as const;

export function anonymousWebSearchEnabled() {
  return process.env.MORPHZ_APP_WEB_SEARCH === "exa";
}

type Hit = { title: string; url: string; snippet: string };
type Status = "ok" | "rate_limited" | "unavailable" | "invalid_response";
type Reply = {
  protocol: 1;
  source: typeof anonymousWebSearchSource.namespace;
  status: Status;
  hits: Hit[];
  retry_after_seconds?: number;
};

function page(status: Status, hits: Hit[] = [], delay?: number): Reply {
  return {
    protocol: 1,
    source: anonymousWebSearchSource.namespace,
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

async function rpcResponse(response: Response, id: number) {
  const kind = response.headers.get("content-type")?.split(";")[0]?.trim();
  const reader = response.body?.getReader();
  if (!reader) throw new UpstreamFailure("invalid_response");
  let bytes = 0;
  let text = "";
  const decode = new TextDecoder("utf-8", { fatal: true });
  const match = (value: unknown) => {
    const message = object(value);
    if (message?.id !== id) return;
    if (message.jsonrpc !== "2.0")
      throw new UpstreamFailure("invalid_response");
    if (object(message.error)?.code === 429)
      throw new UpstreamFailure("rate_limited");
    if (message.error !== undefined) throw new UpstreamFailure("unavailable");
    const result = object(message.result);
    if (!result) throw new UpstreamFailure("invalid_response");
    return result;
  };
  try {
    if (kind !== "text/event-stream" && kind !== "application/json")
      throw new UpstreamFailure("invalid_response");
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > maxBodyBytes) throw new UpstreamFailure("invalid_response");
      text += decode.decode(next.value, { stream: true });
      if (kind === "text/event-stream") {
        let separator: RegExpExecArray | null;
        while ((separator = /\r?\n\r?\n/.exec(text))) {
          const event = text.slice(0, separator.index);
          text = text.slice(separator.index + separator[0].length);
          const data = event
            .split(/\r?\n/)
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).replace(/^ /, ""))
            .join("\n");
          if (data) {
            const found = match(JSON.parse(data));
            if (found) return found;
          }
        }
      }
    }
    text += decode.decode();
    const found = kind === "application/json" && match(JSON.parse(text));
    if (!found) throw new UpstreamFailure("invalid_response");
    return found;
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError)
      throw new UpstreamFailure("invalid_response");
    throw error;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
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

function results(result: Record<string, unknown>, limit: number): Hit[] {
  if (result.isError) throw new UpstreamFailure("unavailable");
  if (!Array.isArray(result.content) || result.content.length > 16)
    throw new UpstreamFailure("invalid_response");
  if (result.content.length === 0) return [];
  const hits: Hit[] = [];
  const seen = new Set<string>();
  let validShape = false;
  let validEmpty = false;
  for (const item of result.content) {
    if (hits.length === limit) break;
    const block = object(item);
    if (block?.type !== "text" || typeof block.text !== "string")
      throw new UpstreamFailure("invalid_response");
    if (/^\s*no (?:search )?results(?: found)?[.!]?\s*$/iu.test(block.text)) {
      validEmpty = true;
      continue;
    }
    // Accept only result groups with the adjacent Title/URL headers. Links
    // embedded in a highlight are never promoted to a source by themselves.
    const groups = block.text
      .replace(/\r\n/g, "\n")
      .split(/(?:^|\n---\n)\s*(?=Title: [^\n]+\nURL: [^\n]+)/);
    let validBlock = false;
    for (const group of groups) {
      if (hits.length === limit) break;
      const header = /^Title: ([^\n]+)\nURL: ([^\n]+)(?:\n|$)/.exec(group);
      if (!header) continue;
      validBlock = true;
      validShape = true;
      const url = urlFromWire(header[2]!.trim());
      if (!url) throw new UpstreamFailure("invalid_response");
      if (seen.has(url)) continue;
      const title = short(header[1]!, 120);
      if (!title) throw new UpstreamFailure("invalid_response");
      seen.add(url);
      const rest = group.slice(header[0].length);
      const highlight = /(?:^|\n)Highlights:\s*([\s\S]*)/.exec(rest);
      hits.push({ title, url, snippet: short(highlight?.[1] ?? "", 180) });
    }
    if (!validBlock) throw new UpstreamFailure("invalid_response");
  }
  if ((!validShape && !validEmpty) || (validShape && validEmpty))
    throw new UpstreamFailure("invalid_response");
  return hits;
}

export function createAnonymousWebSearch(fetcher: typeof fetch = fetch) {
  let active = 0;
  let cooldownUntil = 0;
  return async (query: string, limit: number): Promise<Reply> => {
    const cooldown = Math.ceil((cooldownUntil - Date.now()) / 1000);
    if (cooldown > 0) return page("rate_limited", [], cooldown);
    if (active >= 2) return page("rate_limited");
    active++;
    try {
      const signal = AbortSignal.timeout(12_000);
      const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      };
      async function post(message: Record<string, unknown>) {
        const response = await fetcher(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify({ jsonrpc: "2.0", ...message }),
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
                ? Math.ceil((Date.parse(value) - Date.now()) / 1000)
                : NaN;
          const delay =
            Number.isSafeInteger(seconds) && seconds >= 0
              ? Math.min(seconds, 86_400)
              : undefined;
          cooldownUntil = Math.max(
            cooldownUntil,
            Date.now() + (delay ?? 30) * 1000,
          );
          throw new UpstreamFailure("rate_limited", delay);
        }
        throw new UpstreamFailure("unavailable");
      }
      const initialized = await post({
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: protocol,
          capabilities: {},
          clientInfo: { name: "Morphz", version: "1" },
        },
      });
      const session = initialized.headers.get("mcp-session-id");
      const info = await rpcResponse(initialized, 1);
      if (
        info.protocolVersion !== protocol ||
        (session && !/^[\x21-\x7e]{1,256}$/.test(session))
      )
        throw new UpstreamFailure("invalid_response");
      headers["mcp-protocol-version"] = protocol;
      if (session) headers["mcp-session-id"] = session;
      const ack = await post({ method: "notifications/initialized" });
      await ack.body?.cancel();
      if (ack.status !== 202 && ack.status !== 204)
        throw new UpstreamFailure("invalid_response");
      const response = await post({
        id: 2,
        method: "tools/call",
        params: {
          name: "web_search_exa",
          arguments: {
            query,
            numResults: limit,
            objective:
              "Find the most relevant public sources for the supplied search query.",
          },
        },
      });
      return page("ok", results(await rpcResponse(response, 2), limit));
    } catch (error) {
      return error instanceof UpstreamFailure
        ? page(error.status, [], error.delay)
        : page("unavailable");
    } finally {
      active--;
    }
  };
}

export const searchAnonymousWeb = createAnonymousWebSearch();
