import assert from "node:assert/strict";
import test from "node:test";
import {
  cognitiveEntryKeyForSlot,
  readLocalRunningCognitiveViews,
  recordLocalRunningCognitiveView,
  removeLocalRunningCognitiveView,
  sameCognitiveViewSlot,
  type LocalRunningCognitiveViewSlot,
} from "../apps/web/src/data/local-cognitive-app-views.js";

function installMemoryLocalStorage() {
  const data = new Map<string, string>();
  const storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, String(value));
    },
    removeItem: (key: string) => {
      data.delete(key);
    },
    clear: () => {
      data.clear();
    },
    key: (index: number) => [...data.keys()][index] ?? null,
    get length() {
      return data.size;
    },
  };
  Object.defineProperty(globalThis, "localStorage", {
    value: storage,
    configurable: true,
    writable: true,
  });
  return { data, storage };
}

function makeSlot(
  index: number,
  projectId = "proj_desk",
): LocalRunningCognitiveViewSlot {
  const hex = index.toString(16).padStart(64, "0");
  return {
    projectId,
    appId: `io.morphz.app${index}`,
    version: "1.0.0",
    expectedDefinitionHash: hex,
  };
}

test("recordLocalRunningCognitiveView inserts, updates in place preserving order and enteredFromDeskLauncher, and caps at 50", () => {
  const { data } = installMemoryLocalStorage();
  const scope = "center-a:owner-1";
  const slot1 = makeSlot(1);
  const slot2 = makeSlot(2);
  const slot3 = makeSlot(3);

  recordLocalRunningCognitiveView(scope, slot1, {
    now: "2026-12-22T09:00:00.000Z",
    enteredFromDeskLauncher: true,
  });
  recordLocalRunningCognitiveView(scope, slot2, {
    now: "2026-12-22T09:01:00.000Z",
    enteredFromDeskLauncher: false,
  });
  recordLocalRunningCognitiveView(scope, slot3, {
    now: "2026-12-22T09:02:00.000Z",
  });

  // Update slot1 without specifying enteredFromDeskLauncher: keeps position 0 and flag true.
  const updatedSlot1: LocalRunningCognitiveViewSlot = {
    ...slot1,
    projectId: "proj_other",
  };
  const afterUpdate = recordLocalRunningCognitiveView(scope, updatedSlot1, {
    now: "2026-12-22T09:05:00.000Z",
  });
  assert.deepEqual(
    afterUpdate.map((v) => v.key),
    [
      cognitiveEntryKeyForSlot(slot1),
      cognitiveEntryKeyForSlot(slot2),
      cognitiveEntryKeyForSlot(slot3),
    ],
  );
  assert.equal(afterUpdate[0]?.slot.projectId, "proj_other");
  assert.equal(afterUpdate[0]?.enteredFromDeskLauncher, true);
  assert.equal(afterUpdate[0]?.openedAt, "2026-12-22T09:05:00.000Z");
  assert.equal(sameCognitiveViewSlot(afterUpdate[0]!.slot, updatedSlot1), true);
  assert.equal(sameCognitiveViewSlot(afterUpdate[0]!.slot, slot1), false);

  // Explicit override updates enteredFromDeskLauncher.
  const overridden = recordLocalRunningCognitiveView(scope, updatedSlot1, {
    enteredFromDeskLauncher: false,
  });
  assert.equal(overridden[0]?.enteredFromDeskLauncher, false);

  // Cap at 50 entries, keeping newest 50.
  data.clear();
  for (let i = 1; i <= 55; i++) {
    recordLocalRunningCognitiveView(scope, makeSlot(i), {
      now: `2026-12-22T10:${String(i % 60).padStart(2, "0")}:00.000Z`,
    });
  }
  const capped = readLocalRunningCognitiveViews(scope);
  assert.equal(capped.length, 50);
  assert.equal(capped[0]?.key, cognitiveEntryKeyForSlot(makeSlot(6)));
  assert.equal(capped[49]?.key, cognitiveEntryKeyForSlot(makeSlot(55)));
});

test("removeLocalRunningCognitiveView removes only matching key and isolates scopes", () => {
  installMemoryLocalStorage();
  const scopeA = "center-a:owner-1";
  const scopeB = "center-b:owner-2";
  const slot1 = makeSlot(1);
  const slot2 = makeSlot(2);

  recordLocalRunningCognitiveView(scopeA, slot1, {
    now: "2026-12-22T09:00:00.000Z",
  });
  recordLocalRunningCognitiveView(scopeA, slot2, {
    now: "2026-12-22T09:01:00.000Z",
  });
  recordLocalRunningCognitiveView(scopeB, slot1, {
    now: "2026-12-22T09:02:00.000Z",
  });

  const removed = removeLocalRunningCognitiveView(
    scopeA,
    cognitiveEntryKeyForSlot(slot1),
  );
  assert.deepEqual(
    removed.map((v) => v.key),
    [cognitiveEntryKeyForSlot(slot2)],
  );
  assert.deepEqual(
    readLocalRunningCognitiveViews(scopeB).map((v) => v.key),
    [cognitiveEntryKeyForSlot(slot1)],
  );

  // Removing missing key is a no-op.
  const unchanged = removeLocalRunningCognitiveView(scopeA, "cognitive:missing");
  assert.equal(unchanged.length, 1);
});

test("readLocalRunningCognitiveViews safely recovers from corrupted storage JSON", () => {
  const { data } = installMemoryLocalStorage();
  const scope = "center-corrupt:owner-1";
  data.set(`morphz:${scope}:cognitive-app-views:v1`, "{not-valid-json");
  assert.deepEqual(readLocalRunningCognitiveViews(scope), []);

  data.set(
    `morphz:${scope}:cognitive-app-views:v1`,
    JSON.stringify({
      version: 1,
      views: [
        {
          key: "cognitive:wrong-key@1.0.0#bad",
          slot: makeSlot(1),
          openedAt: "2026-12-22T09:00:00.000Z",
        },
      ],
    }),
  );
  assert.deepEqual(readLocalRunningCognitiveViews(scope), []);
});
