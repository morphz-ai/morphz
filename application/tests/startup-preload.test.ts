import assert from "node:assert/strict";
import test from "node:test";
import {
  clearStartupScopeHint,
  readStartupScopeHint,
  startupScopeKey,
  writeStartupScopeHint,
} from "../apps/web/src/startup-preload-hint.js";
import {
  isColdStartErrorCode,
  startStartupPreload,
} from "../apps/web/src/startup-preload.js";
import {
  RequestError as ApplicationRequestError,
  applicationCall,
} from "../apps/web/src/application-transport.js";
import {
  profileStartupCache,
  sessionEvaluationStartupCache,
  syncWorkspaceCacheScope,
} from "../apps/web/src/cache/workspace-caches.js";

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
  } as unknown as Storage;
}

test("startup-preload-hint validates IDs and startup-preload skips Desktop IPC mode", async () => {
  const storage = memoryStorage();
  assert.equal(readStartupScopeHint(storage), null);

  writeStartupScopeHint({ projectId: "bad/id", conversationId: "also bad" }, storage);
  assert.equal(readStartupScopeHint(storage), null);

  const hint = {
    projectId: "proj-12345678",
    conversationId: "conv-abcdefgh",
  };
  writeStartupScopeHint(hint, storage);
  assert.deepEqual(readStartupScopeHint(storage), hint);
  assert.equal(startupScopeKey(hint), "proj-12345678:conv-abcdefgh");

  let fetchCount = 0;
  const desktopWin = {
    morphzDesktop: { application: {} },
    localStorage: storage,
  } as unknown as Parameters<typeof startStartupPreload>[0];
  const skipped = startStartupPreload(desktopWin, (async () => {
    fetchCount += 1;
    return new Response("{}");
  }) as typeof fetch);
  assert.equal(skipped, null);
  assert.equal(fetchCount, 0);

  clearStartupScopeHint(storage);
  assert.equal(readStartupScopeHint(storage), null);
});

test("startStartupPreload prefetches Web bootstrap, applicationCall consumes once, and mismatch/logout aborts", async () => {
  const originalWindow = (globalThis as { window?: unknown }).window;
  const originalFetch = globalThis.fetch;
  try {
    const storage = memoryStorage();
    writeStartupScopeHint(
      { projectId: "proj-12345678", conversationId: "conv-abcdefgh" },
      storage,
    );
    const fakeWin = {
      localStorage: storage,
    } as unknown as Window;
    (globalThis as { window?: unknown }).window = fakeWin;

    const requested: Array<{ url: string; startupHeader: string | null }> = [];
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      requested.push({
        url: String(input),
        startupHeader: headers.get("X-Morphz-Startup"),
      });
      return new Response(
        JSON.stringify({
          centerId: "00000000-0000-4000-8000-000000000001",
          principalId: "human-1",
          actantId: "actant-1",
          csrfToken: "csrf-1",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;
    globalThis.fetch = mockFetch;

    // 1. Preload initiates GET /api/platform/bootstrap?projectId=...&conversationId=... with X-Morphz-Startup: 1
    const handle = startStartupPreload(
      fakeWin as unknown as Parameters<typeof startStartupPreload>[0],
      mockFetch,
    );
    assert.ok(handle);
    assert.equal(requested.length, 1);
    assert.equal(
      requested[0]!.url,
      "/api/platform/bootstrap?projectId=proj-12345678&conversationId=conv-abcdefgh",
    );
    assert.equal(requested[0]!.startupHeader, "1");

    // 2. Matching initial applicationCall consumes preload once (still 1 fetch total).
    const first = (await applicationCall("platform.bootstrap", {
      includeStartup: true,
      projectId: "proj-12345678",
      conversationId: "conv-abcdefgh",
    })) as { csrfToken: string };
    assert.equal(first.csrfToken, "csrf-1");
    assert.equal(requested.length, 1);
    assert.equal(fakeWin.__morphzStartupPreload, undefined);

    // 3. Non-2xx (401) from preload bubbles through applicationCall as ApplicationRequestError(401) without second fetch.
    let unauthorizedFetches = 0;
    const unauthorizedPreload = startStartupPreload(
      fakeWin as unknown as Parameters<typeof startStartupPreload>[0],
      (async () => {
        unauthorizedFetches += 1;
        return new Response(JSON.stringify({ code: "unauthorized" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch,
    );
    assert.ok(unauthorizedPreload);
    await assert.rejects(
      () =>
        applicationCall("platform.bootstrap", {
          includeStartup: true,
          projectId: "proj-12345678",
          conversationId: "conv-abcdefgh",
        }),
      (err: unknown) =>
        err instanceof ApplicationRequestError &&
        err.status === 401 &&
        err.code === "unauthorized",
    );
    assert.equal(unauthorizedFetches, 1);
    assert.equal(fakeWin.__morphzStartupPreload, undefined);

    // 4. Mismatched scopeHint aborts old preload and issues a fresh fetch.
    const mismatched = startStartupPreload(
      fakeWin as unknown as Parameters<typeof startStartupPreload>[0],
      mockFetch,
    );
    assert.ok(mismatched);
    assert.equal(mismatched!.controller.signal.aborted, false);
    await applicationCall("platform.bootstrap", {
      includeStartup: true,
      projectId: "proj-99999999",
      conversationId: "conv-99999999",
    });
    assert.equal(mismatched!.controller.signal.aborted, true);
    assert.equal(requested.length, 3);

    // 5. Logout clears & aborts any lingering preload.
    const lingering = startStartupPreload(
      fakeWin as unknown as Parameters<typeof startStartupPreload>[0],
      mockFetch,
    );
    assert.ok(lingering);
    await applicationCall("logout").catch(() => {});
    assert.equal(lingering!.controller.signal.aborted, true);
    assert.equal(fakeWin.__morphzStartupPreload, undefined);
  } finally {
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
    globalThis.fetch = originalFetch;
  }
});

test("profileStartupCache and sessionEvaluationStartupCache survive same-scope hydrate and clear on identity change", () => {
  syncWorkspaceCacheScope(null);
  syncWorkspaceCacheScope("center-1:human-1:csrf-1:1");
  profileStartupCache.set("center-1:human-1:csrf-1", {
    human: {
      id: "human-1",
      name: "Alice",
      avatar: { media: null, revision: 1 },
      bio: "",
    },
    agent: {
      id: "agent-1",
      name: "Morphz",
      avatar: { media: null, revision: 1 },
      persona: "",
      instructions: "",
    },
    revision: 1,
  } as never);
  sessionEvaluationStartupCache.set("eval-key-1", {
    source: "runtime",
    scope: { kind: "thread", projectId: "p1", conversationId: "c1" },
    defaults: { model: "m1", reasoningEffort: "medium" },
    fingerprint: "fp1",
  } as never);

  // Repeating syncWorkspaceCacheScope with same scope returns false and retains hydrated entries.
  assert.equal(syncWorkspaceCacheScope("center-1:human-1:csrf-1:1"), false);
  assert.equal(profileStartupCache.size, 1);
  assert.equal(sessionEvaluationStartupCache.size, 1);

  // Identity / CSRF generation bump clears both startup caches immediately.
  assert.equal(syncWorkspaceCacheScope("center-1:human-1:csrf-2:1"), true);
  assert.equal(profileStartupCache.size, 0);
  assert.equal(sessionEvaluationStartupCache.size, 0);
});

test("isColdStartErrorCode covers all cloud durable-host and worker transient codes", () => {
  for (const code of [
    "runtime_parking",
    "cloud_runtime_unavailable",
    "edge_runtime_sleeping",
    "runtime_not_ready",
    "workspace_not_ready",
    "workspace_not_running",
    "workspace_admission_unavailable",
    "workspace_service_unavailable",
    "workspace_unavailable",
    "workspace_response_lost",
    "runtime_response_lost",
    "startup_timeout",
    "storage_busy",
  ]) {
    assert.equal(isColdStartErrorCode(code), true, `expected cold-start code: ${code}`);
  }
  assert.equal(isColdStartErrorCode("storage_error"), false);
  assert.equal(isColdStartErrorCode("unauthorized"), false);
});
