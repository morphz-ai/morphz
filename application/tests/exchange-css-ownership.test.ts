import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

const root = resolve("apps/web/src");

test("overlay exchange-surface passes pointer events through while active dock/reopen receives them", () => {
  const exchangeCss = readFileSync(resolve(root, "styles/exchange.css"), "utf8");
  assert.ok(exchangeCss.includes("pointer-events: none;"));
  assert.ok(exchangeCss.includes("pointer-events: auto;"));
  assert.ok(exchangeCss.includes(".composer-reopen"));
  assert.ok(exchangeCss.includes(".archived-conversation-note"));
});

test("Exchange TypeScript components import zero legacy component CSS files", () => {
  for (const rel of [
    "App.tsx",
    "ComposerActionBar.tsx",
    "ComposerScope.tsx",
    "ComposerExecutionSettings.tsx",
    "ComposerCreationMenu.tsx",
    "ComposerReasoningControl.tsx",
    "ApplicationDock.tsx",
    "features/exchange/CollapsedComposerEntry.tsx",
  ]) {
    const src = readFileSync(resolve(root, rel), "utf8");
    assert.equal(/\.css['"]/.test(src), false, `${rel} must not import legacy CSS directly`);
  }
  assert.equal(existsSync(resolve(root, "composer-compact.css")), false);
  assert.equal(existsSync(resolve(root, "application-dock.css")), false);
});
