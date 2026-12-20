import assert from "node:assert/strict";
import test from "node:test";
import { platformWritingStore } from "../apps/web/src/features/writing/writer-store.js";

test("platformWritingStore converts 409 on prior-draft recovery replay into conflict state instead of throwing", async () => {
  const storage = new Map<string, string>();
  const mockLocalStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => {
      storage.set(k, v);
    },
    removeItem: (k: string) => {
      storage.delete(k);
    },
  };
  const prevStorageDesc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const prevWindow = (globalThis as Record<string, unknown>).window;
  const prevFetch = globalThis.fetch;
  Object.defineProperty(globalThis, "localStorage", {
    value: mockLocalStorage,
    configurable: true,
    writable: true,
  });
  (globalThis as Record<string, unknown>).window = {
    localStorage: mockLocalStorage,
  };
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    return new Response(JSON.stringify({ error: "版本已更新，请重新加载。" }), {
      status: 409,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  try {
    const store = platformWritingStore("proj-1", "scope-1", "view-1");
    // Seed an unconfirmed prior draft in localStorage (as left after an uncertain network save)
    const draftKey = "morphz:scope-1:writing:proj-1:unconfirmed:view-1";
    const priorDraft = {
      id: "doc-1",
      revision: 1,
      title: "旧标题",
      text: "旧正文",
      command: "cmd-prior-1",
      updatedAt: "2026-12-20T00:00:00.000Z",
    };
    // Discover actual prefixed key written by scopedStorage via preference/recovery
    await store.stage?.({
      ...priorDraft,
      title: "新标题",
      text: "新正文",
      command: "cmd-new-2",
    });
    // Find the key prefix used by scopedStorage
    const stagedKey = [...storage.keys()].find((k) => k.includes("unsubmitted:view-1"));
    assert.ok(stagedKey, `expected staged key in ${JSON.stringify([...storage.keys()])}`);
    const unconfirmedKey = stagedKey.replace("unsubmitted:view-1", "unconfirmed:view-1");
    storage.set(unconfirmedKey, JSON.stringify({ draft: priorDraft }));
    void draftKey;

    const result = await store.save({
      id: "doc-1",
      revision: 1,
      title: "新标题",
      text: "新正文",
      command: "cmd-new-2",
      updatedAt: "2026-12-20T00:01:00.000Z",
    });
    assert.equal(fetchCalls, 1);
    assert.equal(result.status, "conflict");
    const savedPrior = JSON.parse(storage.get(unconfirmedKey) ?? "null") as {
      conflict?: boolean;
      draft?: { command: string };
    } | null;
    assert.equal(savedPrior?.conflict, true);
    assert.equal(savedPrior?.draft?.command, "cmd-prior-1");
  } finally {
    globalThis.fetch = prevFetch;
    if (prevStorageDesc) {
      Object.defineProperty(globalThis, "localStorage", prevStorageDesc);
    } else {
      delete (globalThis as Record<string, unknown>).localStorage;
    }
    if (prevWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = prevWindow;
    }
  }
});
