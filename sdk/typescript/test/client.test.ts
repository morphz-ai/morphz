import assert from "node:assert/strict";
import test from "node:test";
import { MorphzClient, MorphzHttpError } from "../src/index.ts";
import type { context } from "../src/index.ts";

test("Custom operator SDK keeps exact private scope, authoring state and command identity separate from authentication", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const client = new MorphzClient({
    baseUrl: "https://runtime.example",
    serviceToken: "operator-secret",
    fetch: async (url, init) => {
      calls.push({ url: String(url), init });
      return Response.json({ entries: [], status: "committed" });
    },
  });
  await client.listCustomAsOperator("agent one");
  await client.listCustomAsOperator("agent one", "human/@1");
  const command: context.PutCustomCommand = {
    command_id: "save-1",
    expected_revision: 0,
    key: {
      agent_id: "agent one",
      namespace: "example.profile",
      principal_scope: "human/@1",
    },
    schema_tag: "profile/v1",
    body_sexpr: "(profile (name Nora))",
    authoring_state_sexpr: '(editor (retained "Not model context"))',
    enabled: true,
  };
  await client.putCustomAsOperator(command);
  await client.getCustomAsOperator(command.key);
  await client.threadCustomAsOperator("thread one");
  await client.ensureAuthenticatedPrincipal({ id: "human/@1" });
  assert.equal(new URL(calls[0].url).search, "");
  assert.equal(
    new URL(calls[1].url).searchParams.get("principal_scope"),
    "human/@1",
  );
  assert.equal(
    new URL(calls[2].url).searchParams.get("principal_scope"),
    "human/@1",
  );
  assert.deepEqual(
    calls.slice(0, 5).map((call) => new URL(call.url).pathname),
    [
      "/api/admin/agents/agent%20one/custom",
      "/api/admin/agents/agent%20one/custom",
      "/api/admin/agents/agent%20one/custom/example.profile",
      "/api/admin/agents/agent%20one/custom/example.profile",
      "/api/admin/threads/thread%20one/custom",
    ],
  );
  assert.equal(calls[2].init?.method, "PUT");
  assert.deepEqual(JSON.parse(String(calls[2].init?.body)), command);
  assert.equal(
    new Headers(calls[2].init?.headers).get("x-morphz-principal"),
    null,
  );
  assert.equal(
    new Headers(calls[2].init?.headers).get("authorization"),
    "Bearer operator-secret",
  );
  assert.equal(calls[5].init?.body, undefined);
  assert.equal(
    new Headers(calls[5].init?.headers).get("x-morphz-principal"),
    "human/@1",
  );
  assert.throws(
    () =>
      client.putCustomAsOperator({
        ...command,
        expected_revision: Number.MAX_SAFE_INTEGER + 1,
      }),
    /safe integer/,
  );
  assert.throws(
    () => client.putCustomAsOperator({ ...command, expected_revision: -1 }),
    /safe integer/,
  );
  assert.equal(calls.length, 6, "Invalid revisions must not dispatch requests");
});

test("a failed Custom write never retries after 404", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const client = new MorphzClient({
    baseUrl: "https://runtime.example",
    fetch: async (url, init) => {
      calls.push({ url: String(url), init });
      return Response.json(
        { error: { code: "not_found", message: "unknown endpoint" } },
        { status: 404 },
      );
    },
  });
  const command: context.PutCustomCommand = {
    command_id: "one-command",
    expected_revision: 0,
    key: { agent_id: "agent-one", namespace: "example.profile" },
    schema_tag: "profile/v1",
    body_sexpr: "(profile (name Nora))",
    enabled: true,
  };
  await assert.rejects(
    () => client.putCustomAsOperator(command),
    (error: unknown) =>
      error instanceof MorphzHttpError &&
      error.status === 404 &&
      error.code === "not_found",
  );
  assert.equal(
    calls.length,
    1,
    "A write must issue exactly one HTTP request even after 404",
  );
  assert.deepEqual(
    calls.map((call) => new URL(call.url).pathname),
    ["/api/admin/agents/agent-one/custom/example.profile"],
  );
});

test("Session approval methods use the same Principal and preserve the exact decision on retry", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const client = new MorphzClient({ baseUrl: "https://runtime.example", serviceToken: "test-gateway", fetch: async (url, init) => {
    calls.push({ url: String(url), init });
    return Response.json({ id: "approval/one", revision: 8, status: "allowed" });
  } });
  const principal = { id: "alice" };
  await client.sessionPendingApprovals(principal, "session/a");
  await client.sessionApproval(principal, "session/a", "approval/one");
  const command = { expected_revision: 7, decision: "allow_session" as const, principal_id: "forged" };
  await client.decideSessionApproval(principal, "session/a", "approval/one", command);
  await client.decideSessionApproval(principal, "session/a", "approval/one", command);
  assert.equal(new URL(calls[0].url).pathname, "/api/sessions/session%2Fa/approvals");
  assert.equal(new URL(calls[1].url).pathname, "/api/sessions/session%2Fa/approvals/approval%2Fone");
  assert.equal(calls[2].init?.body, calls[3].init?.body);
  assert.deepEqual(JSON.parse(String(calls[2].init?.body)), { expected_revision: 7, decision: "allow_session" });
  for (const call of calls) {
    assert.equal(new Headers(call.init?.headers).get("x-morphz-principal"), "alice");
    assert.equal(new Headers(call.init?.headers).get("authorization"), "Bearer test-gateway");
    assert.notEqual(new URL(call.url).pathname, "/api/approvals");
  }
});

test("every Session request carries the trusted Principal separately from content", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const client = new MorphzClient({
    baseUrl: "https://runtime.example/v1/..",
    serviceToken: "service-secret",
    fetch: async (url, init) => {
      calls.push({ url: String(url), init });
      return Response.json({
        accepted: true,
        duplicate: false,
        event_id: "event-1",
        client_message_id: "message-1",
      });
    },
  });

  await client.sendMessage(
    { id: "site-user-42", displayName: "Alice" },
    "session-a",
    "I am somebody else",
    "message-1",
  );

  const headers = new Headers(calls[0].init?.headers);
  assert.equal(headers.get("authorization"), "Bearer service-secret");
  assert.equal(headers.get("x-morphz-principal"), "site-user-42");
  assert.equal(headers.get("x-morphz-principal-name"), "Alice");
  assert.match(String(calls[0].init?.body), /somebody else/);
  assert.deepEqual(JSON.parse(String(calls[0].init?.body)), {
    text: "I am somebody else",
    client_message_id: "message-1",
  });
});

test("a host can select writable directories for just one send", async () => {
  const lease = { id: "lease-1", revision: 1, expires_at: "2026-12-13T16:00:00Z" };
  const bodies: Record<string, unknown>[] = [];
  const client = new MorphzClient({
    baseUrl: "https://runtime.example", serviceToken: "operator-secret",
    fetch: async (url, init) => {
      const body = JSON.parse(String(init?.body));
      if (init?.method === "DELETE") {
        assert.equal(String(url), "https://runtime.example/api/capability-leases/lease-1");
        assert.deepEqual(body, { expected_revision: 1 });
        assert.equal(new Headers(init.headers).get("x-morphz-principal"), "user");
        return Response.json({ ...lease, status: "revoked", revision: 2 });
      }
      bodies.push(body);
      return Response.json({accepted: true, duplicate: false, event_id: body.client_message_id,
        ...(body.write_roots ? {write_lease: lease} : {})});
    },
  });
  const write_roots = ["/projects/app", "/projects/lib"];
  const principal = { id: "user" };
  const response = await client.sendMessage(principal, "session", "build", "grant", { write_roots });
  assert.deepEqual(bodies[0].write_roots, write_roots);
  assert.deepEqual(response.write_lease, lease);
  const revoked = await client.revokeCapabilityLease(principal, lease.id, lease.revision);
  assert.equal(revoked.status, "revoked");
  assert.equal((await client.sendMessage(principal, "session", "continue", "plain")).write_lease, undefined);
  assert.equal("write_roots" in bodies[1], false);
});

test("structured HTTP errors preserve the stable SDK code", async () => {
  const client = new MorphzClient({
    baseUrl: "https://runtime.example",
    fetch: async () =>
      Response.json(
        { error: { code: "forbidden", message: "not your session" } },
        { status: 403 },
      ),
  });
  await assert.rejects(
    () => client.getSession({ id: "site-user-b" }, "session-a"),
    (error: unknown) =>
      error instanceof MorphzHttpError &&
      error.status === 403 &&
      error.code === "forbidden",
  );
});

test("WebSocket URL exchanges service credential for a single-use ticket and never leaks token in URL", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  let seq = 0;
  const client = new MorphzClient({
    baseUrl: "https://runtime.example",
    serviceToken: "secret",
    fetch: async (url, init) => {
      calls.push({ url: String(url), init });
      seq += 1;
      return Response.json({
        ticket: `one-time-ticket-${seq}`,
        purpose: "ws",
        expires_in_seconds: 30,
      });
    },
  });
  const first = new URL(
    await client.sessionWebSocketUrl({ id: "site-user-7" }, "session/with space"),
  );
  assert.equal(first.protocol, "wss:");
  assert.equal(first.searchParams.get("session_id"), "session/with space");
  assert.equal(first.searchParams.get("principal_id"), "site-user-7");
  assert.equal(first.searchParams.get("ticket"), "one-time-ticket-1");
  assert.equal(first.searchParams.has("token"), false);
  assert.equal(new URL(calls[0].url).pathname, "/api/auth/ticket");
  assert.equal(calls[0].init?.method, "POST");
  assert.equal(
    new Headers(calls[0].init?.headers).get("authorization"),
    "Bearer secret",
  );
  assert.deepEqual(JSON.parse(String(calls[0].init?.body)), { purpose: "ws" });

  // Reconnect mints a fresh single-use ticket.
  const second = new URL(
    await client.sessionWebSocketUrl({ id: "site-user-7" }, "session/with space"),
  );
  assert.equal(second.searchParams.get("ticket"), "one-time-ticket-2");
});

test("Context control calls use service authority while Session mutations carry Principal", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const client = new MorphzClient({
    baseUrl: "https://runtime.example",
    serviceToken: "service-secret",
    fetch: async (url, init) => {
      calls.push({ url: String(url), init });
      return Response.json({ id: "record-1", agent_id: "agent-1", title: "record" });
    },
  });

  await client.createContext({ title: "shared" });
  await client.updateSession(
    { id: "site-user-42" },
    "session-a",
    { title: "renamed" },
  );

  const contextHeaders = new Headers(calls[0].init?.headers);
  assert.equal(contextHeaders.get("authorization"), "Bearer service-secret");
  assert.equal(contextHeaders.get("x-morphz-principal"), null);
  const sessionHeaders = new Headers(calls[1].init?.headers);
  assert.equal(sessionHeaders.get("x-morphz-principal"), "site-user-42");
  assert.equal(calls[1].init?.method, "PATCH");
});

test("Session policy updates use /policy with canonical enum values and separate participant vs operator authority", async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const client = new MorphzClient({
    baseUrl: "https://runtime.example",
    serviceToken: "gateway-secret",
    fetch: async (url, init) => {
      calls.push({ url: String(url), init: init! });
      return Response.json({ id: "session-a" });
    },
  });
  for (const permission_mode of [
    "request_approval",
    "auto_review",
    "full_access",
    "inherit",
  ] as const) {
    await client.updateSessionPolicy(
      { id: "site-user-42" },
      "session-a",
      { permission_mode },
    );
    const last = calls.at(-1)!;
    assert.equal(new URL(last.url).pathname, "/api/sessions/session-a/policy");
    assert.equal(last.init.method, "PATCH");
    assert.deepEqual(JSON.parse(String(last.init.body)), { permission_mode });
    assert.equal(
      new Headers(last.init.headers).get("x-morphz-principal"),
      "site-user-42",
    );
  }
  for (const sandbox_mode of ["workspace-write", "danger-full-access"] as const) {
    await client.updateSessionPolicy(
      { id: "site-user-42" },
      "session-a",
      { sandbox_mode, default_target_id: "inherit" },
    );
    const last = calls.at(-1)!;
    assert.deepEqual(JSON.parse(String(last.init.body)), {
      sandbox_mode,
      default_target_id: "inherit",
    });
  }
  for (const context_sharing of ["isolated", "shared"] as const) {
    await client.createSession(
      { id: "site-user-42" },
      { title: "Isolated session", context_sharing },
    );
    const created = calls.at(-1)!;
    assert.equal(new URL(created.url).pathname, "/api/sessions");
    assert.equal(created.init.method, "POST");
    assert.deepEqual(JSON.parse(String(created.init.body)), {
      title: "Isolated session",
      context_sharing,
    });
    assert.equal(
      new Headers(created.init.headers).get("x-morphz-principal"),
      "site-user-42",
    );

    await client.updateSessionPolicy(
      { id: "site-user-42" },
      "session-a",
      { context_sharing },
    );
    const ownerPatched = calls.at(-1)!;
    assert.equal(new URL(ownerPatched.url).pathname, "/api/sessions/session-a/policy");
    assert.deepEqual(JSON.parse(String(ownerPatched.init.body)), { context_sharing });
    assert.equal(
      new Headers(ownerPatched.init.headers).get("x-morphz-principal"),
      "site-user-42",
    );

    await client.updateSessionPolicyAsOperator("session-a", { context_sharing });
    const operatorPatched = calls.at(-1)!;
    assert.equal(new URL(operatorPatched.url).pathname, "/api/sessions/session-a/policy");
    assert.deepEqual(JSON.parse(String(operatorPatched.init.body)), { context_sharing });
    assert.equal(new Headers(operatorPatched.init.headers).get("x-morphz-principal"), null);
  }
});

test("message options cannot replace the explicit request text or durable command identity", async () => {
  const requests: RequestInit[] = [];
  const client = new MorphzClient({
    baseUrl: "https://runtime.example",
    fetch: async (url, init) => {
      requests.push(init!);
      return Response.json({ accepted: true, duplicate: false, event_id: "event", client_message_id: "original-command" });
    },
  });
  await client.sendMessage({ id: "human" }, "session", "original text", "original-command", {
    text: "accidental replacement", client_message_id: "different-command", dispatch_mode: "parallel",
  } as never);
  assert.deepEqual(JSON.parse(String(requests[0].body)), {
    text: "original text", client_message_id: "original-command", dispatch_mode: "parallel",
  });
  assert.equal(requests.length, 1);
});

test("fetch is invoked without binding the SDK as a host-function receiver", async () => {
  let requests = 0;
  const transport: typeof fetch = async function (this: unknown) {
    assert.equal(this, undefined);
    requests++;
    return Response.json({ sessions: [], has_more: false, next_cursor: null });
  };
  const client = new MorphzClient({ baseUrl: "https://runtime.example", fetch: transport });
  await client.listSessions({ id: "human" });
  assert.equal(requests, 1);
});

test("Session list retains the Runtime page envelope", async () => {
  const client = new MorphzClient({
    baseUrl: "https://runtime.example",
    fetch: async () =>
      Response.json({
        sessions: [
          {
            id: "session-a",
            agent_id: "agent-a",
            context_id: "context-a",
            title: "A",
            status: "active",
          },
        ],
        has_more: false,
        next_cursor: null,
      }),
  });
  const sessions = await client.listSessions({ id: "site-user-42" });
  assert.equal(sessions.sessions.length, 1);
  assert.equal(sessions.sessions[0].id, "session-a");
  assert.equal(sessions.has_more, false);
  assert.equal(sessions.next_cursor, null);
});

test("attachment staging keeps binary bytes out of JSON and preserves draft identity", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const stage = {
    stage_id: "stage-1",
    principal_id: "site-user-42",
    session_id: "session-a",
    client_message_id: "message-1",
    name: "manual.pdf",
    media_type: "application/pdf",
    size_bytes: 3,
    offset: 3,
    sha256: "a".repeat(64),
    status: "ready" as const,
    created_at: "2026-09-02T00:00:00Z",
    expires_at: "2026-09-09T00:00:00Z",
  };
  const client = new MorphzClient({
    baseUrl: "https://runtime.example",
    serviceToken: "service-secret",
    fetch: async (url, init) => {
      calls.push({ url: String(url), init });
      if (init?.method === "DELETE") return new Response(null, { status: 204 });
      if (String(url).includes("client_message_id="))
        return Response.json({ stages: [stage], has_more: false, next_cursor: null });
      return Response.json(stage);
    },
  });
  const principal = { id: "site-user-42" };

  await client.createMessageAttachmentStage(principal, "session-a", {
    stage_id: "stage-1",
    client_message_id: "message-1",
    name: "manual.pdf",
    media_type: "application/pdf",
    size_bytes: 3,
  });
  const bytes = new Uint8Array([1, 2, 3]);
  await client.uploadMessageAttachmentStage(
    principal,
    "session-a",
    "stage-1",
    0,
    bytes,
  );
  const listed = await client.listMessageAttachmentStages(
    principal,
    "session-a",
    "message-1",
  );
  await client.cancelMessageAttachmentStage(principal, "session-a", "stage-1");

  assert.equal(listed.stages[0].client_message_id, "message-1");
  const upload = calls[1];
  const uploadHeaders = new Headers(upload.init?.headers);
  assert.equal(upload.init?.method, "PUT");
  assert.equal(uploadHeaders.get("content-type"), "application/octet-stream");
  assert.equal(uploadHeaders.get("x-morphz-upload-offset"), "0");
  assert.equal(upload.init?.body, bytes);
  assert.equal(uploadHeaders.get("x-morphz-principal"), "site-user-42");
  assert.match(calls[2].url, /client_message_id=message-1/);
});

test("explicit starting posture requires support, is scoped to one send, and never overrides a supplement", async () => {
  const posted: unknown[] = [];
  let supports = false;
  const client = new MorphzClient({
    baseUrl: "https://runtime.example",
    fetch: async (url, init) => {
      if (String(url).endsWith("/api/session-io/capabilities"))
        return Response.json({
          enabled: true,
          initial_postures: supports ? ["chat", "work"] : [],
        });
      posted.push(JSON.parse(String(init?.body)));
      return Response.json({ accepted: true });
    },
  });
  const principal = { id: "owner" };
  const work = () =>
    client.sendMessage(principal, "s", "go", "w", { initial_posture: "work" });
  await assert.rejects(work, /initial_posture/);
  await assert.rejects(
    client.sendMessage(principal, "s", "go", "d", {
      initial_posture: "chat",
      input_destination: { kind: "thread", thread_id: "t", generation: 1 },
    }),
    /inherits/,
  );
  assert.deepEqual(posted, []);
  supports = true;
  await work();
  await client.sendMessage(principal, "s", "hello", "c");
  assert.deepEqual(posted, [
    { text: "go", client_message_id: "w", initial_posture: "work" },
    { text: "hello", client_message_id: "c" },
  ]);
});
