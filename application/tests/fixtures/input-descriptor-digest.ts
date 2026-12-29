import assert from "node:assert/strict";
import { createHash } from "node:crypto";

/** Pin all historical fields and the exact migration from list_files to read.
 * Only the tool guidance changed in 16fca5222, not the wire schema. */
export function originalInputDigest(format: { version: string; contract: string }) {
  let serialized = JSON.stringify(format);
  if (Number(format.version) >= 3) {
    const guidance = "Use absolute paths with native read (including directory entries), search, write and edit.";
    assert.equal(serialized.split(guidance).length, 2);
    assert.doesNotMatch(serialized, /\blist_files\b/);
    serialized = serialized.replace(
      guidance,
      "Use absolute paths with native list_files, read, search, write and edit.",
    );
  }
  return createHash("sha256").update(serialized).digest("hex");
}
