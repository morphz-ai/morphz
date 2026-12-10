import { expect, type Page } from "@playwright/test";

export async function openApplicationLauncher(page: Page) {
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "工作台", exact: true })
    .click();
  const launcher = page.getByRole("button", {
    name: "应用启动台",
    exact: true,
  });
  const exit = page.getByRole("button", { name: "返回工作空间", exact: true });
  // A restored immersive app can hide the strip. The startup shell's
  // wordmark is already visible before either real control is mounted.
  await expect(
    launcher.or(exit).filter({ visible: true }).first(),
  ).toBeVisible();
  if (await exit.isVisible()) await exit.click();
  await launcher.click();
}

export async function openLibrary(page: Page) {
  const contentToolbar = page.getByRole("banner", { name: "内容库工具栏" });
  if (await contentToolbar.isVisible()) {
    // Opening global content enters its own route, not an application tab.
    if (!(await page.locator(".content-actions").isVisible()))
      await contentToolbar
        .getByRole("heading", { name: "内容库", exact: true })
        .getByRole("button", { name: "内容库", exact: true })
        .click();
    await expect(page.locator(".content-actions")).toBeVisible();
    return;
  }
  const exit = page.getByRole("button", { name: "返回工作空间", exact: true });
  if (await exit.isVisible()) await exit.click();
  // New profiles open Dialogue. Wait for the actual navigation owner before
  // choosing either the application's content button or the sidebar route.
  const navigation = page.getByRole("navigation", { name: "主导航" });
  await expect(navigation).toBeVisible();
  const contents = page.getByRole("button", {
    name: /^查看(?:内容库|项目内容)$/,
    exact: true,
  });
  if (!(await contents.isVisible())) {
    await navigation
      .getByRole("button", { name: "内容库", exact: true })
      .click();
    await expect(page.locator(".content-actions")).toBeVisible();
    return;
  }
  // Let a newly revealed toolbar reach the native compositor before clicking.
  await contents.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  await contents.click();
  await expect(page.locator(".content-actions")).toBeVisible();
}
