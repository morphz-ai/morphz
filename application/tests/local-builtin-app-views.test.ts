import assert from "node:assert/strict";
import test from "node:test";
import {
  browserApplication,
  automationApplication,
  cognitionApplication,
  codeApplication,
  collaboratorsApplication,
  monitorApplication,
  objectsApplication,
  readerApplication,
  scriptStudioApplication,
  terminalApplication,
  writingApplication,
  type ApplicationInstance,
} from "../packages/core/src/applications.js";
import {
  closeLocalBuiltinAppView,
  isBuiltinViewApplication,
  isLocalBuiltinViewId,
  launchLocalBuiltinAppView,
  mergeWithLocalBuiltinAppViews,
  readLocalBuiltinAppViews,
  saveLocalBuiltinAppView,
} from "../apps/web/src/data/local-builtin-app-views.js";

function withMockLocalStorage(fn: (storage: Map<string, string>) => void) {
  const map = new Map<string, string>();
  const prev = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => {
        map.set(key, String(value));
      },
      removeItem: (key: string) => {
        map.delete(key);
      },
      clear: () => {
        map.clear();
      },
      key: (index: number) => [...map.keys()][index] ?? null,
      get length() {
        return map.size;
      },
    } as Storage,
  });
  try {
    fn(map);
  } finally {
    if (prev) Object.defineProperty(globalThis, "localStorage", prev);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
}

test("isBuiltinViewApplication recognizes all builtin apps and rejects others", () => {
  for (const app of [
    objectsApplication,
    browserApplication,
    writingApplication,
    terminalApplication,
    monitorApplication,
    automationApplication,
    cognitionApplication,
    codeApplication,
    collaboratorsApplication,
    readerApplication,
    scriptStudioApplication,
  ]) {
    assert.equal(isBuiltinViewApplication(app.id, app.version), true);
    assert.equal(isBuiltinViewApplication(app.id), true);
    assert.equal(isBuiltinViewApplication(app.id, "9.9.9"), false);
  }
  assert.equal(isBuiltinViewApplication("example.sandbox", "1.0.0"), false);
  assert.equal(isBuiltinViewApplication("morphz.unknown", "1.0.0"), false);
});

test("local builtin launch, reuse, state merge, CAS save, and close", () => {
  withMockLocalStorage(() => {
    const scope = "center-1:principal-1";
    const workspaceId = "proj-1";

    // Reject non-builtin app
    assert.throws(
      () =>
        launchLocalBuiltinAppView({
          scope,
          currentInstances: [],
          workspaceId,
          applicationId: "example.sandbox",
          applicationVersion: "1.0.0",
          state: {},
        }),
      /非内置/,
    );

    // 1. Fresh launch creates local-view instance at revision 1
    const first = launchLocalBuiltinAppView({
      scope,
      currentInstances: [],
      workspaceId,
      applicationId: readerApplication.id,
      applicationVersion: readerApplication.version,
      state: {
        artifactId: "book-1",
        revision: 2,
        location: { sourceId: "src-1", sectionId: "sec-1", start: 0, end: 10 },
      },
      now: "2026-12-08T00:00:00.000Z",
    });
    assert.equal(isLocalBuiltinViewId(first.id), true);
    assert.equal(first.revision, 1);
    assert.equal(first.status, "open");
    assert.equal(first.state.artifactId, "book-1");

    // 2. Identical launch reuses exact instance without bumping revision
    const identical = launchLocalBuiltinAppView({
      scope,
      currentInstances: [first],
      workspaceId,
      applicationId: readerApplication.id,
      applicationVersion: readerApplication.version,
      state: {
        artifactId: "book-1",
        revision: 2,
        location: { sourceId: "src-1", sectionId: "sec-1", start: 0, end: 10 },
      },
      now: "2026-12-08T00:00:01.000Z",
    });
    assert.equal(identical.id, first.id);
    assert.equal(identical.revision, 1);

    // 3. Re-launching reader with a new artifactId drops prior revision/location
    const switchedBook = launchLocalBuiltinAppView({
      scope,
      currentInstances: [first],
      workspaceId,
      applicationId: readerApplication.id,
      applicationVersion: readerApplication.version,
      state: { artifactId: "book-2" },
      now: "2026-12-08T00:00:02.000Z",
    });
    assert.equal(switchedBook.id, first.id);
    assert.equal(switchedBook.revision, 2);
    assert.deepEqual(switchedBook.state, { artifactId: "book-2" });

    // 4. Stale expectedRevision fails CAS
    assert.throws(
      () =>
        saveLocalBuiltinAppView({
          scope,
          instance: switchedBook,
          expectedRevision: 1,
          state: { artifactId: "book-3" },
        }),
      /应用窗口已变化/,
    );

    // 5. Valid save advances revision
    const saved = saveLocalBuiltinAppView({
      scope,
      instance: switchedBook,
      expectedRevision: 2,
      state: { artifactId: "book-2", revision: 5 },
      now: "2026-12-08T00:00:03.000Z",
    });
    assert.equal(saved.revision, 3);
    assert.deepEqual(saved.state, { artifactId: "book-2", revision: 5 });

    // 6. Stale close fails CAS, valid close removes local instance
    assert.throws(
      () =>
        closeLocalBuiltinAppView({
          scope,
          instance: saved,
          expectedRevision: 2,
        }),
      /应用窗口已变化/,
    );
    const closed = closeLocalBuiltinAppView({
      scope,
      instance: saved,
      expectedRevision: 3,
      now: "2026-12-08T00:00:04.000Z",
    });
    assert.equal(closed.status, "closed");
    assert.equal(closed.revision, 4);
    assert.equal(readLocalBuiltinAppViews(scope).instances.length, 0);
  });
});

test("dismissedServer hides server builtin view until server revision advances, and deduplicates slots", () => {
  withMockLocalStorage(() => {
    const scope = "center-1:principal-1";
    const otherScope = "center-1:principal-2";
    const workspaceId = "proj-1";

    const serverBuiltin: ApplicationInstance = {
      id: "srv-view-1",
      workspaceId,
      applicationId: browserApplication.id,
      applicationVersion: browserApplication.version,
      revision: 3,
      state: { url: "https://example.com" },
      status: "open",
      createdAt: "2026-12-08T00:00:00.000Z",
      updatedAt: "2026-12-08T00:00:10.000Z",
    };
    const sandboxApp: ApplicationInstance = {
      id: "srv-sandbox-1",
      workspaceId,
      applicationId: "example.sandbox",
      applicationVersion: "1.0.0",
      revision: 1,
      state: {},
      status: "open",
      createdAt: "2026-12-08T00:00:01.000Z",
      updatedAt: "2026-12-08T00:00:01.000Z",
    };

    // Save local override on server row
    const overridden = saveLocalBuiltinAppView({
      scope,
      instance: serverBuiltin,
      expectedRevision: 3,
      state: { url: "https://morphz.ai" },
      now: "2026-12-08T00:00:20.000Z",
    });
    assert.equal(overridden.revision, 4);

    // Same server revision keeps local override; other scope is isolated
    const mergedWithOverride = mergeWithLocalBuiltinAppViews({
      scope,
      serverInstances: [serverBuiltin, sandboxApp],
    });
    assert.equal(mergedWithOverride.length, 2);
    assert.equal(
      mergedWithOverride.find((i) => i.id === "srv-view-1")?.state.url,
      "https://morphz.ai",
    );
    assert.equal(
      mergeWithLocalBuiltinAppViews({
        scope: otherScope,
        serverInstances: [serverBuiltin, sandboxApp],
      }).find((i) => i.id === "srv-view-1")?.state.url,
      "https://example.com",
    );

    // Local close records dismissedServer at base server revision (3), hiding same server row
    closeLocalBuiltinAppView({
      scope,
      instance: overridden,
      expectedRevision: 4,
      now: "2026-12-08T00:00:30.000Z",
    });
    const afterDismiss = mergeWithLocalBuiltinAppViews({
      scope,
      serverInstances: [serverBuiltin, sandboxApp],
    });
    assert.deepEqual(
      afterDismiss.map((i) => i.id),
      ["srv-sandbox-1"],
    );
    assert.ok(readLocalBuiltinAppViews(scope).dismissedServer["srv-view-1"]);

    // Local re-open in same slot creates local-view instance
    const localReopened = launchLocalBuiltinAppView({
      scope,
      currentInstances: afterDismiss,
      workspaceId,
      applicationId: browserApplication.id,
      applicationVersion: browserApplication.version,
      state: { url: "https://local.example" },
      now: "2026-12-08T00:00:40.000Z",
    });
    assert.equal(isLocalBuiltinViewId(localReopened.id), true);

    // While server row stays at revision 3, local-view wins and dismissed server row stays hidden
    const mergedLocal = mergeWithLocalBuiltinAppViews({
      scope,
      serverInstances: [serverBuiltin, sandboxApp],
    });
    assert.equal(
      mergedLocal.filter((i) => i.applicationId === browserApplication.id).length,
      1,
    );
    assert.equal(
      mergedLocal.find((i) => i.applicationId === browserApplication.id)?.id,
      localReopened.id,
    );

    // When Agent advances server row to revision 4 & newer updatedAt, it un-dismisses and deduplicates slot
    const agentUpdatedServer: ApplicationInstance = {
      ...serverBuiltin,
      revision: 4,
      state: { url: "https://agent-opened.example" },
      updatedAt: "2026-12-08T00:01:00.000Z",
    };
    const mergedAgent = mergeWithLocalBuiltinAppViews({
      scope,
      serverInstances: [agentUpdatedServer, sandboxApp],
    });
    const browserTabs = mergedAgent.filter(
      (i) => i.applicationId === browserApplication.id,
    );
    assert.equal(browserTabs.length, 1);
    assert.equal(browserTabs[0]!.id, "srv-view-1");
    assert.equal(browserTabs[0]!.state.url, "https://agent-opened.example");
    assert.equal(
      readLocalBuiltinAppViews(scope).dismissedServer["srv-view-1"],
      undefined,
    );
    assert.equal(readLocalBuiltinAppViews(scope).instances.length, 0);

    // activeProjectIds filters out unauthorized/archived workspaces fail-closed
    const extraLocal = launchLocalBuiltinAppView({
      scope,
      currentInstances: mergedAgent,
      workspaceId: "archived-proj",
      applicationId: writingApplication.id,
      applicationVersion: writingApplication.version,
      state: {},
      now: "2026-12-08T00:01:10.000Z",
    });
    const filtered = mergeWithLocalBuiltinAppViews({
      scope,
      serverInstances: [sandboxApp],
      activeProjectIds: new Set([workspaceId]),
    });
    assert.equal(
      filtered.some((i) => i.id === extraLocal.id),
      false,
    );
    // Stale dismissedServer for vanished server IDs is cleaned up
    assert.deepEqual(
      readLocalBuiltinAppViews(scope).dismissedServer,
      {},
    );
    // Local entry for temporarily unloaded workspace stays persisted for fail-closed later check
    assert.equal(
      readLocalBuiltinAppViews(scope).instances.some(
        (i) => i.id === extraLocal.id,
      ),
      true,
    );
  });
});
