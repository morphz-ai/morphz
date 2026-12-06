import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

const root = resolve("apps/web/src");

test("exchange.css owns independent conversation scrolling and composer dock positioning inside @layer components", () => {
  const exchangeCss = readFileSync(resolve(root, "styles/exchange.css"), "utf8");
  assert.ok(exchangeCss.startsWith("@layer components {"));
  assert.ok(exchangeCss.includes(".exchange-panel"));
  assert.ok(exchangeCss.includes(".conversation {"));
  assert.ok(exchangeCss.includes("overflow: auto;"));
  assert.ok(exchangeCss.includes("overscroll-behavior: contain;"));
  assert.ok(exchangeCss.includes("scrollbar-gutter: stable;"));
  assert.ok(exchangeCss.includes(".composer-dock {"));
  assert.equal(existsSync(resolve(root, "exchange-layout.css")), false);
});
