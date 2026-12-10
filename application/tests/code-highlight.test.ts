import assert from "node:assert/strict";
import test from "node:test";
import {
  deriveHtmlDownloadFilename,
  extractHtmlTitle,
  highlightCode,
  isPreviewableHtmlBlock,
} from "../apps/web/src/code-highlight.js";

test("highlightCode preserves exact character-for-character text across languages", () => {
  const samples: Array<[string, string]> = [
    [
      "html",
      '<!doctype html>\n<html><head><title>Pixel Racer</title><style>body{color:#fff;margin:0}</style></head><body><script>const x = 1; // hi\nconsole.log("ok");</script></body></html>',
    ],
    [
      "typescript",
      'import type { User } from "./u";\nconst count: number = 42;\nfunction greet(name: string) {\n  return `Hello ${name}`;\n}\n/* block */',
    ],
    [
      "python",
      'def fib(n: int) -> int:\n    """doc"""\n    if n <= 1:\n        return n\n    return fib(n - 1) # recurse',
    ],
    [
      "json",
      '{"name": "morphz", "count": 12, "enabled": true, "nested": null}',
    ],
    [
      "bash",
      '#!/usr/bin/env bash\nset -euo pipefail\nif [ -n "$HOME" ]; then echo "hi"; fi',
    ],
    [
      "diff",
      "--- a/file.ts\n+++ b/file.ts\n@@ -1,2 +1,2 @@\n-const a = 1;\n+const a = 2;",
    ],
  ];

  for (const [lang, code] of samples) {
    const tokens = highlightCode(code, lang);
    assert.equal(
      tokens.map((t) => t.text).join(""),
      code,
      `lossless roundtrip failed for ${lang}`,
    );
    assert.ok(
      tokens.some((t) => t.kind !== "plain"),
      `expected syntax tokens for ${lang}`,
    );
  }
});

test("isPreviewableHtmlBlock and metadata helpers handle HTML games vs fragments", () => {
  const htmlDoc =
    "<!doctype html><html><head><title>像素赛车 2D</title></head><body><canvas></canvas></body></html>";
  assert.equal(isPreviewableHtmlBlock(htmlDoc, "html"), true);
  assert.equal(isPreviewableHtmlBlock(htmlDoc, ""), true);
  assert.equal(isPreviewableHtmlBlock("<div>hello world</div>", "html"), true);
  assert.equal(isPreviewableHtmlBlock("const x = 1;", "tsx"), false);
  assert.equal(isPreviewableHtmlBlock("<div>short", "javascript"), false);

  assert.equal(extractHtmlTitle(htmlDoc), "像素赛车 2D");
  assert.equal(deriveHtmlDownloadFilename(htmlDoc), "像素赛车-2D.html");
  assert.equal(deriveHtmlDownloadFilename("<div>hi</div>"), "morphz-preview.html");
});
