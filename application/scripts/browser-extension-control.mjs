import { chromium, expect } from "@playwright/test";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
import { checkPopupPermissions } from "./browser-extension-access.mjs";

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
  if (req.url === "/reauth") {
    res.writeHead(200, { "Content-Type": "text/html" });
    return res.end(
      '<div hidden><input type=password></div><input autocomplete="section-auth one-time-code" value="test-private-otp"><button onclick="document.body.innerHTML=\'<button>Orders</button>\'">Login</button>',
    );
  }
  if (req.url === "/slow-image") {
    res.writeHead(200, { "Content-Type": "image/png" });
    res.flushHeaders();
    return; // The tab intentionally closes while this resource is still pending.
  }
  if (req.url === "/interactive") {
    res.writeHead(200, { "Content-Type": "text/html;charset=UTF-8" });
    res.end('<button>Available</button><img src="/slow-image">');
    return;
  }
  if (req.url === "/late") {
    res.writeHead(200, { "Content-Type": "text/html;charset=UTF-8" });
    setTimeout(
      () => res.end("<title>Late</title><button>Confirm</button>"),
      250,
    );
    return;
  }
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
  // Simulate a completed about:blank while the real navigation is pending.
  // All navigation events, script injection and subsequent snapshots are real.
  const late = await worker.evaluate(
    async (request) => {
      const get = chrome.tabs.get;
      chrome.tabs.get = async (id) => {
        const info = await get.call(chrome.tabs, id);
        return info.url && info.url !== "about:blank"
          ? info
          : { ...info, url: "about:blank", status: "complete" };
      };
      try {
        return await qa.run(request);
      } finally {
        chrome.tabs.get = get;
      }
    },
    {
      job: crypto.randomUUID(),
      owner,
      task: {
        site,
        purpose: "test",
        mode: "interact",
        command: { type: "open", url: site + "/late" },
      },
    },
  );
  assert.ok(late.opened, JSON.stringify(late));
  addr = { pageId: late.page.pageId, epoch: late.page.epoch };
  await controls("Confirm");
  const fragment = await run({ type: "navigate", url: site + "/late#part" });
  assert.equal(
    fragment.page?.url,
    site + "/late#part",
    JSON.stringify(fragment),
  );
  assert.notEqual(fragment.page.epoch, late.page.epoch);
  await controls("Confirm");
  const moved = await run({ type: "navigate", url: site + "/inside" });
  assert.equal(moved.page?.url, site + "/inside", JSON.stringify(moved));
  await controls("Detail");
  const usable = await run({ type: "navigate", url: site + "/interactive" });
  assert.equal(usable.page?.loading, true, JSON.stringify(usable));
  await controls("Available");
  assert.equal((await run({ type: "close" })).closed, true);
  console.log(
    "PASS",
    engine,
    "waited for new document, fragment and full navigation",
  );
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
  await checkPopupPermissions({
    context,
    worker,
    owner,
    site,
    engine,
    tab,
    download: { type: "download", ...(await controls("CSV")) },
    addr,
  });
  assert.equal(downloads, 0, "permission request cannot trigger a download");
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
  const renew = async (value, seconds) =>
    worker.evaluate(
      ({ url, value, seconds }) =>
        chrome.cookies.set({
          url,
          name: "session",
          value,
          expirationDate: Math.floor(Date.now() / 1000) + seconds,
        }),
      { url: site + "/", value, seconds },
    );
  await renew("A", 120);
  tab = await open();
  await controls("Save");
  const prior = addr.epoch;
  await renew("A", 200);
  await controls("Save");
  assert.equal(addr.epoch, prior, "same account renewal kept control");
  await renew("B", 200);
  await expect
    .poll(() =>
      worker.evaluate((t) => qa.forTab(t).then((p) => p?.reason), tab),
    )
    .toBe("account_changed");
  assert.equal(
    (await run({ type: "snapshot" })).reason,
    "page_or_control_changed",
  );
  console.log(
    "PASS",
    engine,
    "same cookie renewed, changed account pauses control",
  );
  const oldTab = tab;
  addr = {};
  const opened = await run({ type: "open", url: site + "/reauth" });
  assert.ok(opened.opened, JSON.stringify(opened));
  const readLogin = () =>
    worker.evaluate(async (id) => {
      const p = (await chrome.storage.session.get("page:" + id))["page:" + id];
      return {
        tab: p.tabId,
        epoch: p.epoch,
        reason: p.reason,
        needsCheck: p.needsCheck,
      };
    }, addr.pageId);
  const prompt = await run({ type: "snapshot" });
  assert.equal(prompt.reason, "login_required");
  assert.ok(!JSON.stringify(prompt).includes("test-private-otp"));
  const give = (p) =>
    worker.evaluate(({ tab, epoch }) => qa.human(tab, "give", epoch), p);
  const before = await readLogin();
  await assert.rejects(give(before));
  const form = context.pages().find((p) => p.url() === site + "/reauth");
  await form.getByText("Login", { exact: true }).click();
  await renew("C", 200);
  await expect
    .poll(async () => (await readLogin()).epoch)
    .not.toBe(before.epoch);
  await assert.rejects(give(before));
  const ready = await readLogin();
  assert.equal(ready.reason, "login_required");
  await give(ready);
  const resumed = await readLogin();
  assert.ok(resumed.needsCheck);
  addr.epoch = resumed.epoch;
  await controls("Orders");
  await assert.rejects(worker.evaluate((t) => qa.human(t, "give"), oldTab));
  console.log(
    "PASS",
    engine,
    "login: OTP paused, fresh confirmation scoped to one page",
  );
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
