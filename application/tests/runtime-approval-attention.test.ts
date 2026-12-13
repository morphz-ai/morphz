import assert from "node:assert/strict";
import test from "node:test";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { platformRuntimeHostFixture } from "./platform-runtime-host-fixture.js";
import { DomainError, localAccess } from "../packages/core/src/model.js";
import { Application } from "../packages/application/src/application.js";
import { approvalFingerprint } from "../packages/application/src/execution.js";
import { IdentityCenter } from "../packages/application/src/identity.js";
import {
  RuntimeBridge,
  type RuntimeConfig,
} from "../packages/application/src/runtime.js";
import {
  createApprovalReconciliationState,
  createExecutionApprovalReader,
} from "../apps/web/src/data/execution-approval.js";

async function fixture() {
  const f = await platformRuntimeHostFixture();
  const { dialogueId } = await f.session().ensurePlatformSpaces();
  await f.session().platformMessage({
    commandId: randomUUID(),
    operation: {
      type: "record-input",
      projectId: f.projectId,
      conversationId: dialogueId,
      artifactId: null,
      artifactRevision: null,
      selection: "",
      body: "TEST original input outside the latest history page",
      targetActantId: "morphz-agent",
    },
  });
  const bridge = f.runtime as any;
  const delivery = bridge.state.deliveries[0];
  delivery.rootId = "original-root";
  const context = `mw-context-${bridge.config.namespace}`;
  bridge.state.connected = true;
  const binding = {
    id: "child",
    sessionId: delivery.sessionId,
    contextId: context,
    rootId: "scheduled-root",
    projectId: delivery.platformSource.projectId,
    conversationId: delivery.platformSource.conversationId,
    inputId: delivery.inputId,
    title: "TEST scheduled child",
    lifecycle: "open",
    phase: "runnable",
    revision: 1,
    updatedAt: "2026-10-25T06:04:21Z",
  };
  const approval = {
    status: "pending_human" as const,
    requested_at: "2026-10-25T06:04:21Z",
    request: {
      approval_id: "pending-approval",
      session_id: delivery.sessionId,
      context_id: context,
      root_turn_id: binding.rootId,
      thread_id: binding.id,
      justification: "TEST bounded directory approval",
      action: { command: "TEST only" },
      requested: { filesystem_write: ["/TEST"] },
    },
  };
  const reads: string[] = [];
  bridge.request = async (path: string, method = "GET") => {
    assert.equal(method, "GET", "attention discovery must never mutate work");
    reads.push(path);
    if (path === "/api/admin/approvals?human_only=true") return { approvals: [approval] };
    if (path === "/api/admin/approvals/pending-approval") return approval;
    if (path.includes("/execution-records?")) {
      const query = new URL(path, "http://test").searchParams;
      assert.equal(query.get("thread_id"), binding.id);
      assert.equal(query.get("limit"), "100");
      if (query.has("include_descendants")) {
        assert.equal(query.get("include_descendants"), "true");
        assert.deepEqual(JSON.parse(query.get("root_turn_ids")!), [
          delivery.rootId,
        ]);
      } else assert.equal(query.get("metadata_only"), "true");
      return {
        session_id: delivery.sessionId,
        context_id: context,
        selected_thread_id: binding.id,
        source_root_id: delivery.rootId,
        limit: 100,
        has_more_jobs: false,
        threads_truncated: false,
        jobs: [],
        threads: [
          {
            id: binding.id,
            session_id: delivery.sessionId,
            context_id: context,
            root_turn_id: binding.rootId,
            parent_thread_id: "parent",
            generation: 1,
            revision: 1,
            lifecycle: binding.lifecycle,
            control_state: "active",
            phase: binding.phase,
            created_at: binding.updatedAt,
            updated_at: binding.updatedAt,
            intent: binding.title,
          },
        ],
      };
    }
    if (path.includes("/timeline?"))
      return {
        entries: [],
        has_more: false,
        next_before: null,
        text_only:
          new URL(path, "http://localhost").searchParams.get("text_only") ===
          "true",
      };
    throw new Error(`Unexpected non-bounded read: ${path}`);
  };
  return { f, bridge, delivery, binding, approval, reads, dialogueId };
}

test("automatic review stays out of human attention and incurs no ownership reads until escalation", async () => {
  const x = await fixture();
  try {
    const request = x.bridge.request;
    x.bridge.request = async (path: string) => {
      assert.equal(path, "/api/admin/approvals?human_only=true");
      return { approvals: [{ ...x.approval, status: "pending_auto" }] };
    };
    await x.bridge.refreshAttention();
    assert.equal(x.bridge.attention.available, true);
    assert.equal(x.bridge.attention.approvals.length, 0);
    x.bridge.request = request;
    await x.bridge.refreshAttention();
    assert.deepEqual(x.bridge.attention.approvals.map((x: any) => x.approval.status), ["pending_human"]);
  } finally {
    await x.f.close();
  }
});

test("scheduled child approval is visible in navigation even when its original input is not on screen", async () => {
  const x = await fixture();
  try {
    x.bridge.state.threadBindings[x.binding.id] = x.binding;
    await x.bridge.refreshAttention();
    const attention = x.f.runtime.platformNavigationSnapshot(localAccess, [
      x.f.projectId,
    ]).runtime.attention!;
    assert.equal(attention.available, true);
    assert.equal(attention.approvals.length, 1);
    assert.deepEqual(attention.approvals[0]!.scope, {
      projectId: x.f.projectId,
      conversationId: x.dialogueId,
      artifactId: null,
      inputId: x.delivery.inputId,
      threadId: "child",
    });
    assert.equal(
      attention.approvals[0]!.approval.fingerprint,
      approvalFingerprint(x.approval),
    );
    assert.deepEqual(x.reads, ["/api/admin/approvals?human_only=true"]);
    assert.equal(
      x.f.runtime.platformNavigationSnapshot(localAccess, ["unrelated"]).runtime
        .attention!.approvals.length,
      0,
    );
    assert.equal(
      x.f.runtime.platformNavigationSnapshot(
        { principalId: "other-human", actantId: "other-actant" },
        [x.f.projectId],
      ).runtime.attention!.approvals.length,
      0,
    );
  } finally {
    await x.f.close();
  }
});

test("an approval outside the bounded activity inventory gets one exact metadata proof, never a history scan", async () => {
  const x = await fixture();
  try {
    await x.bridge.refreshAttention();
    assert.equal(x.bridge.attention.approvals.length, 1);
    assert.equal(x.reads.length, 2);
    await x.bridge.refreshAttention();
    assert.equal(x.bridge.attention.approvals.length, 1);
    assert.equal(
      x.reads.filter((path) => path.includes("execution-records")).length,
      1,
    );
  } finally {
    await x.f.close();
  }
});

test("mismatched current Thread identity never becomes an actionable approval or a confirmed empty inbox", async () => {
  const x = await fixture();
  try {
    x.binding.rootId = "different-root";
    await x.bridge.refreshAttention();
    assert.equal(x.bridge.attention.approvals.length, 0);
    assert.equal(x.bridge.attention.available, false);
  } finally {
    await x.f.close();
  }
});

test("reading a newest or older history page does not erase an authorized pending approval", async () => {
  const x = await fixture();
  try {
    x.bridge.state.threadBindings[x.binding.id] = x.binding;
    await x.bridge.refreshAttention();
    for (const page of [
      { limit: 2 },
      {
        limit: 2,
        before: { createdAt: "2026-10-26T00:00:00Z", id: "newer-input" },
      },
    ]) {
      const history = await x.f.runtime.platformConversationHistory(
        { projectId: x.f.projectId, conversationId: x.dialogueId },
        localAccess,
        page,
      );
      assert.equal(
        history.inputs.length,
        0,
        "accepted old input is outside this page",
      );
      assert.equal(history.runtime.attention!.approvals.length, 1);
      assert.equal(
        history.runtime.attention!.approvals[0]!.scope.inputId,
        x.delivery.inputId,
      );
    }
    assert.equal(
      x.reads.filter((path) => path.includes("/timeline?")).length,
      2,
    );
  } finally {
    await x.f.close();
  }
});

test("a failed approval read retains the last exact request, disclosed as unavailable", async () => {
  const x = await fixture();
  try {
    x.bridge.state.threadBindings[x.binding.id] = x.binding;
    await x.bridge.refreshAttention();
    x.bridge.request = async () => {
      throw new Error("TEST transport unavailable");
    };
    await x.bridge.refreshAttention();
    const attention = x.f.runtime.platformNavigationSnapshot(localAccess, [
      x.f.projectId,
    ]).runtime.attention!;
    assert.equal(attention.available, false);
    assert.equal(attention.approvals.length, 1);
    assert.equal(
      attention.approvals[0]!.approval.fingerprint,
      approvalFingerprint(x.approval),
    );
  } finally {
    await x.f.close();
  }
});

test("an endpoint/identity change during the exact proof cannot publish the old request or source binding", async () => {
  const x = await fixture();
  try {
    const read = x.bridge.request;
    x.bridge.request = async (path: string, method?: string) => {
      const value = await read(path, method);
      if (path.includes("execution-records"))
        x.bridge.config = {
          ...x.bridge.config,
          namespace: "different-identity",
        };
      return value;
    };
    await x.bridge.refreshAttention();
    assert.equal(x.bridge.attention.available, false);
    assert.equal(x.bridge.attention.approvals.length, 0);
    assert.equal(x.bridge.state.threadBindings[x.binding.id], undefined);
  } finally {
    await x.f.close();
  }
});

test("a discovered child approval still uses the original Human command, fresh owner proof and exact fingerprint", async () => {
  const x = await fixture();
  try {
    await x.bridge.refreshAttention();
    const entry = x.bridge.attention.approvals[0];
    const read = x.bridge.request;
    const writes: unknown[] = [];
    x.bridge.request = async (
      path: string,
      method?: string,
      body?: unknown,
    ) => {
      if (method === "POST") {
        assert.equal(path, "/api/admin/approvals/pending-approval");
        writes.push(body);
        return { accepted: true };
      }
      return read(path, method);
    };
    await x.f.session().executionControl({
      scope: entry.scope,
      action: {
        type: "allow-once",
        approvalId: x.approval.request.approval_id,
        fingerprint: entry.approval.fingerprint,
      },
    });
    assert.equal(writes.length, 1);
    assert.equal((writes[0] as { decision: string }).decision, "allow_once");
    await assert.rejects(
      x.f.session().executionControl({
        scope: entry.scope,
        action: {
          type: "allow-once",
          approvalId: x.approval.request.approval_id,
          fingerprint: "stale-fingerprint",
        },
      }),
    );
    assert.equal(writes.length, 1);
  } finally {
    await x.f.close();
  }
});

test("pending approvals read exactly one explicit continuation and never expose its operator cursor", async () => {
  const x = await fixture();
  try {
    x.bridge.state.threadBindings[x.binding.id] = x.binding;
    const first = x.approval;
    const second = {
      ...first,
      request: { ...first.request, approval_id: "second-pending" },
    };
    const paths: string[] = [];
    x.bridge.request = async (path: string) => {
      paths.push(path);
      if (path === "/api/admin/approvals?human_only=true")
        return {
          approvals: [first],
          has_more: true,
          next_cursor: "opaque-operator-cursor",
        };
      const query = new URL(path, "http://test").searchParams;
      assert.equal(query.get("cursor"), "opaque-operator-cursor");
      assert.equal(query.get("human_only"), "true");
      assert.equal(query.get("limit"), "50");
      return { approvals: [second], has_more: false, next_cursor: null };
    };
    await x.bridge.refreshAttention();
    assert.equal(paths.length, 1, "head must not drain continuation");
    const before = x.f.runtime.platformNavigationSnapshot(localAccess, [
      x.f.projectId,
    ]).runtime.attention!;
    assert.equal(before.hasMore, true);
    assert.equal(before.approvals.length, 1);
    assert.ok(!JSON.stringify(before).includes("opaque-operator-cursor"));
    await x.f.runtime.loadMorePlatformApprovals();
    assert.equal(paths.length, 2);
    assert.equal(x.bridge.attention.approvals.length, 2);
    assert.equal(x.bridge.attention.hasMore, false);
    await x.f.runtime.loadMorePlatformApprovals();
    assert.equal(paths.length, 2, "exhausted inventory performs no read");
  } finally {
    await x.f.close();
  }
});

test("a failed continuation retains requests and the same cursor for explicit retry", async () => {
  const x = await fixture();
  try {
    x.bridge.state.threadBindings[x.binding.id] = x.binding;
    let fail = true;
    const cursors: string[] = [];
    x.bridge.request = async (path: string) => {
      if (path === "/api/admin/approvals?human_only=true")
        return {
          approvals: [x.approval],
          has_more: true,
          next_cursor: "same-cursor",
        };
      cursors.push(new URL(path, "http://test").searchParams.get("cursor")!);
      if (fail) throw new Error("test transport failure");
      return { approvals: [], has_more: false, next_cursor: null };
    };
    await x.bridge.refreshAttention();
    await x.f.runtime.loadMorePlatformApprovals();
    assert.equal(x.bridge.attention.available, false);
    assert.equal(x.bridge.attention.approvals.length, 1);
    assert.equal(x.bridge.attention.hasMore, true);
    fail = false;
    await x.f.runtime.loadMorePlatformApprovals();
    assert.deepEqual(cursors, ["same-cursor", "same-cursor"]);
    assert.equal(x.bridge.attention.available, true);
    assert.equal(x.bridge.attention.approvals.length, 1);
  } finally {
    await x.f.close();
  }
});

test("a committed invalidation received during continuation is retained and reads a fresh head afterwards", async () => {
  const x = await fixture();
  try {
    x.bridge.state.threadBindings[x.binding.id] = x.binding;
    let resolve!: () => void, entered!: () => void;
    const gate = new Promise<void>((done) => {
      resolve = done;
    });
    const started = new Promise<void>((done) => {
      entered = done;
    });
    let heads = 0;
    const latest = {
      ...x.approval,
      request: {
        ...x.approval.request,
        justification: "Updated native request",
      },
    };
    x.bridge.request = async (path: string) => {
      if (path === "/api/admin/approvals?human_only=true") {
        heads++;
        return {
          approvals: [heads > 1 ? latest : x.approval],
          has_more: true,
          next_cursor: "cursor",
        };
      }
      entered();
      await gate;
      return { approvals: [], has_more: false, next_cursor: null };
    };
    await x.bridge.refreshAttention();
    const more = x.f.runtime.loadMorePlatformApprovals();
    await started;
    const invalidated = x.bridge.refreshAttention();
    resolve();
    await Promise.all([more, invalidated]);
    assert.equal(heads, 2);
    assert.equal(
      x.bridge.attention.approvals[0].approval.request.justification,
      "Updated native request",
    );
    assert.equal(x.bridge.attention.hasMore, true);
  } finally {
    await x.f.close();
  }
});

test("executionApproval point-reads page-2 approvals, enforces ownership, and reconciles resolved host attention", async () => {
  const namespace = randomUUID();
  const context = `mw-context-${namespace}`;
  let sessionId = "";
  let inputRootId = "";
  const childRootId = "point-read-child-root";
  const threadId = "point-read-thread";
  let pendingStatus: 200 | 404 | 500 = 200;
  let automatic = false;
  const requests: string[] = [];

  const approvalFor = (
    id: string,
    overrides: Partial<{
      session_id: string;
      thread_id: string;
      root_turn_id: string;
    }> = {},
  ) => ({
    status: "pending_human" as const,
    requested_at: "2026-10-25T06:04:21Z",
    request: {
      approval_id: id,
      session_id: overrides.session_id ?? sessionId,
      context_id: context,
      root_turn_id: overrides.root_turn_id ?? childRootId,
      thread_id: overrides.thread_id ?? threadId,
      justification: `TEST ${id}`,
      action: { command: `TEST ${id}` },
      requested: { filesystem_write: ["/TEST"] },
    },
  });

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathAndQuery = `${url.pathname}${url.search}`;
    requests.push(pathAndQuery);
    res.setHeader("Content-Type", "application/json");
    if (url.pathname === "/api/admin/status") {
      res.end(JSON.stringify({ model: "isolated-model" }));
      return;
    }
    if (url.pathname === "/api/admin/inference") {
      res.end(JSON.stringify({ model: "isolated-model", models: ["isolated-model"] }));
      return;
    }
    if (url.pathname === "/api/admin/approvals") {
      const fillers = Array.from({ length: 49 }, (_, i) =>
        approvalFor(`page1-filler-${i}`),
      );
      res.end(
        JSON.stringify({
          approvals: [approvalFor("pending-approval"), ...fillers],
          has_more: true,
          next_cursor: "cursor-page-2",
        }),
      );
      return;
    }
    if (url.pathname === "/api/admin/approvals/page2-approval") {
      res.end(JSON.stringify(approvalFor("page2-approval")));
      return;
    }
    if (url.pathname === "/api/admin/approvals/root-approval") {
      res.end(
        JSON.stringify(
          approvalFor("root-approval", {
            root_turn_id: inputRootId,
            thread_id: "root-thread",
          }),
        ),
      );
      return;
    }
    if (url.pathname === "/api/admin/approvals/pending-approval") {
      if (pendingStatus === 404) {
        res.writeHead(404);
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      if (pendingStatus === 500) {
        res.writeHead(500);
        res.end(JSON.stringify({ error: "server error" }));
        return;
      }
      res.end(JSON.stringify({
        ...approvalFor("pending-approval"),
        ...(automatic ? { status: "pending_auto" } : {}),
      }));
      return;
    }
    if (url.pathname === "/api/admin/approvals/foreign-thread-approval") {
      res.end(
        JSON.stringify(
          approvalFor("foreign-thread-approval", { thread_id: "other-thread" }),
        ),
      );
      return;
    }
    if (url.pathname === "/api/admin/approvals/foreign-session-approval") {
      res.end(
        JSON.stringify(
          approvalFor("foreign-session-approval", { session_id: "other-session" }),
        ),
      );
      return;
    }
    if (url.pathname.includes("/execution-records")) {
      res.end(
        JSON.stringify({
          session_id: sessionId,
          context_id: context,
          selected_thread_id: threadId,
          source_root_id: inputRootId,
          limit: 100,
          has_more_jobs: false,
          threads_truncated: false,
          jobs: [],
          threads: [
            {
              id: threadId,
              session_id: sessionId,
              context_id: context,
              root_turn_id: childRootId,
              initiating_principal_id: localAccess.principalId,
              parent_thread_id: null,
              generation: 1,
              revision: 1,
              lifecycle: "open",
              control_state: "active",
              phase: "waiting",
              created_at: "2026-10-25T06:04:21Z",
              updated_at: "2026-10-25T06:04:21Z",
              intent: "TEST",
            },
          ],
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  const f = await platformRuntimeHostFixture(
    {
      url: `http://127.0.0.1:${address.port}`,
      token: "test-token",
      namespace,
    },
    { paused: true },
  );
  try {
    const { dialogueId } = await f.session().ensurePlatformSpaces();
    await f.session().platformMessage({
      commandId: randomUUID(),
      operation: {
        type: "record-input",
        projectId: f.projectId,
        conversationId: dialogueId,
        artifactId: null,
        artifactRevision: null,
        selection: "",
        body: "TEST point-read input",
        targetActantId: "morphz-agent",
      },
    });
    const bridge = f.runtime as any;
    const delivery = bridge.state.deliveries[0];
    sessionId = delivery.sessionId;
    delivery.rootId = "point-read-root";
    inputRootId = delivery.rootId;
    bridge.state.connected = true;
    await bridge.refreshAttention();

    const pendingEntry = bridge.attention.approvals.find(
      (entry: any) => entry.approval.request.approval_id === "pending-approval",
    );
    assert.ok(pendingEntry, "pending-approval seeded in cached attention");
    const scope = pendingEntry.scope;

    requests.length = 0;
    const directRoot = await f.session().executionApproval({
      scope: {
        projectId: f.projectId,
        conversationId: dialogueId,
        artifactId: null,
        inputId: delivery.inputId,
      },
      approvalId: "root-approval",
    });
    assert.equal(directRoot.status, "pending");
    assert.deepEqual(requests, ["/api/admin/approvals/root-approval"]);

    requests.length = 0;
    const page2 = await f.session().executionApproval({
      scope,
      approvalId: "page2-approval",
    });
    assert.equal(page2.status, "pending");
    assert.equal(page2.approval.request.approval_id, "page2-approval");
    assert.equal(
      requests.some((r) => r.startsWith("/api/admin/approvals?")),
      false,
      "point read must not list /api/admin/approvals",
    );
    assert.equal(requests.length, 2);
    assert.equal(requests[0], "/api/admin/approvals/page2-approval");
    const execRecordUrl = new URL(requests[1]!, "http://127.0.0.1");
    assert.ok(execRecordUrl.pathname.endsWith("/execution-records"));
    assert.equal(execRecordUrl.searchParams.get("thread_id"), threadId);
    assert.equal(execRecordUrl.searchParams.get("metadata_only"), "true");
    assert.equal(execRecordUrl.searchParams.get("include_descendants"), null);

    await assert.rejects(
      f.session().executionApproval({ scope, approvalId: "foreign-thread-approval" }),
      /审批不属于选中的执行/,
    );
    await assert.rejects(
      f.session().executionApproval({ scope, approvalId: "foreign-session-approval" }),
      /审批不属于当前工作对话/,
    );

    pendingStatus = 500;
    await assert.rejects(
      f.session().executionApproval({ scope, approvalId: "pending-approval" }),
    );
    assert.ok(
      bridge.attention.approvals.some(
        (entry: any) => entry.approval.request.approval_id === "pending-approval",
      ),
      "transient error must not delete cached approval",
    );

    pendingStatus = 200;
    automatic = true;
    requests.length = 0;
    assert.deepEqual(
      await f.session().executionApproval({ scope, approvalId: "pending-approval" }),
      { status: "resolved", approval: null },
    );
    assert.deepEqual(requests, ["/api/admin/approvals/pending-approval"]);
    assert.equal(
      bridge.attention.approvals.some(
        (entry: any) => entry.approval.request.approval_id === "pending-approval",
      ),
      false,
    );
    automatic = false;
    await bridge.refreshAttention();
    assert.equal(
      (await f.session().executionApproval({ scope, approvalId: "pending-approval" })).status,
      "pending",
      "a later human escalation with the same id must remain actionable",
    );
    pendingStatus = 404;
    requests.length = 0;
    const resolved = await f.session().executionApproval({
      scope,
      approvalId: "pending-approval",
    });
    assert.deepEqual(resolved, { status: "resolved", approval: null });
    assert.deepEqual(requests, ["/api/admin/approvals/pending-approval"]);
    assert.equal(
      bridge.attention.approvals.some(
        (entry: any) => entry.approval.request.approval_id === "pending-approval",
      ),
      false,
      "404 must clear resolved approval from host attention cache",
    );
    const nav = f.runtime.platformNavigationSnapshot(localAccess, [
      f.projectId,
    ]);
    assert.equal(
      nav.runtime.attention?.approvals.some(
        (entry) => entry.approval.request.approval_id === "pending-approval",
      ),
      false,
    );
  } finally {
    await f.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("late in-flight /api/admin/approvals list does not resurrect resolved or revert updated point-read approvals", async () => {
  const namespace = randomUUID();
  const context = `mw-context-${namespace}`;
  let sessionId = "";
  let inputRootId = "";
  const threadId = "race-thread";
  let holdList = false;
  let listEntered!: () => void;
  const listInFlight = new Promise<void>((resolve) => {
    listEntered = resolve;
  });
  let releaseList!: () => void;
  const listGate = new Promise<void>((resolve) => {
    releaseList = resolve;
  });

  const makeApproval = (id: string, justification: string) => ({
    status: "pending_human" as const,
    requested_at: "2026-10-25T06:04:21Z",
    request: {
      approval_id: id,
      session_id: sessionId,
      context_id: context,
      root_turn_id: inputRootId,
      thread_id: threadId,
      justification,
      action: { command: `TEST ${id}` },
      requested: { filesystem_write: ["/TEST"] },
    },
  });

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    res.setHeader("Content-Type", "application/json");
    if (url.pathname === "/api/admin/status") {
      res.end(JSON.stringify({ model: "isolated-model" }));
      return;
    }
    if (url.pathname === "/api/admin/inference") {
      res.end(JSON.stringify({ model: "isolated-model", models: ["isolated-model"] }));
      return;
    }
    if (url.pathname === "/api/admin/approvals") {
      if (holdList) {
        listEntered();
        await listGate;
      }
      res.end(
        JSON.stringify({
          approvals: [
            makeApproval("pending-approval", "stale pending"),
            makeApproval("second-approval", "stale second justification"),
          ],
          has_more: false,
          next_cursor: null,
        }),
      );
      return;
    }
    if (url.pathname === "/api/admin/approvals/pending-approval") {
      res.writeHead(404);
      res.end(JSON.stringify({ error: "not found" }));
      return;
    }
    if (url.pathname === "/api/admin/approvals/second-approval") {
      res.end(
        JSON.stringify(
          makeApproval("second-approval", "updated second justification"),
        ),
      );
      return;
    }
    res.writeHead(404);
    res.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  const f = await platformRuntimeHostFixture(
    {
      url: `http://127.0.0.1:${address.port}`,
      token: "test-token",
      namespace,
    },
    { paused: true },
  );
  try {
    const { dialogueId } = await f.session().ensurePlatformSpaces();
    await f.session().platformMessage({
      commandId: randomUUID(),
      operation: {
        type: "record-input",
        projectId: f.projectId,
        conversationId: dialogueId,
        artifactId: null,
        artifactRevision: null,
        selection: "",
        body: "TEST race input",
        targetActantId: "morphz-agent",
      },
    });
    const bridge = f.runtime as any;
    const delivery = bridge.state.deliveries[0];
    sessionId = delivery.sessionId;
    delivery.rootId = "race-root";
    inputRootId = delivery.rootId;
    bridge.state.connected = true;
    await bridge.refreshAttention();
    assert.equal(bridge.attention.approvals.length, 2);

    const scope = {
      projectId: f.projectId,
      conversationId: dialogueId,
      artifactId: null,
      inputId: delivery.inputId,
    };

    holdList = true;
    const staleRefresh = bridge.refreshAttention();
    await listInFlight;

    const resolved = await f.session().executionApproval({
      scope,
      approvalId: "pending-approval",
    });
    assert.deepEqual(resolved, { status: "resolved", approval: null });

    const updated = await f.session().executionApproval({
      scope,
      approvalId: "second-approval",
    });
    assert.equal(updated.status, "pending");
    assert.equal(
      updated.approval.request.justification,
      "updated second justification",
    );

    releaseList();
    await staleRefresh;

    const remaining = bridge.attention.approvals;
    assert.deepEqual(
      remaining.map((entry: any) => entry.approval.request.approval_id),
      ["second-approval"],
    );
    assert.equal(
      remaining[0].approval.request.justification,
      "updated second justification",
    );
    const navApprovals =
      f.runtime.platformNavigationSnapshot(localAccess, [f.projectId]).runtime
        .attention?.approvals ?? [];
    assert.deepEqual(
      navApprovals.map((entry) => entry.approval.request.approval_id),
      ["second-approval"],
    );
    assert.equal(
      navApprovals[0]?.approval.request.justification,
      "updated second justification",
    );
  } finally {
    await f.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("executionApproval rechecks Platform read permission after Runtime read completes", async () => {
  const namespace = randomUUID();
  const context = `mw-context-${namespace}`;
  let sessionId = "";
  let inputRootId = "";
  let holdRead = false;
  let readEntered!: () => void;
  const readInFlight = new Promise<void>((resolve) => {
    readEntered = resolve;
  });
  let releaseRead!: () => void;
  const readGate = new Promise<void>((resolve) => {
    releaseRead = resolve;
  });

  const makeApproval = (id: string) => ({
    status: "pending_human" as const,
    requested_at: "2026-10-25T06:04:21Z",
    request: {
      approval_id: id,
      session_id: sessionId,
      context_id: context,
      root_turn_id: inputRootId,
      thread_id: "recheck-perm-thread",
      justification: `TEST ${id}`,
      action: { command: `TEST ${id}` },
      requested: { filesystem_write: ["/TEST"] },
    },
  });

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    res.setHeader("Content-Type", "application/json");
    if (url.pathname === "/api/admin/status") {
      res.end(JSON.stringify({ model: "isolated-model" }));
      return;
    }
    if (url.pathname === "/api/admin/inference") {
      res.end(JSON.stringify({ model: "isolated-model", models: ["isolated-model"] }));
      return;
    }
    if (url.pathname === "/api/admin/approvals") {
      res.end(
        JSON.stringify({
          approvals: [makeApproval("pending-approval")],
          has_more: false,
          next_cursor: null,
        }),
      );
      return;
    }
    if (url.pathname === "/api/admin/approvals/pending-approval") {
      if (holdRead) {
        readEntered();
        await readGate;
      }
      res.writeHead(404);
      res.end(JSON.stringify({ error: "not found" }));
      return;
    }
    res.writeHead(404);
    res.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  const f = await platformRuntimeHostFixture(
    {
      url: `http://127.0.0.1:${address.port}`,
      token: "test-token",
      namespace,
    },
    { paused: true },
  );
  try {
    const { dialogueId } = await f.session().ensurePlatformSpaces();
    await f.session().platformMessage({
      commandId: randomUUID(),
      operation: {
        type: "record-input",
        projectId: f.projectId,
        conversationId: dialogueId,
        artifactId: null,
        artifactRevision: null,
        selection: "",
        body: "TEST permission revoke input",
        targetActantId: "morphz-agent",
      },
    });
    const bridge = f.runtime as any;
    const delivery = bridge.state.deliveries[0];
    sessionId = delivery.sessionId;
    delivery.rootId = "recheck-perm-root";
    inputRootId = delivery.rootId;
    bridge.state.connected = true;
    await bridge.refreshAttention();
    assert.equal(bridge.attention.approvals.length, 1);

    const scope = {
      projectId: f.projectId,
      conversationId: dialogueId,
      artifactId: null,
      inputId: delivery.inputId,
    };

    holdRead = true;
    const pendingCheck = f.session().executionApproval({
      scope,
      approvalId: "pending-approval",
    });
    await readInFlight;
    bridge.authorizePlatformRead = async () => {
      throw new DomainError("forbidden", "无权读取");
    };
    releaseRead();
    await assert.rejects(pendingCheck, /无权读取/);
    assert.equal(
      bridge.attention.approvals.length,
      1,
      "revoked read permission must not mutate cached host attention",
    );
  } finally {
    await f.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("out-of-order point reads and 500-entry eviction never resurrect a resolved approval while a list read is in flight", async () => {
  const namespace = randomUUID();
  const context = `mw-context-${namespace}`;
  let sessionId = "";
  let inputRootId = "";
  const threadId = "ooo-thread";

  let holdList = false;
  let listEntered!: () => void;
  const listInFlight = new Promise<void>((resolve) => {
    listEntered = resolve;
  });
  let releaseList!: () => void;
  const listGate = new Promise<void>((resolve) => {
    releaseList = resolve;
  });

  let targetCall = 0;
  let staleReadEntered!: () => void;
  const staleReadInFlight = new Promise<void>((resolve) => {
    staleReadEntered = resolve;
  });
  let releaseStaleRead!: () => void;
  const staleReadGate = new Promise<void>((resolve) => {
    releaseStaleRead = resolve;
  });

  let pendingCall = 0;
  let stalePendingEntered!: () => void;
  const stalePendingInFlight = new Promise<void>((resolve) => {
    stalePendingEntered = resolve;
  });
  let releaseStalePending!: () => void;
  const stalePendingGate = new Promise<void>((resolve) => {
    releaseStalePending = resolve;
  });

  const makeApproval = (id: string, justification = `TEST ${id}`) => ({
    status: "pending_human" as const,
    requested_at: "2026-10-25T06:04:21Z",
    request: {
      approval_id: id,
      session_id: sessionId,
      context_id: context,
      root_turn_id: inputRootId,
      thread_id: threadId,
      justification,
      action: { command: `TEST ${id}` },
      requested: { filesystem_write: ["/TEST"] },
    },
  });

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    res.setHeader("Content-Type", "application/json");
    if (url.pathname === "/api/admin/status") {
      res.end(JSON.stringify({ model: "isolated-model" }));
      return;
    }
    if (url.pathname === "/api/admin/inference") {
      res.end(
        JSON.stringify({ model: "isolated-model", models: ["isolated-model"] }),
      );
      return;
    }
    if (url.pathname === "/api/admin/approvals") {
      if (holdList) {
        listEntered();
        await listGate;
      }
      res.end(
        JSON.stringify({
          approvals: [
            makeApproval("target-approval", "stale list pending"),
            makeApproval("updated-approval", "initial list justification"),
          ],
          has_more: false,
          next_cursor: null,
        }),
      );
      return;
    }
    if (url.pathname === "/api/admin/approvals/target-approval") {
      targetCall++;
      if (targetCall === 1) {
        staleReadEntered();
        await staleReadGate;
        res.end(JSON.stringify(makeApproval("target-approval", "late stale pending")));
        return;
      }
      res.writeHead(404);
      res.end(JSON.stringify({ error: "not found" }));
      return;
    }
    if (url.pathname === "/api/admin/approvals/updated-approval") {
      pendingCall++;
      if (pendingCall === 1) {
        stalePendingEntered();
        await stalePendingGate;
        res.end(
          JSON.stringify(
            makeApproval("updated-approval", "older stale justification"),
          ),
        );
        return;
      }
      res.end(
        JSON.stringify(
          makeApproval("updated-approval", "newer authoritative justification"),
        ),
      );
      return;
    }
    const fillerMatch = /^\/api\/admin\/approvals\/evict-filler-(\d+)$/.exec(
      url.pathname,
    );
    if (fillerMatch) {
      const idx = Number(fillerMatch[1]);
      if (idx % 2 === 0) {
        res.writeHead(404);
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      res.end(
        JSON.stringify(
          makeApproval(`evict-filler-${idx}`, `filler ${idx}`),
        ),
      );
      return;
    }
    res.writeHead(404);
    res.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  const f = await platformRuntimeHostFixture(
    {
      url: `http://127.0.0.1:${address.port}`,
      token: "test-token",
      namespace,
    },
    { paused: true },
  );
  try {
    const { dialogueId } = await f.session().ensurePlatformSpaces();
    await f.session().platformMessage({
      commandId: randomUUID(),
      operation: {
        type: "record-input",
        projectId: f.projectId,
        conversationId: dialogueId,
        artifactId: null,
        artifactRevision: null,
        selection: "",
        body: "TEST ooo and eviction input",
        targetActantId: "morphz-agent",
      },
    });
    const bridge = f.runtime as any;
    const delivery = bridge.state.deliveries[0];
    sessionId = delivery.sessionId;
    delivery.rootId = "ooo-root";
    inputRootId = delivery.rootId;
    bridge.state.connected = true;
    await bridge.refreshAttention();
    assert.equal(bridge.attention.approvals.length, 2);

    const scope = {
      projectId: f.projectId,
      conversationId: dialogueId,
      artifactId: null,
      inputId: delivery.inputId,
    };

    // Start in-flight /api/admin/approvals list refresh that will arrive last.
    holdList = true;
    const inFlightList = bridge.refreshAttention();
    await listInFlight;

    // 1. Out-of-order two point reads on target-approval: R1 hangs with pending, R2 returns 404 first.
    const r1 = f.session().executionApproval({ scope, approvalId: "target-approval" });
    await staleReadInFlight;
    const r2 = await f.session().executionApproval({
      scope,
      approvalId: "target-approval",
    });
    assert.deepEqual(r2, { status: "resolved", approval: null });

    // 2. While list and R1 are still in flight, reconcile >500 other approvals to exercise eviction pressure.
    for (let i = 0; i < 550; i++) {
      await f.session().executionApproval({
        scope,
        approvalId: `evict-filler-${i}`,
      });
    }
    assert.ok(
      bridge.attentionReconciliations.has("target-approval"),
      "resolved reconciliation must stay pinned while list read or overlapping point read is in flight",
    );

    // 3. Two pending point reads completing out of order on updated-approval.
    const p1 = f.session().executionApproval({
      scope,
      approvalId: "updated-approval",
    });
    await stalePendingInFlight;
    const p2 = await f.session().executionApproval({
      scope,
      approvalId: "updated-approval",
    });
    assert.equal(p2.status, "pending");
    assert.equal(
      p2.approval.request.justification,
      "newer authoritative justification",
    );

    // Release delayed stale point reads R1 and P1.
    releaseStaleRead();
    releaseStalePending();
    const [r1Result, p1Result] = await Promise.all([r1, p1]);
    assert.deepEqual(r1Result, { status: "resolved", approval: null });
    assert.equal(p1Result.status, "pending");
    assert.equal(
      p1Result.approval.request.justification,
      "newer authoritative justification",
    );

    // Release late in-flight list read.
    releaseList();
    await inFlightList;

    const finalIds = bridge.attention.approvals.map(
      (entry: any) => entry.approval.request.approval_id,
    );
    assert.deepEqual(finalIds, ["updated-approval"]);
    assert.equal(
      bridge.attention.approvals[0].approval.request.justification,
      "newer authoritative justification",
    );
    const navApprovals =
      f.runtime.platformNavigationSnapshot(localAccess, [f.projectId]).runtime
        .attention?.approvals ?? [];
    assert.deepEqual(
      navApprovals.map((entry) => entry.approval.request.approval_id),
      ["updated-approval"],
    );
    assert.ok(
      bridge.attentionReconciliations.size <= 500,
      `post-refresh reconciliation cache must remain bounded (${bridge.attentionReconciliations.size})`,
    );
  } finally {
    await f.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("executionApproval locates target delivery via O(1) index without scanning 1,000 historical deliveries", async () => {
  const namespace = randomUUID();
  const context = `mw-context-${namespace}`;
  let sessionId = "";
  let targetRootId = "";
  const childRootId = "indexed-child-root";
  const childThreadId = "indexed-child-thread";
  let resolveTargetApproval = false;

  const makeApproval = (id: string, opts: { rootId: string; threadId: string }) => ({
    status: "pending_human" as const,
    requested_at: "2026-10-25T06:04:21Z",
    request: {
      approval_id: id,
      session_id: sessionId,
      context_id: context,
      root_turn_id: opts.rootId,
      thread_id: opts.threadId,
      justification: `TEST ${id}`,
      action: { command: `TEST ${id}` },
      requested: { filesystem_write: ["/TEST"] },
    },
  });

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    res.setHeader("Content-Type", "application/json");
    if (url.pathname === "/api/admin/status") {
      res.end(JSON.stringify({ model: "isolated-model" }));
      return;
    }
    if (url.pathname === "/api/admin/inference") {
      res.end(
        JSON.stringify({ model: "isolated-model", models: ["isolated-model"] }),
      );
      return;
    }
    if (url.pathname === "/api/admin/approvals/root-indexed-approval") {
      if (resolveTargetApproval) {
        res.writeHead(404);
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      res.end(
        JSON.stringify(
          makeApproval("root-indexed-approval", {
            rootId: targetRootId,
            threadId: "root-thread",
          }),
        ),
      );
      return;
    }
    if (url.pathname === "/api/admin/approvals/child-indexed-approval") {
      res.end(
        JSON.stringify(
          makeApproval("child-indexed-approval", {
            rootId: childRootId,
            threadId: childThreadId,
          }),
        ),
      );
      return;
    }
    if (url.pathname.includes("/execution-records")) {
      res.end(
        JSON.stringify({
          session_id: sessionId,
          context_id: context,
          selected_thread_id: childThreadId,
          source_root_id: targetRootId,
          limit: 100,
          has_more_jobs: false,
          threads_truncated: false,
          jobs: [],
          threads: [
            {
              id: childThreadId,
              session_id: sessionId,
              context_id: context,
              root_turn_id: childRootId,
              initiating_principal_id: localAccess.principalId,
              parent_thread_id: null,
              generation: 1,
              revision: 1,
              lifecycle: "open",
              control_state: "active",
              phase: "waiting",
              created_at: "2026-10-25T06:04:21Z",
              updated_at: "2026-10-25T06:04:21Z",
              intent: "TEST",
            },
          ],
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  const f = await platformRuntimeHostFixture(
    {
      url: `http://127.0.0.1:${address.port}`,
      token: "test-token",
      namespace,
    },
    { paused: true },
  );
  try {
    const { dialogueId } = await f.session().ensurePlatformSpaces();
    await f.session().platformMessage({
      commandId: randomUUID(),
      operation: {
        type: "record-input",
        projectId: f.projectId,
        conversationId: dialogueId,
        artifactId: null,
        artifactRevision: null,
        selection: "",
        body: "TEST target delivery",
        targetActantId: "morphz-agent",
      },
    });
    const bridge = f.runtime as any;
    const targetDelivery = bridge.state.deliveries[0];
    sessionId = targetDelivery.sessionId;
    targetDelivery.rootId = "indexed-target-root";
    targetRootId = targetDelivery.rootId;

    // Seed 1,000 historical deliveries in the same session & conversation.
    for (let i = 0; i < 1000; i++) {
      bridge.state.deliveries.push({
        ...structuredClone(targetDelivery),
        inputId: `historical-input-${i}`,
        rootId: `historical-root-${i}`,
      });
    }
    assert.equal(bridge.state.deliveries.length, 1001);

    bridge.state.threadBindings[childThreadId] = {
      id: childThreadId,
      sessionId,
      contextId: context,
      rootId: childRootId,
      projectId: f.projectId,
      conversationId: dialogueId,
      inputId: targetDelivery.inputId,
      title: "TEST indexed child",
      lifecycle: "open",
      phase: "waiting",
      revision: 1,
      updatedAt: "2026-10-25T06:04:21Z",
    };

    let readableChecks = 0;
    const origReadable = bridge.platformSourceReadable.bind(bridge);
    bridge.platformSourceReadable = (...args: unknown[]) => {
      readableChecks++;
      return origReadable(...args);
    };

    let indexReads = 0;
    const rawDeliveries = bridge.state.deliveries;
    bridge.state.deliveries = new Proxy(rawDeliveries, {
      get(target, prop, receiver) {
        if (typeof prop === "string" && /^\d+$/.test(prop)) {
          indexReads++;
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    // Measure the very first inputId-scoped check after pushing 1,000 deliveries (root + child + 404).
    readableChecks = 0;
    indexReads = 0;
    const rootRes = await f.session().executionApproval({
      scope: {
        projectId: f.projectId,
        conversationId: dialogueId,
        artifactId: null,
        inputId: targetDelivery.inputId,
      },
      approvalId: "root-indexed-approval",
    });
    assert.equal(rootRes.status, "pending");
    assert.equal(readableChecks, 2, "initial + post-read recheck only");
    assert.equal(indexReads, 2, "must not scan 1,000 deliveries");

    readableChecks = 0;
    indexReads = 0;
    const threadOnlyRes = await f.session().executionApproval({
      scope: {
        projectId: f.projectId,
        conversationId: dialogueId,
        artifactId: null,
        threadId: childThreadId,
      },
      approvalId: "child-indexed-approval",
    });
    assert.equal(threadOnlyRes.status, "pending");
    assert.equal(readableChecks, 2, "thread-scoped initial + post-read recheck only");
    assert.equal(indexReads, 2, "thread-scoped check must not scan 1,000 deliveries");

    readableChecks = 0;
    indexReads = 0;
    resolveTargetApproval = true;
    const resolvedRootRes = await f.session().executionApproval({
      scope: {
        projectId: f.projectId,
        conversationId: dialogueId,
        artifactId: null,
        inputId: targetDelivery.inputId,
      },
      approvalId: "root-indexed-approval",
    });
    assert.deepEqual(resolvedRootRes, { status: "resolved", approval: null });
    assert.equal(readableChecks, 2, "resolved check must also only touch target delivery twice");
    assert.equal(indexReads, 2, "resolved check must not scan 1,000 deliveries");
    resolveTargetApproval = false;

    readableChecks = 0;
    indexReads = 0;
    await assert.rejects(
      f.session().executionApproval({
        scope: {
          projectId: f.projectId,
          conversationId: dialogueId,
          artifactId: null,
        },
        approvalId: "root-indexed-approval",
      }),
      /需要指定具体的输入或线程/,
    );
    await assert.rejects(
      f.runtime.platformExecutionApproval(
        {
          projectId: f.projectId,
          conversationId: dialogueId,
          artifactId: null,
        },
        "root-indexed-approval",
        localAccess,
      ),
      /需要指定具体的输入或线程/,
    );
    assert.equal(readableChecks, 0, "unscoped approval check must never touch deliveries");
    assert.equal(indexReads, 0, "unscoped approval check must never scan 1,000 deliveries");

    // Verify recheck still rejects if target delivery is mutated/removed mid-read.
    rawDeliveries.shift();
    await assert.rejects(
      f.session().executionApproval({
        scope: {
          projectId: f.projectId,
          conversationId: dialogueId,
          artifactId: null,
          inputId: targetDelivery.inputId,
        },
        approvalId: "root-indexed-approval",
      }),
      /执行不属于当前工作对话/,
    );
  } finally {
    await f.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("team-mode child-thread executionApproval uses pure-read transport (0 session binding POSTs) and enforces mid-read revocation", async () => {
  const namespace = randomUUID();
  let context = `mw-context-${namespace}-${createHash("sha256").update("first-project").digest("hex").slice(0, 24)}`;
  let sessionId = "";
  let inputRootId = "";
  const childRootId = "team-child-root";
  const childThreadId = "team-child-thread";
  const httpRequests: Array<{
    method: string;
    pathname: string;
    principal: string | undefined;
  }> = [];

  let approvalGetGate: {
    inFlight: Promise<void>;
    release: () => void;
    entered: () => void;
    wait: Promise<void>;
  } | null = null;
  const armApprovalGetGate = () => {
    let entered!: () => void;
    let release!: () => void;
    const inFlight = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    approvalGetGate = { inFlight, release, entered, wait };
    return approvalGetGate;
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const principalHeader = req.headers["x-morphz-principal"];
    httpRequests.push({
      method: req.method ?? "GET",
      pathname: url.pathname,
      principal:
        typeof principalHeader === "string" ? principalHeader : undefined,
    });
    res.setHeader("Content-Type", "application/json");
    if (url.pathname === "/api/admin/status") {
      res.end(JSON.stringify({ model: "isolated-model" }));
      return;
    }
    if (url.pathname === "/api/admin/inference") {
      res.end(
        JSON.stringify({ model: "isolated-model", models: ["isolated-model"] }),
      );
      return;
    }
    if (req.method === "POST" && url.pathname.endsWith("/principal")) {
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (url.pathname === "/api/admin/approvals/team-child-approval") {
      if (approvalGetGate) {
        const currentGate = approvalGetGate;
        approvalGetGate = null;
        currentGate.entered();
        await currentGate.wait;
      }
      res.end(
        JSON.stringify({
          status: "pending_human" as const,
          requested_at: "2026-10-25T06:04:21Z",
          request: {
            approval_id: "team-child-approval",
            session_id: sessionId,
            context_id: context,
            root_turn_id: childRootId,
            thread_id: childThreadId,
            justification: "TEST team pure read",
            action: { command: "TEST team" },
            requested: { filesystem_write: ["/TEST"] },
          },
        }),
      );
      return;
    }
    if (url.pathname.includes("/execution-records")) {
      res.end(
        JSON.stringify({
          session_id: sessionId,
          context_id: context,
          selected_thread_id: childThreadId,
          source_root_id: inputRootId,
          limit: 100,
          has_more_jobs: false,
          threads_truncated: false,
          jobs: [],
          threads: [
            {
              id: childThreadId,
              session_id: sessionId,
              context_id: context,
              root_turn_id: childRootId,
              initiating_principal_id: null,
              parent_thread_id: null,
              generation: 1,
              revision: 1,
              lifecycle: "open",
              control_state: "active",
              phase: "waiting",
              created_at: "2026-10-25T06:04:21Z",
              updated_at: "2026-10-25T06:04:21Z",
              intent: "TEST",
            },
          ],
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  const baseConfig: RuntimeConfig = {
    url: `http://127.0.0.1:${address.port}`,
    token: "team-test-token",
    namespace,
  };
  const f = await platformRuntimeHostFixture(baseConfig, { paused: true });
  let teamRuntime: RuntimeBridge | undefined;
  try {
    const { dialogueId } = await f.session().ensurePlatformSpaces();
    await f.session().platformMessage({
      commandId: randomUUID(),
      operation: {
        type: "record-input",
        projectId: f.projectId,
        conversationId: dialogueId,
        artifactId: null,
        artifactRevision: null,
        selection: "",
        body: "TEST team mode input",
        targetActantId: "morphz-agent",
      },
    });
    const baseState = structuredClone((f.runtime as any).state);
    const delivery = baseState.deliveries[0];
    sessionId = delivery.sessionId;
    delivery.rootId = "team-input-root";
    inputRootId = delivery.rootId;

    // Persist team-mode state with runtimePrincipalId present so non-readOnly calls would POST /principal.
    baseState.identityMode = "trusted_gateway";
    baseState.sessions[sessionId].runtimePrincipalId = "bound-runtime-principal";
    f.store.saveRuntimeState(baseState);

    const member = {
      principalId: localAccess.principalId,
      actantId: localAccess.actantId,
      loginTokenHash: "a".repeat(64),
      enabled: true,
    };
    const identity = new IdentityCenter(f.store, {
      version: 1,
      members: [member],
    });
    const teamConfig: RuntimeConfig = {
      ...baseConfig,
      identityMode: "trusted_gateway",
    };
    teamRuntime = new RuntimeBridge(f.store, teamConfig, identity, false);
    context = (teamRuntime as any).contextId(baseState.sessions[sessionId].projectId);
    const authorizer = (f.runtime as any).authorizePlatformRead;
    teamRuntime.bindPlatformReadAuthority(authorizer);

    const teamApp = new Application(f.store, {
      identity,
      runtime: teamRuntime,
      platformWork: f.domains.work,
      workspaceChanges: f.domains.workspaceChanges,
      platformDocuments: f.domains.content,
      platformScripts: f.domains.content,
      platformReader: f.domains.reader,
      messageAttachments: f.domains.messageAttachments,
      images: f.domains.images,
      uiPackages: f.domains.uiPackages,
      cognitiveApps: f.domains.cognitiveApps,
      bookmarkDomain: f.domains.browser,
      notifications: f.domains.notifications,
      platformTaskRuns: f.domains.taskRuns(teamRuntime),
    });

    const scope = {
      projectId: f.projectId,
      conversationId: dialogueId,
      artifactId: null,
      inputId: delivery.inputId,
    };
    const expectedWirePrincipal = teamRuntime.principalId(
      localAccess.principalId,
    );

    httpRequests.length = 0;
    const res = await teamApp.session(localAccess).executionApproval({
      scope,
      approvalId: "team-child-approval",
    });
    assert.equal(res.status, "pending");
    assert.equal(
      httpRequests.filter((r) => r.method !== "GET").length,
      0,
      "team-mode approval verification must emit zero POST/mutation requests",
    );
    assert.deepEqual(
      httpRequests.map((r) => r.pathname),
      [
        "/api/admin/approvals/team-child-approval",
        `/api/sessions/${sessionId}/execution-records`,
      ],
    );
    assert.ok(
      httpRequests.every((r) => r.principal === expectedWirePrincipal),
      "pure-read requests must carry the authorized team member principal",
    );

    // Mid-read member revocation must reject on post-read recheck and still emit 0 POSTs
    // (both at Application session level and directly inside RuntimeBridge).
    httpRequests.length = 0;
    const runtimeGate = armApprovalGetGate();
    const pendingRuntimeCheck = teamRuntime.platformExecutionApproval(
      scope,
      "team-child-approval",
      localAccess,
    );
    await runtimeGate.inFlight;
    (identity as any).config.members[0].enabled = false;
    runtimeGate.release();
    await assert.rejects(pendingRuntimeCheck, /Runtime 调用身份已撤销/);
    assert.equal(httpRequests.filter((r) => r.method !== "GET").length, 0);

    // Re-enable member then test full Application.session().executionApproval mid-read revocation.
    (identity as any).config.members[0].enabled = true;
    httpRequests.length = 0;
    const sessionGate = armApprovalGetGate();
    const pendingSessionCheck = teamApp.session(localAccess).executionApproval({
      scope,
      approvalId: "team-child-approval",
    });
    await sessionGate.inFlight;
    (identity as any).config.members[0].enabled = false;
    sessionGate.release();
    await assert.rejects(pendingSessionCheck, /Runtime 调用身份已撤销|身份已失效/);
    assert.equal(httpRequests.filter((r) => r.method !== "GET").length, 0);

    // Already-disabled team member emits zero HTTP requests.
    httpRequests.length = 0;
    await assert.rejects(
      teamApp.session(localAccess).executionApproval({
        scope,
        approvalId: "team-child-approval",
      }),
      /Runtime 调用身份已撤销|身份已失效/,
    );
    assert.equal(httpRequests.length, 0);
  } finally {
    await teamRuntime?.stop();
    await f.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("client createExecutionApprovalReader ignores late stale pending response after resolved and protects in-flight reads during pruneCommitted", async () => {
  const mkApproval = (id: string, justification: string) => {
    const base = {
      status: "pending_human" as const,
      requested_at: "2026-10-25T06:04:21Z",
      request: {
        approval_id: id,
        session_id: "s1",
        context_id: "c1",
        root_turn_id: "r1",
        thread_id: "t1",
        justification,
        action: { command: "TEST" },
        requested: { filesystem_write: ["/TEST"] },
      },
    };
    return { ...base, fingerprint: approvalFingerprint(base) };
  };
  const staleApproval = mkApproval("a1", "stale pending");
  const scope = { projectId: "p1", conversationId: "d1", artifactId: null, inputId: "i1" };
  let boot: any = {
    csrfToken: "csrf-1",
    runtime: {
      attention: {
        available: true,
        approvals: [{ scope, approval: staleApproval }],
      },
    },
  };
  const current = { current: boot };
  const protectedReadGeneration = { current: 1 };
  const snapshotText = { current: "" };
  const reconciliations = { current: createApprovalReconciliationState() };

  let releaseSlow!: () => void;
  const slowGate = new Promise<void>((resolve) => {
    releaseSlow = resolve;
  });
  let slowEntered!: () => void;
  const slowInFlight = new Promise<void>((resolve) => {
    slowEntered = resolve;
  });
  let callCount = 0;

  const reader = createExecutionApprovalReader({
    current,
    protectedReadGeneration,
    snapshotText,
    setBoot(next) {
      boot = next;
    },
    reconciliations,
    call: (async (_op: string) => {
      callCount++;
      if (callCount === 1) {
        slowEntered();
        await slowGate;
        return { status: "pending", approval: staleApproval };
      }
      return { status: "resolved", approval: null };
    }) as any,
  });

  const startedVersion = reader.version();
  const c1 = reader.executionApproval(scope, "a1");
  await slowInFlight;
  const c2 = await reader.executionApproval(scope, "a1");
  assert.deepEqual(c2, { status: "resolved", approval: null });
  assert.equal(boot.runtime.attention.approvals.length, 0);

  // Simulate an already-finished navigation list commit pruning up to startedVersion + C2 version.
  reader.pruneCommitted(reader.version(), "csrf-1", 1);

  releaseSlow();
  const c1Result = await c1;
  assert.deepEqual(c1Result, { status: "resolved", approval: null });
  assert.equal(boot.runtime.attention.approvals.length, 0);

  // A subsequent attention merge starting after C2 must not reintroduce a1 via late stale cache.
  const reconciled = reader.applyToAttention(
    { available: true, approvals: [{ scope, approval: staleApproval }] },
    startedVersion,
    "csrf-1",
    1,
  );
  assert.equal(reconciled.approvals.length, 0);
});

test("hard-cap 10,000 eviction invalidates in-flight stale point reads and discards stale lists", async () => {
  const namespace = randomUUID();
  const context = `mw-context-${namespace}`;
  let sessionId = "";
  let inputRootId = "";
  const threadId = "hard-cap-thread";

  let listCall = 0;
  let holdFirstList = false;
  let firstListEntered!: () => void;
  const firstListInFlight = new Promise<void>((resolve) => {
    firstListEntered = resolve;
  });
  let releaseFirstList!: () => void;
  const firstListGate = new Promise<void>((resolve) => {
    releaseFirstList = resolve;
  });

  let targetResolved = false;
  let targetReadCalls = 0;
  let staleResolvedGate: {
    inFlight: Promise<void>;
    release: () => void;
    entered: () => void;
    wait: Promise<void>;
  } | null = null;
  const armTargetStaleRead = () => {
    let entered!: () => void;
    let release!: () => void;
    const inFlight = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    staleResolvedGate = { inFlight, release, entered, wait };
    return staleResolvedGate;
  };

  let stalePendingGate: {
    inFlight: Promise<void>;
    release: () => void;
    entered: () => void;
    wait: Promise<void>;
  } | null = null;
  const armUpdatedStaleRead = () => {
    let entered!: () => void;
    let release!: () => void;
    const inFlight = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    stalePendingGate = { inFlight, release, entered, wait };
    return stalePendingGate;
  };
  let updatedJustification = "updated justification v2";

  const makeApproval = (id: string, justification = `TEST ${id}`) => ({
    status: "pending_human" as const,
    requested_at: "2026-10-25T06:04:21Z",
    request: {
      approval_id: id,
      session_id: sessionId,
      context_id: context,
      root_turn_id: inputRootId,
      thread_id: threadId,
      justification,
      action: { command: `TEST ${id}` },
      requested: { filesystem_write: ["/TEST"] },
    },
  });

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    res.setHeader("Content-Type", "application/json");
    if (url.pathname === "/api/admin/status") {
      res.end(JSON.stringify({ model: "isolated-model" }));
      return;
    }
    if (url.pathname === "/api/admin/inference") {
      res.end(
        JSON.stringify({ model: "isolated-model", models: ["isolated-model"] }),
      );
      return;
    }
    if (url.pathname === "/api/admin/approvals") {
      listCall++;
      if (holdFirstList && listCall === 2) {
        firstListEntered();
        await firstListGate;
        res.end(
          JSON.stringify({
            approvals: [
              makeApproval("target-approval", "stale pending from hung list"),
              makeApproval("updated-approval", "initial justification"),
            ],
            has_more: false,
            next_cursor: null,
          }),
        );
        return;
      }
      res.end(
        JSON.stringify({
          approvals: targetResolved
            ? [makeApproval("updated-approval", updatedJustification)]
            : [
                makeApproval("target-approval", "initial pending"),
                makeApproval("updated-approval", "initial justification"),
              ],
          has_more: false,
          next_cursor: null,
        }),
      );
      return;
    }
    if (url.pathname === "/api/admin/approvals/target-approval") {
      targetReadCalls++;
      if (staleResolvedGate) {
        const g = staleResolvedGate;
        staleResolvedGate = null;
        g.entered();
        await g.wait;
        res.end(
          JSON.stringify(
            makeApproval("target-approval", `late stale pending #${targetReadCalls}`),
          ),
        );
        return;
      }
      res.writeHead(404);
      res.end(JSON.stringify({ error: "not found" }));
      return;
    }
    if (url.pathname === "/api/admin/approvals/updated-approval") {
      if (stalePendingGate) {
        const g = stalePendingGate;
        stalePendingGate = null;
        g.entered();
        await g.wait;
        res.end(
          JSON.stringify(
            makeApproval("updated-approval", "stale pending v1"),
          ),
        );
        return;
      }
      res.end(
        JSON.stringify(makeApproval("updated-approval", updatedJustification)),
      );
      return;
    }
    res.writeHead(404);
    res.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  const f = await platformRuntimeHostFixture(
    {
      url: `http://127.0.0.1:${address.port}`,
      token: "test-token",
      namespace,
    },
    { paused: true },
  );
  try {
    const { dialogueId } = await f.session().ensurePlatformSpaces();
    await f.session().platformMessage({
      commandId: randomUUID(),
      operation: {
        type: "record-input",
        projectId: f.projectId,
        conversationId: dialogueId,
        artifactId: null,
        artifactRevision: null,
        selection: "",
        body: "TEST hard-cap eviction input",
        targetActantId: "morphz-agent",
      },
    });
    const bridge = f.runtime as any;
    const delivery = bridge.state.deliveries[0];
    sessionId = delivery.sessionId;
    delivery.rootId = "hard-cap-root";
    inputRootId = delivery.rootId;
    bridge.state.connected = true;
    await bridge.refreshAttention();
    assert.equal(bridge.attention.approvals.length, 2);

    const scope = {
      projectId: f.projectId,
      conversationId: dialogueId,
      artifactId: null,
      inputId: delivery.inputId,
    };

    // Path A: In-flight list L1 + in-flight stale point read R1 + resolved R2 + >10,000 reconciliations.
    holdFirstList = true;
    const inFlightList = bridge.refreshAttention();
    await firstListInFlight;

    const r1Gate = armTargetStaleRead();
    const r1 = f.session().executionApproval({ scope, approvalId: "target-approval" });
    await r1Gate.inFlight;
    const r2 = await f.session().executionApproval({ scope, approvalId: "target-approval" });
    assert.deepEqual(r2, { status: "resolved", approval: null });
    targetResolved = true;

    for (let i = 0; i < 10_050; i++) {
      bridge.reconcileCachedApproval(`flood-pending-${i}`, makeApproval(`flood-pending-${i}`));
    }
    assert.ok(bridge.attentionReconciliations.size <= 10_000);
    // R1 is in flight on target-approval and all flood entries were unwatched pending, so target-approval
    // survives Path A OR if evicted would still mark r1 resolvedEvicted.
    r1Gate.release();
    assert.deepEqual(await r1, { status: "resolved", approval: null });

    releaseFirstList();
    await inFlightList;
    assert.ok(listCall >= 3, "evicted in-flight list must re-read head instead of committing stale list");
    assert.deepEqual(
      bridge.attention.approvals.map((e: any) => e.approval.request.approval_id),
      ["updated-approval"],
    );

    // Path B: Force physical eviction of target-approval's resolved (null) record while stale R1b is in flight.
    const r1bGate = armTargetStaleRead();
    const r1b = f.session().executionApproval({ scope, approvalId: "target-approval" });
    await r1bGate.inFlight;
    const r2b = await f.session().executionApproval({ scope, approvalId: "target-approval" });
    assert.deepEqual(r2b, { status: "resolved", approval: null });

    const fillerHandles: Array<{ finish: () => void }> = [];
    try {
      for (let i = 0; i < 10_005; i++) {
        const fillerId = `pinned-resolved-${i}`;
        fillerHandles.push(bridge.beginApprovalRead(fillerId));
        bridge.reconcileCachedApproval(fillerId, null);
      }
      assert.equal(
        bridge.attentionReconciliations.has("target-approval"),
        false,
        "hard cap must physically evict oldest resolved record once >10,000 entries are pinned",
      );
      r1bGate.release();
      const r1bResult = await r1b;
      assert.deepEqual(
        r1bResult,
        { status: "resolved", approval: null },
        "stale in-flight point read whose resolved record was evicted must return resolved, never pending",
      );
      assert.equal(
        bridge.attention.approvals.some(
          (e: any) => e.approval.request.approval_id === "target-approval",
        ),
        false,
      );

      // Path C: Force physical eviction of updated-approval's newer pending record while P1 is in flight.
      const p1Gate = armUpdatedStaleRead();
      const p1 = f.session().executionApproval({ scope, approvalId: "updated-approval" });
      await p1Gate.inFlight;
      const p2 = await f.session().executionApproval({ scope, approvalId: "updated-approval" });
      assert.equal(p2.status, "pending");
      assert.equal(p2.approval.request.justification, updatedJustification);

      // Push enough new reconciliations to evict updated-approval cleanly.
      for (let i = 10_005; i < 20_010; i++) {
        const fillerId = `pinned-pending-${i}`;
        fillerHandles.push(bridge.beginApprovalRead(fillerId));
        bridge.reconcileCachedApproval(fillerId, makeApproval(fillerId));
      }
      assert.equal(
        bridge.attentionReconciliations.has("updated-approval"),
        false,
        "hard cap must physically evict updated-approval's newer pending record",
      );
      p1Gate.release();
      await assert.rejects(p1, /审批状态已变化/);
    } finally {
      for (const handle of fillerHandles) handle.finish();
    }
    assert.ok(
      bridge.attentionReconciliations.size <= 500,
      `all handles finished so cache must prune back <= 500 (${bridge.attentionReconciliations.size})`,
    );
  } finally {
    await f.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
