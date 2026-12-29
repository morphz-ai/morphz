import { openSettings, selectSolidBackdrop } from "./settings-helpers.js";
import { test, expect } from "@playwright/test";
import {
  openInput,
  composerAction,
  openComposerMedia,
  openWorkspaceDesk,
  navigateWorkspace,
} from "./interaction-helpers.js";
import { PlatformClient } from "../apps/web/src/platform-client.js";
import { HttpApplicationClient } from "../packages/core/src/http-application-client.js";

const platform = () =>
  PlatformClient.connect(new HttpApplicationClient("http://127.0.0.1:65421"));

test("系统附件选择期间失焦不卸载输入，取消和选中后均恢复", async ({ page }) => {
  await page.goto("/");
  const input = await openInput(page);
  await input.fill("附件选择期间的草稿");
  await input.evaluate((element) => {
    element.dataset.pickerMount = "preserved";
  });
  await openComposerMedia(page);
  // Selection retires transient menu content, not the persistent +, file input
  // or composer/draft that owns the pending native picker.
  const choose = page
    .getByRole("group", {
      name: "新建与添加",
      exact: true,
      includeHidden: true,
    })
    .getByRole("button", {
      name: "上传到会话",
      exact: true,
      includeHidden: true,
    });
  const chooserEvent = page.waitForEvent("filechooser");
  await choose.click();
  const chooser = await chooserEvent;
  await page.evaluate(() => {
    Object.defineProperty(document, "hasFocus", {
      configurable: true,
      value: () => false,
    });
    window.dispatchEvent(new Event("blur"));
  });
  await page.evaluate(
    () => new Promise<void>((done) => requestAnimationFrame(() => done())),
  );
  await expect(input).toHaveValue("附件选择期间的草稿");
  await expect(input).toHaveAttribute("data-picker-mount", "preserved");
  await expect(choose).toHaveCount(0);
  await expect(page.getByLabel("消息附件文件", { exact: true })).toHaveCount(1);
  await expect(
    page.getByRole("button", { name: "新建或添加", exact: true }),
  ).toHaveCount(1);
  await chooser.setFiles({
    name: "native-picker.md",
    mimeType: "text/markdown",
    buffer: Buffer.from("合成附件"),
  });
  await expect(page.getByLabel("消息附件", { exact: true })).toContainText(
    "native-picker.md",
  );
  await openComposerMedia(page);
  await expect(choose).toBeEnabled();
  const cancelled = page.waitForEvent("filechooser");
  await choose.click();
  await cancelled;
  await page.getByLabel("消息附件文件").dispatchEvent("cancel");
  await expect(
    page.getByRole("button", { name: "新建或添加", exact: true }),
  ).toBeFocused();
  await openComposerMedia(page);
  await expect(choose).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect(input).toHaveValue("附件选择期间的草稿");
  await expect(input).toHaveAttribute("data-picker-mount", "preserved");
  await page.evaluate(() => {
    Reflect.deleteProperty(document, "hasFocus");
  });
});

test("切换工作页面和重新展开输入不重复挂载附件按钮", async ({ page }) => {
  await page.goto("/");
  for (const name of ["对话", "工作台", "资料", "对话", "工作台"]) {
    await navigateWorkspace(page, name);
    await openInput(page);
    await expect(
      page.getByRole("button", { name: "新建或添加", exact: true }),
    ).toHaveCount(1);
    await expect(page.getByLabel("消息附件文件", { exact: true })).toHaveCount(
      1,
    );
    if (name === "对话") {
      await expect(
        page.getByRole("button", { name: "收起 AI 输入框", exact: true }),
      ).toHaveCount(0);
      await page.keyboard.press("ControlOrMeta+j");
      await expect(page.getByLabel("AI 输入内容")).toBeFocused();
    } else {
      await page
        .getByRole("button", { name: "收起 AI 输入框", exact: true })
        .click();
    }
    await openInput(page);
    await expect(
      page.getByRole("button", { name: "新建或添加", exact: true }),
    ).toHaveCount(1);
    await expect(page.getByLabel("消息附件文件", { exact: true })).toHaveCount(
      1,
    );
  }
});

test("half-open history has a translucent boundary without dimming text or resizing input", async ({
  page,
}) => {
  await page.goto("/");
  await selectSolidBackdrop(page);
  await openWorkspaceDesk(page);
  for (const appearance of ["亮色", "暗色"]) {
    await openSettings(page, "外观");
    await page.getByRole("button", { name: appearance, exact: true }).click();
    await page.keyboard.press("Escape");
    await openInput(page);
    // Another browser scenario may leave a persisted Reader in the shared
    // workspace. This case measures the ordinary composer, not its deliberately
    // compact 48px reading-reference variant. Establish that state via the
    // actual remove action instead of changing the ordinary 60px requirement.
    const removeReading = page.getByRole("button", {
      name: "移除阅读引用",
      exact: true,
    });
    if (await removeReading.isVisible()) await removeReading.click();
    await expect(
      page.getByRole("group", { name: "阅读引用", exact: true }),
    ).toHaveCount(0);
    const history = page.locator(".exchange-panel > .conversation");
    const surface = page.locator(".exchange-panel");
    if (await history.isVisible()) await composerAction(page, "收起交流记录");
    await page.getByLabel("AI 输入内容").focus();
    await expect(page.locator(".primary-panel")).toHaveAttribute(
      "data-interaction",
      "input",
    );
    await expect(history).toHaveCount(0);
    await composerAction(page, "查看交流记录");
    await expect(page.locator(".primary-panel")).toHaveAttribute(
      "data-interaction",
      "recent",
    );
    await expect(history).toHaveCSS("opacity", "1");
    await expect(surface).toHaveCSS("opacity", "1");
    // The reading boundary owns the material; the shared frame stays unpainted.
    await expect(surface).toHaveCSS("backdrop-filter", "none");
    await expect(history).toHaveCSS(
      "backdrop-filter",
      "blur(24px) saturate(1.65)",
    );
    expect(
      await history.evaluate((el) => getComputedStyle(el).boxShadow),
    ).not.toBe("none");
    const inputBounds = (await page.getByLabel("AI 输入内容").boundingBox())!;
    expect(inputBounds.height).toBeGreaterThanOrEqual(60);
    await composerAction(page, "展开完整记录");
    await expect(page.locator(".primary-panel")).toHaveAttribute(
      "data-interaction",
      "history",
    );
    await expect(history).toHaveCSS("backdrop-filter", "none");
    await expect(surface).toHaveCSS("backdrop-filter", "none");
    expect((await page.getByLabel("AI 输入内容").boundingBox())!.height).toBe(
      inputBounds.height,
    );
    await composerAction(page, "返回工作内容");
  }
});

test("browser has an address field before creating an object; attachment draft persists without catalog entries", async ({
  page,
}) => {
  // A preceding capture test may have persisted the browser's last URL on
  // the shared fixture desk. Start this empty-address case from browser home.
  const source = await platform();
  const { deskId } = await source.ensurePersonalSpaces();
  const browser = (await source.appViews()).find(
    (view) =>
      view.workspaceId === deskId && view.applicationId === "morphz.browser",
  );
  if (browser?.state.url)
    await source.saveAppView({
      commandId: crypto.randomUUID(),
      viewId: browser.id,
      expectedRevision: browser.revision,
      state: { ...browser.state, url: "" },
    });
  await page.goto("/");
  await openWorkspaceDesk(page);
  // A restored out-of-process application frame has just been hidden. Wait for
  // the launcher to be painted before one real mouse click (no event injection).
  await page.locator(".application-launcher").screenshot();
  await page.getByRole("button", { name: "浏览器 1.0.0", exact: true }).click();
  await expect(page.locator(".topbar")).toBeHidden();
  await expect(
    page.getByRole("complementary", { name: "工作空间导航" }),
  ).toBeVisible();
  const sidebarBounds = (await page
    .getByRole("complementary", { name: "工作空间导航" })
    .boundingBox())!;
  const toggleBounds = (await page
    .getByRole("button", { name: "隐藏侧边栏", exact: true })
    .boundingBox())!;
  expect(toggleBounds.x).toBeGreaterThanOrEqual(sidebarBounds.x);
  expect(toggleBounds.x + toggleBounds.width).toBeLessThanOrEqual(
    sidebarBounds.x + sidebarBounds.width,
  );
  await expect(page.getByRole("textbox", { name: "网站地址" })).toHaveValue("");
  await expect(
    page.getByRole("button", { name: "打开网址", exact: true }),
  ).toBeDisabled();
  await expect(
    page.getByRole("button", { name: "返回对话", exact: true }),
  ).toContainText("对话");
  await expect(
    page.getByRole("button", { name: "关闭浏览器", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: /恢复 Agent/ }),
  ).toHaveCount(0);
  await page.getByRole("button", { name: "隐藏侧边栏", exact: true }).click();
  const restoreBounds = (await page
    .getByRole("button", { name: "显示侧边栏", exact: true })
    .boundingBox())!;
  const returnBounds = (await page
    .getByRole("button", { name: "返回对话", exact: true })
    .boundingBox())!;
  expect(restoreBounds.x + restoreBounds.width).toBeLessThanOrEqual(
    returnBounds.x,
  );
  await expect(
    page.getByRole("complementary", { name: "工作空间导航" }),
  ).toBeHidden();
  await page.getByRole("button", { name: "显示侧边栏", exact: true }).click();
  await expect(
    page.getByRole("complementary", { name: "工作空间导航" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "返回对话", exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("textbox", { name: "网站地址" })).toBeVisible();
  await expect(
    page.getByText(
      "内置浏览器与 Agent 协助仅支持桌面端；在网页版中点击收藏或输入网址将在新标签页打开。",
      { exact: true },
    ),
  ).toBeVisible();
  for (const width of [1440, 1024, 760]) {
    await page.setViewportSize({ width, height: 850 });
    const toolbar = page.locator(".browser-toolbar");
    await expect(toolbar).toHaveCSS("height", "52px");
    expect(
      await toolbar.evaluate((el) => el.scrollWidth <= el.clientWidth),
    ).toBe(true);
    const bounds = (await toolbar.boundingBox())!;
    for (const control of await toolbar.locator("button,input").all()) {
      const box = await control.boundingBox();
      if (box)
        expect(box.y + box.height).toBeLessThanOrEqual(
          bounds.y + bounds.height,
        );
    }
  }
  await page.setViewportSize({ width: 1440, height: 960 });
  const beforeContent = await source.contentCounts();
  const beforeInputs = (
    await source.navigationRuntime()
  ).runtime.deliveries.map((delivery) => delivery.inputId);
  await page.keyboard.press("ControlOrMeta+j");
  const input = page.getByRole("textbox", { name: "AI 输入内容" });
  if (!(await input.isVisible()))
    await page.locator(".composer-reopen").click();
  await input.fill("保留这段草稿");
  await page.getByLabel("消息附件文件").setInputFiles({
    name: "sample.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("合成附件"),
  });
  await expect(page.getByLabel("消息附件", { exact: true })).toContainText(
    "sample.txt",
  );
  await page.getByRole("button", { name: "预览附件 sample.txt" }).click();
  await expect(
    page.getByRole("dialog", { name: "附件预览：sample.txt" }),
  ).toContainText("合成附件");
  expect(
    (await page
      .getByRole("dialog", { name: "附件预览：sample.txt" })
      .boundingBox())!.width,
  ).toBeLessThanOrEqual(680);
  await page.getByRole("button", { name: "关闭附件预览" }).click();
  await page.reload();
  await expect(
    page.getByRole("complementary", { name: "工作空间导航" }),
  ).toBeVisible();
  await expect(input).toHaveValue("保留这段草稿");
  await expect(page.getByLabel("消息附件", { exact: true })).toContainText(
    "sample.txt",
  );
  expect(await source.contentCounts()).toEqual(beforeContent);
  expect(
    (await source.navigationRuntime()).runtime.deliveries.map(
      (delivery) => delivery.inputId,
    ),
  ).toEqual(beforeInputs);
  await page.getByRole("button", { name: "关闭浏览器", exact: true }).click();
  await expect(page.locator(".topbar")).toBeVisible();
});

test("浏览器仍能导航和恢复地址，不再把收藏写进内容", async ({ page }) => {
  const source = await platform();
  const beforeContent = await source.contentCounts();
  const beforeInputs = (
    await source.navigationRuntime()
  ).runtime.deliveries.map((delivery) => delivery.inputId);
  await page.addInitScript(() => {
    let current: any = null;
    (window as any).morphzDesktop = {
      browser: {
        open: async (target: { projectId: string; url: string }) =>
          (current = {
            ...target,
            pageId: "bookmark-page",
            surface: { partition: "fixture", src: target.url },
            artifactId: null,
            epoch: "1",
            title: "书签状态验收",
            granted: false,
            visible: true,
            error: "",
            pending: null,
          }),
        navigate: async (_pageId: string, url: string) =>
          (current = {
            ...current,
            url,
            epoch: String(Number(current.epoch) + 1),
          }),
        state: async () => current,
        visibility: async () => {},
        close: async () => {
          current = null;
        },
      },
    };
  });
  await page.goto("/");
  await openWorkspaceDesk(page);
  await page.locator(".application-launcher").screenshot();
  await page.getByRole("button", { name: "浏览器 1.0.0", exact: true }).click();
  const address = page.getByRole("textbox", { name: "网站地址" });
  await expect(address).toBeVisible();
  await address.fill("https://example.com/bookmark-test");
  await address.press("Enter");
  const bookmark = page.getByRole("button", {
    name: "保存网页到内容",
    exact: true,
  });
  await expect(bookmark).toHaveCount(0);
  await page.reload();
  await expect(address).toHaveValue("https://example.com/bookmark-test");
  await expect(bookmark).toHaveCount(0);
  expect(await source.contentCounts()).toEqual(beforeContent);
  expect(
    (await source.navigationRuntime()).runtime.deliveries.map(
      (delivery) => delivery.inputId,
    ),
  ).toEqual(beforeInputs);
});

test("notification settings are not list filters and dialog centers in content", async ({
  page,
}) => {
  await page.goto("/");
  const closeBrowser = page.getByRole("button", {
    name: "关闭浏览器",
    exact: true,
  });
  if (await closeBrowser.isVisible()) await closeBrowser.click();
  const back = page.getByRole("button", { name: "返回工作空间", exact: true });
  if (await back.isVisible()) await back.click();
  await page.getByRole("button", { name: /^通知/ }).click();
  let dialog = page.getByRole("dialog", { name: "通知", exact: true });
  await expect(dialog.getByRole("radio")).toHaveCount(0);
  await dialog.getByRole("button", { name: "通知设置", exact: true }).click();
  dialog = page.getByRole("dialog", { name: "设置", exact: true });
  const modeGroup = dialog.getByRole("group", { name: "通知提醒", exact: true });
  await expect(modeGroup.getByRole("button")).toHaveCount(2);
  await expect(modeGroup.getByRole("button", { name: "全部接收" })).toBeVisible();
  await expect(modeGroup.getByRole("button", { name: "静音关闭" })).toBeVisible();
  const viewportWidth = page.viewportSize()!.width;
  const bounds = await dialog.boundingBox();
  expect(
    Math.abs(bounds!.x + bounds!.width / 2 - viewportWidth / 2),
  ).toBeLessThan(2);
});
