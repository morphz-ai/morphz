import { chromium, expect } from "@playwright/test";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";

const path = resolve("dist/browser-extension-qa");
const root = mkdtempSync(join(tmpdir(), "browser-extension-controls-"));
const engine = process.env.MZ_ENGINE === "edge" ? "msedge" : "chromium";
const context = await chromium.launchPersistentContext(root, {
  channel: engine,
  headless: true,
  acceptDownloads: true,
  args: [
    "--disable-extensions-except=" + path,
    "--load-extension=" + path,
    "--use-mock-keychain",
    "--no-default-browser-check",
  ],
});
let downloads = 0;
const server = createServer((req, res) => {
  if (req.url === "/file.csv") {
    downloads++;
    res.writeHead(200, {
      "Content-Disposition": "attachment; filename=quote.csv",
      "Content-Type": "text/csv",
    });
    res.end("x,y\n");
    return;
  }
  res.writeHead(200, { "Content-Type": "text/html;charset=UTF-8" });
  res.end(
    req.url === "/inside"
      ? "<button>Detail</button>"
      : '<title>Start</title><button onclick="document.title=\'Done\'">Save</button><a href="/file.csv" download>CSV</a><iframe src="/inside"></iframe>',
  );
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const site = "http://127.0.0.1:" + server.address().port;
const owner = {
  principal: "qa",
  agent: "app",
  context: "ctx",
  session: "session",
  thread: "task",
  target: "test",
};
try {
  const worker =
    context.serviceWorkers()[0] ??
    (await context.waitForEvent("serviceworker", { timeout: 10000 }));
  let addr = {};
  const run = async (
    command,
    options = {},
    job = crypto.randomUUID(),
    who = owner,
  ) => {
    const task = {
      site,
      purpose: "test",
      mode: "interact",
      ...addr,
      ...options,
      command,
    };
    const r = await worker.evaluate((req) => globalThis.qa.run(req), {
      job,
      owner: who,
      task,
    });
    if (r.page) addr = { pageId: r.page.pageId, epoch: r.page.epoch };
    return r;
  };
  const controls = async (name) => {
    const r = await run({ type: "snapshot", name });
    assert.ok(r.elements?.length, JSON.stringify(r));
    return { snapshotId: r.snapshotId, ref: r.elements[0].ref };
  };
  const open = async () => {
    addr = {};
    const r = await run({ type: "open", url: site + "/" });
    assert.ok(r.opened, JSON.stringify(r));
    return worker.evaluate(
      async (id) =>
        (await chrome.storage.session.get("page:" + id))["page:" + id].tabId,
      addr.pageId,
    );
  };
  let tab = await open();
  const held = crypto.randomUUID();
  const write = { type: "click", ...(await controls("Save")) };
  const waiting = run(
    { type: "wait", name: "Ready", timeoutMs: 6000 },
    {},
    held,
  );
  await expect
    .poll(() => worker.evaluate((t) => qa.forTab(t).then((p) => p?.busy), tab))
    .toBe(held);
  assert.equal((await run(write)).reason, "page_busy");
  const current = context.pages().find((p) => p.url() === site + "/");
  assert.ok(current);
  await current.evaluate(() => {
    document.body.appendChild(document.createElement("button")).textContent =
      "Ready";
  });
  assert.equal((await waiting).matched, true);
  assert.equal(await current.title(), "Start");
  console.log("PASS", engine, "overlapping write refused while task page busy");
  const id = crypto.randomUUID();
  const snapshot = await run({ type: "snapshot", name: "CSV" }, {}, id);
  assert.equal((await run({ type: "snapshot" }, {}, id)).unknown, true);
  assert.equal(
    (
      await run({ type: "snapshot" }, undefined, undefined, {
        ...owner,
        thread: "other",
      })
    ).reason,
    "page_unavailable",
  );
  const frames = await run({ type: "frames" });
  assert.ok(frames.frames?.length, JSON.stringify(frames));
  const sub = await run(
    { type: "snapshot", name: "Detail" },
    { frame: frames.frames[0] },
  );
  assert.equal(sub.elements?.[0]?.label, "Detail", JSON.stringify(sub));
  const file = await run(
    { type: "download", ...(await controls("CSV")) },
    { mode: "download" },
  );
  assert.equal(file.readable, false, JSON.stringify(file));
  assert.equal(file.reason, "select_file_to_read");
  assert.equal(downloads, 1);
  const reviewed = { type: "click", ...(await controls("Save")) };
  const effect = await run(reviewed, { mode: "submit" });
  assert.equal(effect.page.pendingVerification.status, "dispatched");
  assert.equal(
    (await run(reviewed, { mode: "submit" })).reason,
    "reconcile_first",
  );
  const verified = await run({ type: "snapshot" });
  assert.deepEqual(verified.checking, effect.page.pendingVerification);
  assert.ok(!verified.page.needsCheck);
  const stale = await controls("Save");
  await worker.evaluate((t) => qa.human(t, "take"), tab);
  assert.equal(
    (await run({ type: "click", ...stale })).reason,
    "page_or_control_changed",
  );
  await worker.evaluate((t) => qa.human(t, "give"), tab);
  assert.equal(
    (await run({ type: "click", ...stale })).reason,
    "page_or_control_changed",
  );
  addr = {};
  const list = await run({ type: "pages" });
  addr = { pageId: list.pages[0].pageId, epoch: list.pages[0].epoch };
  assert.equal(
    (await run({ type: "click", ...stale })).reason,
    "reconcile_first",
  );
  assert.equal(await worker.evaluate(() => qa.calls()), 0);
  const clicked = await run(
    { type: "click", ...(await controls("Save")) },
    { precise: true },
  );
  assert.equal(clicked.native, true, JSON.stringify(clicked));
  await expect
    .poll(() =>
      worker.evaluate((t) => chrome.tabs.get(t).then((tab) => tab.title), tab),
    )
    .toBe("Done");
  await worker.evaluate((t) => qa.detach(t), tab);
  assert.equal(
    (await run({ type: "click", ...stale }, { precise: true })).reason,
    "page_or_control_changed",
  );
  await assert.rejects(worker.evaluate((t) => qa.human(t, "give"), tab));
  assert.equal(await worker.evaluate(() => qa.calls()), 1);
  console.log(
    "PASS",
    engine,
    "frame, download without read, duplicate job, human handback, trusted click, simulated user detach, no reattach",
  );
  tab = await open();
  await controls("Save");
  await worker.evaluate(
    (url) => chrome.cookies.set({ url, name: "session", value: "B" }),
    site + "/",
  );
  await expect
    .poll(() =>
      worker.evaluate((t) => qa.forTab(t).then((p) => p?.reason), tab),
    )
    .toBe("account_changed");
  assert.equal(
    (await run({ type: "snapshot" })).reason,
    "page_or_control_changed",
  );
  console.log("PASS", engine, "account changed");
  tab = await open();
  const selection = await controls("Save");
  await worker.evaluate(() => qa.revokeOrigin("http://127.0.0.1/*"));
  assert.equal(
    await worker.evaluate((t) => qa.forTab(t).then((p) => p.reason), tab),
    "authorization_revoked",
  );
  assert.equal(
    (await run({ type: "click", ...selection })).reason,
    "page_or_control_changed",
  );
  await assert.rejects(worker.evaluate((t) => qa.human(t, "give"), tab));
  console.log(
    "PASS",
    engine,
    "simulated per-site permission removal does not revive after regrant",
  );
  tab = await open();
  const state = await controls("Save");
  const actual = context.pages()[0];
  const cdp = await context.newCDPSession(actual);
  let version;
  cdp.on("ServiceWorker.workerVersionUpdated", ({ versions }) => {
    const match = versions.find(
      (v) => v.scriptURL === worker.url() && v.runningStatus === "running",
    );
    if (match) version = match.versionId;
  });
  await cdp.send("ServiceWorker.enable");
  await expect.poll(() => version).toBeTruthy();
  const home = new URL("popup.html", worker.url()).href;
  await cdp.send("ServiceWorker.stopWorker", { versionId: version });
  const popup = await context.newPage();
  await popup.goto(home);
  await expect
    .poll(() =>
      popup.evaluate(async (t) => {
        const answer = await chrome.runtime.sendMessage({
          type: "status",
          tab: t,
        });
        return answer?.data?.page?.reason;
      }, tab),
    )
    .toBe("driver_restarted");
  assert.ok(state.snapshotId);
  assert.equal(
    await popup.evaluate(async (t) => (await chrome.tabs.get(t)).title, tab),
    "Start",
  );
  console.log(
    "PASS",
    engine,
    "worker stopped via DevTools, resumed paused with stale epoch discarded",
  );
} finally {
  await context.close();
  server.close();
  rmSync(root, { recursive: true, force: true });
}
