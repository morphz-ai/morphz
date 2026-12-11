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
import { createAnonymousWebSearch } from "../packages/application/src/keyless-web-search.js";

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
    const previous = process.env.MORPHZ_APP_WEB_SEARCH;
    try {
      delete process.env.MORPHZ_APP_WEB_SEARCH;
      const disabled = prepare();
      assert.equal(
        JSON.parse(readFileSync(disabled.path, "utf8")).search_sources,
        undefined,
      );
      process.env.MORPHZ_APP_WEB_SEARCH = "exa";
      const enabled = prepare();
      assert.equal(enabled.token, disabled.token);
      const manifest = JSON.parse(readFileSync(enabled.path, "utf8"));
      assert.equal(manifest.tools.length, 1);
      assert.equal(manifest.search_sources.length, 1);
      assert.equal(manifest.search_sources[0].namespace, "host:exa");
      assert.equal(
        manifest.search_sources[0].transport_tool,
        manifest.tools[0].definition.name,
      );
      assert.equal(manifest.search_sources[0].transport, undefined);
      assert.ok(
        Buffer.byteLength(JSON.stringify(manifest), "utf8") < 256 * 1024,
      );
    } finally {
      if (previous === undefined) delete process.env.MORPHZ_APP_WEB_SEARCH;
      else process.env.MORPHZ_APP_WEB_SEARCH = previous;
    }
  }
});

const resultText = [
  "Title: 故宫博物院\nURL: https://www.dpm.org.cn/Visit.html\nPublished: N/A\nHighlights:\n公开导览",
  "Title: Duplicate\nURL: https://www.dpm.org.cn/Visit.html#opening\nHighlights:\nDuplicate",
].join("\n---\n\n");

function provider(
  mode: "success" | "limited" | "large" | "changed" | "empty" = "success",
) {
  const methods: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    assert.equal(input, "https://mcp.exa.ai/mcp");
    assert.equal(init?.redirect, "error");
    assert.equal(init.credentials, "omit");
    const headers = new Headers(init.headers);
    assert.equal(headers.get("authorization"), null);
    assert.equal(headers.get("cookie"), null);
    assert.equal(headers.get("x-api-key"), null);
    const body = JSON.parse(init.body as string);
    methods.push(body.method);
    if (body.method === "initialize") {
      if (mode === "limited")
        return new Response(null, {
          status: 429,
          headers: { "retry-after": "60" },
        });
      return Response.json(
        {
          jsonrpc: "2.0",
          id: body.id,
          result: { protocolVersion: "2025-03-26" },
        },
        { headers: { "mcp-session-id": "upstream-search-session" } },
      );
    }
    assert.equal(headers.get("mcp-session-id"), "upstream-search-session");
    if (body.method === "notifications/initialized")
      return new Response(null, { status: 202 });
    assert.equal(body.method, "tools/call");
    assert.equal(body.params.name, "web_search_exa");
    assert.equal(body.params.arguments.query, "故宫 开放时间");
    assert.deepEqual(Object.keys(body.params.arguments).sort(), [
      "numResults",
      "objective",
      "query",
    ]);
    const text =
      mode === "large"
        ? "x".repeat(256 * 1024)
        : mode === "changed"
          ? "new wire format"
          : mode === "empty"
            ? "No results found."
            : resultText;
    const bytes = new TextEncoder().encode(
      'event: message\r\ndata: {"jsonrpc":"2.0","method":"notice"}\r\n\r\n' +
        "event: message\r\ndata: " +
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { content: [{ type: "text", text }] },
        }) +
        "\r\n\r\n",
    );
    return new Response(
      new ReadableStream({
        start(controller) {
          const split = bytes.findIndex((byte) => byte >= 0xe0) + 1;
          controller.enqueue(bytes.subarray(0, split));
          controller.enqueue(bytes.subarray(split));
          // The upstream may keep SSE open after the correlated result.
          // A client must not wait for EOF to return it.
          if (mode !== "success") controller.close();
        },
      }),
      { headers: { "content-type": "text/event-stream; charset=utf-8" } },
    );
  };
  return { fetcher, methods };
}

test("anonymous Platform search makes one search call, keeps source links, and discards duplicate fragments", async () => {
  const wire = provider();
  const actual = await createAnonymousWebSearch(wire.fetcher)(
    "故宫 开放时间",
    5,
  );
  assert.deepEqual(wire.methods, [
    "initialize",
    "notifications/initialized",
    "tools/call",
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
  const wire = provider("limited");
  const search = createAnonymousWebSearch(wire.fetcher);
  const limited = await search("故宫 开放时间", 5);
  assert.equal(limited.status, "rate_limited");
  assert.equal(limited.retry_after_seconds, 60);
  assert.equal((await search("故宫 开放时间", 5)).status, "rate_limited");
  assert.deepEqual(
    wire.methods,
    ["initialize"],
    "do not burn quota while cooling down",
  );
  for (const mode of ["large", "changed", "empty"] as const) {
    const source = provider(mode);
    const page = await createAnonymousWebSearch(source.fetcher)(
      "故宫 开放时间",
      3,
    );
    assert.equal(page.status, mode === "empty" ? "ok" : "invalid_response");
    assert.deepEqual(page.hits, []);
    assert.equal(
      source.methods.filter((name) => name === "tools/call").length,
      1,
    );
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

test("Host search requires the current Platform scope and forwards no route or input", async () => {
  let permitted = false;
  let calls = 0;
  const search = new AgentTools({
    token: "fixture-host-control-token",
    async resolveScope(route, allowDelegated) {
      assert.deepEqual(route, invocation);
      assert.equal(allowDelegated, false);
      return {
        platform: permitted,
        projectId: "desk",
        access: { principalId: "principal-1", actantId: "agent-1" },
      };
    },
    async webSearch(query, limit) {
      calls++;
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
