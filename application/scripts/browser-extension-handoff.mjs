// An isolated profile, two pinned workspaces, and a separate loopback site.
// The real toolbar popup, connector handshake, delivery and claim are used.
import assert from "node:assert/strict";
import { once } from "node:events";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, expect } from "@playwright/test";

const dir = await mkdtemp(join(tmpdir(), "morphz-routes-"));
const path = join(dir, "extension");
const server = createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/html;charset=UTF-8" });
  if (req.url !== "/browser-connector.html")
    return res.end(
      "<title>测试</title><h1>测试网页</h1><button>查看汇总</button>",
    );
  res.end(`<script>
    const params = new URLSearchParams(location.hash.slice(1));
    const port = chrome.runtime.connect(params.get("id"), {name:"workspace-"+params.get("key")});
    window.online = active => port.postMessage(active ? {ready:true} : {operatorCredential:null});
    port.onMessage.addListener(msg => {
      if (msg.binding) {
        window.keys = Object.keys(msg).sort();
        online(true);
      }
    });
  </script>`);
});
const channel = process.env.MZ_ENGINE === "edge" ? "msedge" : "chromium";
let context;
try {
  await cp("dist/browser-extension-qa", path, { recursive: true });
  const file = join(path, "manifest.json");
  const manifest = JSON.parse(await readFile(file, "utf8"));
  assert.equal(manifest.name, "Morphz · Isolated QA");
  // localhost and 127.0.0.1 are reserved center origins in the extension.
  manifest.host_permissions.push("http://handoff.localhost/*");
  await writeFile(file, JSON.stringify(manifest));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  const site = "http://handoff.localhost:" + server.address().port;
  context = await chromium.launchPersistentContext(join(dir, "profile"), {
    channel,
    headless: true,
    args: [
      "--disable-extensions-except=" + path,
      "--load-extension=" + path,
      "--use-mock-keychain",
      "--no-default-browser-check",
      "--host-resolver-rules=MAP handoff.localhost 127.0.0.1",
    ],
  });
  const worker =
    context.serviceWorkers()[0] ??
    (await context.waitForEvent("serviceworker"));
  const front = context.pages()[0];
  const popupURL = new URL("popup.html", worker.url()).href;
  async function openPopup() {
    const created = context.waitForEvent("page");
    await worker.evaluate(
      (url) => chrome.tabs.create({ active: false, url }),
      popupURL,
    );
    const page = await created;
    await page.waitForLoadState();
    return page;
  }
  const a = "browser-edge-" + "a".repeat(64),
    b = "browser-edge-" + "b".repeat(64);
  async function pair(target, rename) {
    await front.goto(origin);
    await front.evaluate((target) => {
      const scope = JSON.stringify(["center", "person", "project", target]);
      const key = "morphz:active-browser-workspace";
      sessionStorage.setItem(
        key,
        JSON.stringify({
          scope,
          binding: { node_id: target, target_id: target },
        }),
      );
      sessionStorage.setItem(
        key + ":title",
        JSON.stringify({ scope, title: "季度预算" }),
      );
    }, target);
    const popup = await openPopup();
    const button = popup.getByRole("button", { name: "连接浏览器工作区" });
    await expect(popup.getByLabel("工作区名称")).toHaveValue("季度预算");
    if (rename) {
      await button.click();
      await expect(popup.locator("output")).toContainText("已有同名工作区");
      await popup.getByLabel("工作区名称").fill(rename);
    }
    const paired = context.waitForEvent("page");
    await button.click();
    const connector = await paired;
    await connector.waitForFunction(() => window.keys);
    assert.deepEqual(await connector.evaluate(() => window.keys), [
      "binding",
      "scope",
    ]);
    return connector;
  }
  const left = await pair(a);
  await front.goto(site);
  const solo = await openPopup();
  await expect(solo.locator("#destination span")).toHaveText("对话 · 季度预算");
  await expect(solo.locator("select")).toBeHidden();
  await solo.close();
  const right = await pair(b, "客户反馈");
  await front.goto(site);
  const popup = await openPopup();
  const send = popup.getByRole("button", { name: "交给 Morphz 协助" });
  const routes = popup.getByRole("combobox", { name: "交给" });
  await expect(routes.locator("option")).toHaveCount(3);
  await expect(send).toBeDisabled();
  assert.equal(
    await popup.getByRole("button", { name: "断开工作区" }).count(),
    0,
  );
  const tab = await worker.evaluate(
    async () =>
      (await chrome.tabs.query({ active: true, currentWindow: true }))[0].id,
  );
  const message = (type, selection) =>
    popup.evaluate((opts) => chrome.runtime.sendMessage(opts), {
      type,
      tab,
      selection,
    });
  const gesture = async (target) => {
    const { data } = await message("status");
    const { id } = data.choices.find((c) => c.target === target);
    return { target, id, site, documentId: data.documentId };
  };
  const run = (target, command, page) =>
    worker.evaluate((request) => qa.run(request), {
      job: crypto.randomUUID(),
      owner: {
        principal: "person",
        agent: "test",
        context: "test",
        session: "s",
        thread: "t",
        target,
      },
      task: {
        purpose: "test",
        account: "产品组",
        mode: "interact",
        site,
        command,
        ...page,
      },
    });
  const offerId = async (target) =>
    (await run(target, { type: "pages" })).handoff;
  const select = (label) => routes.selectOption({ label: "对话 · " + label });
  if (process.env.MZ_EVIDENCE)
    await popup.locator("body").screenshot({
      path: join(process.env.MZ_EVIDENCE, "handoff-" + channel + ".png"),
    });
  assert.equal((await message("offer")).ok, false);
  await select("季度预算");
  const old = await gesture(a);
  assert.equal((await message("offer", { ...old, target: b })).ok, false);
  await right.evaluate(() => online(false));
  await expect(routes.locator("option")).toHaveCount(2);
  await right.evaluate(() => online(true));
  await expect(routes.locator("option")).toHaveCount(3);
  await expect(routes).toHaveValue(old.id);
  await send.click();
  await expect(popup.locator("output")).toContainText("季度预算");
  const first = await offerId(a);
  assert.ok(first);
  assert.equal(await offerId(b), undefined);
  await select("客户反馈");
  await send.click();
  await expect(popup.locator("output")).toContainText("客户反馈");
  assert.equal(await offerId(a), undefined);
  assert.equal(
    (await run(a, { type: "claim", handoff: first })).reason,
    "handoff_expired",
  );
  const second = await offerId(b);
  assert.ok(second);
  await select("季度预算");
  await left.evaluate(() => online(false));
  await expect(send).toBeDisabled();
  await left.evaluate(() => online(true));
  await expect(routes.locator("option")).toHaveCount(3);
  await expect(send).toBeDisabled();
  assert.equal((await message("offer", old)).ok, false);
  const live = await gesture(a);
  assert.notEqual(live.id, old.id);
  await left.reload();
  await left.waitForFunction(() => window.keys);
  await expect
    .poll(async () => (await message("status")).data.choices.length)
    .toBe(2);
  assert.equal((await message("offer", live)).ok, false);
  assert.equal(await offerId(b), second);
  const current = await gesture(a);
  await front.reload();
  assert.equal((await message("offer", current)).ok, false);
  assert.equal(
    (await run(b, { type: "claim", handoff: second })).reason,
    "handoff_expired",
  );
  await popup.close();
  const fresh = await openPopup();
  await fresh.getByRole("combobox").selectOption({ label: "对话 · 客户反馈" });
  if (process.env.MZ_EVIDENCE) {
    await fresh.emulateMedia({ colorScheme: "dark" });
    await fresh.locator("body").screenshot({
      path: join(process.env.MZ_EVIDENCE, "handoff-dark-" + channel + ".png"),
    });
  }
  await fresh.getByRole("button", { name: "交给 Morphz 协助" }).click();
  await expect(fresh.locator("output")).toContainText("客户反馈");
  const final = await offerId(b);
  const claim = await run(b, { type: "claim", handoff: final });
  assert.ok(claim.opened, JSON.stringify(claim));
  assert.equal(await offerId(b), undefined);
  assert.equal(
    (await run(b, { type: "claim", handoff: final })).reason,
    "handoff_expired",
  );
  await fresh.close();
  const { pageId, epoch } = claim.page;
  const beforeLogin = await run(
    b,
    { type: "snapshot", name: "查看汇总" },
    { pageId, epoch },
  );
  assert.ok(beforeLogin.snapshotId);
  await front.evaluate(() => {
    const field = document.createElement("input");
    field.autocomplete = "one-time-code";
    document.body.prepend(field);
  });
  const blocked = await run(b, { type: "snapshot" }, { pageId, epoch });
  assert.equal(blocked.reason, "login_required");
  assert.equal(blocked.snapshotId, undefined);
  const login = await openPopup();
  const confirm = login.getByRole("button", { name: "确认账号并交还" });
  await expect(
    login.getByRole("heading", { name: "等待你登录" }),
  ).toBeVisible();
  await expect(login.locator("main > p")).toContainText("产品组");
  await expect(confirm).toBeVisible();
  if (process.env.MZ_EVIDENCE)
    await login.locator("body").screenshot({
      path: join(process.env.MZ_EVIDENCE, "login-" + channel + ".png"),
    });
  const currentPage = async () => (await run(b, { type: "pages" })).pages[0];
  const waiting = await currentPage();
  assert.equal(waiting.controller, "human");
  assert.equal(
    (
      await login.evaluate(
        (tab) => chrome.runtime.sendMessage({ type: "give", tab }),
        tab,
      )
    ).ok,
    false,
  );
  await confirm.click();
  await expect(login.locator("output")).toContainText("请完成登录");
  // The test page has no OTP field after reload. The old gesture must still
  // fail, even though the new document is ready to be handed back.
  await front.reload();
  await expect
    .poll(async () => (await currentPage()).epoch)
    .not.toBe(waiting.epoch);
  await confirm.click();
  await expect(login.locator("output")).toContainText("重新核对账号");
  assert.equal((await currentPage()).controller, "human");
  await confirm.click();
  await expect(
    login.getByRole("heading", { name: "Morphz 正在协助" }),
  ).toBeVisible();
  const restored = await currentPage();
  assert.equal(restored.controller, "agent");
  assert.equal(restored.needsCheck, true);
  const after = { pageId, epoch: restored.epoch };
  assert.equal(
    (
      await run(
        b,
        {
          type: "click",
          snapshotId: beforeLogin.snapshotId,
          ref: beforeLogin.elements[0].ref,
        },
        after,
      )
    ).reason,
    "reconcile_first",
  );
  const checked = await run(b, { type: "snapshot" }, after);
  assert.ok(checked.snapshotId);
  assert.notEqual(checked.snapshotId, beforeLogin.snapshotId);
  assert.equal(checked.page.needsCheck, false);
  console.log(
    "PASS",
    channel,
    "named workspaces, stale selection, reconnect, navigation, single claim, login handback",
  );
} finally {
  await context?.close();
  server.closeAllConnections();
  server.close();
  await rm(dir, { recursive: true, force: true });
}
