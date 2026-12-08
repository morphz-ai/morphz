import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkspaceStore } from "../packages/application/src/store.js";
import { RuntimeBridge } from "../packages/application/src/runtime.js";
import { localAccess } from "../packages/core/src/model.js";
import { storedData } from "./platform-local-input-fixture.js";
import { runtimeChangeFixture } from "./runtime-change-fixture.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function computedSessionId(
  namespace: string,
  projectId: string,
  conversationId = projectId,
) {
  const key = createHash("sha256")
    .update(
      JSON.stringify(
        conversationId === projectId
          ? [projectId, null]
          : [projectId, null, conversationId],
      ),
    )
    .digest("hex")
    .slice(0, 24);
  return `mw-${namespace.slice(0, 8)}-${key}`;
}

type PersistedDelivery = {
  inputId: string;
  sessionId: string;
  state: string;
  error?: string | null;
  rootId?: string | null;
  acceptedEventId?: string;
  runtimePostAttempted?: boolean;
};

type PersistedRuntimeState = {
  deliveries: PersistedDelivery[];
  [key: string]: unknown;
};

function readPersistedState(store: WorkspaceStore): PersistedRuntimeState {
  return store.runtimeState() as PersistedRuntimeState;
}

function readPersistedDelivery(
  store: WorkspaceStore,
  inputId: string,
): PersistedDelivery {
  const delivery = readPersistedState(store).deliveries.find(
    (d) => d.inputId === inputId,
  );
  assert.ok(delivery, `expected persisted delivery ${inputId}`);
  return delivery;
}

function createDeliveriesBridge(
  store: WorkspaceStore,
  url: string,
  token: string,
  namespace: string,
  projectId: string,
  sessionId: string,
  inputId: string,
  createdAt: string,
) {
  store.saveRuntimeState({
    namespace,
    endpoint: url,
    connected: false,
    model: "deepseek-flash",
    error: "",
    sessions: {
      [sessionId]: {
        id: sessionId,
        projectId,
        artifactId: null,
        cursor: 0,
        events: [],
        hasWork: false,
        platform: true,
      },
    },
    deliveries: [
      {
        inputId,
        sessionId,
        rootId: null,
        state: "failed",
        error: "发送结果未确认。重试将核对同一个请求，不会重复执行。",
        cancelRequested: false,
        runtimePostAttempted: true,
        retryable: true,
        platformHeld: false,
        causalThreadIds: [],
        platformSource: {
          projectId,
          conversationId: projectId,
          author: localAccess,
          targetActantId: "morphz-agent",
          body: "Say dance.",
          createdAt,
          sharedDefault: false,
        },
        request: {
          client_message_id: inputId,
          io_version: "1",
          message: {
            content: {
              type: "text",
              value: { text: "Say dance." },
            },
          },
        },
      },
    ],
    publications: {},
    threadBindings: {},
  });

  const bridge = new RuntimeBridge(
    store,
    { url, token, namespace },
    undefined,
    false,
  );
  bridge.bindPlatformReadAuthority(async () => ({
    projectIds: [projectId],
    personalDefault: false,
  }));
  return bridge;
}

function buildRootInputEvent(
  eventId: string,
  sessionId: string,
  projectId: string,
  inputId: string,
  createdAt: string,
  sequence: number,
) {
  return {
    id: eventId,
    sequence,
    timestamp: createdAt,
    topic: "chat/user_message",
    payload: {
      session_id: sessionId,
      client_message_id: inputId,
      session_io: {
        request: {
          client_message_id: inputId,
          client_metadata: storedData({
            kind: "morphz.platform-input",
            version: 1,
            source: {
              projectId,
              conversationId: projectId,
              author: localAccess,
              targetActantId: "morphz-agent",
              body: "Say dance.",
              createdAt,
              sharedDefault: false,
            },
          }),
          message: {
            content: {
              encoding: "json",
              value: storedData({
                text: "Say dance.",
                input_id: inputId,
                workspace_id: projectId,
                author_actant_id: localAccess.actantId,
              }),
            },
          },
        },
      },
    },
  };
}

test("POST 超时标记发送结果未确认后，/timeline 返回输入与终态回复时自愈为 completed", async () => {
  const folder = mkdtempSync(join(tmpdir(), "morphz-reconcile-timeline-"));
  const store = new WorkspaceStore(join(folder, "workspace.sqlite"));
  const namespace = "reconcile-timeline-ns";
  const projectId = "proj-reconcile-1";
  const sessionId = computedSessionId(namespace, projectId);
  const inputId = "input-say-dance-1";
  const rootId = "root-event-1";
  const createdAt = "2026-12-08T13:38:00.000Z";
  const peer = await runtimeChangeFixture([sessionId]);
  let bridge: RuntimeBridge | undefined;

  try {
    const inputEvent = buildRootInputEvent(
      rootId,
      sessionId,
      projectId,
      inputId,
      createdAt,
      1,
    );
    const replyEvent = {
      id: "reply-event-1",
      sequence: 2,
      timestamp: "2026-12-08T13:38:03.000Z",
      topic: "chat/reply",
      payload: {
        session_id: sessionId,
        root_turn_id: rootId,
        text: "Say dance 这条我这边暂时没法给你跳。",
      },
    };
    peer.intercept(async (path) => {
      const url = new URL(path, "http://fixture.invalid");
      if (url.pathname === `/api/sessions/${sessionId}/timeline`) {
        return {
          body: {
            entries: [
              {
                entry_id: inputId,
                visible_at: createdAt,
                visible_at_micros: 1796737080000000,
                root_turn_id: rootId,
                attempt_id: null,
                display_kind: "input",
                final_event: false,
                event: inputEvent,
                root_event: inputEvent,
                input_event: inputEvent,
              },
              {
                entry_id: "reply-event-1",
                visible_at: "2026-12-08T13:38:03.000Z",
                visible_at_micros: 1796737083000000,
                root_turn_id: rootId,
                attempt_id: "attempt-1",
                display_kind: "reply",
                final_event: true,
                event: replyEvent,
                root_event: inputEvent,
                input_event: inputEvent,
              },
            ],
            next_before: null,
            text_only: false,
          },
        };
      }
      return undefined;
    });

    bridge = createDeliveriesBridge(
      store,
      peer.origin,
      peer.token,
      namespace,
      projectId,
      sessionId,
      inputId,
      createdAt,
    );

    const history = await bridge.platformConversationHistory(
      { projectId, conversationId: projectId },
      localAccess,
      { requireAvailable: true },
    );

    assert.equal(history.runtime.deliveries.length, 1);
    assert.deepEqual(history.runtime.deliveries[0], {
      inputId,
      state: "completed",
      error: null,
      retryable: false,
      cancelRequested: false,
      cancellable: false,
    });

    const persisted = readPersistedDelivery(store, inputId);
    assert.equal(persisted.state, "completed");
    assert.equal(persisted.error, null);
    assert.equal(persisted.rootId, rootId);
  } finally {
    await bridge?.stop();
    await peer.close();
    store.close();
    rmSync(folder, { recursive: true, force: true });
  }
});

test("POST 标记发送结果未确认后，sync() 读到 /events 的 chat/user_message 与 chat/reply 时自动自愈为 completed", async () => {
  const folder = mkdtempSync(join(tmpdir(), "morphz-reconcile-events-"));
  const store = new WorkspaceStore(join(folder, "workspace.sqlite"));
  const namespace = "reconcile-events-ns";
  const projectId = "proj-reconcile-2";
  const sessionId = computedSessionId(namespace, projectId);
  const inputId = "input-say-dance-2";
  const rootId = "root-event-2";
  const createdAt = "2026-12-08T13:38:10.000Z";
  const peer = await runtimeChangeFixture([sessionId]);
  let bridge: RuntimeBridge | undefined;

  try {
    peer.intercept(async (path) => {
      const url = new URL(path, "http://fixture.invalid");
      if (url.pathname === "/api/admin/status") {
        return { body: { model: "deepseek-flash" } };
      }
      if (url.pathname === "/api/session-io/capabilities") {
        return {
          body: {
            enabled: true,
            resources: true,
            client_metadata: true,
            directed_input: false,
            formats: [],
            harnesses: [],
            retained_harnesses: [],
          },
        };
      }
      if (url.pathname === "/api/admin/approvals") {
        return { body: { approvals: [] } };
      }
      if (url.pathname === `/api/sessions/${sessionId}`) {
        return {
          body: { id: sessionId, context_id: `mw-context-${namespace}` },
        };
      }
      if (url.pathname === `/api/sessions/${sessionId}/scheduler`) {
        return { body: { threads: [] } };
      }
      if (url.pathname === `/api/sessions/${sessionId}/events`) {
        return {
          body: {
            events: [
              buildRootInputEvent(
                rootId,
                sessionId,
                projectId,
                inputId,
                createdAt,
                1,
              ),
              {
                id: "reply-event-2",
                sequence: 2,
                timestamp: "2026-12-08T13:38:12.000Z",
                topic: "chat/reply",
                payload: {
                  session_id: sessionId,
                  root_turn_id: rootId,
                  text: "ok",
                },
              },
            ],
          },
        };
      }
      return undefined;
    });

    bridge = createDeliveriesBridge(
      store,
      peer.origin,
      peer.token,
      namespace,
      projectId,
      sessionId,
      inputId,
      createdAt,
    );

    await bridge.tick();

    const persisted = readPersistedDelivery(store, inputId);
    assert.equal(persisted.state, "completed");
    assert.equal(persisted.error, null);
    assert.equal(persisted.rootId, rootId);
  } finally {
    await bridge?.stop();
    await peer.close();
    store.close();
    rmSync(folder, { recursive: true, force: true });
  }
});

test("POST 仍在飞期间已通过 /timeline 自愈后，迟到的 POST 异常不会把投递覆写回 failed", async () => {
  const folder = mkdtempSync(join(tmpdir(), "morphz-reconcile-race-"));
  const store = new WorkspaceStore(join(folder, "workspace.sqlite"));
  const namespace = "reconcile-race-ns";
  const projectId = "proj-reconcile-3";
  const sessionId = computedSessionId(namespace, projectId);
  const inputId = "input-say-dance-3";
  const rootId = "root-event-3";
  const createdAt = "2026-12-08T13:38:20.000Z";
  const peer = await runtimeChangeFixture([sessionId]);
  const postStarted = deferred<void>();
  const failPostGate = deferred<void>();
  let liveBridge: RuntimeBridge | undefined;

  try {
    const inputEvent = buildRootInputEvent(
      rootId,
      sessionId,
      projectId,
      inputId,
      createdAt,
      1,
    );
    const replyEvent = {
      id: "reply-event-3",
      sequence: 2,
      timestamp: "2026-12-08T13:38:22.000Z",
      topic: "chat/reply",
      payload: {
        session_id: sessionId,
        root_turn_id: rootId,
        text: "already replied",
      },
    };
    peer.intercept(async (path) => {
      const url = new URL(path, "http://fixture.invalid");
      if (url.pathname === "/api/admin/status") {
        return { body: { model: "deepseek-flash" } };
      }
      if (url.pathname === "/api/session-io/capabilities") {
        return {
          body: {
            enabled: true,
            resources: true,
            client_metadata: true,
            directed_input: false,
            formats: [],
            harnesses: [],
            retained_harnesses: [],
          },
        };
      }
      if (url.pathname === "/api/admin/approvals") {
        return { body: { approvals: [] } };
      }
      if (url.pathname === `/api/sessions/${sessionId}`) {
        return {
          body: {
            id: sessionId,
            context_id: `mw-context-${namespace}`,
          },
        };
      }
      if (url.pathname === `/api/sessions/${sessionId}/principal`) {
        return {
          body: {
            principal_id: "runtime-human",
            session_id: sessionId,
            context_id: `mw-context-${namespace}`,
            capabilities: [],
          },
        };
      }
      if (url.pathname === `/api/sessions/${sessionId}/scheduler`) {
        return { body: { threads: [] } };
      }
      if (url.pathname === `/api/sessions/${sessionId}/events`) {
        return { body: { events: [] } };
      }
      if (
        url.pathname === `/api/sessions/${sessionId}/io/messages` ||
        url.pathname === `/api/sessions/${sessionId}/messages`
      ) {
        postStarted.resolve();
        await failPostGate.promise;
        return { status: 504, body: { error: "Gateway Timeout" } };
      }
      if (url.pathname === `/api/sessions/${sessionId}/timeline`) {
        return {
          body: {
            entries: [
              {
                entry_id: inputId,
                visible_at: createdAt,
                visible_at_micros: 1796737100000000,
                root_turn_id: rootId,
                attempt_id: null,
                display_kind: "input",
                final_event: false,
                event: inputEvent,
                root_event: inputEvent,
                input_event: inputEvent,
              },
              {
                entry_id: "reply-event-3",
                visible_at: "2026-12-08T13:38:22.000Z",
                visible_at_micros: 1796737102000000,
                root_turn_id: rootId,
                attempt_id: "attempt-3",
                display_kind: "reply",
                final_event: true,
                event: replyEvent,
                root_event: inputEvent,
                input_event: inputEvent,
              },
            ],
            next_before: null,
            text_only: false,
          },
        };
      }
      return undefined;
    });

    createDeliveriesBridge(
      store,
      peer.origin,
      peer.token,
      namespace,
      projectId,
      sessionId,
      inputId,
      createdAt,
    );
    const current = readPersistedState(store);
    current.deliveries[0]!.state = "queued";
    current.deliveries[0]!.error = null;
    current.deliveries[0]!.runtimePostAttempted = false;
    store.saveRuntimeState(current);

    liveBridge = new RuntimeBridge(
      store,
      { url: peer.origin, token: peer.token, namespace },
      undefined,
      false,
    );
    liveBridge.bindPlatformReadAuthority(async () => ({
      projectIds: [projectId],
      personalDefault: false,
    }));
    liveBridge.bindPlatformInputAuthority(async () => ({
      sharedDefault: false,
    }));

    const reconcilePromise = liveBridge.tick();
    await postStarted.promise;

    await liveBridge.platformConversationHistory(
      { projectId, conversationId: projectId },
      localAccess,
      { requireAvailable: true },
    );

    failPostGate.resolve();
    await reconcilePromise;

    const persisted = readPersistedDelivery(store, inputId);
    assert.equal(persisted.state, "completed");
    assert.equal(persisted.error, null);
    assert.equal(persisted.rootId, rootId);
  } finally {
    await liveBridge?.stop();
    await peer.close();
    store.close();
    rmSync(folder, { recursive: true, force: true });
  }
});
