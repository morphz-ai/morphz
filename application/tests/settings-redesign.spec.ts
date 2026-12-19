import { expect, test } from "@playwright/test";
import { openSettings } from "./settings-helpers.js";
import {
  resolveSettingsTarget,
  buildSettingsSearchEntries,
  filterSettingsSearchEntries,
  type CanonicalSettingsSection,
} from "../apps/web/src/features/settings/settings-navigation.js";

test("Settings defaults to general with 4 grouped navigation sections", async ({ page }) => {
  await page.goto("/");
  const dialog = await openSettings(page);
  const nav = dialog.getByRole("navigation", { name: "设置分类" });
  await expect(nav.getByRole("button", { name: "通用", exact: true })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(nav.locator(".settings-nav-group-label")).toHaveText([
    "偏好",
    "身份与能力",
    "连接与设备",
    "数据与系统",
  ]);
  await expect(dialog.getByRole("heading", { name: "通用", exact: true })).toBeVisible();
  expect(
    await dialog.evaluate((node) => node.scrollWidth - node.clientWidth),
  ).toBeLessThan(2);
});

test("Local quick search performs zero network requests and highlights target card", async ({
  page,
}) => {
  await page.goto("/");
  const dialog = await openSettings(page);
  const networkHits: string[] = [];
  const onRequest = (req: import("@playwright/test").Request) => {
    networkHits.push(req.url());
  };
  page.on("request", onRequest);

  const search = dialog.getByRole("searchbox", { name: "查找设置项" });
  await search.fill("暗色");
  await expect(
    dialog.getByRole("region", { name: "匹配的设置项" }).getByRole("button").first(),
  ).toContainText("主题与强调色");
  await search.fill("dashboard");
  await expect(
    dialog.getByRole("region", { name: "匹配的设置项" }).getByRole("button").first(),
  ).toContainText("开发者工具");
  await search.fill("search");
  const results = dialog.getByRole("region", { name: "匹配的设置项" });
  await expect(results.getByRole("button").first()).toBeVisible();
  expect(networkHits).toEqual([]);
  page.off("request", onRequest);

  await search.fill("暗色");
  await results.getByRole("button", { name: /主题与强调色/ }).click();
  await expect(
    dialog.getByRole("navigation", { name: "设置分类" }).getByRole("button", { name: "外观", exact: true }),
  ).toHaveAttribute("aria-current", "page");
  await expect(dialog.locator("#settings-card-theme")).toHaveClass(/settings-card-highlight/);
});

test("Profile page displays both human profile and agent settings cards without overflow", async ({
  page,
}) => {
  await page.goto("/");
  const dialog = await openSettings(page, "资料与智能体");
  await expect(dialog.locator("#settings-card-profile-human")).toBeVisible();
  await expect(dialog.locator("#settings-card-profile-agent")).toBeVisible();
  await expect(dialog.getByRole("region", { name: "个人资料", exact: true })).toBeVisible();
  await expect(dialog.getByRole("region", { name: "智能体资料", exact: true })).toBeVisible();

  await page.setViewportSize({ width: 390, height: 820 });
  expect(
    await dialog.evaluate((node) => node.scrollWidth - node.clientWidth),
  ).toBeLessThan(2);
  await openSettings(page, "系统与高级");
  expect(
    await dialog.evaluate((node) => node.scrollWidth - node.clientWidth),
  ).toBeLessThan(2);
});

test("resolveSettingsTarget and local search helper map legacy aliases accurately", () => {
  expect(resolveSettingsTarget("notifications")).toEqual({
    section: "general",
    anchor: "settings-card-notifications",
  });
  expect(resolveSettingsTarget("browser")).toEqual({
    section: "capabilities",
    anchor: "settings-card-browser",
  });
  expect(resolveSettingsTarget("web-search")).toEqual({
    section: "capabilities",
    anchor: "settings-card-web-search",
  });
  expect(resolveSettingsTarget("execution-nodes")).toEqual({ section: "devices" });
  expect(resolveSettingsTarget("connection")).toEqual({
    section: "system",
    anchor: "settings-card-connection",
  });
  expect(resolveSettingsTarget("labs")).toEqual({
    section: "system",
    anchor: "settings-card-labs",
  });

  const sections = new Set<CanonicalSettingsSection>([
    "general",
    "appearance",
    "input",
    "profile",
    "models",
    "capabilities",
    "channels",
    "storage",
    "system",
  ]);
  const entries = buildSettingsSearchEntries({
    availableSections: sections,
    hasCloudEntryToggle: false,
    hasOnboarding: true,
    hasComposerSync: true,
    hasBrowser: true,
    hasWebSearch: true,
    hasDeveloperTools: true,
  });
  expect(filterSettingsSearchEntries(entries, "执行步骤").map((e) => e.id)).toContain(
    "models-default",
  );
  expect(filterSettingsSearchEntries(entries, "dashboard").map((e) => e.id)).toContain(
    "system-developer",
  );
});
