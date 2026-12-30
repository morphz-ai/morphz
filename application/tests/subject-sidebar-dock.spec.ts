import { expect, type Locator, type Page } from "@playwright/test";
import { disconnectedRuntime } from "../packages/core/src/conversation.js";
import {
  PlatformClient,
  type PlatformHistory,
} from "../apps/web/src/platform-client.js";
import {
  mockPlatformConversation,
  test,
} from "./platform-conversation-fixture.js";
import {
  enableExperimentalApps,
  openAppShortcutMenuItem,
  openInput,
  openWorkspaceDesk,
} from "./interaction-helpers.js";
import { openSettings } from "./settings-helpers.js";
import { httpFixtureClient } from "./http-fixture-client.js";

// Navigation refreshes can outlive the last assertion. Drain mocked responses
// before Playwright disposes their APIRequestContext; do not swallow failures.
test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "wait" });
});

async function openSubject(page: Page) {
  const panel = page.getByRole("complementary", {
    name: "Morphz 信息",
    exact: true,
  });
  if (!(await panel.isVisible()))
    await page.getByRole("button", { name: "显示右侧栏", exact: true }).click();
  await expect(panel).toBeVisible();
  return panel;
}

async function finishColorTransitions(page: Page) {
  await page.evaluate(async () => {
    // Theme and selected-state colors have real finite CSS transitions. Do
    // not compare one tab's intermediate frame with another's final color.
    await Promise.all(
      document
        .getAnimations()
        .filter((animation) => animation instanceof CSSTransition)
        .map((animation) => animation.finished.catch(() => undefined)),
    );
  });
}

async function expectLauncherCentered(panel: Locator, scale = 1) {
  const geometry = () =>
    panel.evaluate((element, zoom) => {
      const bounds = element.getBoundingClientRect();
      const dock = element
        .closest(".application-dock-buttons")!
        .getBoundingClientRect();
      // Rects are rendered coordinates, including CSS zoom. The safe inset
      // scales too; never compare these values with layout offsetWidth.
      const inset = 8 * zoom;
      const expectedLeft = Math.max(
        inset,
        Math.min(
          (dock.left + dock.right - bounds.width) / 2,
          innerWidth - bounds.width - inset,
        ),
      );
      return {
        error: Math.abs(bounds.left - expectedLeft),
        left: bounds.left,
        right: bounds.right,
        viewport: innerWidth,
        inset,
        dockWidth: dock.width,
        overflow: element.scrollWidth > element.clientWidth + 1,
      };
    }, scale);
  await expect(panel).toBeVisible();
  await expect
    .poll(async () => (await geometry()).error)
    .toBeLessThanOrEqual(1)
    .catch(async (error) => {
      console.error(
        "Launcher rendered geometry",
        JSON.stringify(await geometry()),
      );
      throw error;
    });
  const result = await geometry();
  expect(result.left).toBeGreaterThanOrEqual(result.inset - 1);
  expect(result.right).toBeLessThanOrEqual(result.viewport - result.inset + 1);
  expect(result.overflow).toBe(false);
  return result;
}

test("设定 tab 使用静态 Agent 头像且左品牌保持，不再提供项目摘要，保留配置入口和未发送草稿", async ({
  page,
}, testInfo) => {
  // Controlled presentation data: no real model, harness or personality
  // configuration is written by this regression.
  const model = "TEST-profile-model";
  await page.route("**/api/platform/bootstrap", async (route) => {
    const { "if-none-match": _etag, ...headers } = route.request().headers();
    const response = await route.fetch({ headers });
    const boot = await response.json();
    await route.fulfill({
      response,
      json: {
        ...boot,
        capabilities: { ...boot.capabilities, modelSettings: true },
      },
    });
  });
  await page.route("**/api/model-settings/read", (route) =>
    route.fulfill({
      json: {
        catalog: { current: model, options: [{ id: model, label: model }] },
        accounts: [],
        services: [],
        servicesUnavailable: false,
        responseAnnotations: "on",
      },
    }),
  );
  await page.route("**/api/connection/check", (route) =>
    route.fulfill({
      json: {
        state: "connected",
        modelState: "configured",
        model,
        message: "",
        checkedAt: null,
        configurable: true,
        modelSettingsAvailable: true,
      },
    }),
  );
  await mockPlatformConversation(page, () => ({
    inputs: [],
    runtime: {
      ...disconnectedRuntime,
      configured: true,
      connected: true,
      model,
      harnesses: [{ id: "TEST-profile-harness", version: "1" }],
      activity: { available: true, truncated: false, threads: [] },
      attention: { available: true, approvals: [] },
    },
  }));
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "对话", exact: true })
    .click();
  const draft = "TEST 打开主体设定和配置仍保留的未发送草稿";
  await (await openInput(page)).fill(draft);
  const sessionsBefore = await (
    await page.request.get("/api/platform/conversations/navigation?limit=100")
  ).json();
  const writes: string[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      /\/api\/(?:profile(?:\/avatar(?:\/clear)?)?|platform\/(?:messages|conversations\/start)|model-settings\/(?:save|add|update|remove)|connection\/save)(?:\?|$)/.test(
        request.url(),
      )
    )
      writes.push(request.url());
  });
  const panel = await openSubject(page);
  const tabs = panel.getByRole("tablist", { name: "Morphz 信息分类" });
  const settings = tabs.getByRole("tab", { name: "设定", exact: true });
  const avatar = settings.locator(".profile-avatar");
  const mark = avatar.locator("svg.brand-mark");
  const leftMark = page.locator(".sidebar .agent-presence .brand-mark");
  await expect(mark).toHaveCount(1);
  await expect(leftMark).toHaveCount(1);
  await expect(settings.locator("svg.brand-mark")).toHaveCount(1);
  await expect(avatar).toHaveAttribute("data-motion", "off");
  await expect(avatar).toHaveAttribute("data-small", "true");
  await expect(avatar).toHaveCSS("width", "18px");
  await expect(avatar).toHaveCSS("height", "18px");
  await expect(mark.locator("ellipse")).toHaveCount(0);
  await expect(mark.locator(":scope > path")).toHaveAttribute(
    "d",
    "M13 18C13 10.8 21.4 7.6 26.8 12.2C33.8 18.2 40.6 29.2 44.6 38.4C45.6 40.7 45.6 43.3 44.8 45.6C41.8 54.4 39.2 66.2 35.8 73.6C32.2 81.4 23.2 84.8 16.6 80.2C11.4 76.6 10.4 69.2 12.4 60.4C14.2 52.6 13 43.2 13 34Z M83 18C83 10.8 74.6 7.6 69.2 12.2C62.2 18.2 55.4 29.2 51.4 38.4C50.4 40.7 50.4 43.3 51.2 45.6C54.2 54.4 56.8 66.2 60.2 73.6C63.8 81.4 72.8 84.8 79.4 80.2C84.6 76.6 85.6 69.2 83.6 60.4C81.8 52.6 83 43.2 83 34Z",
  );
  await expect(mark).toHaveCSS("animation-name", "none");
  expect(
    await avatar.evaluate(
      (element) => element.getAnimations({ subtree: true }).length,
    ),
  ).toBe(0);
  await expect(leftMark).toHaveAttribute("viewBox", "0 0 96 96");
  await expect(leftMark.locator(":scope > path")).toHaveAttribute(
    "d",
    "M13 18C13 10.8 21.4 7.6 26.8 12.2C33.8 18.2 40.6 29.2 44.6 38.4C45.6 40.7 45.6 43.3 44.8 45.6C41.8 54.4 39.2 66.2 35.8 73.6C32.2 81.4 23.2 84.8 16.6 80.2C11.4 76.6 10.4 69.2 12.4 60.4C14.2 52.6 13 43.2 13 34Z M83 18C83 10.8 74.6 7.6 69.2 12.2C62.2 18.2 55.4 29.2 51.4 38.4C50.4 40.7 50.4 43.3 51.2 45.6C54.2 54.4 56.8 66.2 60.2 73.6C63.8 81.4 72.8 84.8 79.4 80.2C84.6 76.6 85.6 69.2 83.6 60.4C81.8 52.6 83 43.2 83 34Z",
  );
  const brandColors = new Set<string>();
  const readColors = () =>
    tabs.evaluate((element) => {
      const settings = element.querySelector('[data-view="settings"]')!;
      const glyph = settings.querySelector("svg.brand-mark")!;
      const activity = element.querySelector('[data-view="activity"]')!;
      const authorization = element.querySelector('[data-view="permissions"]')!;
      const left = document.querySelector(
        ".sidebar .agent-presence .brand-mark",
      )!;
      return {
        selected: settings.getAttribute("aria-selected"),
        own: getComputedStyle(settings).color,
        glyph: getComputedStyle(glyph).color,
        fill: getComputedStyle(glyph.querySelector(":scope > path")!).fill,
        activity: getComputedStyle(activity).color,
        inactive: getComputedStyle(authorization).color,
        panel: getComputedStyle(element.closest(".subject-sidebar")!).color,
        brand: getComputedStyle(left).color,
        brandFill: getComputedStyle(left.querySelector(":scope > path")!).fill,
      };
    });
  for (const appearance of ["亮色", "暗色"]) {
    for (const color of ["电光青", "鸢尾紫", "暖珊瑚", "纯单色"]) {
      await openSettings(page, "外观");
      await page.getByRole("button", { name: appearance, exact: true }).click();
      await page.getByRole("button", { name: color, exact: true }).click();
      await page.keyboard.press("Escape");
      const activity = tabs.getByRole("tab", { name: "活动", exact: true });
      await activity.click();
      await page.mouse.move(1, 1);
      await finishColorTransitions(page);
      // Sample SVG, its tab and all peers in the same browser frame.
      const inactive = await readColors();
      expect(inactive.selected).toBe("false");
      expect(inactive.own).toBe(inactive.inactive);
      expect(inactive.glyph).toBe(inactive.own);
      expect(inactive.fill).toBe(inactive.own);
      expect(inactive.activity).toBe(inactive.panel);
      expect(inactive.panel).not.toBe(inactive.inactive);
      await settings.click();
      await page.mouse.move(1, 1);
      await finishColorTransitions(page);
      const selected = await readColors();
      expect(selected.selected).toBe("true");
      expect(selected.own).toBe(selected.panel);
      expect(selected.glyph).toBe(selected.own);
      expect(selected.fill).toBe(selected.own);
      expect(selected.activity).toBe(selected.inactive);
      expect(selected.brandFill).toBe(selected.brand);
      expect(selected.brand).not.toBe(selected.own);
      expect(selected.brand).not.toBe(selected.inactive);
      brandColors.add(selected.brand);
      await testInfo.attach(`tab-colors-${appearance}-${color}`, {
        body: JSON.stringify({ inactive, selected }),
        contentType: "application/json",
      });
      await expect(await openInput(page)).toHaveValue(draft);
    }
  }
  // Real appearance controls preserve all four brand hues. Only the tab's
  // idle/selected glyph inherits its peer text color, not the left Logo.
  expect(brandColors.size).toBe(8);
  for (const name of ["设定", "活动", "授权", "定时任务", "设定"]) {
    await tabs.getByRole("tab", { name, exact: true }).click();
    await expect(tabs.getByRole("tab", { name, exact: true })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(await openInput(page)).toHaveValue(draft);
  }
  await expect(settings).toHaveAttribute("data-view", "settings");
  await expect(
    panel.getByRole("button", { name: /已发布的项目摘要|当前理解|项目摘要/ }),
  ).toHaveCount(0);
  const capabilities = panel.locator("details.subject-settings-system");
  await expect(capabilities).not.toHaveAttribute("open", "");
  await capabilities.locator(":scope > summary").click();
  await expect(capabilities).toHaveAttribute("open", "");
  await expect(panel.locator(".subject-settings dl")).toContainText(model);
  await panel.getByText("已安装执行方式", { exact: true }).click();
  const harnesses = panel
    .locator(".subject-settings-group details")
    .filter({ hasText: "已安装执行方式" });
  await expect(harnesses).toContainText("TEST-profile-harness");
  await expect(harnesses.locator("small")).toHaveText("1");
  await panel.getByRole("button", { name: "模型", exact: true }).click();
  const modelDialog = page.getByRole("dialog", { name: "设置", exact: true });
  await expect(modelDialog).toBeVisible();
  await expect(
    modelDialog.getByRole("heading", { name: "模型", exact: true }),
  ).toBeVisible();
  await expect(
    modelDialog.getByRole("button", { name: "添加账号", exact: true }),
  ).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect(modelDialog).not.toBeVisible();
  await expect(await openInput(page)).toHaveValue(draft);
  await panel.getByRole("button", { name: "智能体连接", exact: true }).click();
  const connection = page.getByRole("dialog", {
    name: "连接详情",
    exact: true,
  });
  await expect(connection).toBeVisible();
  await expect(connection.locator(".connection-facts")).toContainText(model);
  await expect(
    connection.getByRole("button", { name: "连接设置", exact: true }),
  ).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect(connection).not.toBeVisible();
  await expect(await openInput(page)).toHaveValue(draft);
  expect(writes).toEqual([]);
  expect(
    await (
      await page.request.get("/api/platform/conversations/navigation?limit=100")
    ).json(),
  ).toEqual(sessionsBefore);
  await panel.screenshot({
    path: testInfo.outputPath("subject-settings-static-logo.png"),
  });
  await page.unrouteAll({ behavior: "wait" });
});

test("主体栏默认活动，四个图标分类支持键盘并记住选择，后台更新不切换视图", async ({
  page,
}) => {
  let connected = true;
  const fixture = await mockPlatformConversation(page, () => ({
    inputs: [],
    runtime: {
      ...disconnectedRuntime,
      configured: true,
      connected,
      activity: { available: true, truncated: false, threads: [] },
      attention: { available: true, approvals: [] },
    },
  }));
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "对话", exact: true })
    .click();
  const panel = await openSubject(page);
  const tabs = panel.getByRole("tablist", { name: "Morphz 信息分类" });
  await expect(
    panel.getByRole("heading", { name: "Morphz", exact: true }),
  ).toHaveCount(0);
  await expect(panel.locator(".subject-presence")).toHaveCount(0);
  await expect(tabs.getByRole("tab")).toHaveCount(4);
  await expect(
    tabs.getByRole("tab", { name: "活动", exact: true }),
  ).toHaveAttribute("aria-selected", "true");
  for (const name of ["活动", "授权", "定时任务", "设定"]) {
    const tab = tabs.getByRole("tab", { name, exact: true });
    await expect(tab.locator("svg")).toHaveCount(1);
    await expect(tab).toHaveText("");
  }
  await expect(
    panel.getByRole("button", { name: "切换右栏内容", exact: true }),
  ).toHaveCount(0);
  await expect(
    panel.getByRole("button", { name: "当前理解", exact: true }),
  ).toHaveCount(0);
  await expect(
    panel.getByRole("button", { name: "录音转文字", exact: true }),
  ).toHaveCount(0);
  await tabs.getByRole("tab", { name: "活动", exact: true }).focus();
  await page.keyboard.press("End");
  await expect(
    tabs.getByRole("tab", { name: "设定", exact: true }),
  ).toBeFocused();
  await expect(
    tabs.getByRole("tab", { name: "设定", exact: true }),
  ).toHaveAttribute("aria-selected", "true");
  await page.getByRole("button", { name: "隐藏右侧栏", exact: true }).click();
  await expect(panel).toHaveCount(0);
  await openSubject(page);
  await expect(
    tabs.getByRole("tab", { name: "设定", exact: true }),
  ).toHaveAttribute("aria-selected", "true");
  connected = false;
  await fixture.refresh();
  await expect(
    tabs.getByRole("tab", { name: "设定", exact: true }),
  ).toHaveAttribute("aria-selected", "true");
  const preferenceKey = `morphz:${fixture.client.boot.centerId}:${fixture.client.boot.principalId}:preferences`;
  const rememberedDraft = "TEST 刷新侧栏状态时保留的未发送草稿";
  await (await openInput(page)).fill(rememberedDraft);
  await page.evaluate((key) => {
    const saved = JSON.parse(localStorage.getItem(key) ?? "{}");
    localStorage.setItem(
      key,
      JSON.stringify({
        ...saved,
        executionPinned: true,
        inspectorWidth: 356,
        dockApplications: ["preserve-dock-pin@1"],
        pinnedInputs: { "preserve-input-pin": true },
      }),
    );
  }, preferenceKey);
  await page.reload();
  // A retired execution pin must not override either the remembered
  // visibility or settings classification. Other pins remain independent.
  await expect(page.getByRole("navigation", { name: "主导航" })).toBeVisible({
    timeout: 20_000,
  });
  await expect(
    page.getByRole("button", { name: "隐藏右侧栏", exact: true }),
  ).toBeVisible();
  await expect(panel).toBeVisible();
  await expect(await openInput(page)).toHaveValue(rememberedDraft);
  await expect(
    tabs.getByRole("tab", { name: "设定", exact: true }),
  ).toHaveAttribute("aria-selected", "true");
  const saved = await page.evaluate(
    (key) => JSON.parse(localStorage.getItem(key)!),
    preferenceKey,
  );
  expect(saved.inspectorWidth).toBe(356);
  expect(saved.dockApplications).toEqual(["preserve-dock-pin@1"]);
  expect(saved.pinnedInputs).toEqual({ "preserve-input-pin": true });
  expect(saved.subjectOpen).toBe(true);
  await page.getByRole("button", { name: "隐藏右侧栏", exact: true }).click();
  await page.reload();
  await expect(panel).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "显示右侧栏", exact: true }),
  ).toBeVisible();
  const closed = await page.evaluate(
    (key) => JSON.parse(localStorage.getItem(key)!),
    preferenceKey,
  );
  expect(closed.subjectOpen).toBe(false);
  expect(closed.subjectTab).toBe("settings");
  await expect(await openInput(page)).toHaveValue(rememberedDraft);
  expect(closed.inspectorWidth).toBe(356);
  expect(closed.dockApplications).toEqual(["preserve-dock-pin@1"]);
  expect(closed.pinnedInputs).toEqual({ "preserve-input-pin": true });
  await openSubject(page);
  await expect(
    tabs.getByRole("tab", { name: "设定", exact: true }),
  ).toHaveAttribute("aria-selected", "true");
  await expect(
    panel.getByRole("button", { name: /固定信息栏|固定活动面板/ }),
  ).toHaveCount(0);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 850 });
    await expect(tabs).toBeInViewport();
    const tabBounds = (await tabs
      .getByRole("tab", { name: "活动", exact: true })
      .boundingBox())!;
    const toggleBounds = (await page
      .getByRole("button", { name: "隐藏右侧栏", exact: true })
      .boundingBox())!;
    expect(
      Math.abs(
        tabBounds.y +
          tabBounds.height / 2 -
          toggleBounds.y -
          toggleBounds.height / 2,
      ),
    ).toBeLessThanOrEqual(1);
    const tabsBounds = (await tabs.boundingBox())!;
    expect(tabsBounds.x + tabsBounds.width).toBeLessThanOrEqual(toggleBounds.x);
    expect(
      await panel.evaluate(
        (element) => element.scrollWidth <= element.clientWidth + 1,
      ),
    ).toBe(true);
    await page.screenshot({
      path: `test-results/subject-sidebar-${width}.png`,
    });
  }
});

test("活动列表使用真实线程身份与终态，目标仅展开其关联执行且不改变输入范围", async ({
  page,
}) => {
  const inputs: PlatformHistory["inputs"] = [];
  const threads: NonNullable<
    PlatformHistory["runtime"]["activity"]
  >["threads"] = [];
  const objectives: NonNullable<
    NonNullable<PlatformHistory["runtime"]["activity"]>["objectives"]
  > = [];
  const fixture = await mockPlatformConversation(page, () => ({
    inputs,
    runtime: {
      ...disconnectedRuntime,
      configured: true,
      connected: true,
      activity: {
        available: true,
        truncated: false,
        objectivesTruncated: false,
        threads,
        objectives,
      },
      attention: { available: true, approvals: [] },
    },
  }));
  inputs.push(
    fixture.input(
      "subject-input",
      "TEST 原消息不是工作事项标题",
      "2026-10-01T12:00:00.000Z",
    ),
  );
  for (const [id, title, lifecycle] of [
    ["subject-open", "检查下载进度", "open"],
    ["subject-ended", "核对环境版本", "completed"],
    ["subject-failed", "安装依赖失败", "failed"],
    ["subject-cancelled", "取消试听任务", "cancelled"],
  ])
    threads.push({
      id: id!,
      title: title!,
      lifecycle: lifecycle!,
      kind: "execution",
      ...fixture.scope,
      inputId: "subject-input",
      rootId: "subject-root",
      sessionId: "subject-session",
      phase: "running",
      revision: 1,
      updatedAt: "2026-10-01T12:00:00.000Z",
    });
  threads.push({
    ...threads[0]!,
    id: "subject-dialogue",
    kind: "dialogue_turn",
    title: "普通聊天不冒充执行任务",
  });
  objectives.push({
    id: "subject-objective",
    revision: 1,
    controlAllowed: true,
    title: "验证语音环境",
    ...fixture.scope,
    inputId: "subject-input",
    rootId: "subject-root",
    sessionId: "subject-session",
    status: "active",
    statusReason:
      "waiting for the first supervised executions to complete; completion criteria: 检查下载和依赖",
    readiness: "waiting",
    parentId: null,
    threadIds: ["subject-open", "subject-ended"],
    updatedAt: "2026-10-01T12:00:00.000Z",
  });
  const queries: URLSearchParams[] = [];
  await page.route("**/api/executions?*", (route) => {
    queries.push(new URL(route.request().url()).searchParams);
    return route.fulfill({ json: { jobs: [], approvals: [], limit: 100 } });
  });
  await page.addInitScript(({ centerId, principalId }) => {
    localStorage.setItem(
      `morphz:${centerId}:${principalId}:preferences`,
      JSON.stringify({ view: "dialogue", executionPinned: true }),
    );
  }, fixture.client.boot);
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "对话", exact: true })
    .click();
  const draft = "TEST 查看目标和线程不发送的草稿";
  await (await openInput(page)).fill(draft);
  const panel = await openSubject(page);
  await expect(
    panel.getByRole("button", { name: "当前工作", exact: true }),
  ).toHaveCount(0);
  await expect(
    panel.getByRole("button", { name: "全部工作", exact: true }),
  ).toHaveCount(0);
  await expect(panel.locator(".execution-activity-row")).toHaveCount(4);
  await expect(
    page.locator(".workspace-inspector-controls > button"),
  ).toHaveCount(1);
  await expect(
    page.getByRole("button", { name: "执行记录与审批", exact: true }),
  ).toHaveCount(0);
  await expect(page.locator("#workspace-execution-status")).toHaveCount(0);
  await expect(panel.locator(".execution-activity-row").first()).toContainText(
    "检查下载进度",
  );
  await expect(
    panel.locator('[data-thread-id="subject-ended"]'),
  ).toHaveAttribute("aria-label", /已结束/);
  await expect(
    panel.locator('[data-thread-id="subject-ended"] .execution-activity-icon'),
  ).toHaveAttribute("data-status", "ended");
  await expect(
    panel.locator('[data-thread-id="subject-ended"]'),
  ).not.toContainText("已结束");
  await expect(
    panel.locator('[data-thread-id="subject-ended"]'),
  ).not.toContainText("成功");
  await expect(
    panel.locator('[data-thread-id="subject-failed"]'),
  ).toHaveAttribute("aria-label", /执行失败/);
  await expect(
    panel.locator('[data-thread-id="subject-failed"] .execution-activity-icon'),
  ).toHaveAttribute("data-status", "failed");
  await expect(
    panel.locator('[data-thread-id="subject-cancelled"]'),
  ).toHaveAttribute("aria-label", /已取消/);
  await expect(
    panel.locator(
      '[data-thread-id="subject-cancelled"] .execution-activity-icon',
    ),
  ).toHaveAttribute("data-status", "cancelled");
  await expect(panel).not.toContainText("普通聊天不冒充执行任务");
  await expect(
    panel.getByRole("region", { name: "目标", exact: true }),
  ).toBeVisible();
  const goal = panel.locator('[data-objective-id="subject-objective"]');
  await goal.getByRole("button", { name: /验证语音环境/ }).click();
  await expect(goal.getByRole("status")).toHaveText("等待中（未提供具体原因）");
  const reason = goal.getByText(objectives[0]!.statusReason!, { exact: true });
  await expect(reason).not.toBeVisible();
  await goal.getByText("技术详情", { exact: true }).click();
  await expect(reason).toBeVisible();
  await goal.getByText("技术详情", { exact: true }).click();
  await expect(reason).not.toBeVisible();
  await expect(
    goal.getByRole("button", { name: "检查下载进度 · 执行中", exact: true }),
  ).toBeVisible();
  await expect(
    goal.getByRole("button", { name: "核对环境版本 · 已结束", exact: true }),
  ).toBeVisible();
  await expect(
    goal.getByRole("button", { name: "安装依赖失败", exact: true }),
  ).toHaveCount(0);
  await goal
    .getByRole("button", { name: "检查下载进度 · 执行中", exact: true })
    .click();
  await expect(
    panel.getByRole("button", { name: "返回活动列表", exact: true }),
  ).toBeVisible();
  await expect(
    panel.getByRole("region", { name: "关联目标", exact: true }),
  ).toBeVisible();
  await expect.poll(() => queries.at(-1)?.get("threadId")).toBe("subject-open");
  expect(queries.at(-1)?.get("inputId")).toBe("subject-input");
  expect(queries.at(-1)?.get("conversationId")).toBe(
    fixture.scope.conversationId,
  );
  await expect(await openInput(page)).toHaveValue(draft);
  // Navigation clears an exact execution selection even if old storage
  // contains executionPinned=true. The subject sidebar stays available.
  await panel
    .getByRole("button", { name: "返回活动列表", exact: true })
    .click();
  await expect(panel.locator(".execution-activity-row")).toHaveCount(4);
  await panel.locator('[data-thread-id="subject-open"]').click();
  await expect(
    panel.getByRole("button", { name: "返回活动列表", exact: true }),
  ).toBeVisible();
  await openWorkspaceDesk(page);
  await expect(panel).toBeVisible();
  await expect(
    panel.getByRole("button", { name: "返回活动列表", exact: true }),
  ).toHaveCount(0);
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "对话", exact: true })
    .click();
  await expect(await openInput(page)).toHaveValue(draft);
  await expect(page.locator(".human-message")).toHaveCount(1);
  threads[0]!.lifecycle = "completed";
  await fixture.refresh();
  await expect(panel.locator(".execution-quiet")).toHaveCount(0);
  await expect(panel.locator(".execution-activity-row")).toHaveCount(4);
});

test("统一活动不显示空项目占位，保留真实项目来源，查看不改原持久标题", async ({
  page,
}) => {
  // Only presentation threads are controlled. Project identity/kind/title come
  // from the isolated test Host, not an inconsistent bootstrap replacement.
  const threads: NonNullable<
    PlatformHistory["runtime"]["activity"]
  >["threads"] = [];
  const fixture = await mockPlatformConversation(page, () => ({
    inputs: [],
    runtime: {
      ...disconnectedRuntime,
      configured: true,
      connected: true,
      activity: { available: true, truncated: false, threads },
      attention: { available: true, approvals: [] },
    },
  }));
  const projectId = crypto.randomUUID(),
    title = "TEST 正常项目标题";
  await fixture.client.createProject(title, crypto.randomUUID(), projectId);
  const deskBefore = await fixture.client.project(fixture.spaces.deskId);
  expect(deskBefore.kind).toBe("desk");
  expect(deskBefore.title).toBe("未归项目");
  for (const [id, owner] of [
    ["display-desk-work", fixture.spaces.deskId],
    ["display-project-work", projectId],
  ])
    threads.push({
      id: id!,
      projectId: owner!,
      conversationId: owner!,
      inputId: null,
      rootId: `${id}-root`,
      sessionId: `${id}-session`,
      title: `TEST ${id}`,
      kind: "execution",
      phase: "running",
      lifecycle: "open",
      revision: 1,
      updatedAt: "2026-10-01T12:00:00.000Z",
    });
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "对话", exact: true })
    .click();
  const input = await openInput(page),
    draft = "TEST 查看项目来源不能改输入范围和草稿";
  await input.fill(draft);
  const panel = await openSubject(page);
  await panel.getByRole("tab", { name: "活动", exact: true }).click();
  await expect(
    panel.getByRole("button", { name: "全部工作", exact: true }),
  ).toHaveCount(0);
  await expect(
    panel.locator(
      '[data-thread-id="display-desk-work"] .execution-activity-project',
    ),
  ).toHaveCount(0);
  await expect(
    panel.locator('[data-thread-id="display-desk-work"]'),
  ).not.toContainText("未归项目");
  await expect(
    panel.locator(
      '[data-thread-id="display-project-work"] .execution-activity-project',
    ),
  ).toHaveText(title);
  await expect(input).toHaveValue(draft);
  await openWorkspaceDesk(page);
  await expect(panel.locator(".execution-activity-row")).toHaveCount(2);
  await expect(
    panel.locator('[data-thread-id="display-project-work"]'),
  ).toContainText(title);
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "对话", exact: true })
    .click();
  await expect(await openInput(page)).toHaveValue(draft);
  expect(await fixture.client.project(fixture.spaces.deskId)).toEqual(
    deskBefore,
  );
  expect((await fixture.client.project(projectId)).title).toBe(title);
});

test("未来提醒归入定时任务，启动后才进入活动；详情保留目标、原身份和草稿", async ({
  page,
}, testInfo) => {
  const stamp = "2026-10-11T00:00:00Z";
  const runtime = {
    ...disconnectedRuntime,
    configured: true,
    connected: true,
    activity: {
      available: true,
      truncated: false,
      openWorkComplete: true,
      schedulesAvailable: true,
      threads: [] as NonNullable<
        PlatformHistory["runtime"]["activity"]
      >["threads"],
      schedules: [] as NonNullable<
        NonNullable<PlatformHistory["runtime"]["activity"]>["schedules"]
      >,
      objectives: [] as NonNullable<
        NonNullable<PlatformHistory["runtime"]["activity"]>["objectives"]
      >,
    },
    attention: { available: true, approvals: [] },
  };
  const inputs: PlatformHistory["inputs"] = [];
  const fixture = await mockPlatformConversation(page, () => ({
    inputs,
    runtime,
  }));
  const source = {
    ...fixture.scope,
    inputId: "future-input",
    rootId: "future-root",
    sessionId: "future-session",
    contextId: "future-context",
  };
  inputs.push(fixture.input(source.inputId, "TEST 10月23日上午提醒我", stamp));
  runtime.activity.threads.push(
    {
      ...source,
      id: "future-thread",
      kind: "execution",
      title: "TEST 按时发送提醒",
      phase: "waiting",
      lifecycle: "open",
      revision: 1,
      updatedAt: stamp,
    },
    {
      ...source,
      id: "recent-thread",
      inputId: null,
      rootId: "recent-root",
      sessionId: "recent-session",
      title: "TEST 修改剧本台词",
      kind: "execution",
      phase: "idle",
      lifecycle: "completed",
      revision: 1,
      summary: "台词修改已保存为新版本",
      updatedAt: stamp,
    },
  );
  runtime.activity.schedules.push({
    ...source,
    scheduleId: "future-schedule",
    threadId: "future-thread",
    sourceTurnId: "future-turn",
    sourceRootId: "future-root",
    status: "queued",
    revision: 1,
    notBefore: "2026-10-23T01:00:00Z",
    intervalSeconds: null,
    dependencyThreadIds: [],
    intent: "TEST 杭州程序员节提醒",
    updatedAt: stamp,
  });
  runtime.activity.objectives.push({
    ...source,
    id: "future-goal",
    revision: 1,
    controlAllowed: true,
    title: "TEST 确保提醒按时送达",
    status: "active",
    readiness: "waiting",
    statusReason: null,
    parentId: null,
    threadIds: ["future-thread"],
    updatedAt: stamp,
  });
  for (const field of ["sessionId", "projectId", "conversationId"] as const)
    runtime.activity.objectives.push({
      ...runtime.activity.objectives[0]!,
      id: `unrelated-goal-${field}`,
      title: `TEST 无关目标 ${field}`,
      [field]: "another-identity",
    });
  const queries: URLSearchParams[] = [];
  await page.route("**/api/executions?*", (route) => {
    queries.push(new URL(route.request().url()).searchParams);
    return route.fulfill({ json: { jobs: [], approvals: [], limit: 100 } });
  });
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "对话", exact: true })
    .click();
  const draft = "TEST 查看提醒不发送的草稿";
  await (await openInput(page)).fill(draft);
  const panel = await openSubject(page);
  const tabs = panel.getByRole("tablist", { name: "Morphz 信息分类" });
  await tabs.getByRole("tab", { name: "活动", exact: true }).click();
  await expect(panel.locator('[data-thread-id="future-thread"]')).toHaveCount(
    0,
  );
  await expect(
    panel.getByRole("region", { name: "进行中的活动", exact: true }),
  ).toHaveCount(0);
  await expect(panel.locator('[data-thread-id="recent-thread"]')).toHaveCount(
    1,
  );
  await expect(
    panel.getByRole("region", { name: "目标", exact: true }),
  ).toBeVisible();
  await expect(
    panel.locator('[data-objective-id="future-goal"]'),
  ).toBeVisible();
  // These are loaded goals from other scopes, not another relation to this
  // timer. The overview shows them; the exact execution detail excludes them.
  await expect(
    panel.locator('[data-objective-id^="unrelated-goal-"]'),
  ).toHaveCount(3);
  await expect(panel).not.toContainText("无项目");
  for (const appearance of ["亮色", "暗色"]) {
    await openSettings(page, "外观");
    await page.getByRole("button", { name: appearance, exact: true }).click();
    await page.keyboard.press("Escape");
    await finishColorTransitions(page);
    await panel.screenshot({
      path: testInfo.outputPath(`unified-activity-${appearance}.png`),
    });
  }
  await tabs.getByRole("tab", { name: "定时任务", exact: true }).click();
  const schedule = panel.locator('[data-schedule-id="future-schedule"]');
  await expect(schedule).toContainText("TEST 杭州程序员节提醒");
  await expect(schedule).toContainText("等待触发");
  await schedule.click();
  await expect(
    panel.locator('[data-objective-id="future-goal"]'),
  ).toContainText("TEST 确保提醒按时送达");
  await expect(
    panel.locator('[data-objective-id^="unrelated-goal-"]'),
  ).toHaveCount(0);
  await expect
    .poll(() => queries.at(-1)?.get("threadId"))
    .toBe("future-thread");
  expect(queries.at(-1)?.get("inputId")).toBe(source.inputId);
  expect(queries.at(-1)?.get("conversationId")).toBe(source.conversationId);
  await expect(await openInput(page)).toHaveValue(draft);
  await panel
    .getByRole("button", { name: "返回活动列表", exact: true })
    .click();
  runtime.activity.threads[0]!.phase = "running";
  runtime.activity.threads[0]!.revision++;
  await fixture.refresh();
  await expect(panel.locator('[data-thread-id="future-thread"]')).toHaveCount(
    1,
  );
  await expect(
    panel.locator('[data-thread-id="future-thread"] .execution-activity-icon'),
  ).toHaveAttribute("data-status", "running");
  await page.setViewportSize({ width: 820, height: 800 });
  const geometry = await panel.evaluate((element) => ({
    overflow: element.scrollWidth > element.clientWidth + 1,
    right: element.getBoundingClientRect().right,
    viewport: innerWidth,
  }));
  expect(geometry.overflow).toBe(false);
  expect(geometry.right).toBeLessThanOrEqual(geometry.viewport);
  await panel.screenshot({
    path: testInfo.outputPath("unified-activity-narrow-running.png"),
  });
  await expect(await openInput(page)).toHaveValue(draft);
  expect(runtime.activity.schedules[0]!.status).toBe("queued");
});

test("应用 Dock 固定可刷新恢复，真实启动不发消息或新建 Session，各工作现场草稿独立可恢复", async ({
  page,
}) => {
  // Four full workspace loads and five screenshots share this case budget.
  test.setTimeout(60_000);
  // Reader is supposed to restore its last book. This test exercises the
  // library/workbench input scene, so clear only the shared test view's
  // saved location, leaving creation and switching to the real Dock click.
  const platform = await PlatformClient.connect(httpFixtureClient());
  const { deskId } = await platform.ensurePersonalSpaces();
  const writing = (await platform.appViews()).find(
    (view) =>
      view.workspaceId === deskId && view.applicationId === "morphz.writing",
  );
  if (writing)
    await platform.saveAppView({
      commandId: crypto.randomUUID(),
      viewId: writing.id,
      expectedRevision: writing.revision,
      state: { artifactId: null },
    });
  const errors: string[] = [],
    writes: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      /\/api\/platform\/messages(?:\?|$)/.test(request.url())
    )
      writes.push(request.url());
  });
  await page.goto("/");
  await enableExperimentalApps(page);
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "对话", exact: true })
    .click();
  const sessionsBefore = await (
    await page.request.get("/api/platform/conversations/navigation?limit=100")
  ).json();
  const draft = "TEST Dock 切换应用仍保留的未发送草稿";
  await (await openInput(page)).fill(draft);
  const dock = page.getByLabel("应用 Dock", { exact: true });
  await expect(
    dock.getByRole("button", { name: "打开浏览器", exact: true }),
  ).toBeVisible();
  const floatingGeometry = await dock.evaluate((element) => {
    const group = element.querySelector<HTMLElement>(
      ".application-dock-buttons",
    )!;
    const style = getComputedStyle(group);
    return {
      group: {
        background: style.backgroundColor,
        border: style.borderWidth,
        shadow: style.boxShadow,
        padding: style.padding,
      },
      buttons: [
        ...group.querySelectorAll<HTMLElement>(".application-dock-shortcut"),
      ].map((button) => {
        const bounds = button.getBoundingClientRect();
        const icon = button.querySelector("svg,img")!.getBoundingClientRect();
        const appearance = getComputedStyle(button);
        return {
          width: bounds.width,
          height: bounds.height,
          radius: appearance.borderRadius,
          background: appearance.backgroundColor,
          shadow: appearance.boxShadow,
          iconWidth: icon.width,
          iconHeight: icon.height,
        };
      }),
    };
  });
  expect(floatingGeometry.group).toEqual({
    background: "rgba(0, 0, 0, 0)",
    border: "0px",
    shadow: "none",
    padding: "0px",
  });
  for (const button of floatingGeometry.buttons) {
    expect(button.width).toBe(32);
    expect(button.height).toBe(32);
    expect(button.radius).toBe("9px");
    expect(button.background).toBe("rgba(0, 0, 0, 0)");
    expect(button.shadow).toBe("none");
    expect(button.iconWidth).toBe(22);
    expect(button.iconHeight).toBe(22);
  }
  await dock.getByRole("button", { name: "全部应用", exact: true }).click();
  const catalog = page.getByRole("group", { name: "选择应用", exact: true });
  await expect(
    catalog.getByRole("button", { name: "管理应用", exact: true }),
  ).toBeVisible();
  // Programmatic opening focuses the panel, not the first app. Otherwise the
  // first entry's :focus-within falsely exposes its secondary pin at rest.
  await expect(catalog).toBeFocused();
  await expect(catalog).toHaveCSS("outline-style", "none");
  const pins = catalog.locator(".application-dock-pin");
  await expect(pins).toHaveCount(0);
  const firstLaunch = catalog.locator(".application-dock-launch").first();
  await page.keyboard.press("Tab");
  await expect(firstLaunch).toBeFocused();
  await page.keyboard.press("Escape");
  const launcher = dock.getByRole("button", {
    name: "全部应用",
    exact: true,
  });
  await expect(launcher).toBeFocused();
  await expect(catalog).not.toBeVisible();
  await expect(await openInput(page)).toHaveValue(draft);
  await launcher.focus();
  await page.keyboard.press("Enter");
  await expect(catalog).toBeFocused();
  await expect(catalog).toHaveCSS("outline-style", "solid");
  await expect(catalog).toHaveCSS("outline-width", "1px");
  // The panel uses the same neutral token as its management label, not the
  // browser's thick blue focus ring; no theme-specific colour is hardcoded.
  expect(
    await catalog.evaluate(
      (element) =>
        getComputedStyle(element).outlineColor ===
        getComputedStyle(element.querySelector(".application-dock-manage")!)
          .color,
    ),
  ).toBe(true);
  await expect(pins).toHaveCount(0);
  // Inspect rendered geometry, not just the presence of a Grid icon.
  for (const [width, columns] of [
    [1440, 4],
    [390, 3],
    [320, 2],
  ]) {
    await page.setViewportSize({ width: width!, height: 850 });
    await expect(catalog).toBeInViewport();
    const geometry = await catalog.evaluate((element) => {
      const panel = element.getBoundingClientRect();
      const dock = element
        .closest(".application-dock-buttons")!
        .getBoundingClientRect();
      const grid = element.querySelector<HTMLElement>(
        ".application-dock-catalog",
      )!;
      const entries = [
        ...grid.querySelectorAll<HTMLElement>(".application-dock-entry"),
      ];
      return {
        panelLeft: panel.left,
        panelRight: panel.right,
        expectedLeft: Math.max(
          8,
          Math.min(
            (dock.left + dock.right - panel.width) / 2,
            innerWidth - panel.width - 8,
          ),
        ),
        columns: getComputedStyle(grid).gridTemplateColumns.split(" ").length,
        overflows: element.scrollWidth > element.clientWidth + 1,
        tiles: entries.map((entry) => {
          const launch = entry
            .querySelector<HTMLElement>(".application-dock-launch")!
            .getBoundingClientRect();
          const icon = entry
            .querySelector<HTMLElement>(".application-dock-app-icon")!
            .getBoundingClientRect();
          const name = entry
            .querySelector<HTMLElement>(".application-dock-app-name")!
            .getBoundingClientRect();
          return {
            x: launch.x,
            y: launch.y,
            width: launch.width,
            iconBottom: icon.bottom,
            iconCenter: icon.x + icon.width / 2,
            nameTop: name.top,
            nameCenter: name.x + name.width / 2,
          };
        }),
      };
    });
    expect(geometry.columns).toBe(Math.min(columns!, geometry.tiles.length));
    expect(
      Math.abs(geometry.panelLeft - geometry.expectedLeft),
    ).toBeLessThanOrEqual(1);
    expect(geometry.panelRight).toBeLessThanOrEqual(width! - 7);
    expect(geometry.overflows).toBe(false);
    expect(geometry.tiles.length).toBeGreaterThanOrEqual(3);
    for (const tile of geometry.tiles) {
      expect(tile.nameTop - tile.iconBottom).toBeGreaterThanOrEqual(8);
      expect(Math.abs(tile.nameCenter - tile.iconCenter)).toBeLessThanOrEqual(
        1,
      );
      expect(tile.width).toBeGreaterThanOrEqual(80);
    }
    expect(geometry.tiles[1]!.x).toBeGreaterThan(geometry.tiles[0]!.x);
    expect(geometry.tiles[1]!.y).toBe(geometry.tiles[0]!.y);
    if (width === 320)
      expect(geometry.tiles[2]!.y).toBeGreaterThan(geometry.tiles[0]!.y);
    await page.screenshot({
      path: `test-results/application-launcher-${width}.png`,
    });
  }
  await page.setViewportSize({ width: 1440, height: 1050 });
  await page.evaluate(() => {
    document.documentElement.style.zoom = "2";
  });
  await expectLauncherCentered(catalog, 2);
  await page.screenshot({
    path: "test-results/application-launcher-200-percent.png",
  });
  await page.evaluate(() => {
    document.documentElement.style.zoom = "";
  });
  await page.setViewportSize({ width: 1440, height: 850 });
  const beforePin = await expectLauncherCentered(catalog);
  const writingTile = catalog.getByRole("button", {
    name: "打开写作",
    exact: true,
  });
  await writingTile.focus();
  await page.keyboard.press("Shift+F10");
  const contextMenu = page.locator('[data-app-shortcut-menu="true"]');
  await expect(contextMenu).toBeVisible();
  await contextMenu
    .getByRole("menuitem", { name: "固定到 Dock", exact: true })
    .press("Enter");
  // A live pin changes the entire shortcut-group width while the panel stays
  // open. It must re-anchor to that group, not the old last-button position.
  const afterPin = await expectLauncherCentered(catalog);
  expect(afterPin.dockWidth).toBeGreaterThan(beforePin.dockWidth);
  await page.keyboard.press("Escape");
  await expect(
    dock.getByRole("button", { name: "全部应用", exact: true }),
  ).toBeFocused();
  await expect(
    dock.getByRole("button", { name: "打开写作", exact: true }),
  ).toBeVisible();
  await page.reload();
  await expect(await openInput(page)).toHaveValue(draft);
  await expect(
    dock.getByRole("button", { name: "打开写作", exact: true }),
  ).toBeVisible();
  await dock.getByRole("button", { name: "全部应用", exact: true }).click();
  const beforeUnpin = await expectLauncherCentered(catalog);
  await openAppShortcutMenuItem(
    page,
    catalog.getByRole("button", { name: "打开浏览器", exact: true }),
    "从 Dock 移除",
  );
  const afterUnpin = await expectLauncherCentered(catalog);
  expect(afterUnpin.dockWidth).toBeLessThan(beforeUnpin.dockWidth);
  await page.keyboard.press("Escape");
  await expect(
    dock.getByRole("button", { name: "打开浏览器", exact: true }),
  ).toHaveCount(0);
  await page.reload();
  await expect(await openInput(page)).toHaveValue(draft);
  await expect(
    dock.getByRole("button", { name: "打开浏览器", exact: true }),
  ).toHaveCount(0);
  const launched = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/platform/app-views/launch") &&
      response.ok(),
  );
  await dock.getByRole("button", { name: "全部应用", exact: true }).click();
  await catalog.getByRole("button", { name: "打开写作", exact: true }).focus();
  await page.keyboard.press("Enter");
  await launched;
  await expect(
    page
      .getByRole("region", { name: "运行中的应用" })
      .getByRole("button", { name: "写作", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(
    page.locator('.application-pane[aria-label="写作"]'),
  ).toBeVisible();
  // A new application has its own input scene. Do not carry another scene's
  // attachments, directory authorization or unsent text into it implicitly.
  await expect(await openInput(page)).toHaveValue("");
  const writingDraft = "TEST 写作现场独立保存的草稿";
  await (await openInput(page)).fill(writingDraft);
  const navigation = page.getByRole("navigation", { name: "主导航" });
  await navigation.getByRole("button", { name: "对话", exact: true }).click();
  await expect(await openInput(page)).toHaveValue(draft);
  await dock.getByRole("button", { name: "打开写作", exact: true }).click();
  await expect(
    page
      .getByRole("region", { name: "运行中的应用" })
      .getByRole("button", { name: "写作", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(await openInput(page)).toHaveValue(writingDraft);
  await page.reload();
  await expect(await openInput(page)).toHaveValue(writingDraft);
  expect(
    await (
      await page.request.get("/api/platform/conversations/navigation?limit=100")
    ).json(),
  ).toEqual(sessionsBefore);
  expect(writes).toEqual([]);
  expect(errors).toEqual([]);
  await page.setViewportSize({ width: 390, height: 850 });
  await openInput(page);
  await dock.getByRole("button", { name: "展开应用 Dock", exact: true }).click();
  await dock.getByRole("button", { name: "全部应用", exact: true }).click();
  await expect(catalog).toBeInViewport();
  expect(
    await catalog.evaluate(
      (element) => element.scrollWidth <= element.clientWidth + 1,
    ),
  ).toBe(true);
  await page.screenshot({ path: "test-results/application-dock-390.png" });
  await catalog
    .getByRole("button", { name: "管理应用", exact: true })
    .click();
  await expect(catalog).not.toBeVisible();
  await expect(
    page.getByRole("region", { name: "应用", exact: true }),
  ).toBeVisible();
  expect(writes).toEqual([]);
});

test.describe("触控 Launcher 固定操作", () => {
  test.use({ hasTouch: true });

  test("无悬停设备图钉直接可达，固定不启动应用或改变草稿／会话", async ({
    page,
  }) => {
    await page.goto("/");
    await page
      .getByRole("navigation", { name: "主导航" })
      .getByRole("button", { name: "对话", exact: true })
      .click();
    const draft = "TEST 触控固定应用不发送的原草稿";
    await (await openInput(page)).fill(draft);
    const before = await (
      await page.request.get("/api/platform/conversations/navigation?limit=100")
    ).json();
    const writes: string[] = [];
    page.on("request", (request) => {
      if (
        request.method() === "POST" &&
        /\/api\/platform\/(?:messages|conversations\/start|app-views\/launch)(?:\?|$)/.test(
          request.url(),
        )
      )
        writes.push(request.url());
    });
    expect(
      await page.evaluate(
        () => matchMedia("(hover: none), (pointer: coarse)").matches,
      ),
    ).toBe(true);
    const launcher = page
      .getByLabel("应用 Dock", { exact: true })
      .getByRole("button", { name: "全部应用", exact: true });
    await expect(launcher).toHaveCSS("width", "44px");
    await expect(launcher).toHaveCSS("height", "44px");
    await expect(launcher).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(launcher).toHaveCSS("box-shadow", "none");
    await expect(launcher.locator("svg")).toHaveCSS("width", "22px");
    await expect(launcher.locator("svg")).toHaveCSS("height", "22px");
    await launcher.tap();
    const catalog = page.getByRole("group", {
      name: "选择应用",
      exact: true,
    });
    await expect(catalog).toBeVisible();
    await expect(catalog.locator(".application-dock-pin")).toHaveCount(0);
    const firstTile = catalog.locator(".application-dock-launch").first();
    const box = (await firstTile.boundingBox())!;
    await firstTile.dispatchEvent("pointerdown", {
      pointerId: 12,
      isPrimary: true,
      pointerType: "touch",
      button: 0,
      clientX: box.x + box.width / 2,
      clientY: box.y + box.height / 2,
    });
    const touchMenu = page.locator('[data-app-shortcut-menu="true"]');
    await expect(touchMenu).toBeVisible({ timeout: 2000 });
    await firstTile.dispatchEvent("pointerup", {
      pointerId: 12,
      isPrimary: true,
      pointerType: "touch",
      button: 0,
      clientX: box.x + box.width / 2,
      clientY: box.y + box.height / 2,
    });
    const dockMenuItem = touchMenu.getByRole("menuitem", {
      name: /(?:固定到|从) Dock(?: 移除)?/,
    });
    await expect(dockMenuItem).toBeInViewport();
    await dockMenuItem.tap();
    await expect(catalog).toBeVisible();
    await launcher.tap();
    await expect(catalog).not.toBeVisible();
    await expect(await openInput(page)).toHaveValue(draft);
    expect(
      await (
        await page.request.get(
          "/api/platform/conversations/navigation?limit=100",
        )
      ).json(),
    ).toEqual(before);
    expect(writes).toEqual([]);
  });
});
