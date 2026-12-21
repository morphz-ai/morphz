import assert from "node:assert/strict";
import test from "node:test";
import {
  contentVisits,
  recentContent,
  recentUnifiedContent,
  visitContent,
  visitLocalDocument,
} from "../apps/web/src/recent-content.js";

test("contentVisits preserves legacy artifact entries and mixes local files/directories chronologically", () => {
  const legacy = [{ artifactId: "art-1", openedAt: 1000 }];
  let history = contentVisits(legacy);
  assert.equal(history.length, 1);
  assert.equal(history[0]?.kind, undefined);

  history = visitLocalDocument(
    history,
    {
      localDocId: "local-1",
      path: "/Users/me/docs/whitepaper.md",
      title: "whitepaper.md",
      fileKind: "markdown",
      entryKind: "file",
    },
    2000,
  );
  history = visitContent(history, "art-2", 3000);
  assert.equal(history.length, 3);

  // Duplicate local visit moves to top without duplicating.
  history = visitLocalDocument(
    history,
    {
      localDocId: "local-1",
      path: "/Users/me/docs/whitepaper-renamed.md",
      title: "whitepaper-renamed.md",
      fileKind: "markdown",
      entryKind: "file",
    },
    4000,
  );
  assert.equal(history.length, 3);
  assert.equal(history[0]?.kind, "local-file");

  const entries = [
    {
      kind: "artifact",
      value: { id: "art-1", projectId: "p1", title: "Managed 1" },
    },
    {
      kind: "artifact",
      value: { id: "art-2", projectId: "p1", title: "Managed 2" },
    },
  ] as unknown as Parameters<typeof recentUnifiedContent>[1];

  // Legacy recentContent keeps artifact-only semantics cleanly.
  assert.equal(recentContent(history, entries, "p1", 10).length, 2);

  // Unified recents interleave local files and managed artifacts in visit order.
  const unified = recentUnifiedContent(history, entries, "p1", 10);
  assert.equal(unified.length, 3);
  assert.equal(unified[0]?.kind, "local-file");
  assert.equal(unified[1]?.kind, "artifact");
  assert.equal(unified[2]?.kind, "artifact");
});
