import { chromium, expect } from "@playwright/test";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
import {
  liveBrowserProvider,
  verifyParallelQuotes,
} from "./browser-model-probe.mjs";
const model = process.argv.includes("--model") && liveBrowserProvider();
const standalone = process.argv.includes("--standalone-view");
const releaseConnection = process.argv.includes("--release-connection");
assert.ok(
  !releaseConnection ||
    (!model && !standalone && !process.argv.includes("--parallel")),
);
assert.ok(!standalone || !model);
let viewAt;
const path = resolve(
  releaseConnection ? "dist/browser-extension" : "dist/browser-extension-qa",
);
const root = mkdtempSync(join(tmpdir(), "browser-extension-qa-"));
const engine = process.env.MZ_ENGINE === "edge" ? "msedge" : "chromium";
const id = "pbnclfhggfiijhlpkcjpkkachoaenabd";
const args = [
  "--disable-extensions-except=" + path,
  "--load-extension=" + path,
  "--use-mock-keychain",
  "--no-default-browser-check",
  // Only in a disposable profile on our loopback fixture. Drive the browser
  // toolbar over Playwright's pipe so Chromium applies activeTab itself.
  ...(releaseConnection ? ["--enable-unsafe-extension-debugging"] : []),
];
const launch = () =>
  chromium.launchPersistentContext(root, {
    channel: engine,
    headless: true,
    acceptDownloads: true,
    args,
    viewport: { width: 1080, height: 760 },
  });
let context = await launch();

const { profileActualTransportFixture } =
  await import("../tests/profile-actual-transport-fixture.ts");
let exports = 0;
const parallel = standalone || !!model || process.argv.includes("--parallel");
const arrivals = new Map();

function releasePages() {
  for (const [amount, response] of arrivals) {
    if (!response.writableEnded)
      response.end(
        (standalone
          ? `<title>独立报价 ${amount}</title>
            <style>
              body{padding:12vh 10vw;font:36px system-ui;color:#183041}
              small{font-size:32px;color:#546979}
              h2{font-size:84px;margin:22px 0 56px}
              input{display:block;margin-top:16px;padding:20px 26px;font:inherit;width:90%;
                color:inherit;border:2px solid #9baeba;border-radius:14px}
              input:focus{outline:4px solid #018c93}
            </style>
            <small>供应商 ${String.fromCharCode(amount + 24)}</small>
            <h2>¥ ${amount}.00</h2>品类`
          : "<title>独立报价</title>") +
          '<input aria-label="品类"><output></output>' +
          (model ? "<button>当前报价 " + amount + "</button>" : ""),
      );
  }
}

const servers = [41, 42, 43].map((amount) =>
  createServer((req, res) => {
    if (req.url === "/favicon.ico") return res.writeHead(204).end();
    if (req.url === "/quote.csv") {
      res.writeHead(200, { "Content-Type": "text/csv" });
      exports++;
      res.end("name,total\nMorphz," + amount + "\n");
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html;charset=UTF-8" });
    if (parallel) {
      console.log("arrived", amount);
      arrivals.set(amount, res);
      return;
    }
    res.end(
      '<title>采购</title><input aria-label="品类"><button onclick="document.querySelector(\'output\').textContent=document.querySelector(\'input\').value">查询</button><output></output><a href="/quote.csv">报价</a><input type="file" aria-label="上传" onchange="document.title=this.files[0].name"><input type="file" aria-label="汇总文件" onchange="document.title=this.files[0].name">',
    );
  }),
);
for (const server of servers) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
}
const sites = servers.map(
  (server) => "http://127.0.0.1:" + server.address().port,
);
const site = sites[0];
let computed = false;
let fixture,
  stage = 0,
  front,
  connector;
const rows = () =>
  fixture.sql(
    "SELECT status, output, error, arguments FROM edge_execution_commands WHERE tool_name='browser_use' ORDER BY created_at,job_id",
  );
try {
  const service =
    context.serviceWorkers()[0] ??
    (await context.waitForEvent("serviceworker", { timeout: 10000 }));
  service.on("console", (m) => console.log(m.text().slice(0, 130)));
  assert.ok(service.url().includes(id));
  // Playwright is attached to every page. Count the extension's own API calls.
  if (releaseConnection)
    assert.equal(
      await service.evaluate(() => typeof globalThis.qa),
      "undefined",
    );
  else
    await service.evaluate(() => {
      globalThis.debugAttempts = 0;
      const attach = chrome.debugger.attach.bind(chrome.debugger);
      chrome.debugger.attach = (...args) => {
        globalThis.debugAttempts++;
        return attach(...args);
      };
    });
  fixture = await profileActualTransportFixture({
    browserOnly: true,
    ...(model
      ? { realProvider: model, evalCallableTools: model.onlyTools }
      : {}),
    deterministicTool(request) {
      const wire = JSON.stringify(request.messages);
      if (!wire.includes("MZ_EXTENSION_PURCHASE"))
        return { text: "MZ_EXT_READY" };
      if (parallel) {
        const calls = rows();
        if (standalone && (stage === 1 || stage === 2)) {
          viewAt = fixture.requests.length;
          fixture.hold("MZ_EXTENSION_PURCHASE");
        }
        if (standalone && stage === 2) {
          stage++;
          return [0, 2].map((i) => {
            const site = sites[i];
            const observed = JSON.parse(
              calls.filter((r) => JSON.parse(r.arguments).site === site).at(-1)
                .output,
            );
            return {
              name: "browser_use",
              arguments: {
                site,
                purpose: "并行核价",
                mode: "interact",
                pageId: observed.page.pageId,
                epoch: observed.page.epoch,
                command: {
                  type: "fill",
                  snapshotId: observed.snapshotId,
                  ref: observed.elements[0].ref,
                  value: "自动核对 " + (41 + i),
                },
              },
            };
          });
        }
        if (standalone && stage >= 3) {
          const last = JSON.parse(calls.at(-1).output);
          const next = stage++;
          if (next > 4) return { text: "MZ_VIEW_DONE" };
          const page = last.pages?.[0];
          return {
            name: "browser_use",
            arguments: {
              site: sites[1],
              purpose: "并行核价",
              mode: "interact",
              ...(next === 3
                ? { command: { type: "pages" } }
                : {
                    pageId: page.pageId,
                    epoch: page.epoch,
                    command: { type: "snapshot", name: "品类" },
                  }),
            },
          };
        }
        if (
          stage > 0 &&
          calls.filter((r) => r.output).length <
            Math.min(stage * 3, 9 + Math.max(0, stage - 3) * 2)
        ) {
          console.log(
            "early response",
            stage,
            calls.map((r) => r.status),
          );
          return { text: "MZ_PENDING" };
        }
        if (stage >= 5) return { text: "MZ_PARALLEL_DONE" };
        const commands = sites
          .map((site, i) => {
            const record = calls
              .filter((r) => JSON.parse(r.arguments).site === site)
              .at(-1);
            const last = record?.output && JSON.parse(record.output);
            if (stage > 2 && i === 0) return null;
            const page = last?.page;
            const cmd = [
              () => ({ type: "open", url: site + "/" }),
              () => ({ type: "snapshot", name: "品类" }),
              () => ({ type: "wait", name: "Ready", timeoutMs: 7900 }),
              () => ({ type: "snapshot", name: "品类" }),
              () => ({
                type: "fill",
                snapshotId: last.snapshotId,
                ref: last.elements[0].ref,
                value: "quote-" + i,
              }),
            ][stage]();
            return {
              name: "browser_use",
              arguments: {
                site,
                mode: "interact",
                purpose: "并行核价",
                command: cmd,
                ...(stage > 0
                  ? { pageId: page?.pageId, epoch: page?.epoch }
                  : {}),
              },
            };
          })
          .filter(Boolean);
        console.log("start concurrent batch", stage, commands.length);
        stage++;
        return commands;
      }
      if (!stage)
        console.log(
          "wire offers browser",
          JSON.stringify(request.tools ?? "").includes("browser_use"),
        );
      const last = rows().at(-1);
      const data = last?.output && JSON.parse(last.output);
      console.log(
        "step",
        stage,
        last?.status,
        last?.error?.slice(0, 100),
        JSON.stringify(data)?.slice(0, 160),
      );
      if (
        stage > 0 &&
        (last?.status !== "succeeded" || data?.unknown || data?.rejected)
      )
        return { text: "MZ_EXT_STOP" };
      const ref = () => ({
        snapshotId: data.snapshotId,
        ref: data.elements[0].ref,
      });
      const commands = [
        () => ({ type: "open", url: site + "/" }),
        () => ({ type: "snapshot", name: "品类" }),
        () => ({ type: "fill", ...ref(), value: "麦茶" }),
        () => ({ type: "snapshot", name: "查询" }),
        () => ({ type: "click", ...ref() }),
        () => ({ type: "snapshot", name: "报价" }),
        () => ({
          type: "collect",
          ...ref(),
          name: "price.csv",
          url: site + "/quote.csv",
        }),
        () => ({ type: "snapshot", name: "上传" }),
        () => ({
          type: "upload",
          ...ref(),
          file: JSON.parse(rows()[6].output).artifact.file,
        }),
        ...sites.slice(1).flatMap((origin) => [
          () => ({ type: "open", url: origin + "/" }),
          () => ({ type: "snapshot", name: "报价" }),
          () => ({
            type: "collect",
            ...ref(),
            name: "quote.csv",
            url: origin + "/quote.csv",
          }),
        ]),
      ];
      // Return to the original tab after computing across sites. This file
      // was produced in the browser workspace, not collected by the extension.
      let original;
      if (computed) {
        const run = fixture.sql(
          "SELECT output FROM edge_execution_commands WHERE tool_name='run_program' LIMIT 1",
        )[0];
        const product = JSON.parse(run.output).files[0];
        original = JSON.parse(rows()[8].output).page;
        commands.push(
          () => ({ type: "snapshot", name: "汇总文件" }),
          () => ({
            type: "upload",
            ...ref(),
            file: "browser:" + product.path,
            version: product.sha256,
          }),
        );
      }
      if (stage >= commands.length) {
        if (computed) return { text: "MZ_EXTENSION_OK" };
        const inputs = [6, 11, 14].map((index, i) => ({
          name: "quote" + i,
          path: JSON.parse(rows()[index].output).artifact.path,
        }));
        computed = true;
        return {
          name: "run_program",
          arguments: {
            language: "javascript",
            inputs,
            outputs: ["comparison.txt"],
            source:
              'const total=["quote0","quote1","quote2"].reduce((sum,f)=>sum+Number(new TextDecoder().decode(files.read(f,0,files.size(f))).trim().split(",").pop()),0);files.write("comparison.txt",String(total));({total})',
          },
        };
      }
      const command = commands[stage++]();
      return {
        name: "browser_use",
        arguments: {
          site:
            computed || stage <= 9 ? site : stage <= 12 ? sites[1] : sites[2],
          mode:
            command.type === "collect"
              ? "download"
              : command.type === "upload"
                ? "upload"
                : "interact",
          purpose: "查询试验报价",
          command,
          ...(command.type !== "open" && (original || data?.page)
            ? {
                pageId: (original ?? data.page).pageId,
                epoch: (original ?? data.page).epoch,
              }
            : {}),
        },
      };
    },
  });
  front = context.pages()[0] ?? (await context.newPage());
  await front.goto(fixture.origin);
  const input = front.getByLabel("AI 输入内容");
  await expect(input).toBeVisible({ timeout: 15000 });
  await input.fill(
    model ? "只回复 MZ_EXT_READY，无需使用工具。" : "MZ_START_BROWSER",
  );
  await input.press("Enter");
  await expect(
    front.getByText("MZ_EXT_READY", { exact: true }).last(),
  ).toBeVisible({ timeout: 28000 });
  await front.waitForFunction(() =>
    sessionStorage.getItem("morphz:active-browser-workspace"),
  );
  const binding = await front.evaluate(() =>
    sessionStorage.getItem("morphz:active-browser-workspace"),
  );
  assert.ok(binding, "workspace missing");
  const { scope, binding: address } = JSON.parse(binding);
  assert.match(address.profile_id, /^browser-profile-[0-9a-f]{64}$/);
  const controlAvailable = () => {
    const [row] = fixture.sql(
      "SELECT capabilities_json, metadata_json FROM execution_targets WHERE id = ?",
      address.target_id,
    );
    assert.equal(
      JSON.parse(row.metadata_json).browser_profile_id,
      address.profile_id,
    );
    const capabilities = JSON.parse(row.capabilities_json);
    for (const tool of ["read", "write", "run_program"])
      assert.ok(capabilities.includes(tool));
    assert.ok(!capabilities.includes("computer_use"));
    return capabilities.includes("browser_use");
  };
  assert.equal(controlAvailable(), false);
  const picker = async (control, step) => {
    if (model || parallel) return;
    await front.bringToFront();
    await front
      .getByRole("button", { name: "默认执行节点", exact: true })
      .click();
    const menu = front.getByRole("menu", { name: "执行节点选项" });
    const item = menu.getByRole("menuitemradio", {
      name: "当前浏览器",
      exact: true,
    });
    await expect(item).toHaveCount(1);
    await expect(item).toContainText(control ? "可控制网页" : "仅沙盒");
    if (process.env.MZ_EVIDENCE)
      await menu.screenshot({
        path: join(
          process.env.MZ_EVIDENCE,
          "picker-" + engine + "-" + step + ".png",
        ),
      });
    await front.keyboard.press("Escape");
    await expect(menu).toBeHidden();
  };
  await picker(false, "sandbox");
  const checkWorkspace = (page, create) =>
    page.evaluate(
      async ({ scope, create }) => {
        const digest = await crypto.subtle.digest(
          "SHA-256",
          new TextEncoder().encode(scope),
        );
        const name = Array.from(new Uint8Array(digest), (n) =>
          n.toString(16).padStart(2, "0"),
        ).join("");
        const origin = await navigator.storage.getDirectory();
        const edge = await origin.getDirectoryHandle("morphz-browser-edge");
        const root = await edge.getDirectoryHandle(name);
        const handle = await root.getFileHandle("before-extension.txt", {
          create,
        });
        if (create) {
          const writer = await handle.createWritable();
          await writer.write("workspace-before-control");
          await writer.close();
        }
        return (await handle.getFile()).text();
      },
      { scope, create },
    );
  await checkWorkspace(front, true);
  const session = fixture.sql(
    "SELECT id FROM sessions ORDER BY created_at DESC LIMIT 1",
  )[0];
  console.log("session yes", !!session);
  if (!releaseConnection) {
    const permission = await fixture.setSessionPermission(
      session.id,
      "full_access",
    );
    assert.ok(permission.ok);
  }
  await front.bringToFront();
  const activeSockets = releaseConnection
    ? fixture.trackBrowserViewSockets()
    : undefined;
  const toolbar = releaseConnection
    ? await context.browser().newBrowserCDPSession()
    : undefined;
  const popupURL = "chrome-extension://" + id + "/popup.html";
  const openPopup = async () => {
    if (toolbar) {
      assert.equal(new URL(front.url()).origin, fixture.origin);
      const { targetInfos } = await toolbar.send("Target.getTargets", {
        filter: [{ type: "tab" }],
      });
      const candidates = targetInfos.filter((t) => t.url === front.url());
      assert.equal(candidates.length, 1);
      await toolbar.send("Extensions.triggerAction", {
        id,
        targetId: candidates[0].targetId,
      });
    }
    const next = context.waitForEvent("page");
    await service.evaluate(
      (url) => chrome.tabs.create({ active: false, url }),
      popupURL,
    );
    const popup = await next;
    await popup.waitForLoadState();
    return popup;
  };
  const popup = await openPopup();
  const pair = popup.getByRole("button", { name: "连接浏览器工作区" });
  await expect(pair).toBeVisible();
  if (process.env.MZ_EVIDENCE)
    await popup.locator("body").screenshot({
      path: join(process.env.MZ_EVIDENCE, "popup-" + engine + ".png"),
    });
  const opened = context.waitForEvent("page", { timeout: 6000 });
  context.on("page", (p) => {
    p.on("pageerror", (e) => console.log("error", e.message.slice(0, 140)));
    p.on("console", (m) => {
      if (m.type() === "error")
        console.log("console", m.text().split("#")[0].slice(0, 120));
    });
  });
  await pair.click();
  connector = await opened;
  console.log("opened");
  await expect(
    connector.getByRole("heading", { name: "浏览器工作区已连接" }),
  ).toBeVisible({ timeout: 13000 });
  console.log("connected");
  await expect.poll(controlAvailable).toBe(true);
  await picker(true, "controlled");
  assert.equal(
    await checkWorkspace(connector, false),
    "workspace-before-control",
  );
  if (activeSockets) await expect.poll(activeSockets).toBe(1);
  if (!model && !parallel) {
    // Disconnect from the UI and reconnect without restarting the extension.
    // A stale connection must not survive the loss of the operator channel.
    await front.bringToFront();
    const toggle = await openPopup();
    const closed = connector.waitForEvent("close", { timeout: 6000 });
    await toggle.getByRole("button", { name: "断开工作区" }).click();
    await closed;
    await expect.poll(controlAvailable, { timeout: 12000 }).toBe(false);
    await picker(false, "disconnected");
    assert.equal(
      await checkWorkspace(front, false),
      "workspace-before-control",
    );
    if (activeSockets) await expect.poll(activeSockets).toBe(0);
    const reconnect = toggle.getByRole("button", { name: "连接浏览器工作区" });
    await expect(reconnect).toBeVisible({ timeout: 6000 });
    const replacement = context.waitForEvent("page", { timeout: 6000 });
    await reconnect.click();
    connector = await replacement.catch(async (error) => {
      if (!toggle.isClosed())
        console.error(
          "Reconnection failed",
          await toggle.locator("output").textContent(),
        );
      throw error;
    });
    await expect(
      connector.getByRole("heading", { name: "浏览器工作区已连接" }),
    ).toBeVisible({ timeout: 13000 });
    assert.equal(service, context.serviceWorkers()[0]);
    await expect.poll(controlAvailable).toBe(true);
    assert.equal(
      await checkWorkspace(connector, false),
      "workspace-before-control",
    );
    console.log(
      "PASS",
      engine,
      "disconnect and immediately reconnect same workspace",
    );
  }
  const nodes = fixture.sql(
    "SELECT capabilities_json FROM execution_targets WHERE id LIKE 'browser-edge-%'",
  );
  assert.equal(nodes.length, 1);
  assert.ok(JSON.stringify(nodes).includes("browser_use"));
  if (!model && !releaseConnection) {
    await input.fill("MZ_EXTENSION_PURCHASE");
    await input.press("Enter");
    await expect
      .poll(() => rows().length, { timeout: 15000 })
      .toBeGreaterThan(0);
    if (!standalone) await front.close();
  }
  if (releaseConnection) {
    await expect.poll(activeSockets).toBe(1);
    await front.close();
    await context.close();
    await expect.poll(activeSockets).toBe(0);
    context = await launch();
    await expect.poll(activeSockets, { timeout: 15000 }).toBe(1);
    const restored = context
      .pages()
      .filter((page) =>
        page.url().startsWith(fixture.origin + "/browser-connector.html#"),
      );
    assert.equal(restored.length, 1);
    assert.equal(
      context.pages().some((page) => page.url() === fixture.origin + "/"),
      false,
    );
    await expect(
      restored[0].getByRole("heading", { name: "浏览器工作区已连接" }),
    ).toBeVisible();
    assert.equal(
      await checkWorkspace(restored[0], false),
      "workspace-before-control",
    );
    assert.equal(controlAvailable(), true);
    await restored[0].close();
    await expect.poll(activeSockets).toBe(0);
    assert.equal(rows().length, 0);
    console.log(
      "PASS",
      engine,
      "production toolbar, activeTab, browser restart without chat, same workspace and control, sockets 1/0/1/0/1/0",
    );
  } else if (model) {
    await verifyParallelQuotes({
      input,
      front,
      sites,
      arrivals,
      rows,
      releasePages,
      context,
      service,
    });
    console.log(
      "PASS",
      engine,
      model.model,
      "concurrent tasks, three quotes, correct form values and total 126",
    );
  } else if (standalone) {
    await expect.poll(() => arrivals.size, { timeout: 8000 }).toBe(3);
    releasePages();
    await expect.poll(() => viewAt, { timeout: 18000 }).toBeDefined();
    await fixture.waitRequest("MZ_EXTENSION_PURCHASE", viewAt);
    assert.equal(rows().filter((r) => r.status === "succeeded").length, 6);
    assert.equal(await service.evaluate(() => globalThis.debugAttempts), 0);
    const tabs = sites.map((s) =>
      context.pages().find((p) => p.url() === s + "/"),
    );
    const { runStandaloneView } = await import("./browser-standalone-view.mjs");
    await runStandaloneView({
      context,
      front,
      tabs,
      engine,
      async continueOtherTabs() {
        const since = fixture.requests.length;
        fixture.release("MZ_EXTENSION_PURCHASE");
        await fixture.waitRequest("MZ_EXTENSION_PURCHASE", since);
        assert.equal(rows().filter((r) => r.status === "succeeded").length, 8);
      },
    });
    fixture.release("MZ_EXTENSION_PURCHASE");
    await expect(
      front.getByText("MZ_VIEW_DONE", { exact: true }).last(),
    ).toBeVisible({ timeout: 25000 });
    const history = rows();
    assert.equal(history.filter((r) => r.status === "succeeded").length, 10);
    const resumed = JSON.parse(history.at(-1).output);
    const before = JSON.parse(
      history.filter((r) => JSON.parse(r.arguments).site === sites[1])[1]
        .output,
    );
    assert.equal(resumed.page.pageId, before.page.pageId);
    assert.notEqual(resumed.page.epoch, before.page.epoch);
    assert.equal(resumed.page.controller, "agent");
    assert.equal(await tabs[1].locator("input").inputValue(), "人工核对 42");
    console.log(
      "PASS",
      engine,
      "three standalone tabs, two autonomous fills during operator takeover, returned to same task with fresh observation",
    );
  } else if (parallel) {
    await expect.poll(() => arrivals.size, { timeout: 7000 }).toBe(3);
    assert.equal(rows().filter((row) => row.status === "succeeded").length, 0);
    releasePages();
    await expect.poll(() => rows().length, { timeout: 15000 }).toBe(9);
    const tabs = sites.map((site) =>
      context.pages().find((p) => p.url() === site + "/"),
    );
    const busy = () =>
      service.evaluate(async (sites) => {
        const pages = await Promise.all(
          sites.map(async (site) => {
            const [tab] = (
              await chrome.tabs.query({ url: "http://127.0.0.1/*" })
            ).filter((t) => t.url === site + "/");
            return tab && qa.forTab(tab.id);
          }),
        );
        return pages.map((p) => p?.busy || null);
      }, sites);
    await expect
      .poll(async () => (await busy()).filter(Boolean).length, {
        timeout: 4500,
        intervals: [50, 100, 180],
      })
      .toBe(3);
    await service.evaluate(async (site) => {
      const [tab] = (
        await chrome.tabs.query({ url: "http://127.0.0.1/*" })
      ).filter((t) => t.url === site + "/");
      await qa.human(tab.id, "take");
    }, sites[0]);
    await tabs[0].locator("input").fill("作者保留");
    await Promise.all(
      tabs.map((p) =>
        p.evaluate(() => {
          const b = document.createElement("button");
          b.textContent = "Ready";
          document.body.append(b);
        }),
      ),
    );
    await expect
      .poll(() => rows().filter((r) => r.output).length, { timeout: 18000 })
      .toBe(13);
    const result = await Promise.all(
      tabs.map((p) => p.locator("input").inputValue()),
    );
    assert.deepEqual(result, ["作者保留", "quote-1", "quote-2"]);
    assert.equal(await service.evaluate(() => globalThis.debugAttempts), 0);
    console.log(
      "PASS",
      engine,
      "one provider turn, three concurrent requests, three active waits, manual takeover isolated",
      result,
    );
  } else {
    await expect
      .poll(() => rows().filter((r) => r.output).length, { timeout: 50000 })
      .toBe(17);
    await expect
      .poll(
        () =>
          fixture.sql(
            "SELECT status,output,error FROM edge_execution_commands WHERE tool_name='run_program' LIMIT 1",
          )[0]?.output,
        { timeout: 18000 },
      )
      .toContain("126");
    assert.equal(rows().filter((r) => r.status === "succeeded").length, 17);
    const tab = context.pages().find((p) => p.url() === site + "/");
    assert.equal(await tab.locator("output").innerText(), "麦茶");
    assert.equal(await service.evaluate(() => globalThis.debugAttempts), 0);
    const result = JSON.parse(rows()[14].output);
    assert.equal(result.artifact.bytes, 21);
    assert.equal(JSON.parse(rows()[8].output).page.title, "price.csv");
    assert.equal(JSON.parse(rows()[8].output).uploaded.bytes, 21);
    assert.equal(await tab.title(), "comparison.txt");
    assert.equal(JSON.parse(rows().at(-1).output).uploaded.bytes, 3);
    assert.equal(
      await tab.getByLabel("汇总文件").evaluate((el) => el.files[0].text()),
      "126",
    );
    assert.equal(
      await tab
        .getByLabel("上传", { exact: true })
        .evaluate((el) => el.files[0].name),
      "price.csv",
    );
    assert.equal(exports, 3);
    console.log(
      "PASS",
      engine,
      "real Runtime, 17 browser actions across 3 websites, Web closed, CSV and versioned workspace upload, JS comparison total 126, no debugger",
    );
  }
} catch (error) {
  releasePages();
  console.log("FAILED", String(error).slice(0, 420));
  if (fixture) {
    console.log("calls", fixture.requests.length);
    console.log(
      fixture.sql(
        "SELECT tool_name,status FROM execution_jobs ORDER BY created_at DESC LIMIT 5",
      ),
    );
    console.log(
      rows()
        .slice(-1)
        .map((r) => [
          r.status,
          r.error?.slice(0, 140),
          r.output?.slice(0, 140),
        ]),
    );
  }
  for (const p of context.pages().slice(-4))
    console.log(
      p.url().split("#")[0].slice(0, 83),
      (
        await p
          .locator("body")
          .innerText({ timeout: 1000 })
          .catch(() => "")
      ).slice(-176),
    );
  process.exitCode = 1;
} finally {
  await context.close();
  await fixture?.close();
  servers.forEach((server) => server.close());
  rmSync(root, { recursive: true, force: true });
}
