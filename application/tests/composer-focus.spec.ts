import { test, expect } from "@playwright/test";
import { openInput, composerAction } from "./interaction-helpers.js";
import { randomUUID } from "node:crypto";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    const events: unknown[] = [];
    (window as any).__focusTrace = events;
    const describe = (e: EventTarget | null) =>
      e instanceof Element
        ? e.tagName + ":" + (e.getAttribute("aria-label") ?? e.className)
        : String(e);
    for (const name of [
      "focusin",
      "focusout",
      "pointerdown",
      "click",
      "blur",
      "focus",
    ]) {
      window.addEventListener(
        name,
        (e) => {
          events.push({
            time: performance.now(),
            type: name,
            target: describe(e.target),
            related: describe((e as FocusEvent).relatedTarget),
            active: describe(document.activeElement),
            mode: document
              .querySelector(".primary-panel")
              ?.getAttribute("data-interaction"),
          });
          if (events.length > 160) events.shift();
        },
        true,
      );
    }
  });
});
test.afterEach(async ({ page }, info) => {
  if (info.status !== info.expectedStatus)
    await info.attach("focus-events", {
      body: JSON.stringify(
        await page.evaluate(() => (window as any).__focusTrace),
        null,
        2,
      ),
      contentType: "application/json",
    });
});

test("主动打开记录，离开自动收起；固定按空间保存且不影响手动收起", async ({
  page,
}) => {
  await page.goto("/");
  const input = page.getByLabel("AI 输入内容");
  const nav = page.getByRole("navigation", { name: "主导航" });
  await nav.getByRole("button", { name: "工作台", exact: true }).click();
  await page.getByRole("button", { name: "应用启动台", exact: true }).click();
  await openInput(page);
  await input.fill("暂不发送的工作台草稿");
  await expect(page.locator(".primary-panel")).toHaveAttribute(
    "data-interaction",
    "input",
  );
  await composerAction(page, "查看交流记录");
  await expect(page.locator(".primary-panel")).toHaveAttribute(
    "data-interaction",
    "recent",
  );
  await expect(page.getByRole("main", { name: "主工作区" })).toBeVisible();
  await composerAction(page, "固定输入框");
  await page.getByRole("heading", { name: "应用", exact: true }).click();
  await expect(input).toBeVisible();
  await expect(page.getByLabel("取消固定输入框")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await page.reload();
  await expect(page.getByLabel("取消固定输入框")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(input).toHaveValue("暂不发送的工作台草稿");
  await nav.getByRole("button", { name: /^事项/ }).click();
  await expect(page.getByLabel("固定输入框", { exact: true })).toHaveAttribute(
    "aria-pressed",
    "false",
  );
  await input.fill("事项中的独立草稿");
  await nav.getByRole("button", { name: "工作台", exact: true }).click();
  await expect(input).toHaveValue("暂不发送的工作台草稿");
  await page.getByLabel("取消固定输入框").click();
  await expect(input).toBeFocused();
  await expect(input).toHaveValue("暂不发送的工作台草稿");
  await page.getByRole("heading", { name: "应用", exact: true }).click();
  await expect(input).toHaveCount(0);
  await page.getByRole("button", { name: /向 Morphz 输入/ }).click();
  await expect(input).toBeFocused();
  await expect(input).toHaveValue("暂不发送的工作台草稿");
  // Collapse preserves the selected message view, not just the draft.
  await expect(page.locator(".conversation")).toBeVisible();
  await composerAction(page, "固定输入框");
  await page.getByLabel("收起 AI 输入框").click();
  await expect(input).toHaveCount(0);
  await page.keyboard.press("Control+j");
  await expect(input).toBeFocused();
  await expect(page.getByLabel("取消固定输入框")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await nav.getByRole("button", { name: /^事项/ }).click();
  await expect(input).toHaveCount(0);
  await page.getByRole("button", { name: /向 Morphz 输入/ }).click();
  await expect(input).toHaveValue("事项中的独立草稿");
});

test("点击关闭内嵌听写不误收起输入，随后点击画布仍正常收起", async ({
  page,
}) => {
  await page.route("**/api/speech/status", (route) =>
    route.fulfill({ json: { configured: false, provider: null } }),
  );
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "工作台", exact: true })
    .click();
  const input = await openInput(page);
  await input.fill("关闭听写后继续写，不发送");
  const trigger = page.getByRole("button", { name: "语音输入", exact: true });
  await trigger.click();
  await page.getByRole("button", { name: "关闭听写", exact: true }).click();
  await expect(
    page.getByRole("region", { name: "听写", exact: true }),
  ).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await expect(input).toHaveValue("关闭听写后继续写，不发送");
  const canvas = page.getByRole("main", { name: "主工作区" });
  const source = await canvas.getAttribute("data-text-source");
  // Do not hit a catalog application card as the built-in catalog grows.
  const blank = { x: 8, y: 64 };
  expect(
    await canvas.evaluate((main, point) => {
      const rect = main.getBoundingClientRect();
      const target = document.elementFromPoint(
        rect.left + point.x,
        rect.top + point.y,
      );
      return (
        main.contains(target) &&
        !target?.closest("button,a,input,select,textarea,[role=button]")
      );
    }, blank),
  ).toBe(true);
  await page.getByRole("main", { name: "主工作区" }).click({ position: blank });
  await expect(input).toHaveCount(0);
  await openInput(page);
  await expect(canvas).toHaveAttribute("data-text-source", source!);
  await expect(input).toHaveValue("关闭听写后继续写，不发送");
  await trigger.click();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  await expect(input).toHaveValue("关闭听写后继续写，不发送");
});

test("按钮和弹窗不误收起；键盘离开会收起，工作区动作一次点击生效", async ({
  page,
}) => {
  await page.goto("/");
  // This case checks an implicit personal scope. A previous suite can leave a
  // real artifact open in the shared Host; do not mistake that restored
  // association for an extra row in the ordinary canvas composer. Dedicated
  // dialogue intentionally has a different history/collapse contract.
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "工作台", exact: true })
    .click();
  const home = page.getByRole("button", {
    name: "返回工作空间",
    exact: true,
  });
  if (await home.isVisible()) await home.click();
  // Built-in content tabs preserve their own original object on navigation and
  // do not expose the immersive return control. Select the actual launcher,
  // rather than assuming a workbench click clears an open application's scope.
  await page.getByRole("button", { name: "应用启动台", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "应用", exact: true }),
  ).toBeVisible();
  const input = await openInput(page);
  await input.fill("在控件与弹窗之间保留输入");
  await composerAction(page, "查看交流记录");
  await input.focus();
  // This disconnected fixture exposes an actionable connection notice.
  await page.keyboard.press("Tab");
  await expect(
    page.getByRole("button", { name: "新建或添加", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(
    page
      .locator(".model-status")
      .getByRole("button", { name: "连接详情", exact: true }),
  ).toBeFocused();
  // The compact input row follows the text without hidden menu items in Tab order.
  await expect(page.locator(".composer-scope-label")).toHaveCount(0);
  for (const name of ["执行设置", "语音输入"]) {
    await page.keyboard.press("Tab");
    await expect(page.getByRole("button", { name, exact: true })).toBeFocused();
    await expect(input).toHaveValue("在控件与弹窗之间保留输入");
  }
  await page.getByRole("button", { name: "收起交流记录", exact: true }).focus();
  await expect(
    page.getByRole("button", { name: "收起交流记录", exact: true }),
  ).toBeFocused();
  for (const name of [
    "展开完整记录",
    "固定交流记录",
    "固定输入框",
    "收起 AI 输入框",
  ]) {
    await page.keyboard.press("Tab");
    await expect(page.getByRole("button", { name, exact: true })).toBeFocused();
    await expect(input).toHaveValue("在控件与弹窗之间保留输入");
  }
  await expect(page.getByLabel("更多输入选项")).toHaveCount(0);
  await input.click();
  await expect(input).toBeFocused();
  const composerBounds = (await page.locator(".composer").boundingBox())!;
  await page.mouse.click(composerBounds.x - 20, composerBounds.y + 20);
  await expect(input).toHaveCount(0);
  await openInput(page);
  await page.getByRole("button", { name: "新建或添加", exact: true }).click();
  await page.getByRole("button", { name: "截图输入", exact: true }).focus();
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("dialog", { name: "截图输入", exact: true }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(
    page.getByRole("button", { name: "新建或添加", exact: true }),
  ).toBeFocused();
  await expect(input).toHaveValue("在控件与弹窗之间保留输入");
  await page.getByRole("button", { name: "语音输入", exact: true }).click();
  await expect(
    page.getByRole("region", { name: "听写", exact: true }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(
    page.getByRole("button", { name: "语音输入", exact: true }),
  ).toBeFocused();
  // Reopening input restores the already selected records after outside hide.
  await composerAction(page, "收起交流记录");
  await expect(page.locator(".conversation")).toHaveCount(0);
  await input.focus();
  await expect(page.locator(".conversation")).toHaveCount(0);
  await expect(page.locator(".primary-panel")).toHaveAttribute(
    "data-interaction",
    "input",
  );
  await composerAction(page, "查看交流记录");
  await composerAction(page, "展开完整记录");
  await expect(page.getByRole("main", { name: "主工作区" })).toBeHidden();
  await composerAction(page, "返回工作内容");
  await expect(page.getByRole("main", { name: "主工作区" })).toBeVisible();
  await page.getByRole("button", { name: "搜索资料", exact: true }).focus();
  await expect(input).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "搜索资料", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Control+j");
  await expect(input).toBeFocused();
  await page.getByRole("button", { name: "新建项目", exact: true }).click();
  await expect(
    page.getByRole("dialog", { name: "新建项目", exact: true }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  // This modal originated outside the composer. Returning focus there may
  // collapse the unpinned input; its draft must still survive reopening.
  await expect(
    page.getByRole("button", { name: "新建项目", exact: true }),
  ).toBeFocused();
  await openInput(page);
  await expect(input).toHaveValue("在控件与弹窗之间保留输入");
});

test("单底栏；截图归添加菜单，语音常驻，窄窗口和空记录不过度占位", async ({
  page,
}) => {
  await page.goto("/");
  // Other tests legitimately leave messages in the shared test center.
  // Create an empty workspace instead of assuming the workbench is empty.
  await page.getByRole("button", { name: "新建项目", exact: true }).click();
  const projectName = "空记录布局验收-" + randomUUID();
  await page.getByLabel("项目名称", { exact: true }).fill(projectName);
  await page.getByRole("button", { name: "创建", exact: true }).click();
  await page
    .getByLabel("新建项目对话：" + projectName, { exact: true })
    .click();
  await expect(
    page
      .getByLabel(projectName + "的会话")
      .getByLabel("打开对话：对话 1", { exact: true }),
  ).toHaveCount(0);
  await expect(page.getByLabel("AI 输入内容")).toBeFocused();
  for (const width of [1440, 760]) {
    await page.setViewportSize({ width, height: 800 });
    await page.getByLabel("AI 输入内容").focus();
    const show = page.getByRole("button", {
      name: "查看交流记录",
      exact: true,
    });
    if (await show.isVisible()) await show.click();
    await expect(page.locator(".exchange-panel > .conversation")).toBeVisible();
    await expect(page.locator(".exchange-header, .exchange-space")).toHaveCount(
      0,
    );
    const composer = page.getByRole("region", { name: "AI 输入", exact: true });
    await expect(composer.locator(".composer-heading")).toHaveCount(0);
    const tools = (await composer
      .locator(".composer-action-bar")
      .boundingBox())!;
    await expect(composer.locator(".composer-tools")).toHaveCount(0);
    const textBounds = (await composer
      .getByLabel("AI 输入内容")
      .boundingBox())!;
    expect(textBounds.height).toBeGreaterThanOrEqual(60);
    expect(textBounds.y + textBounds.height).toBeLessThanOrEqual(tools.y);
    const writing = (await composer
      .locator(".composer-writing")
      .boundingBox())!;
    expect(textBounds.width).toBe(writing.width);
    const outer = (await composer.boundingBox())!;
    expect(textBounds.y - outer.y).toBeLessThanOrEqual(11);
    const media = (await composer
      .getByRole("button", { name: "新建或添加", exact: true })
      .boundingBox())!;
    const preferences = (await composer
      .getByRole("button", { name: "执行设置", exact: true })
      .boundingBox())!;
    // Even narrow frames retain one row; neither scope nor model creates another.
    expect(preferences.y).toBe(media.y);
    expect(outer.height).toBeLessThanOrEqual(144);
    expect(
      await composer.evaluate((el) => getComputedStyle(el).boxShadow),
    ).not.toBe("none");
    const executions = page.locator(".inspector-toggle");
    await expect(
      composer.getByLabel("执行记录与审批", { exact: true }),
    ).toHaveCount(0);
    await expect(executions).toBeEnabled();
    await expect(executions).toBeVisible();
    // The + menu is lazy: its screenshot glyph belongs to the open menu,
    // not the closed single input row.
    await expect(
      composer.locator(".lucide-square-bottom-dashed-scissors"),
    ).toHaveCount(0);
    await expect(composer.locator(".lucide-camera")).toHaveCount(0);
    await expect(composer.locator(".lucide-scan")).toHaveCount(0);
    await expect(composer.getByLabel("截图输入", { exact: true })).toBeHidden();
    const mic = (await composer
      .getByLabel("语音输入", { exact: true })
      .boundingBox())!;
    const send = (await composer
      .getByRole("button", { name: "保存输入", exact: true })
      .boundingBox())!;
    expect(send.x - mic.x - mic.width).toBeLessThanOrEqual(4);
    expect(mic.y).toBe(send.y);
    await composer
      .getByRole("button", { name: "新建或添加", exact: true })
      .click();
    await expect(
      composer.getByLabel("截图输入", { exact: true }),
    ).toBeVisible();
    await expect(
      composer
        .getByLabel("截图输入", { exact: true })
        .locator(".lucide-square-bottom-dashed-scissors"),
    ).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(
      composer.getByLabel("长录音转写", { exact: true }),
    ).toHaveCount(0);
    const panelControls = page.getByRole("group", {
      name: "交流面板操作",
      exact: true,
    });
    const collapse = (await panelControls
      .getByLabel("收起 AI 输入框")
      .boundingBox())!;
    const executionBounds = (await executions.boundingBox())!;
    expect(executionBounds.y).toBeLessThan(48);
    const inlinePin = panelControls.getByLabel("固定输入框", { exact: true });
    if (await inlinePin.isVisible()) {
      const pin = (await inlinePin.boundingBox())!;
      expect(collapse.x - pin.x - pin.width).toBeLessThanOrEqual(4);
      expect(collapse.y).toBe(pin.y);
    } else {
      const more = panelControls.getByRole("button", {
        name: "更多交流选项",
        exact: true,
      });
      await more.click();
      const pin = page
        .getByRole("group", { name: "交流选项", exact: true })
        .getByRole("button", { name: "固定输入框", exact: true });
      await expect(pin).toBeInViewport();
      expect(
        await pin.evaluate((element) => {
          const box = element.getBoundingClientRect();
          const hit = document.elementFromPoint(
            box.x + box.width / 2,
            box.y + box.height / 2,
          );
          return !!hit && element.contains(hit);
        }),
      ).toBe(true);
      await page.keyboard.press("Escape");
      await expect(more).toBeFocused();
    }
    expect(collapse.y + collapse.height).toBeLessThanOrEqual(outer.y);
    expect(
      await composer.evaluate((el) => el.scrollWidth <= el.clientWidth),
    ).toBe(true);
    const bounds = (await composer.boundingBox())!;
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(800);
    // The disconnected test center still shows its real status, not a fake ready state.
    expect(
      (await page.locator(".conversation").boundingBox())!.height,
    ).toBeLessThan(210);
    await page.screenshot({
      path: `test-results/composer-refined-${width}.png`,
    });
    const text = composer.getByLabel("AI 输入内容");
    await text.fill("第一行\n第二行\n第三行\n第四行\n第五行");
    const grown = (await text.boundingBox())!;
    expect(grown.height).toBeGreaterThan(textBounds.height);
    expect(grown.width).toBe(writing.width);
    expect(grown.y + grown.height).toBeLessThanOrEqual(
      (await composer.locator(".composer-actions").boundingBox())!.y,
    );
    await expect(text).toHaveValue("第一行\n第二行\n第三行\n第四行\n第五行");
    await text.fill("");
  }
});

test("输入框和历史左右留白属于外部区域；固定时不收起", async ({ page }) => {
  await page.goto("/");
  // Dialogue deliberately keeps its input visible. Workbench has dismissible
  // input and history surfaces that own the outside-click contract below.
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "工作台", exact: true })
    .click();
  const input = await openInput(page);
  await input.fill("点击两侧留白也保留草稿");
  for (const side of ["left", "right"] as const) {
    const bounds = (await page.locator(".composer").boundingBox())!;
    const x = side === "left" ? bounds.x - 20 : bounds.x + bounds.width + 20;
    await page.mouse.click(x, bounds.y + bounds.height / 2);
    await expect(input).toHaveCount(0);
    await page.getByRole("button", { name: /向 Morphz 输入/ }).click();
    await expect(input).toBeFocused();
    await expect(input).toHaveValue("点击两侧留白也保留草稿");
  }
  await composerAction(page, "查看交流记录");
  const history = (await page.locator(".conversation").boundingBox())!;
  await page.mouse.click(history.x - 20, history.y + 10);
  await expect(input).toHaveCount(0);
  await page.getByRole("button", { name: /向 Morphz 输入/ }).click();
  await composerAction(page, "固定输入框");
  const fixed = (await page.locator(".composer").boundingBox())!;
  await page.mouse.click(fixed.x - 20, fixed.y + 20);
  await expect(input).toBeVisible();
  await expect(page.getByLabel("取消固定输入框")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
});
