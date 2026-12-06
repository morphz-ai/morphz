import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

const root = resolve("apps/web/src");

test("floating popovers share layered --studio-surface-popover tokens and Popover primitive", () => {
  const exchangeCss = readFileSync(resolve(root, "styles/exchange.css"), "utf8");
  const popoverTsx = readFileSync(resolve(root, "components/ui/popover.tsx"), "utf8");
  assert.ok(exchangeCss.startsWith("@layer components {"));
  for (const selector of [
    ".composer-options",
    ".theme-menu",
    ".workspace-options-menu",
    ".selection-actions",
  ]) {
    assert.ok(exchangeCss.includes(selector), `${selector} surface must be styled in exchange.css`);
  }
  assert.ok(exchangeCss.includes("--studio-surface-popover"));
  assert.ok(exchangeCss.includes("--studio-elevation-popover"));
  assert.ok(popoverTsx.includes("export function Popover"));
  assert.equal(existsSync(resolve(root, "ui/popup-surface.css")), false);
});
