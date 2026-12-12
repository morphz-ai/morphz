import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { extensionDispatch } from "../packages/browser-edge/src/extension.js";
import type { BrowserWorkspace } from "../packages/browser-edge/src/workspace.js";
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
test("workspace uploads bind a verified file snapshot to the selected browser, without passing paths to the extension", async () => {
  const target = "browser-edge-" + "e".repeat(64);
  const { port1, port2 } = new MessageChannel();
  const send = extensionDispatch(port1, { node_id: target, target_id: target });
  const bytes = Buffer.alloc(104001, 65);
  const version = createHash("sha256").update(bytes).digest("hex");
  let file = new File([bytes], "quote.csv");
  let accepted = 0,
    reads = 0;
  const workspace = {
    file: async (path: string) => {
      reads++;
      assert.equal(path, "/workspace/orders/quote.csv");
      return file;
    },
  } as BrowserWorkspace;
  const call = (
    digest?: string,
    node = target,
    path = "browser:/workspace/orders/quote.csv",
  ) =>
    send(
      {
        job_id: randomUUID(),
        provider_node_id: node,
        target_id: target,
        tool_name: "browser_use",
        revision: 1,
        status: "claimed",
        claim_token: "test",
        route: {
          execution_scope: {
            principal_id: "P",
            agent_id: "A",
            context_id: "C",
            session_id: "S",
            thread_id: "T",
          },
        },
        arguments: JSON.stringify({
          ...base,
          mode: "upload",
          command: { type: "upload", ...ref, file: path, version: digest },
        }),
      },
      workspace,
      AbortSignal.timeout(5000),
      async () => {
        accepted++;
        // A concurrent replacement must never supply the bytes for this job.
        file = new File(["replacement"], "quote.csv");
      },
    );
  try {
    await assert.rejects(call());
    await assert.rejects(call(version, "another-node"));
    await assert.rejects(
      call(version, target, "browser:/workspace/../private.txt"),
    );
    await assert.rejects(call(version, target, "/Users/local/quote.csv"));
    assert.equal(reads, 0);
    await assert.rejects(call("0".repeat(64)), /已变更/);
    assert.equal(accepted, 0);
    let handle = "";
    const received: Buffer[] = [];
    port2.onmessage = ({ data }) => {
      if (data.request) {
        assert.ok(!JSON.stringify(data).includes("/workspace/"));
        assert.equal(data.request.task.command.version, undefined);
        handle = data.request.task.command.file;
        port2.postMessage({ id: data.id, pull: 0 });
      } else {
        received.push(Buffer.from(data.part, "base64"));
        port2.postMessage(
          data.sent === bytes.length
            ? { id: data.id, result: { dispatched: true, file: handle } }
            : { id: data.id, pull: data.sent },
        );
      }
    };
    const result = JSON.parse(await call("sha256:" + version));
    assert.equal(result.file, undefined);
    assert.deepEqual(result.uploaded, {
      name: "quote.csv",
      bytes: bytes.length,
      version: "sha256:" + version,
    });
    assert.equal(accepted, 1);
    assert.equal(received.length, 3);
    assert.deepEqual(Buffer.concat(received), bytes);
    await assert.rejects(call(version), /已变更/);
    await assert.rejects(call(undefined, target, handle), /已授权/);
    assert.equal(accepted, 1);
  } finally {
    port1.close();
    port2.close();
  }
});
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
