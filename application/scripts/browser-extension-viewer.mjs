import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { resolve } from "node:path";
import { chromium, expect } from "@playwright/test";

const channel = process.env.MZ_ENGINE === "edge" ? "msedge" : "chromium";
const bundle = resolve("dist/browser-extension-qa");
const server = createServer((req, res) => {
  res.setHeader("Content-Type", "text/html;charset=UTF-8");
  res.end(
    `<title>月报 ${req.url}</title><style>body{margin:0}input{width:280px;height:50px;font-size:22px}</style><input aria-label="备注"><button onclick="this.textContent='完成'">草稿</button>`,
  );
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const site = "http://127.0.0.1:" + server.address().port;
const context = await chromium.launchPersistentContext("", {
  channel,
  headless: true,
  viewport: { width: 800, height: 500 },
  args: [
    "--disable-extensions-except=" + bundle,
    "--load-extension=" + bundle,
    "--use-mock-keychain",
    "--no-default-browser-check",
  ],
});
try {
  const worker =
    context.serviceWorkers()[0] ??
    (await context.waitForEvent("serviceworker"));
  const active = context.pages()[0];
  await active.goto(site + "/original");
  const open = async (number) => {
    const owner = {
      principal: "qa",
      agent: "agent",
      thread: "test" + number,
      context: "ctx",
      session: "session",
      target: "test",
    };
    const job = crypto.randomUUID();
    const call = async (command, p = {}, id = crypto.randomUUID()) =>
      worker.evaluate((req) => qa.run(req), {
        job: id,
        owner,
        task: { site, purpose: "测试", mode: "interact", command, ...p },
      });
    const result = await call({ type: "open", url: site + "/task" + number });
    const { epoch, pageId } = result.page;
    const snapshot = await call({ type: "snapshot" }, { epoch, pageId }, job);
    const tab = await worker.evaluate(
      async (id) =>
        (await chrome.storage.session.get("page:" + id))["page:" + id].tabId,
      pageId,
    );
    const page = context
      .pages()
      .find((p) => p.url() === site + "/task" + number);
    assert.ok(page);
    const view = (command, override = {}) =>
      worker.evaluate((req) => qa.view(req), {
        job,
        owner,
        viewer: { pageId, command },
        ...override,
      });
    const fill = () =>
      call(
        {
          type: "fill",
          value: "agent",
          snapshotId: snapshot.snapshotId,
          ref: "e0",
        },
        { epoch, pageId },
      );
    return { view, fill, tab, page, owner, call };
  };
  const lanes = await Promise.all([1, 2, 3, 4].map(open));
  const [a, b, c, d] = lanes;
  await assert.rejects(
    a.view({ action: "view" }, { job: crypto.randomUUID() }),
  );
  await assert.rejects(a.view({ action: "view" }, { owner: b.owner }));
  assert.equal(await worker.evaluate(() => qa.calls()), 0);
  const frames = await Promise.all(
    lanes.map((x) => x.view({ action: "view" })),
  );
  for (let i = 0; i < 4; i++) {
    assert.match(frames[i].jpeg, /^\/9j/);
    assert.equal(frames[i].source.title, "月报 /task" + (i + 1));
  }
  const lease = await a.view({ action: "take", epoch: frames[0].epoch });
  const key = lease.key;
  assert.ok(key);
  assert.equal((await a.fill()).reason, "page_or_control_changed");
  await assert.rejects(a.view({ action: "view", key: "0".repeat(32) }));
  assert.equal(frames[0].text_input, undefined);
  const image = await a.view({ action: "view", key });
  assert.equal(image.text_input, false);
  const click = {
    action: "input",
    key,
    sequence: 1,
    frame: image.frame,
    input: { action: "click", x: 0.1, y: 0.04 },
  };
  await a.page.setViewportSize({ width: 730, height: 510 });
  await assert.rejects(a.view(click));
  click.frame = (await a.view({ action: "view", key })).frame;
  await a.page.evaluate(() => {
    const el = document.querySelector("input");
    el.replaceWith(el.cloneNode());
  });
  await assert.rejects(a.view(click));
  assert.equal(
    await a.page.evaluate(() => document.activeElement.tagName),
    "BODY",
  );
  click.frame = (await a.view({ action: "view", key })).frame;
  assert.ok((await a.view(click)).delivered);
  await assert.rejects(a.view(click));
  const beforeBlur = await a.view({ action: "view", key });
  assert.equal(beforeBlur.text_input, true);
  await a.page.locator("button").focus();
  await assert.rejects(
    a.view({
      action: "input",
      key,
      sequence: 2,
      frame: beforeBlur.frame,
      input: { action: "type", text: "不可转投" },
    }),
  );
  assert.equal(await a.page.locator("input").inputValue(), "");
  const editing = async () =>
    (await a.view({ action: "view", key })).text_input;
  assert.equal(await editing(), false);
  await a.page.locator("input").evaluate((field) => {
    field.readOnly = true;
    field.focus();
  });
  assert.equal(await editing(), false);
  await a.page.evaluate(() => {
    document.querySelector("input").readOnly = false;
    const editor = document.body.appendChild(document.createElement("div"));
    editor.contentEditable = "true";
    editor.focus();
  });
  assert.equal(await editing(), true);
  await a.page.locator("input").focus();
  const again = await a.view({ action: "view", key });
  assert.equal(again.text_input, true);
  assert.ok(
    (
      await a.view({
        action: "input",
        key,
        sequence: 2,
        frame: again.frame,
        input: { action: "type", text: "人工备注" },
      })
    ).delivered,
  );
  assert.equal(await a.page.locator("input").inputValue(), "人工备注");
  assert.equal(
    (await a.view({ action: "hand_back", key })).controller,
    "agent",
  );
  await assert.rejects(a.view(click));
  assert.equal((await a.fill()).reason, "page_or_control_changed");
  assert.equal(
    (await b.view({ action: "stop", epoch: frames[1].epoch })).controller,
    "stopped",
  );
  await assert.rejects(b.view({ action: "view" }));
  assert.equal(await worker.evaluate((id) => qa.forTab(id), b.tab), null);
  assert.equal((await b.fill()).reason, "page_unavailable");
  await b.page.locator("input").click();
  await b.page.locator("input").fill("停止后保留的内容");
  assert.equal((await b.call({ type: "pages" })).pages.length, 0);
  await worker.evaluate(({ tab, site }) => qa.offer(tab, "test", site), {
    tab: b.tab,
    site,
  });
  const { handoff } = await b.call({ type: "pages" });
  const claimed = await b.call({ type: "claim", handoff });
  assert.equal(claimed.page?.original, true, JSON.stringify(claimed));
  assert.equal(await b.page.locator("input").inputValue(), "停止后保留的内容");
  assert.equal(
    (await b.call({ type: "claim", handoff })).reason,
    "handoff_expired",
  );
  assert.equal((await b.fill()).reason, "page_unavailable");
  console.log(
    "PASS",
    channel,
    "remote stop retained tab and text; only a fresh explicit offer reclaimed it",
  );
  await worker.evaluate((tab) => qa.detach(tab), c.tab);
  await assert.rejects(c.view({ action: "view" }));
  assert.equal((await d.fill()).filled, true);
  assert.equal(await d.page.locator("input").inputValue(), "agent");
  assert.equal(await active.locator("input").inputValue(), "");
  await d.page.evaluate(() =>
    document.body.append(
      Object.assign(document.createElement("input"), { type: "password" }),
    ),
  );
  await assert.rejects(d.view({ action: "view" }));
  const [moved, idle] = await Promise.all([open(5), open(6)]);
  const take = async (lane) => {
    const { epoch } = await lane.view({ action: "view" });
    return lane.view({ action: "take", epoch });
  };
  const [former, lost] = await Promise.all([take(moved), take(idle)]);
  await moved.page.goto(site + "/another");
  await assert.rejects(moved.view({ action: "view", key: former.key }));
  const reason = (lane) =>
    worker.evaluate(async (tab) => (await qa.forTab(tab)).reason, lane.tab);
  await expect.poll(() => reason(moved)).toBe("navigation");
  await expect
    .poll(() => reason(idle), { timeout: 10500 })
    .toBe("viewer_disconnected");
  await assert.rejects(idle.view({ action: "hand_back", key: lost.key }));
  assert.equal(await idle.page.locator("input").inputValue(), "");
  console.log(
    "PASS",
    channel,
    "four tab views: job binding, takeover, resize, replaced element, frame replay, background Chinese input, handback, stop, detach, credential screen, navigation, lease expiry",
  );
} finally {
  await context.close();
  server.close();
}
