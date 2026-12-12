import { expect } from "@playwright/test";
import assert from "node:assert/strict";
import { join } from "node:path";

// Only the browser's permission decision is simulated. Exercise the extension
// worker, request routing, session storage, badge and actual popup together.
export async function checkPopupPermissions({
  context,
  worker,
  owner,
  site,
  engine,
  tab,
  download,
  addr,
}) {
  const denied = await worker.evaluate(
    async ({ owner, site, download, addr }) => {
      const contains = chrome.permissions.contains;
      chrome.permissions.contains = (q) =>
        q.permissions?.includes("downloads")
          ? Promise.resolve(false)
          : contains.call(chrome.permissions, q);
      try {
        const run = (task) =>
          qa.sendBrowserJob({
            owner,
            job: crypto.randomUUID(),
            task: { purpose: "test", ...task },
          });
        const file = await run({
          site,
          command: download,
          mode: "download",
          ...addr,
        });
        const requests = await Promise.all(
          ["north", "south", "east", "north"].map((name) =>
            run({
              site: "https://" + name + ".example",
              mode: "interact",
              command: { type: "pages" },
            }),
          ),
        );
        return [file, ...requests].map((result) => result.reason);
      } finally {
        chrome.permissions.contains = contains;
      }
    },
    { owner, site, download, addr },
  );
  assert.deepEqual(denied, [
    "download_grant_required",
    ...Array(4).fill("grant_required"),
  ]);
  const badge = () => worker.evaluate(() => chrome.action.getBadgeText({}));
  assert.equal(await badge(), "4");
  await context.addInitScript(() => {
    if (
      location.protocol !== "chrome-extension:" ||
      location.pathname !== "/popup.html"
    )
      return;
    window.permissionDecisions = [];
    chrome.permissions.request = async (query) => {
      window.permissionDecisions.push(query);
      return true;
    };
  });
  const opened = context.waitForEvent("page");
  await worker.evaluate(
    async ({ tab, url }) => {
      await chrome.tabs.update(tab, { active: true });
      await chrome.tabs.create({ active: false, url });
    },
    { tab, url: new URL("popup.html", worker.url()).href },
  );
  const popup = await opened;
  try {
    const get = (name) => popup.getByRole("button", { name, exact: true });
    await expect(get("我来接管")).toBeVisible();
    await expect(get("允许跟踪下载")).toBeVisible();
    const status = await popup.evaluate(
      async (tab) =>
        (await chrome.runtime.sendMessage({ type: "status", tab })).data,
      tab,
    );
    assert.equal(status.pending.count, 4);
    if (process.env.MZ_EVIDENCE)
      await popup.locator("body").screenshot({
        path: join(process.env.MZ_EVIDENCE, "access-" + engine + ".png"),
      });
    await get("允许跟踪下载").click();
    await expect.poll(badge).toBe("3");
    await popup.evaluate(
      async (requestId) =>
        chrome.runtime.sendMessage({ type: "clear", requestId }),
      status.pending.id,
    );
    assert.equal(
      await badge(),
      "3",
      "stale dismissal did not remove another request",
    );
    const seen = [];
    for (const left of [2, 1, 0]) {
      const grant = popup.getByRole("button", { name: /^允许访问 / });
      await expect(grant).toBeVisible();
      const name = await grant.innerText();
      seen.push(name.slice("允许访问 ".length));
      if (left === 2 && process.env.MZ_EVIDENCE) {
        await popup.emulateMedia({ colorScheme: "dark" });
        await popup.locator("body").screenshot({
          path: join(process.env.MZ_EVIDENCE, "access-dark-" + engine + ".png"),
        });
      }
      if (left === 1) await get("暂不授权").click();
      else await grant.click();
      await expect(get(name)).toHaveCount(0);
      await expect.poll(badge).toBe(left ? String(left) : "");
    }
    assert.deepEqual([...seen].sort(), [
      "east.example",
      "north.example",
      "south.example",
    ]);
    assert.deepEqual(await popup.evaluate(() => window.permissionDecisions), [
      { permissions: ["downloads"] },
      ...[seen[0], seen[2]].map((host) => ({
        origins: ["https://" + host + "/*"],
        permissions: ["cookies"],
      })),
    ]);
    await expect(get("我来接管")).toBeVisible();
    await expect(popup.locator("#access")).toBeHidden();
    console.log(
      "PASS",
      engine,
      "task controls alongside queued grants, duplicate, stale dismissal and refusal",
    );
  } finally {
    await popup.close();
  }
}
