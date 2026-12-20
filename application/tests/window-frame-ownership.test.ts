import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import test from "node:test";

const root = resolve("apps/web/src");

function allCssFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...allCssFiles(full));
    else if (entry.name.endsWith(".css")) out.push(relative(root, full).replaceAll("\\", "/"));
  }
  return out.sort();
}

test("main.tsx loads the exact 10 ordered layered CSS files and zero legacy CSS files remain", () => {
  const mainTsx = readFileSync(resolve(root, "main.tsx"), "utf8");
  const imports = [...mainTsx.matchAll(/^import "(\.\/[^"]+\.css)";$/gm)].map((m) => m[1]);
  assert.deepEqual(imports, [
    "./styles/app.css",
    "./styles/views.css",
    "./styles/markdown.css",
    "./styles/reader.css",
    "./styles/script-studio.css",
    "./styles/terminal.css",
    "./styles/code.css",
    "./styles/exchange.css",
    "./styles/dialogs.css",
    "./styles/shell.css",
  ]);
  assert.deepEqual(allCssFiles(root), [
    "features/monitor/monitor-inspector.css",
    "features/monitor/monitor-layout.css",
    "features/monitor/monitor-pricing.css",
    "styles/app.css",
    "styles/browser-connector.css",
    "styles/browser-extension.css",
    "styles/code.css",
    "styles/computer-view.css",
    "styles/dialogs.css",
    "styles/exchange.css",
    "styles/katex.css",
    "styles/markdown.css",
    "styles/reader.css",
    "styles/script-studio.css",
    "styles/shell.css",
    "styles/terminal.css",
    "styles/tokens.css",
    "styles/views.css",
  ]);
});

test("macOS Studio shell wraps WorkspaceTopbar and .workspace-body inside .workspace-canvas", () => {
  const shellCss = readFileSync(resolve(root, "styles/shell.css"), "utf8");
  const computerViewCss = readFileSync(resolve(root, "styles/computer-view.css"), "utf8");
  const viewsCss = readFileSync(resolve(root, "styles/views.css"), "utf8");
  const appTsx = readFileSync(resolve(root, "App.tsx"), "utf8");
  const writingTsx = readFileSync(resolve(root, "features/writing/WritingWorkspace.tsx"), "utf8");
  assert.ok(computerViewCss.startsWith("@layer components {"));
  assert.ok(
    shellCss.startsWith('@import "./computer-view.css";\n\n@layer components {'),
  );
  assert.ok(shellCss.includes(".app .workspace > .workspace-canvas"));
  assert.ok(shellCss.includes(".app .workspace-canvas > .workspace-body"));
  assert.ok(appTsx.includes('className="workspace-canvas"'));
  assert.ok(writingTsx.includes("RichMarkdownEditor"), "WritingWorkspace must share RichMarkdownEditor with Library");
  assert.ok(viewsCss.includes(".writing-workspace"), "views.css must style native WritingWorkspace");
  assert.equal(existsSync(resolve(root, "visual-system.css")), false);
});
