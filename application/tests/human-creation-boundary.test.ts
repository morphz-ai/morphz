import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import nodeTest from "node:test";
import {
  humanCreationFixed,
  verifyCurrentHumanCreationConsumption,
} from "./fixtures/human-creation-consumption.js";
import {
  historicalHumanApp,
  historicalCreationClient,
  historicalHumanCreation,
  humanPrivateGovernanceHistory,
} from "./fixtures/human-private-governance-history.js";
// Current is raw, finite owner/consumer governance. Historical is the complete
// immutable original verifier/operands, not a claim of current whole-App safety.
const app = readFileSync(
  new URL("../apps/web/src/App.tsx", import.meta.url),
  "utf8",
);
const feature = readFileSync(
  new URL(
    "../apps/web/src/features/creation/CreateDialog.tsx",
    import.meta.url,
  ),
  "utf8",
);
const client = readFileSync(
  new URL("../apps/web/src/client.ts", import.meta.url),
  "utf8",
);
const storage = readFileSync(
  new URL("../apps/web/src/local-preferences.ts", import.meta.url),
  "utf8",
);
function changed(text: string, before: string, after: string) {
  assert.equal(
    text.split(before).length - 1,
    1,
    "counterfactual changes one specified finite seam",
  );
  return text.replace(before, after);
}
const test = nodeTest;

function rejected(
  appText: string,
  featureText: string,
  rule: RegExp,
  clientText = client,
  storageText = storage,
) {
  assert.throws(
    () =>
      verifyCurrentHumanCreationConsumption(
        appText,
        featureText,
        clientText,
        storageText,
      ),
    (error: unknown) =>
      error instanceof assert.AssertionError && rule.test(error.message),
  );
}
test("current Human: actual raw owner, two guarded consumers and defining storage values", () => {
  verifyCurrentHumanCreationConsumption(app, feature, client, storage);
});
test("current Human: reviewed strict metadata extensions keep both delegates and all original creation paths scoped", () => {
  const mutations = [
    [
      "readLocalStrict: (key: string) => readLocalStrict(key, scope),",
      "readLocalStrict: (key: string) => readLocalStrict(key),",
    ],
    [
      "readLocalStrict: (key: string) => readLocalStrict(key, scope),",
      "readLocalStrict: (key: string) => readLocal(key, null, scope),",
    ],
    ["readLocalStrict: (key: string) => readLocalStrict(key, scope),", ""],
    [
      "removeLocalStrict(key, matches, scope),",
      "removeLocalStrict(key, matches),",
    ],
    ["removeLocalStrict(key, matches, scope),", "removeLocal(key, scope),"],
    ["readLocal(key, fallback, scope),", "readLocal(key, fallback),"],
    ["writeLocal(key, value, scope),", "writeLocal(key, value),"],
    ["removeLocal: (key: string) => removeLocal(key, scope),", ""],
  ];
  for (const [before, after] of mutations)
    rejected(
      app,
      feature,
      /same reviewed current scoped storage definition with unchanged creation paths/,
      client,
      changed(storage, before!, after!),
    );
});
test("current Human creation consumes the sole same-name runtime import, not a copy or local shadow", () => {
  const shadow = changed(
    app,
    "  const state = client.boot?.workspace;",
    "  const CreateDialog = () => null;\n  const state = client.boot?.workspace;",
  );
  rejected(shadow, feature, /real imported creation symbol, not local shadow/);
  const type = changed(
    app,
    'import { CreateDialog } from "./features/creation/CreateDialog.js";',
    'import type { CreateDialog } from "./features/creation/CreateDialog.js";',
  );
  rejected(type, feature, /actual runtime human creation import/);
  const without = changed(
    app,
    'import { CreateDialog } from "./features/creation/CreateDialog.js";\n',
    "",
  );
  rejected(without, feature, /one actual human creation runtime import/);
});
test("current Human creation keeps complete document/project props, guards, keys, portal and captured callbacks", () => {
  const noKey = changed(
    app,
    '                  key={project.id}\n                  kind="document"',
    '                  kind="document"',
  );
  rejected(
    noKey,
    feature,
    /complete original creation props keys portal and captured callbacks/,
  );
  const newKey = changed(
    app,
    "          kind={creating}\n          projectId={project.id}",
    "          key={project.id}\n          kind={creating}\n          projectId={project.id}",
  );
  rejected(
    newKey,
    feature,
    /complete original creation props keys portal and captured callbacks/,
  );
  const port = changed(
    app,
    "                  client={client}\n                  onClose={() => setCreating(null)}",
    "                  client={{ ...client }}\n                  onClose={() => setCreating(null)}",
  );
  rejected(
    port,
    feature,
    /complete original creation props keys portal and captured callbacks/,
  );
  const guard = changed(
    app,
    '{creating && creating !== "document" && (',
    '{creating === "project" && (',
  );
  rejected(guard, feature, /original document\/project creation guard/);
});
test("current Human creation preserves the reviewed submit/lifetime/portal and project ownership recipes", () => {
  const alive = changed(
    feature,
    "      if (alive.current) onCreated(result.entityId, kind, submitProjectId);",
    "      onCreated(result.entityId, kind, submitProjectId);",
  );
  rejected(
    app,
    alive,
    /complete reviewed creation inputs, project ownership, and lifecycle recipe/,
  );
  const prepare = changed(
    feature,
    "    const created = prepareCreated?.();\n    const submitProjectId = resolvedProjectId;\n    try {",
    "    const submitProjectId = resolvedProjectId;\n    try {\n      const created = prepareCreated?.();",
  );
  rejected(
    app,
    prepare,
    /complete reviewed creation inputs, project ownership, and lifecycle recipe/,
  );
  const dependencies = changed(
    feature,
    "  }, [title, markdown, resolvedProjectId, kind, draftId, storage]);",
    "  }, [title, markdown, resolvedProjectId, kind, draftId]);",
  );
  rejected(
    app,
    dependencies,
    /complete reviewed creation inputs, project ownership, and lifecycle recipe/,
  );
  const portal = changed(
    feature,
    "toolbarTarget ? createPortal(draftToolbar, toolbarTarget) : draftToolbar",
    "draftToolbar",
  );
  rejected(
    app,
    portal,
    /complete reviewed creation inputs, project ownership, and lifecycle recipe/,
  );
});
test("current Human creation keeps type-only narrow Client and original same-module storage/reexport definitions", () => {
  const runtime = changed(
    feature,
    'import type { WorkspaceClient } from "../../client.js";',
    'import { WorkspaceClient } from "../../client.js";',
  );
  rejected(
    app,
    runtime,
    /complete reviewed creation inputs, project ownership, and lifecycle recipe/,
  );
  const widened = changed(
    feature,
    'client: Pick<WorkspaceClient, "execute">;',
    "client: WorkspaceClient;",
  );
  rejected(
    app,
    widened,
    /complete reviewed creation inputs, project ownership, and lifecycle recipe/,
  );
  const reexport = changed(
    client,
    humanCreationFixed.runtime.clientReexport,
    humanCreationFixed.runtime.clientReexport.replace(
      '} from "./local-preferences.js";',
      '} from "./other-preferences.js";',
    ),
  );
  rejected(
    app,
    feature,
    /original Client storage reexport to same defining module/,
    reexport,
  );
  const key = changed(
    storage,
    humanCreationFixed.runtime.draftKeyDefinition,
    'export const draftKey = (key: string) => "draft:" + key;',
  );
  rejected(
    app,
    feature,
    /same original shared draft key definition/,
    client,
    key,
  );
});

test("current Human: imported and const component/dependency aliases retain actual origins", () => {
  let alias = changed(
    app,
    'import { CreateDialog } from "./features/creation/CreateDialog.js";',
    'import { CreateDialog as HumanCreation } from "./features/creation/CreateDialog.js";',
  );
  alias = changed(
    alias,
    "type View = WorkSurfaceView;",
    "type View = WorkSurfaceView;\nconst CreateDialog = HumanCreation;",
  );
  let aliasedFeature = changed(
    feature,
    "  useEffect,\n  useId,",
    "  useEffect as creationEffect,\n  useId,",
  ).replaceAll("useEffect(() =>", "creationEffect(() =>");
  verifyCurrentHumanCreationConsumption(alias, aliasedFeature, client, storage);
});
test("current Human: independently consumed complete React feature with a new import is legal", () => {
  const growth =
    changed(
      feature,
      "  useState,\n  type FormEvent,",
      "  useState,\n  useCallback,\n  type FormEvent,",
    ) +
    "\nexport function IndependentCreationFeature() { const [value] = useState(0); const read = useCallback(() => value, [value]); useEffect(() => {}, []); return <span>{read()}</span>; }";
  const used = changed(
    changed(
      app,
      'import { CreateDialog } from "./features/creation/CreateDialog.js";',
      'import { CreateDialog, IndependentCreationFeature } from "./features/creation/CreateDialog.js";',
    ),
    "<WorkspaceTopbar",
    "<IndependentCreationFeature /><WorkspaceTopbar",
  );
  verifyCurrentHumanCreationConsumption(used, growth, client, storage);
});
test("current Human: foreign same export, unused correct import, consumed mirror and ambient mutation reject their rules", () => {
  const foreign = changed(
    app,
    'import { CreateDialog } from "./features/creation/CreateDialog.js";',
    'import { CreateDialog } from "./features/creation/CreateDialog.js";\nimport { CreateDialog as ForeignCreation } from "./foreign-creation.js";',
  ).replaceAll("<CreateDialog", "<ForeignCreation");
  rejected(foreign, feature, /real imported creation symbol, not local shadow/);
  const dependency = changed(
    feature,
    'import {\n  useEffect,\n  useId,\n  useMemo,\n  useRef,\n  useState,\n  type FormEvent,\n} from "react";',
    'import {\n  useEffect,\n  useId,\n  useMemo,\n  useRef,\n  useState,\n  type FormEvent,\n} from "react";\nimport { useState as foreignState } from "foreign-react";',
  ).replaceAll("= useState(", "= foreignState(");
  rejected(
    app,
    dependency,
    /complete reviewed creation inputs, project ownership, and lifecycle recipe/,
  );
  const mirror = changed(
    feature,
    "  const [storage] = useState(() => scopedStorage());",
    "  const [storage] = useState(() => scopedStorage());\n  const [mirrorBusy] = useState(false);",
  ).replaceAll("disabled={busy}", "disabled={mirrorBusy}");
  rejected(
    app,
    mirror,
    /complete reviewed creation inputs, project ownership, and lifecycle recipe/,
  );
  rejected(
    app,
    feature + '\nfetch("/write-creation");\n',
    /no ambient creation mutation outside the owned lifecycle/,
  );
});
function registerHistoricalHumanCounterfactuals() {
  const test = (name: string, body: () => void) =>
    nodeTest("historical Human: " + name, body);
  const app = historicalHumanApp,
    feature = humanPrivateGovernanceHistory.sources.humanFeature!.raw;
  const client = historicalCreationClient,
    storage = humanPrivateGovernanceHistory.sources.storage!.raw;
  const {
    assertHumanCreationWholeApp,
    inverseHumanCreationFeature,
    humanCreationFixed,
  } = historicalHumanCreation;
  function rejected(
    appText: string,
    featureText: string,
    rule: RegExp,
    clientText = client,
    storageText = storage,
  ) {
    assert.throws(
      () =>
        assertHumanCreationWholeApp(
          appText,
          featureText,
          clientText,
          storageText,
        ),
      rule,
    );
  }
  test("actual Human creation owner and both complete consumers inverse the whole fixed actual Git778 App", () => {
    const original = assertHumanCreationWholeApp(app, feature, client, storage);
    assert.equal(Buffer.byteLength(original), humanCreationFixed.appBytes);
    assert.equal(
      inverseHumanCreationFeature(original, feature, client, storage),
      original,
      "nested old gate lane returns every byte unchanged",
    );
  });
  test("Human creation consumes the sole same-name runtime import, not a copy or local shadow", () => {
    const shadow = changed(
      app,
      "  const state = client.boot?.workspace;",
      "  const CreateDialog = () => null;\n  const state = client.boot?.workspace;",
    );
    rejected(
      shadow,
      feature,
      /real imported creation symbol, not local shadow/,
    );
    const type = changed(
      app,
      'import { CreateDialog } from "./features/creation/CreateDialog.js";',
      'import type { CreateDialog } from "./features/creation/CreateDialog.js";',
    );
    rejected(type, feature, /actual runtime human creation import/);
    const without = changed(
      app,
      'import { CreateDialog } from "./features/creation/CreateDialog.js";\n',
      "",
    );
    rejected(without, feature, /one actual human creation runtime import/);
  });
  test("Human creation keeps complete document/project props, guards, keys, portal and captured callbacks", () => {
    const noKey = changed(
      app,
      '                  key={project.id}\n                  kind="document"',
      '                  kind="document"',
    );
    rejected(
      noKey,
      feature,
      /complete original creation props keys portal and captured callbacks/,
    );
    const newKey = changed(
      app,
      "          kind={creating}\n          projectId={project.id}",
      "          key={project.id}\n          kind={creating}\n          projectId={project.id}",
    );
    rejected(
      newKey,
      feature,
      /complete original creation props keys portal and captured callbacks/,
    );
    const port = changed(
      app,
      "                  client={client}\n                  onClose={() => setCreating(null)}",
      "                  client={{ ...client }}\n                  onClose={() => setCreating(null)}",
    );
    rejected(
      port,
      feature,
      /complete original creation props keys portal and captured callbacks/,
    );
    const guard = changed(
      app,
      '{creating && creating !== "document" && (',
      '{creating === "project" && (',
    );
    rejected(guard, feature, /original document\/project creation guard/);
  });
  test("Human creation preserves the complete original ten registrations and submit/lifetime/portal recipes", () => {
    const alive = changed(
      feature,
      "      if (alive.current) onCreated(result.entityId, kind);",
      "      onCreated(result.entityId, kind);",
    );
    rejected(
      app,
      alive,
      /complete actual Git creation body ten hooks seven props and only approved client Pick/,
    );
    const prepare = changed(
      feature,
      "    const created = prepareCreated?.();\n    try {",
      "    try {\n      const created = prepareCreated?.();",
    );
    rejected(
      app,
      prepare,
      /complete actual Git creation body ten hooks seven props and only approved client Pick/,
    );
    const dependencies = changed(
      feature,
      "  }, [title, markdown, kind, draftId, storage]);",
      "  }, [title, markdown, kind, draftId]);",
    );
    rejected(
      app,
      dependencies,
      /complete actual Git creation body ten hooks seven props and only approved client Pick/,
    );
    const portal = changed(
      feature,
      "toolbarTarget && createPortal(heading, toolbarTarget)",
      "toolbarTarget ? createPortal(heading, toolbarTarget) : heading",
    );
    rejected(
      app,
      portal,
      /complete actual Git creation body ten hooks seven props and only approved client Pick/,
    );
  });
  test("Human creation keeps type-only narrow Client and original same-module storage/reexport definitions", () => {
    const runtime = changed(
      feature,
      'import type { WorkspaceClient } from "../../client.js";',
      'import { WorkspaceClient } from "../../client.js";',
    );
    rejected(
      app,
      runtime,
      /only reviewed runtime imports, type-only Client and complete creation component/,
    );
    const widened = changed(
      feature,
      'client: Pick<WorkspaceClient, "execute">;',
      "client: WorkspaceClient;",
    );
    rejected(
      app,
      widened,
      /complete actual Git creation body ten hooks seven props and only approved client Pick/,
    );
    const reexport = changed(
      client,
      humanCreationFixed.runtime.clientReexport,
      humanCreationFixed.runtime.clientReexport.replace(
        '} from "./local-preferences.js";',
        '} from "./other-preferences.js";',
      ),
    );
    rejected(
      app,
      feature,
      /original Client storage reexport to same defining module/,
      reexport,
    );
    const key = changed(
      storage,
      humanCreationFixed.runtime.draftKeyDefinition,
      'export const draftKey = (key: string) => "draft:" + key;',
    );
    rejected(
      app,
      feature,
      /same original shared draft key definition/,
      client,
      key,
    );
    const global = feature + "\nconst extraGlobalState = { busy: false };\n";
    rejected(
      app,
      global,
      /only reviewed runtime imports, type-only Client and complete creation component/,
    );
  });
  test("Human creation inverse cannot strip unrelated App changes or reclassify legacy specified negatives", () => {
    const unrelated = changed(
      app,
      "type View = WorkSurfaceView;",
      "type View = WorkSurfaceView;\nconst unrelatedDelta = true;",
    );
    const retained = inverseHumanCreationFeature(
      unrelated,
      feature,
      client,
      storage,
    );
    assert.ok(retained.includes("const unrelatedDelta = true;"));
    rejected(
      unrelated,
      feature,
      /whole actual Git778 App bytes after only approved creation inverse/,
    );
    const original = assertHumanCreationWholeApp(app, feature, client, storage);
    const legacy = changed(
      original,
      "      if (alive.current) onCreated(result.entityId, kind);",
      "      onCreated(result.entityId, kind);",
    );
    assert.equal(
      inverseHumanCreationFeature(legacy, feature, client, storage),
      legacy,
      "legacy old algorithm counterfactual remains byte-for-byte for its original gate",
    );
  });
}
registerHistoricalHumanCounterfactuals();
