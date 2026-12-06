import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

const root = resolve("apps/web/src");

test("exchange controls and application dock keep coarse-pointer targets and layered CSS", () => {
  const exchangeCss = readFileSync(resolve(root, "styles/exchange.css"), "utf8");
  assert.ok(exchangeCss.startsWith("@layer components {"));
  for (const selector of [
    ".composer {",
    ".composer-action-bar",
    ".composer-reopen {",
    ".application-dock {",
    ".application-dock-shortcut {",
  ]) {
    assert.ok(exchangeCss.includes(selector), `Missing ${selector} in styles/exchange.css`);
  }
  assert.ok(exchangeCss.includes("@media (pointer: coarse)"));
  assert.equal(existsSync(resolve(root, "features/exchange/exchange-controls.css")), false);
});
