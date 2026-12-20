import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import { WebSocket } from "ws";
import {
  BrowserTabViewers,
  browserEdgeProxyPath,
} from "../apps/service/src/browser-edge.js";
import { createAppServer } from "../apps/service/src/http.js";
import type { ApplicationOptions } from "../packages/application/src/application.js";
import { WorkspaceStore } from "../packages/application/src/store.js";
import { localAccess } from "../packages/core/src/model.js";
import { platformRuntimeHostFixture } from "./platform-runtime-host-fixture.js";

const node = "browser-edge-" + "a".repeat(64);
const path = "/api/platform/browser-edge/nodes/" + node + "/computer";
const upstream = "/api/edge/nodes/" + node + "/computer";
const webHeartbeat = path.replace("/computer", "/heartbeat");

test("tab tickets are node- and login-scoped; renewals preserve a stream, stale heartbeats never reclaim it", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const sessions = new BrowserTabViewers();
  const renew = (device = "device-a", enabled = true, owner = "login-a") =>
    sessions.begin(node, owner, device, enabled)!;
  const first = renew()(true)!;
  const active = sessions.lookup(node, "login-a", first)!;
  assert.equal(active.device, "device-a");
  assert.equal(sessions.lookup(node, "login-b", first), undefined);
  assert.equal(sessions.lookup(node + "x", "login-a", first), undefined);
  t.mock.timers.tick(55_000);
  assert.equal(renew()(true), first);
  t.mock.timers.tick(8_000);
  assert.equal(active.abort.signal.aborted, false);
  const delayed = renew();
  const replacement = renew("device-b")(true)!;
  assert.notEqual(replacement, first);
  assert.equal(active.abort.signal.aborted, true);
  assert.equal(delayed(true), undefined);
  assert.equal(sessions.lookup(node, "login-a", first), undefined);
  const next = sessions.lookup(node, "login-a", replacement)!;
  assert.equal(next.device, "device-b");
  assert.equal(renew("device-b", false)(true), undefined);
  assert.equal(next.abort.signal.aborted, true);
  assert.equal(renew()(false), undefined);
  const ticket = renew()(true)!;
  const expires = sessions.lookup(node, "login-a", ticket)!;
  t.mock.timers.tick(60_000);
  assert.equal(expires.abort.signal.aborted, true);
  assert.equal(sessions.lookup(node, "login-a", ticket), undefined);
  sessions.close();
});

test("only the bound Browser Edge GET control stream and POST answer are exposed", () => {
  const url = new URL(path, "https://example.test");
  for (const method of ["GET", "POST"]) {
    assert.equal(browserEdgeProxyPath(url, method), upstream);
    for (const suffix of [
      "/",
      "/answer",
      "?token=other",
      "?wait_seconds=0",
      "%2Fother",
    ]) {
      assert.throws(() =>
        browserEdgeProxyPath(new URL(url.href + suffix), method),
      );
    }
    for (const id of ["mac", node + "a", node.toUpperCase()])
      assert.equal(
        browserEdgeProxyPath(new URL(url.href.replace(node, id)), method),
        null,
      );
  }
  for (const method of ["PUT", "DELETE", "PATCH", "HEAD"])
    assert.throws(() => browserEdgeProxyPath(url, method));
});

test("Web forwards the node credential only, opens idle SSE immediately and stops relaying on identity loss", async (t) => {
  const store = new WorkspaceStore(":memory:", { mode: "transport" });
  let current = true;
  const authenticate = (cookie: string | undefined) =>
    current && cookie === "session=fixture"
      ? { access: localAccess, csrf: "agent-test" }
      : null;
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  let subscribed = 0;
  const received: string[] = [];
  const server = createAppServer(store, {
    webRoot: ".",
    port: 0,
    identity: {
      authenticate,
      authenticateShared: async (cookie: string) => authenticate(cookie),
    } as unknown as ApplicationOptions["identity"],
    runtime: {
      usesTrustedGateway: true,
      async forwardBrowserEdge(name: string, init: RequestInit) {
        const headers = new Headers(init.headers);
        assert.equal(headers.get("authorization"), "Bearer node-secret");
        for (const header of [
          "cookie",
          "x-morphz-token",
          "x-morphz-principal",
          "x-morphz-cloud-proxy-token",
          "x-morphz-tab-viewer",
        ])
          assert.ok(!headers.has(header));
        if (
          name === upstream.replace("/computer", "/heartbeat") &&
          init.method === "POST"
        ) {
          await new Response(init.body).text();
          return new Response(null, { status: 204 });
        }
        assert.equal(name, upstream);
        if (init.method === "POST") {
          received.push(await new Response(init.body).text());
          return new Response(null, { status: 204 });
        }
        assert.equal(init.method, "GET");
        subscribed++;
        return new Response(
          new ReadableStream({
            start(controller) {
              stream = controller;
            },
          }),
          { headers: { "Content-Type": "text/event-stream; charset=utf-8" } },
        );
      },
    } as unknown as ApplicationOptions["runtime"],
  });
  t.after(async () => {
    server.closeStreams();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const origin = "http://127.0.0.1:" + addr.port;
  const url = origin + path;
  const headers = {
    cookie: "session=fixture",
    authorization: "Basic dXNlcjpzZWNyZXQ=",
    "x-morphz-token": "agent-test",
    "x-morphz-principal": "forged",
    "x-morphz-browser-edge-token": "node-secret",
  };
  const signal = AbortSignal.timeout(10000);
  // Unknown Bearer API tokens fail closed with 401 before cookie/browser-edge handling.
  assert.equal(
    (
      await fetch(url, {
        headers: { ...headers, authorization: "Bearer user-secret" },
        signal,
      })
    ).status,
    401,
  );
  assert.equal(
    (await fetch(url, { headers: { ...headers, cookie: "invalid" }, signal }))
      .status,
    401,
  );
  assert.equal(
    (
      await fetch(url, {
        headers: { ...headers, "x-morphz-token": "other" },
        signal,
      })
    ).status,
    403,
  );
  assert.equal(
    (await fetch(url, { headers, method: "POST", signal })).status,
    403,
  );
  assert.equal(subscribed, 0);
  assert.equal(received.length, 0);
  assert.equal((await fetch(url, { headers, signal })).status, 401);
  const heartbeat = async (enable: boolean) =>
    fetch(origin + webHeartbeat, {
      method: "POST",
      headers: {
        ...headers,
        origin,
        ...(enable && { "x-morphz-tab-viewer": "1" }),
      },
      body: "{}",
      signal,
    });
  const init = await heartbeat(true);
  assert.equal(init.status, 204);
  const ticket = init.headers.get("x-morphz-tab-viewer");
  assert.ok(ticket && ticket.startsWith("mzv1-"));
  const scoped = { ...headers, "x-morphz-browser-edge-token": ticket };
  assert.equal(
    (
      await fetch(origin + webHeartbeat, {
        method: "POST",
        headers: { ...scoped, origin },
        signal,
      })
    ).status,
    401,
  );
  assert.equal(
    (
      await fetch(url.replace(node, "browser-edge-" + "b".repeat(64)), {
        headers: scoped,
        signal,
      })
    ).status,
    401,
  );
  const response = await fetch(url, { headers: scoped, signal });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-accel-buffering"), "no");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(subscribed, 1);
  const reader = response.body!.getReader();
  const packet = "data: synthetic-control\n\n";
  stream.enqueue(new TextEncoder().encode(packet));
  assert.equal(new TextDecoder().decode((await reader.read()).value), packet);
  const answer = JSON.stringify({
    id: randomUUID(),
    result: { Ok: { controller: "agent" } },
  });
  const receipt = await fetch(url, {
    method: "POST",
    headers: { ...scoped, origin, "content-type": "application/json" },
    body: answer,
    signal,
  });
  assert.equal(receipt.status, 204);
  assert.deepEqual(received, [answer]);
  assert.equal(
    (await heartbeat(true)).headers.get("x-morphz-tab-viewer"),
    ticket,
  );
  assert.equal(
    (await heartbeat(false)).headers.get("x-morphz-tab-viewer"),
    null,
  );
  assert.equal((await reader.read()).done, true);
  assert.equal((await fetch(url, { headers: scoped, signal })).status, 401);
  const fresh = (await heartbeat(true)).headers.get("x-morphz-tab-viewer");
  assert.ok(fresh && fresh !== ticket);
  const resumed = await fetch(url, {
    headers: { ...scoped, "x-morphz-browser-edge-token": fresh },
    signal,
  });
  const resumedReader = resumed.body!.getReader();
  current = false;
  stream.enqueue(new TextEncoder().encode("data: hidden\n\n"));
  const ended = await resumedReader.read().catch(() => ({ done: true }));
  assert.equal(ended.done, true);
  assert.equal(signal.aborted, false);
});

test(
  "same-origin tab WebSocket binds the login and ticket, preserves raw SSE bytes and closes on revocation",
  { timeout: 15000 },
  async (t) => {
    const store = new WorkspaceStore(":memory:", { mode: "transport" });
    const authenticate = (cookie?: string) =>
      cookie === "session=first" || cookie === "session=second"
        ? { access: localAccess, csrf: "agent-test", sessionHash: cookie }
        : null;
    const id = randomUUID().replaceAll("-", "");
    const event = Buffer.from(
      `data: ${JSON.stringify({ id, text: "任务页" })}\n\n`,
    );
    // Make the UTF-8 character cross a transport boundary. The relay must not
    // parse a partial SSE event as a complete JSON message.
    const split = event.indexOf("任") + 1;
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const calls: { method: string | undefined; headers: Headers }[] = [];
    let received!: (answer: unknown) => void;
    const answerReceived = new Promise<unknown>((resolve) => {
      received = resolve;
    });
    const otherTab = randomUUID().replaceAll("-", "");
    let lost!: () => void;
    const lostReceipt = new Promise<void>((resolve) => {
      lost = resolve;
    });
    let disconnected!: () => void;
    const upstreamClosed = new Promise<void>((resolve) => {
      disconnected = resolve;
    });
    const server = createAppServer(store, {
      webRoot: ".",
      port: 0,
      identity: {
        authenticate,
        authenticateShared: async (cookie: string) => authenticate(cookie),
      } as unknown as ApplicationOptions["identity"],
      runtime: {
        usesTrustedGateway: true,
        async forwardBrowserEdge(name: string, init: RequestInit) {
          if (
            name === upstream.replace("/computer", "/heartbeat") &&
            init.method === "POST"
          ) {
            await new Response(init.body).text();
            return new Response(null, { status: 204 });
          }
          assert.equal(name, upstream);
          calls.push({
            method: init.method,
            headers: new Headers(init.headers),
          });
          if (init.method === "POST") {
            const packet = (await new Response(init.body).json()) as {
              id: string;
            };
            if (packet.id === otherTab) {
              lost();
              throw new Error("lost a single frame receipt");
            }
            received(packet);
            return new Response(null, { status: 204 });
          }
          init.signal?.addEventListener("abort", disconnected, { once: true });
          return new Response(
            new ReadableStream({
              start(controller) {
                stream = controller;
                stream.enqueue(event.subarray(0, split));
              },
              cancel: () => disconnected(),
            }),
            { headers: { "Content-Type": "text/event-stream" } },
          );
        },
      } as unknown as ApplicationOptions["runtime"],
    });
    const clients = new Set<WebSocket>();
    t.after(async () => {
      for (const ws of clients) ws.terminate();
      server.closeStreams();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const host = "127.0.0.1:" + addr.port;
    const origin = "http://" + host;
    const cookie = "session=first";
    const signal = AbortSignal.timeout(12000);
    async function heartbeat(enable: boolean) {
      const response = await fetch(origin + webHeartbeat, {
        method: "POST",
        headers: {
          cookie,
          origin,
          "x-morphz-token": "agent-test",
          "x-morphz-browser-edge-token": "node-secret",
          ...(enable && { "x-morphz-tab-viewer": "1" }),
        },
        body: "{}",
        signal,
      });
      assert.equal(response.status, 204);
      return response.headers.get("x-morphz-tab-viewer");
    }
    const token = await heartbeat(true);
    assert.ok(token && /^mzv1-[a-f0-9]{64}$/.test(token));
    const auth = { token, csrfToken: "agent-test" };
    function dial(headers: Record<string, string> = {}) {
      const ws = new WebSocket("ws://" + host + path, {
        headers: { host, cookie, origin, ...headers },
      });
      clients.add(ws);
      ws.once("close", () => clients.delete(ws));
      return ws;
    }
    async function refuse(
      headers: Record<string, string>,
      fields: Record<string, unknown> = {},
    ) {
      const ws = dial(headers);
      // HTTP upgrade rejection emits an error before close. Failed first
      // messages close the upgraded socket instead. Neither can subscribe.
      ws.on("error", () => {});
      ws.once("open", () => ws.send(JSON.stringify({ ...auth, ...fields })));
      const prior = calls.length;
      await new Promise<void>((resolve) => ws.once("close", () => resolve()));
      assert.equal(calls.length, prior);
    }
    await refuse({ origin: "https://untrusted.invalid" });
    await refuse({ host: "untrusted.invalid" });
    await refuse({ cookie: "session=invalid" });
    await refuse({ cookie: "session=second" });
    await refuse({}, { token: "node-secret" });
    await refuse({}, { token: "mzv1-" + "0".repeat(64) });
    await refuse({}, { csrfToken: "wrong" });
    await refuse({}, { extra: true });
    assert.equal(calls.length, 0);

    const ws = dial();
    await once(ws, "open", { signal });
    const first = once(ws, "message", { signal });
    ws.send(JSON.stringify(auth));
    const [head, binary] = await first;
    assert.equal(binary, true);
    assert.deepEqual(head, event.subarray(0, split));
    const next = once(ws, "message", { signal });
    stream.enqueue(event.subarray(split));
    const [tail, alsoBinary] = await next;
    assert.equal(alsoBinary, true);
    assert.deepEqual(tail, event.subarray(split));
    const answer = {
      id,
      result: { Ok: { controller: "agent", epoch: "1".repeat(32) } },
    };
    // One tab losing its receipt must not disconnect its peers.
    ws.send(JSON.stringify({ ...answer, id: otherTab }));
    await lostReceipt;
    ws.send(JSON.stringify(answer));
    assert.deepEqual(await answerReceived, answer);
    assert.deepEqual(
      calls.map((c) => c.method),
      ["GET", "POST", "POST"],
    );
    for (const { headers } of calls) {
      assert.equal(headers.get("authorization"), "Bearer node-secret");
      assert.ok(
        !headers.has("cookie") &&
          !headers.has("x-morphz-token") &&
          !headers.has("x-morphz-browser-edge-token"),
      );
    }
    assert.equal(await heartbeat(true), token);
    assert.equal(ws.readyState, WebSocket.OPEN);
    const close = once(ws, "close", { signal });
    assert.equal(await heartbeat(false), null);
    await Promise.all([close, upstreamClosed]);
    await refuse({});
    assert.equal(signal.aborted, false);
  },
);

test("host accepts successful root observations for a browser node and rejects native windows, stale and partial pages", async (t) => {
  const f = await platformRuntimeHostFixture();
  t.after(() => f.close());
  const session = f.session();
  const scope = {
    projectId: f.projectId,
    threadId: "thread",
    artifactId: null,
  };
  const open = { action: "open", scope, jobId: "job" };
  const request = { pageId: randomUUID(), command: { type: "snapshot" } };
  const job = {
    target_id: node,
    tool_name: "browser_use",
    status: "succeeded",
    request,
  };
  let override: Record<string, unknown> = {};
  t.mock.method(session, "executionRequest", async (raw: unknown) => {
    assert.deepEqual(raw, { scope, jobId: "job" });
    return { ...job, ...override };
  });
  const { viewer } = await session.executionComputer(open);
  assert.ok(viewer);
  t.mock.method(
    f.runtime as unknown as { request: () => Promise<unknown> },
    "request",
    async () => {
      throw Error("disconnected");
    },
  );
  const view = (viewer: string) =>
    session.executionComputer({
      action: "send",
      viewer,
      command: { action: "view", thumbnail: false },
    });
  await assert.rejects(view(viewer), /浏览器在线.*原标签页/);
  await assert.rejects(
    f
      .session({ ...localAccess, principalId: "other" })
      .executionComputer({ action: "close", viewer }),
    /连接已结束/,
  );
  await session.executionComputer({ action: "close", viewer });
  for (override of [
    { status: "failed" },
    { cancel_requested_at: "2026-12-13" },
    { target_id: "browser-edge-short" },
    { tool_name: "computer_use", request: { action: "observe" } },
    { request: { ...request, frame: "child" } },
    {
      request: {
        ...request,
        command: { type: "snapshot", cursor: randomUUID() },
      },
    },
    { request: { ...request, command: { type: "click" } } },
    { request: { command: { type: "snapshot" } } },
  ])
    await assert.rejects(session.executionComputer(open), /没有可用的窗口/);
  override = {
    target_id: "mac",
    tool_name: "computer_use",
    request: { action: "observe" },
  };
  const native = await session.executionComputer(open);
  assert.ok(native.viewer);
  await assert.rejects(view(native.viewer), /电脑已解锁/);
  await session.executionComputer({ action: "close", viewer: native.viewer });
});
