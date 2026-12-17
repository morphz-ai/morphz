import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import { basename, resolve } from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { chromium, expect } from "@playwright/test";
import { mountedAppAssets } from "./fixtures/mounted-app-assets.js";

test(
  "Code workspace pane uses Morphz native text selection, inline comment popover, accumulated quote drafts, and line-number click selection without custom annotation drawers",
  { timeout: 60_000 },
  async (context) => {
    const fixtureCode = `
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import "./apps/web/src/styles/app.css";
import "./apps/web/src/styles/views.css";
import "./apps/web/src/styles/code.css";
import "./apps/web/src/styles/exchange.css";
import "./apps/web/src/styles/shell.css";
import { TextQuoteDrafts, TextQuoteProvider } from "./apps/web/src/TextQuotes.js";
import { CodeWorkspacePane } from "./apps/web/src/features/code/CodeWorkspacePane.js";
import type { TextQuote } from "./packages/core/src/text-quotes.js";

const diffPatch = [
  "--- a/src/app.ts",
  "+++ b/src/app.ts",
  "@@ -1,3 +1,4 @@",
  " export function greet(name: string) {",
  "-  return 'hello ' + name;",
  "+  const label = name.trim();",
  "+  return 'hi, ' + label;",
  " }",
].join("\\n");

const fileContent = [
  "export function first() {",
  "  return 1;",
  "}",
  "export function second() {",
  "  return 2;",
  "}",
].join("\\n");

function Fixture() {
  const [quotes, setQuotes] = useState<TextQuote[]>([]);
  const [kind, setKind] = useState<"diff" | "file">("diff");
  const [discussed, setDiscussed] = useState("");
  const controller: any = {
    projectId: "proj-1",
    selectedGrantId: "grant-1",
    supported: true,
    openedPane: kind === "diff"
      ? { kind: "diff", path: "src/app.ts", diffMode: "uncommitted" }
      : { kind: "file", path: "src/app.ts" },
    reviewedPaths: new Set<string>(),
    reviewedHunks: new Set<string>(),
    selectedCheckpointId: null,
    toggleReviewed() {},
    toggleReviewedHunk() {},
    openDiff() { setKind("diff"); },
    openFile() { setKind("file"); },
    closePane() {},
    markFileWritten() {},
    capability: {
      async gitDiff() {
        return {
          path: "src/app.ts",
          mode: "uncommitted",
          added: 2,
          removed: 1,
          truncated: false,
          binary: false,
          patch: diffPatch,
        };
      },
      async readFile() {
        return {
          path: "src/app.ts",
          startLine: 1,
          endLine: 6,
          hasMoreLines: false,
          truncated: false,
          binary: false,
          editable: false,
          content: fileContent,
          sha256: "abc",
        };
      },
    },
  };

  return (
    <TextQuoteProvider
      quotes={quotes}
      scope="proj-1"
      disabled={false}
      onChange={setQuotes}
      onEngage={() => {}}
      onFocusComposer={() => {}}
      onOpen={() => {}}
      onNotice={() => {}}
      onSubmit={() => {}}
      onDiscuss={(sel) => setDiscussed(sel?.quote.text ?? "")}
      discussionDisabled={false}
    >
      <div className="app" data-color-mode="light" data-accent="cyan" style={{ height: "100vh", display: "flex", flexDirection: "column" }}>
        <div className="primary-panel" style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column", paddingLeft: 28 }}>
          <div style={{ flex: 1, minHeight: 0 }}>
            <CodeWorkspacePane controller={controller} narrow={false} />
          </div>
          <TextQuoteDrafts quotes={quotes} disabled={false} />
          <output id="discussed-text">{discussed}</output>
        </div>
      </div>
    </TextQuoteProvider>
  );
}

createRoot(document.getElementById("root")!).render(<Fixture />);
`;

    const bundle = await build({
      stdin: {
        contents: fixtureCode,
        resolveDir: resolve("."),
        sourcefile: "code-native-text-quotes-fixture.tsx",
        loader: "tsx",
      },
      bundle: true,
      platform: "browser",
      format: "esm",
      target: "es2023",
      jsx: "automatic",
      define: { "process.env.NODE_ENV": JSON.stringify("development") },
      write: false,
      outfile: resolve("tests/.code-quotes-fixture/fixture.js"),
      plugins: [mountedAppAssets()],
    });

    const assets = new Map(
      bundle.outputFiles.map((file) => ["/" + basename(file.path), file.contents]),
    );
    assert.ok(assets.has("/fixture.js") && assets.has("/fixture.css"));

    const server = createHttpServer((req, res) => {
      res.setHeader("Cache-Control", "no-store");
      const path = req.url ?? "/";
      if (path === "/" || path === "/index.html") {
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.end(
          `<!doctype html><html><head><link rel="stylesheet" href="/fixture.css"></head><body><div id="root"></div><script type="module" src="/fixture.js"></script></body></html>`,
        );
        return;
      }
      if (path === "/fixture.js") {
        res.setHeader("Content-Type", "text/javascript; charset=utf-8");
        res.end(assets.get("/fixture.js"));
        return;
      }
      if (path === "/fixture.css") {
        res.setHeader("Content-Type", "text/css; charset=utf-8");
        res.end(assets.get("/fixture.css"));
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    context.after(() => server.close());
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const addr = server.address() as { port: number };
    const url = `http://127.0.0.1:${addr.port}/`;

    const browser = await chromium.launch({ headless: true });
    context.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1200, height: 860 } });
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(err.message));

    await page.goto(url, { waitUntil: "domcontentloaded" });
    const pane = page.locator(".code-workspace-pane");
    await expect(pane.locator(".code-diff-line").first()).toBeVisible();

    // 1. Custom code annotation drawer & top-bar buttons must not exist
    await expect(pane.getByRole("button", { name: "引用到对话" })).toHaveCount(0);
    await expect(pane.getByRole("button", { name: "加入批注" })).toHaveCount(0);
    await expect(pane.getByRole("region", { name: "待发送批注" })).toHaveCount(0);

    // 2. Multi-line native DOM text selection in Unified Diff yields clean code without line numbers or +/- signs
    await page.evaluate(() => {
      const codes = Array.from(
        document.querySelectorAll<HTMLElement>(".code-diff-line.is-added .code-diff-code"),
      );
      const range = document.createRange();
      range.setStart(codes[0]!, 0);
      range.setEnd(codes[1]!, codes[1]!.childNodes.length);
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
    });

    const toolbar = page.getByRole("toolbar", { name: "选文操作" });
    await expect(toolbar).toBeVisible();
    await expect(toolbar.getByRole("button", { name: "加入对话" })).toBeVisible();
    await expect(toolbar.getByRole("button", { name: "讨论" })).toBeVisible();

    await toolbar.getByRole("button", { name: "加入对话" }).click();
    await expect(page.getByRole("dialog", { name: "引用 1 的评论" })).toBeVisible();
    await page.getByLabel("引用 1 的评论（可选）").fill("合并声明更清晰");
    await page.getByLabel("引用 1 的评论（可选）").press("Escape");

    // 3. Clicking a line number selects the line natively and triggers the same Morphz toolbar
    await pane.locator(".code-diff-line").first().locator(".code-diff-ln").last().click();
    await expect(toolbar).toBeVisible();
    await toolbar.getByRole("button", { name: "加入对话" }).click();
    await expect(page.getByRole("dialog", { name: "引用 2 的评论" })).toBeVisible();
    await page.getByLabel("引用 2 的评论（可选）").fill("函数名建议保留");
    await page.getByLabel("引用 2 的评论（可选）").press("Escape");

    // Both quotes accumulated cleanly in TextQuoteDrafts, without line numbers or +/- prefixes
    const drafts = page.getByRole("group", { name: "选文与评论" });
    await expect(drafts).toContainText("合并声明更清晰");
    await expect(drafts).toContainText("函数名建议保留");
    const chip1Title = await drafts
      .getByRole("button", { name: "编辑引用 1 的评论", exact: true })
      .getAttribute("title");
    assert.equal(
      chip1Title,
      "src/app.ts · @@ -1,3 +1,4 @@\nconst label = name.trim();\n  return 'hi, ' + label;\n合并声明更清晰",
      "multi-line diff selection must format source, clean code without line numbers or +/- signs, and comment",
    );

    // Inline gutter markers 1 and 2 are positioned cleanly
    await expect(page.locator(".text-quote-marker")).toHaveCount(2);

    // 4. Switch to Split Diff and test clicking line number + Discuss button
    await pane.getByRole("button", { name: "切换分栏 Diff" }).click();
    await expect(pane.locator(".code-diff-split-row").first()).toBeVisible();
    await pane
      .locator(".code-diff-split-cell.is-removed .code-diff-ln")
      .first()
      .click();
    await expect(toolbar).toBeVisible();
    await toolbar.getByRole("button", { name: "讨论" }).click();
    await expect(page.locator("#discussed-text")).toHaveText("return 'hello ' + name;");

    // 5. Switch to File Preview and verify native multi-line selection without line numbers
    await pane.getByRole("button", { name: "打开文件" }).click();
    await expect(pane.locator(".code-file-lines")).toBeVisible();
    await page.evaluate(() => {
      const codes = Array.from(
        document.querySelectorAll<HTMLElement>(".code-file-line .code-diff-code"),
      );
      const range = document.createRange();
      range.setStart(codes[0]!, 0);
      range.setEnd(codes[2]!, codes[2]!.childNodes.length);
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
    });
    await expect(toolbar).toBeVisible();
    await toolbar.getByRole("button", { name: "讨论" }).click();
    await expect(page.locator("#discussed-text")).toHaveText(
      "export function first() {\n  return 1;\n}",
    );

    assert.deepEqual(errors, []);
  },
);
