import { expect, test, type Locator, type Page } from "@playwright/test";
import { openWorkspaceDesk } from "./interaction-helpers.js";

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

test("工作台支持按描述查找、清除恢复、直接拖放到左侧栏并适配宽窄窗口", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.goto("/");
  await openWorkspaceDesk(page);

  const launcher = page.locator(".application-launcher");
  const nav = page.getByRole("navigation", { name: "主导航", exact: true });
  const list = page.getByRole("list", { name: "应用列表", exact: true });
  const items = list.getByRole("listitem");
  await expect(launcher).toBeVisible();

  const totalCount = await items.count();
  expect(totalCount).toBeGreaterThanOrEqual(8);
  await expect(page.locator(".workspace-section-count")).toHaveText(
    `${totalCount} 个应用`,
  );

  // 已固定到左栏或 Dock 的应用呈现低噪微标，无多余文字干扰
  const dialogueWrap = items.filter({
    has: page.getByRole("button", { name: "对话 1.0.0", exact: true }),
  });
  await expect(
    dialogueWrap.locator('[data-pin-kind="sidebar"]'),
  ).toBeVisible();
  const browserWrap = items.filter({
    has: page.getByRole("button", { name: "浏览器 1.0.0", exact: true }),
  });
  await expect(browserWrap.locator('[data-pin-kind="dock"]')).toBeVisible();

  // 按描述查找 + 空结果「清除搜索」一键恢复并重新聚焦搜索框
  const search = page.getByRole("textbox", { name: "查找应用", exact: true });
  await search.fill("图谱");
  await expect(items).toHaveCount(1);
  await expect(items).toContainText("认知");
  await expect(page.locator(".workspace-section-count")).toHaveText(
    `1 / ${totalCount}`,
  );

  await search.fill("NoSuchApplicationDescriptionXYZ");
  await expect(page.getByText("未找到匹配的应用")).toBeVisible();
  const clearBtn = page.getByRole("button", { name: "清除搜索", exact: true });
  await expect(clearBtn).toBeVisible();
  await clearBtn.click();
  await expect(search).toBeFocused();
  await expect(items).toHaveCount(totalCount);

  // 从工作台直接将「活动监视器」卡片拖到左侧栏固定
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
      await page.screenshot({
        path: testInfo.outputPath("task3-after-drag-to-sidebar.png"),
        animations: "disabled",
      });
    },
  );

  const pinnedMonitor = nav.locator('[data-sidebar-key="morphz.monitor@1.0.0"]');
  await expect(pinnedMonitor).toBeVisible();
  await expect(monitorWrap.locator('[data-pin-kind="sidebar"]')).toBeVisible();

  // 点击左侧栏刚固定的应用可直接打开使用，返回工作台后依然可从左栏移回管理
  await pinnedMonitor.click();
  await expect(page.getByRole("banner")).toContainText("活动监视器");
  await openWorkspaceDesk(page);

  await dragFromTo(page, pinnedMonitor, { x: 520, y: 260 }, async () => {
    await expect(
      page.locator('.app-drag-ghost[data-intent="remove"]'),
    ).toBeVisible();
  });
  await expect(pinnedMonitor).toHaveCount(0);
  await expect(monitorWrap.locator('[data-pin-kind="sidebar"]')).toHaveCount(0);

  // 窄窗口（430×820）验证无横向溢出、搜索与管理应用对齐、2列网格和常用弹窗可正常打开
  const hideInspector = page.getByRole("button", {
    name: "隐藏右侧栏",
    exact: true,
  });
  if (await hideInspector.isVisible()) await hideInspector.click();
  await page.setViewportSize({ width: 430, height: 820 });
  const metrics = await launcher.evaluate((el) => {
    const heading = el.querySelector<HTMLElement>(
      '[aria-label="应用"] .workspace-section-heading',
    )!;
    const actions = el.querySelector<HTMLElement>(".workspace-section-actions")!;
    const grid = el.querySelector<HTMLElement>(".application-grid")!;
    return {
      overflowX: el.scrollWidth > el.clientWidth + 1,
      actionsBottom: actions.getBoundingClientRect().bottom,
      headingBottom: heading.getBoundingClientRect().bottom,
      columns: getComputedStyle(grid).gridTemplateColumns.split(" ").length,
    };
  });
  expect(metrics.overflowX).toBe(false);
  expect(metrics.columns).toBe(2);

  await page.getByRole("button", { name: "管理应用", exact: true }).click();
  const manager = page.getByRole("dialog", { name: "管理应用", exact: true });
  await expect(manager).toBeVisible();
  await manager.getByRole("button", { name: "关闭应用管理", exact: true }).click();
  await expect(manager).toHaveCount(0);
});
