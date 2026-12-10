import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  applyLiveRuntimeProjection,
  buildStructuralNavigationKey,
  mergeRuntimeDeliveries,
  retainRuntimeAfterNavigationConflict,
} from "../apps/web/src/data/runtime-status-projection.js";
import {
  disconnectedRuntime,
  type ConversationRuntime,
} from "../packages/core/src/conversation.js";
import {
  runtimeStatusFrameSchema,
  runtimeStatusScopeSchema,
} from "../packages/core/src/runtime-status-stream.js";

function baseRuntime(
  overrides: Partial<ConversationRuntime> = {},
): ConversationRuntime {
  return {
    ...disconnectedRuntime,
    configured: true,
    connected: true,
    model: "deepseek-flash",
    messages: [
      {
        id: "msg-1",
        projectId: "proj-1",
        conversationId: "conv-1",
        artifactId: null,
        inputId: "input-1",
        rootId: "root-1",
        text: "working...",
        createdAt: "2026-12-08T12:00:00.000Z",
        kind: "reply",
      },
    ],
    deliveries: [
      {
        inputId: "input-0",
        state: "completed",
        error: null,
        retryable: false,
      },
      {
        inputId: "input-1",
        state: "running",
        error: null,
        retryable: false,
        cancellable: true,
      },
    ],
    activity: {
      available: true,
      truncated: false,
      openWorkComplete: true,
      delegationsAvailable: true,
      readScopes: [
        {
          contextId: "ctx-1",
          currentAvailable: true,
          historyAvailable: true,
        },
      ],
      threads: [
        {
          id: "thread-1",
          kind: "execution",
          projectId: "proj-1",
          conversationId: "conv-1",
          inputId: "input-1",
          rootId: "root-1",
          sessionId: "sess-1",
          contextId: "ctx-1",
          title: "测试任务",
          phase: "running",
          lifecycle: "open",
          revision: 1,
          updatedAt: "2026-12-08T12:00:00.000Z",
        },
      ],
    },
    ...overrides,
  };
}

test("buildStructuralNavigationKey ignores live runtime status while keeping catalog/history identity", () => {
  const shared = {
    boot: { centerId: "c1", principalId: "p1", csrfToken: "t1" },
    catalogVersion: 7,
    revisions: { projects: 1, conversations: 2, tasks: 3, access: 4 },
    historyVersion: "a".repeat(64),
    activityByProject: { "proj-1": "2026-12-08T12:00:00.000Z" },
    instances: [],
    preferences: { view: "conversation" },
    contentScope: undefined,
    recentContentIds: ["doc-1"],
    requestedScope: { projectId: "proj-1", conversationId: "conv-1" },
    savedInputIds: ["input-1"],
  };
  assert.equal(
    buildStructuralNavigationKey(shared),
    buildStructuralNavigationKey({ ...shared }),
  );
  assert.notEqual(
    buildStructuralNavigationKey(shared),
    buildStructuralNavigationKey({ ...shared, catalogVersion: 8 }),
  );
  assert.notEqual(
    buildStructuralNavigationKey(shared),
    buildStructuralNavigationKey({
      ...shared,
      historyVersion: "b".repeat(64),
    }),
  );
});

test("mergeRuntimeDeliveries updates active deliveries by inputId without dropping prior records", () => {
  const previous = baseRuntime().deliveries;
  const incoming: ConversationRuntime["deliveries"] = [
    {
      inputId: "input-1",
      state: "completed",
      error: null,
      retryable: false,
    },
    {
      inputId: "input-2",
      state: "running",
      error: null,
      retryable: false,
      cancellable: true,
    },
  ];
  const merged = mergeRuntimeDeliveries(previous, incoming);
  assert.deepEqual(
    merged.map((d) => [d.inputId, d.state]),
    [
      ["input-0", "completed"],
      ["input-1", "completed"],
      ["input-2", "running"],
    ],
  );
  assert.equal(mergeRuntimeDeliveries(previous, []), previous);
});

test("applyLiveRuntimeProjection projects latest activity/deliveries, keeps messages, and preserves real backend unavailability", () => {
  const previous = {
    workspace: { revision: 12 },
    runtime: baseRuntime(),
  };
  const next = applyLiveRuntimeProjection(
    previous,
    baseRuntime({
      messages: [],
      deliveries: [
        {
          inputId: "input-1",
          state: "completed",
          error: null,
          retryable: false,
        },
      ],
      activity: {
        available: true,
        truncated: false,
        openWorkComplete: true,
        delegationsAvailable: true,
        readScopes: [
          {
            contextId: "ctx-1",
            currentAvailable: true,
            historyAvailable: true,
          },
        ],
        threads: [
          {
            ...previous.runtime.activity!.threads[0]!,
            lifecycle: "completed",
            phase: "completed",
            revision: 2,
          },
        ],
      },
    }),
  );
  assert.equal(next.workspace, previous.workspace);
  assert.deepEqual(next.runtime.messages, previous.runtime.messages);
  assert.equal(next.runtime.activity?.threads[0]?.lifecycle, "completed");
  assert.deepEqual(
    next.runtime.deliveries.map((d) => [d.inputId, d.state]),
    [
      ["input-0", "completed"],
      ["input-1", "completed"],
    ],
  );

  // Genuine server-reported unavailability must be surfaced faithfully, never masked.
  const unavailable = applyLiveRuntimeProjection(
    previous,
    baseRuntime({
      connected: true,
      activity: {
        available: false,
        truncated: false,
        delegationsAvailable: false,
        readScopes: [
          {
            contextId: "ctx-1",
            currentAvailable: false,
            historyAvailable: false,
          },
        ],
        threads: [],
      },
    }),
  );
  assert.equal(unavailable.runtime.activity?.available, false);
  assert.equal(unavailable.runtime.activity?.delegationsAvailable, false);
  assert.equal(
    unavailable.runtime.activity?.readScopes?.[0]?.currentAvailable,
    false,
  );
});

test("a bounded push cannot erase the opened terminal-history page or treat omitted open work as current", () => {
  const before = baseRuntime();
  const open = before.activity!.threads[0]!;
  const terminal = { ...open, id: "paged-terminal", contextId: "paged-context", lifecycle: "completed", phase: "completed" };
  const accepted = baseRuntime({ activity: {
    ...before.activity!,
    threads: [open, terminal],
    readScopes: [{ contextId: "paged-context", currentAvailable: true, historyAvailable: true }],
  } });
  const pushed = baseRuntime({ activity: {
    ...before.activity!,
    projectionLimited: true,
    truncated: true,
    openWorkComplete: false,
    threads: [],
    readScopes: [],
  } });
  const activity = applyLiveRuntimeProjection({ runtime: accepted }, pushed).runtime.activity!;
  assert.deepEqual(activity.threads, [terminal]);
  assert.equal(activity.openWorkComplete, false);
  assert.deepEqual(activity.readScopes, [{ contextId: "paged-context", currentAvailable: false, historyAvailable: false, historyRetained: true }]);
});

test("a navigation conflict never certifies history from a live Runtime status frame", () => {
  const accepted = baseRuntime({ attention: { available: true, approvals: [] } });
  const live = retainRuntimeAfterNavigationConflict(accepted, "changed", true);
  assert.equal(live.error, "changed");
  assert.equal(live.activity?.available, true);
  assert.equal(live.activity?.openWorkComplete, true);
  assert.equal(live.attention, accepted.attention);
  assert.equal(live.messages, accepted.messages);
  assert.equal(live.deliveries, accepted.deliveries);
  assert.deepEqual(live.activity?.readScopes, [{
    contextId: "ctx-1",
    currentAvailable: true,
    historyAvailable: false,
    historyRetained: true,
  }]);

  const disconnected = retainRuntimeAfterNavigationConflict(live, "changed", false);
  assert.equal(disconnected.activity?.available, false);
  assert.equal(disconnected.activity?.openWorkComplete, false);
  assert.equal(disconnected.attention, undefined);
  assert.equal(disconnected.activity?.readScopes?.[0]?.currentAvailable, false);
  assert.equal(disconnected.activity?.readScopes?.[0]?.historyRetained, true);
});

test("runtime status stream schemas validate strict push scopes and frames", () => {
  assert.deepEqual(
    runtimeStatusScopeSchema.parse({ kind: "runtime-status" }),
    { kind: "runtime-status" },
  );
  assert.throws(() =>
    runtimeStatusScopeSchema.parse({ kind: "runtime-status", extra: true }),
  );
  const frame = runtimeStatusFrameSchema.parse({
    kind: "runtime-status",
    sequence: 1,
    runtime: baseRuntime(),
  });
  assert.equal(frame.sequence, 1);
  assert.equal(frame.runtime.activity?.available, true);
  assert.throws(() =>
    runtimeStatusFrameSchema.parse({
      kind: "runtime-status",
      sequence: 0,
      runtime: baseRuntime(),
    }),
  );
});

test("client.ts scopes the Runtime status stream to a live hosted identity", () => {
  const clientSource = readFileSync("apps/web/src/client.ts", "utf8");
  assert.match(
    clientSource,
    /setRuntimeStreamEnabled\(cloudProjection && source\.boot\.capabilities\.runtime\)/,
  );
  assert.match(
    clientSource,
    /if \(!expected \|\| !runtimeStreamEnabled \|\| authenticationRequired\) return;/,
  );
  assert.match(
    clientSource,
    /subscribeRuntimeStatus\(\(frame\) => \{\s*if \(!owned\(\)\) return;/,
  );
  // Stale-activity behavior after navigation conflicts is exercised by the
  // mounted runtime-navigation-client tests, including the retry count.
});
