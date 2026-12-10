import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Pool } from "pg";
import { createAppServer } from "../apps/service/src/http.js";
import { Application } from "../packages/application/src/application.js";
import { HumanPlatformAuthority } from "../packages/application/src/human-platform-authority.js";
import { LocalApplicationConnection } from "../packages/application/src/local-connection.js";
import { PlatformWorkService } from "../packages/application/src/platform-work-service.js";
import { RuntimeBridge } from "../packages/application/src/runtime.js";
import { WorkspaceStore } from "../packages/application/src/store.js";
import { localAccess, type AccessContext } from "../packages/core/src/model.js";
import {
  runtimeStatusFrameSchema,
  runtimeStatusFrameBytes,
  runtimeStatusPageRows,
  type RuntimeStatusFrame,
} from "../packages/core/src/runtime-status-stream.js";
import { PlatformStore, runtimeStatusProjectPointQuery } from "../packages/platform/src/store.js";
import { liveRuntimeDeliveryKeyQueries, runtimeDeliveryProjectForRootQuery } from "../packages/application/src/runtime-ledger.js";
import { observeSqlChanges, postgresCommitChannel } from "../packages/storage/src/commit-notifications.js";
import {
  pause,
  runtimeChangeFixture,
  until,
} from "./runtime-change-fixture.js";

const postgres = process.env.MORPHZ_TEST_POSTGRES_URL;
async function streamFixture(backend: "sqlite" | "postgres" = "sqlite") {
  const directory = mkdtempSync(
    join(tmpdir(), "morphz-runtime-status-stream-"),
  );
  const tenantId = "stream-tenant";
  const authority = new HumanPlatformAuthority(
    tenantId,
    (access) =>
      access.principalId === localAccess.principalId &&
      access.actantId === localAccess.actantId,
  );
  const peer = await runtimeChangeFixture([
    "visible-session",
    "chat-noise-session",
  ]);
  let phase = "running";
  let revision = 1;
  peer.intercept(async (path) => {
    const pathname = new URL(path, "http://fixture.invalid").pathname;
    if (pathname === "/api/admin/status") {
      return { body: { model: "deepseek-flash" } };
    }
    if (pathname === "/api/session-io/capabilities") {
      return {
        body: {
          enabled: true,
          client_metadata: true,
          harnesses: [],
          retained_harnesses: [],
        },
      };
    }
    if (pathname === "/api/admin/approvals") {
      return { body: { approvals: [], has_more: false } };
    }
    if (pathname === "/api/admin/delegations") {
      return { body: { delegations: [], has_more: false } };
    }
    if (/^\/api\/admin\/contexts\/[^/]+\/scheduler$/.test(pathname)) {
      const url = new URL(path, "http://fixture.invalid");
      const includeTerminal =
        url.searchParams.get("include_terminal") === "true";
      const contextId = decodeURIComponent(pathname.split("/")[4]!);
      return {
        body: {
          context_id: contextId,
          detail_bounds: {
            limit: 200,
            has_more_threads: false,
            has_more_objectives: false,
            has_more_schedules: false,
          },
              threads: includeTerminal
            ? []
            : [
                {
                  source: {
                    event_id: "root-live",
                    context_id: contextId,
                    session_id: "visible-session",
                    root_turn_id: "root-live",
                    activation_id: null,
                  },
                  phase,
                  intent: "测试运行状态推送",
                  thread: {
                    id: "thread-live",
                    kind: "execution",
                    session_id: "visible-session",
                    context_id: contextId,
                    root_turn_id: "root-live",
                    initiating_principal_id: localAccess.principalId,
                    lifecycle: "open",
                    control_state: "active",
                    revision,
                    created_at: "2026-12-08T12:00:00.000Z",
                    updated_at: "2026-12-08T12:00:00.000Z",
                  },
                },
              ],
          objectives: [],
          schedules: [],
        },
      };
    }
  });
  const capabilities = authority.verifier({
      async resolveActor({ credential }) {
        const [scope, principalId] = credential.split(":");
        if (!scope || !principalId) return null;
        return {
          tenantId: scope,
          principalId,
          actantId: principalId,
          kind: "human" as const,
          runtimeInputId: null,
        };
      },
      async resolveActant({ tenantId: scope, actantId }) {
        if (scope !== tenantId) return null;
        return { principalId: actantId, kind: "human" as const };
      },
      async resolveProjectAgent({ tenantId: scope }) {
        return scope === tenantId
          ? { principalId: "morphz-service", actantId: "morphz-agent" }
          : null;
      },
      async verifyApplicationObject() {
        return false;
      },
    });
  const schema = `runtime_status_${randomUUID().replaceAll("-", "")}`;
  const admin = backend === "postgres" ? new Pool({ connectionString: postgres }) : undefined;
  if (admin) await admin.query(`CREATE SCHEMA "${schema}"`);
  const storeFile = join(directory, "runtime.sqlite");
  const store = new WorkspaceStore(storeFile);
  const platformFile = join(directory, "platform.sqlite");
  const platform = admin ? await PlatformStore.postgres({ connectionString: postgres!, schema }, capabilities)
    : await PlatformStore.sqlite(platformFile, capabilities);
  await platform.provisionTenant(tenantId);
  const credential = (access: AccessContext) => ({
    credential: `${tenantId}:${access.principalId}`,
  });
  await platform.createProject(credential(localAccess), {
    commandId: "create-visible",
    projectId: "visible",
    title: "Visible project",
  });
  const namespace = randomUUID();
  store.saveRuntimeState({
    namespace,
    endpoint: peer.origin,
    connected: false,
    model: "",
    error: "",
    sessions: {
      "visible-session": {
        id: "visible-session",
        projectId: "visible",
        conversationId: "visible",
        artifactId: null,
        cursor: 0,
        events: [],
        platform: true,
        sharedDefault: false,
      },
      "chat-noise-session": {
        id: "chat-noise-session",
        projectId: "visible",
        conversationId: "visible",
        artifactId: null,
        cursor: 0,
        events: [],
        platform: true,
        sharedDefault: false,
      },
    },
    deliveries: [
      {
        inputId: "input-live",
        sessionId: "visible-session",
        rootId: "root-live",
        state: "running",
        error: null,
        request: {},
        platformSource: {
          projectId: "visible",
          conversationId: "visible",
          targetActantId: "morphz-agent",
          author: localAccess,
          createdAt: "2026-12-08T12:00:00.000Z",
          sharedDefault: false,
        },
      },
    ],
  });
  const calls = { statusPage: 0, accessHead: 0, projectPoints: 0, legacy: 0 };
  const count = <K extends keyof typeof calls, A extends unknown[], R>(name: K, run: (...args: A) => R) =>
    (...args: A) => { calls[name]++; return run(...args); };
  store.runtimeLiveDeliveryKeys = count("statusPage", store.runtimeLiveDeliveryKeys.bind(store));
  platform.runtimeStatusAccessRevision = count("accessHead", platform.runtimeStatusAccessRevision.bind(platform));
  platform.runtimeStatusReadableProjects = count("projectPoints", platform.runtimeStatusReadableProjects.bind(platform));
  platform.conversationNavigation = count("legacy", platform.conversationNavigation.bind(platform));
  platform.workspaceChangeVersion = count("legacy", platform.workspaceChangeVersion.bind(platform));
  const runtime = new RuntimeBridge(
    store,
    { url: peer.origin, token: peer.token, namespace },
    undefined,
    false,
  );
  const workService = new PlatformWorkService(platform, "single-host");
  const workspaceChanges = {
    sources: [platform.changeSource()],
    async readVersion(access: AccessContext, assertActive: () => void) {
      assertActive();
      return platform.workspaceChangeVersion(credential(access));
    },
    async readAccessVersion(access: AccessContext, assertActive: () => void) {
      assertActive();
      const version = await platform.workspaceChangeVersion(credential(access));
      return version.accessVersion;
    },
  };
  const application = new Application(store, {
    runtime,
    platformWork: {
      authority,
      service: workService,
    },
    workspaceChanges,
  });
  return {
    peer,
    platform,
    store,
    runtime,
    workService,
    authority,
    workspaceChanges,
    application,
    calls,
    admin,
    schema,
    tenantId,
    credential,
    platformFile,
    storeFile,
    setPhase(next: string) {
      phase = next;
      revision++;
    },
    async close() {
      await runtime.stop();
      await peer.close();
      await platform.close();
      store.close();
      if (admin) {
        await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
        await admin.end();
      }
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

for (const backend of ["sqlite", "postgres"] as const) test(`${backend}: Runtime status owns bounded reads and closes only on a revoked exposed scope`, { skip: backend === "postgres" && !postgres }, async () => {
  const x = await streamFixture(backend);
  const frames: RuntimeStatusFrame[] = [];
  let closed = 0;
  const session = x.application.session(localAccess, () => {});
  // Harness initialization and the real WS upgrade create a bounded series
  // of startup/repair reads. The observable scheduler queues and owned tick
  // generation, not a fixed sleep, are the initial settlement barrier.
  const startup = x.runtime as unknown as {
    wakeTimer?: object;
    retryTimer?: object;
    changedSessions: Set<string>;
    reconciliation?: Promise<void>;
    activityRefresh: Promise<void> | null;
  };
  x.runtime.start();
  const dispose = await session.observeRuntimeStatus(
    (frame) => frames.push(runtimeStatusFrameSchema.parse(frame)),
    () => {
      closed++;
    },
  );
  try {
    await until(
      () => frames.length >= 1,
      "initial runtime-status push frame should arrive immediately",
    );
    assert.equal(frames[0]!.kind, "runtime-status");
    assert.equal(frames[0]!.sequence, 1);

    await until(
      () => frames.some((f) => f.runtime.connected),
      "connected runtime-status frame arrives automatically via push",
    );
    await x.runtime.refreshPlatformActivity(localAccess, ["visible"]);
    // Join the initial pass *and* the subscribe-before-read gap. Its current
    // state read is a legitimate startup owner, not a healthy idle poll.
    await x.runtime.tick();
    const gap = () => x.peer.requests.filter(({ path }) => path === "/api/admin/status").length;
    await until(() => x.peer.active() > 0 && gap() >= 2 && !startup.wakeTimer &&
      !startup.retryTimer && !startup.changedSessions.size && !startup.reconciliation &&
      !startup.activityRefresh, "initial Runtime reconciliation and WebSocket gap did not settle");
    await until(
      () => frames.some((f) => f.runtime.connected && f.runtime.activity?.available && f.runtime.attention?.available),
      "connected runtime-status frame with settled activity arrives via push",
    );
    const connectedCount = frames.length;
    const reqsBeforeIdle = x.peer.requests.length;
    const readsBeforeIdle = { ...x.calls };

    await pause(300);
    assert.equal(frames.length, connectedCount,
      `healthy idle emits 0 frames: ${JSON.stringify(frames.slice(connectedCount).map(({ runtime }) => ({
        connected: runtime.connected, activity: runtime.activity?.available, attention: runtime.attention?.available,
        scope: runtime.activity?.readScopes, problem: runtime.error,
      })))}`);
    assert.equal(
      x.peer.requests.length,
      reqsBeforeIdle,
      `healthy idle sends 0 Runtime HTTP polls; observed ${x.peer.requests.slice(reqsBeforeIdle).map(({ path }) => path).join(", ")}`,
    );
    assert.deepEqual(x.calls, readsBeforeIdle, "healthy idle runs no runtime or Platform query");

    x.peer.append("chat-noise-session", "runtime/model_stream", { delta: "abc" });
    await pause(250);
    assert.equal(
      frames.length,
      connectedCount,
      "irrelevant chat stream noise pushes 0 status frames",
    );
    assert.deepEqual(x.calls, readsBeforeIdle, "chat delta does not run a status or grant query");
    assert.equal(x.peer.requests.length, reqsBeforeIdle, "a raw model stream delta is not a Runtime read trigger");

    await x.platform.renameProject(x.credential(localAccess), {
      commandId: "rename-unrelated-to-status", projectId: "visible", expectedRevision: 1, title: "Renamed",
    });
    await pause(150);
    assert.deepEqual(x.calls, readsBeforeIdle, "unrelated data commit does not wake the status stream");

    x.setPhase("waiting");
    x.peer.append("visible-session", "runtime/thread_phase_changed", {
      phase: "waiting",
    });
    await until(
      () => frames.length > connectedCount,
      "key runtime transition should push a new status frame without client pull",
    );
    const latest = frames.at(-1)!;
    assert.ok(latest.sequence > frames[0]!.sequence);
    assert.equal(x.calls.accessHead, readsBeforeIdle.accessHead);
    assert.equal(x.calls.projectPoints, readsBeforeIdle.projectPoints + 1, "a new protected frame authorizes its exact candidate projects once");
    assert.equal(x.calls.legacy, 0);

    await x.platform.createProject(
      { credential: "stream-tenant:other" },
      {
        commandId: "create-second",
        projectId: "second",
        title: "Second project",
      },
    );
    await until(() => x.calls.accessHead > readsBeforeIdle.accessHead, "other access commit should reach the access channel");
    assert.equal(closed, 0, "unrelated grant cannot evict this window");
    x.peer.append("visible-session", "chat/reply", { root_turn_id: "root-live", text: "finished" });
    await until(
      () => frames.some(({ runtime }) => runtime.deliveries.some((d) => d.inputId === "input-live" && d.state === "completed")),
      "the exact advertised delivery gets a terminal value",
    );
    assert.ok(frames.every(({ runtime }) => !runtime.messages.length));
    await x.platform.reconcileOperatorMembers(x.tenantId, [{ ...localAccess, enabled: false, projectIds: [] }]);
    await until(
      () => closed >= 1,
      "stream should close when accessVersion changes",
    );
  } finally {
    dispose();
    await x.close();
  }
});

test("Runtime status looks up a bounded authorized projection despite 26000 retained rows; actual SQLite and PostgreSQL seek plans", async (t) => {
  for (const backend of ["sqlite", "postgres"] as const) await t.test(backend, { skip: backend === "postgres" && !postgres }, async () => {
    const x = await streamFixture(backend);
    const database = new DatabaseSync(x.storeFile);
    const history = 26_000;
    const projects = 26_000;
    const candidateIds = ["not-readable", "visible", "does-not-exist"];
    const candidateBindings = [...candidateIds, x.tenantId, localAccess.principalId, x.tenantId];
    try {
      if (backend === "sqlite") {
        database.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<${history})
            INSERT INTO runtime_deliveries(key,ordinal,session_id,project_id,state,body)
            SELECT 'test-'||i,i+1,'visible-session','visible','completed',
            json_object('rootId','historic-'||i,'platformSource',json_object('author',json_object('principalId','local-owner'))) FROM n;
          ANALYZE`);
        assert.deepEqual(x.store.runtimeLiveDeliveryKeys(localAccess.principalId, runtimeStatusPageRows + 1), ["input-live"]);
        for (const [query, values, index] of [
          [liveRuntimeDeliveryKeyQueries.shared, [33], "runtime_deliveries_live"],
          [liveRuntimeDeliveryKeyQueries.owned, [localAccess.principalId, 33], "runtime_deliveries_live_owner"],
          [runtimeDeliveryProjectForRootQuery, ["visible-session", "root-live"], "runtime_deliveries_root_project"],
        ] as const) {
          const plan = database.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...values).map(({ detail }) => String(detail)).join("\n");
          assert.match(plan, new RegExp(`USING (?:COVERING )?INDEX ${index}\\b`));
          assert.doesNotMatch(plan, /TEMP B-TREE/);
          if (query !== liveRuntimeDeliveryKeyQueries.shared) assert.match(plan, /SEARCH runtime_deliveries/);
        }
        const authority = new DatabaseSync(x.platformFile);
        try {
          authority.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<${projects})
            INSERT INTO projects(tenant_id,project_id,kind,owner_principal_id,title,revision,created_at,updated_at)
            SELECT ?, 'large-'||i, 'project', 'local-owner', 'History', 1, '2026', '2026' FROM n`).run(x.tenantId);
          authority.prepare("INSERT INTO project_members(tenant_id,project_id,principal_id) SELECT tenant_id,project_id,? FROM projects WHERE tenant_id=? AND project_id LIKE 'large-%'").run(localAccess.principalId, x.tenantId);
          authority.exec("ANALYZE");
          const plan = authority.prepare(`EXPLAIN QUERY PLAN ${runtimeStatusProjectPointQuery(candidateIds.length)}`).all(...candidateBindings).map(({ detail }) => String(detail)).join("\n");
          assert.match(plan, /SEARCH m USING (?:COVERING )?INDEX/);
          assert.match(plan, /SEARCH p USING (?:COVERING )?INDEX/);
          assert.doesNotMatch(plan, /SCAN [mp]\b|TEMP B-TREE/);
        } finally {
          authority.close();
        }
      } else {
        const pg = await x.admin!.connect();
        try {
          await pg.query(`SET search_path TO "${x.schema}", pg_catalog`);
          await pg.query(`INSERT INTO projects(tenant_id,project_id,kind,owner_principal_id,title,revision,created_at,updated_at)
            SELECT $1,'large-'||i,'project','local-owner','History',1,'2026','2026' FROM generate_series(1,${projects}) AS i`, [x.tenantId]);
          await pg.query("INSERT INTO project_members(tenant_id,project_id,principal_id) SELECT tenant_id,project_id,$1 FROM projects WHERE tenant_id=$2 AND project_id LIKE 'large-%'", [localAccess.principalId, x.tenantId]);
          await pg.query("ANALYZE projects; ANALYZE project_members");
          let parameter = 0;
          const query = runtimeStatusProjectPointQuery(candidateIds.length).replaceAll("?", () => `$${++parameter}`);
          const plan = (await pg.query(`EXPLAIN (ANALYZE, COSTS OFF) ${query}`, candidateBindings)).rows.map((row) => row["QUERY PLAN"]).join("\n");
          assert.match(plan, /Index(?: Only)? Scan.*on project_members/);
          assert.match(plan, /Index(?: Only)? Scan.*on projects/);
          assert.doesNotMatch(plan, /Seq Scan|Hash Join|Sort/);
        } finally {
          pg.release();
        }
      }
      const outsider = { credential: `${x.tenantId}:other` };
      await x.platform.createProject(outsider, { commandId: "private", projectId: "not-readable", title: "Other" });
      assert.deepEqual(await x.platform.runtimeStatusReadableProjects(x.credential(localAccess), candidateIds), ["visible"]);
      const projected = x.runtime.capturePlatformRuntimeStatus(localAccess, []).project(new Set(["visible"]));
      assert.deepEqual(projected.runtime.deliveries.map(({ inputId }) => inputId), ["input-live"]);
      assert.equal(x.calls.legacy, 0);
      assert.ok(Buffer.byteLength(JSON.stringify(projected.runtime)) < runtimeStatusFrameBytes);
    } finally {
      database.close();
      await x.close();
    }
  });
});

test("PostgreSQL access LISTEN reconnect has a gap witness and only committed access writes wake it", { skip: !postgres }, async () => {
  const x = await streamFixture("postgres");
  const hints: string[] = [];
  const sub = observeSqlChanges(x.platform.changeSource(), ({ reason }) => { hints.push(reason); }, "access");
  const channel = postgresCommitChannel(x.schema, "access");
  try {
    await sub.ready;
    await until(() => hints.length > 0, "initial authorized subscribe witness missing");
    assert.deepEqual(hints, ["resync"]);
    await x.platform.renameProject(x.credential(localAccess), {
      commandId: "write-does-not-notify-access", projectId: "visible", expectedRevision: 1, title: "Unrelated write",
    });
    const crossConnection = await x.admin!.connect();
    try {
      await crossConnection.query("BEGIN");
      await crossConnection.query("SELECT pg_notify($1, '')", [channel]);
      await crossConnection.query("ROLLBACK");
      await pause(50);
      assert.deepEqual(hints, ["resync"], "ordinary commits and rolled-back access notifications are silent");
      // Terminate only this fixture's dedicated listener, found by the exact
      // issued LISTEN command and current isolated test database.
      const killed = await crossConnection.query<{ killed: boolean }>(
        "SELECT pg_terminate_backend(pid) AS killed FROM pg_stat_activity WHERE datname=current_database() AND usename=current_user AND pid<>pg_backend_pid() AND query=$1",
        [`LISTEN "${channel}"`],
      );
      assert.deepEqual(killed.rows, [{ killed: true }]);
      await until(() => hints.includes("disconnected"), "access listener must signal its observation gap");
      await until(() => hints.filter((hint) => hint === "resync").length === 2, "new listener must resync after LISTEN succeeds");
      await crossConnection.query("SELECT pg_notify($1, '')", [channel]);
      await until(() => hints.at(-1) === "commit", "cross-connection committed access notification missing");
    } finally {
      crossConnection.release();
    }
  } finally {
    await sub.close();
    await x.close();
  }
});

test("LocalApplicationConnection and HTTP /api/platform/runtime/stream emit runtime-status SSE frames", async () => {
  const x = await streamFixture();
  const local = new LocalApplicationConnection(x.application);
  const boot = (await local.call("platform.bootstrap")) as {
    csrfToken: string;
  };
  const ipcFrames: RuntimeStatusFrame[] = [];
  const subId = randomUUID();
  x.runtime.start();
  await local.observe(
    subId,
    { kind: "runtime-status" },
    boot.csrfToken,
    (value) => ipcFrames.push(runtimeStatusFrameSchema.parse(value)),
    () => {},
  );

  const probe = createNetServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));

  const server = createAppServer(x.store, {
    port,
    webRoot: "/nonexistent",
    runtime: x.runtime,
    platformWork: {
      authority: x.authority,
      service: x.workService,
    },
    workspaceChanges: x.workspaceChanges,
  });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  const controller = new AbortController();
  try {
    await until(
      () => ipcFrames.some((f) => f.runtime.connected),
      "local IPC runtime-status subscription delivers connected frame",
    );

    const response = await fetch(
      `http://127.0.0.1:${port}/api/platform/runtime/stream`,
      { signal: controller.signal },
    );
    assert.equal(response.status, 200);
    assert.ok(
      response.headers
        .get("content-type")
        ?.includes("text/event-stream"),
    );
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const sseFrames: RuntimeStatusFrame[] = [];
    while (sseFrames.length === 0) {
      const { done, value } = await reader.read();
      assert.equal(done, false, "SSE stream closed before first frame");
      buffer += decoder.decode(value, { stream: true });
      const boundary = buffer.indexOf("\n\n");
      if (boundary >= 0) {
        const data = buffer
          .slice(0, boundary)
          .split("\n")
          .filter((line) => line.startsWith("data: "))
          .map((line) => line.slice(6))
          .join("\n");
        if (data) sseFrames.push(runtimeStatusFrameSchema.parse(JSON.parse(data)));
        buffer = buffer.slice(boundary + 2);
      }
    }
    assert.equal(sseFrames[0]!.kind, "runtime-status");
    assert.equal(sseFrames[0]!.sequence, 1);
    await reader.cancel().catch(() => {});
  } finally {
    controller.abort();
    local.unobserve(subId);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await x.close();
  }
});

test("capturePlatformRuntimeStatus and runtime-status stream prioritize open threads and preserve historyVersion across 50+ terminal history rows", async () => {
  const x = await streamFixture();
  const internal = x.runtime as unknown as {
    contextId(projectId: string): string;
    request(path: string, method?: string, body?: unknown): Promise<unknown>;
    activityHistoryVersion: number;
  };
  const contextId = internal.contextId("visible");
  const originalRequest = internal.request.bind(x.runtime);
  internal.request = async (path, method, body) => {
    const pathname = new URL(path, "http://fixture.invalid").pathname;
    if (/^\/api\/admin\/contexts\/[^/]+\/scheduler$/.test(pathname)) {
      const url = new URL(path, "http://fixture.invalid");
      const includeTerminal = url.searchParams.get("include_terminal") === "true";
      const terminalThreads = Array.from({ length: 50 }, (_, index) => ({
        source: {
          event_id: `root-historic-${index}`,
          context_id: contextId,
          session_id: "visible-session",
          root_turn_id: `root-historic-${index}`,
          activation_id: null,
        },
        phase: "completed",
        intent: `历史任务 ${index}`,
        thread: {
          id: `thread-historic-${index}`,
          kind: "execution",
          session_id: "visible-session",
          context_id: contextId,
          root_turn_id: `root-historic-${index}`,
          initiating_principal_id: localAccess.principalId,
          lifecycle: "completed",
          control_state: "active",
          revision: 1,
          created_at: "2026-12-08T10:00:00.000Z",
          updated_at: `2026-12-08T10:${String(index).padStart(2, "0")}:00.000Z`,
        },
      }));
      const openThread = {
        source: {
          event_id: "root-live",
          context_id: contextId,
          session_id: "visible-session",
          root_turn_id: "root-live",
          activation_id: null,
        },
        phase: "running",
        intent: "分析本机磁盘占用",
        thread: {
          id: "thread-live",
          kind: "execution",
          session_id: "visible-session",
          context_id: contextId,
          root_turn_id: "root-live",
          initiating_principal_id: localAccess.principalId,
          lifecycle: "open",
          control_state: "active",
          revision: 2,
          created_at: "2026-12-08T12:00:00.000Z",
          updated_at: "2026-12-08T12:00:00.000Z",
        },
      };
      return {
        context_id: contextId,
        detail_bounds: {
          limit: 50,
          has_more_threads: false,
          has_more_objectives: false,
          has_more_schedules: false,
        },
        threads: includeTerminal ? terminalThreads : [openThread],
        objectives: [],
        schedules: [],
      };
    }
    return originalRequest(path, method, body);
  };
  const frames: RuntimeStatusFrame[] = [];
  const session = x.application.session(localAccess, () => {});
  x.runtime.start();
  const dispose = await session.observeRuntimeStatus(
    (frame) => frames.push(runtimeStatusFrameSchema.parse(frame)),
    () => {},
  );
  try {
    await until(
      () => frames.some((f) => f.runtime.connected),
      "connected frame missing",
    );
    await x.runtime.tick();
    await until(
      () => x.peer.active() > 0,
      "runtime change observer websocket did not open",
    );
    (x.runtime as unknown as { activityHistoryVersion: number }).activityHistoryVersion = 7;
    await x.runtime.refreshPlatformActivity(localAccess, ["visible"]);
    const expectedHistoryVersion = (
      x.runtime as unknown as { activityHistoryVersion: number }
    ).activityHistoryVersion;
    assert.ok(expectedHistoryVersion >= 7);
    await until(
      () =>
        frames.some(
          (f) =>
            f.runtime.activity?.available === true &&
            f.runtime.activity.historyVersion === expectedHistoryVersion &&
            f.runtime.activity.threads.some((t) => t.id === "thread-live"),
        ),
      "runtime-status stream must include open thread and historyVersion even with 50 terminal threads",
    );
    const projected = x.runtime
      .capturePlatformRuntimeStatus(localAccess, [])
      .project(new Set(["visible"]));
    const activity = projected.runtime.activity!;
    assert.equal(activity.available, true);
    assert.equal(activity.openWorkComplete, true);
    assert.equal(activity.truncated, true);
    assert.equal(activity.projectionLimited, true);
    assert.equal(activity.historyVersion, expectedHistoryVersion);
    assert.equal(activity.threads[0]?.id, "thread-live");
    assert.equal(activity.threads[0]?.lifecycle, "open");
    assert.equal(activity.threads[0]?.phase, "running");
    assert.ok(
      activity.readScopes?.some(
        (scope) => scope.contextId === contextId && scope.currentAvailable,
      ),
    );
    assert.ok(
      Buffer.byteLength(JSON.stringify(projected.runtime)) < runtimeStatusFrameBytes,
    );
  } finally {
    dispose();
    await x.close();
  }
});

test("capturePlatformRuntimeStatus and cold-start refreshActivity prioritize newest execution history over oldest ASC rows", async () => {
  const x = await streamFixture();
  const internal = x.runtime as unknown as {
    contextId(projectId: string): string;
    objectSessionId(projectId: string, conversationId: string, sharedDefault: boolean): string;
    request(path: string, method?: string, body?: unknown): Promise<unknown>;
    state: { activity?: { threads: Array<{ id: string; projectId: string | null; inputId: string | null }> } };
  };
  internal.objectSessionId = () => "visible-session";
  const contextId = internal.contextId("visible");
  const originalRequest = internal.request.bind(x.runtime);
  const lookedUpEventIds: string[] = [];

  // 24 terminal threads returned in Rust's created_at ASC order:
  // 0..7   => Dec 08 (4 dialogue_turn + 4 execution)
  // 8..15  => Dec 09 (execution)
  // 16..23 => Dec 10 (execution)
  // Plus 16 extra Dec 08 dialogue_turn rows (total 40 > runtimeStatusPageRows=32)
  const historicRows = [
    ...Array.from({ length: 16 }, (_, index) => ({
      id: `thread-dec08-old-chat-${index}`,
      kind: "dialogue_turn",
      stamp: `2026-12-08T01:${String(index).padStart(2, "0")}:00.000Z`,
    })),
    ...Array.from({ length: 8 }, (_, index) => ({
      id: `thread-dec08-exec-${index}`,
      kind: "execution",
      stamp: `2026-12-08T09:${String(index).padStart(2, "0")}:00.000Z`,
    })),
    ...Array.from({ length: 8 }, (_, index) => ({
      id: `thread-dec09-exec-${index}`,
      kind: "execution",
      stamp: `2026-12-09T10:${String(index).padStart(2, "0")}:00.000Z`,
    })),
    ...Array.from({ length: 8 }, (_, index) => ({
      id: `thread-dec10-exec-${index}`,
      kind: "execution",
      stamp: `2026-12-10T09:${String(index).padStart(2, "0")}:00.000Z`,
    })),
  ];

  const rowMap = new Map(historicRows.map((row) => [row.id, row]));
  internal.request = async (path, method, body) => {
    const pathname = new URL(path, "http://fixture.invalid").pathname;
    if (/^\/api\/admin\/contexts\/[^/]+\/scheduler$/.test(pathname)) {
      const url = new URL(path, "http://fixture.invalid");
      const includeTerminal = url.searchParams.get("include_terminal") === "true";
      const terminalThreads = historicRows.map((row) => ({
        source: {
          event_id: `root-${row.id}`,
          context_id: contextId,
          session_id: "visible-session",
          root_turn_id: `root-${row.id}`,
          activation_id: null,
        },
        phase: "idle",
        intent: `任务 ${row.id}`,
        thread: {
          id: row.id,
          kind: row.kind,
          session_id: "visible-session",
          context_id: contextId,
          root_turn_id: `root-${row.id}`,
          initiating_principal_id: localAccess.principalId,
          lifecycle: "completed",
          control_state: "active",
          revision: 1,
          created_at: row.stamp,
          updated_at: row.stamp,
        },
        outcome: {
          terminal_kind: "completed",
          disposition: "replied",
          summary: null,
          created_at: row.stamp,
        },
      }));
      const openThread = {
        source: {
          event_id: "root-live",
          context_id: contextId,
          session_id: "visible-session",
          root_turn_id: "root-live",
          activation_id: null,
        },
        phase: "running",
        intent: "清理 Docker 与 Epic Games 释放磁盘",
        thread: {
          id: "thread-live",
          kind: "execution",
          session_id: "visible-session",
          context_id: contextId,
          root_turn_id: "root-live",
          initiating_principal_id: localAccess.principalId,
          lifecycle: "open",
          control_state: "active",
          revision: 2,
          created_at: "2026-12-10T09:37:00.000Z",
          updated_at: "2026-12-10T09:37:00.000Z",
        },
      };
      return {
        context_id: contextId,
        detail_bounds: {
          limit: 50,
          has_more_threads: false,
          has_more_objectives: false,
          has_more_schedules: false,
        },
        threads: includeTerminal ? terminalThreads : [openThread],
        objectives: [],
        schedules: [],
      };
    }
    const eventMatch = /^\/api\/sessions\/visible-session\/events\/([^/]+)$/.exec(pathname);
    if (eventMatch) {
      const eventId = decodeURIComponent(eventMatch[1]!);
      lookedUpEventIds.push(eventId);
      const threadId = eventId.replace(/^root-/, "");
      const row = rowMap.get(threadId);
      const encodeStored = (value: unknown): unknown => {
        if (value === null) return { type: "null" };
        if (typeof value === "boolean") return { type: "boolean", value };
        if (typeof value === "string") return { type: "string", value };
        if (typeof value === "number") return { type: "number", value: String(value) };
        if (Array.isArray(value)) return { type: "array", value: value.map(encodeStored) };
        return {
          type: "object",
          value: Object.fromEntries(
            Object.entries(value as Record<string, unknown>)
              .filter(([, item]) => item !== undefined)
              .map(([k, v]) => [k, encodeStored(v)]),
          ),
        };
      };
      const inputId = `input-${threadId}`;
      const stamp = row?.stamp ?? "2026-12-10T09:37:00.000Z";
      return {
        event: {
          id: eventId,
          sequence: 1,
          timestamp: stamp,
          actor: "Human",
          type: "user_message",
          topic: "chat/user_message",
          payload: {
            session_id: "visible-session",
            context_id: contextId,
            client_message_id: inputId,
            session_io: {
              request: {
                client_message_id: inputId,
                client_metadata: encodeStored({
                  kind: "morphz.platform-input",
                  version: 1,
                  source: {
                    projectId: "visible",
                    conversationId: "visible",
                    targetActantId: "morphz-agent",
                    author: localAccess,
                    createdAt: stamp,
                    body: `输入 ${threadId}`,
                    sharedDefault: false,
                  },
                }),
                message: {
                  content: {
                    encoding: "json",
                    value: encodeStored({
                      input_id: inputId,
                      workspace_id: "visible",
                      author_actant_id: localAccess.actantId,
                    }),
                  },
                },
              },
            },
          },
        },
      };
    }
    return originalRequest(path, method, body);
  };
  try {
    await x.runtime.refreshPlatformActivity(localAccess, ["visible"]);
    // Cold-start lookupBudget = 16 must resolve all Dec 10 and Dec 09 execution
    // roots first instead of spending the budget on oldest Dec 08 dialogue rows.
    assert.equal(lookedUpEventIds.length, 16);
    assert.ok(
      lookedUpEventIds.every(
        (id) => id.includes("dec10-exec-") || id.includes("dec09-exec-"),
      ),
      `expected 16 newest execution root lookups, got ${JSON.stringify(lookedUpEventIds)}`,
    );

    const projected = x.runtime
      .capturePlatformRuntimeStatus(localAccess, [])
      .project(new Set(["visible"]));
    const ids = projected.runtime.activity!.threads.map((thread) => thread.id);
    assert.equal(ids[0], "thread-live");
    assert.equal(ids.length, runtimeStatusPageRows);
    for (let i = 0; i < 8; i++) {
      assert.ok(ids.includes(`thread-dec10-exec-${i}`), `missing Dec 10 thread ${i}`);
      assert.ok(ids.includes(`thread-dec09-exec-${i}`), `missing Dec 09 thread ${i}`);
      assert.ok(ids.includes(`thread-dec08-exec-${i}`), `missing Dec 08 exec thread ${i}`);
    }
    // 1 open + 24 execution = 25, remaining 7 slots come from newest Dec 08 chat rows (15..9)
    assert.ok(
      !ids.includes("thread-dec08-old-chat-0"),
      "oldest Dec 08 row should be sliced off first, never Dec 09/10 executions",
    );
    const dec10 = projected.runtime.activity!.threads.find(
      (thread) => thread.id === "thread-dec10-exec-7",
    );
    assert.equal(dec10?.projectId, "visible");
    assert.equal(dec10?.inputId, "input-thread-dec10-exec-7");
  } finally {
    await x.close();
  }
});

test("RuntimeBridge smooths transient running->runnable handoff and stops boundedly without polling", async () => {
  const x = await streamFixture();
  const internal = x.runtime as unknown as {
    contextId(projectId: string): string;
    request(path: string, method?: string, body?: unknown): Promise<unknown>;
    runnableHandoffFirstDelayMs: number;
    runnableHandoffSecondDelayMs: number;
    runnableHandoffPending: Map<string, unknown>;
    runnableHandoffTimer?: object;
  };
  internal.runnableHandoffFirstDelayMs = 25;
  internal.runnableHandoffSecondDelayMs = 40;

  let currentPhase = "running";
  let currentLifecycle = "open";
  let currentControlState = "active";
  let currentRevision = 1;
  let schedulerCurrentReads = 0;
  const contextId = internal.contextId("visible");
  const originalRequest = internal.request.bind(x.runtime);
  internal.request = async (path, method, body) => {
    const pathname = new URL(path, "http://fixture.invalid").pathname;
    if (/^\/api\/admin\/contexts\/[^/]+\/scheduler$/.test(pathname)) {
      const url = new URL(path, "http://fixture.invalid");
      const includeTerminal = url.searchParams.get("include_terminal") === "true";
      if (!includeTerminal) schedulerCurrentReads++;
      return {
        context_id: contextId,
        detail_bounds: {
          limit: 200,
          has_more_threads: false,
          has_more_objectives: false,
          has_more_schedules: false,
        },
        threads: includeTerminal
          ? []
          : [
              {
                source: {
                  event_id: "root-live",
                  context_id: contextId,
                  session_id: "visible-session",
                  root_turn_id: "root-live",
                  activation_id: null,
                },
                phase: currentPhase,
                intent: "清理 Docker 与 Epic Games 释放磁盘",
                thread: {
                  id: "thread-live",
                  kind: "execution",
                  session_id: "visible-session",
                  context_id: contextId,
                  root_turn_id: "root-live",
                  initiating_principal_id: localAccess.principalId,
                  lifecycle: currentLifecycle,
                  control_state: currentControlState,
                  revision: currentRevision,
                  created_at: "2026-12-10T09:37:00.000Z",
                  updated_at: "2026-12-10T09:37:00.000Z",
                },
              },
            ],
        objectives: [],
        schedules: [],
      };
    }
    return originalRequest(path, method, body);
  };

  const frames: RuntimeStatusFrame[] = [];
  const session = x.application.session(localAccess, () => {});
  x.runtime.start();
  const dispose = await session.observeRuntimeStatus(
    (frame) => frames.push(runtimeStatusFrameSchema.parse(frame)),
    () => {},
  );
  try {
    await until(
      () => frames.some((f) => f.runtime.connected),
      "connected frame missing",
    );
    await x.runtime.tick();
    await until(
      () => x.peer.active() > 0,
      "observer ws did not open",
    );
    await x.runtime.refreshPlatformActivity(localAccess, ["visible"]);
    await until(
      () =>
        frames.some(
          (f) =>
            f.runtime.activity?.threads.find((t) => t.id === "thread-live")
              ?.phase === "running",
        ),
      "initial running frame missing",
    );

    // Case 1: transient runnable between activation handoffs recovers to running within first window
    const beforeCase1 = frames.length;
    currentPhase = "runnable";
    currentRevision++;
    x.peer.append("visible-session", "runtime/thread_result", {
      thread_id: "thread-live",
    });
    await until(
      () => !!internal.runnableHandoffTimer,
      "handoff verification timer was not armed",
    );
    currentPhase = "running";
    currentRevision++;
    await until(
      () =>
        frames
          .slice(beforeCase1)
          .some(
            (f) =>
              f.runtime.activity?.threads.find((t) => t.id === "thread-live")
                ?.revision === currentRevision,
          ),
      "thread did not recover to running after bounded handoff verification",
    );
    assert.ok(
      frames
        .slice(beforeCase1)
        .every(
          (f) =>
            f.runtime.activity?.threads.find((t) => t.id === "thread-live")
              ?.phase !== "runnable",
        ),
      "transient running->runnable handoff should not expose 待执行 before verification",
    );
    await until(
      () => internal.runnableHandoffPending.size === 0 && !internal.runnableHandoffTimer,
      "handoff state should clear when thread returns to running",
    );

    // Case 2: persistent runnable publishes honestly after first window and stops completely after second check
    currentPhase = "runnable";
    currentRevision++;
    x.peer.append("visible-session", "runtime/execution", {
      thread_id: "thread-live",
    });
    await until(
      () =>
        frames.at(-1)?.runtime.activity?.threads.find((t) => t.id === "thread-live")
          ?.phase === "runnable",
      "persistent runnable phase must be exposed after first verification window",
    );
    await until(
      () => internal.runnableHandoffPending.size === 0 && !internal.runnableHandoffTimer,
      "handoff verification must terminate boundedly after final check",
    );
    const settledReads = schedulerCurrentReads;
    await pause(120);
    assert.equal(
      schedulerCurrentReads,
      settledReads,
      "idle healthy runtime must perform zero periodic reads after bounded verification ends",
    );

    // Case 3: pause and waiting must never be delayed
    currentPhase = "running";
    currentRevision++;
    x.peer.append("visible-session", "runtime/thread_activation_state", {
      thread_id: "thread-live",
      status: "running",
    });
    await until(
      () =>
        frames.at(-1)?.runtime.activity?.threads.find((t) => t.id === "thread-live")
          ?.phase === "running",
      "thread should reflect running hint immediately",
    );
    currentPhase = "runnable";
    currentControlState = "paused";
    currentRevision++;
    x.peer.append("visible-session", "runtime/execution", {
      thread_id: "thread-live",
    });
    await until(
      () => {
        const latest = frames
          .at(-1)
          ?.runtime.activity?.threads.find((t) => t.id === "thread-live");
        return latest?.controlState === "paused" && latest.phase === "runnable";
      },
      "paused thread must publish immediately without handoff smoothing",
    );
    assert.equal(internal.runnableHandoffPending.size, 0);
  } finally {
    dispose();
    await x.close();
  }
});
