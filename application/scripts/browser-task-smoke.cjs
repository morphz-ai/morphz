// Real macOS/Electron WebContents on a new temporary profile, loopback only.
const { app, BrowserWindow } = require("electron");
const { BrowserTasks } = require("../apps/desktop/browser-tasks.cjs");
const { checkDownloadLifecycle } = require("./browser-download-smoke.cjs");
const { profileFor } = require("../apps/desktop/browser-profile.cjs");
const { mkdtempSync, rmSync, readFileSync } = require("node:fs");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const { once } = require("node:events");
const { randomUUID } = require("node:crypto");
const { createServer } = require("node:http");
const assert = require("node:assert/strict");
const root = mkdtempSync(join(tmpdir(), "morphz-tasks-"));
app.setPath("userData", root);
app.setPath("sessionData", root);
app.commandLine.appendSwitch("use-mock-keychain");
app.dock?.hide();
app.on("window-all-closed", () => {});
const actions = [];
let published = 0,
  auto = 0,
  downloaded = 0;
const together = new Set();
const server = createServer((req, res) => {
  if (req.url === "/reauth")
    return res
      .writeHead(200, { "Content-Type": "text/html" })
      .end(
        '<div hidden><input type=password></div><input autocomplete="section-auth one-time-code" value="test-private-otp">',
      );
  if (!req.headers.cookie?.includes("session=test-one"))
    return res.writeHead(403).end("need login");
  if (req.url.startsWith("/parallel/")) {
    together.add(res);
    if (together.size === 3)
      for (const r of together)
        r.end('<title>Parallel</title><input aria-label="sku">');
    return;
  }
  if (req.url === "/file") {
    downloaded++;
    return res
      .writeHead(200, {
        "Content-Disposition": 'attachment; filename="table.csv"',
        "Content-Type": "text/csv",
      })
      .end("month,amount\nMay,101\n");
  }
  if (req.url === "/save") {
    auto++;
    return res.end("ok");
  }
  if (req.url === "/publish") {
    published++;
    return res.end("published");
  }
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  if (req.url === "/options")
    return res.end(
      '<input type="checkbox" aria-label="保留修改"><a href="/next">下一页</a>',
    );
  res.end(
    req.url === "/next"
      ? '<title>明细</title><button id="load" onclick="setTimeout(()=>this.textContent=\'列表就绪\',140)">载入列表</button><a href="/file" download>导出表格</a><input aria-label="上传表格" type=file onchange="document.title=this.files[0].name"><form method="post" action="/publish"><button>发布</button></form><a href="/terms" target="_blank">新标签</a>'
      : '<title>订单</title><label>月份<select id="month" onchange="fetch(\'/save\',{method:\'POST\',body:this.value})"><option value="04">April</option><option value="05">May</option></select></label><input aria-label="筛选" type=search><a href="/next">下一页</a>' +
          Array.from(
            { length: 175 },
            (_, i) =>
              '<button onclick="document.title=this.textContent">编号 ' +
              (i + 1) +
              "</button>",
          ).join(""),
  );
});
const boot = { centerId: "fixture", principalId: "fixture", csrfToken: "test" };
const owner = {
  principalId: boot.principalId,
  sessionId: "x",
  threadId: "demo",
};
const manager = new BrowserTasks(async () => boot, "morphz://app");
const run = async () => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const site = "http://127.0.0.1:" + server.address().port;
  const { profile } = profileFor(boot, "morphz://app");
  const session = async (value, expirationDate) => {
    const { promise, resolve } = Promise.withResolvers();
    const inserted = (_, cookie, _cause, removed) => {
      if (!removed && cookie.name === "session" && cookie.value === value)
        resolve();
    };
    profile.cookies.on("changed", inserted);
    try {
      await profile.cookies.set({
        url: site,
        name: "session",
        value,
        httpOnly: true,
        ...(expirationDate ? { expirationDate } : {}),
      });
      await promise;
    } finally {
      profile.cookies.removeListener("changed", inserted);
    }
  };
  await session("test-one");
  const task = { site, mode: "interact", purpose: "导出五月订单" };
  let page;
  const go = async (command, mode = "interact", actor = owner) => {
    const t = { ...task, mode, command };
    if (!["pages", "open"].includes(command.type))
      Object.assign(t, { pageId: page.pageId, epoch: page.epoch });
    const result = await manager.perform(actor, t, randomUUID());
    if (result.page) page = result.page;
    actions.push(command.type);
    if (result.unknown || result.rejected)
      console.log(command.type, result.reason, result.page?.reason);
    return result;
  };
  const get = async (name, role) => {
    const r = await go({ type: "snapshot", name, role });
    assert.equal(
      r.elements?.length,
      1,
      JSON.stringify({ name, r }).slice(0, 380),
    );
    return { snapshotId: r.snapshotId, ref: r.elements[0].ref };
  };
  const check = (out) =>
    assert.ok(!out.rejected && !out.unknown, JSON.stringify(out).slice(0, 450));
  const shell = new BrowserWindow({
    show: false,
    webPreferences: { sandbox: true },
  });
  await shell.loadURL("data:text/html,<title>user view</title>");
  try {
    const { access } = profileFor(boot, site);
    assert.equal(access.enabled, true);
    access.set(false);
    assert.equal((await go({ type: "open", url: site + "/" })).reason, "browser_disabled");
    access.set(true);
    check(await go({ type: "open", url: site + "/" }));
    const first = page.pageId;
    const renewed = page.epoch;
    await session("test-one", Date.now() / 1000 + 3600);
    const firstTab = manager.pages.get(first);
    await firstTab.account.settled(firstTab.hostname);
    assert.equal(firstTab.status, "agent");
    assert.equal(firstTab.epoch, renewed);
    console.log(
      "PASS embedded browser: renewal retains account and page epoch",
    );
    assert.equal(
      (await go({ type: "pages" }, "interact", { ...owner, threadId: "other" }))
        .pages.length,
      0,
    );
    assert.equal(
      (
        await go({ type: "snapshot" }, "interact", {
          ...owner,
          threadId: "other",
        })
      ).rejected,
      true,
    );
    const nav = await go({ type: "snapshot", role: "button", limit: 75 });
    const mid = await go({ type: "snapshot", cursor: nav.nextCursor });
    const end = await go({ type: "snapshot", cursor: mid.nextCursor });
    assert.equal(end.elements[0].label, "编号 151");
    check(await go({ type: "click", snapshotId: end.snapshotId, ref: "e0" }));
    assert.equal((await go({ type: "snapshot" })).title, "编号 151");
    check(await go({ type: "fill", ...(await get("月份")), value: "May" }));
    assert.equal(
      await firstTab.web.executeJavaScript(
        'document.querySelector("select").value',
      ),
      "05",
    );
    await shell.loadURL("data:text/html,<title>Other application</title>");
    check(await go({ type: "fill", ...(await get("筛选")), value: "华南" }));
    assert.equal(auto, 1);
    const old = page.epoch;
    const clicked = await go({ type: "click", ...(await get("下一页")) });
    const web = manager.pages.get(first).web;
    await new Promise((resolve) => setImmediate(resolve));
    if (web.isLoadingMainFrame()) await once(web, "did-stop-loading");
    page = (await go({ type: "pages" })).pages[0];
    assert.notEqual(page.epoch, old);
    assert.equal(page.url, site + "/next");
    if (clicked.unknown) check(await go({ type: "snapshot" }));
    check(await go({ type: "click", ...(await get("载入列表")) }));
    const waited = await go({
      type: "wait",
      name: "列表就绪",
      timeoutMs: 2000,
    });
    assert.equal(waited.matched, true);
    const file = await go(
      { type: "download", ...(await get("导出表格")) },
      "download",
    );
    assert.equal(file.state, "completed");
    assert.equal(downloaded, 1);
    const local = manager.files.get(manager.pages.get(first), file.file);
    assert.equal(readFileSync(local.path, "utf8"), "month,amount\nMay,101\n");
    check(
      await go(
        { type: "upload", ...(await get("上传表格")), file: file.file },
        "upload",
      ),
    );
    assert.equal((await go({ type: "snapshot" })).title, "table.csv");
    const beforeLogin = await get("上传表格");
    await web.executeJavaScript(
      'document.body.insertAdjacentHTML("beforeend",\'<input id="reauth" type="password">\')',
    );
    const gated = await go(
      { type: "upload", ...beforeLogin, file: file.file },
      "upload",
    );
    assert.equal(gated.reason, "login_required");
    await web.executeJavaScript('document.getElementById("reauth").remove()');
    assert.equal(await firstTab.confirmLogin(firstTab.epoch), true);
    page = firstTab.state();
    const commit = await go({ type: "click", ...(await get("发布")) });
    assert.equal(commit.reason, "submit_requires_authorization");
    assert.equal(published, 0);
    const reviewed = { type: "click", ...(await get("列表就绪")) };
    const effect = await go(reviewed, "submit");
    assert.equal(effect.page.pendingVerification.status, "dispatched");
    assert.equal((await go(reviewed, "submit")).reason, "reconcile_first");
    const verified = await go({ type: "snapshot" });
    assert.deepEqual(verified.checking, effect.page.pendingVerification);
    assert.ok(!verified.page.needsCheck);
    check(await go({ type: "click", ...(await get("新标签")) }));
    const tabs = await go({ type: "pages", limit: 1 });
    assert.ok(tabs.nextCursor);
    const next = await go({ type: "pages", cursor: tabs.nextCursor });
    assert.equal(next.pages[0].parent, first);
    assert.equal(shell.webContents.getTitle(), "Other application");
    assert.equal(manager.pages.get(first).window.isVisible(), false);
    const doc = manager.pages.get(first);
    const before = page.epoch;
    assert.equal(doc.human("take"), true);
    assert.equal((await go({ type: "snapshot" })).rejected, true);
    const taken = (await go({ type: "pages" })).pages[0];
    assert.equal(taken.url, undefined);
    assert.equal(taken.title, undefined);
    assert.equal(doc.human("hide"), true);
    assert.equal(doc.human("return"), true);
    assert.notEqual(doc.epoch, before);
    page = (await go({ type: "pages" })).pages[0];
    assert.equal(page.needsCheck, true);
    assert.equal(
      (await go({ type: "snapshot", cursor: randomUUID() })).reason,
      "reconcile_first",
    );
    check(await go({ type: "snapshot" }));
    assert.equal(page.needsCheck, false);
    const openChild = manager.pages.get(next.pages[0].pageId);
    await openChild.settle();
    page = openChild.state();
    check(await go({ type: "snapshot" }));
    openChild.web.debugger.detach();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(openChild.status, "human");
    assert.equal((await go({ type: "snapshot" })).rejected, true);
    assert.equal(openChild.web.debugger.isAttached(), false);
    // Do not release any document until all three navigations overlap.
    const parallel = await Promise.all(
      [0, 1, 2].map(async (index) => {
        const actor = { ...owner, threadId: "independent-" + index };
        let current;
        const call = async (command) => {
          const receipt = await manager.perform(
            actor,
            { ...task, command, ...current },
            randomUUID(),
          );
          if (receipt.page)
            current = {
              pageId: receipt.page.pageId,
              epoch: receipt.page.epoch,
            };
          return receipt;
        };
        check(await call({ type: "open", url: site + "/parallel/" + index }));
        const snap = await call({ type: "snapshot", name: "sku" });
        check(snap);
        return {
          call,
          tab: manager.pages.get(current.pageId),
          fill: {
            type: "fill",
            snapshotId: snap.snapshotId,
            ref: snap.elements[0].ref,
            value: "sku-" + index,
          },
        };
      }),
    );
    assert.equal(together.size, 3);
    // Keep a real observation open. A second operation on this tab must
    // never end up typing on whichever of the other two pages has focus.
    const held = parallel[0];
    const waiting = held.call({ type: "wait", name: "Ready", timeoutMs: 6000 });
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(held.tab.busy);
    const overlap = await Promise.all(
      parallel.map(({ call, fill }, i) =>
        call({ ...fill, value: "busy-" + i }),
      ),
    );
    assert.equal(overlap[0].reason, "page_busy");
    check(overlap[1]);
    check(overlap[2]);
    assert.ok(held.tab.busy);
    const values = () =>
      Promise.all(
        parallel.map(({ tab }) =>
          tab.web.executeJavaScript("document.querySelector('input').value"),
        ),
      );
    assert.deepEqual(await values(), ["", "busy-1", "busy-2"]);
    await held.tab.web.executeJavaScript(
      "document.body.appendChild(document.createElement('button')).textContent='Ready'",
    );
    assert.equal((await waiting).matched, true);
    await Promise.all(
      parallel.map(async ({ call, fill }) => {
        const fresh = await call({ type: "snapshot", name: "sku" });
        check(fresh);
        fill.snapshotId = fresh.snapshotId;
        fill.ref = fresh.elements[0].ref;
      }),
    );
    parallel[0].tab.pause("human");
    const writes = await Promise.all(
      parallel.map(({ call, fill }) => call(fill)),
    );
    assert.ok(writes[0].rejected);
    check(writes[1]);
    check(writes[2]);
    assert.deepEqual(await values(), ["", "sku-1", "sku-2"]);
    console.log(
      "PASS embedded browser: same-tab write refused, two other tabs progress, pause isolated",
    );
    // A mouse edit during manual takeover must survive handback and stop.
    const options = await manager.perform(owner, {
      ...task,
      command: { type: "open", url: site + "/options" },
    });
    const option = manager.pages.get(options.page.pageId);
    assert.equal(option.dirty, false);
    option.web.debugger.attach("1.3");
    const point = await option.web.executeJavaScript(
      '(()=>{const r=document.querySelector("input").getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()',
    );
    option.pause("human_input");
    const edited = once(option.web.ipc, "browser:task-edited");
    for (const type of ["mousePressed", "mouseReleased"])
      await option.web.debugger.sendCommand("Input.dispatchMouseEvent", {
        ...point,
        type,
        button: "left",
        clickCount: 1,
      });
    await edited;
    assert.equal(option.human("return"), true);
    assert.equal(option.dirty, true);
    assert.equal(option.human("stop"), true);
    assert.equal(option.window.isDestroyed(), false);
    assert.equal(
      await option.web.executeJavaScript(
        'document.querySelector("input").checked',
      ),
      true,
    );
    option.window.close();
    const clean = await manager.perform(owner, {
      ...task,
      command: { type: "open", url: site + "/options" },
    });
    const cleanTab = manager.pages.get(clean.page.pageId);
    cleanTab.pause("human_input");
    const arrived = once(cleanTab.web, "did-finish-load");
    await cleanTab.web.executeJavaScript('document.querySelector("a").click()');
    await arrived;
    assert.equal(cleanTab.dirty, false);
    assert.equal(cleanTab.human("stop"), true);
    assert.equal(cleanTab.window.isDestroyed(), true);
    console.log(
      "PASS embedded browser: mouse edit retained and ordinary navigation remains closable",
    );
    await checkDownloadLifecycle({ manager, owner, task, profile });
    page = doc.state();
    await session("test-two");
    assert.equal(manager.pages.get(first).status, "human");
    assert.equal(firstTab.human("return"), false);
    assert.equal(firstTab.state().title, undefined);
    assert.ok((await go({ type: "snapshot" })).rejected);
    check(await go({ type: "open", url: site + "/reauth" }));
    const loginTab = manager.pages.get(page.pageId);
    const prompt = await go({ type: "snapshot" });
    assert.equal(prompt.reason, "login_required");
    assert.ok(!JSON.stringify(prompt).includes("test-private-otp"));
    const oldEpoch = loginTab.epoch;
    assert.equal(loginTab.human("return"), false);
    assert.equal(await loginTab.confirmLogin(oldEpoch), false);
    await loginTab.web.executeJavaScript(
      'document.body.innerHTML="<button>Orders</button>"',
    );
    await session("test-three");
    assert.equal(loginTab.reason, "login_required");
    assert.equal(await loginTab.confirmLogin(oldEpoch), false);
    assert.equal(await loginTab.confirmLogin(loginTab.epoch), true);
    page = loginTab.state();
    assert.ok(page.needsCheck);
    await get("Orders", "button");
    assert.equal(firstTab.human("return"), false);
    console.log(
      "PASS embedded login: OTP paused, fresh confirmation scoped to one page",
    );
    assert.equal(published, 0);
    console.log(
      JSON.stringify({
        actions: actions.length,
        auto,
        published,
        downloaded,
        control151: true,
        changedAccount: "paused",
        background: true,
        tabs: 2,
      }),
    );
  } finally {
    shell.destroy();
  }
};
const timeout = setTimeout(() => {
  console.error("Browser QA timed out");
  app.exit(1);
}, 30000);
app
  .whenReady()
  .then(run)
  .then(
    () => 0,
    (e) => {
      console.error(e);
      return 1;
    },
  )
  .then((code) => {
    clearTimeout(timeout);
    manager.shutdown();
    server.close();
    app.exit(code);
  });
app.on("quit", () => {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {}
});
