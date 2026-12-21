import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const require = createRequire(import.meta.url);
const {
  createLocalHtmlPreviewBroker,
} = require("../apps/desktop/local-html-preview.cjs");

test("isolated HTML preview enforces token identity, CSP, containment, and symlink/secret guards", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "morphz-html-prev-")));
  const outside = realpathSync(mkdtempSync(join(tmpdir(), "morphz-html-out-")));
  try {
    const entry = join(root, "report.html");
    const siblingHtml = join(root, "extra.html");
    const svgFile = join(root, "chart.svg");
    const css = join(root, "style.css");
    const secretEnv = join(root, ".env");
    const outsideSecret = join(outside, "secret.txt");
    const escapedLink = join(root, "escape.txt");

    writeFileSync(
      entry,
      '<html><body><script>const x = "</body>";</script><h1>Hello Preview</h1></body></html>',
      "utf8",
    );
    writeFileSync(siblingHtml, "<html><body><script>alert(1)</script></body></html>", "utf8");
    writeFileSync(svgFile, '<svg xmlns="http://www.w3.org/2000/svg"></svg>', "utf8");
    writeFileSync(css, "body { color: black; }", "utf8");
    writeFileSync(secretEnv, "TOKEN=secret", "utf8");
    writeFileSync(outsideSecret, "TOP_SECRET", "utf8");
    symlinkSync(outsideSecret, escapedLink);

    const broker = createLocalHtmlPreviewBroker({ parentOrigin: "morphz://app" });
    const identityA = {
      centerId: "c1",
      principalId: "p1",
      identityGeneration: "gen-1",
    };
    const identityB = {
      centerId: "c1",
      principalId: "p2",
      identityGeneration: "gen-2",
    };

    const issued = broker.issue({
      ...identityA,
      localDocId: "doc-html-1",
      entryPath: entry,
    });

    // Authorized request returns HTML with CSP and selection bridge injected AFTER the last </body>.
    const okHtml = broker.resolveRequest(issued.url, identityA);
    assert.equal(okHtml.status, 200);
    assert.match(okHtml.headers["content-security-policy"], /default-src 'self'/);
    const htmlText = okHtml.body.toString("utf8");
    assert.match(htmlText, /morphz-local-html-selection/);
    assert.ok(htmlText.indexOf('const x = "</body>"') < htmlText.indexOf("morphz-local-html-selection"));

    // Sibling HTML and SVG responses also receive a strict script-blocking CSP.
    const sibRes = broker.resolveRequest(
      `morphz-local-preview://${issued.token}/extra.html`,
      identityA,
    );
    assert.equal(sibRes.status, 200);
    assert.match(sibRes.headers["content-security-policy"], /default-src 'none'/);
    const svgRes = broker.resolveRequest(
      `morphz-local-preview://${issued.token}/chart.svg`,
      identityA,
    );
    assert.equal(svgRes.status, 200);
    assert.match(svgRes.headers["content-security-policy"], /default-src 'none'/);

    // Cross-principal revoke must not cancel another user's preview token.
    assert.equal(broker.revoke(issued.token, identityB), false);
    assert.equal(broker.resolveRequest(issued.url, identityA).status, 200);

    // Same-directory safe asset is allowed.
    const okCss = broker.resolveRequest(
      `morphz-local-preview://${issued.token}/style.css`,
      identityA,
    );
    assert.equal(okCss.status, 200);
    assert.equal(okCss.body.toString("utf8"), "body { color: black; }");

    // Different principal or identity generation is rejected.
    assert.equal(broker.resolveRequest(issued.url, identityB).status, 403);
    assert.equal(
      broker.resolveRequest(issued.url, { ...identityA, identityGeneration: "gen-old" }).status,
      403,
    );

    // Path traversal (both raw normalized and percent-encoded), sensitive names, and symlinks are blocked.
    assert.ok(
      [403, 404].includes(
        broker.resolveRequest(
          `morphz-local-preview://${issued.token}/../secret.txt`,
          identityA,
        ).status,
      ),
    );
    assert.ok(
      [403, 404].includes(
        broker.resolveRequest(
          `morphz-local-preview://${issued.token}/%2e%2e/secret.txt`,
          identityA,
        ).status,
      ),
    );
    assert.ok(
      [403, 404].includes(
        broker.resolveRequest(
          `morphz-local-preview://${issued.token}/%252e%252e/secret.txt`,
          identityA,
        ).status,
      ),
    );
    assert.equal(
      broker.resolveRequest(
        `morphz-local-preview://${issued.token}/sub%5c..%5csecret.txt`,
        identityA,
      ).status,
      403,
    );
    assert.equal(
      broker.resolveRequest(
        `morphz-local-preview://${issued.token}/.env`,
        identityA,
      ).status,
      403,
    );
    assert.equal(
      broker.resolveRequest(
        `morphz-local-preview://${issued.token}/escape.txt`,
        identityA,
      ).status,
      403,
    );

    // Revoking immediately invalidates the token.
    broker.revokePrincipal("c1", "p1");
    assert.equal(broker.resolveRequest(issued.url, identityA).status, 404);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});
