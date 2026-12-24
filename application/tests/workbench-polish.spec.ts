import { expect, test, type Locator, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openInput } from "./interaction-helpers.js";

const SCREENSHOT_DIR =
  process.env.MORPHZ_TEST_SCREENSHOTS ||
  join(tmpdir(), "morphz-test-screenshots");
mkdirSync(SCREENSHOT_DIR, { recursive: true });

async function dragFromTo(
  page: Page,
  source: Locator,
  target: { x: number; y: number },
  duringDrag?: () => Promise<void>,
) {
  const box = await source.boundingBox();
  expect(box).not.toBeNull();
  const sx = box!.x + box!.width / 2;
  const sy = box!.y + box!.height / 2;
  await page.mouse.move(sx, sy);
  await page.mouse.down();
  await page.mouse.move(target.x, target.y, { steps: 14 });
  if (duringDrag) await duringDrag();
  await page.mouse.up();
}

async function openTileMenu(tileWrap: Locator) {
  await tileWrap.hover();
  const trigger = tileWrap.locator(".application-tile-menu-trigger");
  await expect(trigger).toBeVisible();
  await trigger.click();
}

test("应用管理直达页面无弹窗、取消继续工作、支持卸载重装与拖放固定", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.goto("/");
  await openInput(page);

  // 点击 Dock 全部应用 -> 「管理应用」直达页面，无弹窗
  await page.getByRole("button", { name: "全部应用", exact: true }).click();
  const manageBtn = page.getByRole("button", { name: "管理应用", exact: true });
  await expect(manageBtn).toBeVisible();
  await manageBtn.click();
  await expect(page.locator("dialog[open]")).toHaveCount(0);

  const launcher = page.locator(".application-launcher");
  const nav = page.getByRole("navigation", { name: "主导航", exact: true });
  const list = page.getByRole("list", { name: "应用列表", exact: true });
  const items = list.getByRole("listitem");
  await expect(launcher).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "应用管理", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("region", { name: "继续工作", exact: true }),
  ).toHaveCount(0);

  const totalCount = await items.count();
  expect(totalCount).toBeGreaterThanOrEqual(8);
  await expect(page.locator(".workspace-section-count").first()).toHaveText(
    `${totalCount} 个应用`,
  );

  await page.screenshot({
    path: `${SCREENSHOT_DIR}/app-mgmt-wide-light.png`,
    animations: "disabled",
  });

  // 4 个核心内置应用显示「内置」徽标且菜单中没有「卸载应用」
  for (const coreName of ["对话 1.0.0", "事项 1.0.0", "资料 1.0.0", "项目 1.0.0"]) {
    const coreWrap = items.filter({
      has: page.getByRole("button", { name: coreName, exact: true }),
    });
    await expect(coreWrap).toHaveCount(1);
    await expect(coreWrap.locator(".app-core-badge")).toHaveText("内置");
    await openTileMenu(coreWrap);
    await expect(
      page.getByRole("button", { name: "卸载应用", exact: true }),
    ).toHaveCount(0);
    await page.keyboard.press("Escape");
  }

  // 按描述查找 + 空结果「清除搜索」一键恢复并重新聚焦搜索框
  const search = page.getByRole("textbox", { name: "查找应用", exact: true });
  await search.fill("图谱");
  await expect(items).toHaveCount(1);
  await expect(items).toContainText("认知");
  await expect(page.locator(".workspace-section-count").first()).toHaveText(
    `1 / ${totalCount}`,
  );

  await search.fill("NoSuchApplicationDescriptionXYZ");
  await expect(page.getByText("未找到匹配的应用")).toBeVisible();
  const clearBtn = page.getByRole("button", { name: "清除搜索", exact: true });
  await expect(clearBtn).toBeVisible();
  await clearBtn.click();
  await expect(search).toBeFocused();
  await expect(items).toHaveCount(totalCount);

  // 从应用管理直接将「活动监视器」拖到左侧栏固定
  const monitorBtn = list.getByRole("button", {
    name: "活动监视器 1.0.0",
    exact: true,
  });
  const monitorWrap = items.filter({
    has: page.getByRole("button", { name: "活动监视器 1.0.0", exact: true }),
  });
  await expect(monitorWrap.locator('[data-pin-kind="sidebar"]')).toHaveCount(0);
  const projectsTrigger = nav.locator('[data-sidebar-key="morphz.projects@1.0.0"]');
  const projectsBox = (await projectsTrigger.boundingBox())!;

  await dragFromTo(
    page,
    monitorBtn,
    { x: projectsBox.x + projectsBox.width / 2, y: projectsBox.y + projectsBox.height / 2 },
    async () => {
      const ghost = page.locator(
        '.app-drag-ghost[data-variant="sidebar-row"][data-intent="pin-sidebar"]',
      );
      await expect(ghost).toBeVisible();
      await expect(ghost.locator(".app-drag-ghost-hint")).toContainText(
        "松开固定到左侧栏",
      );
      await expect(nav).toHaveAttribute("data-drag-active", "external");
      await expect(nav).toHaveAttribute("data-drag-over", "true");
      await expect(monitorWrap).toHaveAttribute("data-drag-source", "true");
    },
  );

  const pinnedMonitor = nav.locator('[data-sidebar-key="morphz.monitor@1.0.0"]');
  await expect(pinnedMonitor).toBeVisible();
  await expect(monitorWrap.locator('[data-pin-kind="sidebar"]')).toBeVisible();

  // 卸载非核心内置应用「活动监视器」-> 左侧栏与已安装均移除，刷新仍保留卸载，并可在「可重新安装」一键恢复
  await openTileMenu(monitorWrap);
  await page.getByRole("button", { name: "卸载应用", exact: true }).click();
  const uninstallDialog = page.getByRole("dialog", {
    name: "确认卸载应用",
    exact: true,
  });
  await expect(uninstallDialog).toBeVisible();
  await page.getByRole("button", { name: "确认卸载", exact: true }).click();
  await expect(uninstallDialog).toHaveCount(0);
  await expect(monitorWrap).toHaveCount(0);
  await expect(pinnedMonitor).toHaveCount(0);

  const reinstallSection = page.getByRole("region", {
    name: "可重新安装",
    exact: true,
  });
  await expect(reinstallSection).toBeVisible();
  await expect(reinstallSection).toContainText("活动监视器");
  await page.screenshot({
    path: `${SCREENSHOT_DIR}/app-mgmt-reinstall.png`,
    animations: "disabled",
  });

  // 刷新后仍保持已卸载并在「可重新安装」中，点击「安装」一键恢复
  await page.reload();
  await expect(page.locator(".startup-splash-overlay")).toHaveCount(0, {
    timeout: 15_000,
  });
  await expect(
    items.filter({
      has: page.getByRole("button", { name: "活动监视器 1.0.0", exact: true }),
    }),
  ).toHaveCount(0);
  await expect(reinstallSection).toContainText("活动监视器");
  await page.getByRole("button", { name: "安装 活动监视器", exact: true }).click();
  await expect(monitorWrap).toBeVisible();
  await expect(reinstallSection).toHaveCount(0);

  // 安装第三方 .json 应用 -> 卸载 -> 允许同版本重新安装
  const installDialog = page.getByRole("dialog", { name: "确认安装应用" });
  await page
    .getByLabel("应用包文件")
    .setInputFiles("examples/applications/scratchpad.json");
  await expect(installDialog).toBeVisible();
  await page.getByRole("button", { name: "允许并安装", exact: true }).click();
  await expect(installDialog).toHaveCount(0);
  const scratchpadWrap = items.filter({
    has: page.getByRole("button", { name: "工作便笺 1.3.0", exact: true }),
  });
  await expect(scratchpadWrap).toBeVisible();
  await openTileMenu(scratchpadWrap);
  await page.getByRole("button", { name: "卸载应用", exact: true }).click();
  await page.getByRole("button", { name: "确认卸载", exact: true }).click();
  await expect(scratchpadWrap).toHaveCount(0);

  await page
    .getByLabel("应用包文件")
    .setInputFiles("examples/applications/scratchpad.json");
  await expect(installDialog).toBeVisible();
  await page.getByRole("button", { name: "允许并安装", exact: true }).click();
  await expect(installDialog).toHaveCount(0);
  await expect(scratchpadWrap).toBeVisible();
  // 卸载以还原干净环境
  await openTileMenu(scratchpadWrap);
  await page.getByRole("button", { name: "卸载应用", exact: true }).click();
  await page.getByRole("button", { name: "确认卸载", exact: true }).click();
  await expect(scratchpadWrap).toHaveCount(0);

  // 暗色宽屏截图
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(page.locator(".startup-splash-overlay")).toHaveCount(0);
  await page.screenshot({
    path: `${SCREENSHOT_DIR}/app-mgmt-wide-dark.png`,
    animations: "disabled",
  });
  await page.emulateMedia({ colorScheme: "light" });

  // 窄窗口（430×820）验证无横向溢出、2列网格和显式点击「接入应用」可正常打开关闭弹窗
  const hideInspector = page.getByRole("button", {
    name: "隐藏右侧栏",
    exact: true,
  });
  if (await hideInspector.isVisible()) await hideInspector.click();
  await page.setViewportSize({ width: 430, height: 820 });
  const metrics = await launcher.evaluate((el) => {
    const grid = el.querySelector<HTMLElement>(".application-grid")!;
    return {
      overflowX: el.scrollWidth > el.clientWidth + 1,
      columns: getComputedStyle(grid).gridTemplateColumns.split(" ").length,
    };
  });
  expect(metrics.overflowX).toBe(false);
  expect(metrics.columns).toBe(2);
  await page.screenshot({
    path: `${SCREENSHOT_DIR}/app-mgmt-narrow-light.png`,
    animations: "disabled",
  });

  await page.getByRole("button", { name: "接入应用", exact: true }).click();
  const manager = page.getByRole("dialog", { name: "管理应用", exact: true });
  await expect(manager).toBeVisible();
  await manager.getByRole("button", { name: "关闭应用管理", exact: true }).click();
  await expect(manager).toHaveCount(0);
});
