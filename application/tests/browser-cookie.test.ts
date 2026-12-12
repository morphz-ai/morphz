import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

const { createAccountCookieTracker } = createRequire(import.meta.url)(
  "../apps/desktop/browser-cookie.cjs",
);
const cookie = {
  domain: ".work.example",
  name: "session",
  path: "/",
  value: "fixture-A",
  hostOnly: false,
  httpOnly: true,
  secure: true,
  sameSite: "strict",
};
function setup() {
  const changed: string[] = [];
  const tracker = createAccountCookieTracker((domain: string) =>
    changed.push(domain),
  );
  return {
    tracker,
    changed,
    begin: (data: object = {}) =>
      tracker.observe({
        cookie: { ...cookie, ...data },
        removed: true,
        cause: "overwrite",
      }),
    insert: (data: object = {}, cause = "explicit") =>
      tracker.observe({
        cookie: { ...cookie, ...data },
        removed: false,
        cause,
      }),
  };
}

test("Electron and Chrome renewals preserve the account only for a verified matching replacement", async () => {
  const { tracker, changed, begin, insert } = setup();
  for (const cause of ["inserted-no-value-change-overwrite", "explicit"]) {
    begin();
    assert.equal(tracker.pending("orders.work.example"), true);
    assert.equal(tracker.pending("elsewhere.example"), false);
    const settled = tracker.settled("work.example");
    insert({ expirationDate: 9999 }, cause);
    await settled;
    assert.equal(tracker.pending("work.example"), false);
    assert.deepEqual(changed, []);
  }
  for (const changedField of [
    { value: "fixture-B" },
    { secure: false },
    { httpOnly: false },
    { hostOnly: true },
    { sameSite: "lax" },
  ]) {
    begin();
    insert(changedField);
    assert.deepEqual(changed.splice(0), ["work.example"]);
  }
});

test("cookie replacement never matches a different path, store or partition and expires conservatively", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { tracker, changed, begin, insert } = setup();
  begin();
  for (const different of [
    { storeId: "2" },
    { path: "/else" },
    { partitionKey: { topLevelSite: "https://other.example" } },
  ]) {
    insert(different);
    assert.deepEqual(changed.splice(0), ["work.example"]);
    assert.equal(tracker.pending("work.example"), true);
  }
  const settled = tracker.settled("work.example");
  t.mock.timers.tick(1000);
  await settled;
  assert.deepEqual(changed, ["work.example"]);
  assert.equal(tracker.pending("work.example"), false);
  begin();
  const cleanup = tracker.settled("work.example");
  tracker.dispose();
  await cleanup;
  t.mock.timers.tick(1000);
  assert.deepEqual(changed, ["work.example"]);
});

test("explicit removal pauses immediately while unrelated display cookies are ignored", () => {
  const { tracker, changed, insert } = setup();
  insert({ name: "color", httpOnly: false });
  assert.deepEqual(changed, []);
  tracker.observe({ cookie, removed: true, cause: "explicit" });
  assert.deepEqual(changed, ["work.example"]);
  assert.equal(tracker.pending("work.example"), false);
});
