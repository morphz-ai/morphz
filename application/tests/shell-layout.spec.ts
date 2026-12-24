import { openSettings } from "./settings-helpers.js";
import { readFileSync } from "node:fs";
import { openLibrary } from "./application-helpers.js";
import { randomUUID } from "node:crypto";
import {
  test,
  expect,
  conversationClient,
} from "./project-conversation-fixture.js";

test("折叠按钮位于侧栏右缘，搜索始终按内容区居中", async ({ page }) => {
  await page.goto("/");
  // A preceding test may leave the browser selected in the shared center.
  // This case measures the ordinary shell, not its browser-specific toolbar.
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "对话", exact: true })
    .click();
  const toggle = page.locator(".sidebar-toggle");
  await expect(toggle).toBeVisible();
  const sidebar = (await page.locator(".sidebar").boundingBox())!;
  const button = (await toggle.boundingBox())!;
  const bar = (await page.locator(".topbar").boundingBox())!;
  expect(sidebar.x + sidebar.width - button.x - button.width).toBeCloseTo(
    16,
    0,
  );
  expect(
    Math.abs(button.y + button.height / 2 - bar.y - bar.height / 2),
  ).toBeLessThanOrEqual(1);
  const assertCentered = async () => {
    const panel = (await page
      .getByRole("dialog", { name: "搜索资料" })
      .boundingBox())!;
    const viewport = page.viewportSize()!;
    expect(panel.x + panel.width / 2).toBeCloseTo(viewport.width / 2, 0);
    expect(panel.x).toBeGreaterThanOrEqual(12);
    expect(panel.x + panel.width).toBeLessThanOrEqual(viewport.width - 12);
    expect(panel.y + panel.height).toBeLessThanOrEqual(viewport.height);
    await expect(page.getByLabel("全文搜索")).toBeFocused();
  };
  // The same operation also exists in closed user menus. Use the existing
  // visible sidebar entry rather than matching their hidden menu rows.
  await page
    .locator(".sidebar-header")
    .getByRole("button", { name: "搜索资料", exact: true })
    .click();
  await assertCentered();
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 760, height: 540 });
  await page.keyboard.press("ControlOrMeta+k");
  await assertCentered();
  await page.screenshot({
    path: "test-results/search-content-centered-760.png",
  });
  await page.keyboard.press("Escape");
  await toggle.click();
  await expect(toggle).toBeFocused();
  await expect(page.locator(".sidebar")).toBeHidden();
  await page.keyboard.press("ControlOrMeta+k");
  await assertCentered();
  await page.keyboard.press("Escape");
  await expect(toggle).toBeFocused();
  await toggle.press("Enter");
  await expect(page.locator(".sidebar")).toBeVisible();
  await page.keyboard.press("ControlOrMeta+k");
  await page.setViewportSize({ width: 420, height: 740 });
  await assertCentered();
});

for (const hasTouch of [false, true]) {
  test.describe(hasTouch ? "触屏网页" : "鼠标网页", () => {
    test.use({ hasTouch });

    test("展开侧栏的折叠、通知和外观按钮保持各自可点击", async ({
      page,
      messageHost,
    }) => {
      // Keep the actual Host and renderer. Model only the hosted site's SPA
      // fallback and capability so this also exercises the extra Home link.
      await page.route(`${messageHost.origin}/app`, async (route) => {
        const response = await page.request.get(`${messageHost.origin}/`);
        await route.fulfill({ response });
      });
      await page.route("**/api/platform/bootstrap", async (route) => {
        const response = await route.fetch();
        const boot = await response.json();
        expect(response.ok()).toBe(true);
        await route.fulfill({
          response,
          json: {
            ...boot,
            capabilities: {
              ...boot.capabilities,
              cloudWorkspaceProjection: true,
            },
          },
        });
      });
      // This case exercises real pointer targets, not the GL flight. The
      // startup suite separately covers normal-motion admission and exit.
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.setViewportSize({ width: 1440, height: 860 });
      await page.goto("/app");
      const header = page.locator(".sidebar-header");
      const home = header.getByRole("link", { name: "返回官网", exact: true });
      const appearance = header.getByRole("button", {
        name: "外观设置",
        exact: true,
      });
      const notification = header.getByRole("button", { name: /^通知/ });
      const toggle = page.locator(".sidebar-toggle");
      const controls = [home, appearance, notification, toggle];
      const click = async (control: typeof toggle) => {
        if (hasTouch) await control.tap();
        else await control.click();
      };

      // Startup and the interactive shell can coexist while crossfading.
      // Verify these hit targets once the startup overlay has stopped
      // intercepting the pointer, without waiting for its visual fade.
      await expect(toggle).toBeVisible();
      await expect(
        page.locator('.startup-splash-overlay[data-phase="visible"]'),
      ).toHaveCount(0);
      // At 680px the expanded sidebar is exactly 200px. The minimum width
      // must also work with 44px touch targets and the extra hosted action.
      for (const width of [1440, 680]) {
        await page.setViewportSize({ width, height: 860 });
        await page.evaluate(
          () =>
            new Promise((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(resolve)),
            ),
        );
        await expect(page.locator(".mobile-nav-trigger")).toBeHidden();
        await expect(page.locator(".mobile-sidebar-close")).toBeHidden();
        await expect(home).toHaveAttribute("href", "/?home=1");
        await expect(toggle).toHaveAttribute("aria-expanded", "true");
        const boxes = [];
        for (const control of controls) {
          await expect(control).toBeVisible();
          const box = (await control.boundingBox())!;
          expect(box.width).toBeGreaterThanOrEqual(hasTouch ? 44 : 32);
          expect(box.height).toBeGreaterThanOrEqual(hasTouch ? 44 : 32);
          boxes.push(box);
          // Check hit-testing, not only opacity, geometry or keyboard focus.
          expect(
            await control.evaluate((el) => {
              const box = el.getBoundingClientRect();
              return el.contains(
                document.elementFromPoint(
                  box.x + box.width / 2,
                  box.y + box.height / 2,
                ),
              );
            }),
          ).toBe(true);
        }
        for (const [i, a] of boxes.entries()) {
          for (const b of boxes.slice(i + 1)) {
            expect(
              Math.min(a.x + a.width, b.x + b.width) <= Math.max(a.x, b.x) ||
                Math.min(a.y + a.height, b.y + b.height) <= Math.max(a.y, b.y),
            ).toBe(true);
          }
        }
        await click(appearance);
        await expect(
          page.getByRole("group", { name: "外观设置面板" }),
        ).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(appearance).toBeFocused();
        await click(notification);
        await expect(
          page.getByRole("dialog", { name: "通知", exact: true }),
        ).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(notification).toBeFocused();
        await click(toggle);
        await expect(page.locator("#workspace-sidebar")).toBeHidden();
        await click(toggle);
        await expect(home).toBeVisible();
      }

      if (!hasTouch) {
        await page.setViewportSize({ width: 1440, height: 860 });
        await expect.poll(
          async () =>
            Math.round(
              (await page.locator("#workspace-sidebar").boundingBox())!.width,
            ),
        ).toBe(280);
        const verifyAligned = async (expectScenery: boolean) => {
          const sidebarBox = (await page.locator("#workspace-sidebar").boundingBox())!;
          const topbarBox = (await page.locator(".topbar").boundingBox())!;
          const topbarMidY = topbarBox.y + topbarBox.height / 2;
          const homeBox = (await home.boundingBox())!;
          const appearanceBox = (await appearance.boundingBox())!;
          const notificationBox = (await notification.boundingBox())!;
          const toggleBox = (await toggle.boundingBox())!;
          const inspectorBox = (
            await page
              .locator(".workspace-inspector-controls > button")
              .first()
              .boundingBox()
          )!;
          for (const box of [
            homeBox,
            appearanceBox,
            notificationBox,
            toggleBox,
            inspectorBox,
          ]) {
            expect(Math.abs(box.y + box.height / 2 - topbarMidY)).toBeLessThanOrEqual(
              1,
            );
          }
          expect(
            sidebarBox.x + sidebarBox.width - (toggleBox.x + toggleBox.width),
          ).toBeCloseTo(16, 0);
          const toggleGap =
            toggleBox.x - (notificationBox.x + notificationBox.width);
          expect(toggleGap).toBeGreaterThanOrEqual(1);
          expect(toggleGap).toBeLessThanOrEqual(4);
          if (expectScenery) {
            await expect(page.locator(".app")).toHaveAttribute(
              "data-ambient-backdrop",
              "scenery",
            );
          }
        };

        await verifyAligned(false);
        await click(appearance);
        const panel = page.getByRole("group", { name: "外观设置面板" });
        await expect(panel).toBeVisible();
        await panel.getByRole("button", { name: "光影", exact: true }).click();
        await page.keyboard.press("Escape");
        await verifyAligned(true);
      }

      // Narrow Web uses the drawer rather than the desktop sidebar toggle.
      await page.setViewportSize({ width: 390, height: 740 });
      await expect(toggle).toBeHidden();
      await expect(page.locator("#workspace-sidebar")).toBeHidden();
      await click(page.getByRole("button", { name: "打开导航菜单", exact: true }));
      await expect(notification).toBeInViewport();
      await click(notification);
      await expect(
        page.getByRole("dialog", { name: "通知", exact: true }),
      ).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(notification).toBeFocused();
    });
  });
}

test("单行应用标签、固定资料工具区与侧栏全局操作", async ({ page }) => {
  await page.goto("/");
  await page.getByLabel("新建项目", { exact: true }).click();
  await page.getByLabel("项目名称", { exact: true }).fill("紧凑工作空间验收");
  await page.getByRole("button", { name: "创建", exact: true }).click();
  await expect(page).toHaveTitle("紧凑工作空间验收 — Morphz");
  await openLibrary(page);
  await page.getByLabel("收起 AI 输入框").click();
  const toolbar = page.locator(".topbar");
  const runningApps = page.locator(".sidebar-running-list");
  await expect(
    page.locator(".application-host .application-strip"),
  ).toHaveCount(0);
  await expect(page.locator(".topbar .input-toggle")).toHaveCount(0);
  await expect(page.locator(".library-collection h1")).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "用户菜单", exact: true }),
  ).toBeVisible();
  await expect(
    page.locator(".sidebar-header").getByRole("button", { name: /^通知/ }),
  ).toBeVisible();
  await expect(
    page.locator(".sidebar-bottom .notification-trigger"),
  ).toHaveCount(0);
  const top = (await toolbar.boundingBox())!;
  expect(top.height).toBe(48);
  const chrome = page.locator(".library-chrome");
  const before = (await chrome.boundingBox())!;
  await page.screenshot({ path: "test-results/project-content-chrome.png" });
  const actions = (await page.locator(".content-actions").boundingBox())!;
  expect(actions.y).toBeGreaterThanOrEqual(top.y);
  expect(actions.y + actions.height).toBeLessThanOrEqual(top.y + top.height);
  expect(Math.abs(before.y - (top.y + top.height))).toBeLessThanOrEqual(1);
  expect(before.height).toBeLessThan(110);

  // Fixture writes use this page's authenticated Host, not a fixed shared
  // center or a separate service authority.
  const source = await conversationClient(page);
  const projectId = (await source.allProjects()).find(
    (project) => project.title === "紧凑工作空间验收",
  )!.id;
  const documents = Array.from({ length: 25 }, (_, i) => ({
    commandId: randomUUID(),
    objectId: randomUUID(),
    projectId,
    relativePath: `资料-${i}.md`,
    text: `第 ${i} 份本地测试资料。`,
  }));
  // Independent fixture objects keep their own durable command identities.
  // Bound concurrency so setup does not serialize 25 unrelated HTTP writes
  // into the layout test's unchanged 30-second interaction budget.
  for (let offset = 0; offset < documents.length; offset += 3) {
    await Promise.all(
      documents
        .slice(offset, offset + 3)
        .map((document) => source.importDocument(document)),
    );
  }
  await page.reload();
  await expect(page.locator(".artifact-card")).toHaveCount(25);
  const results = page.getByRole("region", { name: "内容列表", exact: true });
  await results.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  expect(await results.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  expect((await chrome.boundingBox())!.y).toBe(before.y);
  await page.screenshot({ path: "test-results/compact-library.png" });

  await openSettings(page, "外观");
  const appearance = page.getByRole("region", { name: "外观设置面板" });
  expect((await appearance.boundingBox())!.x).toBeGreaterThanOrEqual(0);
  await page.keyboard.press("Escape");
  await expect(
    page.getByRole("button", { name: "用户菜单", exact: true }),
  ).toBeFocused();
  await page.locator(".sidebar-header .notification-trigger").click();
  await expect(
    page.getByRole("dialog", { name: "通知", exact: true }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(
    page.locator(".sidebar-header .notification-trigger"),
  ).toBeFocused();

  const manifest = JSON.parse(
    readFileSync("examples/applications/scratchpad.json", "utf8"),
  );
  for (let i = 0; i < 5; i++) {
    const app = {
      ...manifest,
      id: `test.compact-${i}`,
      title: `多标签工作便笺 ${i}`,
    };
    await source.installUiPackage(randomUUID(), app);
    await source.launchAppView({
      commandId: randomUUID(),
      projectId,
      appId: app.id,
      packageVersion: app.version,
      state: {},
    });
  }
  await page.reload();
  await expect(runningApps.getByRole("button", { name: /^多标签工作便笺/ })).toHaveCount(5);
  await page.setViewportSize({ width: 760, height: 540 });
  await runningApps
    .getByRole("button", { name: "多标签工作便笺 4", exact: true })
    .click();
  await expect(
    runningApps.getByRole("button", { name: "多标签工作便笺 4", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await page.getByLabel("隐藏侧边栏", { exact: true }).click();
  const frame = page.locator(
    '.application-pane:not([hidden]) iframe[title="多标签工作便笺 4应用界面"]',
  );
  const bounds = (await frame.boundingBox())!;
  expect(bounds.y).toBe(48);
  expect(bounds.y + bounds.height).toBeLessThanOrEqual(540);
  expect((await toolbar.boundingBox())!.height).toBe(48);
  expect(
    await page
      .locator(".app")
      .evaluate((el) => el.scrollWidth > el.clientWidth + 1),
  ).toBe(false);
  await page.getByLabel("显示侧边栏", { exact: true }).click();
  await expect(
    page.getByRole("button", { name: "用户菜单", exact: true }),
  ).toBeVisible();
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "资料", exact: true })
    .click();
  await page.locator(".composer-reopen").click();
  await page.getByLabel("AI 输入内容").fill("紧凑界面仍保留草稿");
  await page.getByLabel("AI 输入内容").press("ControlOrMeta+j");
  await expect(page.locator(".composer-reopen")).toBeFocused();
  await page.keyboard.press("ControlOrMeta+j");
  await expect(page.getByLabel("AI 输入内容")).toHaveValue(
    "紧凑界面仍保留草稿",
  );
});

test("移动端 Safari 键盘偏移时应用固定贴合可视视口，收起后恢复全屏", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const vvTarget = new EventTarget();
    const vvState = {
      width: window.innerWidth,
      height: window.innerHeight,
      offsetLeft: 0,
      offsetTop: 0,
      pageLeft: 0,
      pageTop: 0,
      scale: 1,
    };
    const fakeVV = {
      get width() {
        return vvState.width;
      },
      get height() {
        return vvState.height;
      },
      get offsetLeft() {
        return vvState.offsetLeft;
      },
      get offsetTop() {
        return vvState.offsetTop;
      },
      get pageLeft() {
        return vvState.pageLeft;
      },
      get pageTop() {
        return vvState.pageTop;
      },
      get scale() {
        return vvState.scale;
      },
      addEventListener: vvTarget.addEventListener.bind(vvTarget),
      removeEventListener: vvTarget.removeEventListener.bind(vvTarget),
      dispatchEvent: vvTarget.dispatchEvent.bind(vvTarget),
    };
    Object.defineProperty(window, "visualViewport", {
      configurable: true,
      get: () => fakeVV,
    });
    (
      window as unknown as {
        __setTestVisualViewport: (patch: {
          height?: number;
          offsetTop?: number;
          scale?: number;
        }) => void;
      }
    ).__setTestVisualViewport = (patch) => {
      if (patch.height !== undefined) vvState.height = patch.height;
      if (patch.offsetTop !== undefined) {
        vvState.offsetTop = patch.offsetTop;
        vvState.pageTop = patch.offsetTop;
      }
      if (patch.scale !== undefined) vvState.scale = patch.scale;
      vvTarget.dispatchEvent(new Event("resize"));
      vvTarget.dispatchEvent(new Event("scroll"));
    };
  });

  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");

  for (const mode of [
    { themeLabel: "亮色", scenery: false },
    { themeLabel: "暗色", scenery: true },
    { themeLabel: "亮色", scenery: true },
  ]) {
    await page.getByRole("button", { name: "打开导航菜单", exact: true }).click();
    await page
      .locator(".sidebar-header")
      .getByRole("button", { name: "外观设置", exact: true })
      .click();
    const panel = page.getByRole("group", { name: "外观设置面板" });
    await expect(panel).toBeVisible();
    await panel
      .getByRole("button", { name: mode.themeLabel, exact: true })
      .click();
    await panel
      .getByRole("button", { name: mode.scenery ? "光影" : "纯色", exact: true })
      .click();
    await page.keyboard.press("Escape");
    await page
      .getByRole("navigation", { name: "主导航" })
      .getByRole("button", { name: "对话", exact: true })
      .click();

    const composer = page.locator(".composer-dock");
    await expect(composer).toBeVisible();

    await page.evaluate(() => {
      (
        window as unknown as {
          __setTestVisualViewport: (patch: {
            height?: number;
            offsetTop?: number;
            scale?: number;
          }) => void;
        }
      ).__setTestVisualViewport({ height: 420, offsetTop: 320, scale: 1 });
    });

    await expect
      .poll(() =>
        page.evaluate(() => {
          const root = document.documentElement;
          const app = document.querySelector(".app")!;
          const dock = document.querySelector(".composer-dock")!;
          const appStyle = getComputedStyle(app);
          const dockRect = dock.getBoundingClientRect();
          return {
            vh: root.style.getPropertyValue("--visual-viewport-height"),
            topVar: root.style.getPropertyValue("--visual-viewport-offset-top"),
            bottomVar: root.style.getPropertyValue(
              "--visual-viewport-bottom-inset",
            ),
            keyboardOpen: root.dataset.keyboardOpen,
            position: appStyle.position,
            top: appStyle.top,
            height: appStyle.height,
            dockBottom: Math.round(dockRect.bottom),
            dockTop: Math.round(dockRect.top),
          };
        }),
      )
      .toMatchObject({
        vh: "420px",
        topVar: "320px",
        bottomVar: "104px",
        keyboardOpen: "true",
        position: "fixed",
        top: "320px",
        height: "420px",
      });

    const dockMetrics = await page.evaluate(() => {
      const rect = document
        .querySelector(".composer-dock")!
        .getBoundingClientRect();
      return { top: rect.top, bottom: rect.bottom };
    });
    expect(dockMetrics.bottom).toBeGreaterThanOrEqual(726);
    expect(dockMetrics.bottom).toBeLessThanOrEqual(742);
    expect(dockMetrics.top).toBeGreaterThan(320);

    await page.evaluate(() => {
      (
        window as unknown as {
          __setTestVisualViewport: (patch: {
            height?: number;
            offsetTop?: number;
            scale?: number;
          }) => void;
        }
      ).__setTestVisualViewport({ height: 844, offsetTop: 0, scale: 1 });
    });

    await expect
      .poll(() =>
        page.evaluate(() => {
          const root = document.documentElement;
          const appStyle = getComputedStyle(document.querySelector(".app")!);
          return {
            keyboardOpen: root.dataset.keyboardOpen ?? null,
            top: appStyle.top,
            height: appStyle.height,
          };
        }),
      )
      .toEqual({
        keyboardOpen: null,
        top: "0px",
        height: "844px",
      });
  }
});

test("移动端顶部与安全区之间无高光亮线，桌面浮层画布保留玻璃高光", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");

  for (const mode of [
    { themeLabel: "亮色", scenery: false },
    { themeLabel: "暗色", scenery: false },
    { themeLabel: "亮色", scenery: true },
    { themeLabel: "暗色", scenery: true },
  ]) {
    await page.getByRole("button", { name: "打开导航菜单", exact: true }).click();
    const sidebarShadow = await page.evaluate(
      () => getComputedStyle(document.querySelector(".sidebar")!).boxShadow,
    );
    expect(sidebarShadow).not.toContain("inset");

    await page
      .locator(".sidebar-header")
      .getByRole("button", { name: "外观设置", exact: true })
      .click();
    const panel = page.getByRole("group", { name: "外观设置面板" });
    await expect(panel).toBeVisible();
    await panel
      .getByRole("button", { name: mode.themeLabel, exact: true })
      .click();
    await panel
      .getByRole("button", { name: mode.scenery ? "光影" : "纯色", exact: true })
      .click();
    await page.keyboard.press("Escape");
    await page.locator(".mobile-sidebar-close").click();

    const mobileChrome = await page.evaluate(() => {
      const canvas = getComputedStyle(
        document.querySelector(".workspace-canvas")!,
      );
      const topbar = getComputedStyle(
        document.querySelector(".workspace-canvas > .topbar")!,
      );
      return {
        canvasBoxShadow: canvas.boxShadow,
        canvasBorderTopWidth: canvas.borderTopWidth,
        topbarBoxShadow: topbar.boxShadow,
        topbarBorderTopWidth: topbar.borderTopWidth,
      };
    });
    expect(mobileChrome).toEqual({
      canvasBoxShadow: "none",
      canvasBorderTopWidth: "0px",
      topbarBoxShadow: "none",
      topbarBorderTopWidth: "0px",
    });
  }

  await page.setViewportSize({ width: 1440, height: 860 });
  await expect(page.locator(".app")).toHaveAttribute(
    "data-ambient-backdrop",
    "scenery",
  );
  const desktopCanvasShadow = await page.evaluate(
    () =>
      getComputedStyle(document.querySelector(".workspace-canvas")!).boxShadow,
  );
  expect(desktopCanvasShadow).toContain("inset");
});

test("移动端顶底浏览器壳与画布边缘平滑融色，桌面端保留悬浮原样", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");

  const setAppearance = async (themeLabel: string, scenery: boolean) => {
    await page.getByRole("button", { name: "打开导航菜单", exact: true }).click();
    await page
      .locator(".sidebar-header")
      .getByRole("button", { name: "外观设置", exact: true })
      .click();
    const panel = page.getByRole("group", { name: "外观设置面板" });
    await expect(panel).toBeVisible();
    await panel.getByRole("button", { name: themeLabel, exact: true }).click();
    await panel
      .getByRole("button", { name: scenery ? "光影" : "纯色", exact: true })
      .click();
    await page.keyboard.press("Escape");
    const drawerBg = await page.evaluate(() => ({
      sidebarBgImage: getComputedStyle(document.querySelector(".sidebar")!)
        .backgroundImage,
      sidebarBackdropBgImage: getComputedStyle(
        document.querySelector(".mobile-sidebar-backdrop")!,
      ).backgroundImage,
    }));
    await page.locator(".mobile-sidebar-close").click();
    return drawerBg;
  };

  for (const mode of [
    {
      themeLabel: "亮色",
      scenery: true,
      hex: "#f3f6fa",
      rgb: "rgb(243, 246, 250)",
      topFadeEnd: "84px)",
      bottomFadeEnd: "168px)",
    },
    {
      themeLabel: "暗色",
      scenery: true,
      hex: "#000000",
      rgb: "rgb(0, 0, 0)",
      topFadeEnd: "116px)",
      bottomFadeEnd: "144px)",
    },
  ]) {
    const drawerBg = await setAppearance(mode.themeLabel, mode.scenery);
    const metrics = await page.evaluate(() => {
      const root = document.documentElement;
      const meta = document.querySelector<HTMLMetaElement>(
        'meta[name="theme-color"]',
      );
      const htmlBg = getComputedStyle(root).backgroundColor;
      const bodyBg = getComputedStyle(document.body).backgroundColor;
      const appBg = getComputedStyle(
        document.querySelector(".app")!,
      ).backgroundColor;
      const backdrop = getComputedStyle(
        document.querySelector(".cosmic-backdrop")!,
      );
      const canvasBgImage = getComputedStyle(
        document.querySelector(".workspace-canvas")!,
      ).backgroundImage;
      const composerBoxShadow = getComputedStyle(
        document.querySelector(".composer")!,
      ).boxShadow;
      return {
        themeColor: meta?.content ?? null,
        chromeVar: root.style.getPropertyValue("--studio-browser-chrome").trim(),
        htmlBg,
        bodyBg,
        appBg,
        backdropBg: backdrop.backgroundColor,
        backdropPosition: backdrop.position,
        backdropMinHeight: backdrop.minHeight,
        composerBoxShadow,
        canvasBgImage,
        layerCount: (canvasBgImage.match(/linear-gradient\(/g) ?? []).length,
      };
    });

    expect(metrics.themeColor).toBe(mode.hex);
    expect(metrics.chromeVar).toBe(mode.hex);
    expect(metrics.htmlBg).toBe(mode.rgb);
    expect(metrics.bodyBg).toBe(mode.rgb);
    expect(metrics.appBg).toBe(mode.rgb);
    expect(metrics.backdropBg).toBe(mode.rgb);
    expect(metrics.backdropPosition).toBe("absolute");
    expect(metrics.backdropMinHeight).toBe("0px");
    expect(metrics.composerBoxShadow).not.toContain("28px");
    expect(metrics.layerCount).toBe(3);
    expect(metrics.canvasBgImage).toContain(mode.rgb);
    expect(metrics.canvasBgImage).toContain(`linear-gradient(${mode.rgb} 0px`);
    expect(metrics.canvasBgImage).toContain(mode.topFadeEnd);
    expect(metrics.canvasBgImage).toMatch(/linear-gradient\((?:0deg|to top)/);
    expect(metrics.canvasBgImage).toContain(mode.bottomFadeEnd);
    for (const img of [drawerBg.sidebarBgImage, drawerBg.sidebarBackdropBgImage]) {
      expect(img).toContain(`linear-gradient(${mode.rgb} 0px`);
      expect(img).toContain(mode.topFadeEnd);
      expect(img).toMatch(/linear-gradient\((?:0deg|to top)/);
      expect(img).toContain(mode.bottomFadeEnd);
    }
  }

  for (const solidMode of [
    {
      themeLabel: "亮色",
      chromeHex: "#ffffff",
      chromeRgb: "rgb(255, 255, 255)",
      canvasRgb: "rgb(255, 255, 255)",
    },
    {
      themeLabel: "暗色",
      chromeHex: "#000000",
      chromeRgb: "rgb(0, 0, 0)",
      canvasRgb: "rgb(27, 27, 31)",
    },
  ]) {
    const drawerBg = await setAppearance(solidMode.themeLabel, false);
    const solidMetrics = await page.evaluate(() => {
      const root = document.documentElement;
      const meta = document.querySelector<HTMLMetaElement>(
        'meta[name="theme-color"]',
      );
      const canvasStyle = getComputedStyle(
        document.querySelector(".workspace-canvas")!,
      );
      const composerDock = document.querySelector(".composer-dock");
      return {
        themeColor: meta?.content ?? null,
        chromeVar: root.style.getPropertyValue("--studio-browser-chrome").trim(),
        htmlBg: getComputedStyle(root).backgroundColor,
        bodyBg: getComputedStyle(document.body).backgroundColor,
        appBg: getComputedStyle(document.querySelector(".app")!)
          .backgroundColor,
        canvasBg: canvasStyle.backgroundColor,
        canvasBgImage: canvasStyle.backgroundImage,
        composerDockBg: composerDock
          ? getComputedStyle(composerDock).backgroundColor
          : null,
      };
    });

    expect(solidMetrics.themeColor).toBe(solidMode.chromeHex);
    expect(solidMetrics.chromeVar).toBe(solidMode.chromeHex);
    expect(solidMetrics.htmlBg).toBe(solidMode.chromeRgb);
    expect(solidMetrics.bodyBg).toBe(solidMode.chromeRgb);
    expect(solidMetrics.appBg).toBe(solidMode.chromeRgb);
    expect(solidMetrics.canvasBg).toBe(solidMode.canvasRgb);
    expect(solidMetrics.canvasBgImage).toContain(
      `linear-gradient(${solidMode.chromeRgb} 0px`,
    );
    expect(solidMetrics.canvasBgImage).toContain("72px)");
    expect(solidMetrics.canvasBgImage).toMatch(/linear-gradient\((?:0deg|to top)/);
    expect(solidMetrics.canvasBgImage).toContain("84px)");
    if (solidMetrics.composerDockBg !== null) {
      expect(solidMetrics.composerDockBg).toBe("rgba(0, 0, 0, 0)");
    }
    for (const img of [drawerBg.sidebarBgImage, drawerBg.sidebarBackdropBgImage]) {
      expect(img).toContain(`linear-gradient(${solidMode.chromeRgb} 0px`);
      expect(img).toContain("72px)");
      expect(img).toMatch(/linear-gradient\((?:0deg|to top)/);
      expect(img).toContain("84px)");
    }
  }

  await page.setViewportSize({ width: 1440, height: 860 });
  await expect
    .poll(() =>
      page.evaluate(() =>
        document
          .querySelector<HTMLMetaElement>('meta[name="theme-color"]')
          ?.getAttribute("content"),
      ),
    )
    .toBe("#121214");

  await page.getByRole("button", { name: "外观设置", exact: true }).click();
  const desktopPanel = page.getByRole("group", { name: "外观设置面板" });
  await desktopPanel.getByRole("button", { name: "亮色", exact: true }).click();
  await expect
    .poll(() =>
      page.evaluate(() =>
        document
          .querySelector<HTMLMetaElement>('meta[name="theme-color"]')
          ?.getAttribute("content"),
      ),
    )
    .toBe("#f3f3f6");

  const desktopSolidMetrics = await page.evaluate(() => ({
    canvasBgImage: getComputedStyle(document.querySelector(".workspace-canvas")!)
      .backgroundImage,
    sidebarBgImage: getComputedStyle(document.querySelector(".sidebar")!)
      .backgroundImage,
  }));
  expect(desktopSolidMetrics.canvasBgImage).toBe("none");
  expect(desktopSolidMetrics.sidebarBgImage).toBe("none");

  await desktopPanel.getByRole("button", { name: "光影", exact: true }).click();
  await expect(page.locator(".app")).toHaveAttribute(
    "data-ambient-backdrop",
    "scenery",
  );
  const desktopMetrics = await page.evaluate(() => {
    const img = getComputedStyle(
      document.querySelector(".workspace-canvas")!,
    ).backgroundImage;
    const backdropPosition = getComputedStyle(
      document.querySelector(".cosmic-backdrop")!,
    ).position;
    return {
      layers: (img.match(/linear-gradient\(/g) ?? []).length,
      backdropPosition,
    };
  });
  expect(desktopMetrics.layers).toBe(1);
  expect(desktopMetrics.backdropPosition).toBe("fixed");
});
