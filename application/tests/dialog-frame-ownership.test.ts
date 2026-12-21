import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import test from "node:test";

const root = resolve("apps/web/src");

function walkTsx(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTsx(full));
    else if (/\.tsx?$/.test(entry.name)) out.push(full);
  }
  return out;
}

test("only components/ui/dialog.tsx may render native <dialog> elements", () => {
  const offenders: string[] = [];
  for (const file of walkTsx(root)) {
    const rel = relative(root, file).replaceAll("\\", "/");
    if (rel === "components/ui/dialog.tsx") continue;
    const source = readFileSync(file, "utf8");
    if (/<dialog[\s>]/.test(source)) offenders.push(rel);
  }
  assert.deepEqual(offenders, [], "No raw <dialog> outside components/ui/dialog.tsx");
});

test("dialogs.css owns layered dialog framing, coarse-pointer 44px height and narrow settings layout", () => {
  const dialogsCss = readFileSync(resolve(root, "styles/dialogs.css"), "utf8");
  assert.ok(dialogsCss.startsWith("@layer components {"));
  assert.ok(dialogsCss.includes(".app .create-dialog"));
  assert.ok(dialogsCss.includes(".app .search-dialog"));
  assert.ok(dialogsCss.includes(".app .settings-dialog"));
  assert.ok(dialogsCss.includes(".app .voice-dialog"));
  assert.ok(dialogsCss.includes("--ui-dialog-control-height: 44px;"));
  assert.ok(dialogsCss.includes("max-width: 560px"));
  assert.equal(existsSync(resolve(root, "ui/dialog-frame.css")), false);
});

test("macOS native-vibrancy solid dialog override only applies outside ambient backdrop modes", () => {
  const dialogsCss = readFileSync(resolve(root, "styles/dialogs.css"), "utf8");
  assert.match(
    dialogsCss,
    /:root\[data-native-material="sidebar"\]\s+\.app:not\(\[data-ambient-backdrop\]\)\s+:is\(\.create-dialog,\s*\.search-dialog\)/,
  );
  assert.doesNotMatch(
    dialogsCss,
    /:root\[data-native-material="sidebar"\]\s+\.app\s+:is\(\.create-dialog,\s*\.search-dialog\)/,
  );
});

test("full-window modals center on viewport while conversation search stays anchored to its canvas", () => {
  const dialogsCss = readFileSync(resolve(root, "styles/dialogs.css"), "utf8");
  assert.match(
    dialogsCss,
    /\.app\s+\.create-dialog:not\(\.search-dialog\)\s*\{[^}]*left:\s*calc\(var\(--modal-viewport-width,\s*100vw\)\s*\/\s*2\)/s,
  );
  assert.match(
    dialogsCss,
    /\.app\s+\.create-dialog\.conversation-search-dialog\s*\{[^}]*left:\s*var\(--modal-center,\s*50vw\)/s,
  );
  assert.match(
    dialogsCss,
    /\.app\s+\.search-dialog\s*\{[^}]*inset:\s*14dvh\s+0\s+auto\s+0;/s,
  );
});
