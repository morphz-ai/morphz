// Temporary MV3 extension. Only the in-process HTTP fixture has a host grant.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "@playwright/test";
import { build } from "esbuild";

const report = Promise.withResolvers();
const site = createServer(async (request, res) => {
  if (request.url === "/report" && request.method === "POST") {
    let json = "";
    for await (const data of request) json += data;
    res.end("ok");
    report.resolve(JSON.parse(json));
    return;
  }
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.end(
    '<input><button>写入</button><output></output><script>document.querySelector("button").onclick=()=>document.querySelector("output").textContent=document.querySelector("input").value</script>',
  );
});
const dir = await mkdtemp(join(tmpdir(), "morphz-extension-test-"));
const profile = await mkdtemp(join(tmpdir(), "morphz-extension-profile-"));
let child;
let timer;
try {
  await new Promise((resolve) => site.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + site.address().port;
  await writeFile(
    join(dir, "manifest.json"),
    JSON.stringify({
      manifest_version: 3,
      name: "Morphz driver probe",
      version: "1.0",
      permissions: ["scripting", "debugger"],
      host_permissions: ["http://127.0.0.1/*"],
      background: { service_worker: "worker.js" },
    }),
  );
  await build({
    stdin: {
      resolveDir: process.argv[2],
      contents: `
      import { connect, ExtensionTransport } from "puppeteer-core/lib/puppeteer/puppeteer-core-browser.js";
      globalThis.check = async function(url) {
        const tabs = (await chrome.tabs.query({url: "http://127.0.0.1/*"}))
          .filter(tab => tab.url === url);
        if (tabs.length !== 1) throw Error("Unexpected test tab");
        const [{id}] = tabs;
        const [content] = await chrome.scripting.executeScript({
          target: {tabId: id},
          func: () => {
            document.querySelector("input").value = "普通操作";
            document.querySelector("button").click();
            return document.querySelector("output").textContent;
          }
        });
        const attached = async () => (await chrome.debugger.getTargets())
          .some(target => target.tabId === id && target.attached);
        const attachedBefore = await attached();
        const client = await connect({transport: await ExtensionTransport.connectTab(id), defaultViewport: null, protocolTimeout: 5000});
        try {
          const [page] = await client.pages();
          page.setDefaultTimeout(5000);
          await page.locator("input").fill("调试操作");
          await page.locator("button").click();
          return {content: content.result, attachedBefore, debug: await page.$eval("output", el=>el.textContent)};
        } finally {
          await client.disconnect();
        }
      }
      chrome.runtime.onInstalled.addListener(async () => {
        const origin = ${JSON.stringify(origin)};
        let report;
        try {
          async function ready(path) {
            const done = Promise.withResolvers();
            const listener = (id, info, tab) => {
              if (info.status === 'complete' && tab.url === origin + path) {
                chrome.tabs.onUpdated.removeListener(listener);
                done.resolve(id);
              }
            };
            chrome.tabs.onUpdated.addListener(listener);
            await chrome.tabs.create({url:origin+path});
            return done.promise;
          }
          const other = await ready('/other');
          await ready('/task');
          const result = await globalThis.check(origin+'/task');
          const [sibling] = await chrome.scripting.executeScript({target:{tabId:other},func:()=>document.querySelector('input').value});
          report = {...result, sibling:sibling.result, ua:navigator.userAgent};
        } catch(e) { report = {error: String(e)}; }
        await fetch(origin + '/report',{method:'POST',body:JSON.stringify(report)});
      });
      `,
    },
    platform: "browser",
    external: ["node:*", "@puppeteer/browsers"],
    target: "chrome130",
    bundle: true,
    outfile: join(dir, "worker.js"),
  });
  // Launch without any CDP client. A Playwright context attaches a debugger
  // before the extension can check the ordinary scripting path.
  child = spawn(
    chromium.executablePath(),
    [
      "--headless=new",
      "--no-first-run",
      "--no-default-browser-check",
      "--user-data-dir=" + profile,
      "--disable-extensions-except=" + dir,
      "--load-extension=" + dir,
      "about:blank",
    ],
    { stdio: "ignore" },
  );
  const exited = once(child, "exit");
  timer = setTimeout(
    () => report.reject(Error("extension probe timed out")),
    20000,
  );
  const result = await Promise.race([
    report.promise,
    exited.then(() => {
      throw Error("unexpected browser exit");
    }),
  ]);
  assert.equal(result.error, undefined);
  assert.equal(result.content, "普通操作");
  assert.equal(result.attachedBefore, false);
  assert.equal(result.debug, "调试操作");
  assert.equal(result.sibling, "");
  console.log({
    ...result,
    workerBytes: (await stat(join(dir, "worker.js"))).size,
  });
} finally {
  clearTimeout(timer);
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, "exit");
    child.kill();
    await exited;
  }
  site.close();
  await rm(profile, { recursive: true, force: true, maxRetries: 3 });
  await rm(dir, { recursive: true, force: true });
}
