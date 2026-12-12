const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");

// Real Electron downloads in the loopback fixture. Force the Cookie event
// order around the one-shot done event without changing any other page.
async function checkDownloadLifecycle({ manager, owner, task, profile }) {
  const [cookie] = await profile.cookies.get({
    url: task.site,
    name: "session",
  });
  assert.ok(cookie?.httpOnly);
  const actor = { ...owner, threadId: "download-receipts" };
  const open = async () => {
    const { page } = await manager.perform(actor, {
      ...task,
      command: { type: "open", url: task.site + "/next" },
    });
    return manager.pages.get(page.pageId);
  };
  const run = (page, command, mode = "interact") =>
    manager.perform(actor, {
      ...task,
      mode,
      pageId: page.pageId,
      epoch: page.epoch,
      command,
    });
  async function attempt(page, scenario) {
    const { snapshotId, elements } = await run(page, {
      type: "snapshot",
      name: "导出表格",
    });
    let file, done;
    const align = (_, item, web) => {
      assert.equal(web, page.web);
      file = page.export.info.file;
      item.prependOnceListener("done", (_event, state) => {
        done = state;
        page.cookieChanged(null, cookie, "overwrite", true);
        assert.equal(page.account.pending(page.hostname), true);
        setImmediate(() => {
          if (scenario === "revoke") page.pause("authorization_revoked");
          if (scenario === "close") page.close();
          if (page.disposed) return;
          const value = scenario === "switch" ? "test-two" : cookie.value;
          page.cookieChanged(null, { ...cookie, value }, "explicit", false);
        });
      });
      if (scenario === "cancel") item.cancel();
    };
    profile.once("will-download", align);
    try {
      const result = await run(
        page,
        { type: "download", snapshotId, ref: elements[0].ref },
        "download",
      );
      assert.equal(done, scenario === "cancel" ? "cancelled" : "completed");
      assert.equal(page.export, undefined, scenario);
      if (["switch", "revoke", "close"].includes(scenario)) {
        assert.equal(result.unknown, true);
        assert.equal(result.file, undefined);
        assert.throws(() => manager.files.get(page, file), /无此任务文件/);
      } else {
        assert.equal(result.file, file);
        assert.equal(result.state, done);
        const receipt = await run(page, { type: "file", file }, "download");
        assert.equal(receipt.state, done);
        if (scenario === "cancel") assert.equal(receipt.path, undefined);
        else
          assert.equal(
            readFileSync(receipt.path, "utf8"),
            "month,amount\nMay,101\n",
          );
      }
      return file;
    } finally {
      profile.removeListener("will-download", align);
    }
  }
  const page = await open();
  const first = await attempt(page, "renew");
  await attempt(page, "cancel");
  assert.notEqual(await attempt(page, "renew"), first);
  assert.equal((await run(page, { type: "close" })).closed, true);
  for (const scenario of ["revoke", "switch", "close"]) {
    const tab = await open();
    await attempt(tab, scenario);
    if (!tab.disposed) {
      assert.equal(tab.status, "human");
      tab.close();
    }
  }
  console.log(
    "PASS embedded download: renewal, cancellation, next export, revocation, account change and close",
  );
}
module.exports = { checkDownloadLifecycle };
