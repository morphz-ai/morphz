import assert from "node:assert/strict";
import test from "node:test";
import { MorphzClient, MorphzHttpError } from "../src/index.ts";

const principal = { id: "human/a@example.test" };

test("Custom and attachment metadata preserve native pages without draining bodies or continuations", async () => {
  const calls: Array<{url:URL;init:RequestInit}> = [];
  const replies = [
    {entries:[{entry_id:"custom-1",key:{agent_id:"agent/a",namespace:"profile",principal_scope:principal.id},revision:1}],has_more:true,next_cursor:"custom-next"},
    {entries:[],has_more:false,next_cursor:null},
    {stages:[{stage_id:"stage-1",client_message_id:"draft/a",offset:3}],has_more:true,next_cursor:"stage-next"},
    {stages:[],has_more:false,next_cursor:null},
  ];
  const client = new MorphzClient({baseUrl:"https://runtime.example",serviceToken:"synthetic-service",fetch:async(url,init)=>{
    calls.push({url:new URL(String(url)),init:init ?? {}});return Response.json(replies[calls.length-1]);
  }});
  const custom=await client.listCustomAsOperator("agent/a",principal.id,{limit:1});
  assert.deepEqual(custom,replies[0]);assert.equal(calls.length,1);
  await client.listCustomAsOperator("agent/a",principal.id,{limit:1,cursor:custom.next_cursor!});
  assert.equal(calls[1].url.searchParams.get("cursor"),"custom-next");
  assert.equal(calls[1].url.searchParams.get("principal_scope"),principal.id);
  const stages=await client.listMessageAttachmentStages(principal,"session/a","draft/a",{limit:1});
  assert.deepEqual(stages,replies[2]);assert.equal(calls.length,3);
  await client.listMessageAttachmentStages(principal,"session/a","draft/a",{limit:1,cursor:stages.next_cursor!});
  assert.equal(calls[3].url.searchParams.get("cursor"),"stage-next");
  assert.equal(calls[3].url.searchParams.get("client_message_id"),"draft/a");
  assert.equal(new Headers(calls[3].init.headers).get("x-morphz-principal"),principal.id);
  assert.equal(new Headers(calls[0].init.headers).get("x-morphz-principal"),null,"Operator scope is not a fabricated Principal");
  for(const call of calls) {assert.equal(call.init.body,undefined);assert.equal(new Headers(call.init.headers).get("authorization"),"Bearer synthetic-service");}
  await new Promise<void>(resolve=>setImmediate(resolve));assert.equal(calls.length,4);
});

test("Custom and attachment page budgets reject locally while retaining the native cursor capacity", async () => {
  let calls=0;const client=new MorphzClient({baseUrl:"https://runtime.example",fetch:async()=>{calls++;return Response.json({entries:[],has_more:false,next_cursor:null})}});
  for(const limit of [0,101,Infinity,1.5]) {
    await assert.rejects(()=>client.listCustomAsOperator("agent",undefined,{limit}));
    assert.throws(()=>client.listMessageAttachmentStages(principal,"session",undefined,{limit}));
  }
  await assert.rejects(()=>client.listCustomAsOperator("agent",undefined,{cursor:"x".repeat(8193)}));
  assert.equal(calls,0);
  await client.listCustomAsOperator("agent",undefined,{cursor:"x".repeat(3000)});assert.equal(calls,1);
});

test("Session pages retain native continuation and make exactly one authorized request per explicit demand", async () => {
  const calls: Array<{ url: URL; init: RequestInit }> = [];
  const pages = [
    { sessions: [{ id: "session-new" }], has_more: true, next_cursor: "native-next" },
    { sessions: [{ id: "session-old" }], has_more: false, next_cursor: null },
  ];
  const client = new MorphzClient({
    baseUrl: "https://runtime.example", serviceToken: "synthetic-service",
    fetch: async (url, init) => {
      calls.push({ url: new URL(String(url)), init: init ?? {} });
      return Response.json(pages[calls.length - 1]);
    },
  });
  const first = await client.listSessions(principal, { limit: 1, includeArchived: true });
  assert.deepEqual(first, pages[0]);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 1, "A continuation is not permission to prefetch it");
  assert.equal(calls[0].url.searchParams.get("limit"), "1");
  assert.equal(calls[0].url.searchParams.get("include_archived"), "true");
  const second = await client.listSessions(principal, { cursor: first.next_cursor!, limit: 1, includeArchived: true });
  assert.deepEqual(second, pages[1]);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url.searchParams.get("cursor"), first.next_cursor);
  assert.equal(calls[1].url.searchParams.get("include_archived"), "true");
  for (const call of calls) {
    assert.equal(call.url.pathname, "/api/sessions");
    assert.equal(new Headers(call.init.headers).get("x-morphz-principal"), principal.id);
    assert.equal(new Headers(call.init.headers).get("authorization"), "Bearer synthetic-service");
    assert.equal(call.init.body, undefined);
  }
});

test("Event pages preserve native backward cursors, forward gap cursors and explicit lane scope", async () => {
  const calls: URL[] = [];
  const page = { events: [{ id: "event-77", sequence: 77, topic: "chat/reply", payload: {} }], next_before_sequence: 77, latest_sequence: 77 };
  const client = new MorphzClient({ baseUrl: "https://runtime.example", fetch: async (url) => {
    calls.push(new URL(String(url))); return Response.json(page);
  } });
  assert.deepEqual(await client.sessionEvents(principal, "session/a", {
    beforeSequence: 90, limit: 2, conversationOnly: true, lane: "main",
  }), page);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].pathname, "/api/sessions/session%2Fa/events");
  assert.equal(calls[0].searchParams.get("before_sequence"), "90");
  assert.equal(calls[0].searchParams.get("conversation_only"), "true");
  assert.equal(calls[0].searchParams.get("lane"), "main");
  assert.equal(calls[0].searchParams.has("after_sequence"), false);
  await client.sessionEvents(principal, "session/a", {
    afterSequence: 0, limit: 1000, lane: "lane-a",
    rootTurnId: "root-a", attemptId: "attempt-a",
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].searchParams.get("after_sequence"), "0");
  assert.equal(calls[1].searchParams.get("lane"), "lane-a");
  assert.equal(calls[1].searchParams.get("root_turn_id"), "root-a");
  assert.equal(calls[1].searchParams.get("attempt_id"), "attempt-a");
  assert.equal(calls[1].searchParams.has("before_sequence"), false);
  await client.sessionEvents(principal, "session/a");
  assert.equal(calls[2].search, "", "Omitted options use the authoritative Runtime default");
});

test("Approval pages expose completeness and send the exact continuation only on explicit demand", async () => {
  const calls: Array<{ url: URL; init?: RequestInit }> = [];
  const page = { approvals: [], truncated: true, has_more: true, next_cursor: "approval-next" };
  const client = new MorphzClient({ baseUrl: "https://runtime.example", fetch: async (url, init) => {
    calls.push({ url: new URL(String(url)), init }); return Response.json(page);
  } });
  const first = await client.sessionPendingApprovals(principal, "session/a", { limit: 1 });
  assert.deepEqual(first, page);
  assert.equal(calls.length, 1);
  await client.sessionPendingApprovals(principal, "session/a", { cursor: first.next_cursor!, limit: 1 });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url.searchParams.get("cursor"), "approval-next");
  assert.equal(calls[1].url.searchParams.get("limit"), "1");
  assert.equal(new Headers(calls[1].init?.headers).get("x-morphz-principal"), principal.id);
  assert.equal(calls[1].init?.body, undefined);
});

test("Invalid page budgets, cursor directions and lane selectors fail without network I/O", () => {
  let calls = 0;
  const client = new MorphzClient({ baseUrl: "https://runtime.example", fetch: async () => {
    calls++; throw new Error("Invalid input must not dispatch");
  } });
  for (const limit of [0, -1, 1.5, NaN, Infinity, 201]) {
    assert.throws(() => client.listSessions(principal, { limit }), RangeError);
    assert.throws(() => client.sessionPendingApprovals(principal, "session", { limit }), RangeError);
  }
  for (const cursor of ["", "x".repeat(2049)]) {
    assert.throws(() => client.listSessions(principal, { cursor }), RangeError);
    assert.throws(() => client.sessionPendingApprovals(principal, "session", { cursor }), RangeError);
  }
  for (const options of [
    { limit: 1001 }, { limit: 0 }, { afterSequence: -1 }, { beforeSequence: 1.5 },
    { afterSequence: Number.MAX_SAFE_INTEGER + 1 }, { afterSequence: 0, beforeSequence: 1 },
    { attemptId: "attempt-without-root" }, { rootTurnId: "" },
    { lane: "" }, { lane: "x".repeat(129) },
  ]) {
    // JavaScript consumers have no compile-time union check.
    assert.throws(() => client.sessionEvents(principal, "session", options as never), RangeError);
  }
  assert.throws(() => client.listSessions(principal, true as never), TypeError);
  assert.equal(calls, 0);
});

test("A revoked Principal or failed continuation never triggers retries, operator fallback or a full-history read", async () => {
  for (const operation of ["sessions", "events", "approvals"] as const) {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const client = new MorphzClient({ baseUrl: "https://runtime.example", fetch: async (url, init) => {
      calls.push({ url: String(url), init });
      return Response.json({ error: { code: "forbidden", message: "Participation revoked" } }, { status: 403 });
    } });
    await assert.rejects(
      operation === "sessions" ? client.listSessions(principal, { cursor: "native-next" })
        : operation === "events" ? client.sessionEvents(principal, "session", { beforeSequence: 77 })
          : client.sessionPendingApprovals(principal, "session", { cursor: "native-next" }),
      (error: unknown) => error instanceof MorphzHttpError && error.status === 403 && error.code === "forbidden",
    );
    assert.equal(calls.length, 1);
    assert.equal(new Headers(calls[0].init?.headers).get("x-morphz-principal"), principal.id);
  }
});
