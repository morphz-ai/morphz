import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  extensionTask,
  extensionWork,
} from "../packages/core/src/browser-extension.js";

const base = {
  site: "https://orders.example",
  purpose: "查看报价",
  mode: "interact",
  pageId: randomUUID(),
  epoch: randomUUID(),
};
const ref = { ref: "e2", snapshotId: randomUUID() };
test("the extension refuses stale tab and frame addresses on discovery", () => {
  const { pageId, epoch, ...scope } = base;
  const frame = "D240201135ED4F25B923B919CEC1A073";
  for (const command of [
    { type: "open", url: base.site + "/orders" },
    { type: "pages" },
    { type: "claim", handoff: randomUUID() },
  ]) {
    extensionTask.parse({ ...scope, command });
    for (const stale of [{ pageId }, { epoch }, { frame }]) {
      assert.equal(
        extensionTask.safeParse({ ...scope, ...stale, command }).success,
        false,
        command.type,
      );
    }
  }
});
test("extension uses browser document IDs without interpreting arbitrary page selectors", () => {
  const frame = "D240201135ED4F25B923B919CEC1A073";
  assert.ok(
    extensionTask.parse({ ...base, frame, command: { type: "snapshot" } }),
  );
  assert.ok(
    extensionTask.parse({
      ...base,
      command: { type: "frames", cursor: frame },
    }),
  );
  for (const extra of [
    { frame: "#pay" },
    { precise: true },
    { code: "void 0" },
    { site: "file:///" },
    { epoch: undefined },
  ]) {
    assert.equal(
      extensionTask.safeParse({
        ...base,
        command: { type: "snapshot" },
        ...extra,
      }).success,
      false,
    );
  }
});
test("extension collection requires the current site, file name and observed link", () => {
  const command = {
    type: "collect",
    ...ref,
    url: base.site + "/a.csv",
    name: "a.csv",
  };
  const t = { ...base, mode: "download", command };
  assert.ok(extensionTask.parse(t));
  for (const patch of [
    { name: "../a.csv" },
    { name: ".." },
    { name: "other:foo" },
    { url: "https://other.example/a.csv" },
    { url: "https://u@orders.example/a.csv" },
    { ref: undefined },
  ]) {
    assert.equal(
      extensionTask.safeParse({ ...t, command: { ...command, ...patch } })
        .success,
      false,
    );
  }
  assert.equal(extensionTask.safeParse({ ...base, command }).success, false);
  assert.equal(
    extensionWork.safeParse({ owner: { target: "B" }, job: "1", task: t })
      .success,
    false,
  );
});
