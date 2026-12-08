import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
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
  type RuntimeStatusFrame,
} from "../packages/core/src/runtime-status-stream.js";
import { PlatformStore } from "../packages/platform/src/store.js";
import {
  pause,
  runtimeChangeFixture,
  until,
} from "./runtime-change-fixture.js";

async function streamFixture() {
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
  const platform = await PlatformStore.sqlite(
    join(directory, "platform.sqlite"),
    authority.verifier({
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
    }),
  );
  const store = new WorkspaceStore(":memory:");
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
    setPhase(next: string) {
      phase = next;
      revision++;
    },
    async close() {
      await runtime.stop();
      await peer.close();
      await platform.close();
      store.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

test("observeRuntimeStatus pushes initial snapshot, pushes key transitions without polling, deduplicates irrelevant chat noise, and closes on access change", async () => {
  const x = await streamFixture();
  const frames: RuntimeStatusFrame[] = [];
  let closed = 0;
  const session = x.application.session(localAccess, () => {});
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
    await until(
      () => frames.some((f) => f.runtime.connected && f.runtime.activity?.available),
      "connected runtime-status frame with settled activity arrives via push",
    );
    await pause(100);
    const connectedCount = frames.length;
    const reqsBeforeIdle = x.peer.requests.length;

    await pause(300);
    assert.equal(frames.length, connectedCount, "healthy idle emits 0 frames");
    assert.equal(
      x.peer.requests.length,
      reqsBeforeIdle,
      "healthy idle sends 0 Runtime HTTP polls",
    );

    x.peer.append("chat-noise-session", "runtime/model_stream", { delta: "abc" });
    await pause(250);
    assert.equal(
      frames.length,
      connectedCount,
      "irrelevant chat stream noise pushes 0 status frames",
    );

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

    await x.platform.createProject(
      { credential: "stream-tenant:local-owner" },
      {
        commandId: "create-second",
        projectId: "second",
        title: "Second project",
      },
    );
    await until(
      () => closed >= 1,
      "stream should close when accessVersion changes",
    );
  } finally {
    dispose();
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
