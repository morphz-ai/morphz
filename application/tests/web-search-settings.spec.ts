import { expect, test } from "@playwright/test";
import { openSettings } from "./settings-helpers.js";

const route = "**/api/platform/web-search-settings";
const fakeKey = "fixture-key-not-a-real-provider-credential";

test("网页搜索配置按需加载；三个来源独立、Key 不回显，窄窗操作可达", async ({
  page,
}, info) => {
  let reads = 0;
  let writes = 0;
  page.on("request", (request) => {
    if (!request.url().endsWith("/api/platform/web-search-settings")) return;
    if (request.method() === "GET") reads++;
    if (request.method() === "POST") writes++;
  });
  await page.goto("/");
  await openSettings(page, "输入");
  expect(reads).toBe(0);
  const dialog = await openSettings(page, "网页搜索");
  const panel = dialog.getByRole("region", { name: "网页搜索设置" });
  for (const provider of ["Exa", "Firecrawl", "DeepSeek"]) {
    const toggle = panel.getByRole("switch", { name: `启用 ${provider}` });
    await expect(toggle).not.toBeChecked();
    await expect(toggle).toBeDisabled();
  }
  expect(reads).toBe(1);
  expect(writes).toBe(0);
  const firecrawl = panel.getByRole("region", {
    name: "Firecrawl",
    exact: true,
  });
  const toggle = firecrawl.getByRole("switch");
  await firecrawl
    .getByRole("button", { name: "配置 Firecrawl API Key" })
    .click();
  const key = firecrawl.getByLabel("Firecrawl API Key", { exact: true });
  await expect(key).toBeFocused();
  await expect(key).toHaveAttribute("type", "password");
  await dialog.screenshot({
    path: info.outputPath("web-search-desktop-light.png"),
  });
  await key.fill(fakeKey);
  await key.press("Enter");
  await expect(panel.getByRole("status")).toHaveText(
    "Firecrawl API Key 已保存。",
  );
  await expect(key).toHaveCount(0);
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await expect(panel.getByRole("status")).toHaveText("Firecrawl 已开启。");
  await expect(toggle).toBeChecked();
  await expect(
    panel.getByRole("switch", { name: "启用 Exa" }),
  ).not.toBeChecked();
  await expect(
    panel.getByRole("switch", { name: "启用 DeepSeek" }),
  ).not.toBeChecked();
  expect(writes).toBe(2);
  expect(reads).toBe(1);
  await openSettings(page, "输入");
  expect(reads).toBe(1);
  await openSettings(page, "网页搜索");
  await expect(toggle).toBeChecked();
  expect(reads).toBe(2);
  await page.setViewportSize({ width: 390, height: 820 });
  await page.emulateMedia({ colorScheme: "dark" });
  await firecrawl
    .getByRole("button", { name: "管理 Firecrawl API Key" })
    .click();
  await expect(key).toHaveValue("");
  await dialog.screenshot({
    path: info.outputPath("web-search-narrow-dark.png"),
  });
  expect(
    await dialog.evaluate((node) => node.scrollWidth - node.clientWidth),
  ).toBeLessThan(2);
  await firecrawl.getByRole("button", { name: "移除 Key 并关闭" }).click();
  await expect(toggle).not.toBeChecked();
  await expect(toggle).toBeDisabled();
  expect(writes).toBe(3);
  expect(reads).toBe(2);
  expect(
    await page.evaluate(
      (value) =>
        [
          JSON.stringify(localStorage),
          JSON.stringify(sessionStorage),
          document.body.textContent,
        ].some((source) => source?.includes(value)),
      fakeKey,
    ),
  ).toBe(false);
});

test("保存未确认重试同一命令，不重新读取或重写最新状态", async ({ page }) => {
  await page.goto("/");
  const dialog = await openSettings(page, "网页搜索");
  const provider = dialog.getByRole("region", {
    name: "DeepSeek",
    exact: true,
  });
  let calls = 0;
  let body: unknown;
  await page.route(route, async (request) => {
    if (request.request().method() !== "POST") return request.continue();
    const next = request.request().postDataJSON();
    calls++;
    if (calls === 1) {
      body = next;
      const committed = await request.fetch();
      expect(committed.ok()).toBe(true);
      return request.fulfill({
        status: 503,
        json: { message: "未确认回执", code: "unavailable" },
      });
    }
    expect(next).toEqual(body);
    return request.continue();
  });
  await provider.getByRole("button", { name: "配置 DeepSeek API Key" }).click();
  const input = provider.getByLabel("DeepSeek API Key", { exact: true });
  await input.fill(fakeKey);
  await provider.getByRole("button", { name: "保存 Key" }).click();
  await expect(dialog.getByRole("alert")).toContainText(
    "保存结果未确认。请重试原操作。",
  );
  await expect(input).toBeDisabled();
  await dialog.getByRole("button", { name: "重试保存" }).click();
  await expect(dialog.getByRole("status")).toHaveText(
    "DeepSeek API Key 已保存。",
  );
  expect(calls).toBe(2);
  await expect(provider.getByRole("switch")).toBeEnabled();
  await expect(provider.getByRole("switch")).not.toBeChecked();
});
