import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  hasPrimaryShortcutModifier,
  isApplePlatform,
} from "../apps/web/src/keyboard-shortcuts.js";

test("isApplePlatform respects explicit desktop flag and falls back to platform hints", () => {
  assert.equal(
    isApplePlatform({
      macOS: true,
      userAgentDataPlatform: "Windows",
      platform: "Win32",
    }),
    true,
  );
  assert.equal(
    isApplePlatform({
      macOS: false,
      userAgentDataPlatform: "macOS",
      platform: "MacIntel",
    }),
    false,
  );
  assert.equal(
    isApplePlatform({ userAgentDataPlatform: "macOS", platform: "Linux" }),
    true,
  );
  assert.equal(
    isApplePlatform({ userAgentDataPlatform: "Windows", platform: "MacIntel" }),
    false,
  );
  assert.equal(
    isApplePlatform({ userAgentDataPlatform: "Linux", platform: "Linux x86_64" }),
    false,
  );
  assert.equal(isApplePlatform({ platform: "MacIntel" }), true);
  assert.equal(isApplePlatform({ platform: "Win32" }), false);
  assert.equal(isApplePlatform({ platform: "Linux x86_64" }), false);
  assert.equal(
    isApplePlatform({
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
    }),
    true,
  );
  assert.equal(
    isApplePlatform({ userAgent: "Mozilla/5.0 (X11; Linux x86_64)" }),
    false,
  );
});

test("hasPrimaryShortcutModifier isolates Command on Apple and Control elsewhere", () => {
  assert.equal(
    hasPrimaryShortcutModifier({ metaKey: true, ctrlKey: false }, true),
    true,
  );
  assert.equal(
    hasPrimaryShortcutModifier({ metaKey: false, ctrlKey: true }, true),
    false,
  );
  assert.equal(
    hasPrimaryShortcutModifier({ metaKey: true, ctrlKey: true }, true),
    false,
  );
  assert.equal(
    hasPrimaryShortcutModifier({ metaKey: false, ctrlKey: false }, true),
    false,
  );

  assert.equal(
    hasPrimaryShortcutModifier({ metaKey: false, ctrlKey: true }, false),
    true,
  );
  assert.equal(
    hasPrimaryShortcutModifier({ metaKey: true, ctrlKey: false }, false),
    false,
  );
  assert.equal(
    hasPrimaryShortcutModifier({ metaKey: true, ctrlKey: true }, false),
    false,
  );
  assert.equal(
    hasPrimaryShortcutModifier({ metaKey: false, ctrlKey: false }, false),
    false,
  );
});

test("core letter/punctuation shortcut handlers do not bind raw metaKey || ctrlKey", () => {
  const files = [
    "apps/web/src/Conversation.tsx",
    "apps/web/src/Reader.tsx",
    "apps/web/src/PdfReader.tsx",
    "apps/web/src/App.tsx",
    "apps/web/src/LibraryDialogs.tsx",
    "apps/web/src/BrowserHost.tsx",
    "apps/web/src/ArtifactEditor.tsx",
    "apps/web/src/ScriptStudioEditor.tsx",
    "apps/web/src/features/local-documents/LocalDocumentCanvas.tsx",
    "apps/web/src/ComputerView.tsx",
  ];
  for (const file of files) {
    const source = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    assert.doesNotMatch(
      source,
      /\b(?:e|event)\.metaKey\s*\|\|\s*(?:e|event)\.ctrlKey\b/,
      `${file} should route primary shortcuts through hasPrimaryShortcutModifier`,
    );
  }
});
