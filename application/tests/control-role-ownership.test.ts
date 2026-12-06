import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

const root = resolve("apps/web/src");

test("shadcn/ui primitives barrel exports all required desktop UI components", () => {
  const indexPath = resolve(root, "components/ui/index.ts");
  assert.ok(existsSync(indexPath), "components/ui/index.ts must exist");
  const indexSource = readFileSync(indexPath, "utf8");
  for (const mod of [
    "badge",
    "button",
    "card",
    "dialog",
    "empty-state",
    "input",
    "popover",
    "select",
    "separator",
    "switch",
    "tabs",
    "textarea",
  ]) {
    assert.ok(
      existsSync(resolve(root, `components/ui/${mod}.tsx`)),
      `components/ui/${mod}.tsx must exist`,
    );
    assert.ok(
      indexSource.includes(`./${mod}.js`),
      `components/ui/index.ts must re-export ./${mod}.js`,
    );
  }
});

test("IconButton remains a native button passthrough without wrapping attributes", () => {
  const iconButton = readFileSync(resolve(root, "ui/IconButton.tsx"), "utf8");
  assert.ok(iconButton.includes("<button"));
  assert.ok(!iconButton.includes('type="button"'));
});

test("legacy ui/controls CSS fragments are removed in favor of layered Tailwind primitives", () => {
  for (const legacy of [
    "ui/controls/base.css",
    "ui/controls/adaptive.css",
    "ui/controls/metrics.css",
    "ui/controls/surfaces.css",
  ]) {
    assert.equal(existsSync(resolve(root, legacy)), false, `${legacy} must remain deleted`);
  }
  const appCss = readFileSync(resolve(root, "styles/app.css"), "utf8");
  assert.ok(appCss.includes('@import "tailwindcss";'));
  assert.ok(appCss.includes("@theme inline"));
  assert.ok(appCss.includes("@layer base"));
});
