// A local center speaks the Runtime relay wire. Chromium runs the installed
// extension, pinned connector, private control channel and real task tabs.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { chromium, expect } from "@playwright/test";

const target = "browser-edge-" + "a".repeat(64);
const credentials = new Map([
  ["mzv1-" + "b".repeat(64), "one"],
  ["mzv1-" + "c".repeat(64), "two"],
]);
let invalidTickets = 0;
const owner = {
  principal: "qa",
  agent: "test",
  context: "context",
  session: "s",
  thread: "t",
  target,
};
const route = "/api/platform/browser-edge/nodes/" + target + "/computer";
const headers = { "Content-Type": "text/html;charset=UTF-8" };
const streams = new Map();
const answers = new Map();
const site = createServer((_req, res) =>
  res
    .writeHead(200, headers)
    .end(
      '<title>任务</title><style>input{width:320px;height:64px}</style><input aria-label="备注">',
    ),
);
const center = createServer(async (req, res) => {
  if (req.url === route) {
    const ticket = credentials.get(req.headers["x-morphz-browser-edge-token"]);
    if (req.headers["x-morphz-token"] !== "fixture-csrf" || !ticket) {
      invalidTickets++;
      return res.writeHead(403).end();
    }
    if (req.method === "GET") {
      streams.set(ticket, res);
      res.on("close", () => {
        if (streams.get(ticket) === res) streams.delete(ticket);
      });
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(":ready\n\n");
      return;
    }
    let payload = "";
    for await (const bytes of req) payload += bytes;
    const { id, result } = JSON.parse(payload);
    assert.ok(!answers.has(id), "a control must have a single response");
    answers.set(id, { ticket, result });
    return res.writeHead(204).end();
  }
  if (req.url === "/browser-connector.html") {
    return res.writeHead(200, headers).end(`<script>
    const params=new URLSearchParams(location.hash.slice(1));
    const port=chrome.runtime.connect(params.get("id"),{name:"workspace-"+params.get("key")});
    window.results={};
    window.post=(msg)=>port.postMessage(msg);
    port.onMessage.addListener(msg=>{
      if(msg.binding) window.connected=true;
      else results[msg.id]=msg.result;
    });
    </script>`);
  }
  res.writeHead(200, headers).end("<title>Test center</title>");
});
const listen = async (server) => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return "http://127.0.0.1:" + server.address().port;
};
const [origin, url] = await Promise.all([listen(center), listen(site)]);
const path = resolve("dist/browser-extension-qa");
const channel = process.env.MZ_ENGINE === "edge" ? "msedge" : "chromium";
const context = await chromium.launchPersistentContext("", {
  channel,
  headless: true,
  args: [
    "--disable-extensions-except=" + path,
    "--load-extension=" + path,
    "--use-mock-keychain",
    "--no-default-browser-check",
  ],
});
try {
  const worker =
    context.serviceWorkers()[0] ??
    (await context.waitForEvent("serviceworker"));
  const front = context.pages()[0];
  await front.goto(origin);
  await front.evaluate(
    (target) =>
      sessionStorage.setItem(
        "morphz:active-browser-workspace",
        JSON.stringify({
          scope: JSON.stringify(["center", "qa", "project", "conversation"]),
          binding: { node_id: target, target_id: target },
        }),
      ),
    target,
  );
  const next = context.waitForEvent("page");
  await worker.evaluate(
    (url) => chrome.tabs.create({ url, active: false }),
    new URL("popup.html", worker.url()).href,
  );
  const popup = await next;
  const opening = context.waitForEvent("page");
  await popup.getByRole("button", { name: "连接浏览器工作区" }).click();
  const connector = await opening;
  await connector.waitForFunction(() => window.connected, undefined, {
    timeout: 5000,
  });
  const authorize = async (token) =>
    connector.evaluate(
      (operatorCredential) => post({ operatorCredential }),
      token ? { token, nodeId: target, csrfToken: "fixture-csrf" } : null,
    );
  const [one, two] = credentials.keys();
  await authorize("invalid-test-ticket");
  await authorize(one);
  await expect.poll(() => streams.has("one")).toBe(true);
  const external = async (request) => {
    const id = crypto.randomUUID();
    await connector.evaluate((msg) => post(msg), { id, request });
    await connector.waitForFunction((id) => results[id], id, { timeout: 5000 });
    return connector.evaluate((id) => results[id], id);
  };
  const request = (command, scope = {}) => ({
    job: crypto.randomUUID(),
    owner,
    task: { purpose: "test", mode: "interact", site: url, command, ...scope },
  });
  const tab = await external(request({ type: "open", url: url + "/" }));
  assert.ok(tab.opened, JSON.stringify(tab));
  const { pageId, epoch } = tab.page;
  const snapshot = request({ type: "snapshot" }, { pageId, epoch });
  assert.ok((await external(snapshot)).snapshotId);
  const work = { owner, job: snapshot.job };
  const view = { action: "view", thumbnail: false, key: null };
  const window = "tab:" + pageId;
  assert.equal(
    (await external({ ...work, viewer: { pageId, command: view } })).reason,
    "invalid_channel",
  );
  assert.equal(await worker.evaluate(() => qa.calls()), 0);
  const packet = (command, patch = {}) => ({
    work,
    window,
    command,
    id: crypto.randomUUID().replaceAll("-", ""),
    ...patch,
  });
  const send = (value, ticket = "one") => {
    const response = streams.get(ticket);
    response.write("data: {");
    response.write(JSON.stringify(value).slice(1) + "\n\n");
  };
  const call = async (value, ticket = "one") => {
    send(value, ticket);
    await expect.poll(() => answers.has(value.id)).toBe(true);
    const answer = answers.get(value.id);
    assert.equal(answer.ticket, ticket);
    return answer.result;
  };
  for (const patch of [
    { window: "12-12-12-12" },
    { work: { ...work, job: "other" } },
    { work: { ...work, owner: { ...owner, target: "not-this-node" } } },
    { work: { ...work, owner: { ...owner, thread: "other" } } },
    { command: { action: "hangup", peer: "0".repeat(32) } },
  ])
    assert.ok((await call(packet(view, patch))).Err);
  assert.equal(await worker.evaluate(() => qa.calls()), 0);
  const first = (await call(packet(view))).Ok;
  assert.match(first.jpeg, /^\/9j/);
  assert.ok(
    (await call(packet({ action: "take", epoch: "0".repeat(32) }))).Err,
  );
  const take = packet({ action: "take", epoch: first.epoch });
  const { key } = (await call(take)).Ok;
  assert.ok(key);
  const firstStream = streams.get("one");
  await authorize(one); // A normal heartbeat must not drop a takeover.
  send(take);
  const inspect = async () =>
    (await call(packet({ action: "view", key, thumbnail: false }))).Ok.frame;
  const pointer = packet({
    action: "input",
    key,
    sequence: 1,
    frame: await inspect(),
    input: { action: "click", x: 0.1, y: 0.04 },
  });
  assert.ok((await call(pointer)).Ok.delivered);
  assert.equal(streams.get("one"), firstStream);
  const writing = packet({
    action: "input",
    key,
    sequence: 2,
    frame: await inspect(),
    input: { action: "type", text: "手动接管" },
  });
  assert.ok((await call(writing)).Ok.delivered);
  send(writing);
  assert.ok((await call(packet(writing.command))).Err);
  await expect(
    context
      .pages()
      .find((p) => p.url() === url + "/")
      .locator("input"),
  ).toHaveValue("手动接管");
  assert.ok(
    (await call(packet({ action: "hand_back", key }))).Ok.observe_required,
  );
  await authorize(two);
  await expect.poll(() => Array.from(streams.keys())).toEqual(["two"]);
  const obsolete = streams.get("two");
  obsolete.end();
  await expect
    .poll(() => {
      const channel = streams.get("two");
      return !!channel && channel !== obsolete;
    })
    .toBe(true);
  assert.match((await call(packet(view), "two")).Ok.jpeg, /^\/9j/);
  assert.ok((await call(packet({ action: "hand_back", key }), "two")).Err);
  assert.equal(
    await connector.evaluate(() =>
      Object.values(results).some((r) => r?.jpeg || r?.frame || r?.key),
    ),
    false,
  );
  const latest = (await call(packet(view), "two")).Ok;
  const taking = (
    await call(packet({ action: "take", epoch: latest.epoch }), "two")
  ).Ok;
  assert.ok(taking.key);
  const oldFrame = (await call(packet({ ...view, key: taking.key }), "two")).Ok
    .frame;
  assert.ok(oldFrame);
  const interrupted = streams.get("two");
  interrupted.end();
  await expect
    .poll(() => {
      const channel = streams.get("two");
      return !!channel && channel !== interrupted;
    })
    .toBe(true);
  const paused = (await call(packet(view), "two")).Ok;
  assert.equal(paused.controller, "paused");
  assert.match(paused.jpeg, /^\/9j/);
  assert.equal(paused.key, undefined);
  assert.equal(paused.frame, undefined);
  assert.notEqual(paused.epoch, taking.epoch);
  const attempt = (key, frame) =>
    packet({
      action: "input",
      key,
      frame,
      sequence: 1,
      input: { action: "type", text: "不应写入" },
    });
  assert.ok((await call(attempt(taking.key, oldFrame), "two")).Err);
  assert.ok(
    (await call(packet({ action: "hand_back", key: taking.key }), "two")).Err,
  );
  assert.ok(
    (await call(packet({ action: "take", epoch: latest.epoch }), "two")).Err,
  );
  const blocked = await external(
    request({ type: "snapshot" }, { pageId, epoch }),
  );
  assert.equal(blocked.reason, "page_or_control_changed");
  const fresh = (
    await call(packet({ action: "take", epoch: paused.epoch }), "two")
  ).Ok;
  assert.ok(fresh.key && fresh.key !== taking.key);
  assert.ok((await call(attempt(fresh.key, oldFrame), "two")).Err);
  const freshFrame = (await call(packet({ ...view, key: fresh.key }), "two")).Ok
    .frame;
  const edit = packet({
    action: "input",
    key: fresh.key,
    frame: freshFrame,
    sequence: 1,
    input: { action: "type", text: "继续" },
  });
  assert.ok((await call(edit, "two")).Ok.delivered);
  assert.ok(
    (await call(packet({ action: "hand_back", key: fresh.key }), "two")).Ok
      .observe_required,
  );
  const active = (await call(packet(view), "two")).Ok;
  assert.equal(active.controller, "agent");
  const renewed = (
    await call(packet({ action: "take", epoch: active.epoch }), "two")
  ).Ok;
  assert.ok(renewed.key);
  await authorize(null);
  await expect.poll(() => streams.size).toBe(0);
  const pages = await external(request({ type: "pages" }));
  assert.equal(pages.pages[0].reason, "viewer_disconnected");
  assert.equal(pages.pages[0].controller, "human");
  await authorize(one);
  await expect.poll(() => streams.has("one")).toBe(true);
  const again = (await call(packet(view))).Ok;
  assert.equal(again.controller, "paused");
  const local = context.pages().find((p) => p.url() === url + "/");
  await expect(local.locator("input")).toHaveValue("手动接管继续");
  await local.locator("input").click();
  await expect
    .poll(
      async () => (await external(request({ type: "pages" }))).pages[0].reason,
    )
    .toBe("human_input");
  assert.ok((await call(packet(view))).Err);
  assert.ok((await call(packet({ action: "take", epoch: again.epoch }))).Err);
  const moved = await external(request({ type: "open", url: url + "/moving" }));
  const watching = request(
    { type: "snapshot" },
    { pageId: moved.page.pageId, epoch: moved.page.epoch },
  );
  assert.ok((await external(watching)).snapshotId);
  const onMoved = (command) =>
    call(
      packet(command, {
        work: { owner, job: watching.job },
        window: "tab:" + moved.page.pageId,
      }),
    );
  const before = (await onMoved(view)).Ok;
  const old = (await onMoved({ action: "take", epoch: before.epoch })).Ok;
  assert.equal(
    (await onMoved({ action: "pause", key: old.key })).Ok.controller,
    "paused",
  );
  const resting = (await onMoved(view)).Ok;
  assert.equal(resting.controller, "paused");
  await context
    .pages()
    .find((p) => p.url() === url + "/moving")
    .goto(url + "/another");
  assert.ok((await onMoved(view)).Err);
  assert.ok((await onMoved({ action: "take", epoch: resting.epoch })).Err);
  console.log(
    "PASS",
    channel,
    "paused reconnect, former keys and frames refused, deliberate retake and handback, local input and navigation prevail",
  );
  await worker.evaluate(async (address) => {
    const connector = (await chrome.tabs.query({ pinned: true })).find(
      (t) => t.url === address,
    );
    await chrome.tabs.update(connector.id, { pinned: false });
  }, connector.url());
  await expect.poll(() => streams.size).toBe(0);
  assert.equal(invalidTickets, 0);
  console.log(
    "PASS",
    channel,
    "isolated task viewer, scope, no external input, click, Chinese input, no replay, handback, rotation, offline",
  );
} finally {
  await context.close();
  for (const server of [site, center]) {
    server.closeAllConnections();
    server.close();
  }
}
