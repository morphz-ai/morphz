import { test } from "node:test";
import assert from "node:assert/strict";
import {
  browserApplication,
  readerApplication,
  terminalApplication,
} from "../packages/core/src/applications.js";
import type {
  ApplicationPresentationEntry,
  CognitiveApplicationEntry,
  CognitiveApplicationMetadata,
} from "../apps/web/src/application-presentation.js";
import {
  COLLABORATORS_SIDEBAR_KEY,
  CONTENT_SIDEBAR_KEY,
  DEFAULT_SIDEBAR_APPLICATION_KEYS,
  DIALOGUE_SIDEBAR_KEY,
  INBOX_SIDEBAR_KEY,
  PROJECTS_SIDEBAR_KEY,
  effectiveSidebarKeys,
  filterSidebarCatalog,
  isCognitivePinOpenable,
  isSidebarAppExpanded,
  isSidebarPinnableEntry,
  moveSidebarApplication,
  placeSidebarApplication,
  removeSidebarApplication,
  runningApplicationEntries,
  sidebarCapabilityForKey,
  sidebarPresentationApplications,
  toggleSidebarAppExpanded,
  toggleSidebarApplication,
  unpinnedRunningApplicationEntries,
} from "../apps/web/src/sidebar-navigation-model.js";

function builtinEntry(
  application: typeof browserApplication | typeof readerApplication | typeof terminalApplication,
): ApplicationPresentationEntry {
  return {
    kind: "builtin",
    key: `${application.id}@${application.version}`,
    application,
  };
}

function cognitiveMetadata(
  overrides: Partial<CognitiveApplicationMetadata> = {},
): CognitiveApplicationMetadata {
  return {
    appId: "thirdparty.notes",
    version: "1.0.0",
    definitionHash: "hash1",
    title: "灵感笔记",
    description: "第三方笔记应用",
    icon: "document",
    ui: { type: "document", packageVersion: "1.0.0" },
    installationState: "active",
    grant: {
      state: "active",
      appId: "thirdparty.notes",
      version: "1.0.0",
    },
    ...overrides,
  } as CognitiveApplicationMetadata;
}

function cognitiveEntry(
  overrides: Partial<CognitiveApplicationEntry> = {},
  metaOverrides: Partial<CognitiveApplicationMetadata> = {},
): CognitiveApplicationEntry {
  const metadata = cognitiveMetadata(metaOverrides);
  return {
    kind: "cognitive",
    key: `cognitive:${metadata.appId}@${metadata.version}#${metadata.definitionHash}`,
    metadata,
    connections: [],
    inputAvailability: "selectable",
    gui: "available",
    ...overrides,
  };
}

test("default sidebar keys include the 4 core surfaces without desk, and preserve explicit empty array", () => {
  assert.deepEqual(effectiveSidebarKeys(undefined), [
    DIALOGUE_SIDEBAR_KEY,
    INBOX_SIDEBAR_KEY,
    CONTENT_SIDEBAR_KEY,
    PROJECTS_SIDEBAR_KEY,
  ]);
  assert.deepEqual(
    effectiveSidebarKeys(undefined),
    [...DEFAULT_SIDEBAR_APPLICATION_KEYS],
  );
  assert.deepEqual(effectiveSidebarKeys([]), []);
});

test("sidebar filters desktop-only browser and non-GUI cognitive apps without losing hidden saved keys", () => {
  const guiCognitive = cognitiveEntry();
  const headlessCognitive = cognitiveEntry(
    { gui: "absent" },
    { appId: "thirdparty.headless", definitionHash: "hash2", ui: null },
  );
  const ungrantedCognitive = cognitiveEntry(
    { inputAvailability: "not-granted" },
    { appId: "thirdparty.locked", definitionHash: "hash3", grant: null },
  );
  const entries = [
    builtinEntry(browserApplication),
    builtinEntry(readerApplication),
    guiCognitive,
    headlessCognitive,
    ungrantedCognitive,
  ];

  assert.equal(isSidebarPinnableEntry(guiCognitive), true);
  assert.equal(isSidebarPinnableEntry(headlessCognitive), false);
  assert.equal(isCognitivePinOpenable(guiCognitive), true);
  assert.equal(isCognitivePinOpenable(ungrantedCognitive), false);

  const webCatalog = filterSidebarCatalog(entries, {
    hasDesktopBrowser: false,
  }).map((entry) => entry.key);
  assert.deepEqual(webCatalog, [
    "morphz.reader@1.0.0",
    guiCognitive.key,
    ungrantedCognitive.key,
  ]);

  const saved = [
    DIALOGUE_SIDEBAR_KEY,
    "morphz.browser@1.0.0",
    ungrantedCognitive.key,
    headlessCognitive.key,
    PROJECTS_SIDEBAR_KEY,
  ];
  const visibleOnWeb = sidebarPresentationApplications(entries, saved, {
    hasDesktopBrowser: false,
  });
  assert.deepEqual(
    visibleOnWeb.map((entry) => entry.key),
    [DIALOGUE_SIDEBAR_KEY, ungrantedCognitive.key, PROJECTS_SIDEBAR_KEY],
  );

  // Adding or reordering a visible item on Web must preserve the hidden desktop browser pin.
  const webAvailableWithCore = [
    DIALOGUE_SIDEBAR_KEY,
    PROJECTS_SIDEBAR_KEY,
    ...webCatalog,
  ];
  const reorderedOnWeb = placeSidebarApplication(
    saved,
    webAvailableWithCore,
    "morphz.reader@1.0.0",
    1,
  );
  assert.ok(reorderedOnWeb.includes("morphz.browser@1.0.0"));
  assert.deepEqual(
    sidebarPresentationApplications(entries, reorderedOnWeb, {
      hasDesktopBrowser: true,
    }).map((entry) => entry.key),
    [
      DIALOGUE_SIDEBAR_KEY,
      "morphz.browser@1.0.0",
      "morphz.reader@1.0.0",
      ungrantedCognitive.key,
      PROJECTS_SIDEBAR_KEY,
    ],
  );
});

test("reorder, move, toggle, and remove helpers support explicit empty zero-pin state", () => {
  const entries = [builtinEntry(readerApplication), builtinEntry(terminalApplication)];
  const visibleKeys = [
    DIALOGUE_SIDEBAR_KEY,
    INBOX_SIDEBAR_KEY,
    CONTENT_SIDEBAR_KEY,
    PROJECTS_SIDEBAR_KEY,
  ];

  const moved = moveSidebarApplication(undefined, visibleKeys, PROJECTS_SIDEBAR_KEY, -1);
  assert.deepEqual(moved, [
    DIALOGUE_SIDEBAR_KEY,
    INBOX_SIDEBAR_KEY,
    PROJECTS_SIDEBAR_KEY,
    CONTENT_SIDEBAR_KEY,
  ]);

  const toggledOn = toggleSidebarApplication(
    undefined,
    [...visibleKeys, "morphz.reader@1.0.0"],
    "morphz.reader@1.0.0",
  );
  assert.ok(toggledOn.includes("morphz.reader@1.0.0"));

  const toggledOff = toggleSidebarApplication(
    toggledOn,
    [...visibleKeys, "morphz.reader@1.0.0"],
    "morphz.reader@1.0.0",
  );
  assert.ok(!toggledOff.includes("morphz.reader@1.0.0"));

  let cleared = removeSidebarApplication(undefined, INBOX_SIDEBAR_KEY);
  cleared = removeSidebarApplication(cleared, CONTENT_SIDEBAR_KEY);
  cleared = removeSidebarApplication(cleared, PROJECTS_SIDEBAR_KEY);
  // Dialogue-only keeps 1 pinned item and remains visible.
  assert.deepEqual(cleared, [DIALOGUE_SIDEBAR_KEY]);
  assert.deepEqual(
    sidebarPresentationApplications(entries, cleared, { hasDesktopBrowser: true }).map(
      (entry) => entry.key,
    ),
    [DIALOGUE_SIDEBAR_KEY],
  );

  // Removing the last pinned item explicitly yields [].
  cleared = removeSidebarApplication(cleared, DIALOGUE_SIDEBAR_KEY);
  assert.deepEqual(cleared, []);
  assert.deepEqual(
    sidebarPresentationApplications(entries, cleared, { hasDesktopBrowser: true }),
    [],
  );
});

test("projects expands by default while dialogue and other apps default collapsed and toggle cleanly", () => {
  assert.equal(isSidebarAppExpanded(undefined, PROJECTS_SIDEBAR_KEY), true);
  assert.equal(isSidebarAppExpanded(undefined, DIALOGUE_SIDEBAR_KEY), false);
  assert.equal(sidebarCapabilityForKey(PROJECTS_SIDEBAR_KEY)?.expandable, true);
  assert.equal(
    sidebarCapabilityForKey(PROJECTS_SIDEBAR_KEY)?.primaryAction?.label,
    "新建项目",
  );
  assert.deepEqual(sidebarCapabilityForKey(DIALOGUE_SIDEBAR_KEY), {
    expandable: true,
    maxDepth: 2,
  });
  assert.equal(sidebarCapabilityForKey(INBOX_SIDEBAR_KEY), undefined);
  assert.equal(sidebarCapabilityForKey(CONTENT_SIDEBAR_KEY), undefined);
  assert.equal(isSidebarAppExpanded(undefined, COLLABORATORS_SIDEBAR_KEY), true);
  assert.deepEqual(sidebarCapabilityForKey(COLLABORATORS_SIDEBAR_KEY), {
    expandable: true,
    maxDepth: 2,
    primaryAction: {
      id: "add-collaborator",
      label: "添加伙伴",
      icon: "plus",
    },
  });

  const collapsedProjects = toggleSidebarAppExpanded(undefined, PROJECTS_SIDEBAR_KEY);
  assert.equal(
    isSidebarAppExpanded(collapsedProjects, PROJECTS_SIDEBAR_KEY),
    false,
  );
  const expandedDialogue = toggleSidebarAppExpanded(undefined, DIALOGUE_SIDEBAR_KEY);
  assert.equal(
    isSidebarAppExpanded(expandedDialogue, DIALOGUE_SIDEBAR_KEY),
    true,
  );
});

test("runningApplicationEntries deduplicates instances, excludes core surfaces, and splits unpinned tray", () => {
  const browserKey = `${browserApplication.id}@${browserApplication.version}`;
  const readerKey = `${readerApplication.id}@${readerApplication.version}`;
  const terminalKey = `${terminalApplication.id}@${terminalApplication.version}`;
  const entries: ApplicationPresentationEntry[] = [
    { kind: "builtin", key: browserKey, application: browserApplication },
    { kind: "builtin", key: readerKey, application: readerApplication },
    { kind: "builtin", key: terminalKey, application: terminalApplication },
  ];
  const running = runningApplicationEntries(
    entries,
    [
      { applicationId: "morphz.dialogue", applicationVersion: "1.0.0" },
      {
        applicationId: browserApplication.id,
        applicationVersion: browserApplication.version,
      },
      {
        applicationId: readerApplication.id,
        applicationVersion: readerApplication.version,
      },
      {
        applicationId: browserApplication.id,
        applicationVersion: browserApplication.version,
      },
    ],
    [terminalKey, browserKey],
  );
  assert.deepEqual(
    running.map((entry) => entry.key),
    [browserKey, readerKey, terminalKey],
  );
  assert.deepEqual(
    unpinnedRunningApplicationEntries(running, [browserKey]).map(
      (entry) => entry.key,
    ),
    [readerKey, terminalKey],
  );
});
