import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  AgentTools,
  prepareHostTools,
  type HostInvocation,
} from "../packages/application/src/agent-tools.js";
import { prepareLocalHostTools } from "../packages/application/src/host-tools-ipc.js";
import { createWebSearch } from "../packages/application/src/web-search-providers.js";

const exaKey = "fixture-key-not-a-real-exa-key";

test("Platform registers the optional source in both transports without adding a tool or changing credentials", (t) => {
  const root = mkdtempSync(join(tmpdir(), "morphz-search-manifest-"));
  const namespace = randomUUID();
  const fixtures = [() => prepareHostTools(root, 65476, namespace)];
  let socketDirectory: string | undefined;
  const local =
    process.platform !== "win32"
      ? () => {
          const result = prepareLocalHostTools(root, namespace);
          socketDirectory = dirname(result.endpoint);
          return result;
        }
      : undefined;
  if (local) fixtures.push(local);
  t.after(() => {
    if (socketDirectory)
      rmSync(socketDirectory, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });
  for (const prepare of fixtures) {
    const previous = prepare();
    const current = prepare();
    assert.equal(current.token, previous.token);
    const manifest = JSON.parse(readFileSync(current.path, "utf8"));
    assert.equal(manifest.tools.length, 1);
    assert.deepEqual(
      manifest.search_sources.map(
        ({ namespace }: { namespace: string }) => namespace,
      ),
      ["host:exa", "host:firecrawl", "host:deepseek"],
    );
    for (const source of manifest.search_sources) {
      assert.equal(source.transport_tool, manifest.tools[0].definition.name);
      assert.deepEqual(Object.keys(source).sort(), [
        "namespace",
        "protocol",
        "transport_tool",
      ]);
    }
    assert.ok(Buffer.byteLength(JSON.stringify(manifest), "utf8") < 256 * 1024);
  }
});

function exaProvider(
  mode: "success" | "limited" | "large" | "changed" | "empty" = "success",
) {
  const queries: unknown[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    assert.equal(input, "https://api.exa.ai/search");
    assert.equal(init?.redirect, "error");
    assert.equal(init.credentials, "omit");
    const headers = new Headers(init.headers);
    assert.equal(headers.get("authorization"), null);
    assert.equal(headers.get("cookie"), null);
    assert.equal(headers.get("x-api-key"), exaKey);
    const body = JSON.parse(init.body as string);
    queries.push(body);
    if (mode === "limited")
      return new Response(null, {
        status: 429,
        headers: { "retry-after": "60" },
      });
    if (mode === "large")
      return Response.json({
        results: [],
        data: "x".repeat(8 * 1024 * 1024 + 1024),
      });
    if (mode === "changed") return Response.json({ data: "new wire format" });
    if (mode === "empty") return Response.json({ results: [] });
    const bytes = new TextEncoder().encode(
      JSON.stringify({
        results: [
          {
            title: "故宫博物院",
            url: "https://www.dpm.org.cn/Visit.html",
            highlights: ["公开导览"],
          },
          {
            title: "Duplicate",
            url: "https://www.dpm.org.cn/Visit.html#opening",
            highlights: ["Duplicate"],
          },
        ],
      }),
    );
    return new Response(
      new ReadableStream({
        start(controller) {
          const split = bytes.findIndex((byte) => byte >= 0xe0) + 1;
          controller.enqueue(bytes.subarray(0, split));
          controller.enqueue(bytes.subarray(split));
          controller.close();
        },
      }),
      { headers: { "content-type": "application/json; charset=utf-8" } },
    );
  };
  return { fetcher, queries };
}

test("keyed Exa REST makes one search call, keeps source links, and discards duplicate fragments", async () => {
  const wire = exaProvider();
  const actual = await createWebSearch(wire.fetcher)(
    "exa",
    exaKey,
    "故宫 开放时间",
    5,
  );
  assert.deepEqual(wire.queries, [
    {
      query: "故宫 开放时间",
      numResults: 5,
      type: "auto",
      contents: { highlights: { maxCharacters: 800 } },
    },
  ]);
  assert.deepEqual(actual, {
    protocol: 1,
    source: "host:exa",
    status: "ok",
    hits: [
      {
        title: "故宫博物院",
        url: "https://www.dpm.org.cn/Visit.html",
        snippet: "公开导览",
      },
    ],
  });
});

test("upstream limits, malformed or oversized responses, and a genuine empty page are distinct", async () => {
  const wire = exaProvider("limited");
  const search = createWebSearch(wire.fetcher);
  const limited = await search("exa", exaKey, "故宫 开放时间", 5);
  assert.equal(limited.status, "rate_limited");
  assert.equal(limited.retry_after_seconds, 60);
  assert.equal(
    (await search("exa", exaKey, "故宫 开放时间", 5)).status,
    "rate_limited",
  );
  assert.equal(wire.queries.length, 1, "do not burn quota while cooling down");
  for (const mode of ["large", "changed", "empty"] as const) {
    const source = exaProvider(mode);
    const page = await createWebSearch(source.fetcher)(
      "exa",
      exaKey,
      "故宫 开放时间",
      3,
    );
    assert.equal(page.status, mode === "empty" ? "ok" : "invalid_response");
    assert.deepEqual(page.hits, []);
    assert.equal(source.queries.length, 1);
  }
});

test("Firecrawl and DeepSeek send only the keyed web-search request and normalize their official result shape", async () => {
  const urls = {
    firecrawl: "https://api.firecrawl.dev/v2/search",
    deepseek: "https://api.deepseek.com/v1/tools/search",
  };
  for (const source of ["firecrawl", "deepseek"] as const) {
    let calls = 0;
    const key = `fixture-fake-${source}-credential`;
    const query = "故宫 开放时间";
    const expectedQueries = [query, "中".repeat(501)];
    const expectedFor = (currentQuery: string) =>
      source === "firecrawl"
        ? {
            query: currentQuery,
            limit: 2,
            sources: [{ type: "web" }],
            enrichment: false,
            domainTools: false,
            highlights: false,
            timeout: 60_000,
          }
        : { query: currentQuery, count: 2, need_content: false };
    const fetcher: typeof fetch = async (url, init) => {
      const currentQuery = expectedQueries[calls++];
      assert.equal(url, urls[source]);
      assert.equal(init?.redirect, "error");
      assert.equal(init?.credentials, "omit");
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("authorization"), `Bearer ${key}`);
      assert.equal(headers.get("x-api-key"), null);
      assert.equal(headers.get("cookie"), null);
      assert.deepEqual(
        JSON.parse(init!.body as string),
        expectedFor(currentQuery!),
      );
      const hit = {
        url: "https://www.dpm.org.cn/Visit.html",
        title: "故宫博物院",
      };
      return Response.json(
        source === "firecrawl"
          ? {
              success: true,
              data: {
                web: [{ ...hit, description: "公开导览" }],
                tools: [{ secret: "not a tool discovery path" }],
              },
            }
          : {
              results: [
                {
                  ...hit,
                  snippet: "公开导览",
                  summary: "not emitted",
                  content: "not emitted",
                },
              ],
            },
      );
    };
    const search = createWebSearch(fetcher);
    assert.deepEqual(await search(source, key, query, 2), {
      protocol: 1,
      source: `host:${source}`,
      status: "ok",
      hits: [
        {
          title: "故宫博物院",
          url: "https://www.dpm.org.cn/Visit.html",
          snippet: "公开导览",
        },
      ],
    });
    assert.equal(calls, 1);
    assert.equal(
      (await search(source, "", query, 2)).status,
      "credentials_unavailable",
    );
    assert.equal(
      (await search(source, key, "   ", 2)).status,
      "invalid_query",
    );
    assert.equal(calls, 1);
    assert.equal(
      (await search(source, key, "中".repeat(501), 2)).status,
      "ok",
    );
    assert.equal(calls, 2);
  }
});

test("HTTP auth and billing failures never downgrade; cooldown stays isolated by credential and provider", async () => {
  let calls = 0;
  let clock = 10_000;
  const limitedKey = "fixture-limited-key";
  const search = createWebSearch(
    async (url, init) => {
      calls++;
      const headers = new Headers(init?.headers);
      if (
        headers.get("authorization") === `Bearer ${limitedKey}` &&
        url === "https://api.deepseek.com/v1/tools/search"
      )
        return new Response(null, {
          status: 429,
          headers: { "retry-after": "60" },
        });
      if (headers.get("authorization") === "Bearer fixture-no-credit")
        return new Response("do not expose response", { status: 402 });
      if (headers.get("x-api-key") === "fixture-refused-by-exa")
        return new Response("fixture-refused-by-exa", { status: 401 });
      return Response.json(
        url === "https://api.firecrawl.dev/v2/search"
          ? { success: true, data: { web: [] } }
          : { results: [] },
      );
    },
    () => clock,
  );
  assert.equal(
    (await search("deepseek", limitedKey, "query", 2)).retry_after_seconds,
    60,
  );
  assert.equal(
    (await search("deepseek", limitedKey, "query", 2)).status,
    "rate_limited",
  );
  assert.equal(calls, 1);
  assert.equal(
    (await search("firecrawl", limitedKey, "query", 2)).status,
    "ok",
  );
  assert.equal(
    (await search("deepseek", "fixture-other-key", "query", 2)).status,
    "ok",
  );
  assert.equal(
    (await search("firecrawl", "fixture-no-credit", "query", 2)).status,
    "insufficient_credits",
  );
  assert.equal(
    (await search("exa", "fixture-refused-by-exa", "query", 2)).status,
    "auth_failed",
  );
  assert.equal(calls, 5);
  clock += 60_000;
  await search("deepseek", limitedKey, "query", 2);
  assert.equal(calls, 6);
});

test("upstream HTTP 400 and 422 map to invalid_query without leaking body or cooling down", async () => {
  for (const status of [400, 422] as const) {
    let calls = 0;
    const secret = `fixture-upstream-secret-${status}`;
    const key = "fixture-valid-key";
    const search = createWebSearch(async () => {
      calls++;
      if (calls === 1) return new Response(secret, { status });
      return Response.json({ results: [] });
    });
    const failed = await search("deepseek", key, "query", 2);
    assert.deepEqual(failed, {
      protocol: 1,
      source: "host:deepseek",
      status: "invalid_query",
      hits: [],
    });
    assert.equal(JSON.stringify(failed).includes(secret), false);
    const next = await search("deepseek", key, "query", 2);
    assert.equal(next.status, "ok");
    assert.equal(calls, 2);
  }
});

test("JSON adapters reject false empty results, large bodies, and echoed credentials", async () => {
  const key = "fixture-secret-that-must-not-be-returned";
  for (const [response, status] of [
    [() => Response.json({ success: true, data: {} }), "invalid_response"],
    [() => Response.json({ success: false, error: key }), "unavailable"],
    [
      () => Response.json({ success: true, data: { web: [null] } }),
      "invalid_response",
    ],
    [() => Response.json({ padding: key.repeat(215_000) }), "invalid_response"],
    [
      () =>
        Response.json({
          success: true,
          data: {
            web: [
              { url: "https://example.com", title: "Title", description: key },
            ],
          },
        }),
      "invalid_response",
    ],
  ] as const) {
    const result = await createWebSearch(async () => response())(
      "firecrawl",
      key,
      "query",
      1,
    );
    assert.equal(result.status, status);
    assert.deepEqual(result.hits, []);
    assert.equal(JSON.stringify(result).includes(key), false);
  }
});

test("transient 5xx search responses retry once, while 429 and 402 do not retry", async () => {
  const key = "fixture-retry-key";
  let hits = 0;
  const search503 = createWebSearch(async () => {
    hits++;
    if (hits === 1) return new Response("bad gateway", { status: 503 });
    return Response.json({
      results: [
        { url: "https://example.com/ok", title: "Recovered", snippet: "ok" },
      ],
    });
  });
  const ok = await search503("deepseek", key, "query", 1);
  assert.equal(ok.status, "ok");
  assert.equal(ok.hits.length, 1);
  assert.equal(hits, 2);

  for (const code of [429, 402] as const) {
    let calls = 0;
    const searchNoRetry = createWebSearch(async () => {
      calls++;
      return new Response("err", { status: code });
    });
    const res = await searchNoRetry("deepseek", key, "query", 1);
    assert.equal(res.status, code === 429 ? "rate_limited" : "insufficient_credits");
    assert.equal(calls, 1);
  }
});

const invocation: HostInvocation = {
  job_id: "job-1",
  tool_call_id: "call-1",
  session_id: "session-1",
  context_id: "context-1",
  principal_id: "principal-1",
  agent_id: "agent-1",
  target_id: "target-default",
  thread_id: "thread-1",
};
const envelope = {
  protocol: 1,
  tool: "host_morphz",
  invocation,
  arguments: {
    action: "native-search",
    search: {
      protocol: 1,
      source: "host:exa",
      query: "故宫 开放时间",
      limit: 3,
    },
  },
};

test("Host tool dispatch passes only a validated source request to the Platform authority handler", async () => {
  let permitted = false;
  let calls = 0;
  const search = new AgentTools({
    token: "fixture-host-control-token",
    async resolveScope() {
      throw new Error("web search uses its own verified input authority");
    },
    async webSearch(route, provider, query, limit) {
      assert.deepEqual(route, invocation);
      if (!permitted) throw new Error("当前会话不能调用此搜索来源。");
      calls++;
      assert.equal(provider, "exa");
      assert.equal(query, "故宫 开放时间");
      assert.equal(limit, 3);
      return { protocol: 1, source: "host:exa", status: "ok", hits: [] };
    },
  });
  await assert.rejects(async () => search.call(envelope), /不能调用/);
  assert.equal(calls, 0);
  permitted = true;
  await assert.rejects(async () =>
    search.call({
      ...envelope,
      arguments: {
        ...envelope.arguments,
        search: {
          ...envelope.arguments.search,
          endpoint: "https://other.example",
        },
      },
    }),
  );
  assert.equal(calls, 0);
  assert.equal(
    ((await search.call(envelope)) as { status: string }).status,
    "ok",
  );
  assert.equal(calls, 1);
  const disabled = new AgentTools({
    token: "fixture-host-control-token",
    async resolveScope() {
      throw new Error("disabled sources do not look up the route");
    },
  });
  await assert.rejects(async () => disabled.call(envelope), /未启用/);
});

test("native-search-sources envelope validates strictly and returns only enabled sources", async () => {
  const sourcesEnvelope = {
    protocol: 1,
    tool: "host_morphz",
    invocation,
    arguments: {
      action: "native-search-sources",
      sources: { protocol: 1 },
    },
  };
  let calls = 0;
  const tools = new AgentTools({
    token: "fixture-host-control-token",
    async resolveScope() {
      throw new Error("web search sources uses its own verified input authority");
    },
    async webSearchSources(route) {
      assert.deepEqual(route, invocation);
      calls++;
      return ["host:deepseek"];
    },
  });
  assert.deepEqual(await tools.call(sourcesEnvelope), {
    protocol: 1,
    sources: ["host:deepseek"],
  });
  assert.equal(calls, 1);
  await assert.rejects(async () =>
    tools.call({
      ...sourcesEnvelope,
      arguments: {
        ...sourcesEnvelope.arguments,
        sources: { protocol: 1, extra: true },
      },
    }),
  );
  assert.equal(calls, 1);
  const unconfigured = new AgentTools({
    token: "fixture-host-control-token",
    async resolveScope() {
      throw new Error("unconfigured sources do not look up the route");
    },
  });
  assert.deepEqual(await unconfigured.call(sourcesEnvelope), {
    protocol: 1,
    sources: [],
  });
});

test("20 concurrent searches on the same scope succeed simultaneously, and the safety ceiling still enforces rate_limited", async () => {
  let started = 0;
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  const search = createWebSearch(async () => {
    started++;
    if (started === 20) release();
    await barrier;
    return Response.json({
      results: [
        {
          title: "Result",
          url: "https://example.org/ok",
          snippet: "Snippet",
        },
      ],
    });
  });
  const results = await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      search("deepseek", exaKey, `query-${i}`, 3),
    ),
  );
  assert.equal(started, 20);
  for (const res of results) {
    assert.equal(res.status, "ok");
    assert.equal(res.hits.length, 1);
  }

  let releaseCapped!: () => void;
  const cappedBarrier = new Promise<void>((resolve) => {
    releaseCapped = resolve;
  });
  const capped = createWebSearch(
    async () => {
      await cappedBarrier;
      return Response.json({ results: [] });
    },
    Date.now,
    { maxInFlightPerScope: 3, maxTotalActive: 4 },
  );
  const firstThree = [
    capped("deepseek", exaKey, "q1", 1),
    capped("deepseek", exaKey, "q2", 1),
    capped("deepseek", exaKey, "q3", 1),
  ];
  const fourth = await capped("deepseek", exaKey, "q4", 1);
  assert.equal(fourth.status, "rate_limited");
  releaseCapped();
  for (const res of await Promise.all(firstThree)) {
    assert.equal(res.status, "ok");
  }

  let releaseTotal!: () => void;
  const totalBarrier = new Promise<void>((resolve) => {
    releaseTotal = resolve;
  });
  const totalCapped = createWebSearch(
    async () => {
      await totalBarrier;
      return Response.json({ results: [] });
    },
    Date.now,
    { maxInFlightPerScope: 10, maxTotalActive: 4 },
  );
  const fourOtherKeys = [
    totalCapped("deepseek", "key-a", "q1", 1),
    totalCapped("deepseek", "key-b", "q2", 1),
    totalCapped("deepseek", "key-c", "q3", 1),
    totalCapped("deepseek", "key-d", "q4", 1),
  ];
  const fifth = await totalCapped("deepseek", "key-e", "q5", 1);
  assert.equal(fifth.status, "rate_limited");
  releaseTotal();
  for (const res of await Promise.all(fourOtherKeys)) {
    assert.equal(res.status, "ok");
  }
});

test("rows exceeding limit are sliced and per-row malformed/non-public hits are skipped without killing valid results", async () => {
  const search = createWebSearch(
    async () =>
      new Response(
        JSON.stringify({
          results: [
            null,
            {
              title: "Non-standard port",
              url: "https://example.org:8080/api",
              snippet: "skip",
            },
            {
              title: "IP literal",
              url: "http://1.2.3.4/page",
              snippet: "skip",
            },
            {
              title: "Local domain",
              url: "http://service.local/doc",
              snippet: "skip",
            },
            {
              title: "Internal domain",
              url: "http://intranet.internal/doc",
              snippet: "skip",
            },
            {
              title: "Backslash URL",
              url: "https://example.org\\bad",
              snippet: "skip",
            },
            {
              title: "\u0007\u0000   ",
              url: "https://alpha.example.org/one",
              snippet: { not: "a string" },
            },
            {
              title: "Second valid",
              url: "https://beta.example.org/two",
              snippet: "Good snippet",
            },
            {
              title: "Duplicate second",
              url: "https://beta.example.org/two#frag",
              snippet: "Duplicate",
            },
            {
              title: "Extra beyond limit",
              url: "https://gamma.example.org/three",
              snippet: "Sliced away",
            },
          ],
        }),
        { headers: { "content-type": "Application/JSON; charset=utf-8" } },
      ),
  );
  const res = await search("deepseek", exaKey, "test", 2);
  assert.deepEqual(res, {
    protocol: 1,
    source: "host:deepseek",
    status: "ok",
    hits: [
      {
        title: "alpha.example.org",
        url: "https://alpha.example.org/one",
        snippet: "",
      },
      {
        title: "Second valid",
        url: "https://beta.example.org/two",
        snippet: "Good snippet",
      },
    ],
  });
});

test("credential echo in any row (even skipped or beyond limit) still rejects the whole response", async () => {
  const key = "fixture-secret-echo-guard-key";
  for (const rows of [
    [
      { title: "Good", url: "https://good.example.org/", snippet: "ok" },
      {
        title: "Bad port echoing secret",
        url: `https://bad.example.org:8080/${key}`,
        snippet: "nope",
      },
    ],
    [
      { title: "Good", url: "https://good.example.org/", snippet: "ok" },
      {
        title: "Beyond limit echoing secret",
        url: "https://later.example.org/",
        snippet: `leaked ${key}`,
      },
    ],
    [null],
  ]) {
    const res = await createWebSearch(async () =>
      Response.json({ results: rows }),
    )("deepseek", key, "query", 1);
    assert.equal(res.status, "invalid_response");
    assert.deepEqual(res.hits, []);
    assert.equal(JSON.stringify(res).includes(key), false);
  }
});

test("upstream HTTP 429 without Retry-After uses a 5-second fallback cooldown", async () => {
  let calls = 0;
  let clock = 10_000;
  const search = createWebSearch(
    async () => {
      calls++;
      if (calls === 1) return new Response(null, { status: 429 });
      return Response.json({ results: [] });
    },
    () => clock,
  );
  const first = await search("deepseek", exaKey, "q1", 2);
  assert.equal(first.status, "rate_limited");
  assert.equal(first.retry_after_seconds, undefined);
  assert.equal(calls, 1);

  clock += 4_000;
  const during = await search("deepseek", exaKey, "q2", 2);
  assert.equal(during.status, "rate_limited");
  assert.equal(during.retry_after_seconds, 1);
  assert.equal(calls, 1);

  clock += 1_000;
  const after = await search("deepseek", exaKey, "q3", 2);
  assert.equal(after.status, "ok");
  assert.equal(calls, 2);
});

test("AgentTools native-search accepts limit 50 and 1500-char query, rejects 51 and 2001", async () => {
  const tools = new AgentTools({
    token: "fixture-host-control-token",
    async resolveScope() {
      throw new Error("web search uses its own verified input authority");
    },
    async webSearch(_route, provider, query, limit) {
      return {
        protocol: 1,
        source: `host:${provider}`,
        status: "ok",
        hits: query && limit ? [] : [],
      };
    },
  });
  const callWith = (query: string, limit: number) =>
    tools.call({
      ...envelope,
      arguments: {
        action: "native-search",
        search: {
          protocol: 1,
          source: "host:exa",
          query,
          limit,
        },
      },
    });
  assert.equal(((await callWith("中".repeat(1500), 50)) as { status: string }).status, "ok");
  await assert.rejects(async () => callWith("ok", 51));
  await assert.rejects(async () => callWith("中".repeat(2001), 5));
});
