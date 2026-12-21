import assert from "node:assert/strict";
import test from "node:test";
import { LocalDocumentStore } from "../packages/application/src/local-document-store.js";

const scopeA = { centerId: "center-1", principalId: "principal-a" };
const scopeB = { centerId: "center-1", principalId: "principal-b" };
const scopeOtherCenter = { centerId: "center-2", principalId: "principal-a" };

test("strict (center_id, principal_id) isolation across docs, L1-L4 lookups, marks, and tags", () => {
  const store = new LocalDocumentStore(":memory:");
  try {
    const docA = store.createDocument(scopeA, {
      projectId: "proj-1",
      entryKind: "file",
      fileKind: "markdown",
      title: "Whitepaper A",
      lastKnownPath: "/tmp/whitepaper-a.md",
      normalizedPath: "/tmp/whitepaper-a.md",
      fsIdentityKey: "posix:10:1001",
      lastSha256: "a".repeat(64),
      fingerprint: Array.from({ length: 64 }, (_, i) => i + 1),
      sizeBytes: 1200,
      mtimeMs: 1000,
      mimeType: "text/markdown; charset=utf-8",
    });

    // Another principal or center must never see docA.
    assert.equal(store.findById(scopeB, docA.localDocId), null);
    assert.equal(store.findById(scopeOtherCenter, docA.localDocId), null);
    assert.equal(store.findByFsIdentity(scopeB, "posix:10:1001"), null);
    assert.equal(store.findByNormalizedPath(scopeB, "/tmp/whitepaper-a.md"), null);
    assert.equal(store.findBySha256(scopeB, "a".repeat(64)), null);
    assert.equal(store.findBySha256(scopeOtherCenter, "a".repeat(64)), null);

    // Adding a mark auto-promotes into Library for scopeA only.
    const mark = store.addMark(scopeA, docA.localDocId, {
      color: "yellow",
      quote: "Single source of truth",
      note: "Check wording",
      anchorStart: 0,
      anchorEnd: 22,
    });
    assert.ok(mark);
    assert.equal(store.findById(scopeA, docA.localDocId)?.inLibrary, true);
    assert.equal(store.findById(scopeA, docA.localDocId)?.markCount, 1);

    // scopeB cannot read, update, or delete scopeA's marks or tags.
    assert.equal(store.listMarksPage(scopeB, docA.localDocId).marks.length, 0);
    assert.equal(store.updateMark(scopeB, mark.id, { note: "hacked" }), null);
    assert.equal(store.deleteMark(scopeB, mark.id), null);
    assert.equal(store.setDocumentTags(scopeB, docA.localDocId, ["stolen"]), null);
    assert.equal(store.listLibraryPage(scopeB).documents.length, 0);
    assert.equal(store.listLibraryPage(scopeOtherCenter).documents.length, 0);
    assert.equal(store.listRecentPage(scopeB).documents.length, 0);
    assert.equal(store.listLibraryPage(scopeA).documents.length, 1);

    // Tags and undo-delete marks work atomically for owning principal.
    const tagged = store.setDocumentTags(scopeA, docA.localDocId, ["design", "v2"]);
    assert.deepEqual(tagged?.tags, ["design", "v2"]);
    assert.deepEqual(store.listTags(scopeA), ["design", "v2"]);
    assert.deepEqual(store.listTags(scopeB), []);

    const deleted = store.deleteMark(scopeA, mark.id);
    assert.equal(deleted?.deleted, true);
    assert.equal(store.findById(scopeA, docA.localDocId)?.markCount, 0);
    const restored = store.restoreMark(scopeA, mark.id);
    assert.equal(restored?.deleted, false);
    assert.equal(store.findById(scopeA, docA.localDocId)?.markCount, 1);
  } finally {
    store.close();
  }
});

test("keyset pagination advances cleanly with bounded history hashes", () => {
  const store = new LocalDocumentStore(":memory:");
  try {
    const ids: string[] = [];
    for (let i = 0; i < 12; i++) {
      const ts = new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString();
      const doc = store.createDocument(scopeA, {
        projectId: "proj-1",
        entryKind: "file",
        fileKind: "markdown",
        title: `Doc ${i}`,
        lastKnownPath: `/tmp/doc-${i}.md`,
        normalizedPath: `/tmp/doc-${i}.md`,
        fsIdentityKey: `posix:1:${100 + i}`,
        lastSha256: i.toString(16).padStart(64, "0"),
        fingerprint: null,
        sizeBytes: 100 + i,
        mtimeMs: i,
        mimeType: "text/markdown",
        inLibrary: true,
        now: ts,
      });
      ids.push(doc.localDocId);
    }

    const seen = new Set<string>();
    let cursor = undefined;
    let pages = 0;
    while (true) {
      const page = store.listLibraryPage(scopeA, { cursor, limit: 5 });
      pages++;
      for (const doc of page.documents) {
        assert.equal(seen.has(doc.localDocId), false);
        seen.add(doc.localDocId);
      }
      if (!page.hasMore) break;
      assert.ok(page.nextCursor);
      cursor = page.nextCursor;
    }
    assert.equal(seen.size, 12);
    assert.equal(pages, 3);

    // Bounded hash history keeps newest 16 hashes only.
    const firstId = ids[0]!;
    for (let h = 1; h <= 20; h++) {
      store.recordHashHistory(
        scopeA,
        firstId,
        h.toString(16).padStart(64, "f"),
        new Date(Date.UTC(2026, 11, 2, 0, h)).toISOString(),
      );
    }
    assert.ok(store.findBySha256(scopeA, (20).toString(16).padStart(64, "f")));
    assert.equal(store.findBySha256(scopeA, (1).toString(16).padStart(64, "f")), null);
  } finally {
    store.close();
  }
});

test("EXPLAIN QUERY PLAN verifies indexed lookups without full table scans", () => {
  const store = new LocalDocumentStore(":memory:");
  try {
    const assertUsesIndex = (sql: string, params: Array<string | number | null>) => {
      const plan = store.explainQueryPlan(sql, params);
      const details = plan.map((row) => String(row.detail ?? "")).join(" | ");
      assert.match(details, /USING (?:COVERING )?INDEX|SEARCH/i, `Expected index usage for: ${sql} -> ${details}`);
      assert.doesNotMatch(details, /\bSCAN local_documents\b/i, `Unexpected full table scan: ${details}`);
    };

    assertUsesIndex(
      `SELECT * FROM local_documents WHERE center_id = ? AND principal_id = ? AND fs_identity_key = ? LIMIT 1`,
      ["c", "p", "posix:1:2"],
    );
    assertUsesIndex(
      `SELECT * FROM local_documents WHERE center_id = ? AND principal_id = ? AND normalized_path = ? LIMIT 1`,
      ["c", "p", "/tmp/a.md"],
    );
    assertUsesIndex(
      `SELECT * FROM local_documents WHERE center_id = ? AND principal_id = ? AND last_sha256 = ? LIMIT 1`,
      ["c", "p", "a".repeat(64)],
    );
    assertUsesIndex(
      `SELECT * FROM local_documents WHERE center_id = ? AND principal_id = ? AND in_library = 1 AND archived = 0 ORDER BY pinned DESC, updated_at DESC, local_doc_id DESC LIMIT 41`,
      ["c", "p"],
    );
    assertUsesIndex(
      `SELECT * FROM local_documents WHERE center_id = ? AND principal_id = ? ORDER BY last_opened_at DESC, local_doc_id DESC LIMIT 21`,
      ["c", "p"],
    );
    assertUsesIndex(
      `SELECT * FROM local_document_marks WHERE center_id = ? AND principal_id = ? AND local_doc_id = ? AND deleted = 0 ORDER BY created_at DESC, mark_id DESC LIMIT 51`,
      ["c", "p", "doc-1"],
    );
  } finally {
    store.close();
  }
});
