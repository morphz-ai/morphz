import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer as createNetServer } from "node:net";
import test from "node:test";
import { createAppServer } from "../apps/service/src/http.js";
import {
  Application,
  applicationFailure,
  invokeApplication,
} from "../packages/application/src/application.js";
import { LocalApplicationConnection } from "../packages/application/src/local-connection.js";
import { RuntimeBridge } from "../packages/application/src/runtime.js";
import {
  ApplicationRequestError,
  type ApplicationMethod,
} from "../packages/core/src/application-api.js";
import { disconnectedRuntime } from "../packages/core/src/conversation.js";
import { HttpApplicationClient } from "../packages/core/src/http-application-client.js";
import { localAccess } from "../packages/core/src/model.js";
import { PlatformClient } from "../apps/web/src/platform-client.js";
import { readPlatformWorkspace } from "../apps/web/src/platform-workspace-view.js";
import { agentDomainFixture } from "./agent-domain-fixture.js";
import { runtimeChangeFixture } from "./runtime-change-fixture.js";

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close((error) =>
        error || !address || typeof address === "string"
          ? reject(error ?? new Error("Missing port"))
          : resolve(address.port),
      );
    });
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

test("无参 platform.bootstrap 保持纯身份契约，{ includeStartup: true } 经 Local/HTTP 返回一次性预热并使 1-RTT 壳层零冗余读取", async () => {
  const f = await agentDomainFixture();
  const peer = await runtimeChangeFixture(["default"]);
  peer.intercept(async (path) => {
    const pathname = new URL(path, "http://fixture.invalid").pathname;
    if (pathname === "/api/admin/status") return { body: { model: "deepseek-flash" } };
    if (pathname === "/api/session-io/capabilities")
      return {
        body: {
          enabled: true,
          client_metadata: true,
          harnesses: [],
          retained_harnesses: [],
        },
      };
    if (pathname === "/api/admin/approvals") return { body: { approvals: [], has_more: false } };
    if (pathname === "/api/admin/delegations")
      return { body: { delegations: [], has_more: false } };
  });
  const runtime = new RuntimeBridge(
    f.transport,
    { url: peer.origin, token: peer.token, namespace: "startup-test" },
    undefined,
    false,
  );
  const appOptions = {
    cloudWorkspaceProjection: true,
    runtime,
    platformWork: f.domains.work,
    platformDocuments: f.domains.content,
    platformScripts: {
      authority: f.domains.content.authority,
      platform: f.domains.content.platform,
      studio: f.domains.content.studio,
      instanceIds: f.domains.content.instanceIds,
    },
    platformReader: f.domains.reader,
    images: f.domains.images,
    uiPackages: f.domains.uiPackages,
    cognitiveApps: f.domains.cognitiveApps,
  };
  const app = new Application(f.transport, appOptions);
  const port = await freePort();
  const httpServer = createAppServer(f.transport, {
    ...appOptions,
    port,
    webRoot: "/nonexistent",
  });
  await new Promise<void>((resolve) =>
    httpServer.listen(port, "127.0.0.1", resolve),
  );
  const local = new LocalApplicationConnection(app);
  const unhosted = new LocalApplicationConnection(
    new Application(f.transport, { ...appOptions, cloudWorkspaceProjection: false }),
  );
  try {
    const httpBase = `http://127.0.0.1:${port}`;
    // 1. Plain GET /api/platform/bootstrap preserves pure boot payload (no startup).
    const plainBootRes = await fetch(`${httpBase}/api/platform/bootstrap`);
    assert.equal(plainBootRes.status, 200);
    const plainBoot = (await plainBootRes.json()) as Record<string, unknown>;
    assert.equal("startup" in plainBoot, false);

    // 2. HTTP X-Morphz-Startup: 1 on exact /api/platform/bootstrap returns startup bundle.
    const httpClient = new HttpApplicationClient(httpBase);
    const httpStartup = (await httpClient.call("platform.bootstrap", {
      includeStartup: true,
    })) as Record<string, unknown>;
    assert.ok(httpStartup.startup && typeof httpStartup.startup === "object");

    // 3. LocalApplicationConnection also supports { includeStartup: true } while preserving plain call().
    const localPlain = (await local.call("platform.bootstrap")) as Record<
      string,
      unknown
    >;
    assert.equal("startup" in localPlain, false);
    const desktopBoot = (await unhosted.call("platform.bootstrap", {
      includeStartup: true,
    })) as { startup?: unknown; capabilities: { cloudWorkspaceProjection?: true } };
    assert.equal(desktopBoot.startup, undefined);
    assert.equal(desktopBoot.capabilities.cloudWorkspaceProjection, undefined);

    const calledMethods: ApplicationMethod[] = [];
    const client = await PlatformClient.connect(
      {
        async call(method, params, options) {
          calledMethods.push(method);
          return local.call(method, params, options);
        },
      },
      undefined,
      { includeStartup: true },
    );
    assert.deepEqual(calledMethods, ["platform.bootstrap"]);

    const nav = await client.navigationRuntime();
    assert.deepEqual(
      calledMethods,
      ["platform.bootstrap"],
      "prefilled navigationRuntime(no scope) consumes startup without RPC",
    );

    const personal = await client.ensurePersonalSpaces();
    await client.appViews();
    const historyGate = deferred<void>();
    const historyStarted = deferred<void>();
    const historyScope = {
      projectId: personal.dialogueId,
      conversationId: personal.dialogueId,
    };
    const inputId = randomUUID();
    const wrappedCalls: ApplicationMethod[] = [];
    const shellEvents: string[] = [];

    // Seed an empty-delivery history response carrying inline contentDeliveries.
    const spyClient = await PlatformClient.connect(
      {
        async call(method, params, options) {
          wrappedCalls.push(method);
          if (method === "conversations.history") {
            historyStarted.resolve();
            await historyGate.promise;
            return {
              inputs: [
                {
                  id: inputId,
                  projectId: historyScope.projectId,
                  conversationId: historyScope.conversationId,
                  author: localAccess,
                  targetActantId: "morphz-agent",
                  body: "cold-start message",
                  createdAt: "2026-12-08T12:00:00.000Z",
                },
              ],
              runtime: { ...disconnectedRuntime, configured: true },
              scriptOutputs: [],
              contentDeliveries: [],
              nextCursor: null,
            };
          }
          return local.call(method, params, options);
        },
      },
      undefined,
      { includeStartup: true },
    );

    const workspacePromise = readPlatformWorkspace(
      spyClient,
      await spyClient.appViews(),
      1,
      { ...disconnectedRuntime, configured: true },
      undefined,
      undefined,
      { scope: historyScope },
      undefined,
      undefined,
      await spyClient.ensurePersonalSpaces(),
      nav.historyVersion,
      undefined,
      (shell) => {
        shellEvents.push(
          `shell:${shell.workspace.projects.length}:${shell.historyScope.conversationId}`,
        );
      },
    );

    await historyStarted.promise;
    assert.equal(
      shellEvents.length,
      1,
      "shell-first paint fires before deferred conversations.history resolves",
    );
    assert.ok(shellEvents[0]!.startsWith("shell:"));

    historyGate.resolve();
    const full = await workspacePromise;
    assert.equal(full.workspace.inputs.length, 1);
    assert.deepEqual(
      wrappedCalls,
      ["platform.bootstrap", "conversations.history"],
      "1-RTT startup + 1-RTT history (0 extra catalog/deliveries RPCs)",
    );
  } finally {
    unhosted.close();
    local.close();
    httpServer.closeAllConnections?.();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await runtime.stop();
    await peer.close();
    await f.close();
  }
});

test("旧版服务端无 startup 字段或目录在聚合期间发生并发变更时，安全回退为常规分页读取", async () => {
  const f = await agentDomainFixture();
  try {
    const app = new Application(f.transport, {
      cloudWorkspaceProjection: true,
      platformWork: f.domains.work,
      platformDocuments: f.domains.content,
      platformScripts: {
        authority: f.domains.content.authority,
        platform: f.domains.content.platform,
        studio: f.domains.content.studio,
        instanceIds: f.domains.content.instanceIds,
      },
      platformReader: f.domains.reader,
      images: f.domains.images,
      uiPackages: f.domains.uiPackages,
      cognitiveApps: f.domains.cognitiveApps,
    });

    // 1. Legacy server omits startup even when includeStartup: true -> seamless fallback.
    const fallbackCalls: ApplicationMethod[] = [];
    const legacyClient = await PlatformClient.connect(
      {
        async call(method, params, options) {
          fallbackCalls.push(method);
          try {
            return await invokeApplication(
              app.session(localAccess),
              method === "platform.bootstrap" ? "platform.bootstrap" : method,
              method === "platform.bootstrap" ? undefined : params,
              "legacy-fallback-token",
              options?.signal ?? new AbortController().signal,
            );
          } catch (error) {
            const failure = applicationFailure(error);
            throw new ApplicationRequestError(
              failure.status,
              failure.message,
              failure.code,
            );
          }
        },
      },
      undefined,
      { includeStartup: true },
    );
    await legacyClient.ensurePersonalSpaces();
    await legacyClient.taskCounts();
    assert.deepEqual(fallbackCalls, [
      "platform.bootstrap",
      "spaces.ensure",
      "tasks.counts",
    ]);

    // 2. Catalog revision bump mid-aggregation omits startup cleanly.
    const session = app.session(localAccess);
    const originalNav = f.domains.work.service.conversationNavigation.bind(
      f.domains.work.service,
    );
    let navReads = 0;
    let bumped = false;
    f.domains.work.service.conversationNavigation = async (actor) => {
      const value = await originalNav(actor);
      navReads += 1;
      if (navReads === 2 && !bumped) {
        bumped = true;
        return {
          ...value,
          catalogVersion: value.catalogVersion + 1,
        };
      }
      return value;
    };
    const raced = (await invokeApplication(
      session,
      "platform.bootstrap",
      { includeStartup: true },
      "race-token",
      new AbortController().signal,
    )) as Record<string, unknown>;
    assert.equal(
      "startup" in raced,
      false,
      "inconsistent catalogVersion mid-bootstrap omits startup rather than returning mixed revisions",
    );
  } finally {
    await f.close();
  }
});

test("conversations.history 在真实 host 下并发携带关联 contentDeliveries 并在前端复用", async () => {
  const f = await agentDomainFixture();
  const peer = await runtimeChangeFixture(["default"]);
  peer.intercept(async (path) => {
    const pathname = new URL(path, "http://fixture.invalid").pathname;
    if (pathname === "/api/admin/status") return { body: { model: "deepseek-flash" } };
    if (pathname === "/api/session-io/capabilities")
      return {
        body: {
          enabled: true,
          client_metadata: true,
          harnesses: [],
          retained_harnesses: [],
        },
      };
    if (pathname.startsWith("/api/sessions/") && pathname.endsWith("/timeline")) {
      return {
        body: {
          entries: [],
          next_before: null,
          text_only: false,
        },
      };
    }
    if (pathname.startsWith("/api/sessions/") && pathname.endsWith("/events")) {
      return {
        body: {
          session_id: "default",
          events: [],
          has_more: false,
          next_before_sequence: null,
          latest_sequence: 0,
        },
      };
    }
    return undefined;
  });
  const runtime = new RuntimeBridge(
    f.transport,
    { url: peer.origin, token: peer.token, namespace: "history-deliveries-test" },
    undefined,
    false,
  );
  const bound = f.domains.bindRuntime(runtime);
  const app = new Application(f.transport, {
    runtime,
    platformWork: f.domains.work,
    platformDocuments: f.domains.content,
    platformScripts: {
      authority: f.domains.content.authority,
      platform: f.domains.content.platform,
      studio: f.domains.content.studio,
      instanceIds: f.domains.content.instanceIds,
    },
    platformReader: f.domains.reader,
    images: f.domains.images,
    uiPackages: f.domains.uiPackages,
    cognitiveApps: f.domains.cognitiveApps,
  });
  try {
    const session = app.session(localAccess);
    const spaces = await session.ensurePlatformSpaces();
    const res = (await session.platformConversationHistory({
      projectId: spaces.dialogueId,
      conversationId: spaces.dialogueId,
    })) as { contentDeliveries?: unknown[] };
    assert.deepEqual(res.contentDeliveries, []);
  } finally {
    await f.domains.unbindRuntime(bound.authority);
    await runtime.stop();
    await peer.close();
    await f.close();
  }
});

test("含对话历史与事项的全量 1-RTT 启动：消费 scopeHint、零冗余 RPC、拒绝越权 hint、并在写入漂移时安全回退", async () => {
  const f = await agentDomainFixture();
  const seedApp = new Application(f.transport, {
    platformWork: f.domains.work,
  });
  const seedSession = seedApp.session(localAccess);
  const spaces = await seedSession.ensurePlatformSpaces();
  const projectId = randomUUID();
  await seedSession.createPlatformProject({
    commandId: randomUUID(),
    projectId,
    title: "Parallel Startup Project",
  });
  await seedSession.createPlatformTask({
    commandId: randomUUID(),
    taskId: randomUUID(),
    projectId,
    title: "Preloaded startup task",
    assigneeId: localAccess.actantId,
  });
  const peer = await runtimeChangeFixture([spaces.dialogueId, projectId]);
  let latestSequence = 2;
  let bumpSeqDuringRead = false;
  let sessionHeadCalls = 0;
  peer.intercept(async (path) => {
    const url = new URL(path, "http://fixture.invalid");
    const pathname = url.pathname;
    if (pathname === "/api/admin/status") return { body: { model: "deepseek-flash" } };
    if (pathname === "/api/admin/inference") {
      return {
        body: {
          model: "deepseek-flash",
          model_options: [{ id: "deepseek-flash", label: "DeepSeek Flash" }],
          reasoning_effort: "medium",
        },
      };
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
    if (pathname === "/api/admin/approvals") return { body: { approvals: [], has_more: false } };
    if (pathname === "/api/admin/delegations") return { body: { delegations: [], has_more: false } };
    const sessionMatch = /^\/api\/sessions\/([^/]+)\/(timeline|events|policy)$/.exec(pathname);
    if (sessionMatch) {
      const sessionId = decodeURIComponent(sessionMatch[1]!);
      if (sessionMatch[2] === "events") {
        sessionHeadCalls += 1;
        if (bumpSeqDuringRead && sessionHeadCalls % 2 === 0) {
          latestSequence += 1;
        }
        return {
          body: {
            session_id: sessionId,
            events: [],
            has_more: false,
            next_before_sequence: null,
            latest_sequence: latestSequence,
          },
        };
      }
      if (sessionMatch[2] === "timeline") {
        return {
          body: {
            entries: [],
            next_before: null,
            text_only: false,
          },
        };
      }
    }
    return undefined;
  });
  const runtime = new RuntimeBridge(
    f.transport,
    { url: peer.origin, token: peer.token, namespace: "full-1rtt-test" },
    undefined,
    false,
  );
  const bound = f.domains.bindRuntime(runtime);
  const appOptions = {
    cloudWorkspaceProjection: true,
    runtime,
    platformWork: f.domains.work,
    platformDocuments: f.domains.content,
    platformScripts: {
      authority: f.domains.content.authority,
      platform: f.domains.content.platform,
      studio: f.domains.content.studio,
      instanceIds: f.domains.content.instanceIds,
    },
    platformReader: f.domains.reader,
    images: f.domains.images,
    uiPackages: f.domains.uiPackages,
    cognitiveApps: f.domains.cognitiveApps,
  };
  const app = new Application(f.transport, appOptions);
  const port = await freePort();
  const httpServer = createAppServer(f.transport, {
    ...appOptions,
    port,
    webRoot: "/nonexistent",
  });
  await new Promise<void>((resolve) =>
    httpServer.listen(port, "127.0.0.1", resolve),
  );
  const local = new LocalApplicationConnection(app);
  try {
    const httpBase = `http://127.0.0.1:${port}`;
    // 1. Plain GET /api/platform/bootstrap without X-Morphz-Startup: 1 must still reject query params.
    const badPlain = await fetch(
      `${httpBase}/api/platform/bootstrap?projectId=${projectId}&conversationId=${projectId}`,
    );
    assert.equal(badPlain.status, 400);

    // 2. Default scope cold startup consumes 1 single RPC (no conversations.history, no tasks.list, no models).
    const called: ApplicationMethod[] = [];
    const coldClient = await PlatformClient.connect(
      {
        call(method, params, options) {
          called.push(method);
          return local.call(method, params, options);
        },
      },
      undefined,
      { includeStartup: true },
    );
    const nav = await coldClient.navigationRuntime();
    const instances = await coldClient.appViews();
    const preparedPersonal = await coldClient.ensurePersonalSpaces();
    const shellEvents: string[] = [];
    const workspaceResult = await readPlatformWorkspace(
      coldClient,
      instances,
      1,
      nav.runtime,
      undefined,
      undefined,
      {},
      undefined,
      undefined,
      preparedPersonal,
      nav.historyVersion,
      undefined,
      (shell) => {
        shellEvents.push(shell.historyScope?.conversationId ?? "none");
      },
    );
    assert.deepEqual(
      called,
      ["platform.bootstrap"],
      "warm startup satisfies catalog + tasks + prefilled history in 1 single RPC",
    );
    assert.equal(
      shellEvents.length,
      0,
      "prefilled history renders immediately without empty shell flash",
    );
    assert.equal(workspaceResult.catalog.tasksLoaded, true);
    assert.equal(workspaceResult.catalog.tasks.length, 1);
    assert.equal(workspaceResult.catalog.tasks[0]?.title, "Preloaded startup task");
    const verified = await coldClient.navigationRuntime(undefined, workspaceResult.historyScope);
    assert.deepEqual(called, ["platform.bootstrap", "runtime.navigation"]);
    assert.equal(verified.revisions.access, nav.revisions.access);
    const caches = coldClient.consumeStartupCaches();
    assert.ok(caches?.models);
    assert.equal(caches?.models?.current, "deepseek-flash");

    // 3. Authorized non-default scopeHint via HTTP X-Morphz-Startup: 1 targets that exact conversation.
    const httpClient = new HttpApplicationClient(httpBase);
    const projectBoot = (await httpClient.call("platform.bootstrap", {
      includeStartup: true,
      projectId,
      conversationId: projectId,
    })) as {
      startup?: {
        historyScope?: { projectId: string; conversationId: string };
        verified?: boolean;
      };
    };
    assert.deepEqual(projectBoot.startup?.historyScope, {
      projectId,
      conversationId: projectId,
    });
    assert.equal(projectBoot.startup?.verified, true);

    // 4. Unauthorized / unknown scopeHint never touches Runtime for bogus ID and falls back safely.
    const reqCountBeforeBogus = peer.requests.length;
    const bogusId = randomUUID();
    const fallbackBoot = (await httpClient.call("platform.bootstrap", {
      includeStartup: true,
      projectId: bogusId,
      conversationId: bogusId,
    })) as {
      startup?: {
        historyScope?: { projectId: string; conversationId: string };
      };
    };
    assert.deepEqual(fallbackBoot.startup?.historyScope, {
      projectId: spaces.dialogueId,
      conversationId: spaces.dialogueId,
    });
    assert.equal(
      peer.requests.some((req) => req.path.includes(bogusId)),
      false,
      "unauthorized scopeHint must never probe Runtime",
    );
    assert.ok(peer.requests.length > reqCountBeforeBogus);

    // 5. Mid-bootstrap runtime sequence bump omits history/verified so client cannot skip verification.
    sessionHeadCalls = 0;
    bumpSeqDuringRead = true;
    const drifted = (await local.call("platform.bootstrap", {
      includeStartup: true,
    })) as {
      startup?: {
        history?: unknown;
        verified?: unknown;
        historyVersion?: unknown;
      };
    };
    assert.ok(drifted.startup, "catalog startup remains usable on message-only race");
    assert.equal(drifted.startup?.history, undefined);
    assert.equal(drifted.startup?.verified, undefined);
    assert.equal(drifted.startup?.historyVersion, undefined);
  } finally {
    local.close();
    httpServer.closeAllConnections?.();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await f.domains.unbindRuntime(bound.authority);
    await runtime.stop();
    await peer.close();
    await f.close();
  }
});
