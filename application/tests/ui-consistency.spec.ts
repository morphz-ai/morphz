import { expect, type Page, type Route } from "@playwright/test";
import {
  navigateWorkspace,
  openWorkspaceNavigation,
  waitForWorkspaceMount,
} from "./interaction-helpers.js";
import { openSettings } from "./settings-helpers.js";
import { randomUUID } from "node:crypto";
import { disconnectedRuntime } from "../packages/core/src/conversation.js";
import {
  mockPlatformConversation,
  test,
} from "./platform-conversation-fixture.js";
import {
  isolatedCenterDirectory,
  seedAgentOriginal,
} from "./platform-agent-original-fixture.js";

const longAccountName = "TEST-" + "LongAccountName".repeat(8);

const mobileMenuTrigger = (page: Page) =>
  page.getByRole("button", { name: "打开导航菜单", exact: true });

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "wait" });
});

async function prepare(
  page: Page,
  runtime?: { configured: boolean; connected: boolean },
  teamAuthentication = false,
) {
  const presentation = await mockPlatformConversation(page, () => ({
    inputs: [],
    runtime: { ...disconnectedRuntime, ...runtime },
  }));
  await page.route("**/api/platform/bootstrap", async (route) => {
    const { "if-none-match": _etag, ...headers } = route.request().headers();
    const response = await route.fetch({ headers });
    const boot = await response.json();
    boot.capabilities.modelSettings = true;
    boot.capabilities.teamAuthentication = teamAuthentication;
    boot.displayName = "TEST 较长的工作空间使用者名称";
    await route.fulfill({ response, json: boot });
  });
  await page.route("**/api/model-settings/read", (route) =>
    route.fulfill({
      json: {
        catalog: {
          current: "model",
          options: [{ id: "model", label: "TEST 模型" }],
        },
        accounts: [
          {
            id: "test",
            label: longAccountName,
            kind: "api",
            state: "configured",
            version: "v1",
            models: [{ id: "long-model-".repeat(18), enabled: true }],
          },
        ],
        services: [],
        servicesUnavailable: false,
        responseAnnotations: "on",
      },
    }),
  );
  await page.route("**/api/connection/check", (route) =>
    route.fulfill({
      json: {
        state: "not-configured",
        modelState: "unknown",
        model: "",
        message: "尚未连接智能体。",
        checkedAt: null,
        configurable: false,
      },
    }),
  );
  return presentation;
}

test("侧栏个人入口和连接状态常驻，设置收入同一菜单且不被项目挤走", async ({
  page,
}) => {
  // This is Desktop chrome; the Web-only product-family navigation is tested
  // separately and is not part of the Desktop identity footer.
  await page.addInitScript(() => {
    (window as any).morphzDesktop = {};
  });
  const { client } = await prepare(page);
  for (let i = 0; i < 22; i++)
    await client.createProject(
      `TEST 侧栏密度 ${i}`,
      randomUUID(),
      randomUUID(),
    );
  await page.goto("/");
  for (const size of [
    { width: 1380, height: 920 },
    { width: 760, height: 540 },
  ]) {
    await page.setViewportSize(size);
    const footer = page.locator(".sidebar-bottom");
    const models = footer.getByRole("button", {
      name: "用户菜单",
      exact: true,
    });
    await expect(models).toBeInViewport();
    const before = (await footer.boundingBox())!;
    const navigation = (await page
      .locator(".sidebar-navigation")
      .boundingBox())!;
    expect(navigation.y + navigation.height).toBeLessThanOrEqual(before.y);
    expect(before.y + before.height).toBeLessThanOrEqual(size.height);
    expect(before.height).toBeLessThanOrEqual(64);
    await expect(footer.getByRole("button")).toHaveCount(1);
    const identity = (await footer.locator(".profile-identity").boundingBox())!;
    const avatar = (await footer.locator(".avatar").boundingBox())!;
    expect(
      Math.abs(identity.y + identity.height / 2 - avatar.y - avatar.height / 2),
    ).toBeLessThan(1);
    const name = footer.locator(".profile-name");
    const status = footer.locator(".profile-status");
    await expect(name).toHaveText("TEST 较长的工作空间使用者名称");
    await expect(status).toHaveText("智能体未连接");
    await expect(status).toBeInViewport();
    const nameBox = (await name.boundingBox())!;
    const statusBox = (await status.boundingBox())!;
    expect(statusBox.y).toBeGreaterThanOrEqual(nameBox.y + nameBox.height);
    expect(statusBox.x).toBeCloseTo(nameBox.x, 1);
    await expect(footer.locator(".avatar")).toHaveText("");
    for (const target of [models]) {
      const box = (await target.boundingBox())!;
      expect(box.height).toBeGreaterThanOrEqual(32);
      expect(box.width).toBeGreaterThanOrEqual(32);
      expect(box.x).toBeLessThanOrEqual(identity.x);
      expect(box.x + box.width).toBeGreaterThanOrEqual(
        identity.x + identity.width,
      );
      expect(
        await target.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      ).toBe(true);
      expect(
        await target.evaluate((el) => {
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
    await page
      .locator(".sidebar-project-list .project-link")
      .last()
      .scrollIntoViewIfNeeded();
    expect(await footer.boundingBox()).toEqual(before);
    await expect(models).toBeInViewport();
    const menu = page.getByRole("group", { name: "用户菜单", exact: true });
    await status.click();
    await expect(menu).toBeVisible();
    await expect(
      menu.getByRole("button", { name: "退出当前身份", exact: true }),
    ).toHaveCount(0);
    await expect(footer.getByRole("button", { name: "用户菜单" })).toHaveCount(
      1,
    );
    await expect(footer.locator(".sidebar-entry-chevron")).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(models).toBeFocused();
    await page.screenshot({
      path: `test-results/ui-profile-menu-${size.width}.png`,
    });
    await models.press("Enter");
    await menu.getByRole("button", { name: "设置", exact: true }).click();
    await expect(page.locator(".settings-dialog :focus")).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(models).toBeFocused();
    await openSettings(page, "模型");
    await expect(
      page.getByRole("dialog", { name: "设置", exact: true }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(models).toBeFocused();
    await openSettings(page, "智能体连接");
    await expect(
      page.getByRole("dialog", { name: "设置", exact: true }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(models).toBeFocused();
    await page.screenshot({
      path: `test-results/ui-sidebar-${size.width}.png`,
    });
  }
});

test("个人菜单有真实客户端功能但不虚构账号操作，连接与窄屏描述持续可读", async ({
  page,
}) => {
  const runtime = { configured: true, connected: true };
  const presentation = await prepare(page, runtime);
  // This case asserts the no-unread identity description; other page tests
  // may have created notifications in the shared automatic test center.
  await page.route("**/api/notifications", (route) =>
    route.request().method() === "GET"
      ? route.fulfill({
          json: { mode: "all", revision: 0, unread: 0, items: [] },
        })
      : route.continue(),
  );
  await page.goto("/");
  const trigger = page
    .getByRole("button", { name: "用户菜单", exact: true })
    .filter({ visible: true });
  const status = page.locator(".sidebar-bottom .profile-status");
  const menu = page.getByRole("group", { name: "用户菜单", exact: true });
  for (const state of [
    { configured: true, connected: true, label: "智能体已连接" },
    { configured: true, connected: false, label: "智能体连接异常" },
    { configured: false, connected: false, label: "智能体未连接" },
    { configured: true, connected: true, label: "智能体已连接" },
  ]) {
    runtime.configured = state.configured;
    runtime.connected = state.connected;
    await presentation.refresh();
    await expect(status).toHaveText(state.label);
    await expect(status).toBeInViewport();
    await expect(status.locator(".presence-dot")).toHaveAttribute(
      "data-online",
      String(state.connected),
    );
    await expect(trigger).toHaveAccessibleDescription(
      `TEST 较长的工作空间使用者名称 · ${state.label}`,
    );
    await expect(menu).toBeHidden();
    await status.click();
    await expect(menu).toBeVisible();
    for (const name of ["搜索资料", "外观设置", "通知", "设置"])
      await expect(
        menu.getByRole("button", { name, exact: true }),
      ).toBeVisible();
    await expect(
      menu.getByRole("button", { name: "退出当前身份", exact: true }),
    ).toHaveCount(0);
    await expect(
      menu.getByRole("button", { name: /邀请|订阅|用量/ }),
    ).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
    await expect(
      page.getByText(state.label, { exact: true }).filter({ visible: true }),
    ).toHaveCount(1);
  }
  for (const width of [380, 320]) {
    await page.setViewportSize({ width, height: 540 });
    await expect(mobileMenuTrigger(page)).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    await mobileMenuTrigger(page).press("Enter");
    await expect(trigger).toBeInViewport();
    await expect(trigger).toHaveAccessibleDescription(
      "TEST 较长的工作空间使用者名称 · 智能体已连接",
    );
    expect(await trigger.evaluate((element) => element.tagName)).toBe("BUTTON");
    await trigger.press("Space");
    await expect(menu).toBeInViewport();
    const settings = page.getByRole("button", { name: "设置", exact: true });
    await expect(settings).toBeInViewport();
    await settings.press("Space");
    await expect(
      page.getByRole("dialog", { name: "设置", exact: true }),
    ).toBeVisible();
    await page.screenshot({
      path: `test-results/ui-profile-menu-${width}.png`,
    });
    await page.keyboard.press("Escape");
    await expect(mobileMenuTrigger(page)).toBeFocused();
  }
});

// Each palette runs the same four-width, five-page tour with its own
// deadline; one slow screenshot should not consume the other palette's turn.
for (const appearance of ["light", "dark"] as const) {
  test(`各主页面在窄窗保留统一侧栏操作（${appearance}）`, async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const { client, spaces } = await prepare(page);
    await seedAgentOriginal(
      isolatedCenterDirectory(),
      spaces.deskId,
      "TEST UI 内容",
      "检查实际文档的阅读与操作层级。",
    );
    await client.createTask({
      commandId: randomUUID(),
      taskId: randomUUID(),
      projectId: spaces.inboxId,
      title: "TEST UI 事项",
      description: "检查列表与看板，不启动执行。",
      assigneeId: client.boot.actantId,
    });
    await page.goto("/");
    await waitForWorkspaceMount(page);
    await expect(page.locator(".app")).toBeVisible();
    await page.evaluate((value) => {
      document.documentElement.dataset.appearance = value;
      (document.querySelector(".app") as HTMLElement).dataset.appearance =
        value;
    }, appearance);
    for (const width of [1380, 760, 380, 320]) {
      await page.setViewportSize({ width, height: width > 760 ? 920 : 540 });
      for (const label of ["对话", "事项", "资料", "应用管理", "项目"]) {
        await navigateWorkspace(page, new RegExp(`^${label}(?: |$)`));
        if (width <= 560) {
          await expect(mobileMenuTrigger(page)).toHaveAttribute(
            "aria-expanded",
            "false",
          );
          await openWorkspaceNavigation(page);
        }
        await expect(
          page
            .getByRole("button", { name: "用户菜单", exact: true })
            .filter({ visible: true }),
        ).toBeInViewport();
        await expect(
          page.locator(".sidebar-model-settings, .connection-summary"),
        ).toHaveCount(0);
        expect(
          await page
            .locator(".app")
            .evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
        ).toBe(true);
        if (width <= 560) {
          await page
            .locator(".sidebar")
            .getByRole("button", {
              name: "关闭导航菜单",
              exact: true,
            })
            .click();
          await expect(page.locator(".sidebar")).toBeHidden();
        }
        if (width === 1380 || width === 380)
          await page.screenshot({
            path: `test-results/ui-${label}-${appearance}-${width}.png`,
          });
      }
    }
    await openSettings(page, "智能体连接");
    await expect(
      page.getByRole("dialog", { name: "设置", exact: true }),
    ).toContainText("尚未连接");
    await page.keyboard.press("Escape");
    await expect(mobileMenuTrigger(page)).toBeFocused();
  });
}

test("工作空间前台断线显示真实异常，可从设置重新连接", async ({ page }) => {
  await prepare(page);
  await page.setViewportSize({ width: 760, height: 540 });
  await page.goto("/");
  await expect(page.locator(".sidebar-bottom .profile-status")).toHaveText(
    "智能体未连接",
    { timeout: 15_000 },
  );
  const bootstrapPath = (url: URL) =>
    url.pathname === "/api/platform/bootstrap";
  const failBootstrap = (route: Route) =>
    route.fulfill({ status: 503, json: { message: "TEST 断线" } });
  await page.route(bootstrapPath, failBootstrap);
  const interrupted = page.waitForResponse(
    (response) =>
      bootstrapPath(new URL(response.url())) && response.status() === 503,
  );
  // The production wake handler deliberately ignores hidden pages. Make
  // this scenario a real foreground wake even when Xvfb has another surface.
  await page.bringToFront();
  await expect
    .poll(() => page.evaluate(() => document.visibilityState))
    .toBe("visible");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await interrupted;
  await expect(
    page.locator(".sidebar-bottom .profile-warning"),
  ).toHaveAttribute("aria-label", "应用连接中断");
  await expect(page.locator(".sidebar-bottom .profile-status")).toHaveText(
    "应用连接中断",
  );
  await expect(
    page.locator(".sidebar-bottom .profile-status"),
  ).toBeInViewport();
  await openSettings(page, "智能体连接");
  const retry = page.getByRole("button", { name: "重新连接", exact: true });
  await expect(retry).toBeInViewport();
  await page.unroute(bootstrapPath, failBootstrap);
  const recovered = page.waitForResponse(
    (response) => bootstrapPath(new URL(response.url())) && response.ok(),
  );
  await retry.click();
  await recovered;
  await expect(
    page.getByRole("button", { name: "检查连接", exact: true }),
  ).toBeEnabled();
  await expect(page.locator(".sidebar-bottom .profile-status")).not.toHaveText(
    "应用连接中断",
  );
});

test("设置表单的长账号名和模型 ID 不挤压动作，窄窗操作可达", async ({
  page,
}) => {
  await prepare(page);
  await page.goto("/");
  for (const width of [1380, 760, 320]) {
    await page.setViewportSize({ width, height: 540 });
    const dialog = await openSettings(page, "模型");
    const choose = dialog.getByRole("button", {
      name: `选择模型：${longAccountName}`,
      exact: true,
    });
    await expect(choose).toHaveText("");
    await expect(choose).toHaveAttribute(
      "title",
      `选择模型：${longAccountName}`,
    );
    await expect(choose.locator("svg")).toHaveCount(1);
    await choose.click();
    const read = dialog.getByRole("button", {
      name: "读取并测试",
      exact: true,
    });
    await expect(read).toBeInViewport();
    expect(
      await read.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
    ).toBe(true);
    expect(
      await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
    ).toBe(true);
    await dialog
      .getByRole("button", { name: "保存模型", exact: true })
      .scrollIntoViewIfNeeded();
    await expect(
      dialog.getByRole("button", { name: "保存模型", exact: true }),
    ).toBeInViewport();
    await page.screenshot({
      path: `test-results/ui-long-account-${width}.png`,
    });
    await dialog
      .getByRole("button", { name: "返回模型设置", exact: true })
      .click();
    await dialog.getByRole("button", { name: "添加账号", exact: true }).click();
    await dialog.getByRole("button", { name: "API Key", exact: true }).click();
    const readModels = dialog.getByRole("button", {
      name: "读取模型",
      exact: true,
    });
    await readModels.scrollIntoViewIfNeeded();
    await expect(readModels).toHaveCSS("border-style", "solid");
    await expect(
      dialog.getByRole("button", { name: "保存连接", exact: true }),
    ).toBeInViewport();
    expect(
      await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
    ).toBe(true);
    await page.keyboard.press("Escape");
  }
});

test("个人菜单保留真实身份操作与客户端功能；外部关闭和跨宽度焦点正确", async ({
  page,
}) => {
  await prepare(page, undefined, true);
  await page.goto("/");
  const trigger = page
    .getByRole("button", { name: "用户菜单", exact: true })
    .filter({ visible: true });
  await trigger.click();
  const menu = page.getByRole("group", { name: "用户菜单", exact: true });
  await expect(menu.getByRole("button")).toHaveText([
    "个人资料",
    /^搜索(?:⌘K|Ctrl\+K)$/,
    "外观",
    "通知",
    "设置",
    "退出登录",
  ]);
  await expect(
    menu.getByRole("button", { name: "设置", exact: true }),
  ).toHaveCount(1);
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "资料", exact: true })
    .click();
  await expect(menu).toBeHidden();
  await expect(
    page.getByRole("heading", { name: "资料", exact: true }),
  ).toBeVisible();
  await trigger.press("Enter");
  await expect(
    menu.getByRole("button", { name: "个人资料", exact: true }),
  ).toBeFocused();
  for (let index = 0; index < 5; index++) await page.keyboard.press("Tab");
  await expect(
    menu.getByRole("button", { name: "退出当前身份", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  for (const width of [380, 1380]) {
    await openSettings(page, "外观");
    await page.setViewportSize({ width, height: 540 });
    await page.keyboard.press("Escape");
    const returnTarget = width <= 560 ? mobileMenuTrigger(page) : trigger;
    await expect(returnTarget).toBeFocused();
    await openWorkspaceNavigation(page);
    await trigger.press("Space");
    await menu.getByRole("button", { name: "设置", exact: true }).click();
    await expect(
      page.getByRole("dialog", { name: "设置", exact: true }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(returnTarget).toBeFocused();
    await openWorkspaceNavigation(page);
    await trigger.press("Space");
    await expect(menu).toBeInViewport();
    await expect(menu.getByRole("button")).toHaveText([
      "个人资料",
      /^搜索(?:⌘K|Ctrl\+K)$/,
      "外观",
      "通知",
      "设置",
      "退出登录",
    ]);
    await expect(menu.locator(".profile-menu-summary")).toContainText(
      "智能体未连接",
    );
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
  }
});
