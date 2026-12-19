import { expect, type Page } from "@playwright/test";

const LEGACY_SECTION_ALIASES: Record<string, string> = {
  个人资料: "资料与智能体",
  输入: "输入与快捷键",
  通知: "通用",
  浏览器: "能力与工具",
  网页搜索: "能力与工具",
  智能体连接: "系统与高级",
  实验室: "系统与高级",
  云端账号: "云端与 Agent",
  云端工作空间: "云端与 Agent",
};

export async function openSettings(page: Page, section?: string) {
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  if (!(await dialog.isVisible())) {
    await expect(page.locator(".topbar")).toBeVisible();
    const sidebar = page.locator(".sidebar");
    if (!(await sidebar.isVisible())) {
      const mobileMenu = page.getByRole("button", {
        name: "打开导航菜单",
        exact: true,
      });
      if (await mobileMenu.isVisible()) {
        await mobileMenu.click();
        await expect(sidebar).toBeVisible();
      }
    }
    let settings = sidebar.getByRole("button", { name: "设置", exact: true });
    if (!(await settings.isVisible())) {
      await sidebar
        .getByRole("button", { name: "用户菜单", exact: true })
        .filter({ visible: true })
        .click();
      settings = sidebar.getByRole("button", { name: "设置", exact: true });
    }
    await settings.click();
  }
  await expect(dialog).toBeVisible();
  if (section) {
    const resolved = LEGACY_SECTION_ALIASES[section] ?? section;
    const target = dialog
      .getByRole("navigation", { name: "设置分类" })
      .getByRole("button", { name: resolved, exact: true });
    // Reopening Settings can already restore this section. A second pointer
    // action on the active tab is neither a navigation nor a readiness check.
    if ((await target.getAttribute("aria-current")) !== "page")
      await target.click();
    await expect(target).toHaveAttribute("aria-current", "page");
  }
  return dialog;
}
