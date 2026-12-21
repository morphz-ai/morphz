import assert from "node:assert/strict";
import test from "node:test";
import { homedir } from "node:os";
import {
  classifyLocalFile,
  computeTextFingerprint,
  fingerprintJaccard,
  formatFsIdentity,
  isBroadRootPath,
  isPathWithinRoot,
  isSensitiveLocalPath,
  normalizeFsPath,
} from "../packages/application/src/local-document-identity.js";

test("formatFsIdentity preserves 64-bit Windows NTFS file IDs without JS float truncation", () => {
  const highFileId = 0x0030_0000_0000_1235n; // odd value > 2^53 - 1 loses precision in float64
  assert.ok(highFileId > BigInt(Number.MAX_SAFE_INTEGER));
  assert.notEqual(BigInt(Number(highFileId)), highFileId);

  const key = formatFsIdentity({ dev: 0xdeadbeefn, ino: highFileId }, "win32");
  assert.equal(key, `win32:${0xdeadbeefn.toString()}:${highFileId.toString()}`);

  // Unreliable FAT32/exFAT/SMB zero file IDs degrade cleanly to null.
  assert.equal(formatFsIdentity({ dev: 123n, ino: 0n }, "win32"), null);
  assert.equal(formatFsIdentity({ dev: 0n, ino: 999n }, "win32"), null);
  assert.equal(formatFsIdentity({ dev: 10n, ino: 0n }, "darwin"), null);
  assert.equal(formatFsIdentity({ dev: 10n, ino: 0n }, "linux"), null);

  // POSIX platforms retain full 64-bit precision.
  assert.equal(
    formatFsIdentity({ dev: 16777232n, ino: highFileId }, "darwin"),
    `posix:16777232:${highFileId.toString()}`,
  );
  assert.equal(
    formatFsIdentity({ dev: 0n, ino: 42n }, "linux"),
    "posix:0:42",
  );
});

test("normalizeFsPath enforces platform-specific casing and slash semantics", () => {
  assert.equal(
    normalizeFsPath("\\\\?\\C:\\Users\\Alice\\Docs\\Spec.MD", "win32"),
    "c:/users/alice/docs/spec.md",
  );
  assert.equal(
    normalizeFsPath("C:\\Users\\Alice\\Docs\\Spec.MD\\", "win32"),
    "c:/users/alice/docs/spec.md",
  );
  assert.equal(normalizeFsPath("D:", "win32"), "d:/");
  assert.equal(
    normalizeFsPath("/Users/Alice/Docs/Spec.MD/", "darwin"),
    "/users/alice/docs/spec.md",
  );
  assert.equal(
    normalizeFsPath("/home/Alice/Docs/Spec.MD/", "linux"),
    "/home/Alice/Docs/Spec.MD",
  );
});

test("isSensitiveLocalPath and isBroadRootPath block secrets and OS roots across platforms", () => {
  assert.equal(isSensitiveLocalPath("/repo/.git/config"), true);
  assert.equal(isSensitiveLocalPath("/repo/.env.local"), true);
  assert.equal(isSensitiveLocalPath("/Users/a/.ssh/id_rsa"), true);
  assert.equal(isSensitiveLocalPath("/Users/a/.npmrc"), true);
  assert.equal(isSensitiveLocalPath("/Users/a/.docker/config.json"), true);
  assert.equal(isSensitiveLocalPath("/Users/a/credentials.json"), true);
  assert.equal(isSensitiveLocalPath("/Users/a/app.sqlite"), true);
  assert.equal(isSensitiveLocalPath("C:\\Users\\a\\secret.pem"), true);
  assert.equal(isSensitiveLocalPath("/Users/a/docs/whitepaper.md"), false);

  assert.equal(isBroadRootPath("/", "darwin"), true);
  assert.equal(isBroadRootPath("/System", "darwin"), true);
  assert.equal(isBroadRootPath(homedir(), process.platform), true);
  assert.equal(isBroadRootPath("C:\\", "win32"), true);
  assert.equal(isBroadRootPath("C:\\Windows", "win32"), true);
  assert.equal(isBroadRootPath("/Users/a/project", "darwin"), false);
  assert.equal(isBroadRootPath("C:\\Users\\a\\project", "win32"), false);

  assert.equal(
    isPathWithinRoot("/Users/Alice/Docs", "/Users/alice/docs/sub/a.md", "darwin"),
    true,
  );
  assert.equal(
    isPathWithinRoot("/home/Alice/Docs", "/home/alice/docs/a.md", "linux"),
    false,
  );
  assert.equal(
    isPathWithinRoot("/Users/Alice/Docs", "/Users/Alice/Docs2/a.md", "darwin"),
    false,
  );
});

test("classifyLocalFile detects markdown, html, code, pdf, image, and binary", () => {
  assert.equal(classifyLocalFile("/a/doc.md", false).fileKind, "markdown");
  assert.equal(classifyLocalFile("/a/doc.md", false).editable, true);
  assert.equal(classifyLocalFile("/a/page.html", false).fileKind, "html");
  assert.equal(classifyLocalFile("/a/page.html", false).editable, true);
  assert.equal(classifyLocalFile("/a/app.ts", false).fileKind, "code");
  assert.equal(classifyLocalFile("/a/paper.pdf", false).fileKind, "pdf");
  assert.equal(classifyLocalFile("/a/paper.pdf", false).editable, false);
  assert.equal(classifyLocalFile("/a/pic.png", false).fileKind, "image");
  assert.equal(classifyLocalFile("/a/dir", true).fileKind, "directory");
  assert.equal(
    classifyLocalFile("/a/blob", false, Buffer.from([0, 1, 2, 3])).fileKind,
    "binary",
  );
});

test("MinHash structural fingerprint distinguishes similar edited text from unrelated text", () => {
  const base =
    "Morphz desktop reading surface keeps local files on disk as the single source of truth while anchoring highlights and discussions inside a principal-isolated index.";
  const edited =
    "Morphz desktop reading surface keeps local files on disk as the single source of truth while anchoring highlights, notes, and discussions inside a principal-isolated SQLite index.";
  const unrelated =
    "Quarterly logistics shipments departed from Rotterdam with container manifests audited across three maritime terminals prior to customs clearance.";

  const fpBase = computeTextFingerprint(base);
  const fpEdited = computeTextFingerprint(edited);
  const fpUnrelated = computeTextFingerprint(unrelated);

  assert.ok(fpBase && fpEdited && fpUnrelated);
  assert.ok(fingerprintJaccard(fpBase, fpEdited) >= 0.7);
  assert.ok(fingerprintJaccard(fpBase, fpUnrelated) < 0.3);
});
