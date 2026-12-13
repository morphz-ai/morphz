import { _electron, expect } from "@playwright/test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { WorkspaceStore } from "../packages/application/src/store.js";
import { openApplicationDomainsHost } from "../packages/application/src/application-domains-host.js";
import {
  BrowserBroker,
  platformBrowserPageAuthority,
} from "../packages/application/src/browser.js";
import { createAppServer } from "../apps/service/src/http.js";
import { assertNoLegacyBusinessTables } from "../tests/host-transport-invariant.js";
import { openSettings } from "../tests/settings-helpers.js";
import { localAccess } from "../packages/core/src/model.js";
import type { HostInvocation } from "../packages/application/src/agent-tools.js";

const directory = mkdtempSync(join(tmpdir(), "morphz-browser-test-"));
const port = Number(process.env.MORPHZ_APP_BROWSER_TEST_PORT ?? 65426);
assert.ok(Number.isInteger(port) && port >= 1024 && port <= 65535);
const centerURL = `http://127.0.0.1:${port}`;
const store = new WorkspaceStore(join(directory, "workspace.sqlite"));
const domains = await openApplicationDomainsHost(directory, store);
const broker = new BrowserBroker(store, platformBrowserPageAuthority(domains));
const center = createAppServer(store, {
  port,
  webRoot: resolve("dist/web"),
  browser: broker,
  bookmarkDomain: domains.browser,
  platformWork: domains.work,
  platformDocuments: domains.content,
  platformScripts: domains.content,
  platformReader: domains.reader,
  messageAttachments: domains.messageAttachments,
  images: domains.images,
  profiles: domains.profiles,
  workspaceChanges: domains.workspaceChanges,
  cognitiveApps: domains.cognitiveApps,
  uiPackages: domains.uiPackages,
  notifications: domains.notifications,
  platformTaskRuns: domains.taskRuns(),
});
let exchangeCalls = 0;
center.on("request", (request) => {
  if (request.url === "/api/browser/desktop/exchange") exchangeCalls++;
});
const site = createServer((_request, response) => {
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  response.end(`<!doctype html><title>合成网页</title>
    <style>body{background:repeating-linear-gradient(165deg,#222328 0 20px,#30323a 20px 22px);color:white} #below{position:fixed;bottom:0;left:0;right:0;height:64px}</style>
    <h1>浏览器验收页</h1><button onclick="this.textContent='已执行'">检查点击</button>
    <div id="below" onclick="this.dataset.hit=String(Number(this.dataset.hit||0)+1)"></div>`);
});
let app: Awaited<ReturnType<typeof _electron.launch>> | undefined;
try {
  await new Promise<void>((resolve, reject) => {
    site.once("error", reject);
    site.listen(0, "127.0.0.1", resolve);
  });
  await new Promise<void>((resolve, reject) => {
    center.once("error", reject);
    center.listen(port, "127.0.0.1", resolve);
  });
  const siteURL = `http://127.0.0.1:${(site.address() as { port: number }).port}/`;
  const env = {
    ...process.env,
    MORPHZ_APP_ENV_FILE: "",
    MORPHZ_APP_PROFILE: join(directory, "profile"),
  };
  delete env.ELECTRON_RUN_AS_NODE;
  app = await _electron.launch({
    args: ["apps/desktop/main.cjs", `--center=${centerURL}`],
    env,
  });
  const ui = await app.firstWindow();
  ui.setDefaultTimeout(20_000);
  const launch = ui.getByRole("button", { name: "打开浏览器", exact: true });
  await expect(launch).toBeVisible();
  const prefs = await openSettings(ui, "浏览器");
  const access = prefs.getByLabel("允许 Agent 使用内置浏览器");
  await expect(access).toBeChecked();
  await access.click();
  await expect(access).not.toBeChecked();
  await ui.keyboard.press("Escape");
  await expect(prefs).toBeHidden();
  await ui.reload();
  await openSettings(ui, "浏览器");
  await expect(access).toBeEnabled();
  await expect(access).not.toBeChecked();
  await access.click();
  await expect(access).toBeChecked();
  await ui.keyboard.press("Escape");
  await expect(prefs).toBeHidden();
  await launch.click();
  // A remote center with no local task driver must not advertise local control.
  await expect(
    ui.getByRole("button", { name: "任务页", exact: true }),
  ).toHaveCount(0);
  await ui.evaluate(() => {
    (window as any).__browserFrames = [];
    window.morphzDesktop!.browser.onState!((frame) =>
      (window as any).__browserFrames.push(frame),
    );
  });
  await ui.getByRole("textbox", { name: "网站地址" }).fill(siteURL);
  await ui.getByRole("textbox", { name: "网站地址" }).press("Enter");
  await expect
    .poll(async () => {
      const state = await ui.evaluate(() =>
        window.morphzDesktop!.browser.state(),
      );
      return state?.visible && state.url === siteURL ? state : null;
    })
    .not.toBeNull();
  const page = await ui.evaluate(() => window.morphzDesktop!.browser.state());
  assert.ok(page);
  assert.equal(page.artifactId, null);
  const authorized = await domains.work.authority.withSession(
    localAccess,
    () => {},
    (actor) =>
      domains.work.service.getProject(actor, { projectId: page.projectId }),
  );
  assert.equal(authorized.id, page.projectId);
  assertNoLegacyBusinessTables(join(directory, "workspace.sqlite"));
  await expect
    .poll(() =>
      app!.evaluate(
        ({ webContents }, url) =>
          webContents
            .getAllWebContents()
            .some((contents) => contents.getURL() === url),
        siteURL,
      ),
    )
    .toBe(true);
  const isolation = await app.evaluate(({ webContents }, url) => {
    const guest = webContents
      .getAllWebContents()
      .find((contents) => contents.getURL() === url)!;
    const preferences = guest.getLastWebPreferences();
    return {
      guestId: guest.id,
      nodeIntegration: preferences.nodeIntegration,
      sandbox: preferences.sandbox,
      contextIsolation: preferences.contextIsolation,
      preload: preferences.preload,
      storagePath: guest.session.getStoragePath(),
    };
  }, siteURL);
  assert.equal(isolation.nodeIntegration, false);
  assert.equal(isolation.sandbox, true);
  assert.equal(isolation.contextIsolation, true);
  assert.ok(!isolation.preload);
  assert.match(isolation.storagePath!, /morphz-browser-/);
  // Change the real guest, not a renderer fixture. State arrives through native
  // events and the restricted IPC push without an explicit state() read.
  await app.evaluate(
    ({ webContents }, url) =>
      webContents
        .getAllWebContents()
        .find((contents) => contents.getURL() === url)!
        .executeJavaScript(
          "history.pushState({}, '', '?page=2'); document.title = '实时网页标题';",
        ),
    siteURL,
  );
  await expect(ui.getByRole("textbox", { name: "网站地址" })).toHaveValue(
    siteURL + "?page=2",
  );
  await expect
    .poll(() =>
      ui.evaluate(() => (window as any).__browserFrames.at(-1)?.value?.title),
    )
    .toBe("实时网页标题");
  const beforeIdle = exchangeCalls;
  await new Promise((resolve) => setTimeout(resolve, 1800));
  assert.equal(exchangeCalls, beforeIdle, "健康guest不能每700ms交换状态");
  assert.equal(
    (await ui.evaluate(() => (window as any).__browserFrames.at(-1))).value.granted,
    true,
  );
  await expect(ui.locator(".browser-assist-banner, .browser-confirm, .browser-assistance")).toHaveCount(0);
  const collapse = ui.getByRole("button", { name: "收起 AI 输入框" });
  if (await collapse.isVisible()) await collapse.click();
  const entry = ui.locator(".composer-reopen");
  await expect(entry).toBeVisible();
  const dock = ui.locator(".composer-dock:has(.composer-reopen)");
  await expect(dock).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  const bounds = (await dock.boundingBox())!;
  await ui.mouse.click(bounds.x + 8, bounds.y + bounds.height / 2);
  const readGuest = (expression: string) => app!.evaluate(
    ({ webContents }, { id, expression }) =>
      webContents.fromId(id)!.executeJavaScript(expression),
    { id: isolation.guestId, expression },
  );
  await expect.poll(() => readGuest("document.querySelector('#below').dataset.hit")).toBe("1");
  await ui.emulateMedia({ colorScheme: "dark" });
  await expect.poll(() => ui.evaluate(() => matchMedia("(prefers-color-scheme: dark)").matches)).toBe(true);
  await expect(dock).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await ui.mouse.click(bounds.x + bounds.width - 8, bounds.y + bounds.height / 2);
  await expect.poll(() => readGuest("document.querySelector('#below').dataset.hit")).toBe("2");
  if (process.env.MORPHZ_BROWSER_TEST_IMAGE) {
    // Capture the composited window. Chromium's renderer-only capture can
    // omit the separate guest surface behind a transparent overlay.
    await ui.evaluate(async () => {
      await Promise.all(document.getAnimations()
        .filter((a) => a.effect?.getTiming().iterations === 1)
        .map((a) => a.finished.catch(() => {})));
    });
    const png = await app.evaluate(async ({ BrowserWindow }, rect) => {
      const window = BrowserWindow.getAllWindows().find((w) => w.webContents.getType() === "window")!;
      const image = await window.webContents.capturePage({
        x: Math.floor(rect.x) - 36,
        y: Math.floor(rect.y) - 64,
        width: Math.floor(rect.width) + 72,
        height: Math.floor(rect.height) + 73,
      });
      return image.toPNG().toString("base64");
    }, bounds);
    writeFileSync(process.env.MORPHZ_BROWSER_TEST_IMAGE, Buffer.from(png, "base64"));
  }
  const current = (
    await ui.evaluate(() => (window as any).__browserFrames.at(-1))
  ).value;
  const invocation: HostInvocation = {
    browser_access: { mode: "current-page", pageId: current.pageId, epoch: current.epoch },
    context_id: "browser-smoke",
    session_id: "browser-smoke",
    job_id: "snapshot-on-push",
    tool_call_id: "snapshot",
    principal_id: "morphz-agent",
    agent_id: "morphz-agent",
    thread_id: "test",
    target_id: "local",
  };
  const receipt = broker.callAuthorized(
    {
      pageId: current.pageId,
      epoch: current.epoch,
      action: { type: "snapshot" },
    },
    invocation,
    current.projectId,
    localAccess.principalId,
  ) as { id: string };
  const result = await broker.waitForResult(receipt.id);
  assert.equal(
    result.status,
    "succeeded",
    "真实queued事件应立即推送并执行受授权snapshot",
  );
  assert.match(result.result!, /浏览器验收页/);
  const snapshot = JSON.parse(result.result!);
  const click = broker.callAuthorized(
    {
      pageId: current.pageId,
      epoch: current.epoch,
      action: { type: "click", snapshotId: snapshot.snapshotId,
        ref: snapshot.elements.find((e: any) => e.role === "button").ref },
    },
    { ...invocation, tool_call_id: "click" }, current.projectId, localAccess.principalId,
  ) as { id: string };
  assert.equal((await broker.waitForResult(click.id)).status, "succeeded");
  assert.equal(await readGuest("document.querySelector('button').textContent"), "已执行");
  // Login is a human boundary even when ordinary page interaction is allowed.
  await readGuest("document.body.insertAdjacentHTML('beforeend','<input type=password>')");
  const login = broker.callAuthorized(
    { pageId: current.pageId, epoch: current.epoch, action: { type: "snapshot" } },
    { ...invocation, tool_call_id: "login" }, current.projectId, localAccess.principalId,
  ) as { id: string };
  const blocked = await broker.waitForResult(login.id);
  assert.equal(blocked.status, "rejected");
  assert.match(blocked.result!, /login_required/);
  await readGuest("document.querySelector('input').remove()");
  // Hold acknowledgement before dispatch, just as a slow connection would.
  const exchange = broker.exchange.bind(broker);
  let resume!: () => void;
  const wait = new Promise<void>((resolve) => { resume = resolve; });
  broker.exchange = async (raw: any, key, auth) => {
    const response = await exchange(raw, key, auth);
    if (raw.receipts.some((item: any) => item.status === "executing")) await wait;
    return response;
  };
  try {
    broker.callAuthorized(
      { pageId: current.pageId, epoch: current.epoch, action: { type: "snapshot" } },
      { ...invocation, tool_call_id: "stop" }, current.projectId, localAccess.principalId,
    );
    await expect(ui.locator(".browser-slot")).toHaveAttribute("inert", "");
    await ui.getByRole("button", { name: "停止 Agent 操作" }).click();
    await expect(ui.locator(".browser-slot")).not.toHaveAttribute("inert", "");
  } finally {
    resume();
    broker.exchange = exchange;
  }
  const state = () => ui.evaluate(() => window.morphzDesktop!.browser.state());
  await expect.poll(state).toMatchObject({ granted: false, paused: true });
  await ui.getByRole("button", { name: "恢复 Agent 操作" }).click();
  await expect.poll(state).toMatchObject({ granted: true, paused: false });
  const beforeReload = await ui.evaluate(() =>
    window.morphzDesktop!.browser.state(),
  );
  assert.ok(beforeReload);
  await ui.reload();
  await expect
    .poll(() =>
      app!.evaluate(
        ({ webContents }, id) =>
          webContents
            .getAllWebContents()
            .some((contents) => contents.id === id),
        isolation.guestId,
      ),
    )
    .toBe(false);
  // The existing application restores an explicitly saved address as a NEW
  // guest. The default remains enabled, but actions for the old epoch expire.
  await expect
    .poll(() => ui.evaluate(() => window.morphzDesktop!.browser.state()))
    .not.toBeNull();
  const restored = await ui.evaluate(() =>
    window.morphzDesktop!.browser.state(),
  );
  assert.ok(restored);
  assert.notEqual(restored.pageId, beforeReload.pageId);
  assert.notEqual(restored.epoch, beforeReload.epoch);
  await expect.poll(state).toMatchObject({ granted: true, paused: false });
  // A saved address may restore on reload, but a subsequent terminal host
  // close must not automatically reclaim that guest from the saved URL.
  await expect(ui.locator(".browser-slot")).toBeVisible();
  await ui.evaluate(
    (pageId) => window.morphzDesktop!.browser.close(pageId),
    restored.pageId,
  );
  await expect(ui.locator(".browser-slot")).toHaveCount(0);
  await new Promise((resolve) => setTimeout(resolve, 900));
  assert.equal(
    await ui.evaluate(() => window.morphzDesktop!.browser.state()),
    null,
    "宿主关闭后已保存地址不能在后台重新创建guest",
  );
  assert.throws(
    () =>
      broker.callAuthorized(
        {
          pageId: beforeReload.pageId,
          epoch: beforeReload.epoch,
          action: { type: "snapshot" },
        },
        { ...invocation, job_id: "after-reload" },
        current.projectId,
        localAccess.principalId,
      ),
    /尚未授权/,
  );
  console.log(
    "PASS: real isolated guest navigation/title push, idle zero exchange, transparent entry, scoped actions, human stop, login protection, reload cleanup and terminal host close",
  );
} finally {
  await app?.close();
  center.closeStreams();
  if (center.listening)
    await new Promise<void>((resolve) => center.close(() => resolve()));
  if (site.listening)
    await new Promise<void>((resolve) => site.close(() => resolve()));
  await domains.close();
  store.close();
  rmSync(directory, { recursive: true, force: true });
}
