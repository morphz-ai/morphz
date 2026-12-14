import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DomainError, localAccess } from "../packages/core/src/model.js";
import { activitySchema } from "../packages/core/src/conversation.js";
import { hostFailureDiagnostic } from "../packages/application/src/host-diagnostics.js";
import { RuntimeBridge } from "../packages/application/src/runtime.js";
import { WorkspaceStore } from "../packages/application/src/store.js";
import { storedData } from "./platform-local-input-fixture.js";
import { platformRuntimeHostFixture } from "./platform-runtime-host-fixture.js";

const at = "2026-10-24T03:00:00.000Z";

test("background activity reads keep terminal history off the hot path and disclose retained facts", async () => {
  const x = await fixture();
  try {
    const paths: string[] = [];
    x.internal.request = async (path: string) => {
      if (path.includes("/scheduler?")) paths.push(path);
      if (path.startsWith("/api/admin/delegations?"))
        return { delegations: [], has_more: false };
      return path.includes("include_terminal=false")
        ? x.view([x.thread("current")])
        : x.view([x.thread("finished", "completed")]);
    };
    await x.internal.refreshActivity();
    await x.internal.refreshActivity(false);
    await x.internal.refreshActivity(false);
    assert.equal(
      paths.filter((path) => path.includes("include_terminal=true")).length,
      1,
    );
    assert.equal(
      paths.filter((path) => path.includes("include_terminal=false")).length,
      3,
    );
    assert.ok(
      paths.some((path) => path.includes("include_terminal=true&limit=50")),
    );
    assert.ok(
      paths.some((path) => path.includes("include_terminal=false&limit=200")),
    );
    const activity = x.read();
    assert.equal(activity.available, true);
    assert.equal(activity.openWorkComplete, true);
    assert.equal(activity.objectivesTruncated, false);
    assert.deepEqual(activity.threads.map((thread) => thread.id).sort(), [
      "current",
      "finished",
    ]);
    assert.deepEqual(activity.readScopes, [
      {
        contextId: x.contextId,
        currentAvailable: true,
        historyAvailable: false,
        historyRetained: true,
      },
    ]);
    x.internal.activityHistoryDirty.set(x.contextId, 1);
    await x.internal.refreshActivity(false);
    assert.equal(
      paths.filter((path) => path.includes("include_terminal=true")).length,
      1,
    );
    assert.equal(x.read().readScopes![0]!.historyAvailable, false);
    await x.internal.refreshActivity();
    assert.equal(
      paths.filter((path) => path.includes("include_terminal=true")).length,
      2,
    );
    assert.equal(x.diagnostics.length, 0);
  } finally {
    await x.f.close();
  }
});
const bounds = {
  limit: 200,
  has_more_threads: false,
  has_more_objectives: false,
  has_more_schedules: false,
};

test("an explicit history refresh queued behind a background read still performs its own fresh read", async () => {
  const x = await fixture();
  try {
    x.route(
      x.view([x.thread("current")]),
      x.view([x.thread("finished", "completed")]),
    );
    await x.internal.refreshActivity();
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let held = false,
      histories = 0;
    x.internal.request = async (path: string) => {
      if (path.startsWith("/api/admin/delegations?"))
        return { delegations: [], has_more: false };
      if (path.includes("include_terminal=true")) {
        histories++;
        return x.view([x.thread("finished", "completed")]);
      }
      if (!held) {
        held = true;
        entered();
        await gate;
      }
      return x.view([x.thread("current")]);
    };
    const background = x.internal.refreshActivity(false);
    await started;
    const explicit = x.internal.refreshActivity(true);
    release();
    await Promise.all([background, explicit]);
    assert.equal(histories, 1);
    assert.equal(x.read().readScopes![0]!.historyAvailable, true);
  } finally {
    await x.f.close();
  }
});

test("a queued history reader keeps its requested Context scope after a busy background read", async () => {
  const x = await fixture();
  try {
    const other = addContext(x, 405);
    const view = (path: string) =>
      path.includes(other.contextId)
        ? other.view()
        : x.view([x.thread("first-owner")]);
    x.internal.request = async (path: string) =>
      path.startsWith("/api/admin/delegations?")
        ? { delegations: [], has_more: false }
        : view(path);
    await x.internal.refreshActivity();
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls: string[] = [];
    let blocked = false;
    x.internal.request = async (path: string) => {
      calls.push(path);
      if (path.startsWith("/api/admin/delegations?"))
        return { delegations: [], has_more: false };
      if (
        !blocked &&
        path.includes(x.contextId) &&
        path.includes("include_terminal=false")
      ) {
        blocked = true;
        entered();
        await held;
      }
      return view(path);
    };
    const background = x.internal.refreshActivity(
      false,
      new Set([x.delivery.sessionId]),
    );
    await started;
    const visible = x.internal.refreshActivity(
      true,
      new Set([other.sessionId]),
    );
    release();
    await Promise.all([background, visible]);
    const history = calls.filter(
      (path) =>
        path.includes("/scheduler?") && path.includes("include_terminal=true"),
    );
    assert.equal(history.length, 1);
    assert.ok(history[0]!.includes(other.contextId), JSON.stringify(history));
  } finally {
    await x.f.close();
  }
});

for (const history of [false, true])
  test(`a busy ${history ? "history" : "current"} page cannot absorb another Context's demand`, async () => {
    const x = await fixture();
    try {
      const other = addContext(x, 406);
      const view = (path: string) =>
        path.includes(other.contextId)
          ? other.view()
          : x.view([x.thread("original-owner")]);
      x.internal.request = async (path: string) =>
        path.startsWith("/api/admin/delegations?")
          ? { delegations: [], has_more: false }
          : view(path);
      await x.internal.refreshActivity();
      let entered!: () => void, release!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const calls: string[] = [];
      let blocked = false;
      x.internal.request = async (path: string) => {
        calls.push(path);
        if (path.startsWith("/api/admin/delegations?"))
          return { delegations: [], has_more: false };
        if (!blocked && path.includes(x.contextId)) {
          blocked = true;
          entered();
          await held;
        }
        return view(path);
      };
      const first = x.internal.refreshActivity(
        history,
        new Set([x.delivery.sessionId]),
      );
      await started;
      const second = x.internal.refreshActivity(
        history,
        new Set([other.sessionId]),
      );
      release();
      await Promise.all([first, second]);
      const reads = calls.filter((path) => path.includes("/scheduler?"));
      for (const contextId of [x.contextId, other.contextId]) {
        const scoped = reads.filter((path) => path.includes(contextId));
        assert.equal(scoped.length, history ? 2 : 1, JSON.stringify(reads));
        assert.equal(
          scoped.filter((path) => path.includes("include_terminal=true"))
            .length,
          history ? 1 : 0,
        );
      }
    } finally {
      await x.f.close();
    }
  });

test("a terminal invalidation arriving during a history read is not lost when that older read completes", async () => {
  const x = await fixture();
  try {
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let histories = 0;
    x.internal.activityHistoryDirty.set(x.contextId, 1);
    x.internal.request = async (path: string) => {
      if (path.startsWith("/api/admin/delegations?"))
        return { delegations: [], has_more: false };
      if (path.includes("include_terminal=true")) {
        histories++;
        if (histories === 1) {
          entered();
          await gate;
        }
        return x.view([x.thread("finished", "completed")]);
      }
      return x.view([x.thread("current")]);
    };
    const first = x.internal.refreshActivity(true);
    await started;
    x.internal.activityHistoryDirty.set(x.contextId, 2);
    release();
    await first;
    assert.equal(x.internal.activityHistoryDirty.get(x.contextId), 2);
    await x.internal.refreshActivity(true);
    assert.equal(histories, 2);
    assert.equal(x.internal.activityHistoryDirty.has(x.contextId), false);
  } finally {
    await x.f.close();
  }
});

async function fixture(options?: {
  recoverHostedRuntimeSessions?: boolean;
  paused?: boolean;
}) {
  const f = await platformRuntimeHostFixture(undefined, options);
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
      body: "TEST isolated activity read",
      targetActantId: "morphz-agent",
    },
  });
  const internal = f.runtime as any;
  internal.state.connected = true;
  const delivery = internal.state.deliveries[0];
  delivery.rootId = "TEST-read-root";
  const contextId = internal.contextId(f.projectId) as string;
  const thread = (id: string, lifecycle = "open", revision = 1) => ({
    source: {
      event_id: delivery.rootId,
      context_id: contextId,
      session_id: delivery.sessionId,
      root_turn_id: delivery.rootId,
      activation_id: null,
    },
    phase: lifecycle === "open" ? "running" : "idle",
    intent: `TEST ${id}`,
    thread: {
      id,
      kind: "execution",
      session_id: delivery.sessionId,
      context_id: contextId,
      root_turn_id: delivery.rootId,
      lifecycle,
      control_state: "active",
      revision,
      updated_at: at,
    },
  });
  const view = (threads: unknown[] = []) => ({
    context_id: contextId,
    detail_bounds: bounds,
    objectives: [],
    schedules: [],
    threads,
  });
  const diagnostics: Array<ReturnType<typeof hostFailureDiagnostic>> = [];
  internal.host.reportFailure = (operation: string, error: unknown) =>
    diagnostics.push(hostFailureDiagnostic(operation, error));
  const read = () => activitySchema.parse(internal.state.activity);
  const request = internal.request.bind(internal);
  const route = (active: unknown, history: unknown) => {
    internal.request = async (path: string) => {
      if (path.startsWith("/api/admin/delegations?"))
        return { delegations: [], has_more: false };
      const value = path.includes("include_terminal=false") ? active : history;
      if (value instanceof Error) throw value;
      return value;
    };
  };
  return {
    f,
    internal,
    delivery,
    contextId,
    thread,
    view,
    read,
    route,
    diagnostics,
    request,
  };
}

test("history timeout cannot erase a valid current inventory or claim stale open work is live", async () => {
  const x = await fixture();
  try {
    x.route(
      x.view([x.thread("old-open")]),
      x.view([x.thread("old-open"), x.thread("finished", "completed")]),
    );
    await x.internal.refreshActivity();
    x.route(
      x.view([x.thread("new-open", "open", 2)]),
      new DOMException("SECRET history body Bearer token", "TimeoutError"),
    );
    await x.internal.refreshActivity();
    const activity = x.read();
    assert.equal(activity.available, true);
    assert.equal(activity.openWorkComplete, true);
    assert.equal(activity.truncated, true);
    assert.equal(activity.objectivesTruncated, true);
    assert.deepEqual(activity.readScopes, [
      {
        contextId: x.contextId,
        currentAvailable: true,
        historyAvailable: false,
      },
    ]);
    assert.deepEqual(activity.threads.map((t) => t.id).sort(), [
      "finished",
      "new-open",
    ]);
    assert.equal(
      activity.threads.find((t) => t.id === "new-open")?.revision,
      2,
    );
    assert.equal(x.diagnostics.length, 1);
    assert.match(x.diagnostics[0]!.operation, /runtime\.activity\.history/);
    assert.match(x.diagnostics[0]!.operation, /timeout/);
    assert.doesNotMatch(
      JSON.stringify(x.diagnostics),
      /SECRET|Bearer|TEST-read-root|TEST isolated/,
    );
    assert.equal(
      x.internal.state.deliveries.length,
      1,
      "A read never creates or replays input",
    );
  } finally {
    await x.f.close();
  }
});

test("malformed history is locally diagnosed; a valid current-only Objective keeps its real Context", async () => {
  const x = await fixture();
  try {
    const active = x.view([x.thread("current")]);
    active.objectives = [
      {
        source: x.thread("current").source,
        readiness: { state: "runnable" },
        objective: {
          id: "TEST-current-goal",
          context_id: x.contextId,
          coordinator_session_id: x.delivery.sessionId,
          source_event_id: x.delivery.rootId,
          stated_objective: "TEST goal",
          status: "active",
          revision: 1,
          status_reason: null,
          parent_objective_id: null,
          updated_at: at,
        },
      },
    ] as never[];
    x.route(active, { threads: ["SECRET malformed payload"] });
    await x.internal.refreshActivity();
    const activity = x.read();
    assert.equal(activity.available, true);
    assert.equal(activity.openWorkComplete, true);
    assert.equal(activity.objectives?.[0]?.contextId, x.contextId);
    assert.equal(activity.objectives?.[0]?.id, "TEST-current-goal");
    assert.match(x.diagnostics[0]!.operation, /history.*schema/);
    assert.doesNotMatch(
      JSON.stringify(x.diagnostics),
      /SECRET|malformed payload/,
    );
  } finally {
    await x.f.close();
  }
});

test("a failed current read remains unknown despite a successful history read, and recovers on actual new facts", async () => {
  const x = await fixture();
  try {
    x.route(
      x.view([x.thread("known")]),
      x.view([x.thread("finished", "completed")]),
    );
    await x.internal.refreshActivity();
    x.route(
      new Error("SECRET current read unavailable"),
      x.view([x.thread("finished", "completed")]),
    );
    await x.internal.refreshActivity();
    const unavailable = x.read();
    assert.equal(unavailable.available, false);
    assert.equal(unavailable.openWorkComplete, false);
    assert.deepEqual(unavailable.readScopes, [
      {
        contextId: x.contextId,
        currentAvailable: false,
        historyAvailable: true,
      },
    ]);
    assert.ok(
      unavailable.threads.some((t) => t.id === "known"),
      "Retain scoped last-known data only as stale",
    );
    x.route(x.view([x.thread("known", "open", 3)]), x.view());
    await x.internal.refreshActivity();
    assert.equal(x.read().available, true);
    assert.equal(x.read().threads[0]?.revision, 3);
  } finally {
    await x.f.close();
  }
});

test("HTTP403/404 and a changed Session registry cannot resurrect cached activity", async () => {
  const x = await fixture();
  try {
    for (const status of [403, 404]) {
      x.route(
        x.view([x.thread("known")]),
        x.view([x.thread("finished", "completed")]),
      );
      await x.internal.refreshActivity();
      x.internal.request = x.request;
      x.internal.host.request = async () =>
        new Response("SECRET denied body", { status });
      await x.internal.refreshActivity();
      assert.equal(x.read().available, false);
      assert.deepEqual(x.read().threads, []);
    }
    x.route(
      x.view([x.thread("known")]),
      x.view([x.thread("finished", "completed")]),
    );
    await x.internal.refreshActivity();
    const session = x.internal.state.sessions[x.delivery.sessionId];
    delete x.internal.state.sessions[x.delivery.sessionId];
    await x.internal.refreshActivity();
    x.internal.state.sessions[x.delivery.sessionId] = session;
    x.route(new Error("unavailable"), new Error("unavailable"));
    await x.internal.refreshActivity();
    assert.deepEqual(x.read().threads, []);
    assert.doesNotMatch(JSON.stringify(x.diagnostics), /SECRET|denied body/);
  } finally {
    await x.f.close();
  }
});

test("principal-scoped cache never crosses an actor change", async () => {
  const x = await fixture();
  try {
    x.route(
      x.view([x.thread("known")]),
      x.view([x.thread("finished", "completed")]),
    );
    await x.internal.refreshActivity();
    x.route(new Error("unavailable"), new Error("unavailable"));
    await x.internal.as(
      { principalId: "TEST-other", actantId: "TEST-other-human" },
      () => x.internal.refreshActivity(),
    );
    assert.equal(x.read().available, false);
    assert.deepEqual(x.read().threads, []);
    assert.equal(localAccess.principalId, "local-owner");
  } finally {
    await x.f.close();
  }
});

test("a successful current response followed by history401/403/404 fails that authority domain closed", async () => {
  const x = await fixture();
  try {
    for (const status of [401, 403, 404]) {
      x.route(
        x.view([x.thread("known")]),
        x.view([x.thread("finished", "completed")]),
      );
      await x.internal.refreshActivity();
      x.internal.request = x.request;
      x.internal.host.request = async (input: string) =>
        String(input).includes("include_terminal=true")
          ? new Response("SECRET denied history", { status })
          : Response.json(x.view([x.thread("new-current", "open", 2)]));
      await x.internal.refreshActivity();
      const activity = x.read();
      assert.equal(activity.available, false);
      assert.equal(activity.openWorkComplete, false);
      assert.deepEqual(activity.threads, []);
      assert.deepEqual(activity.readScopes, [
        {
          contextId: x.contextId,
          currentAvailable: false,
          historyAvailable: false,
        },
      ]);
      assert.equal(x.internal.activitySnapshotCache.size, 0);
    }
    assert.doesNotMatch(JSON.stringify(x.diagnostics), /SECRET|denied history/);
  } finally {
    await x.f.close();
  }
});

test("historyHTTP503 retains fresh current facts without widening or replaying their source", async () => {
  const x = await fixture();
  try {
    x.route(
      x.view([x.thread("old-open")]),
      x.view([x.thread("finished", "completed")]),
    );
    await x.internal.refreshActivity();
    x.internal.request = x.request;
    x.internal.host.request = async (input: string) => {
      if (String(input).includes("/api/admin/delegations?"))
        return Response.json({ delegations: [], has_more: false });
      return String(input).includes("include_terminal=true")
        ? new Response("SECRET upstream body", { status: 503 })
        : Response.json(x.view([x.thread("new-current", "open", 2)]));
    };
    await x.internal.refreshActivity();
    const activity = x.read();
    assert.equal(activity.available, true);
    assert.equal(activity.openWorkComplete, true);
    assert.deepEqual(activity.threads.map((t) => t.id).sort(), [
      "finished",
      "new-current",
    ]);
    assert.equal(
      activity.threads.find((t) => t.id === "new-current")?.sessionId,
      x.delivery.sessionId,
    );
    assert.equal(
      activity.threads.find((t) => t.id === "new-current")?.inputId,
      x.delivery.inputId,
    );
    assert.match(x.diagnostics[0]!.operation, /history.*http-503/);
    assert.doesNotMatch(JSON.stringify(x.diagnostics), /SECRET|upstream body/);
    assert.equal(x.internal.state.deliveries.length, 1);
  } finally {
    await x.f.close();
  }
});

/** Controlled registered-Session domains, not a new business authorization
 * implementation. The original source validation and canonical Session ID
 * function still execute for every projected fixture row. */
function addContext(x: Awaited<ReturnType<typeof fixture>>, index: number) {
  const projectId = `TEST-context-project-${index}`;
  const conversationId = `TEST-context-conversation-${index}`;
  const contextId = `TEST-context-${index}`;
  const previousContextId = x.internal.contextId.bind(x.internal);
  x.internal.contextId = (project: string) =>
    project === projectId ? contextId : previousContextId(project);
  const sessionId = x.internal.objectSessionId(
    projectId,
    conversationId,
    false,
  );
  const source = {
    ...x.delivery.platformSource,
    projectId,
    conversationId,
    sharedDefault: false,
  };
  const delivery = {
    ...x.delivery,
    inputId: `TEST-input-${index}`,
    rootId: `TEST-root-${index}`,
    sessionId,
    platformSource: source,
  };
  x.internal.state.sessions[sessionId] = {
    ...x.internal.state.sessions[x.delivery.sessionId],
    id: sessionId,
    projectId,
    conversationId,
    sharedDefault: false,
  };
  x.internal.state.deliveries.push(delivery);
  const thread = (revision = 1) => {
    const value = x.thread(`TEST-branch-${index}`, "open", revision);
    value.source = {
      ...value.source,
      event_id: delivery.rootId,
      context_id: contextId,
      session_id: sessionId,
      root_turn_id: delivery.rootId,
    };
    value.thread = {
      ...value.thread,
      context_id: contextId,
      session_id: sessionId,
      root_turn_id: delivery.rootId,
    };
    return value;
  };
  return {
    contextId,
    sessionId,
    projectId,
    conversationId,
    delivery,
    thread,
    view: (revision = 1) => ({
      ...x.view([thread(revision)]),
      context_id: contextId,
    }),
  };
}

test("one failed Context does not discard another Context's fresh facts, while global coverage remains unknown", async () => {
  const x = await fixture();
  try {
    const other = addContext(x, 2);
    let failOther = false;
    x.internal.request = async (path: string) => {
      if (path.startsWith("/api/admin/delegations?"))
        return { delegations: [], has_more: false };
      if (path.includes(other.contextId)) {
        if (failOther && path.includes("include_terminal=false"))
          throw new Error("SECRET other Context unavailable");
        return other.view();
      }
      return x.view([x.thread("current", "open", failOther ? 2 : 1)]);
    };
    await x.internal.refreshActivity();
    failOther = true;
    await x.internal.refreshActivity();
    const activity = x.read();
    assert.equal(activity.available, false);
    assert.equal(activity.openWorkComplete, false);
    assert.deepEqual(activity.readScopes, [
      {
        contextId: x.contextId,
        currentAvailable: true,
        historyAvailable: true,
      },
      {
        contextId: other.contextId,
        currentAvailable: false,
        historyAvailable: true,
      },
    ]);
    assert.equal(
      activity.threads.find((t) => t.contextId === x.contextId)?.revision,
      2,
    );
    assert.equal(
      activity.threads.find((t) => t.contextId === other.contextId)?.revision,
      1,
    );
    assert.equal(
      activity.threads.find((t) => t.contextId === other.contextId)?.sessionId,
      other.sessionId,
    );
    assert.doesNotMatch(
      JSON.stringify(x.diagnostics),
      /SECRET|other Context unavailable/,
    );
  } finally {
    await x.f.close();
  }
});

test("a Session registry change during reads rejects both results and old fallback", async () => {
  const x = await fixture();
  try {
    x.route(
      x.view([x.thread("known")]),
      x.view([x.thread("finished", "completed")]),
    );
    await x.internal.refreshActivity();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    x.internal.request = async (path: string) => {
      if (path.includes("include_terminal=false")) await held;
      return x.view([x.thread("must-not-publish")]);
    };
    const reading = x.internal.refreshActivity();
    delete x.internal.state.sessions[x.delivery.sessionId];
    release();
    await reading;
    assert.equal(x.read().available, false);
    assert.deepEqual(x.read().threads, []);
    assert.equal(x.internal.activitySnapshotCache.size, 0);
    assert.match(x.diagnostics[0]!.operation, /current.*forbidden/);
  } finally {
    await x.f.close();
  }
});

test("read evidence cache is private, bounded and not a persisted execution store", async () => {
  const x = await fixture();
  try {
    const contexts = Array.from({ length: 20 }, (_, i) => addContext(x, i + 2));
    x.internal.request = async (path: string) => {
      if (path.startsWith("/api/admin/delegations?"))
        return { delegations: [], has_more: false };
      return (
        contexts
          .find((value) => path.includes(`${value.contextId}/`))
          ?.view() ?? x.view([x.thread("first")])
      );
    };
    await x.internal.refreshActivity();
    assert.equal(x.read().available, true);
    assert.equal(x.read().readScopes?.length, 21);
    assert.equal(x.internal.activitySnapshotCache.size, 16);
    assert.ok(
      [...x.internal.activitySnapshotCache.keys()].every((key) =>
        /^[a-f0-9]{64}$/.test(key),
      ),
    );
    assert.equal(
      Object.hasOwn(
        x.f.store.runtimeState() as object,
        "activitySnapshotCache",
      ),
      false,
    );
  } finally {
    await x.f.close();
  }
});

test("a changed Context cannot reread evicted unrelated inventories, history, source Events or delegations", async () => {
  const x = await fixture();
  try {
    const contexts = Array.from({ length: 22 }, (_, i) =>
      addContext(x, i + 40),
    );
    const calls: string[] = [];
    x.internal.request = async (path: string) => {
      calls.push(path);
      if (path.startsWith("/api/admin/delegations?"))
        return { delegations: [], has_more: false };
      const context = contexts.find((value) =>
        path.includes(`${value.contextId}/`),
      );
      return context?.view() ?? x.view([x.thread("original-context-thread")]);
    };
    await x.internal.refreshActivity();
    const before = x.read();
    assert.equal(x.internal.activitySnapshotCache.size, 16);
    calls.length = 0;
    await x.internal.refreshActivity(
      false,
      new Set([contexts.at(-1)!.sessionId]),
    );
    assert.ok(calls.length > 0);
    assert.ok(
      calls.every((path) => path.includes(contexts.at(-1)!.contextId)),
      JSON.stringify(calls),
    );
    assert.ok(calls.every((path) => !path.includes("include_terminal=true")));
    assert.deepEqual(
      x
        .read()
        .threads.map((thread) => thread.id)
        .sort(),
      before.threads.map((thread) => thread.id).sort(),
      "unchanged loaded executions survive cache eviction without physical reads",
    );
    assert.equal(x.read().available, before.available);
    assert.equal(x.read().openWorkComplete, before.openWorkComplete);
  } finally {
    await x.f.close();
  }
});

test("an unexpected projection failure is local to the invalidated Context", async () => {
  const x = await fixture();
  try {
    const other = addContext(x, 301);
    x.internal.request = async (path: string) => {
      if (path.startsWith("/api/admin/delegations?"))
        return { delegations: [], has_more: false };
      return path.includes(`${other.contextId}/`)
        ? other.view()
        : x.view([x.thread("independently-accepted")]);
    };
    await x.internal.refreshActivity();
    x.internal.appendDelegatedActivity = async () => {
      throw new Error("TEST projection failed");
    };
    await x.internal.refreshActivity(false, new Set([other.sessionId]));
    const value = x.read();
    assert.ok(
      value.threads.some((thread) => thread.id === "independently-accepted"),
    );
    assert.equal(
      value.readScopes?.find((scope) => scope.contextId === x.contextId)
        ?.currentAvailable,
      true,
    );
    assert.equal(
      value.readScopes?.find((scope) => scope.contextId === other.contextId)
        ?.currentAvailable,
      false,
    );
    assert.equal(value.openWorkComplete, false);
    assert.equal(
      x.internal.activityPublishedScopes.has(other.contextId),
      false,
      "a failed projection cannot later be retained as accepted facts",
    );
  } finally {
    await x.f.close();
  }
});

test("later Context reads cannot publish an earlier Context after its Session was removed", async () => {
  const x = await fixture();
  try {
    const other = addContext(x, 2);
    let release!: () => void;
    let entered!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const readingOther = new Promise<void>((resolve) => {
      entered = resolve;
    });
    x.internal.request = async (path: string) => {
      if (path.startsWith("/api/admin/delegations?"))
        return { delegations: [], has_more: false };
      if (path.includes(other.contextId)) {
        if (path.includes("include_terminal=false")) {
          entered();
          await held;
        }
        return other.view();
      }
      return x.view([x.thread("must-not-outlive-registration")]);
    };
    const reading = x.internal.refreshActivity();
    await readingOther;
    delete x.internal.state.sessions[x.delivery.sessionId];
    release();
    await reading;
    const activity = x.read();
    assert.equal(activity.available, false);
    assert.equal(activity.openWorkComplete, false);
    assert.equal(
      activity.readScopes?.find((scope) => scope.contextId === x.contextId)
        ?.currentAvailable,
      false,
    );
    assert.equal(
      activity.readScopes?.find((scope) => scope.contextId === other.contextId)
        ?.currentAvailable,
      true,
    );
    assert.deepEqual(
      activity.threads.map((thread) => thread.id),
      ["TEST-branch-2"],
    );
  } finally {
    await x.f.close();
  }
});

test("a newly registered Context stays explicitly unread until a subsequent actual refresh", async () => {
  const x = await fixture();
  try {
    let release!: () => void;
    let entered!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    x.internal.request = async (path: string) => {
      if (path.startsWith("/api/admin/delegations?"))
        return { delegations: [], has_more: false };
      if (path.includes("include_terminal=false")) {
        entered();
        await held;
      }
      return x.view([x.thread("current")]);
    };
    const reading = x.internal.refreshActivity();
    await started;
    const other = addContext(x, 2);
    release();
    await reading;
    const activity = x.read();
    assert.equal(activity.available, false);
    assert.equal(activity.openWorkComplete, false);
    assert.deepEqual(activity.readScopes, [
      {
        contextId: x.contextId,
        currentAvailable: true,
        historyAvailable: true,
      },
      {
        contextId: other.contextId,
        currentAvailable: false,
        historyAvailable: false,
      },
    ]);
    assert.deepEqual(
      activity.threads.map((thread) => thread.id),
      ["current"],
    );
  } finally {
    await x.f.close();
  }
});

test("navigation and conversation history disclose freshness only inside each Principal's current grant", async () => {
  const x = await fixture();
  try {
    const other = addContext(x, 2);
    const otherAccess = {
      principalId: "TEST-second-principal",
      actantId: "TEST-second-human",
    };
    other.delivery.platformSource.author = otherAccess;
    const second = other.view();
    second.threads = [];
    second.objectives = [
      {
        source: other.thread().source,
        readiness: { state: "runnable" },
        objective: {
          id: "TEST-only-goal",
          context_id: other.contextId,
          coordinator_session_id: other.sessionId,
          source_event_id: other.delivery.rootId,
          stated_objective: "TEST second private goal",
          status: "active",
          revision: 1,
          status_reason: null,
          parent_objective_id: null,
          updated_at: at,
        },
      },
    ] as never[];
    x.internal.request = async (path: string) =>
      path.startsWith("/api/admin/delegations?")
        ? { delegations: [], has_more: false }
        : path.includes(other.contextId)
          ? second
          : x.view([x.thread("first-only")]);
    await x.internal.refreshActivity();
    assert.equal(
      x.read().readScopes?.length,
      2,
      "The internal operator read covers both registered domains",
    );
    const first = x.f.runtime.platformNavigationSnapshot(localAccess, [
      x.f.projectId,
    ]).runtime.activity!;
    const secondPrincipal = x.f.runtime.platformNavigationSnapshot(
      otherAccess,
      [other.projectId],
    ).runtime.activity!;
    assert.deepEqual(
      first.readScopes?.map((scope) => scope.contextId),
      [x.contextId],
    );
    assert.deepEqual(
      secondPrincipal.readScopes?.map((scope) => scope.contextId),
      [other.contextId],
    );
    assert.deepEqual(secondPrincipal.threads, []);
    assert.equal(
      secondPrincipal.objectives?.[0]?.contextId,
      other.contextId,
      "An authorized Objective needs no loaded Thread to retain its own read Context",
    );
    assert.doesNotMatch(
      JSON.stringify(first.readScopes),
      new RegExp(other.contextId),
    );
    assert.doesNotMatch(
      JSON.stringify(secondPrincipal.readScopes),
      new RegExp(x.contextId),
    );
    assert.deepEqual(
      x.f.runtime.platformNavigationSnapshot(otherAccess, []).runtime.activity
        ?.readScopes,
      [],
    );
    x.internal.authorizePlatformRead = async (
      scope: { projectId: string },
      access: typeof localAccess,
    ) => {
      if (
        scope.projectId === x.f.projectId &&
        access.principalId === localAccess.principalId
      )
        return {
          personalDefault: x.delivery.platformSource.sharedDefault,
          projectIds: [x.f.projectId],
        };
      if (
        scope.projectId === other.projectId &&
        access.principalId === otherAccess.principalId
      )
        return { personalDefault: false, projectIds: [other.projectId] };
      throw new DomainError("forbidden", "TEST revoked project grant");
    };
    x.internal.request = async () => ({ entries: [], next_before: null });
    const firstHistory = await x.f.runtime.platformConversationHistory(
      {
        projectId: x.f.projectId,
        conversationId: x.delivery.platformSource.conversationId,
      },
      localAccess,
    );
    const otherHistory = await x.f.runtime.platformConversationHistory(
      { projectId: other.projectId, conversationId: other.conversationId },
      otherAccess,
    );
    assert.deepEqual(
      Object.hasOwn(firstHistory.runtime, "readScopes"),
      false,
      "Read scopes are part of activity, not a new global authority DTO",
    );
    assert.deepEqual(
      firstHistory.runtime.activity?.readScopes?.map(
        (scope) => scope.contextId,
      ),
      [x.contextId],
    );
    assert.deepEqual(
      otherHistory.runtime.activity?.readScopes?.map(
        (scope) => scope.contextId,
      ),
      [other.contextId],
    );
    await assert.rejects(
      x.f.runtime.platformConversationHistory(
        { projectId: other.projectId, conversationId: other.conversationId },
        localAccess,
      ),
      (error: unknown) =>
        error instanceof DomainError && error.code === "forbidden",
    );
  } finally {
    await x.f.close();
  }
});

for (const change of ["principal-proof", "session-admission"] as const)
  test(`an Activity read overlapping ${change} retains its owner and retries only the changed domain`, async () => {
    const x = await fixture();
    try {
      const calls: string[] = [];
      let changed = false;
      x.internal.request = async (path: string) => {
        calls.push(path);
        if (path.startsWith("/api/admin/delegations?"))
          return { delegations: [], has_more: false };
        if (!changed) {
          changed = true;
          const binding = x.internal.state.sessions[x.delivery.sessionId];
          if (change === "principal-proof")
            binding.runtimePrincipalId = "TEST-verified-runtime-principal";
          else {
            const id = "TEST-new-session";
            x.internal.state.sessions[id] = { ...binding, id };
          }
        }
        return x.view([x.thread("verified-current")]);
      };
      const first = await x.f.runtime.refreshPlatformActivity();
      assert.equal(first.retry, true);
      assert.equal(first.hasMore, true);
      assert.ok(first.nextCursor);
      assert.equal(x.read().openWorkComplete, false);
      assert.equal(x.read().threads.length, 0, "No stale domain is published");
      const next = await x.f.runtime.refreshPlatformActivity(
        undefined,
        undefined,
        first.nextCursor!,
      );
      assert.equal(next.hasMore, false);
      assert.equal(next.retry, undefined);
      assert.deepEqual(
        x.read().threads.map((value) => value.id),
        ["verified-current"],
      );
      assert.equal(
        calls.filter((path) => path.includes("/scheduler?")).length,
        4,
      );
      assert.ok(calls.every((path) => !path.includes("limit=200")));
    } finally {
      await x.f.close();
    }
  });

test("the public Activity head reads one Context and its explicit continuation retains independently accepted facts", async () => {
  const x = await fixture();
  try {
    const other = addContext(x, 991);
    const calls: string[] = [];
    x.internal.request = async (path: string) => {
      calls.push(path);
      if (path.startsWith("/api/admin/delegations?"))
        return { delegations: [], has_more: false };
      return path.includes(other.contextId)
        ? other.view()
        : x.view([x.thread("first-page")]);
    };
    const page = await x.f.runtime.refreshPlatformActivity();
    const reads = calls.filter((path) => path.includes("/scheduler?"));
    assert.equal(reads.length, 2);
    const initial = reads[0]!.match(/contexts\/([^/]+)\/scheduler/)![1]!;
    assert.ok(reads.every((path) => path.includes(initial)));
    assert.ok(reads.every((path) => path.includes("limit=50")));
    assert.equal(page.hasMore, true);
    assert.equal(
      x.read().openWorkComplete,
      false,
      "unread registered Contexts are not a complete empty domain",
    );
    const initialIds = x.read().threads.map((thread) => thread.id);
    calls.length = 0;
    const next = await x.f.runtime.refreshPlatformActivity(
      undefined,
      undefined,
      page.nextCursor!,
    );
    const following = calls.filter((path) => path.includes("/scheduler?"));
    assert.equal(following.length, 2);
    assert.ok(following.every((path) => !path.includes(initial)));
    assert.equal(next.hasMore, false);
    assert.ok(
      initialIds.every((id) =>
        x.read().threads.some((thread) => thread.id === id),
      ),
    );
    assert.ok(x.read().threads.some((thread) => thread.id === "first-page"));
    assert.ok(
      x.read().threads.some((thread) => thread.id === other.thread().thread.id),
    );
  } finally {
    await x.f.close();
  }
});

test("a history continuation cannot replace a confirmed current receipt or reopen current collections", async () => {
  const x = await fixture();
  try {
    let history = 0;
    const calls: string[] = [];
    x.internal.request = async (path: string) => {
      calls.push(path);
      if (path.startsWith("/api/admin/delegations?"))
        return { delegations: [], has_more: false };
      if (path.includes("include_terminal=true")) {
        history++;
        return {
          ...x.view([
            x.thread(history === 1 ? "old-final" : "next-final", "completed"),
          ]),
          detail_bounds: {
            ...bounds,
            has_more_threads: history < 3,
            next_history_cursor: history < 3 ? `TEST-history-${history}` : null,
          },
        };
      }
      return x.view([x.thread("retained-current")]);
    };
    const page = await x.f.runtime.refreshPlatformActivity();
    assert.equal(x.read().openWorkComplete, true);
    const current = x.internal.state.activity.threads.find(
      (thread: { id: string }) => thread.id === "retained-current",
    )!;
    current.controlState = "paused";
    current.revision = 200;
    let cursor = page.nextCursor;
    for (let round = 0; round < 2; round++) {
      calls.length = 0;
      if (round) x.internal.activitySnapshotCache.clear();
      const next = await x.f.runtime.refreshPlatformActivity(
        undefined,
        undefined,
        cursor!,
      );
      cursor = next.nextCursor;
      assert.equal(
        calls.filter((path) => path.includes("include_terminal=false")).length,
        0,
        JSON.stringify({ round, calls, diagnostics: x.diagnostics }),
      );
      assert.equal(x.read().openWorkComplete, true);
      assert.equal(x.read().schedulesAvailable, true);
    }
    assert.equal(
      calls.filter((path) => path.includes("include_terminal=false")).length,
      0,
      JSON.stringify({ page, calls, diagnostics: x.diagnostics }),
    );
    assert.equal(
      x.read().threads.find((thread) => thread.id === "retained-current")
        ?.revision,
      200,
    );
    assert.equal(
      x.read().threads.find((thread) => thread.id === "retained-current")
        ?.controlState,
      "paused",
    );
    assert.ok(x.read().threads.some((thread) => thread.id === "old-final"));
    assert.ok(x.read().threads.some((thread) => thread.id === "next-final"));
    assert.equal(
      x.read().openWorkComplete,
      true,
      "reading terminal history preserves accepted current-work coverage",
    );
  } finally {
    await x.f.close();
  }
});

for (const current of ["incomplete", "unavailable", "revoked"] as const)
  test(`terminal continuation cannot promote ${current} current-work evidence`, async () => {
    const x = await fixture();
    try {
      const active = x.view([x.thread("known-current")]);
      x.route(
        current === "unavailable"
          ? new Error("TEST current unavailable")
          : current === "incomplete"
            ? {
                ...active,
                detail_bounds: { ...bounds, has_more_threads: true },
              }
            : active,
        x.view([x.thread("old-final", "completed")]),
      );
      await x.internal.refreshActivity();
      assert.equal(x.read().openWorkComplete, current === "revoked");
      const calls: string[] = [];
      x.internal.request = x.request;
      x.internal.host.request = async (input: string) => {
        calls.push(String(input));
        return current === "revoked"
          ? new Response("TEST denied", { status: 403 })
          : Response.json(x.view([x.thread("next-final", "completed")]));
      };
      await x.internal.refreshActivity(true, new Set([x.delivery.sessionId]), {
        current: false,
        history: true,
        append: true,
        limit: 50,
        cursors: { history_cursor: "TEST-next" },
      });
      assert.equal(x.read().openWorkComplete, false);
      assert.equal(x.read().available, current === "incomplete");
      assert.equal(
        calls.filter((path) => path.includes("include_terminal=false")).length,
        0,
      );
      if (current === "revoked")
        assert.deepEqual(x.read().threads, [], "denied facts cannot reappear");
    } finally {
      await x.f.close();
    }
  });

test("容器重启清空本地会话后，refreshPlatformActivity 自动水合会话并恢复活动与工具执行记录", async () => {
  const x = await fixture({ recoverHostedRuntimeSessions: true });
  const restartedDir = mkdtempSync(join(tmpdir(), "morphz-restarted-runtime-"));
  const restartedStore = new WorkspaceStore(
    join(restartedDir, "transport.sqlite"),
    { mode: "transport" },
  );
  const restartedRuntime = new RuntimeBridge(
    restartedStore,
    x.internal.config,
    undefined,
    false,
  );
  const restarted = restartedRuntime as any;
  try {
    restartedRuntime.bindPlatformReadAuthority(
      x.internal.authorizePlatformRead,
    );
    restartedRuntime.bindPlatformSessionCandidates(
      x.internal.platformSessionCandidates,
    );
    restarted.state.connected = true;

    const savedDelivery = x.delivery;
    const simulatedThreadId = "hydrated-thread-1";
    const rootEvent = {
      id: savedDelivery.rootId,
      sequence: 1,
      timestamp: at,
      topic: "chat/user_message",
      payload: {
        session_id: savedDelivery.sessionId,
        client_message_id: savedDelivery.inputId,
        session_io: {
          request: {
            ...savedDelivery.request,
            client_metadata: storedData(savedDelivery.request.client_metadata),
            message: {
              ...savedDelivery.request.message,
              content: {
                encoding: "json",
                value: storedData(
                  savedDelivery.request.message.content.value,
                ),
              },
            },
          },
        },
      },
    };
    const hydratedThread = x.thread(simulatedThreadId, "completed");

    const calls: string[] = [];
    restarted.request = async (path: string) => {
      calls.push(path);
      if (path.startsWith("/api/sessions?include_archived=true&limit=50&ids=")) {
        return {
          sessions: [
            { id: savedDelivery.sessionId, context_id: x.contextId },
          ],
          has_more: false,
          next_cursor: null,
        };
      }
      if (path.startsWith("/api/admin/delegations?"))
        return { delegations: [], has_more: false };
      if (path.startsWith("/api/admin/approvals"))
        return { approvals: [], has_more: false, next_cursor: null };
      if (
        path ===
        `/api/sessions/${encodeURIComponent(savedDelivery.sessionId)}/events/${encodeURIComponent(savedDelivery.rootId)}`
      )
        return { event: rootEvent };
      if (path.includes("/scheduler?"))
        return path.includes("include_terminal=false")
          ? x.view([])
          : x.view([hydratedThread]);
      if (path.includes("/execution-records?")) {
        const params = new URL(`http://local${path}`).searchParams;
        const selectedThreadId = params.get("thread_id");
        return {
          session_id: savedDelivery.sessionId,
          context_id: x.contextId,
          selected_thread_id: selectedThreadId,
          source_root_id: selectedThreadId ? savedDelivery.rootId : null,
          limit: 100,
          has_more_jobs: false,
          threads_truncated: false,
          jobs: [],
          next_job_cursor: null,
          threads: [
            {
              id: simulatedThreadId,
              session_id: savedDelivery.sessionId,
              context_id: x.contextId,
              root_turn_id: savedDelivery.rootId,
              parent_thread_id: null,
              generation: 1,
              revision: 1,
              lifecycle: "completed",
              control_state: "active",
              phase: "idle",
              created_at: at,
              updated_at: at,
              intent: `TEST ${simulatedThreadId}`,
            },
          ],
        };
      }
      if (path.includes("/jobs"))
        return { jobs: [], has_more: false, next_cursor: null };
      if (path.includes("/approvals"))
        return { approvals: [], has_more: false, next_cursor: null };
      throw new Error(`unexpected request: ${path}`);
    };

    const page = await restartedRuntime.refreshPlatformActivity(localAccess, [
      x.f.projectId,
      savedDelivery.platformSource.conversationId,
    ]);
    assert.equal(page.hasMore, false);
    assert.ok(
      calls.some((p) =>
        p.startsWith("/api/sessions?include_archived=true&limit=50&ids="),
      ),
    );
    const hydratedActivity = activitySchema.parse(restarted.state.activity);
    assert.equal(hydratedActivity.available, true);
    assert.equal(hydratedActivity.openWorkComplete, true);
    const foundThread = hydratedActivity.threads.find(
      (t) => t.id === simulatedThreadId,
    );
    assert.ok(foundThread);
    assert.equal(foundThread.projectId, x.f.projectId);
    assert.equal(
      foundThread.conversationId,
      savedDelivery.platformSource.conversationId,
    );
    assert.equal(foundThread.inputId, savedDelivery.inputId);
    assert.ok(restarted.state.sessions[savedDelivery.sessionId]?.platform);
    assert.equal(
      restarted.state.sessions[savedDelivery.sessionId]?.hasWork,
      false,
    );
    assert.equal(
      calls.some((p) => p.includes("after_sequence=")),
      false,
    );

    const threadControls = await restartedRuntime.platformExecutionControls(
      {
        projectId: x.f.projectId,
        artifactId: null,
        conversationId: savedDelivery.platformSource.conversationId,
        threadId: simulatedThreadId,
      },
      localAccess,
    );
    const threadSnapshot = await threadControls.snapshot();
    assert.deepEqual(threadSnapshot.jobs, []);

    const conversationControls =
      await restartedRuntime.platformExecutionControls(
        {
          projectId: x.f.projectId,
          artifactId: null,
          conversationId: savedDelivery.platformSource.conversationId,
        },
        localAccess,
      );
    const conversationSnapshot = await conversationControls.snapshot();
    assert.deepEqual(conversationSnapshot.jobs, []);
  } finally {
    await restartedRuntime.stop();
    restartedStore.close();
    rmSync(restartedDir, { recursive: true, force: true });
    await x.f.close();
  }
});

test("新用户零会话时 refreshPlatformActivity 返回诚实空活动；断连时不伪造可用状态", async () => {
  const f = await platformRuntimeHostFixture();
  try {
    await f.session().ensurePlatformSpaces();
    const internal = f.runtime as any;
    internal.state.connected = true;
    internal.request = async (path: string) => {
      if (path.startsWith("/api/sessions?include_archived=true&limit=50&ids="))
        return { sessions: [], has_more: false, next_cursor: null };
      throw new Error(`unexpected request: ${path}`);
    };
    const emptyPage = await f.runtime.refreshPlatformActivity(localAccess, [
      f.projectId,
    ]);
    assert.deepEqual(emptyPage, { hasMore: false, nextCursor: null });
    const empty = activitySchema.parse(internal.state.activity);
    assert.equal(empty.available, true);
    assert.equal(empty.openWorkComplete, true);
    assert.deepEqual(empty.threads, []);

    internal.state.activity = undefined;
    internal.state.connected = false;
    await f.runtime.refreshPlatformActivity(localAccess, [f.projectId]);
    assert.equal(internal.state.activity, undefined);
  } finally {
    await f.close();
  }
});

test("in-flight same-context refreshActivity queues a coalesced follow-up instead of dropping newer transitions", async () => {
  const x = await fixture();
  try {
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let currentCalls = 0;
    let historyCalls = 0;
    x.internal.request = async (path: string) => {
      if (path.startsWith("/api/admin/delegations?"))
        return { delegations: [], has_more: false };
      if (path.includes("include_terminal=false")) {
        currentCalls++;
        return x.view([
          x.thread(currentCalls === 1 ? "before-update" : "after-update"),
        ]);
      }
      if (path.includes("include_terminal=true")) {
        historyCalls++;
        entered();
        await gate;
        return x.view([x.thread("finished", "completed")]);
      }
      throw new Error(`unexpected request: ${path}`);
    };
    const first = x.internal.refreshActivity(
      true,
      new Set([x.delivery.sessionId]),
    );
    await started;
    const second = x.internal.refreshActivity(
      false,
      new Set([x.delivery.sessionId]),
    );
    release();
    await Promise.all([first, second]);
    assert.equal(currentCalls, 2);
    assert.equal(historyCalls, 1);
    assert.ok(
      x.read().threads.some((t) => t.id === "after-update"),
      "follow-up same-context current read must publish the newer thread state",
    );
  } finally {
    await x.f.close();
  }
});

test("selected conversation historyVersion stays immune to cursor catch-up and unrelated project sessions", async () => {
  const x = await fixture();
  try {
    const other = addContext(x, 701);
    const scope = {
      projectId: x.f.projectId,
      conversationId: x.delivery.platformSource.conversationId,
    };
    x.internal.request = async (path: string) => {
      if (path.includes("/events?"))
        return { events: [], latest_sequence: 10 };
      if (path.startsWith("/api/admin/delegations?"))
        return { delegations: [], has_more: false };
      return x.view([x.thread("current")]);
    };
    const before = await x.f.session().platformRuntimeNavigation(scope);
    assert.match(before.historyVersion ?? "", /^[a-f0-9]{64}$/);

    // Catching up selected session's durable cursor to the already-observed head,
    // or mutating an unrelated project's session cursor, must not invalidate.
    x.internal.state.sessions[x.delivery.sessionId].cursor = 10;
    x.internal.state.sessions[other.sessionId].cursor = 999;

    const after = await x.f.session().platformRuntimeNavigation(scope);
    assert.equal(after.historyVersion, before.historyVersion);
  } finally {
    await x.f.close();
  }
});

test("runtime/thread_terminal and chat/thread_terminal advance historyVersion, mark Context history dirty, and update threadBindings on explicit refreshActivity", async () => {
  for (const terminalTopic of [
    "runtime/thread_terminal",
    "chat/thread_terminal",
  ] as const) {
    const x = await fixture({ paused: false });
    try {
      let threadLifecycle = "open";
      const targetThreadId = `thread-${terminalTopic.replace("/", "-")}`;
      x.delivery.state = "completed";
      x.internal.request = async (path: string) => {
        if (path === "/api/admin/status") return { model: "test" };
        if (path === "/api/session-io/capabilities")
          return { enabled: true, client_metadata: true };
        if (path.startsWith("/api/admin/approvals"))
          return { approvals: [], has_more: false, next_cursor: null };
        if (path.startsWith("/api/admin/delegations?"))
          return { delegations: [], has_more: false };
        if (path.includes("/events?")) {
          return {
            events: [
              {
                id: `evt-${terminalTopic}`,
                sequence: 42,
                timestamp: at,
                actor: "Runtime",
                type: "runtime_control",
                topic: terminalTopic,
                payload: {
                  session_id: x.delivery.sessionId,
                  context_id: x.contextId,
                  thread_id: targetThreadId,
                  terminal_kind: "completed",
                },
              },
            ],
          };
        }
        if (path.includes("/scheduler?")) {
          if (path.includes("include_terminal=false")) {
            return x.view(
              threadLifecycle === "open"
                ? [x.thread(targetThreadId, "open", 1)]
                : [],
            );
          }
          return x.view(
            threadLifecycle === "completed"
              ? [x.thread(targetThreadId, "completed", 2)]
              : [],
          );
        }
        return {};
      };

      await x.internal.refreshActivity();
      assert.equal(x.internal.state.threadBindings[targetThreadId]?.lifecycle, "open");
      const historyVersionBefore = x.read().historyVersion ?? 0;

      // Simulate Runtime completing the thread and emitting thread_terminal
      threadLifecycle = "completed";
      x.internal.state.sessions[x.delivery.sessionId].hasWork = true;
      await x.internal.tick();

      assert.ok(
        (x.internal.activityHistoryVersion as number) > historyVersionBefore,
        `${terminalTopic} must advance activityHistoryVersion`,
      );
      assert.ok(
        (x.internal.activityHistoryDirty.get(x.contextId) ?? 0) >= 1,
        `${terminalTopic} must dirty history for its Context`,
      );
      // Background refreshActivity(false) fired by tick does not read terminal history
      assert.equal(
        x.internal.state.threadBindings[targetThreadId]?.lifecycle,
        "open",
      );

      // Visible Activity reader sends explicit refreshActivity(true) after historyVersion changes
      await x.internal.refreshActivity(true);
      assert.equal(x.internal.activityHistoryDirty.has(x.contextId), false);
      const updated = x
        .read()
        .threads.find((value) => value.id === targetThreadId);
      assert.equal(updated?.lifecycle, "completed");
      assert.equal(
        x.internal.state.threadBindings[targetThreadId]?.lifecycle,
        "completed",
      );
    } finally {
      await x.f.close();
    }
  }
});

test("history reads request thread_kind=execution while live current reads stay unfiltered", async () => {
  const x = await fixture();
  try {
    const schedulerCalls: string[] = [];
    x.internal.request = async (path: string) => {
      if (path.includes("/scheduler?")) schedulerCalls.push(path);
      if (path.startsWith("/api/admin/delegations?"))
        return { delegations: [], has_more: false };
      return path.includes("include_terminal=true")
        ? x.view([x.thread("exec-history-1", "completed")])
        : x.view([x.thread("open-current-1")]);
    };

    const page = await x.f.runtime.refreshPlatformActivity();
    assert.equal(page.hasMore, false);

    const historyCalls = schedulerCalls.filter((p) =>
      p.includes("include_terminal=true"),
    );
    const currentCalls = schedulerCalls.filter((p) =>
      p.includes("include_terminal=false"),
    );
    assert.equal(historyCalls.length, 1);
    assert.equal(currentCalls.length, 1);
    assert.ok(
      historyCalls[0]!.includes("thread_kind=execution"),
      historyCalls[0],
    );
    assert.ok(
      !currentCalls[0]!.includes("thread_kind="),
      currentCalls[0],
    );
  } finally {
    await x.f.close();
  }
});

test("background refreshActivity(false) preserves all previously expanded history pages without shrinking", async () => {
  const x = await fixture();
  try {
    const calls: string[] = [];
    x.internal.request = async (path: string) => {
      calls.push(path);
      if (path.startsWith("/api/admin/delegations?"))
        return { delegations: [], has_more: false };
      if (path.includes("include_terminal=true")) {
        const url = new URL(path, "http://fixture.invalid");
        const cursor = url.searchParams.get("history_cursor");
        if (!cursor) {
          return {
            ...x.view([x.thread("exec-page-1", "completed")]),
            detail_bounds: {
              ...bounds,
              limit: 50,
              has_more_threads: true,
              next_history_cursor: "CUR-P2",
            },
          };
        }
        return {
          ...x.view([x.thread("exec-page-2", "completed")]),
          detail_bounds: {
            ...bounds,
            limit: 50,
            has_more_threads: false,
            next_history_cursor: null,
          },
        };
      }
      return x.view([x.thread("open-work-1")]);
    };

    const page1 = await x.f.runtime.refreshPlatformActivity();
    assert.equal(page1.hasMore, true);
    const page2 = await x.f.runtime.refreshPlatformActivity(
      undefined,
      undefined,
      page1.nextCursor!,
    );
    assert.equal(page2.hasMore, false);
    assert.ok(x.read().threads.some((t) => t.id === "exec-page-1"));
    assert.ok(x.read().threads.some((t) => t.id === "exec-page-2"));

    calls.length = 0;
    await x.internal.refreshActivity(false, new Set([x.delivery.sessionId]));

    assert.equal(
      calls.filter((p) => p.includes("include_terminal=true")).length,
      0,
    );
    assert.ok(x.read().threads.some((t) => t.id === "exec-page-1"));
    assert.ok(x.read().threads.some((t) => t.id === "exec-page-2"));
    assert.ok(x.read().threads.some((t) => t.id === "open-work-1"));
  } finally {
    await x.f.close();
  }
});

test("head refresh after historyVersion++ merges overlapping pages and keeps the deeper continuation frontier", async () => {
  const x = await fixture();
  try {
    let newCompletedArrived = false;
    const historyCursorsSeen: Array<string | null> = [];
    x.internal.request = async (path: string) => {
      if (path.startsWith("/api/admin/delegations?"))
        return { delegations: [], has_more: false };
      if (!path.includes("include_terminal=true")) {
        return x.view([]);
      }
      const cursor = new URL(path, "http://fixture.invalid").searchParams.get(
        "history_cursor",
      );
      historyCursorsSeen.push(cursor);
      if (!cursor) {
        return newCompletedArrived
          ? {
              ...x.view([
                x.thread("exec-0", "completed"),
                x.thread("exec-1", "completed"),
              ]),
              detail_bounds: {
                ...bounds,
                limit: 50,
                has_more_threads: true,
                next_history_cursor: "CUR-AFTER-HEAD-NEW",
              },
            }
          : {
              ...x.view([x.thread("exec-1", "completed")]),
              detail_bounds: {
                ...bounds,
                limit: 50,
                has_more_threads: true,
                next_history_cursor: "CUR-P2",
              },
            };
      }
      if (cursor === "CUR-P2") {
        return {
          ...x.view([x.thread("exec-2", "completed")]),
          detail_bounds: {
            ...bounds,
            limit: 50,
            has_more_threads: true,
            next_history_cursor: "CUR-P3",
          },
        };
      }
      return {
        ...x.view([x.thread("exec-3", "completed")]),
        detail_bounds: {
          ...bounds,
          limit: 50,
          has_more_threads: false,
          next_history_cursor: null,
        },
      };
    };

    const page1 = await x.f.runtime.refreshPlatformActivity();
    const page2 = await x.f.runtime.refreshPlatformActivity(
      undefined,
      undefined,
      page1.nextCursor!,
    );
    assert.equal(page2.hasMore, true);

    // Simulate a newly completed execution triggering historyVersion++ + head reload
    newCompletedArrived = true;
    x.internal.activityHistoryVersion++;
    const headAfterCompletion = await x.f.runtime.refreshPlatformActivity();
    assert.ok(x.read().threads.some((t) => t.id === "exec-0"));
    assert.ok(x.read().threads.some((t) => t.id === "exec-1"));
    assert.ok(x.read().threads.some((t) => t.id === "exec-2"));
    assert.equal(headAfterCompletion.hasMore, true);

    // Loading more after head reload must continue from CUR-P3, not regress to CUR-AFTER-HEAD-NEW
    const page3 = await x.f.runtime.refreshPlatformActivity(
      undefined,
      undefined,
      headAfterCompletion.nextCursor!,
    );
    assert.equal(page3.hasMore, false);
    assert.equal(historyCursorsSeen.at(-1), "CUR-P3");
    assert.ok(x.read().threads.some((t) => t.id === "exec-3"));

    // Once all pages are exhausted (has_more=false), another head refresh keeps hasMore=false and retains all pages
    const finalHead = await x.f.runtime.refreshPlatformActivity();
    assert.equal(finalHead.hasMore, false);
    assert.equal(finalHead.nextCursor, null);
    for (const id of ["exec-0", "exec-1", "exec-2", "exec-3"]) {
      assert.ok(x.read().threads.some((t) => t.id === id), `missing ${id}`);
    }
  } finally {
    await x.f.close();
  }
});

test("disjoint burst head refresh falls back without skipping gaps and domain change clears expanded cache", async () => {
  const x = await fixture();
  try {
    let phase: "initial" | "burst" = "initial";
    x.internal.request = async (path: string) => {
      if (path.startsWith("/api/admin/delegations?"))
        return { delegations: [], has_more: false };
      if (!path.includes("include_terminal=true")) return x.view([]);
      const cursor = new URL(path, "http://fixture.invalid").searchParams.get(
        "history_cursor",
      );
      if (phase === "burst") {
        return {
          ...x.view([x.thread("burst-new-1", "completed")]),
          detail_bounds: {
            ...bounds,
            limit: 50,
            has_more_threads: true,
            next_history_cursor: "CUR-BURST-2",
          },
        };
      }
      if (!cursor) {
        return {
          ...x.view([x.thread("old-p1", "completed")]),
          detail_bounds: {
            ...bounds,
            limit: 50,
            has_more_threads: true,
            next_history_cursor: "CUR-OLD-2",
          },
        };
      }
      return {
        ...x.view([x.thread("old-p2", "completed")]),
        detail_bounds: {
          ...bounds,
          limit: 50,
          has_more_threads: false,
          next_history_cursor: null,
        },
      };
    };

    const p1 = await x.f.runtime.refreshPlatformActivity();
    await x.f.runtime.refreshPlatformActivity(
      undefined,
      undefined,
      p1.nextCursor!,
    );
    assert.ok(x.read().threads.some((t) => t.id === "old-p2"));

    // Non-overlapping burst head must not silently keep old-p2 across a gap
    phase = "burst";
    const burstPage = await x.f.runtime.refreshPlatformActivity();
    assert.equal(burstPage.hasMore, true);
    assert.ok(x.read().threads.some((t) => t.id === "burst-new-1"));
    assert.ok(!x.read().threads.some((t) => t.id === "old-p2"));

    // Changing domain/principal proof clears previous expanded snapshot cache
    x.internal.state.sessions[x.delivery.sessionId].runtimePrincipalId =
      "TEST-switched-principal";
    x.internal.request = async (path: string) => {
      if (path.startsWith("/api/admin/delegations?"))
        return { delegations: [], has_more: false };
      if (!path.includes("include_terminal=true")) return x.view([]);
      return x.view([x.thread("new-domain-1", "completed")]);
    };
    await x.f.runtime.refreshPlatformActivity();
    assert.ok(x.read().threads.some((t) => t.id === "new-domain-1"));
    assert.ok(!x.read().threads.some((t) => t.id === "burst-new-1"));
  } finally {
    await x.f.close();
  }
});
