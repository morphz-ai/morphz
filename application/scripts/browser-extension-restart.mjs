// Loopback test extension, the actual connector document and browser workers.
// A loopback fixture records their capability announcements and streams.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, expect } from "@playwright/test";
import { build } from "vite";
import { build as bundle } from "esbuild";

const profile = "browser-profile-" + "1".repeat(64);
const work = (suffix, principal = "person") => {
  const node = "browser-edge-" + suffix.repeat(64);
  return {
    scope: JSON.stringify(["center", principal, "project", suffix]),
    binding: { node_id: node, target_id: node, profile_id: profile },
  };
};
const first = work("a"),
  second = work("b"),
  third = work("c");
const assets = new Map();
const { output } = await build({
  configFile: false,
  envFile: false,
  root: resolve("apps/web"),
  publicDir: false,
  logLevel: "error",
  worker: { format: "es" },
  build: {
    write: false,
    assetsInlineLimit: 0,
    rolldownOptions: { input: resolve("apps/web/browser-connector.html") },
  },
});
for (const asset of output)
  assets.set("/" + asset.fileName, asset.code ?? asset.source);
const identity = await bundle({
  entryPoints: ["packages/browser-edge/src/identity.ts"],
  bundle: true,
  write: false,
  globalName: "identity",
});
let principal = "person";
const streams = new Set(),
  caps = new Map();
const profileKeys = new Set();
let wakeup, pendingFinish;
let opens = 0,
  claims = 0;
const server = createServer(async (req, res) => {
  const path = req.url;

  if (assets.has(path))
    return res
      .writeHead(200, {
        "Content-Type": path.endsWith("js")
          ? "application/javascript"
          : path.endsWith("css")
            ? "text/css"
            : "text/html;charset=UTF-8",
      })
      .end(assets.get(path));
  const json = (data) =>
    res
      .writeHead(200, { "Content-Type": "application/json" })
      .end(JSON.stringify(data));
  if (path === "/")
    return res
      .writeHead(200, { "Content-Type": "text/html" })
      .end("<script>" + identity.outputFiles[0].text + "</script>");
  if (path === "/api/platform/bootstrap")
    return json({
      centerId: "center",
      principalId: principal,
      csrfToken: "test",
      capabilities: { browserEdge: true },
    });
  if (!path.startsWith("/api/platform/browser-edge/nodes/"))
    return res.writeHead(404).end();
  const [, , , , , target, action, method] = path.split("/");
  let body = "";
  for await (const chunk of req) body += chunk;
  if (action === "challenge")
    return json({ challenge_id: "challenge", nonce: "test" });
  if (action === "connect")
    return json({
      token: "session",
      expires_at: new Date(Date.now() + 120_000).toISOString(),
    });
  if (action === "heartbeat") {
    const { metadata, capabilities } = JSON.parse(body);
    if (metadata?.browser_profile)
      profileKeys.add(metadata.browser_profile.public_key);
    caps.set(target, capabilities);
    return json({ metadata: { browser_profile_id: profile } });
  }
  if (action === "jobs" && method === "wakeups") {
    opens++;
    streams.add(target);
    wakeup = res;
    res.on("close", () => streams.delete(target));
    return res
      .writeHead(200, { "Content-Type": "text/event-stream" })
      .write(": opened\n\n");
  }
  if (action === "jobs" && method.startsWith("claim") && ++claims === 1)
    return json({
      job: {
        job_id: "workspace-test",
        target_id: target,
        provider_node_id: target,
        tool_name: "read",
        arguments: JSON.stringify({ path: "/workspace", view: "entries" }),
        route: {},
        claim_token: "test-only",
        revision: 1,
        status: "claimed",
      },
    });
  if (
    action === "jobs" &&
    method === "workspace-test" &&
    path.endsWith("/finish")
  ) {
    assert.equal(JSON.parse(body).status, "succeeded");
    pendingFinish = res;
    return;
  }
  res.writeHead(204).end();
});
const dir = await mkdtemp(join(tmpdir(), "morphz-extension-restart-"));
const path = join(dir, "extension/browser-extension-qa");
execFileSync(process.execPath, [
  "scripts/browser-extension-build.mjs",
  "--fixture",
  "--out-dir",
  join(dir, "extension"),
]);
const channel = process.env.MZ_ENGINE === "edge" ? "msedge" : "chromium";
let context;
server.listen(0, "127.0.0.1");
await once(server, "listening");
const url = "http://127.0.0.1:" + server.address().port;
async function start() {
  context = await chromium.launchPersistentContext(join(dir, "profile"), {
    channel,
    headless: true,
    args: [
      "--disable-extensions-except=" + path,
      "--load-extension=" + path,
      "--use-mock-keychain",
      "--no-default-browser-check",
    ],
  });
  context.setDefaultTimeout(7000);
  const worker =
    context.serviceWorkers()[0] ??
    (await context.waitForEvent("serviceworker", { timeout: 12000 }));
  const id = new URL(worker.url()).hostname;

  const saved = () =>
    worker.evaluate(
      async () =>
        (await chrome.storage.local.get("morphz:resume-workspace"))[
          "morphz:resume-workspace"
        ]?.value?.binding?.node_id,
    );
  const front =
    context.pages().find((page) => !page.url().includes("browser-connector")) ??
    (await context.newPage());
  const popup = async () => {
    const opened = context.waitForEvent("page");
    await worker.evaluate(
      (url) => chrome.tabs.create({ active: false, url }),
      new URL("popup.html", worker.url()).href,
    );
    return opened;
  };
  const state = (value) =>
    front.evaluate(
      ({ id, value }) =>
        chrome.runtime.sendMessage(id, {
          type: "workspace-state",
          ...value,
          name: "工作区",
        }),
      { id, value },
    );
  const bind = (value) =>
    front.evaluate(async (value) => {
      await identity.browserSessionBinding(value.scope, value.binding);
      sessionStorage.setItem(
        "morphz:active-browser-workspace",
        JSON.stringify(value),
      );
    }, value);
  const docs = () =>
    context
      .pages()
      .filter((page) => page.url().includes("/browser-connector.html"));
  return { worker, saved, front, popup, state, bind, docs };
}
async function stop() {
  await context.close();
  context = null;
  await expect.poll(() => streams.size).toBe(0);
}
try {
  let app = await start();
  await app.front.goto(url);
  await app.bind(first);
  assert.deepEqual(await app.state(first), { paired: false, connected: false });
  const popup = await app.popup();
  await popup.getByRole("button", { name: "连接浏览器工作区" }).click();
  await expect.poll(app.saved, { timeout: 10000 }).toBe(first.binding.node_id);
  assert.deepEqual(await app.state(first), { paired: true, connected: true });
  assert.deepEqual(caps.get(first.binding.node_id), [
    "run_program",
    "browser_use",
  ]);
  // Another identity and a forged binding must never start an Edge worker.
  assert.equal((await app.state(work("b", "other"))).paired, false);
  assert.equal(
    (
      await app.state({
        ...first,
        binding: {
          ...first.binding,
          profile_id: "browser-profile-" + "2".repeat(64),
        },
      })
    ).paired,
    false,
  );
  await app.state(work("e"));
  await app.bind(second);
  await app.state(second);
  await expect.poll(app.saved).toBe(second.binding.node_id);
  assert.equal(opens, 2);
  assert.equal(profileKeys.size, 1);
  assert.equal(app.docs().length, 1);
  for (const workspace of [second, first, second])
    assert.equal((await app.state(workspace)).connected, true);
  assert.equal(opens, 2);
  await app.bind(third);
  await app.state(third);
  await expect.poll(app.saved).toBe(third.binding.node_id);
  await expect
    .poll(() => [...streams].sort())
    .toEqual([second.binding.node_id, third.binding.node_id]);
  assert.equal(app.docs().length, 1);
  assert.equal(claims, 0);
  await app.front.close();
  assert.equal(streams.size, 2);
  await stop();

  // Only the most recent verified binding comes back, without the Web App.
  app = await start();
  await expect
    .poll(() => [...streams], { timeout: 12000 })
    .toEqual([third.binding.node_id]);
  assert.equal(app.docs().length, 1);
  assert.equal(claims, 0);
  assert.ok(!app.front.url().startsWith(url));
  await app.docs()[0].close();
  await expect.poll(app.saved).toBeUndefined();
  await stop();
  app = await start();
  assert.equal(await app.saved(), undefined);
  await app.front.goto(url);
  assert.deepEqual(await app.state(third), { paired: false, connected: false });
  assert.equal(app.docs().length, 0);
  await app.bind(first);
  await (
    await app.popup()
  )
    .getByRole("button", { name: "连接浏览器工作区" })
    .click();
  await expect.poll(app.saved).toBe(first.binding.node_id);
  await app.bind(second);
  await app.state(second);
  await expect.poll(app.saved).toBe(second.binding.node_id);
  const many = await app.popup();
  const disconnect = many.getByRole("button", {
    name: "断开此浏览器的全部工作区",
  });
  await expect(disconnect).toBeVisible();
  wakeup.write("event: ready\ndata: {}\n\n");
  await expect.poll(() => !!pendingFinish).toBe(true);
  await disconnect.click();
  await expect.poll(app.saved).toBeUndefined();
  assert.equal(app.docs().length, 1);
  assert.equal(pendingFinish.destroyed, false);
  pendingFinish.writeHead(204).end();
  await expect.poll(() => app.docs().length).toBe(0);
  await expect.poll(() => streams.size).toBe(0);
  const reconnect = many.getByRole("button", { name: "连接浏览器工作区" });
  await reconnect.click();
  await expect.poll(app.saved).toBe(second.binding.node_id);
  await expect.poll(() => app.docs().length).toBe(1);
  const toggle = await app.popup();
  const closed = app.docs()[0].waitForEvent("close");
  await toggle.getByRole("button", { name: "断开工作区", exact: true }).click();
  await closed;
  const reopen = toggle.getByRole("button", { name: "连接浏览器工作区" });
  await expect(reopen).toBeVisible();
  // A late workspace broadcast can land between pointer-down and pointer-up.
  // If this presentation is unchanged it must keep the same actionable DOM.
  const button = await reopen.elementHandle();
  const rect = await button.boundingBox();
  await toggle.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2);
  await toggle.mouse.down();
  await app.worker.evaluate(() =>
    chrome.runtime
      .sendMessage({ type: "destinations-changed" })
      .catch(() => {}),
  );
  await toggle.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  assert.equal(await button.evaluate((el) => el.isConnected), true);
  await toggle.mouse.up();
  await expect.poll(app.saved).toBe(second.binding.node_id);
  await stop();
  principal = "another-account";
  const before = opens;
  app = await start();
  await expect.poll(() => app.docs().length, { timeout: 9000 }).toBe(1);
  await expect.poll(app.saved).toBeUndefined();
  assert.equal(opens, before);
  assert.equal(profileKeys.size, 1);
  console.log(
    "PASS",
    channel,
    "same-profile handoff, storage validation, single pinned page, startup without Web App, drain pending receipts, close and account revocation",
  );
} finally {
  await context?.close();
  server.closeAllConnections();
  server.close();
  await rm(dir, { recursive: true, force: true });
}
