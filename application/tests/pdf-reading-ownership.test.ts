import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

const root = resolve("apps/web/src");

test("reader.css consolidates Reader and PDF styles inside @layer components with readable paper ink", () => {
  const readerCss = readFileSync(resolve(root, "styles/reader.css"), "utf8");
  assert.ok(readerCss.startsWith("@layer components {"));
  assert.ok(readerCss.includes(".pdf-page {"));
  assert.ok(readerCss.includes("background: white;"));
  assert.ok(readerCss.includes("color: oklch(0.2 0 0);"), ".pdf-page text on white paper must remain dark ink");
  assert.equal(existsSync(resolve(root, "features/pdf/pdf-reading-base.css")), false);
  assert.equal(existsSync(resolve(root, "features/pdf/pdf-reading-adaptive.css")), false);
  assert.equal(existsSync(resolve(root, "reader.css")), false);
});
