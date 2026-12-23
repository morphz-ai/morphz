import { expect, type Page } from "@playwright/test";
import { navigateWorkspace } from "./interaction-helpers.js";

export async function openApplicationLauncher(page: Page) {
  await navigateWorkspace(page, "应用管理");
  await expect(page.locator(".application-launcher")).toBeVisible();
}

export async function openLibrary(page: Page) {
  const contentToolbar = page.getByRole("banner", { name: "资料工具栏" });
  if (await contentToolbar.isVisible()) {
    // Opening global content enters its own route, not an application tab.
    if (!(await page.locator(".content-actions").isVisible()))
      await contentToolbar
        .getByRole("heading", { name: "资料", exact: true })
        .getByRole("button", { name: "资料", exact: true })
        .click();
    await expect(page.locator(".content-actions")).toBeVisible();
    return;
  }
  const exit = page.getByRole("button", { name: "返回工作空间", exact: true });
  if (await exit.isVisible()) await exit.click();
  // New profiles open Dialogue. Wait for the actual navigation owner before
  // choosing either the application's content button or the sidebar route.
  await expect(page.locator(".topbar")).toBeVisible();
  const hubLibraryTab = page
    .locator(".project-hub")
    .getByRole("tab", { name: /^资料/ });
  if (await hubLibraryTab.isVisible()) {
    await hubLibraryTab.click();
    await expect(page.locator(".content-actions")).toBeVisible();
    return;
  }
  const contents = page.getByRole("button", {
    name: /^查看(?:资料|内容库|项目内容)$/,
    exact: true,
  });
  if (!(await contents.isVisible())) {
    await navigateWorkspace(page, "资料");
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
