import { randomUUID } from "node:crypto";
import type { Locator, Page } from "@playwright/test";
import { terminalApplication } from "../packages/core/src/applications.js";
import {
  test,
  expect,
  conversationClient,
} from "./project-conversation-fixture.js";
import {
  enableExperimentalApps,
  openAppShortcutMenuItem,
  openInput,
  openWorkspaceDesk,
} from "./interaction-helpers.js";
import { openSettings } from "./settings-helpers.js";

async function readStoredPrefs(page: Page) {
  return page.evaluate(() => {
    const key = Object.keys(localStorage).find((k) =>
      k.endsWith(":preferences"),
    );
    return key ? JSON.parse(localStorage.getItem(key)!) : {};
  });
}

async function mouseDragBetween(
  page: Page,
  from: Locator,
  toPoint: { x: number; y: number },
  onMidDrag?: () => Promise<void>,
) {
  const box = (await from.boundingBox())!;
  const startX = box.x + box.width / 2;
  const startY = box.y + box.height / 2;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(toPoint.x, toPoint.y, { steps: 12 });
  if (onMidDrag) await onMidDrag();
  await page.mouse.up();
}

test("默认4个核心应用（对话与项目可展开）与无图钉交互、展开收起及左右栏独立固定", async ({
  page,
}) => {
  await page.goto("/");
  await enableExperimentalApps(page);
  const source = await conversationClient(page);
  const projectTitle = `TEST 侧栏项目 ${randomUUID().slice(0, 6)}`;
  await source.createProject(projectTitle, randomUUID(), randomUUID());
  await page.reload();

  const nav = page.getByRole("navigation", { name: "主导航", exact: true });
  const triggers = nav.locator(".sidebar-app-trigger");
  await expect(triggers).toHaveCount(4);
  expect(
    await triggers.evaluateAll((buttons) =>
      buttons.map((b) => b.dataset.sidebarKey),
    ),
  ).toEqual([
    "morphz.dialogue@1.0.0",
    "morphz.inbox@1.0.0",
    "morphz.objects@1.0.0",
    "morphz.projects@1.0.0",
  ]);
  await expect(nav.getByRole("button", { name: "工作台", exact: true })).toHaveCount(
    0,
  );
  await expect(
    nav.getByRole("button", { name: "应用管理", exact: true }),
  ).toHaveCount(0);
  // Only one "项目" heading/row exists (duplicate .sidebar-section removed).
  await expect(page.locator(".sidebar-section")).toHaveCount(0);
  await expect(page.locator(".sidebar .sidebar-project-list")).toBeVisible();
  await expect(
    page.locator(".sidebar .sidebar-project-list").getByText(projectTitle),
  ).toBeVisible();

  // Collapse & expand 项目 subtree: collapsing unmounts .sidebar-project-list and persists reload.
  await page.getByRole("button", { name: "收起项目", exact: true }).click();
  await expect(page.locator(".sidebar .sidebar-project-list")).toHaveCount(0);
  await page.reload();
  await expect(page.locator(".sidebar .sidebar-project-list")).toHaveCount(0);
  await page.getByRole("button", { name: "展开项目", exact: true }).click();
  await expect(page.locator(".sidebar .sidebar-project-list")).toBeVisible();

  // Unsent dialogue draft stays preserved while managing & opening pinned apps.
  const input = await openInput(page);
  const draft = "TEST 固定应用不丢失输入草稿";
  await input.fill(draft);

  await page.getByRole("button", { name: "全部应用", exact: true }).click();
  const launcher = page.getByRole("group", { name: "选择应用", exact: true });
  await expect(launcher).toBeVisible();
  await expect(launcher.locator(".application-dock-pin")).toHaveCount(0);

  // Screenshot: expanded light mode with clean "全部应用" + top-layer context menu.
  const terminalTile = launcher.getByRole("button", {
    name: "打开Terminal",
    exact: true,
  });
  await terminalTile.click({ button: "right" });
  const shortcutMenu = page.locator('[data-app-shortcut-menu="true"]');
  await expect(shortcutMenu).toBeVisible();
  await page.screenshot({
    path: test.info().outputPath(`sidebar-expanded-light-menu.png`),
    animations: "disabled",
  });

  await shortcutMenu
    .getByRole("menuitem", { name: "固定到左侧栏", exact: true })
    .click();
  await page.keyboard.press("Escape");
  await expect(triggers).toHaveCount(5);
  await expect(
    nav.getByRole("button", { name: terminalApplication.title, exact: true }),
  ).toBeVisible();
  // Dock remained independent (browser + script-studio only; no terminal yet).
  await expect(
    page
      .locator(".application-dock-pins")
      .getByRole("button", { name: "打开Terminal", exact: true }),
  ).toHaveCount(0);

  // Pinned Terminal inside sidebar renders monochrome outline SVG (NOT .application-emblem),
  // whereas Dock/Launcher keeps full-color .application-emblem.
  const terminalSidebarTrigger = nav.locator(
    '[data-sidebar-key="morphz.terminal@1.0.0"]',
  );
  await expect(terminalSidebarTrigger.locator(".application-emblem")).toHaveCount(0);
  await expect(terminalSidebarTrigger.locator("svg")).toBeVisible();

  // Opening pinned Terminal launches cleanly; returning to 对话 preserves draft.
  await nav
    .getByRole("button", { name: terminalApplication.title, exact: true })
    .click();
  await expect(
    page.locator(".topbar .toolbar-title"),
  ).toHaveText(terminalApplication.title);
  await expect(terminalSidebarTrigger).toHaveAttribute("aria-current", "page");
  await nav.getByRole("button", { name: "对话", exact: true }).click();
  await expect(await openInput(page)).toHaveValue(draft);

  // Dock internal reorder parts icons horizontally and shows un-occluded bare icon ghost.
  const browserShortcut = page.locator(
    '.application-dock-pins [data-dock-key="morphz.browser@1.0.0"]',
  );
  const studioShortcut = page.locator(
    '.application-dock-pins [data-dock-key="morphz.script-studio@1.0.0"]',
  );
  const studioBox = (await studioShortcut.boundingBox())!;
  await mouseDragBetween(
    page,
    browserShortcut,
    { x: studioBox.x + 4, y: studioBox.y + studioBox.height / 2 },
    async () => {
      const ghost = page.locator(
        '.app-drag-ghost[data-variant="dock-icon"][data-intent="reorder-dock"]',
      );
      await expect(ghost).toBeVisible();
      await expect(studioShortcut).toHaveAttribute("data-drop-before", "true");
      await expect
        .poll(() =>
          studioShortcut.evaluate((el) =>
            parseFloat(getComputedStyle(el).marginInlineStart),
          ),
        )
        .toBeGreaterThan(0);
      await page.screenshot({
        path: test.info().outputPath(`sidebar-drag-dock-parting.png`),
        animations: "disabled",
      });
    },
  );
  // Restore original Dock order cleanly so assertions remain isolated.
  await mouseDragBetween(page, browserShortcut, {
    x: studioBox.x + studioBox.width + 16,
    y: studioBox.y + studioBox.height / 2,
  });

  // Desktop mouse drag inside sidebar to reorder, then drag rightward out to remove shortcut.
  const terminalTrigger = nav.locator('[data-sidebar-key="morphz.terminal@1.0.0"]');
  const firstTriggerBox = (await nav
    .locator('[data-sidebar-key="morphz.dialogue@1.0.0"]')
    .boundingBox())!;
  await mouseDragBetween(
    page,
    terminalTrigger,
    {
      x: firstTriggerBox.x + firstTriggerBox.width / 2,
      y: firstTriggerBox.y + 4,
    },
    async () => {
      const ghost = page.locator(
        '.app-drag-ghost[data-variant="sidebar-row"][data-intent="reorder-sidebar"]',
      );
      await expect(ghost).toBeVisible();
      await expect(
        nav.locator('[data-sidebar-key="morphz.dialogue@1.0.0"]')
          .locator("xpath=ancestor::div[contains(@class,'sidebar-app-item')]"),
      ).toHaveAttribute("data-drop-before", "true");
      await page.screenshot({
        path: test.info().outputPath(`sidebar-drag-reorder-ghost.png`),
        animations: "disabled",
      });
    },
  );
  await expect
    .poll(async () =>
      triggers.evaluateAll((buttons) => buttons[0]?.dataset.sidebarKey),
    )
    .toBe("morphz.terminal@1.0.0");

  // Keyboard Alt+ArrowDown moves it down one slot; Alt+ArrowUp moves it back.
  await terminalTrigger.focus();
  await page.keyboard.press("Alt+ArrowDown");
  await expect
    .poll(async () =>
      triggers.evaluateAll((buttons) => buttons[1]?.dataset.sidebarKey),
    )
    .toBe("morphz.terminal@1.0.0");

  // Drag rightward outside sidebar removes only the shortcut.
  await mouseDragBetween(page, terminalTrigger, { x: 460, y: 260 }, async () => {
    const ghost = page.locator('.app-drag-ghost[data-intent="remove"]');
    await expect(ghost).toBeVisible();
    await expect(ghost.locator(".app-drag-ghost-hint")).toContainText(
      "松开移除",
    );
    await page.screenshot({
      path: test.info().outputPath(`sidebar-drag-remove-ghost.png`),
      animations: "disabled",
    });
  });
  await expect(triggers).toHaveCount(4);

  // Dragging writing from Dock launcher left into sidebar pins it at top, then Shift+F10 removes it.
  await page.getByRole("button", { name: "全部应用", exact: true }).click();
  const writingTile = launcher.getByRole("button", {
    name: "打开写作",
    exact: true,
  });
  const inboxBox = (await nav
    .locator('[data-sidebar-key="morphz.inbox@1.0.0"]')
    .boundingBox())!;
  await mouseDragBetween(
    page,
    writingTile,
    {
      x: inboxBox.x + inboxBox.width / 2,
      y: inboxBox.y + 4,
    },
    async () => {
      const ghost = page.locator(
        '.app-drag-ghost[data-variant="dock-pill"][data-intent="pin-sidebar"]',
      );
      await expect(ghost).toBeVisible();
      await expect(nav).toHaveAttribute("data-drag-over", "true");
      await page.screenshot({
        path: test.info().outputPath(`sidebar-drag-launcher-ghost.png`),
        animations: "disabled",
      });
    },
  );
  await page.keyboard.press("Escape");
  await expect(
    nav.locator('[data-sidebar-key="morphz.writing@1.0.0"]'),
  ).toBeVisible();

  await nav.locator('[data-sidebar-key="morphz.writing@1.0.0"]').focus();
  await page.keyboard.press("Shift+F10");
  await openAppShortcutMenuItem(
    page,
    nav.locator('[data-sidebar-key="morphz.writing@1.0.0"]'),
    "从左侧栏移除",
  );
  await expect(triggers).toHaveCount(4);

  // Desk management grid "…" menu also supports pinning without persistent thumbtacks.
  await enableExperimentalApps(page);
  await openWorkspaceDesk(page);
  const manageTerminalBtn = page.getByRole("button", {
    name: "管理Terminal快捷入口",
    exact: true,
  });
  await manageTerminalBtn.click();
  await page
    .getByRole("group", { name: "Terminal快捷操作", exact: true })
    .getByRole("button", { name: "固定到左侧栏", exact: true })
    .click();
  await expect(
    nav.locator('[data-sidebar-key="morphz.terminal@1.0.0"]'),
  ).toBeVisible();

  // Right-click left SidebarToggle opens 3-state display menu while left-click keeps 2-state toggle.
  const app = page.locator(".app");
  const sidebarToggle = page.locator(".sidebar-toggle");
  await sidebarToggle.click({ button: "right" });
  const sidebarModeMenu = page.getByRole("menu", {
    name: "侧栏显示模式",
    exact: true,
  });
  await expect(sidebarModeMenu).toBeVisible();
  await expect(
    sidebarModeMenu.getByRole("menuitemradio", { name: "展开侧栏", exact: true }),
  ).toHaveAttribute("aria-checked", "true");
  await page.screenshot({
    path: test.info().outputPath(`sidebar-toggle-mode-menu.png`),
    animations: "disabled",
  });
  await sidebarModeMenu
    .getByRole("menuitemradio", { name: "仅显示图标", exact: true })
    .click();
  await expect(app).toHaveClass(/sidebar-compact/);
  await expect.poll(async () =>
    Math.round((await page.locator("#workspace-sidebar").boundingBox())!.width),
  ).toBe(80);
  // Left-click hides then restores compact 80px rail without losing mode preference.
  await sidebarToggle.click();
  await expect(app).toHaveClass(/sidebar-hidden/);
  await sidebarToggle.click();
  await expect(app).toHaveClass(/sidebar-compact/);
  await sidebarToggle.click({ button: "right" });
  await expect(sidebarModeMenu).toBeVisible();
  await expect(
    sidebarModeMenu.getByRole("menuitemradio", { name: "仅显示图标", exact: true }),
  ).toHaveAttribute("aria-checked", "true");
  await sidebarModeMenu
    .getByRole("menuitemradio", { name: "展开侧栏", exact: true })
    .click();
  await expect(app).not.toHaveClass(/sidebar-compact/);
  await expect.poll(async () =>
    Math.round((await page.locator("#workspace-sidebar").boundingBox())!.width),
  ).toBe(280);
});

test("Phase 2 第三方 GUI/无界面/不可用认知应用固定策略与零预取降级", async ({
  page,
}) => {
  const hashA = "a".repeat(64);
  const hashB = "b".repeat(64);
  const hashC = "c".repeat(64);
  const now = "2026-12-01T00:00:00.000Z";
  const mockCatalog = {
    versions: [
      {
        appId: "thirdparty.guinotepad",
        version: "1.0.0",
        definitionHash: hashA,
        title: "灵感卡片",
        description: "带界面的第三方认知应用",
        icon: "document",
        iconImage:
          "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
        registeredAt: now,
        installationState: "active",
        harness: null,
        ui: { packageVersion: "1.0.0", sha256: hashA },
        grant: {
          appId: "thirdparty.guinotepad",
          version: "1.0.0",
          state: "active",
          revision: 1,
          consentedAt: now,
          updatedAt: now,
        },
      },
      {
        appId: "thirdparty.headless",
        version: "1.0.0",
        definitionHash: hashB,
        title: "纯命令工具",
        description: "无界面认知应用",
        icon: "code",
        registeredAt: now,
        installationState: "active",
        harness: null,
        ui: null,
        grant: {
          appId: "thirdparty.headless",
          version: "1.0.0",
          state: "active",
          revision: 1,
          consentedAt: now,
          updatedAt: now,
        },
      },
      {
        appId: "thirdparty.lockedgui",
        version: "1.0.0",
        definitionHash: hashC,
        title: "受限审阅台",
        description: "未授权的第三方 GUI 应用",
        icon: "layers",
        registeredAt: now,
        installationState: "active",
        harness: null,
        ui: { packageVersion: "1.0.0", sha256: hashC },
        grant: null,
      },
    ],
    connections: [
      {
        appId: "thirdparty.guinotepad",
        instanceId: "inst-gui",
        serviceId: "svc-gui",
        dataAuthorityId: "auth-gui",
        connectionId: "conn-gui",
        state: "active",
        revision: 1,
        createdAt: now,
        updatedAt: now,
      },
      {
        appId: "thirdparty.headless",
        instanceId: "inst-headless",
        serviceId: "svc-headless",
        dataAuthorityId: "auth-headless",
        connectionId: "conn-headless",
        state: "active",
        revision: 1,
        createdAt: now,
        updatedAt: now,
      },
    ],
    nextVersionsAfter: null,
    nextConnectionsAfter: null,
  };

  const viewUiRequests: string[] = [];
  await page.route("**/api/platform/bootstrap**", async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    if (json && typeof json === "object") {
      json.startup = {
        ...(json.startup ?? {}),
        cognitiveApps: mockCatalog,
      };
    }
    await route.fulfill({
      response,
      contentType: "application/json",
      body: JSON.stringify(json),
    });
  });
  await page.route("**/api/platform/cognitive-apps/list", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(mockCatalog),
    });
  });
  await page.route("**/api/platform/cognitive-app-views/**", async (route) => {
    viewUiRequests.push(route.request().url());
    await route.abort();
  });

  await page.goto("/");
  await page.getByRole("button", { name: "全部应用", exact: true }).click();
  const launcher = page.getByRole("group", { name: "选择应用", exact: true });

  // Headless cognitive app omits "固定到左侧栏".
  const headlessTile = launcher.getByRole("button", {
    name: /用于本次输入：纯命令工具/,
  });
  await headlessTile.click({ button: "right" });
  const headlessMenu = page.locator('[data-app-shortcut-menu="true"]');
  await expect(headlessMenu).toBeVisible();
  await expect(
    headlessMenu.getByRole("menuitem", { name: "固定到左侧栏", exact: true }),
  ).toHaveCount(0);
  await expect(
    headlessMenu.getByRole("menuitem", { name: "固定到 Dock", exact: true }),
  ).toBeVisible();
  await page.keyboard.press("Escape");

  // GUI-capable cognitive app supports pinning to sidebar (desaturated template filter)
  // while keeping full color inside "全部应用", and opens choice gate on click.
  const guiTile = launcher.getByRole("button", {
    name: /打开界面：灵感卡片/,
  });
  await expect(guiTile.locator("img")).toHaveCSS("filter", "none");
  await openAppShortcutMenuItem(page, guiTile, "固定到左侧栏");
  await page.keyboard.press("Escape");

  const guiKey = `cognitive:thirdparty.guinotepad@1.0.0#${hashA}`;
  const lockedKey = `cognitive:thirdparty.lockedgui@1.0.0#${hashC}`;
  const nav = page.getByRole("navigation", { name: "主导航", exact: true });
  const guiTrigger = nav.locator(`[data-sidebar-key="${guiKey}"]`);
  await expect(guiTrigger).toBeVisible();
  expect(
    await guiTrigger.locator("img").evaluate((img) => getComputedStyle(img).filter),
  ).toContain("grayscale(1)");
  expect(viewUiRequests).toEqual([]);

  await nav.locator(`[data-sidebar-key="${guiKey}"]`).click();
  await expect(
    page.getByRole("dialog", { name: "打开应用界面", exact: true }),
  ).toBeVisible();
  await page.keyboard.press("Escape");

  // Persist unavailable (not-granted) GUI cognitive pin; verify safe degraded display + zero UI fetch + survival.
  await page.evaluate((locked) => {
    const prefKey = Object.keys(localStorage).find((k) =>
      k.endsWith(":preferences"),
    )!;
    const prev = JSON.parse(localStorage.getItem(prefKey)!);
    localStorage.setItem(
      prefKey,
      JSON.stringify({
        ...prev,
        sidebarApplications: [
          ...(prev.sidebarApplications ?? []),
          locked,
        ],
      }),
    );
  }, lockedKey);
  await page.reload();

  const lockedTrigger = nav.locator(`[data-sidebar-key="${lockedKey}"]`);
  await expect(lockedTrigger).toBeVisible();
  await expect(lockedTrigger).toHaveAttribute("data-unavailable", "true");
  expect(viewUiRequests).toEqual([]);

  // Reordering another pin preserves lockedKey in prefs; clicking lockedTrigger safely opens desk management instead of fetching UI.
  await openAppShortcutMenuItem(
    page,
    nav.locator(`[data-sidebar-key="${guiKey}"]`),
    "上移",
  );
  await expect
    .poll(async () => (await readStoredPrefs(page)).sidebarApplications)
    .toContain(lockedKey);
  await lockedTrigger.click();
  await expect(
    page.getByRole("dialog", { name: "管理应用", exact: true }),
  ).toBeVisible();
  expect(viewUiRequests).toEqual([]);
});

test("唯一对话保留显示、全部移出进入纯净空侧栏顶栏接管、收起与80px图标窄栏及移动端适配", async ({
  page,
  browser,
}) => {
  await page.goto("/");
  await enableExperimentalApps(page);
  await conversationClient(page);
  const nav = page.getByRole("navigation", { name: "主导航", exact: true });

  // Pin Terminal so compact rail renders both core + bundled apps cleanly.
  await page.getByRole("button", { name: "全部应用", exact: true }).click();
  await openAppShortcutMenuItem(
    page,
    page.getByRole("button", { name: "打开Terminal", exact: true }),
    "固定到左侧栏",
  );
  await page.keyboard.press("Escape");

  // Morph 2: Compact 80px icon-only rail in dark & light themes.
  const handle = page.getByRole("separator", {
    name: "调整左侧栏宽度",
    exact: true,
  });
  for (const [label, appearance] of [
    ["暗色", "dark"],
    ["亮色", "light"],
  ] as const) {
    const settings = await openSettings(page, "外观");
    await settings.getByRole("button", { name: label, exact: true }).click();
    await page.keyboard.press("Escape");
    await handle.focus();
    await page.keyboard.press("Home");
    await expect(page.locator(".app")).toHaveClass(/sidebar-compact/);
    await expect(page.locator(".sidebar-app-controls")).toHaveCount(0);
    await expect(page.locator(".sidebar-app-children")).toHaveCount(0);
    await expect(page.locator(".sidebar-nav-label")).toHaveCount(0);
    await expect(nav.locator(".sidebar-app-trigger")).toHaveCount(5);
    await nav
      .locator('[data-sidebar-key="morphz.projects@1.0.0"]')
      .click();
    await expect(
      page.getByRole("region", { name: "项目目录", exact: true }),
    ).toBeVisible();
    await page.screenshot({
      path: test.info().outputPath(`sidebar-compact-${appearance}.png`),
      animations: "disabled",
    });
  }
  await handle.focus();
  await page.keyboard.press("End");
  await nav.locator('[data-sidebar-key="morphz.dialogue@1.0.0"]').click();

  // Morph 3: Collapsed sidebar + left-edge ghost dropzone restore.
  await page.getByRole("button", { name: "隐藏侧边栏", exact: true }).click();
  await expect(page.locator(".app")).toHaveClass(/sidebar-hidden/);
  await page.getByRole("button", { name: "全部应用", exact: true }).click();
  const launcher = page.getByRole("group", { name: "选择应用", exact: true });
  await mouseDragBetween(
    page,
    launcher.getByRole("button", { name: "打开写作", exact: true }),
    { x: 28, y: 360 },
    async () => {
      const ghost = page.locator(".sidebar-ghost-dropzone");
      await expect(ghost).toBeVisible();
      await expect(ghost).toHaveAttribute("data-over", "true");
      await page.screenshot({
        path: test.info().outputPath(`sidebar-collapsed-ghost-dropzone.png`),
        animations: "disabled",
      });
    },
  );
  await page.keyboard.press("Escape");
  await expect(page.locator(".app")).not.toHaveClass(/sidebar-hidden/);
  await expect(
    nav.locator('[data-sidebar-key="morphz.writing@1.0.0"]'),
  ).toBeVisible();

  // Dark expanded screenshot.
  const darkSettings = await openSettings(page, "外观");
  await darkSettings.getByRole("button", { name: "暗色", exact: true }).click();
  await page.keyboard.press("Escape");
  await page.screenshot({
    path: test.info().outputPath(`sidebar-expanded-dark.png`),
    animations: "disabled",
  });

  // Leaving ONLY 对话 keeps the sidebar visible (zero special-casing).
  for (const key of [
    "morphz.inbox@1.0.0",
    "morphz.objects@1.0.0",
    "morphz.projects@1.0.0",
    "morphz.terminal@1.0.0",
    "morphz.writing@1.0.0",
  ]) {
    await openAppShortcutMenuItem(
      page,
      nav.locator(`[data-sidebar-key="${key}"]`),
      "从左侧栏移除",
    );
  }
  await expect(page.locator("aside.sidebar")).toBeVisible();
  await expect(nav.locator(".sidebar-app-trigger")).toHaveCount(1);

  // Morph 4: Removing 对话 too hides sidebar, persists [], and hands global chrome to WorkspaceTopbar.
  await openAppShortcutMenuItem(
    page,
    nav.locator('[data-sidebar-key="morphz.dialogue@1.0.0"]'),
    "从左侧栏移除",
  );
  await expect(page.locator("aside.sidebar")).toHaveCount(0);
  await expect(page.locator(".app")).toHaveClass(/sidebar-empty/);
  await expect(page.locator(".sidebar-toggle")).toHaveCount(0);
  await expect(page.locator(".mobile-nav-trigger")).toHaveCount(0);
  await expect
    .poll(async () => (await readStoredPrefs(page)).sidebarApplications)
    .toEqual([]);
  await page.reload();
  await expect(page.locator("aside.sidebar")).toHaveCount(0);
  await expect(page.locator(".startup-splash-overlay")).toHaveCount(0);
  // Single instance of ProfileMenu trigger & Wordmark inside Topbar.
  await expect(page.locator(".topbar .wordmark.agent-presence")).toBeVisible();
  await expect(page.locator(".topbar .wordmark.agent-presence")).toHaveCount(1);
  await expect(
    page
      .locator(".topbar")
      .getByRole("button", { name: "用户菜单", exact: true }),
  ).toHaveCount(1);
  // 零侧栏时右上角不再放重复的全局搜索放大镜，全局搜索仍可通过用户菜单与 ⌘K 进入。
  await expect(page.locator(".topbar .sidebar-search")).toHaveCount(0);
  await page.screenshot({
    path: test.info().outputPath(`sidebar-empty-dark.png`),
    animations: "disabled",
  });
  await page
    .locator(".topbar")
    .getByRole("button", { name: "用户菜单", exact: true })
    .click();
  await page
    .locator(".profile-menu")
    .getByRole("button", { name: "搜索资料", exact: true })
    .click();
  await expect(page.getByRole("dialog", { name: "搜索资料" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "搜索资料" })).toHaveCount(0);

  // Navigating away from dialogue exposes the quick "返回对话" trigger inside Topbar.
  await page.getByRole("button", { name: "全部应用", exact: true }).click();
  await launcher.getByRole("button", { name: "打开事项", exact: true }).click();
  const returnDialogue = page.locator(".topbar-return-dialogue");
  await expect(returnDialogue).toBeVisible();
  await returnDialogue.click();
  await expect(returnDialogue).toHaveCount(0);

  // Light empty pure-chat screenshot & restore via left-edge ghost dropzone.
  await page
    .locator(".topbar")
    .getByRole("button", { name: "外观设置", exact: true })
    .click();
  await page.getByRole("button", { name: "亮色", exact: true }).click();
  await page.keyboard.press("Escape");
  await page.screenshot({
    path: test.info().outputPath(`sidebar-empty-light.png`),
    animations: "disabled",
  });

  await page.getByRole("button", { name: "全部应用", exact: true }).click();
  await mouseDragBetween(
    page,
    launcher.getByRole("button", { name: "打开对话", exact: true }),
    { x: 24, y: 340 },
  );
  await page.keyboard.press("Escape");
  await expect(page.locator("aside.sidebar")).toBeVisible();
  await expect(nav.locator('[data-sidebar-key="morphz.dialogue@1.0.0"]')).toBeVisible();

  // Mobile 390x844 drawer + touch long-press context menu + empty mobile topbar fit.
  const mobile = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });
  try {
    const mobilePage = await mobile.newPage();
    await mobilePage.goto("/");
    await mobilePage
      .getByRole("button", { name: "打开导航菜单", exact: true })
      .tap();
    await expect(mobilePage.locator("aside.sidebar")).toBeVisible();
    await mobilePage.screenshot({
      path: test.info().outputPath(`sidebar-mobile-drawer.png`),
      animations: "disabled",
    });
    const mInbox = mobilePage.locator(
      '[data-sidebar-key="morphz.inbox@1.0.0"]',
    );
    const box = (await mInbox.boundingBox())!;
    await mInbox.dispatchEvent("pointerdown", {
      pointerId: 21,
      isPrimary: true,
      pointerType: "touch",
      button: 0,
      clientX: box.x + box.width / 2,
      clientY: box.y + box.height / 2,
    });
    const mMenu = mobilePage.locator('[data-app-shortcut-menu="true"]');
    await expect(mMenu).toBeVisible({ timeout: 2000 });
    await mInbox.dispatchEvent("pointerup", {
      pointerId: 21,
      isPrimary: true,
      pointerType: "touch",
      button: 0,
      clientX: box.x + box.width / 2,
      clientY: box.y + box.height / 2,
    });
    const mMenuBox = (await mMenu.boundingBox())!;
    expect(mMenuBox.x).toBeGreaterThanOrEqual(0);
    expect(mMenuBox.x + mMenuBox.width).toBeLessThanOrEqual(390);
    expect(mMenuBox.y + mMenuBox.height).toBeLessThanOrEqual(844);
    await mobilePage.screenshot({
      path: test.info().outputPath(`sidebar-mobile-longpress-menu.png`),
      animations: "disabled",
    });
    await mMenu.getByRole("menuitem", { name: "从左侧栏移除", exact: true }).tap();

    // Remove remaining mobile sidebar entries to inspect 390x844 empty topbar.
    for (const key of [
      "morphz.dialogue@1.0.0",
      "morphz.objects@1.0.0",
      "morphz.projects@1.0.0",
    ]) {
      const btn = mobilePage.locator(`[data-sidebar-key="${key}"]`);
      const b = (await btn.boundingBox())!;
      await btn.dispatchEvent("pointerdown", {
        pointerId: 22,
        isPrimary: true,
        pointerType: "touch",
        button: 0,
        clientX: b.x + b.width / 2,
        clientY: b.y + b.height / 2,
      });
      await expect(mMenu).toBeVisible({ timeout: 2000 });
      await btn.dispatchEvent("pointerup", {
        pointerId: 22,
        isPrimary: true,
        pointerType: "touch",
        button: 0,
        clientX: b.x + b.width / 2,
        clientY: b.y + b.height / 2,
      });
      await mMenu
        .getByRole("menuitem", { name: "从左侧栏移除", exact: true })
        .tap();
    }
    await expect(mobilePage.locator("aside.sidebar")).toHaveCount(0);
    expect(
      await mobilePage.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth + 1,
      ),
    ).toBe(true);
    await mobilePage.screenshot({
      path: test.info().outputPath(`sidebar-mobile-empty.png`),
      animations: "disabled",
    });
  } finally {
    await mobile.close();
  }
});

test("左侧栏临时运行区支持关闭与拖拽固定；隐藏或清空侧栏永不自动弹开，改走 Dock 运行区且应用跨视图保活", async ({
  page,
}) => {
  await page.goto("/");
  await page.addInitScript(() => {
    (window as any).__morphzKeepAliveProbe = 1;
  });
  await enableExperimentalApps(page);
  await openWorkspaceDesk(page);

  const nav = page.getByRole("navigation", { name: "主导航", exact: true });
  const runningList = page.getByRole("region", {
    name: "运行中的应用",
    exact: true,
  });

  try {
    // 1. 打开未固定的「写作」，出现在左侧栏分隔线下方临时运行区；不出现在顶部标签栏。
    await page.getByRole("button", { name: "写作 1.0.0", exact: true }).click();
    await expect(page.locator(".topbar .toolbar-title")).toHaveText("写作");
    await expect(page.locator(".topbar .application-tabs")).toHaveCount(0);
    await expect(page.locator(".sidebar-running-divider")).toBeVisible();
    const writingRunning = runningList.locator(
      '[data-sidebar-running-key="morphz.writing@1.0.0"]',
    );
    await expect(writingRunning).toBeVisible();

    // 2. 在写作草稿或视图标记状态后切到「对话」再通过运行区恢复，应保活不重载。
    await page.locator('[data-sidebar-key="morphz.dialogue@1.0.0"]').click();
    await expect(page.locator(".topbar .toolbar-title")).toHaveText("对话");
    const paneAttached = await page.evaluate(() => {
      const pane = document.querySelector(
        '.application-pane[aria-label="写作"]',
      ) as HTMLElement | null;
      if (!pane) return false;
      pane.dataset.keepAliveProbe = "kept";
      return true;
    });
    expect(paneAttached).toBe(true);
    await writingRunning.getByRole("button", { name: "写作", exact: true }).click();
    await expect(page.locator(".topbar .toolbar-title")).toHaveText("写作");
    expect(
      await page.evaluate(
        () =>
          (
            document.querySelector(
              '.application-pane[aria-label="写作"]',
            ) as HTMLElement | null
          )?.dataset.keepAliveProbe,
      ),
    ).toBe("kept");

    // 3. 将运行区条目拖拽上拉到固定区，变为永久固定；之后再移除。
    const pinnedLast = nav.locator("[data-sidebar-key]").last();
    const pinnedLastBox = (await pinnedLast.boundingBox())!;
    await mouseDragBetween(
      page,
      writingRunning.locator(".sidebar-running-trigger"),
      {
        x: pinnedLastBox.x + pinnedLastBox.width / 2,
        y: pinnedLastBox.y + pinnedLastBox.height - 2,
      },
      async () => {
        await expect(
          page.locator('.app-drag-ghost[data-intent="pin-sidebar"]'),
        ).toBeVisible();
      },
    );
    await expect(
      nav.locator('[data-sidebar-key="morphz.writing@1.0.0"]'),
    ).toBeVisible();
    await expect(
      runningList.locator('[data-sidebar-running-key="morphz.writing@1.0.0"]'),
    ).toHaveCount(0);
    await nav.locator('[data-sidebar-key="morphz.writing@1.0.0"]').focus();
    await page.keyboard.press("Delete");
    await expect(
      nav.locator('[data-sidebar-key="morphz.writing@1.0.0"]'),
    ).toHaveCount(0);
    await expect(writingRunning).toBeVisible();

    // 4. 隐藏侧栏（!prefs.sidebar）时，切换运行中/打开应用绝不自动弹开侧栏，
    // 且顶栏提供「返回对话」，Dock 展示未固定运行区，支持 hover 关闭。
    await page.getByRole("button", { name: "隐藏侧边栏", exact: true }).click();
    await expect(page.locator(".app")).toHaveClass(/sidebar-hidden/);
    await expect(
      page.getByRole("button", { name: "返回对话", exact: true }),
    ).toBeVisible();

    await openInput(page);
    const dockRunning = page.locator(".application-dock-running");
    await expect(dockRunning).toBeVisible();
    await expect(
      dockRunning.getByRole("button", { name: "切换到运行中的写作", exact: true }),
    ).toBeVisible();
    await expect(page.locator(".app")).toHaveClass(/sidebar-hidden/);

    // 切到「对话」后再通过 Dock 运行区回到「写作」，侧栏仍保持隐藏。
    await page.getByRole("button", { name: "返回对话", exact: true }).click();
    await expect(page.locator(".topbar .toolbar-title")).toHaveText("对话");
    await openInput(page);
    await dockRunning
      .getByRole("button", { name: "切换到运行中的写作", exact: true })
      .click();
    await expect(page.locator(".topbar .toolbar-title")).toHaveText("写作");
    await expect(page.locator(".app")).toHaveClass(/sidebar-hidden/);

    // 通过 Dock 运行区 × 关闭应用后恢复对话，展开侧栏也再无运行条目。
    await openInput(page);
    await dockRunning.locator(".application-dock-running-item").first().hover();
    await dockRunning
      .getByRole("button", { name: "关闭应用 写作", exact: true })
      .click();
    await expect(dockRunning).toHaveCount(0);
    await page.getByRole("button", { name: "显示侧边栏", exact: true }).click();
    await expect(writingRunning).toHaveCount(0);
  } finally {
    const closeBtn = page.getByRole("button", {
      name: "关闭应用 写作",
      exact: true,
    });
    if ((await closeBtn.count()) > 0 && (await closeBtn.first().isVisible())) {
      await closeBtn.first().click();
    }
  }
});
