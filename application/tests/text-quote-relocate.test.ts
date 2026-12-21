import assert from "node:assert/strict";
import test from "node:test";
import { relocateQuoteInText } from "../apps/web/src/text-quote-relocate.js";
import {
  quoteSourceKey,
  quotedInputText,
} from "../packages/core/src/text-quotes.js";
import { commentDiscussionSourceKey } from "../packages/core/src/comment-discussions.js";

test("relocateQuoteInText survives insertions, duplicate passages, minor edits, and deletions", () => {
  const target = "Morphz keeps local files untouched on disk";
  const prefix = "Introduction paragraph. ";
  const suffix = " while storing highlights safely.";
  const docV1 = `${prefix}${target}${suffix}`;

  // Tier 1: exact offset hit.
  const exact = relocateQuoteInText(docV1, {
    quote: target,
    start: prefix.length,
    end: prefix.length + target.length,
    prefix,
    suffix,
  });
  assert.equal(exact.status, "exact");
  assert.equal(exact.start, prefix.length);

  // Tier 2: hundreds of lines prepended + duplicate passage disambiguated by context.
  const filler = "Spacer line inserted by editor.\n".repeat(40);
  const docV2 = `${filler}Unrelated note. ${target} elsewhere.\n\n${prefix}${target}${suffix}`;
  const relocated = relocateQuoteInText(docV2, {
    quote: target,
    start: prefix.length,
    end: prefix.length + target.length,
    prefix,
    suffix,
  });
  assert.equal(relocated.status, "relocated");
  assert.ok(docV2.slice(0, relocated.start).endsWith(prefix));

  // Tier 3: minor typo/wording edit -> fuzzy match.
  const docV3 = `${prefix}Morphz keeps local files untouched on the disk${suffix}`;
  const fuzzy = relocateQuoteInText(docV3, {
    quote: target,
    start: prefix.length,
    end: prefix.length + target.length,
    prefix,
    suffix,
  });
  assert.equal(fuzzy.status, "fuzzy");
  assert.ok(fuzzy.score >= 0.82);

  // Tier 4: passage completely deleted -> orphaned.
  const docV4 = "Completely rewritten document with nothing in common.";
  const orphaned = relocateQuoteInText(docV4, {
    quote: target,
    start: prefix.length,
    end: prefix.length + target.length,
    prefix,
    suffix,
  });
  assert.equal(orphaned.status, "orphaned");
});

test("quoteSourceKey and commentDiscussionSourceKey stay invariant across moves and edits", () => {
  const docId = "11111111-1111-4111-8111-111111111111";
  const sourceA = {
    kind: "local-file" as const,
    projectId: "proj-1",
    title: "whitepaper.md",
    localDocId: docId,
    filePath: "/Users/me/docs/whitepaper.md",
    contentSha256: "a".repeat(64),
  };
  const sourceB = {
    kind: "local-file" as const,
    projectId: "proj-1",
    title: "whitepaper-final.md",
    localDocId: docId,
    filePath: "/Users/me/archive/whitepaper-final.md",
    contentSha256: "b".repeat(64),
  };
  assert.equal(quoteSourceKey(sourceA), quoteSourceKey(sourceB));
  assert.equal(
    commentDiscussionSourceKey(sourceA),
    commentDiscussionSourceKey(sourceB),
  );
  const prompt = quotedInputText("Please revise this paragraph", [
    {
      id: "22222222-2222-4222-8222-222222222222",
      source: sourceA,
      text: "Original sentence",
      comment: "Clarify scope",
    },
  ]);
  assert.match(prompt, /本机文件选文/);
  assert.match(prompt, /whitepaper\.md/);
});
