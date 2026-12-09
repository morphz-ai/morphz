import test from "node:test";
import assert from "node:assert/strict";
import {
  LruCache,
  activeWorkspaceCacheScope,
  artifactVersionsCache,
  bookmarksCache,
  composerPopoverCache,
  contentDirectoryCache,
  directoriesListCache,
  modelCatalogCache,
  notificationsCacheState,
  readerBookCache,
  scriptEditorCache,
  syncWorkspaceCacheScope,
  workspaceCacheScope,
} from "../apps/web/src/cache/workspace-caches.js";

test("LruCache promotes MRU on get and invokes onEvict strictly on eviction or replacement", () => {
  const evicted: string[] = [];
  const cache = new LruCache<number>(2, (value, key) => {
    evicted.push(`${key}:${value}`);
  });
  cache.set("a", 1);
  cache.set("b", 2);
  assert.equal(cache.get("a"), 1);
  cache.set("c", 3);
  assert.deepEqual(evicted, ["b:2"]);
  assert.equal(cache.peek("a"), 1);
  assert.equal(cache.peek("b"), undefined);
  assert.equal(cache.peek("c"), 3);

  cache.set("c", 30);
  assert.deepEqual(evicted, ["b:2", "c:3"]);
  cache.clear();
  assert.deepEqual(evicted, ["b:2", "c:3", "a:1", "c:30"]);
});

test("readerBookCache.pdfDocs destroys evicted PDFDocumentProxy and syncWorkspaceCacheScope wipes on identity change", async () => {
  let destroyed = 0;
  const fakeDoc = (id: string) => ({
    promise: Promise.resolve({
      id,
      async destroy() {
        destroyed++;
      },
    } as unknown as import("pdfjs-dist").PDFDocumentProxy),
    doc: {
      id,
      async destroy() {
        destroyed++;
      },
    } as unknown as import("pdfjs-dist").PDFDocumentProxy,
  });

  syncWorkspaceCacheScope(
    workspaceCacheScope({
      boot: {
        centerId: "c1",
        principalId: "u1",
        csrfToken: "csrf-1",
      },
      contentAccessGeneration: 1,
    }),
  );
  assert.equal(activeWorkspaceCacheScope(), "c1:u1:csrf-1:1");

  notificationsCacheState.snapshot = {
    mode: "all",
    revision: 3,
    unread: 1,
    items: [],
  };
  contentDirectoryCache.set("dir-1", {
    items: [],
    count: 0,
    nextCursor: null,
    searchError: "",
    matches: [],
  });
  bookmarksCache.lists.set("bm-1", { rows: [], hasMore: false });
  modelCatalogCache.set("models", { current: "m1" });
  artifactVersionsCache.set("av-1", { versions: [], nextCursor: null });
  directoriesListCache.lists.set("dl-1", []);
  composerPopoverCache.set("cp-1", {});
  scriptEditorCache.set("se-1", {} as never);

  for (let i = 1; i <= 5; i++) {
    readerBookCache.pdfDocs.set(`doc-${i}`, fakeDoc(`doc-${i}`));
  }
  assert.equal(readerBookCache.pdfDocs.size, 4);
  assert.equal(destroyed, 1);

  assert.equal(
    syncWorkspaceCacheScope(
      workspaceCacheScope({
        boot: {
          centerId: "c1",
          principalId: "u1",
          csrfToken: "csrf-2",
        },
        contentAccessGeneration: 1,
      }),
    ),
    true,
  );
  assert.equal(destroyed, 5);
  assert.equal(notificationsCacheState.snapshot, null);
  assert.equal(contentDirectoryCache.size, 0);
  assert.equal(bookmarksCache.lists.size, 0);
  assert.equal(modelCatalogCache.size, 0);
  assert.equal(artifactVersionsCache.size, 0);
  assert.equal(directoriesListCache.lists.size, 0);
  assert.equal(composerPopoverCache.size, 0);
  assert.equal(scriptEditorCache.size, 0);

  readerBookCache.pdfDocs.set("doc-6", fakeDoc("doc-6"));
  assert.equal(syncWorkspaceCacheScope(null), true);
  assert.equal(destroyed, 6);
  assert.equal(syncWorkspaceCacheScope(null), false);
});
