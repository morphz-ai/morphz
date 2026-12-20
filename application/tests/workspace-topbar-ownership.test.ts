import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

const root = resolve("apps/web/src");

test("workspace topbar and inspector header align cleanly without tab overlap", () => {
  const shellCss = readFileSync(resolve(root, "styles/shell.css"), "utf8");
  const computerViewCss = readFileSync(
    resolve(root, "styles/computer-view.css"),
    "utf8",
  );
  assert.ok(computerViewCss.startsWith("@layer components {"));
  assert.ok(
    shellCss
      .replace(/^@import "\.\/computer-view\.css";\s*/, "")
      .startsWith("@layer components {"),
  );
  assert.ok(shellCss.includes(".app .workspace-canvas > .topbar"));
  assert.ok(shellCss.includes(".app .workspace > .workspace-inspector"));
  assert.ok(shellCss.includes(".app .workspace-inspector > .inspector-header"));
  assert.ok(shellCss.includes(".app .subject-sidebar .inspector-header > .subject-tabs"));
  assert.ok(shellCss.includes("--inspector-controls-space"));
  assert.ok(shellCss.includes("right: calc(100% + 16px);"));
  for (const legacy of [
    "shell/workspace-topbar-base.css",
    "shell/workspace-topbar-composition.css",
    "shell/workspace-topbar-packing.css",
  ]) {
    assert.equal(existsSync(resolve(root, legacy)), false, `${legacy} must remain deleted`);
  }
});
