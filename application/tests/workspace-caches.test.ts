import test from "node:test";
import assert from "node:assert/strict";
import {
  LruCache,
  activeWorkspaceCacheScope,
  artifactVersionsCache,
  bookmarksCache,
  composerPopoverCache,
  contentDirectoryCache,
  contentGraphCache,
  directoriesListCache,
  documentMarksCache,
  modelCatalogCache,
  notificationsCacheState,
  projectOverviewCache,
  projectUnderstandingCache,
  readerBookCache,
  retainReaderPdfDocument,
  scriptEditorCache,
  syncWorkspaceCacheScope,
  workRelationsCache,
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

test("PDF leases preserve a shared worker for live readers and release the last owner", async () => {
  syncWorkspaceCacheScope(null);
  let loaded = 0;
  let destroyed = 0;
  const load = () => ({
    promise: Promise.resolve({ id: ++loaded } as unknown as import("pdfjs-dist").PDFDocumentProxy),
    async dispose() {
      destroyed++;
    },
  });
  const original = retainReaderPdfDocument("book/1", load);
  const second = retainReaderPdfDocument("book/1", load);
  assert.equal(original.promise, second.promise);
  original.release();
  await Promise.resolve();
  assert.equal(destroyed, 0);
  second.release();
  const comparison = retainReaderPdfDocument("book/1", load);
  await Promise.resolve();
  assert.equal(comparison.promise, original.promise);
  assert.equal(destroyed, 0, "a same-commit switch to OCR retains the live worker");
  comparison.release();
  comparison.release();
  await Promise.resolve();
  assert.equal(destroyed, 1);
  assert.equal(readerBookCache.pdfDocs.size, 0);
  const reopened = retainReaderPdfDocument("book/1", load);
  assert.notEqual(reopened.promise, original.promise);
  assert.equal(loaded, 2);
  reopened.release();
  await Promise.resolve();
  assert.equal(destroyed, 2);
});

test("PDF leases cancel unresolved loading tasks on eviction and workspace identity changes", async () => {
  let destroyed = 0;
  const fakeDoc = (id: string) => ({
    promise: new Promise<import("pdfjs-dist").PDFDocumentProxy>(() => {}),
    async dispose() {
      assert.ok(id);
      destroyed++;
    },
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
  projectOverviewCache.set("scope-a:proj-1", { revision: 1, platformRevision: 1, snapshot: {} as never });
  projectUnderstandingCache.set("scope-a:proj-1", { platformRevision: 1, value: null });
  contentGraphCache.set("scope-a:graph", { catalogVersion: 1, snapshot: {} as never });
  workRelationsCache.set("scope-a:obj-1", { platformRevision: 1, items: [] });
  documentMarksCache.set("scope-a:obj-1:1", { readerRevision: 1, marks: [], nextCursor: null, hasMore: false });

  const issued = Array.from({ length: 5 }, (_, index) => {
    const id = `doc-${index + 1}`;
    return retainReaderPdfDocument(id, () => fakeDoc(id));
  });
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
  assert.equal(projectOverviewCache.size, 0);
  assert.equal(projectUnderstandingCache.size, 0);
  assert.equal(contentGraphCache.size, 0);
  assert.equal(workRelationsCache.size, 0);
  assert.equal(documentMarksCache.size, 0);

  const current = retainReaderPdfDocument("doc-5", () => fakeDoc("new doc-5"));
  for (const old of issued) old.release();
  await Promise.resolve();
  assert.equal(readerBookCache.pdfDocs.peek("doc-5")?.promise, current.promise);
  assert.equal(destroyed, 5, "a retired lease cannot dispose the replacement");
  assert.equal(syncWorkspaceCacheScope(null), true);
  assert.equal(destroyed, 6);
  assert.equal(syncWorkspaceCacheScope(null), false);
});
