import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

const root = resolve("apps/web/src");

test("dialog surfaces consume --studio-* design tokens inside @layer components without hex literals", () => {
  const dialogsCss = readFileSync(resolve(root, "styles/dialogs.css"), "utf8");
  const tokensCss = readFileSync(resolve(root, "styles/tokens.css"), "utf8");
  assert.ok(dialogsCss.startsWith("@layer components {"));
  assert.ok(dialogsCss.includes("--studio-surface-dialog"));
  assert.ok(dialogsCss.includes("--studio-popup-backdrop"));
  assert.ok(dialogsCss.includes("--studio-popup-blur"));
  assert.ok(dialogsCss.includes("--studio-elevation-modal"));
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(dialogsCss), false, "dialogs.css must not hardcode hex colors");
  assert.ok(tokensCss.includes("--studio-surface-dialog:"));
  assert.ok(tokensCss.includes("--studio-popup-backdrop:"));
  assert.equal(existsSync(resolve(root, "ui/dialog-surface.css")), false);
});
