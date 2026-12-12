// Local provider script. The only approval endpoint is the temporary Runtime
// created for this test and every site is a loopback fixture.
import { expect } from "@playwright/test";
import assert from "node:assert/strict";
import { profileFixtureObservationResult } from "../tests/profile-actual-transport-fixture.ts";

export async function verifyBrowserApprovals({
  fixture,
  site,
  marker,
  steps,
  threads,
}) {
  assert.match(site, /^http:\/\/127\.0\.0\.1:\d+$/);
  await fixture.waitRequest(marker);
  const purpose = "核对订单";
  const pending = () =>
    fixture.sql(
      "SELECT id,action_json FROM approval_requests WHERE status='pending_human' LIMIT 2",
    );
  let page;
  async function step(command, mode = "interact", decision) {
    const before = fixture.requests.length;
    const done = steps.length;
    const task = {
      site,
      purpose,
      mode,
      command,
      ...(["open", "pages"].includes(command.type)
        ? {}
        : { pageId: page.pageId, epoch: page.epoch }),
    };
    fixture.hold(marker);
    fixture.releaseWithTool(marker, "host_morphz", {
      action: "browser",
      browser: { task },
    });
    await expect
      .poll(() => pending().length > 0 || fixture.requests.length > before, {
        timeout: 16000,
      })
      .toBeTruthy();
    const approvals = pending();
    assert.equal(
      approvals.length,
      decision ? 1 : 0,
      JSON.stringify({ mode, command: command.type, approvals }),
    );
    if (decision) {
      assert.equal(steps.length, done);
      const [record] = approvals;
      const action = JSON.parse(record.action_json);
      assert.equal(action.tool, "browser_use");
      assert.equal(action.kind, "tool_operation");
      const bound =
        mode === "publish"
          ? { ref: command.ref, snapshotId: command.snapshotId }
          : {};
      assert.deepEqual(JSON.parse(action.operation), {
        site,
        purpose,
        mode,
        account: null,
        ...bound,
      });
      const result = await fixture.decideApproval(record.id, decision);
      const ack = await result.json();
      assert.ok(result.ok, JSON.stringify(ack));
      if (decision === "allow_thread") assert.equal(ack.scope, "thread");
    }
    // The lease is materialized when the waiting job resumes.
    const next = await fixture.waitRequest(marker, before, 10000);
    if (decision) {
      const [approval] = fixture.sql(
        "SELECT a.status, l.scope, l.scope_id FROM approval_requests a LEFT JOIN capability_leases l ON l.issued_by_approval_id=a.id WHERE a.id=? LIMIT 1",
        approvals[0].id,
      );
      console.log("approval", mode, approval.status, approval.scope);
      if (decision === "deny") {
        assert.equal(approval.status, "denied");
        assert.equal(approval.scope, null);
        assert.equal(steps.length, done);
        return;
      }
      assert.equal(approval.status, "allowed");
      assert.equal(approval.scope, "thread");
      assert.ok(threads.has(approval.scope_id));
    }
    const receipt = profileFixtureObservationResult(next, "host_morphz");
    assert.equal(
      receipt?.status,
      "succeeded",
      JSON.stringify(receipt)?.slice(0, 400),
    );
    assert.equal(steps.length, done + 1);
    const value = receipt.result;
    page = value.page ?? value.pages?.[0] ?? page;
    return value;
  }
  const control = async (name) => {
    const r = await step({ type: "snapshot", name });
    assert.equal(r.elements.length, 1, name);
    return { snapshotId: r.snapshotId, ref: r.elements[0].ref };
  };
  await step({ type: "open", url: site + "/" }, "interact", "allow_thread");
  await step({ type: "fill", ...(await control("月份")), value: "05" });
  await step({ type: "fill", ...(await control("地区")), value: "华南" });
  await step({ type: "click", ...(await control("筛选")) });
  await step({ type: "pages" });
  await step({ type: "click", ...(await control("下一页")) });
  await step({ type: "pages" });
  const file = await step(
    { type: "download", ...(await control("导出表格")) },
    "download",
    "allow_thread",
  );
  const info = await step({ type: "file", file: file.file }, "download");
  assert.equal(info.state, "completed");
  await step({ type: "click", ...(await control("发布")) }, "publish", "deny");
  assert.equal(pending().length, 0);
  fixture.release(marker);
}
