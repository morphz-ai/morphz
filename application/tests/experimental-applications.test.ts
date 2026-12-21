import test from "node:test";
import assert from "node:assert/strict";
import {
  browserApplication,
  codeApplication,
  cognitionApplication,
  collaboratorsApplication,
  monitorApplication,
  readerApplication,
  scriptStudioApplication,
  terminalApplication,
  writingApplication,
} from "../packages/core/src/applications.js";
import { initialWorkspace } from "../packages/core/src/model.js";
import { interfacePreferences } from "../apps/web/src/interface-preferences.js";
import {
  applicationKey,
  authorizedApplications,
  pinnedApplications,
  pinnedPresentationApplications,
} from "../apps/web/src/application-dock-model.js";
import { normalizeApplicationPresentation } from "../apps/web/src/application-presentation.js";
import {
  EXPERIMENTAL_APPLICATION_IDS,
  filterExperimentalPresentationEntries,
  isExperimentalPresentationEntry,
} from "../apps/web/src/experimental-applications.js";

const stamp = () => "2026-12-14T12:00:00.000Z";

test("interfacePreferences 默认关闭 experimentalApps，并支持显式开启", () => {
  assert.equal(interfacePreferences(undefined).experimentalApps, false);
  assert.equal(interfacePreferences({}).experimentalApps, false);
  assert.equal(interfacePreferences({ experimentalApps: "yes" }).experimentalApps, false);
  assert.equal(interfacePreferences({ experimentalApps: true }).experimentalApps, true);
});

test("filterExperimentalPresentationEntries 在关闭时隐藏阅读/写作/剧本工作室/终端/Code，开启后恢复且保留其余应用", () => {
  const state = initialWorkspace(stamp());
  const builtins = authorizedApplications(state, "local-owner", "first-project");
  const entries = normalizeApplicationPresentation(builtins);

  const hidden = filterExperimentalPresentationEntries(entries, false);
  const hiddenIds = new Set(
    hidden.map((e) => (e.kind === "cognitive" ? e.metadata.appId : e.application.id)),
  );
  for (const expId of EXPERIMENTAL_APPLICATION_IDS) {
    assert.equal(hiddenIds.has(expId), false, `关闭实验室时不应出现 ${expId}`);
  }
  assert.equal(hiddenIds.has(browserApplication.id), true);
  assert.equal(hiddenIds.has(monitorApplication.id), true);
  assert.equal(hiddenIds.has(cognitionApplication.id), true);
  assert.equal(hiddenIds.has(collaboratorsApplication.id), true);

  const shown = filterExperimentalPresentationEntries(entries, true);
  assert.equal(shown.length, entries.length);
  for (const expApp of [
    readerApplication,
    writingApplication,
    scriptStudioApplication,
    terminalApplication,
    codeApplication,
  ]) {
    const match = shown.find(
      (e) => e.kind === "builtin" && e.application.id === expApp.id,
    );
    assert.ok(match, `开启实验室后应恢复 ${expApp.id}`);
    assert.equal(isExperimentalPresentationEntry(match), true);
  }
});

test("关闭实验性应用时默认 Dock 不固定剧本工作室", () => {
  const state = initialWorkspace(stamp());
  const apps = authorizedApplications(state, "local-owner", "first-project");
  const entries = normalizeApplicationPresentation(apps);

  assert.deepEqual(
    pinnedApplications(apps, undefined, {
      includeBrowser: true,
      includeExperimental: false,
    }).map(applicationKey),
    [applicationKey(browserApplication)],
  );
  assert.deepEqual(
    pinnedApplications(apps, undefined, {
      includeBrowser: false,
      includeExperimental: false,
    }),
    [],
  );

  assert.deepEqual(
    pinnedPresentationApplications(entries, undefined, {
      includeBrowser: true,
      includeExperimental: false,
    }).map((e) => e.key),
    [applicationKey(browserApplication)],
  );
  assert.deepEqual(
    pinnedPresentationApplications(entries, undefined, {
      includeBrowser: true,
      includeExperimental: true,
    }).map((e) => e.key),
    [applicationKey(scriptStudioApplication), applicationKey(browserApplication)],
  );
});
