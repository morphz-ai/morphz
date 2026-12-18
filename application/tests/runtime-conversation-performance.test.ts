import test from "node:test";
import assert from "node:assert/strict";
import { RuntimeBridge } from "../packages/application/src/runtime.js";
import { ConversationFeed } from "../packages/application/src/conversation-feed.js";
import { WorkspaceStore } from "../packages/application/src/store.js";
import { localAccess } from "../packages/core/src/model.js";
import type { ConversationStream } from "../packages/core/src/live-conversation.js";
import { conversationRuntimeSchema } from "../packages/core/src/conversation.js";
import { forbidLegacySnapshot } from "./host-transport-invariant.js";
import { platformHistorySchema } from "../apps/web/src/platform-client.js";
import { unsentLocalInputAction } from "../apps/web/src/conversation-presentation.js";
import { resendRecordedInput } from "../apps/web/src/host/resend-recorded-input.js";
import {
  conversationSearchPageSchema,
  type ConversationSearchPage,
} from "../packages/core/src/conversation-search.js";

test("Platform 实时订阅从已保存游标开始，不重放整段历史", async (t) => {
  let requestedAfter = -1;
  t.mock.method(
    ConversationFeed.prototype as any,
    "update",
    async (
      _sessionId: string,
      connection: { cursor: number; ready: boolean },
    ) => {
      requestedAfter = connection.cursor;
      connection.ready = true;
    },
  );
  const feed = new ConversationFeed({
    sessions: () => ["session"],
    initialCursor: () => 438,
    url: "http://127.0.0.1:1",
    headers: () => ({}),
    request: async () => ({}),
    route: () => ({
      projectId: "project",
      conversationId: "conversation",
      artifactId: null,
      inputId: null,
      rootId: null,
    }),
    changed: () => {},
    authorize: () => {},
    failed: () => {},
  });
  try {
    await feed.sync();
    assert.equal(requestedAfter, 438);
  } finally {
    feed.close();
  }
});

test("失败后重发保留不可变原输入的模型和推理设置，不采用当前默认", async () => {
  const store = new WorkspaceStore(":memory:", { mode: "transport" });
  const at = "2026-10-19T00:00:00.000Z";
  const { bridge } = timelineBridge(store, (runtime, sessionId) => {
    const entries = timelinePair(runtime, sessionId, 0, at, at, at, "");
    entries[0]!.event.payload.model_alias = "deepseek-flash";
    entries[0]!.event.payload.reasoning_effort = "low";
    return entries.slice(0, 1);
  });
  try {
    const history = platformHistorySchema.parse(
      await bridge.platformConversationHistory(
        { projectId: "project", conversationId: "conversation" },
        localAccess,
      ),
    );
    const input = history.inputs[0]!;
    const resend = resendRecordedInput({
      ...input,
      artifactId: null,
      artifactRevision: null,
      selection: "",
      status: "recorded",
    });
    assert.equal(resend.model, "deepseek-flash");
    assert.equal(resend.reasoningEffort, "low");
    assert.equal(resend.body, input.body);
    assert.equal("id" in resend, false);
  } finally {
    store.close();
  }
});

/** Controlled Runtime Event reads; real transport store and Platform observer. */
async function platformObserverFixture(t: import("node:test").TestContext) {
  type Options = ConstructorParameters<typeof ConversationFeed>[0];
  let feedOptions!: Options;
  t.mock.method(
    ConversationFeed.prototype,
    "sync",
    async function (this: ConversationFeed) {
      feedOptions = (this as unknown as { options: Options }).options;
    },
  );
  const store = new WorkspaceStore(":memory:", { mode: "transport" });
  const snapshot = forbidLegacySnapshot(store);
  const bridge = new RuntimeBridge(
    store,
    {
      url: "http://127.0.0.1:1",
      namespace: "perf-test",
      token: "test",
    },
    undefined,
    false,
  );
  let readable = true,
    authorizations = 0,
    rootReads = 0,
    publications = 0,
    failures = 0;
  let received: ConversationStream = { connected: false, messages: [] };
  let settle: (() => void) | undefined;
  let rootOverride: ((event: TimelineEvent) => Promise<unknown>) | undefined;
  const sourceRoots = new Map<string, number>();
  bridge.bindPlatformReadAuthority(async () => {
    authorizations++;
    if (!readable) throw new Error("authorization revoked");
    return { personalDefault: false, projectIds: ["project"] };
  });
  const makePair = (sessionId: string, index: number) => {
    const at = new Date(
      Date.parse("2026-09-30T00:00:00Z") + index,
    ).toISOString();
    return timelinePair(
      bridge,
      sessionId,
      index,
      at,
      at,
      at,
      "TEST 回复 " + index,
    );
  };
  const runtime = bridge as unknown as {
    request: (path: string) => Promise<unknown>;
  };
  t.mock.method(runtime, "request", async (path: string) => {
    const url = new URL(path, "http://localhost");
    const sessionId = url.pathname.split("/")[3]!;
    if (url.pathname.endsWith("/timeline"))
      return { entries: [], next_before: null };
    if (url.pathname.endsWith("/events"))
      return { latest_sequence: 438, events: [] };
    const eventLookup = /\/events\/([^/]+)$/.exec(url.pathname);
    if (eventLookup) {
      // This fixture exercises the bounded source resolver for synthetic
      // execution roots. The production observer first reads that exact root,
      // never guesses that its identity is an original user input.
      return {
        event: {
          id: decodeURIComponent(eventLookup[1]!),
          sequence: 438,
          timestamp: "2026-09-30T00:00:00Z",
          topic: "chat/tool_result",
          payload: { session_id: sessionId },
        },
      };
    }
    const rootId = url.pathname.split("/").at(-2)!;
    const root = /^root-(\d+)$/.exec(rootId);
    const sourceIndex =
      sourceRoots.get(rootId) ?? (root ? Number(root[1]) : undefined);
    assert.ok(
      url.pathname.endsWith("/source") && sourceIndex !== undefined,
      "Only exact execution-source reads are permitted: " + path,
    );
    rootReads++;
    const event = makePair(sessionId, sourceIndex!)[0]!.event;
    return rootOverride ? rootOverride(event) : { input_event: event };
  });
  const close = await bridge.observePlatformConversation(
    { projectId: "project", conversationId: "conversation" },
    localAccess,
    (value) => {
      received = value;
      publications++;
      settle?.();
    },
    () => {
      failures++;
      settle?.();
    },
  );
  const publish = async (messages: ConversationStream["messages"]) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        settle = resolve;
        timer = setTimeout(
          () => reject(new Error("Publication did not settle")),
          2000,
        );
        feedOptions.changed({ connected: true, messages });
      });
      return received;
    } finally {
      clearTimeout(timer);
      settle = undefined;
    }
  };
  const messages = (start: number, count: number) =>
    Array.from({ length: count }, (_, offset) => {
      const index = start + offset;
      return {
        id: "reply-" + index,
        rootId: "root-" + index,
        inputId: null,
        projectId: "project",
        conversationId: "conversation",
        artifactId: null,
        kind: "reply" as const,
        text: "TEST 回复 " + index,
        createdAt: new Date(
          Date.parse("2026-09-30T00:00:00Z") + index,
        ).toISOString(),
      };
    });
  return {
    feed: feedOptions,
    bridge,
    publish,
    messages,
    metrics: () => ({
      authorizations,
      rootReads,
      publications,
      failures,
      snapshotReads: snapshot.calls(),
    }),
    revoke: () => {
      readable = false;
    },
    rootEvent: (index: number) =>
      makePair(feedOptions.sessions()[0]!, index)[0]!.event,
    overrideRoot: (value: typeof rootOverride) => {
      rootOverride = value;
    },
    mapExecutionSource: (rootId: string, inputIndex: number) =>
      sourceRoots.set(rootId, inputIndex),
    async close() {
      close();
      await bridge.stop();
      snapshot.restore();
      store.close();
    },
  };
}

test("Platform 实时批次不解析工作空间，来源复用仍逐批核验权限", async (t) => {
  const f = await platformObserverFixture(t);
  try {
    const batch = f.messages(0, 100);
    const before = f.metrics();
    const start = performance.now();
    const received = await f.publish(batch);
    console.log(
      "MESSAGE_HOST_PERFORMANCE",
      JSON.stringify({
        messages: batch.length,
        snapshotReads: f.metrics().snapshotReads,
        rootReads: f.metrics().rootReads - before.rootReads,
        authorizationReads: f.metrics().authorizations - before.authorizations,
        elapsedMs: performance.now() - start,
      }),
    );
    assert.equal(received.messages.length, 100);
    assert.deepEqual(
      received.messages.map((m) => m.inputId),
      Array.from({ length: 100 }, (_, i) => "input-" + i),
    );
    assert.equal(f.metrics().snapshotReads, 0);
    assert.equal(f.metrics().rootReads, 100);
    assert.equal(f.metrics().authorizations - before.authorizations, 2);
    const cached = f.metrics();
    await f.publish(batch);
    assert.equal(f.metrics().rootReads, cached.rootReads);
    assert.equal(f.metrics().authorizations - cached.authorizations, 2);
    assert.equal(f.feed.initialCursor?.(f.feed.sessions()[0]!), 438);
    f.revoke();
    await assert.rejects(
      async () => f.feed.authorize(),
      /authorization revoked/,
    );
    await f.publish(batch);
    assert.equal(
      f.metrics().publications,
      2,
      "Revoked permission must not publish another batch",
    );
    assert.equal(f.metrics().rootReads, cached.rootReads);
    assert.equal(f.metrics().failures, 1);
    assert.equal(f.metrics().snapshotReads, 0);
  } finally {
    await f.close();
  }
});

test("实时根来源缓存有界，淘汰后按需重读而不保存消息历史", async (t) => {
  const f = await platformObserverFixture(t);
  try {
    for (const start of [0, 100, 200]) await f.publish(f.messages(start, 100));
    assert.equal(f.metrics().rootReads, 300);
    const reread = await f.publish(f.messages(0, 1));
    assert.equal(
      f.metrics().rootReads,
      301,
      "The oldest root must be evicted after 200 newer roots",
    );
    assert.equal(reread.messages[0]?.inputId, "input-0");
    await f.publish(f.messages(299, 1));
    assert.equal(f.metrics().rootReads, 301, "Recent source stays cached");
    assert.equal(f.metrics().snapshotReads, 0);
  } finally {
    await f.close();
  }
});

test("目标实时进度使用精确执行来源，保留 synthetic root 并重新校验授权", async (t) => {
  const f = await platformObserverFixture(t);
  try {
    const root = "non-input-execution-identity";
    f.mapExecutionSource(root, 7);
    const message = {
      ...f.messages(7, 1)[0]!,
      id: "goal-progress",
      kind: "progress" as const,
      rootId: root,
    };
    const live = await f.publish([message]);
    assert.equal(live.messages[0]?.inputId, "input-7");
    assert.equal(live.messages[0]?.rootId, root);
    assert.equal(live.messages[0]?.kind, "progress");
    assert.equal(f.metrics().snapshotReads, 0);
    f.revoke();
    await f.publish([message]);
    assert.equal(
      f.metrics().failures,
      1,
      "a cached exact route is not permission to bypass a revoked grant",
    );
  } finally {
    await f.close();
  }
});

test("迟到的根读取缺失不能抹掉 WebSocket 已取得的新来源", async (t) => {
  const f = await platformObserverFixture(t);
  let requested!: () => void, resolveRoot!: (value: unknown) => void;
  const started = new Promise<void>((resolve) => {
    requested = resolve;
  });
  f.overrideRoot(() => {
    requested();
    return new Promise((resolve) => {
      resolveRoot = resolve;
    });
  });
  try {
    const pending = f.publish(f.messages(7, 1));
    await started;
    const event = f.rootEvent(7);
    f.feed.onEvent?.(f.feed.sessions()[0]!, event);
    resolveRoot({ input_event: null });
    assert.equal((await pending).messages.length, 0);
    f.overrideRoot(undefined);
    const received = await f.publish(f.messages(7, 1));
    assert.equal(received.messages[0]?.inputId, "input-7");
    assert.equal(
      f.metrics().rootReads,
      1,
      "A delayed miss must retain the newer authoritative Event",
    );
  } finally {
    await f.close();
  }
});

type TimelineEvent = {
  id: string;
  sequence: number;
  timestamp: string;
  topic: string;
  actor?: string;
  type?: string;
  payload: Record<string, unknown>;
};
type TimelineFixtureEntry = {
  entry_id: string;
  visible_at: string;
  visible_at_micros: number;
  root_turn_id: string;
  attempt_id: string | null;
  display_kind: "input" | "reply" | "progress" | "error";
  final_event: boolean;
  event: TimelineEvent;
  root_event: TimelineEvent | null;
  input_event: TimelineEvent | null;
};
function storedData(value: unknown): unknown {
  if (value === null) return { type: "null" };
  if (typeof value === "string") return { type: "string", value };
  if (typeof value === "boolean") return { type: "boolean", value };
  if (typeof value === "number")
    return { type: "number", value: String(value) };
  if (Array.isArray(value))
    return { type: "array", value: value.map(storedData) };
  if (typeof value === "object")
    return {
      type: "object",
      value: Object.fromEntries(
        Object.entries(value)
          .filter(([, item]) => item !== undefined)
          .map(([key, item]) => [key, storedData(item)]),
      ),
    };
  throw new TypeError("Unsupported fixture Data value");
}
function timelinePair(
  bridge: RuntimeBridge,
  sessionId: string,
  index: number,
  inputAt: string,
  firstVisibleAt: string,
  finalAt: string,
  finalText: string,
  sourceProjectId = "project",
): TimelineFixtureEntry[] {
  const inputId = "input-" + index;
  const rootId = "root-" + index;
  const attemptId = "attempt-" + index;
  const source = {
    projectId: sourceProjectId,
    conversationId: "conversation",
    targetActantId: "morphz-agent",
    author: localAccess,
    createdAt: inputAt,
    body: inputId,
    sharedDefault: false,
  };
  const root: TimelineEvent = {
    id: rootId,
    sequence: index * 2 + 1,
    timestamp: inputAt,
    topic: "chat/user_message",
    payload: {
      session_id: sessionId,
      root_turn_id: rootId,
      client_message_id: inputId,
      principal_id: bridge.principalId(localAccess.principalId),
      session_io: {
        request: {
          client_message_id: inputId,
          client_metadata: storedData({
            kind: "morphz.platform-input",
            version: 1,
            source,
          }),
          message: {
            content: {
              encoding: "json",
              value: storedData({
                input_id: inputId,
                workspace_id: source.projectId,
                author_actant_id: source.author.actantId,
              }),
            },
          },
        },
      },
    },
  };
  const reply: TimelineEvent = {
    id: "reply-" + index,
    sequence: index * 2 + 2,
    timestamp: finalAt,
    topic: "chat/reply",
    payload: {
      session_id: sessionId,
      root_turn_id: rootId,
      attempt_id: attemptId,
      text: finalText,
    },
  };
  return [
    {
      entry_id: inputId,
      visible_at: inputAt,
      visible_at_micros: Date.parse(inputAt) * 1000,
      root_turn_id: rootId,
      attempt_id: null,
      display_kind: "input",
      final_event: false,
      event: root,
      root_event: null,
      input_event: root,
    },
    {
      entry_id: "publication:" + attemptId,
      visible_at: firstVisibleAt,
      visible_at_micros: Date.parse(firstVisibleAt) * 1000,
      root_turn_id: rootId,
      attempt_id: attemptId,
      display_kind: "reply",
      final_event: true,
      event: reply,
      root_event: root,
      input_event: root,
    },
  ];
}
function timelineBridge(
  store: WorkspaceStore,
  makeEntries: (
    bridge: RuntimeBridge,
    sessionId: string,
  ) => TimelineFixtureEntry[],
) {
  const bridge = new RuntimeBridge(
    store,
    {
      url: "http://127.0.0.1:1",
      namespace: "timeline-performance-test",
      token: "test",
    },
    undefined,
    true,
    { request: async () => new Response("{}", { status: 404 }) },
  );
  bridge.bindPlatformReadAuthority(async () => ({
    personalDefault: false,
    projectIds: ["project"],
  }));
  let fetches = 0;
  let largestResponse = 0;
  let publicationReads = 0;
  const historyRequests: string[] = [];
  const request = bridge as unknown as {
    request: (path: string) => Promise<unknown>;
  };
  const exactRequest = request.request.bind(bridge);
  request.request = async (path) => {
    if (path.includes("/events/model_public_output_")) {
      publicationReads++;
      return exactRequest(path); // Genuine non-streamed progress has no snapshot.
    }
    assert.ok(path.startsWith("/api/sessions/") && path.includes("/timeline?"));
    fetches++;
    historyRequests.push(path);
    const url = new URL(path, "http://localhost");
    const sessionId = url.pathname.split("/")[3]!;
    const limit = Number(url.searchParams.get("limit") ?? 100);
    const beforeMicros = Number(
      url.searchParams.get("before_time_micros") ?? Infinity,
    );
    const beforeId = url.searchParams.get("before_entry_id") ?? "";
    const textOnly = url.searchParams.get("text_only") === "true";
    if (Number.isFinite(beforeMicros)) assert.equal(textOnly, true);
    const sorted = makeEntries(bridge, sessionId)
      .filter(
        (entry) =>
          !textOnly ||
          entry.event.topic !== "runtime/provider_recovered" ||
          ["text", "error", "message"].some(
            (key) =>
              typeof entry.event.payload[key] === "string" &&
              entry.event.payload[key] !== "",
          ),
      )
      .filter(
        (entry) =>
          entry.visible_at_micros < beforeMicros ||
          (entry.visible_at_micros === beforeMicros &&
            entry.entry_id < beforeId),
      )
      .sort(
        (a, b) =>
          b.visible_at_micros - a.visible_at_micros ||
          b.entry_id.localeCompare(a.entry_id),
      )
      .slice(0, limit);
    largestResponse = Math.max(largestResponse, sorted.length);
    const oldest = sorted.at(-1);
    return {
      entries: sorted.reverse(),
      text_only: textOnly,
      next_before:
        sorted.length === limit && oldest
          ? {
              visible_at_micros: oldest.visible_at_micros,
              entry_id: oldest.entry_id,
            }
          : null,
    };
  };
  return {
    bridge,
    metrics: () => ({ fetches, largestResponse, publicationReads }),
    historyRequests,
  };
}

test("旧消息页通过 Runtime 正文索引跳过恢复状态墙，首屏状态和原消息身份保留", async () => {
  const store = new WorkspaceStore(":memory:", { mode: "transport" });
  const { bridge, historyRequests } = timelineBridge(
    store,
    (value, sessionId) => {
      const old = timelinePair(
        value,
        sessionId,
        0,
        "2026-10-31T00:00:00Z",
        "2026-10-31T00:00:01Z",
        "2026-10-31T00:00:02Z",
        "Earlier readable reply",
      );
      const latest = timelinePair(
        value,
        sessionId,
        1,
        "2026-11-02T00:00:00Z",
        "2026-11-02T00:00:01Z",
        "2026-11-02T00:00:02Z",
        "Latest readable reply",
      );
      const metadata: TimelineFixtureEntry[] = Array.from(
        { length: 4096 },
        (_, index) => {
          const at = new Date(
            Date.parse("2026-11-01T00:00:00Z") + index * 1000,
          ).toISOString();
          const id = "recovery-metadata-" + index;
          return {
            ...old[1]!,
            entry_id: id,
            attempt_id: null,
            display_kind: "progress",
            visible_at: at,
            visible_at_micros: Date.parse(at) * 1000,
            event: {
              id,
              sequence: index + 10,
              timestamp: at,
              topic: "runtime/provider_recovered",
              actor: "Runtime-ProviderRecovery",
              type: "tool_output",
              payload: {
                session_id: sessionId,
                root_turn_id: old[0]!.root_turn_id,
                runtime_force_evaluation: true,
                dependency_id: "provider",
                recovery_event_id: "recovered",
              },
            },
          };
        },
      );
      return [...old, ...metadata, ...latest];
    },
  );
  (bridge as unknown as { state: { connected: boolean } }).state.connected =
    true;
  try {
    const scope = { projectId: "project", conversationId: "conversation" };
    const head = await bridge.platformConversationHistory(scope, localAccess);
    assert.ok(head.inputs.some((input) => input.id === "input-1"));
    assert.ok(
      head.runtime.messages.some((message) => message.providerRecovery),
    );
    assert.ok(head.nextCursor);
    const older = await bridge.platformConversationHistory(scope, localAccess, {
      before: head.nextCursor,
    });
    assert.deepEqual(
      older.inputs.map((input) => input.id),
      ["input-0"],
    );
    assert.deepEqual(
      older.runtime.messages.map((message) => message.text),
      ["Earlier readable reply"],
    );
    assert.equal(older.nextCursor, null);
    assert.equal(
      historyRequests.length,
      3,
      "a metadata wall cannot require one request per invisible page",
    );
    assert.equal(
      new URL(historyRequests[0]!, "http://localhost").searchParams.has(
        "text_only",
      ),
      false,
      "head status is retained",
    );
    assert.ok(
      historyRequests
        .slice(1)
        .every(
          (path) =>
            new URL(path, "http://localhost").searchParams.get("text_only") ===
            "true",
        ),
    );
    const internal = bridge as unknown as {
      request: (path: string) => Promise<unknown>;
    };
    const actual = internal.request.bind(bridge);
    internal.request = async (path) => {
      const response = (await actual(path)) as Record<string, unknown>;
      if (path.includes("text_only=true")) {
        const { text_only: ignored, ...withoutCapability } = response;
        void ignored;
        return withoutCapability;
      }
      return response;
    };
    await assert.rejects(
      bridge.platformConversationHistory(scope, localAccess, {
        before: head.nextCursor,
      }),
      /按正文索引的历史分页/,
    );
  } finally {
    store.close();
  }
});

test("持久对话查找跨过首屏，有界分页可继续，且不写 Host 消息副本", async (t) => {
  const store = new WorkspaceStore(":memory:", { mode: "transport" });
  const retired = forbidLegacySnapshot(store);
  const start = Date.parse("2026-10-10T00:00:00Z");
  const { bridge, metrics } = timelineBridge(store, (value, sessionId) =>
    Array.from({ length: 240 }, (_, index) => {
      const at = new Date(start + index * 1000).toISOString();
      return timelinePair(
        value,
        sessionId,
        index,
        at,
        at,
        at,
        index === 0 ? "TEST [.*] 只存在于最旧回复" : "TEST 已保存回复 " + index,
      );
    }).flat(),
  );
  (bridge as unknown as { state: { connected: boolean } }).state.connected =
    true;
  const saves = t.mock.method(store, "saveRuntimeState");
  try {
    const request = {
      projectId: "project",
      conversationId: "conversation",
      query: "[.*]",
    };
    const first = conversationSearchPageSchema.parse(
      await bridge.searchPlatformConversation(request, localAccess),
    );
    assert.equal(first.scanned, 200);
    assert.deepEqual(first.hits, []);
    assert.ok(first.nextCursor, "未查范围必须可继续，不能冒称全历史无匹配");
    let page = first,
      total = first.scanned;
    const hits: ConversationSearchPage["hits"] = [...first.hits];
    for (let i = 0; page.nextCursor && i < 5; i++) {
      page = conversationSearchPageSchema.parse(
        await bridge.searchPlatformConversation(
          { ...request, before: page.nextCursor },
          localAccess,
        ),
      );
      total += page.scanned;
      hits.push(...page.hits);
    }
    assert.equal(page.nextCursor, null);
    assert.equal(total, 480);
    assert.deepEqual(
      hits.map((hit) => hit.messageId),
      ["publication:attempt-0"],
    );
    assert.equal(hits[0]!.kind, "reply");
    assert.equal(hits[0]!.conversationId, "conversation");
    assert.ok(metrics().largestResponse <= 100);
    assert.equal(saves.mock.callCount(), 0);
    assert.equal(retired.calls(), 0);
    // A common word can fill a complete page without exceeding the typed bound.
    assert.equal(
      conversationSearchPageSchema.parse(
        await bridge.searchPlatformConversation(
          { ...request, query: "TEST" },
          localAccess,
        ),
      ).hits.length,
      100,
    );
  } finally {
    retired.restore();
    store.close();
  }
});

test("对话查找每个窗口和返回前检查授权，撤权不泄露已积累匹配", async () => {
  const store = new WorkspaceStore(":memory:", { mode: "transport" });
  const at = "2026-10-10T00:00:00.000Z";
  const { bridge, metrics } = timelineBridge(store, (value, sessionId) =>
    timelinePair(value, sessionId, 0, at, at, at, "TEST 权限匹配"),
  );
  (bridge as unknown as { state: { connected: boolean } }).state.connected =
    true;
  const request = {
    projectId: "project",
    conversationId: "conversation",
    query: "TEST",
  };
  let checks = 0;
  bridge.bindPlatformReadAuthority(async () => {
    checks++;
    if (checks > 1) throw new Error("authorization revoked");
    return { personalDefault: false, projectIds: ["project"] };
  });
  try {
    await assert.rejects(
      bridge.searchPlatformConversation(request, localAccess),
      /authorization revoked/,
    );
    assert.equal(checks, 2);
    checks = 0;
    bridge.bindPlatformReadAuthority(async () => ({
      personalDefault: false,
      projectIds: ++checks === 1 ? ["project"] : [],
    }));
    await assert.rejects(
      bridge.searchPlatformConversation(request, localAccess),
      (error: unknown) =>
        error instanceof Error &&
        Reflect.get(error, "code") === "forbidden" &&
        /授权已变化/.test(error.message),
    );
    const reads = metrics().fetches;
    bridge.bindPlatformReadAuthority(async () => {
      throw new Error("scope forbidden");
    });
    await assert.rejects(
      bridge.searchPlatformConversation(request, localAccess),
      /scope forbidden/,
    );
    assert.equal(metrics().fetches, reads, "拒绝的 scope 不读取 Runtime");
  } finally {
    store.close();
  }
});

test("查找取消／身份变化停止后续读取；断线报错而非无结果", async (t) => {
  const store = new WorkspaceStore(":memory:", { mode: "transport" });
  const at = "2026-10-10T00:00:00.000Z";
  const { bridge, metrics } = timelineBridge(store, (value, sessionId) =>
    timelinePair(value, sessionId, 0, at, at, at, "TEST 回复"),
  );
  const state = (bridge as unknown as { state: { connected: boolean } }).state;
  const request = {
    projectId: "project",
    conversationId: "conversation",
    query: "TEST",
  };
  try {
    await assert.rejects(
      bridge.searchPlatformConversation(request, localAccess),
      /连接中断/,
    );
    state.connected = true;
    const reads = metrics().fetches;
    let activeChecks = 0;
    await assert.rejects(
      bridge.searchPlatformConversation(request, localAccess, () => {
        if (++activeChecks === 2) throw new Error("identity changed");
      }),
      /identity changed/,
    );
    assert.equal(metrics().fetches, reads + 1);
    t.mock.method(
      bridge as unknown as { request: () => Promise<unknown> },
      "request",
      async () => {
        throw new Error("Runtime unavailable");
      },
    );
    await assert.rejects(
      bridge.searchPlatformConversation(request, localAccess),
      /Runtime unavailable/,
    );
  } finally {
    store.close();
  }
});

test("持久进度恢复真实分支身份，公共契约不剥掉threadId且未知旧记录不猜归属", async () => {
  const store = new WorkspaceStore(":memory:");
  const stamp = "2026-10-09T00:00:00.000Z";
  let hasThreadIdentity = true;
  const { bridge, metrics } = timelineBridge(store, (value, sessionId) => {
    const entries = timelinePair(
      value,
      sessionId,
      0,
      stamp,
      stamp,
      stamp,
      "原始进度",
    );
    const progress = entries[1]!;
    progress.entry_id = "TEST-original-progress";
    progress.attempt_id = null;
    progress.display_kind = "progress";
    progress.event.topic = "chat/progress";
    if (hasThreadIdentity)
      progress.event.payload.thread_id = "TEST-original-thread";
    return entries;
  });
  try {
    const history = await bridge.platformConversationHistory(
      { projectId: "project", conversationId: "conversation" },
      localAccess,
    );
    const runtime = conversationRuntimeSchema.parse(history.runtime);
    assert.equal(runtime.messages[0]!.threadId, "TEST-original-thread");
    assert.equal(runtime.messages[0]!.kind, "progress");
    assert.equal(runtime.messages[0]!.text, "原始进度");
    assert.equal(runtime.messages[0]!.rootId, "root-0");
    const { threadId: _threadId, ...legacy } = runtime.messages[0]!;
    assert.equal(
      conversationRuntimeSchema.parse({ ...runtime, messages: [legacy] })
        .messages[0]!.threadId,
      undefined,
    );
    hasThreadIdentity = false;
    const oldHistory = await bridge.platformConversationHistory(
      { projectId: "project", conversationId: "conversation" },
      localAccess,
    );
    assert.equal(oldHistory.runtime.messages[0]!.threadId, undefined);
    assert.equal(oldHistory.runtime.messages[0]!.text, "原始进度");
    assert.equal(
      metrics().publicationReads,
      2,
      "each non-streamed progress uses one bounded 404 point lookup",
    );
  } finally {
    store.close();
  }
});

test("持久恢复状态来自精确 Runtime 事件，保留真实时间；普通进度文字不伪造重试", async () => {
  const store = new WorkspaceStore(":memory:", { mode: "transport" });
  const stamp = "2026-10-13T00:00:00.000Z";
  const recoveredAt = "2026-10-13T00:00:03.000Z";
  const { bridge, metrics } = timelineBridge(store, (value, sessionId) => {
    return [0, 1].flatMap((index) => {
      const entries = timelinePair(
        value,
        sessionId,
        index,
        stamp,
        stamp,
        recoveredAt,
        index ? "普通进度里说 provider_wait" : "模型服务正在恢复",
      );
      const progress = entries[1]!;
      progress.display_kind = "progress";
      progress.event.topic = "chat/progress";
      progress.event.payload.thread_id = `thread-${index}`;
      if (!index) progress.event.payload.disposition = "provider_wait";
      return entries;
    });
  });
  try {
    const history = await bridge.platformConversationHistory(
      { projectId: "project", conversationId: "conversation" },
      localAccess,
    );
    const messages = conversationRuntimeSchema.parse(history.runtime).messages;
    const recovery = messages.find((m) => m.inputId === "input-0")!;
    assert.equal(recovery.kind, "progress");
    assert.equal(recovery.createdAt, stamp);
    assert.deepEqual(recovery.providerRecovery, {
      startedAt: recoveredAt,
      phase: "waiting",
      reason: "unknown",
    });
    assert.equal(recovery.rootId, "root-0");
    assert.equal(recovery.threadId, "thread-0");
    assert.equal(
      messages.find((m) => m.inputId === "input-1")!.providerRecovery,
      undefined,
    );
    assert.equal(metrics().fetches, 1);
    assert.equal(
      metrics().publicationReads,
      1,
      "provider recovery does not read a model-publication snapshot",
    );
  } finally {
    store.close();
  }
});

test("历史分页读取 Runtime 索引，不写 Host 本机消息副本", async (t) => {
  const store = new WorkspaceStore(":memory:");
  const count = 200;
  const start = Date.parse("2026-09-28T00:00:00.000Z");
  const { bridge, metrics } = timelineBridge(store, (value, sessionId) =>
    Array.from({ length: count }, (_, index) => {
      const at = new Date(start + index * 1000).toISOString();
      return timelinePair(
        value,
        sessionId,
        index,
        at,
        new Date(start + index * 1000 + 200).toISOString(),
        new Date(start + index * 1000 + 300).toISOString(),
        "回复 " + index,
      );
    }).flat(),
  );
  const save = t.mock.method(store, "saveRuntimeState");
  try {
    const scope = { projectId: "project", conversationId: "conversation" };
    const first = await bridge.platformConversationHistory(scope, localAccess);
    assert.equal(first.inputs.length + first.runtime.messages.length, 100);
    assert.ok(first.nextCursor);
    const second = await bridge.platformConversationHistory(
      scope,
      localAccess,
      {
        before: first.nextCursor!,
      },
    );
    assert.equal(second.inputs.length + second.runtime.messages.length, 100);
    assert.equal(
      new Set(
        [...first.inputs, ...second.inputs]
          .map((item) => item.id)
          .concat(
            [...first.runtime.messages, ...second.runtime.messages].map(
              (item) => item.id,
            ),
          ),
      ).size,
      200,
    );
    assert.equal(save.mock.callCount(), 0);
    assert.equal(metrics().largestResponse, 100);
    assert.deepEqual(
      (await bridge.platformConversationHistory(scope, localAccess)).runtime
        .messages,
      first.runtime.messages,
    );
    assert.equal(save.mock.callCount(), 0);
  } finally {
    store.close();
  }
});

test("大量不可见 Runtime 消息不会使一次历史翻页无界扫描", async () => {
  const store = new WorkspaceStore(":memory:");
  const start = Date.parse("2026-09-28T00:00:00.000Z");
  const { bridge, metrics } = timelineBridge(store, (value, sessionId) => [
    ...timelinePair(
      value,
      sessionId,
      0,
      new Date(start).toISOString(),
      new Date(start + 200).toISOString(),
      new Date(start + 300).toISOString(),
      "可见回复",
    ),
    ...Array.from({ length: 450 }, (_, index) => {
      const at = start + (index + 1) * 1000;
      return timelinePair(
        value,
        sessionId,
        index + 1,
        new Date(at).toISOString(),
        new Date(at + 200).toISOString(),
        new Date(at + 300).toISOString(),
        "已撤权项目回复",
        "revoked-project",
      );
    }).flat(),
  ]);
  try {
    const scope = { projectId: "project", conversationId: "conversation" };
    const sessionId = (
      bridge as unknown as {
        objectSessionId: (
          projectId: string,
          conversationId: string,
          sharedDefault: boolean,
        ) => string;
      }
    ).objectSessionId(scope.projectId, scope.conversationId, false);
    (
      bridge as unknown as {
        state: { deliveries: unknown[] };
      }
    ).state.deliveries.push({
      inputId: "pending-old",
      sessionId,
      rootId: null,
      state: "queued",
      error: null,
      cancelRequested: false,
      request: {},
      platformSource: {
        projectId: scope.projectId,
        conversationId: scope.conversationId,
        targetActantId: "morphz-agent",
        author: localAccess,
        createdAt: new Date(start + 500).toISOString(),
        body: "待投递输入",
        sharedDefault: false,
      },
    });
    const first = await bridge.platformConversationHistory(scope, localAccess, {
      limit: 2,
    });
    assert.equal(first.inputs.length + first.runtime.messages.length, 0);
    assert.ok(first.nextCursor, "未扫描的旧记录必须有可继续使用的游标");
    assert.ok(metrics().fetches <= 8, "单次请求最多读取八个 Runtime 页");

    const second = await bridge.platformConversationHistory(
      scope,
      localAccess,
      { before: first.nextCursor!, limit: 2 },
    );
    assert.deepEqual(
      second.inputs.map((input) => input.id),
      ["pending-old"],
    );
    assert.deepEqual(
      second.runtime.messages.map((message) => message.text),
      ["可见回复"],
    );
    assert.ok(second.nextCursor);
    const third = await bridge.platformConversationHistory(scope, localAccess, {
      before: second.nextCursor!,
      limit: 2,
    });
    assert.deepEqual(
      third.inputs.map((input) => input.id),
      ["input-0"],
    );
    assert.equal(third.nextCursor, null);
  } finally {
    store.close();
  }
});

test("有界历史按首次显示时间分页，迟到回复不插回旧输入", async () => {
  const store = new WorkspaceStore(":memory:");
  const start = Date.parse("2026-09-28T00:00:00.000Z");
  const { bridge } = timelineBridge(store, (value, sessionId) => [
    ...timelinePair(
      value,
      sessionId,
      0,
      new Date(start + 1000).toISOString(),
      new Date(start + 3000).toISOString(),
      new Date(start + 4000).toISOString(),
      "迟到的回复",
    ),
    ...timelinePair(
      value,
      sessionId,
      1,
      new Date(start + 2000).toISOString(),
      new Date(start + 2500).toISOString(),
      new Date(start + 2600).toISOString(),
      "较新的回复",
    ).slice(0, 1),
  ]);
  try {
    const scope = { projectId: "project", conversationId: "conversation" };
    const latest = await bridge.platformConversationHistory(
      scope,
      localAccess,
      {
        limit: 2,
      },
    );
    assert.deepEqual(
      latest.runtime.messages.map((message) => message.text),
      ["迟到的回复"],
    );
    assert.deepEqual(
      latest.inputs.map((input) => input.id),
      ["input-1"],
    );
    assert.ok(latest.nextCursor);
    const earlier = await bridge.platformConversationHistory(
      scope,
      localAccess,
      {
        before: latest.nextCursor!,
        limit: 2,
      },
    );
    assert.deepEqual(
      earlier.inputs.map((input) => input.id),
      ["input-0"],
    );
    assert.deepEqual(earlier.runtime.messages, []);
    assert.equal(earlier.nextCursor, null);
  } finally {
    store.close();
  }
});

test("历史游标保留微秒精度，同一毫秒内不漏消息", async () => {
  const store = new WorkspaceStore(":memory:");
  const epoch = Date.parse("2026-09-28T00:00:00Z") * 1000;
  const { bridge } = timelineBridge(store, (value, sessionId) => {
    const pair = timelinePair(
      value,
      sessionId,
      0,
      "2026-09-28T00:00:00.123456Z",
      "2026-09-28T00:00:00.123789Z",
      "2026-09-28T00:00:00.124000Z",
      "同一毫秒内的回复",
    );
    pair[0]!.visible_at_micros = epoch + 123456;
    pair[1]!.visible_at_micros = epoch + 123789;
    return pair;
  });
  try {
    const scope = { projectId: "project", conversationId: "conversation" };
    const latest = await bridge.platformConversationHistory(
      scope,
      localAccess,
      {
        limit: 1,
      },
    );
    assert.equal(latest.runtime.messages[0]?.text, "同一毫秒内的回复");
    assert.ok(latest.nextCursor);
    const earlier = await bridge.platformConversationHistory(
      scope,
      localAccess,
      {
        before: latest.nextCursor!,
        limit: 1,
      },
    );
    assert.deepEqual(
      earlier.inputs.map((item) => item.id),
      ["input-0"],
    );
    assert.equal(earlier.nextCursor, null);
  } finally {
    store.close();
  }
});

test("长历史分页有界，流式首次显示时间与最终正文共用一个发布 ID", async () => {
  const store = new WorkspaceStore(":memory:");
  const count = 130;
  const start = Date.parse("2026-09-28T00:00:00.000Z");
  const { bridge, metrics } = timelineBridge(store, (value, sessionId) =>
    Array.from({ length: count }, (_, index) => {
      const at = start + index * 1000;
      return timelinePair(
        value,
        sessionId,
        index,
        new Date(at).toISOString(),
        new Date(at + 200).toISOString(),
        new Date(at + 300).toISOString(),
        "回复 " + index + " 阶段 1",
      );
    }).flat(),
  );
  try {
    const seen: Array<{ id: string; createdAt: string }> = [];
    let before: { createdAt: string; id: string } | undefined;
    for (let pageNumber = 0; pageNumber < 8; pageNumber++) {
      const page = await bridge.platformConversationHistory(
        { projectId: "project", conversationId: "conversation" },
        localAccess,
        { limit: 37, ...(before ? { before } : {}) },
      );
      assert.ok(page.inputs.length + page.runtime.messages.length <= 37);
      for (const message of page.runtime.messages)
        assert.match(message.text, /阶段 1$/);
      seen.push(
        ...page.inputs.map(({ id, createdAt }) => ({ id, createdAt })),
        ...page.runtime.messages.map(({ id, createdAt }) => ({
          id,
          createdAt,
        })),
      );
      if (!page.nextCursor) break;
      before = page.nextCursor;
    }
    assert.equal(seen.length, count * 2);
    assert.equal(new Set(seen.map(({ id }) => id)).size, count * 2);
    for (let index = 0; index < count; index++) {
      assert.ok(seen.some(({ id }) => id === "input-" + index));
      assert.ok(
        seen.some(
          ({ id, createdAt }) =>
            id === "publication:attempt-" + index &&
            createdAt === new Date(start + index * 1000 + 200).toISOString(),
        ),
      );
    }
    assert.equal(metrics().largestResponse, 100);
  } finally {
    store.close();
  }
});

test("仅本机保存且无 delivery 的消息才展示「已保存 · 未发送」，Runtime 已接收输入不误显示发送按钮", () => {
  assert.deepEqual(
    unsentLocalInputAction({
      delivery: undefined,
      localInput: true,
      hasSubmission: false,
      configured: true,
    }),
    { statusLabel: "已保存 · 未发送", actionLabel: "发送这条消息" },
  );
  assert.deepEqual(
    unsentLocalInputAction({
      delivery: undefined,
      localInput: false,
      hasSubmission: false,
      configured: true,
    }),
    { statusLabel: "", actionLabel: null },
  );
  assert.deepEqual(
    unsentLocalInputAction({
      delivery: {
        inputId: "input-retry",
        state: "failed",
        error: "网络超时",
        retryable: true,
        cancelRequested: false,
        cancellable: false,
      } as any,
      localInput: false,
      hasSubmission: false,
      configured: true,
    }),
    { statusLabel: "", actionLabel: "重试发送" },
  );
});

test("observePlatformConversation 带失效观察时复用授权缓存，并在失效后立即重检撤权", async (t) => {
  type Options = ConstructorParameters<typeof ConversationFeed>[0];
  let feedOptions!: Options;
  t.mock.method(
    ConversationFeed.prototype,
    "sync",
    async function (this: ConversationFeed) {
      feedOptions = (this as unknown as { options: Options }).options;
    },
  );
  const store = new WorkspaceStore(":memory:", { mode: "transport" });
  const bridge = new RuntimeBridge(
    store,
    {
      url: "http://127.0.0.1:1",
      namespace: "cache-test",
      token: "test",
    },
    undefined,
    false,
  );
  let readable = true;
  let authorizations = 0;
  let publications = 0;
  let failures = 0;
  let heldRead: { started(): void; release: Promise<void> } | undefined;
  let triggerInvalidation: (() => void) | undefined;
  let settle: (() => void) | undefined;
  bridge.bindPlatformReadAuthority(async () => {
    authorizations++;
    const granted = readable;
    const held = heldRead;
    if (held) {
      heldRead = undefined;
      held.started();
      await held.release;
    }
    if (!granted) throw new Error("authorization revoked");
    return { personalDefault: false, projectIds: ["project"] };
  });
  const runtime = bridge as unknown as {
    request: (path: string) => Promise<unknown>;
  };
  t.mock.method(runtime, "request", async (path: string) => {
    const url = new URL(path, "http://localhost");
    const sessionId = url.pathname.split("/")[3]!;
    if (url.pathname.endsWith("/timeline"))
      return { entries: [], next_before: null };
    if (url.pathname.endsWith("/events"))
      return { latest_sequence: 10, events: [] };
    if (url.pathname.endsWith("/events/root-0"))
      return {
        event: timelinePair(
          bridge,
          sessionId,
          0,
          "2026-10-15T00:00:00.000Z",
          "2026-10-15T00:00:00.100Z",
          "2026-10-15T00:00:00.200Z",
          "流式片段",
        )[0]!.event,
      };
    throw new Error("unexpected request: " + path);
  });
  const waitSettle = (fn: () => void) =>
    new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Publication did not settle")),
        2000,
      );
      settle = () => {
        clearTimeout(timer);
        resolve();
      };
      fn();
    });
  const close = await bridge.observePlatformConversation(
    { projectId: "project", conversationId: "conversation" },
    localAccess,
    () => {
      publications++;
      settle?.();
    },
    () => {
      failures++;
      settle?.();
    },
    async (wake) => {
      triggerInvalidation = wake;
      return () => {};
    },
  );
  try {
    const before = authorizations;
    for (let i = 0; i < 5; i++) {
      await waitSettle(() =>
        feedOptions.changed({
          connected: true,
          messages: [
            {
              id: "stream:attempt-0",
              rootId: "root-0",
              inputId: null,
              projectId: "project",
              conversationId: "conversation",
              artifactId: null,
              kind: "reply",
              text: "片段 " + i,
              streaming: true,
              createdAt: "2026-10-15T00:00:00.100Z",
            },
          ],
        }),
      );
    }
    assert.equal(publications, 5);
    assert.equal(
      authorizations,
      before,
      "streaming deltas must reuse cached grant when observeChanges is active",
    );
    triggerInvalidation?.();
    let release!: () => void, started!: () => void;
    const observedInFlight = new Promise<void>((resolve) => { started = resolve; });
    heldRead = { started, release: new Promise<void>((resolve) => { release = resolve; }) };
    const staleRead = Promise.resolve(feedOptions.authorize());
    void staleRead.catch(() => {});
    await observedInFlight;
    readable = false;
    triggerInvalidation?.();
    release();
    await assert.rejects(
      staleRead,
      /authorization revoked/,
      "the late result from an older authorization read cannot clear a new revocation",
    );
    await waitSettle(() =>
      feedOptions.changed({
        connected: true,
        messages: [
          {
            id: "stream:attempt-0",
            rootId: "root-0",
            inputId: null,
            projectId: "project",
            conversationId: "conversation",
            artifactId: null,
            kind: "reply",
            text: "撤权后不得发布",
            streaming: true,
            createdAt: "2026-10-15T00:00:00.100Z",
          },
        ],
      }),
    );
    assert.equal(publications, 5);
    assert.equal(failures, 1);
  } finally {
    close();
    await bridge.stop();
    store.close();
  }
});

test("platformMessageSource 为 publication 引用返回所有已验证时间边界", async () => {
  const store = new WorkspaceStore(":memory:", { mode: "transport" });
  const bridge = new RuntimeBridge(
    store,
    {
      url: "http://127.0.0.1:1",
      namespace: "quote-ts-test",
      token: "test",
    },
    undefined,
    false,
  );
  bridge.bindPlatformReadAuthority(async () => ({
    personalDefault: false,
    projectIds: ["project"],
  }));
  const firstVisibleAt = "2026-10-15T00:00:01.000000Z";
  const visibleAt = "2026-10-15T00:00:03.000000Z";
  const eventTimestamp = "2026-10-15T00:00:04.500000Z";
  const sessionId = (
    bridge as unknown as {
      objectSessionId(
        projectId: string,
        conversationId: string,
        personalDefault: boolean,
      ): string;
    }
  ).objectSessionId("project", "conversation", false);
  const [inputEntry, replyEntry] = timelinePair(
    bridge,
    sessionId,
    0,
    "2026-10-15T00:00:00.000000Z",
    visibleAt,
    eventTimestamp,
    "已验证的正文引用内容",
  );
  const runtime = bridge as unknown as {
    request: (path: string) => Promise<unknown>;
  };
  runtime.request = async (path: string) => {
    if (path.includes("/messages/by-client-id/"))
      return { event: inputEntry!.event };
    if (path.includes("/timeline/entries/publication%3Aattempt-0"))
      return { entry: replyEntry };
    if (path.includes("/events/model_public_output_attempt-0"))
      return {
        input_event: inputEntry!.event,
        event: {
          id: "model_public_output_attempt-0",
          sequence: 2,
          timestamp: eventTimestamp,
          topic: "runtime/model_public_output",
          payload: {
            root_turn_id: "root-0",
            publication_key: "attempt-0",
            attempt_id: "attempt-0",
            first_visible_at: firstVisibleAt,
            text: "已验证的正文引用内容",
          },
        },
      };
    if (path.endsWith("/events/root-0"))
      return { event: inputEntry!.event };
    throw new Error("unexpected path: " + path);
  };
  try {
    for (const allowedTs of [firstVisibleAt, visibleAt, eventTimestamp]) {
      const source = await bridge.platformMessageSource(
        { projectId: "project", conversationId: "conversation" },
        localAccess,
        "publication:attempt-0",
        "input-0",
        allowedTs,
      );
      assert.ok(source);
      assert.equal(source.createdAt, allowedTs);
    }
    const spoofed = await bridge.platformMessageSource(
      { projectId: "project", conversationId: "conversation" },
      localAccess,
      "publication:attempt-0",
      "input-0",
      "2026-10-15T00:00:59.000000Z",
    );
    assert.ok(spoofed);
    assert.equal(spoofed.createdAt, firstVisibleAt);
  } finally {
    await bridge.stop();
    store.close();
  }
});

test("platformMessageSource 支持引用 runtime/dialogue_interrupted（publication 与 stream 回退）并拒绝伪造与空文本", async () => {
  const store = new WorkspaceStore(":memory:", { mode: "transport" });
  const bridge = new RuntimeBridge(
    store,
    {
      url: "http://127.0.0.1:1",
      namespace: "quote-interrupted-test",
      token: "test",
    },
    undefined,
    false,
  );
  bridge.bindPlatformReadAuthority(async () => ({
    personalDefault: false,
    projectIds: ["project"],
  }));
  const firstVisibleAt = "2026-10-15T00:00:01.123456789Z";
  const visibleAt = "2026-10-15T00:00:01.123456Z";
  const eventTimestamp = "2026-10-15T00:00:05.000000Z";
  const sessionId = (
    bridge as unknown as {
      objectSessionId(
        projectId: string,
        conversationId: string,
        personalDefault: boolean,
      ): string;
    }
  ).objectSessionId("project", "conversation", false);
  const inputEvent = timelinePair(
    bridge,
    sessionId,
    0,
    "2026-10-15T00:00:00.000000Z",
    visibleAt,
    eventTimestamp,
    "ignored",
  )[0]!;
  let interruptedText = "已公开的被打断回复片段。";
  let internalOutput = false;
  const runtime = bridge as unknown as {
    request: (path: string) => Promise<unknown>;
  };
  const makeInterruptedEntry = () => ({
    entry_id: "publication:attempt-int",
    sequence: 2,
    visible_at: visibleAt,
    visible_at_micros: Date.parse(visibleAt) * 1000,
    display_kind: "reply" as const,
    final_event: true,
    root_turn_id: "root-0",
    attempt_id: "attempt-int",
    input_event: inputEvent.event,
    root_event: inputEvent.event,
    event: {
      id: "interrupted_reply_user-1",
      sequence: 2,
      timestamp: eventTimestamp,
      topic: "runtime/dialogue_interrupted",
      payload: {
        session_id: sessionId,
        root_turn_id: "root-0",
        attempt_id: "attempt-int",
        publication_key: "attempt-int",
        first_visible_at: firstVisibleAt,
        text: interruptedText,
        complete: false,
        disposition: "interrupted",
        ...(internalOutput ? { model_output_visibility: "internal" } : {}),
      },
    },
  });
  runtime.request = async (path: string) => {
    if (path.includes("/messages/by-client-id/"))
      return { event: inputEvent.event };
    if (path.includes("/timeline/entries/publication%3Aattempt-int"))
      return { entry: makeInterruptedEntry() };
    if (path.includes("/events/model_public_output_attempt-int"))
      throw new Error("HTTP 404");
    if (path.endsWith("/events/root-0"))
      return { event: inputEvent.event };
    throw new Error("unexpected path: " + path);
  };
  // Import UpstreamError dynamically or override platformPublicOutput to simulate 404 cleanly:
  const bridgeAny = bridge as unknown as {
    platformPublicOutput: () => Promise<null>;
  };
  bridgeAny.platformPublicOutput = async () => null;
  try {
    for (const allowedTs of [firstVisibleAt, visibleAt, eventTimestamp]) {
      const source = await bridge.platformMessageSource(
        { projectId: "project", conversationId: "conversation" },
        localAccess,
        "publication:attempt-int",
        "input-0",
        allowedTs,
      );
      assert.ok(source);
      assert.equal(source.text, interruptedText);
      assert.equal(source.createdAt, allowedTs);
    }
    const streamSource = await bridge.platformMessageSource(
      { projectId: "project", conversationId: "conversation" },
      localAccess,
      "stream:attempt-int",
      "input-0",
      firstVisibleAt,
    );
    assert.ok(streamSource);
    assert.equal(streamSource.text, interruptedText);
    assert.equal(streamSource.createdAt, firstVisibleAt);

    const wrongInput = await bridge.platformMessageSource(
      { projectId: "project", conversationId: "conversation" },
      localAccess,
      "publication:attempt-int",
      "other-input",
      visibleAt,
    );
    assert.equal(wrongInput, null);

    interruptedText = "";
    assert.equal(
      await bridge.platformMessageSource(
        { projectId: "project", conversationId: "conversation" },
        localAccess,
        "publication:attempt-int",
        "input-0",
        visibleAt,
      ),
      null,
    );

    interruptedText = "内部隐藏输出";
    internalOutput = true;
    assert.equal(
      await bridge.platformMessageSource(
        { projectId: "project", conversationId: "conversation" },
        localAccess,
        "publication:attempt-int",
        "input-0",
        visibleAt,
      ),
      null,
    );
  } finally {
    await bridge.stop();
    store.close();
  }
});

test("定时引用仅匹配当前授权消息页上的精确 Runtime 输入，已取消安排不进入活动列表", async () => {
  const store = new WorkspaceStore(":memory:", { mode: "transport" });
  const at = "2026-10-01T10:30:00.000Z";
  const { bridge } = timelineBridge(store, (runtime, sessionId) =>
    timelinePair(
      runtime,
      sessionId,
      1,
      at,
      at,
      at,
      "文本并不是定时任务的创建凭据",
    ),
  );
  const port = bridge as unknown as {
    request: (path: string) => Promise<unknown>;
    state: { connected: boolean };
  };
  port.state.connected = true;
  const request = port.request;
  const reads: string[] = [];
  port.request = async (path) => {
    if (!path.includes("/scheduler?")) return request(path);
    reads.push(path);
    const record = {
      id: "timer-one",
      source_turn_id: "root-1",
      not_before: at,
      status: "cancelled",
    };
    return {
      context_id: "mw-context-timeline-performance-test",
      schedules: [
        record,
        { ...record, id: "other-principal", source_turn_id: "root-2" },
        { ...record, id: "internal", not_before: null },
      ],
    };
  };
  const scope = { projectId: "project", conversationId: "conversation" };
  try {
    await bridge.platformConversationHistory(scope, localAccess);
    assert.deepEqual(reads, []);
    const page = await bridge.platformConversationHistory(scope, localAccess, {
      includeTimerLinks: true,
    });
    assert.deepEqual(
      [...(page.timerLinks ?? [])],
      [["input-1", ["timer-one"]]],
    );
    assert.equal(reads.length, 1);
    assert.match(
      reads[0]!,
      /collection=schedules.*include_terminal=true.*include_job_details=false.*limit=200/,
    );
    assert.equal(page.runtime.activity?.schedules?.length ?? 0, 0);
    port.request = async (path) =>
      path.includes("/scheduler?")
        ? {
            context_id: "another-context",
            schedules: [
              { id: "leak", source_turn_id: "root-1", not_before: at },
            ],
          }
        : request(path);
    assert.equal(
      (
        await bridge.platformConversationHistory(scope, localAccess, {
          includeTimerLinks: true,
        })
      ).timerLinks,
      undefined,
    );
  } finally {
    store.close();
  }
});
