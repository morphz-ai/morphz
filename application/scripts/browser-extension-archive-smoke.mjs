// Test what a user loads after unzipping, in a fresh browser profile.
import { chromium, expect } from "@playwright/test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = await mkdtemp(join(tmpdir(), "morphz-archive-"));
const channel = process.env.MZ_ENGINE === "edge" ? "msedge" : "chromium";
let browser;
try {
  const stale = join(root, "browser-extension");
  await mkdir(stale);
  await writeFile(join(stale, "old.js"), "stale");
  const pack = () =>
    JSON.parse(
      execFileSync(
        process.execPath,
        ["scripts/package-browser-extension.mjs", "--out-dir", root],
        { encoding: "utf8" },
      ),
    );
  const release = pack();
  assert.deepEqual(pack(), release);
  execFileSync("/usr/bin/shasum", ["-a", "256", "-c", release.sums], {
    cwd: root,
  });
  const dir = join(root, "unpacked");
  execFileSync("/usr/bin/unzip", ["-q", release.name, "-d", dir], {
    cwd: root,
  });
  assert.ok(!(await readdir(dir)).includes("old.js"));
  browser = await chromium.launchPersistentContext(join(root, "profile"), {
    channel,
    headless: true,
    args: [
      "--disable-extensions-except=" + dir,
      "--load-extension=" + dir,
      "--use-mock-keychain",
      "--no-default-browser-check",
    ],
  });
  const worker =
    browser.serviceWorkers()[0] ??
    (await browser.waitForEvent("serviceworker", { timeout: 10000 }));
  const base = "chrome-extension://" + release.id + "/";
  assert.equal(worker.url(), base + "background.js");
  const state = await worker.evaluate(async () => ({
    manifest: chrome.runtime.getManifest(),
    qa: typeof globalThis.qa,
    granted: (await chrome.permissions.getAll()).permissions,
  }));
  assert.equal(state.qa, "undefined");
  assert.equal(state.manifest.name, "Morphz");
  assert.equal(
    release.name,
    "Morphz-Browser-" + state.manifest.version + ".zip",
  );
  for (const permission of ["downloads", "cookies"])
    assert.ok(!state.granted.includes(permission));
  const popup = await browser.newPage();
  await popup.goto(base + state.manifest.action.default_popup);
  await expect(
    popup.getByRole("heading", { name: "连接浏览器" }),
  ).toBeVisible();
  await expect(popup.locator("#status")).toHaveText("未连接");
  console.log(
    "PASS",
    channel,
    browser.browser().version(),
    release.name,
    release.sha256,
  );
} finally {
  await browser?.close();
  await rm(root, { recursive: true, force: true });
}
