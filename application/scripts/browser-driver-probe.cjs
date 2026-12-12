// Standalone compatibility test, never loaded by Desktop. See browser_and_computer_use.md.
const { app, BrowserWindow, WebContentsView } = require("electron");
const assert = require("node:assert/strict");
const { createRequire } = require("node:module");
const { pathToFileURL } = require("node:url");
const { join } = require("node:path");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");

const profile = mkdtempSync(join(tmpdir(), "morphz-browser-probe-"));
app.setPath("userData", profile);
app.setPath("sessionData", profile);
app.dock?.hide();
const timeout = setTimeout(() => app.exit(2), 30_000);
app.once("will-quit", () => {
  clearTimeout(timeout);
  rmSync(profile, { recursive: true, force: true });
});

// Bridge just one Electron guest. No remote debugging port, browser target,
// production profile, arbitrary IPC or access to the Electron shell.
function oneGuest(guest) {
  const wire = guest.debugger;
  const subscriptions = new Map();
  const verify = ({ tabId }) => assert.equal(tabId, guest.id);
  return {
    async attach(source, version) {
      verify(source);
      wire.attach(version);
    },
    async detach(source) {
      verify(source);
      if (wire.isAttached()) wire.detach();
    },
    sendCommand(source, method, params) {
      verify(source);
      return wire.sendCommand(method, params, source.sessionId);
    },
    onEvent: {
      addListener(fn) {
        const onEvent = (_, method, params, sessionId) =>
          fn(
            { tabId: guest.id, sessionId: sessionId || undefined },
            method,
            params,
          );
        subscriptions.set(fn, onEvent);
        wire.on("message", onEvent);
      },
      removeListener(fn) {
        wire.off("message", subscriptions.get(fn));
        subscriptions.delete(fn);
      },
    },
  };
}

async function probe() {
  const deps = createRequire(join(process.argv[2], "package.json"));
  const { connect, ExtensionTransport } = await import(
    pathToFileURL(deps.resolve("puppeteer-core")).href
  );
  const host = new BrowserWindow({ show: false });
  const view = new WebContentsView({
    webPreferences: {
      offscreen: true,
      backgroundThrottling: false,
      sandbox: true,
      nodeIntegration: false,
      contextIsolation: true,
    },
  });
  view.setBounds({ x: 0, y: 0, width: 640, height: 480 });
  host.contentView.addChildView(view);
  const guest = view.webContents;
  guest.on("paint", () => {});
  const url = (html) =>
    "data:text/html;charset=utf-8," + encodeURIComponent(html);
  await host.loadURL(url("<title>Shell</title><input value=untouched>"));
  await guest.loadURL(
    url(
      '<title>Guest</title><input id="a"><button disabled>确认</button><output></output>' +
        '<iframe srcdoc="<input>"></iframe><script>const b=document.querySelector("button");' +
        "a.oninput=()=>setTimeout(()=>b.disabled=false,120);" +
        'b.onclick=()=>document.querySelector("output").textContent=a.value;</script>',
    ),
  );
  globalThis.chrome = { debugger: oneGuest(guest) };
  async function open() {
    const client = await connect({
      transport: await ExtensionTransport.connectTab(guest.id),
      defaultViewport: null,
      protocolTimeout: 5000,
    });
    const pages = await client.pages();
    assert.equal(pages.length, 1);
    const [page] = pages;
    assert.equal(await page.title(), "Guest");
    page.setDefaultTimeout(5000);
    return { client, page };
  }
  const { client, page } = await open();
  await page.locator("#a").fill("中文输入");
  await page.locator("button").click();
  assert.equal(await page.$eval("output", (el) => el.textContent), "中文输入");
  const frame = page.frames().find((f) => f.parentFrame());
  assert.ok(frame);
  await frame.locator("input").fill("内嵌内容");
  assert.equal(await frame.$eval("input", (el) => el.value), "内嵌内容");
  await client.disconnect();
  assert.equal(guest.debugger.isAttached(), false);
  const next = await open();
  assert.equal(await next.page.$eval("#a", (el) => el.value), "中文输入");
  await next.client.disconnect();
  assert.equal(
    await host.webContents.executeJavaScript(
      'document.querySelector("input").value',
    ),
    "untouched",
  );
  console.log(
    JSON.stringify({
      electron: process.versions.electron,
      puppeteer: deps("puppeteer-core/package.json").version,
      guestOnly: true,
      input: true,
      delayedClick: true,
      frame: true,
      reattach: true,
    }),
  );
  guest.close();
  host.destroy();
}

app
  .whenReady()
  .then(probe)
  .then(
    () => app.quit(),
    (error) => {
      console.error(error);
      app.exit(1);
    },
  );
