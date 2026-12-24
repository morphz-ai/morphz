import assert from "node:assert/strict";
import test from "node:test";
import { chmodSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync, readFileSync, copyFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { LocalDocumentStore } from "../packages/application/src/local-document-store.js";
import { LocalDocumentService } from "../packages/application/src/local-document-service.js";
import type { LocalDocumentWatchEvent } from "../packages/core/src/local-documents.js";

const scope = { centerId: "center-test", principalId: "principal-owner" };

test("L1 same-volume move+edit, L2 atomic save rotation, L3 SHA-256 copy, L4 candidate confirmation, and detached recovery", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "morphz-local-docs-")));
  const store = new LocalDocumentStore(":memory:");
  const service = new LocalDocumentService(store);

  try {
    const fileA = join(dir, "whitepaper.md");
    const originalBody =
      "# Morphz Whitepaper\n\nLocal files stay on disk as the single source of truth while highlights and discussions stay indexed cleanly inside Morphz.\n";
    writeFileSync(fileA, originalBody, "utf8");

    const opened = service.openPath(scope, { path: fileA, projectId: "p1" });
    const docId = opened.document.localDocId;
    store.addMark(scope, docId, {
      color: "green",
      quote: "single source of truth",
      note: "Keep this principle",
      anchorStart: 0,
      anchorEnd: 22,
    });

    // L1: move and modify simultaneously on the same volume -> inode stays identical.
    const movedFile = join(dir, "whitepaper-renamed.md");
    renameSync(fileA, movedFile);
    const editedBody = originalBody + "\nNew paragraph added after moving.\n";
    writeFileSync(movedFile, editedBody, "utf8");
    const afterL1 = service.openPath(scope, { path: movedFile, projectId: "p1" });
    assert.equal(afterL1.document.localDocId, docId);
    assert.equal(afterL1.reboundVia, "fs-id");
    assert.equal(afterL1.document.markCount, 1);

    // L2: atomic save (write temp + rename replaces inode, same path).
    const tempFile = join(dir, "temp-replace.md");
    const afterAtomic = editedBody + "Atomic save line.\n";
    writeFileSync(tempFile, afterAtomic, "utf8");
    renameSync(tempFile, movedFile);
    const afterL2 = service.openPath(scope, { path: movedFile, projectId: "p1" });
    assert.equal(afterL2.document.localDocId, docId);
    assert.equal(afterL2.document.markCount, 1);

    // L3: copy with new inode & new path, same exact content -> SHA-256 auto-rebind.
    const copiedFile = join(dir, "whitepaper-copy.md");
    copyFileSync(movedFile, copiedFile);
    unlinkSync(movedFile);
    const afterL3 = service.openPath(scope, { path: copiedFile, projectId: "p1" });
    assert.equal(afterL3.document.localDocId, docId);
    assert.equal(afterL3.reboundVia, "sha256");
    assert.equal(afterL3.document.markCount, 1);

    // Detached recovery: delete file, open by id -> stays readable in detached state.
    unlinkSync(copiedFile);
    const detached = service.openById(scope, docId);
    assert.equal(detached.document.detached, true);
    assert.equal(detached.content?.detached, true);
    assert.equal(detached.document.markCount, 1);

    // L4: create a brand-new file with new inode, new path, slightly edited content -> proposes candidate, never silently rebinds.
    const similarFile = join(dir, "whitepaper-v2.md");
    writeFileSync(
      similarFile,
      afterAtomic + "One extra closing sentence for edition two.\n",
      "utf8",
    );
    const openedCandidate = service.openPath(scope, { path: similarFile, projectId: "p1" });
    assert.notEqual(openedCandidate.document.localDocId, docId);
    assert.equal(openedCandidate.rebindCandidate?.localDocId, docId);

    // Human confirms L4 rebind -> preserves original docId and marks.
    const rebound = service.rebindDocument(scope, {
      targetLocalDocId: docId,
      newPath: similarFile,
      ephemeralLocalDocId: openedCandidate.document.localDocId,
    });
    assert.equal(rebound.document.localDocId, docId);
    assert.equal(rebound.reboundVia, "manual");
    assert.equal(rebound.document.markCount, 1);
    assert.equal(store.findById(scope, openedCandidate.document.localDocId), null);
  } finally {
    service.revokeAllWatchers();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CAS write-back detects external edits and prevents silent overwrite", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "morphz-local-cas-")));
  const store = new LocalDocumentStore(":memory:");
  const service = new LocalDocumentService(store);

  try {
    const file = join(dir, "note.md");
    writeFileSync(file, "v1 text\n", "utf8");
    const opened = service.openPath(scope, { path: file, projectId: "p1" });
    const v1Sha = opened.content!.sha256!;

    // Simulate external editor changing disk content.
    writeFileSync(file, "external v2 text\n", "utf8");
    const conflict = service.writeFile(scope, {
      localDocId: opened.document.localDocId,
      content: "my stale edit\n",
      expectedSha256: v1Sha,
    });
    assert.equal(conflict.status, "conflict");
    if (conflict.status === "conflict") {
      assert.equal(conflict.currentText, "external v2 text\n");
    }
    assert.equal(readFileSync(file, "utf8"), "external v2 text\n");

    // Writing with matching expectedSha256 succeeds atomically and preserves mode.
    chmodSync(file, 0o644);
    const written = service.writeFile(scope, {
      localDocId: opened.document.localDocId,
      content: "merged v3 text\n",
      expectedSha256: conflict.status === "conflict" ? conflict.currentSha256 : "",
    });
    assert.equal(written.status, "written");
    assert.equal(readFileSync(file, "utf8"), "merged v3 text\n");
    if (process.platform !== "win32") {
      assert.equal(statSync(file).mode & 0o777, 0o644);
    }

    // L3 live sibling copy MUST propose candidate instead of hijacking live original.
    const siblingCopy = join(dir, "note-copy.md");
    copyFileSync(file, siblingCopy);
    const openedSibling = service.openPath(scope, {
      path: siblingCopy,
      projectId: "p1",
    });
    assert.notEqual(openedSibling.document.localDocId, opened.document.localDocId);
    assert.equal(openedSibling.rebindCandidate?.localDocId, opened.document.localDocId);
  } finally {
    service.revokeAllWatchers();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("directory listing is bounded, filters sensitive files/symlinks, and attaches mark counts", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "morphz-local-dir-")));
  const store = new LocalDocumentStore(":memory:");
  const service = new LocalDocumentService(store);

  try {
    const md1 = join(dir, "A_product.md");
    writeFileSync(md1, "product doc", "utf8");
    writeFileSync(join(dir, "B_tech.md"), "tech doc", "utf8");
    writeFileSync(join(dir, ".env"), "SECRET=1", "utf8");
    symlinkSync(md1, join(dir, "link.md"));

    const openedDoc = service.openPath(scope, { path: md1, projectId: "p1" });
    store.addMark(scope, openedDoc.document.localDocId, {
      color: "blue",
      quote: "product doc",
      note: "",
      anchorStart: 0,
      anchorEnd: 11,
    });

    const page = service.listDirectory(scope, { dirPath: dir, limit: 50 });
    const names = page.entries.map((e) => e.name);
    assert.deepEqual(names, ["A_product.md", "B_tech.md"]);
    assert.equal(page.entries[0]?.markCount, 1);
    assert.equal(page.entries[1]?.markCount, undefined);
  } finally {
    service.revokeAllWatchers();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("demand-driven watcher emits on change and silences after revoke", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "morphz-local-watch-")));
  const store = new LocalDocumentStore(":memory:");
  const service = new LocalDocumentService(store);

  try {
    const file = join(dir, "live.md");
    writeFileSync(file, "initial", "utf8");
    const opened = service.openPath(scope, { path: file, projectId: "p1" });
    const events: LocalDocumentWatchEvent[] = [];

    service.watchDocument(scope, "sub-1", opened.document.localDocId, (ev) => {
      events.push(ev);
    });

    await new Promise((r) => setTimeout(r, 50));
    writeFileSync(file, "updated content from disk", "utf8");
    const deadline = Date.now() + 3_000;
    while (events.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(events.length >= 1);
    assert.equal(events[0]?.detached, false);

    const countBeforeRevoke = events.length;
    service.revokePrincipalWatchers(scope.centerId, scope.principalId);
    writeFileSync(file, "after revoke", "utf8");
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(events.length, countBeforeRevoke);
  } finally {
    service.revokeAllWatchers();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
