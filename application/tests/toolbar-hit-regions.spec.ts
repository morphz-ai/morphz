import { expect, test, type Page } from "@playwright/test";

async function checkRightRegion(page: Page, selector: string) {
  await expect(page.locator(selector)).toBeVisible();
  await expect(page.locator(".workspace-inspector-controls")).toBeVisible();
  const toolbar = (await page.locator(selector).boundingBox())!;
  const controls = (await page
    .locator(".workspace-inspector-controls")
    .boundingBox())!;
  // macOS drag rectangles do not respect sibling z-index. DOM/AX clicks can
  // pass while a real mouse click is intercepted by the underlying toolbar.
  expect(toolbar.x + toolbar.width).toBeLessThanOrEqual(controls.x);
}

test("普通标题栏的拖动矩形避开收起状态的右栏按钮", async ({ page }) => {
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "对话", exact: true })
    .click();
  await page.locator(".app").evaluate((el) => {
    (el as HTMLElement).dataset.desktop = "mac";
  });
  const toggle = page.locator(".inspector-toggle");
  if ((await toggle.getAttribute("aria-expanded")) === "true")
    await toggle.click();
  for (const width of [1440, 1000, 760]) {
    await page.setViewportSize({ width, height: 850 });
    await checkRightRegion(page, ".topbar");
    await toggle.click();
    await expect(page.locator(".inspector-header")).toBeVisible();
    await checkRightRegion(page, ".inspector-header");
    await toggle.click();
  }
});

test("浏览器拖动矩形避开左右独立开关，停靠与覆盖模式均可开合", async ({
  page,
}) => {
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "工作台", exact: true })
    .click();
  const exit = page.getByRole("button", { name: "返回工作空间", exact: true });
  if (await exit.isVisible()) await exit.click();
  await page.getByRole("button", { name: "应用启动台", exact: true }).click();
  await page.getByRole("button", { name: "浏览器 1.0.0", exact: true }).click();
  // Launch is asynchronous. Measure the active toolbar, not the still-visible
  // launcher during its persisted launch request.
  await expect(page.locator(".browser-toolbar")).toBeVisible();
  await page.locator(".app").evaluate((el) => {
    (el as HTMLElement).dataset.desktop = "mac";
  });
  const toggle = page.locator(".inspector-toggle");
  if ((await toggle.getAttribute("aria-expanded")) === "true")
    await toggle.click();
  try {
    for (const width of [1440, 1000, 760]) {
      await page.setViewportSize({ width, height: 850 });
      await checkRightRegion(page, ".browser-toolbar");
      const hide = page.getByRole("button", {
        name: "隐藏侧边栏",
        exact: true,
      });
      if (await hide.isVisible()) await hide.click();
      await checkRightRegion(page, ".browser-toolbar");
      const restore = page.getByRole("button", {
        name: "显示侧边栏",
        exact: true,
      });
      const left = (await restore.boundingBox())!;
      const toolbar = (await page.locator(".browser-toolbar").boundingBox())!;
      expect(toolbar.x).toBeGreaterThanOrEqual(left.x + left.width);
      await expect(page.locator(".browser-toolbar")).toHaveCSS(
        "height",
        "52px",
      );
      await toggle.click();
      await expect(page.locator(".inspector-header")).toBeVisible();
      await checkRightRegion(page, ".browser-toolbar");
      await checkRightRegion(page, ".inspector-header");
      await toggle.click();
      await restore.click();
    }
  } finally {
    if (await exit.isVisible()) await exit.click();
    const close = page.getByRole("button", {
      name: "关闭应用 浏览器",
      exact: true,
    });
    if (await close.isVisible()) await close.click();
  }
});

test("全视口透明层和未占满的应用标签不吞掉顶部标题栏拖动区", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "对话", exact: true })
    .click();
  await page.locator(".app").evaluate((el) => {
    (el as HTMLElement).dataset.desktop = "mac";
  });

  const assertNoFixedNoDragOverHeader = async () => {
    const topbar = (await page.locator(".topbar").boundingBox())!;
    const tabs = page.locator(".topbar .application-tabs");
    const tabsBox =
      (await tabs.count()) > 0 && (await tabs.isVisible())
        ? await tabs.boundingBox()
        : null;
    const probeX = Math.round(
      tabsBox
        ? Math.min(
            topbar.x + topbar.width - 24,
            Math.max(topbar.x + topbar.width * 0.6, tabsBox.x + tabsBox.width + 24),
          )
        : topbar.x + topbar.width * 0.6,
    );
    const probeY = Math.round(topbar.y + topbar.height * 0.5);
    const audit = await page.evaluate(
      ({ px, py }) => {
        const markLayer = document.querySelector(".discussion-mark-layer");
        const markRect = markLayer?.getBoundingClientRect();
        const markStyle = markLayer ? getComputedStyle(markLayer) : null;
        const blockers: string[] = [];
        for (const el of document.querySelectorAll("*")) {
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) continue;
          if (px < r.left || px > r.right || py < r.top || py > r.bottom)
            continue;
          const style = getComputedStyle(el);
          if (
            style.pointerEvents === "none" &&
            style.getPropertyValue("-webkit-app-region") === "no-drag"
          ) {
            blockers.push(`${el.tagName}.${String(el.className)}`);
          }
        }
        const topEl = document.elementsFromPoint(px, py)[0] ?? null;
        let resolvedRegion = "none";
        for (let cur: Element | null = topEl; cur; cur = cur.parentElement) {
          const v = getComputedStyle(cur).getPropertyValue("-webkit-app-region");
          if (v === "drag" || v === "no-drag") {
            resolvedRegion = v;
            break;
          }
        }
        const nestedActionRegions = Array.from(
          document.querySelectorAll(
            ".inspector-header .execution-origin-actions button, .inspector-header .execution-control-actions button",
          ),
        ).map((el) =>
          getComputedStyle(el).getPropertyValue("-webkit-app-region"),
        );
        return {
          markWidth: markRect?.width ?? -1,
          markHeight: markRect?.height ?? -1,
          markRegion: markStyle?.getPropertyValue("-webkit-app-region") ?? null,
          blockers,
          resolvedRegion,
          nestedActionRegions,
        };
      },
      { px: probeX, py: probeY },
    );
    expect(audit.markWidth).toBe(0);
    expect(audit.markHeight).toBe(0);
    expect(audit.markRegion).not.toBe("no-drag");
    expect(audit.blockers).toEqual([]);
    expect(audit.resolvedRegion).toBe("drag");
    expect(audit.nestedActionRegions.every((v) => v === "no-drag")).toBe(true);
  };

  await assertNoFixedNoDragOverHeader();

  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "工作台", exact: true })
    .click();
  const exit = page.getByRole("button", { name: "返回工作空间", exact: true });
  if (await exit.isVisible()) await exit.click();
  const staleTabClosers = page.locator(
    '.topbar .application-tabs button[aria-label^="关闭应用 "]',
  );
  for (let i = 0; i < 20; i++) {
    const beforeCount = await staleTabClosers.count();
    if (beforeCount === 0) break;
    await staleTabClosers.first().click();
    await expect(staleTabClosers).toHaveCount(beforeCount - 1);
  }
  const launcher = page.getByRole("button", {
    name: "应用启动台",
    exact: true,
  });
  if (await launcher.isVisible()) await launcher.click();
  await page.getByRole("button", { name: /^写作/ }).click();
  try {
    await expect(page.locator(".topbar .application-tabs")).toBeVisible();
    const topbarBox = (await page.locator(".topbar").boundingBox())!;
    const tabsBox = (await page
      .locator(".topbar .application-tabs")
      .boundingBox())!;
    expect(tabsBox.x + tabsBox.width).toBeLessThan(
      topbarBox.x + topbarBox.width - 200,
    );
    await assertNoFixedNoDragOverHeader();
  } finally {
    const closeWriting = page.getByRole("button", {
      name: "关闭应用 写作",
      exact: true,
    });
    if (await closeWriting.isVisible()) await closeWriting.click();
  }
});
