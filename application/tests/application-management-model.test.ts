import assert from "node:assert/strict";
import test from "node:test";
import {
  browserApplication,
  cognitionApplication,
  codeApplication,
  collaboratorsApplication,
  monitorApplication,
  readerApplication,
  scriptStudioApplication,
  terminalApplication,
  writingApplication,
} from "../packages/core/src/applications.js";
import {
  addUninstalledApplication,
  filterInstalledApplications,
  isCoreApplicationKey,
  isUninstallableApplication,
  removeUninstalledApplication,
  sanitizeUninstalledApplications,
  uninstalledBuiltinApplications,
} from "../apps/web/src/application-management-model.js";
import type { ApplicationPresentationEntry } from "../apps/web/src/application-presentation.js";
import { coreSurfaceEntries } from "../apps/web/src/core-surface-applications.js";

function builtinEntry(
  application: typeof browserApplication,
): ApplicationPresentationEntry {
  return {
    kind: "builtin",
    key: `${application.id}@${application.version}`,
    application,
  };
}

const optionalBuiltins: ApplicationPresentationEntry[] = [
  builtinEntry(browserApplication),
  builtinEntry(monitorApplication),
  builtinEntry(cognitionApplication),
  builtinEntry(codeApplication),
  builtinEntry(collaboratorsApplication),
  builtinEntry(readerApplication),
  builtinEntry(writingApplication),
  builtinEntry(scriptStudioApplication),
  builtinEntry(terminalApplication),
];

const uiOnlyEntry: ApplicationPresentationEntry = {
  kind: "ui-only",
  key: "example.scratchpad@1.3.0",
  application: {
    format: "morphz-app/v1",
    id: "example.scratchpad",
    version: "1.3.0",
    title: "工作便笺",
    description: "第三方包",
    icon: "document",
    permissions: ["input.compose"],
    harness: null,
    ui: { type: "sandbox", html: "<p>hi</p>" },
  },
};

const cognitiveEntry: ApplicationPresentationEntry = {
  kind: "cognitive",
  key: `cognitive:example.notes@1.0.0#${"a".repeat(64)}`,
  metadata: {
    appId: "example.notes",
    version: "1.0.0",
    definitionHash: "a".repeat(64),
    title: "认知便笺",
    description: "第三方认知应用",
    icon: "document",
    registeredAt: "2026-12-16T00:00:00.000Z",
    installationState: "active",
    harness: null,
    ui: null,
    grant: null,
  },
  connections: [],
  inputAvailability: "not-granted",
  gui: "absent",
};

test("core four applications are never uninstallable and cannot be hidden via preferences", () => {
  assert.equal(coreSurfaceEntries.length, 4);
  for (const core of coreSurfaceEntries) {
    assert.equal(isCoreApplicationKey(core.key), true);
    assert.equal(isUninstallableApplication(core), false);
    assert.deepEqual(addUninstalledApplication([], core.key), []);
  }

  const tampered = [
    ...coreSurfaceEntries.map((c) => c.key),
    "morphz.browser@1.0.0",
    "morphz.browser@1.0.0",
    "morphz.monitor@1.0.0",
  ];
  assert.deepEqual(sanitizeUninstalledApplications(tampered), [
    "morphz.browser@1.0.0",
    "morphz.monitor@1.0.0",
  ]);
});

test("all optional built-ins, ui-only packages and cognitive apps are uninstallable", () => {
  for (const entry of optionalBuiltins) {
    assert.equal(isCoreApplicationKey(entry.key), false);
    assert.equal(isUninstallableApplication(entry), true);
  }
  assert.equal(isUninstallableApplication(uiOnlyEntry), true);
  assert.equal(isUninstallableApplication(cognitiveEntry), true);
});

test("filterInstalledApplications and uninstalledBuiltinApplications round-trip cleanly", () => {
  const catalog: ApplicationPresentationEntry[] = [
    ...coreSurfaceEntries,
    ...optionalBuiltins,
    uiOnlyEntry,
    cognitiveEntry,
  ];
  let uninstalled = addUninstalledApplication(
    undefined,
    "morphz.monitor@1.0.0",
  );
  uninstalled = addUninstalledApplication(uninstalled, "morphz.browser@1.0.0");
  uninstalled = addUninstalledApplication(uninstalled, "morphz.dialogue@1.0.0");
  assert.deepEqual(uninstalled, [
    "morphz.monitor@1.0.0",
    "morphz.browser@1.0.0",
  ]);

  const installed = filterInstalledApplications(catalog, uninstalled);
  assert.equal(
    installed.some((e) => e.key === "morphz.monitor@1.0.0"),
    false,
  );
  assert.equal(
    installed.some((e) => e.key === "morphz.browser@1.0.0"),
    false,
  );
  // Core 4 and non-builtin entries remain governed by their own authorities.
  for (const core of coreSurfaceEntries) {
    assert.equal(
      installed.some((e) => e.key === core.key),
      true,
    );
  }
  assert.equal(installed.some((e) => e.key === uiOnlyEntry.key), true);
  assert.equal(installed.some((e) => e.key === cognitiveEntry.key), true);

  assert.deepEqual(
    uninstalledBuiltinApplications(catalog, uninstalled, {
      hasDesktopBrowser: true,
    }).map((e) => e.key),
    ["morphz.browser@1.0.0", "morphz.monitor@1.0.0"],
  );
  assert.deepEqual(
    uninstalledBuiltinApplications(catalog, uninstalled, {
      hasDesktopBrowser: false,
    }).map((e) => e.key),
    ["morphz.monitor@1.0.0"],
  );

  const restored = removeUninstalledApplication(
    uninstalled,
    "morphz.monitor@1.0.0",
  );
  assert.deepEqual(restored, ["morphz.browser@1.0.0"]);
  const afterReinstall = filterInstalledApplications(catalog, restored);
  assert.equal(
    afterReinstall.some((e) => e.key === "morphz.monitor@1.0.0"),
    true,
  );
});
