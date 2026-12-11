import { expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import {
  openInput,
  composerAction,
  openComposerMedia,
} from "./interaction-helpers.js";
import { openLibrary } from "./application-helpers.js";
import {
  test,
  mockPlatformConversation,
} from "./platform-conversation-fixture.js";
import { disconnectedRuntime } from "../packages/core/src/conversation.js";

test("记录与输入同属交流面板且各有独立边界，空态紧凑，切换不丢草稿", async ({
  page,
}) => {
  const fixture = await mockPlatformConversation(page, () => ({
    inputs: [],
    runtime: disconnectedRuntime,
  }));
  const title = `TEST 连续交流 ${randomUUID()}`;
  await fixture.client.createDocument({
    commandId: randomUUID(),
    objectId: randomUUID(),
    projectId: fixture.spaces.deskId,
    title,
    markdown: "## 保留工作现场\n\n这是未发送输入的布局验收。",
  });
  await page.goto("/");
  await openLibrary(page);
  await page
    .locator(".artifact-card")
    .filter({ has: page.getByRole("heading", { name: title, exact: true }) })
    .click();
  await expect(page.locator(".object-paper")).toBeVisible();
  await expect(
    page
      .locator(".object-paper")
      .getByRole("heading", { name: title, exact: true }),
  ).toBeVisible();
  const input = await openInput(page);
  await input.fill("TEST 面板草稿，不发送");
  await composerAction(page, "查看交流记录");
  const panel = page.locator(".exchange-panel");
  const history = page.locator(".conversation");
  const composer = page.locator(".composer");
  const controls = page.getByRole("group", {
    name: "交流面板操作",
    exact: true,
  });
  const media = page.locator(".composer-action-bar");
  const canvas = page.locator(".primary-panel > main");
  const canvasBounds = await canvas.boundingBox();
  await expect(panel).toHaveCount(1);
  await expect(page.locator(".exchange-surface")).toHaveCSS(
    "position",
    "absolute",
  );
  await expect(panel.locator(":scope > .conversation")).toHaveCount(1);
  await expect(
    panel.locator(":scope > .composer-dock > .composer"),
  ).toHaveCount(1);
  // No alternative history exists in this explicit empty-history fixture.
  await expect(
    panel.getByRole("group", { name: "交流范围", exact: true }),
  ).toHaveCount(0);
  await expect(panel.locator(".exchange-panel-header")).toBeHidden();
  // One empty-state line, upper-right control clearance and the floating Dock;
  // these belong to reading, never an input-only toolbar/header row.
  const readingBorders = await history.evaluate((element) => {
    const style = getComputedStyle(element);
    return (
      parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth)
    );
  });
  expect((await history.boundingBox())!.height).toBeLessThanOrEqual(
    85 +
      (await page.locator(".application-dock-slot").boundingBox())!.height +
      readingBorders,
  );
  const h = (await history.boundingBox())!;
  const c = (await composer.boundingBox())!;
  const tools = (await controls.boundingBox())!;
  // The reading scope and its actions must share the reading card's interior,
  // not float over the unchanged document behind it.
  for (const row of [tools]) {
    expect(row.y).toBeGreaterThanOrEqual(h.y + 1);
    expect(row.y + row.height).toBeLessThanOrEqual(h.y + h.height - 1);
    expect(row.x).toBeGreaterThanOrEqual(h.x + 1);
    expect(row.x + row.width).toBeLessThanOrEqual(h.x + h.width - 1);
  }
  expect(c.y - h.y - h.height).toBeCloseTo(8, 0);
  expect(Math.abs(h.x - c.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(h.width - c.width)).toBeLessThanOrEqual(2);
  await expect(history).toHaveCSS("border-top-width", "1px");
  await expect(history).toHaveCSS("border-radius", "16px");
  await expect(history).not.toHaveCSS("box-shadow", "none");
  for (const name of [
    "收起交流记录",
    "展开完整记录",
    "固定输入框",
    "收起 AI 输入框",
  ])
    await expect(
      controls.getByRole("button", { name, exact: true }),
    ).toBeVisible();
  await expect(media.locator(".composer-scope-label")).toBeVisible();
  for (const name of ["新建或添加", "执行设置", "语音输入"])
    await expect(
      media.getByRole("button", { name, exact: true }),
    ).toBeVisible();
  await expect(
    media.getByRole("button", { name: "固定输入框", exact: true }),
  ).toHaveCount(0);
  const row = (await media.boundingBox())!;
  expect(row.y).toBeGreaterThanOrEqual(c.y);
  expect(row.y + row.height).toBeLessThanOrEqual(c.y + c.height);
  const adding = await openComposerMedia(page);
  for (const name of ["上传到会话", "截图输入"])
    await expect(
      adding.getByRole("button", { name, exact: true }),
    ).toBeVisible();
  await page.keyboard.press("Escape");
  await page.screenshot({ path: "test-results/exchange-panel-empty.png" });
  await input.evaluate((el) => (el.dataset.mountCheck = "preserved"));
  await composerAction(page, "固定输入框");
  await expect(page.locator(".exchange-surface")).toHaveCSS(
    "position",
    "absolute",
  );
  expect(await canvas.boundingBox()).toEqual(canvasBounds);
  await composerAction(page, "收起交流记录");
  await expect(history).toHaveCount(0);
  await expect(page.locator(".exchange-panel-header")).toHaveCount(0);
  await expect(page.locator(".exchange-resizer")).toHaveCount(0);
  await expect(
    controls.getByRole("button", { name: "展开完整记录", exact: true }),
  ).toBeVisible();
  await composerAction(page, "展开完整记录");
  await expect(history).toBeVisible();
  await expect(page.locator(".primary-panel")).toHaveAttribute(
    "data-interaction",
    "history",
  );
  await composerAction(page, "返回工作内容");
  await expect(input).toHaveAttribute("data-mount-check", "preserved");
  await expect(input).toHaveValue("TEST 面板草稿，不发送");
  await composerAction(page, "收起 AI 输入框");
  await expect(input).toHaveCount(0);
  await openInput(page);
  await expect(input).toHaveValue("TEST 面板草稿，不发送");
  await page.reload();
  await openInput(page);
  await expect(input).toHaveValue("TEST 面板草稿，不发送");
});

test("工作页面板键盘与外部点击边界正确，窄窗和空记录不挤出输入", async ({
  page,
}) => {
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "工作台", exact: true })
    .click();
  // Workbench restores its last app. This case exercises the unassociated
  // launcher, not whichever Script/Reader a preceding test left open.
  await page.getByRole("button", { name: "应用启动台", exact: true }).click();
  await expect(page.getByRole("region", { name: "应用", exact: true })).toBeVisible();
  const input = await openInput(page);
  await input.fill("TEST 键盘与窄窗，不发送");
  const controls = page.getByRole("group", {
    name: "交流面板操作",
    exact: true,
  });
  await controls
    .getByRole("button", { name: "固定输入框", exact: true })
    .focus();
  await page.keyboard.press("Enter");
  await expect(input).toBeVisible();
  for (const width of [1440, 760, 390, 320]) {
    await page.setViewportSize({ width, height: 540 });
    await expect(page.locator(".exchange-panel")).toHaveCSS(
      "position",
      "relative",
    );
    for (const name of ["新建或添加", "执行设置", "语音输入", "收起 AI 输入框"])
      await expect(
        page.getByRole("button", { name, exact: true }),
      ).toBeInViewport();
    const pin = controls.getByRole("button", {
      name: "取消固定输入框",
      exact: true,
    });
    if (await pin.isVisible()) await expect(pin).toBeInViewport();
    else {
      await controls
        .getByRole("button", { name: "更多交流选项", exact: true })
        .click();
      await expect(
        page
          .getByRole("group", { name: "交流选项", exact: true })
          .getByRole("button", { name: "取消固定输入框", exact: true }),
      ).toBeInViewport();
      await page.keyboard.press("Escape");
    }
    await expect(page.locator(".composer-scope-label")).toHaveCount(0);
    await expect(page.locator(".send")).toBeInViewport();
    const adding = await openComposerMedia(page);
    for (const name of ["上传到会话", "截图输入"])
      await expect(
        adding.getByRole("button", { name, exact: true }),
      ).toBeInViewport();
    await page.keyboard.press("Escape");
    const overflow = await page
      .locator(".exchange-panel")
      .evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(overflow).toBeLessThanOrEqual(2);
    expect((await input.boundingBox())!.height).toBeGreaterThanOrEqual(60);
    await expect(input).toHaveValue("TEST 键盘与窄窗，不发送");
    await page.screenshot({ path: `test-results/exchange-panel-${width}.png` });
  }
  await page.setViewportSize({ width: 1440, height: 960 });
  await composerAction(page, "取消固定输入框");
  await controls
    .getByRole("button", { name: "展开完整记录", exact: true })
    .focus();
  await expect(input).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(page.locator(".primary-panel")).toHaveAttribute(
    "data-interaction",
    "history",
  );
  await composerAction(page, "返回工作内容");
  const p = (await page.locator(".exchange-panel").boundingBox())!;
  await page.mouse.click(p.x - 8, p.y + p.height - 20);
  await expect(input).toHaveCount(0);
  await openInput(page);
  await expect(input).toHaveValue("TEST 键盘与窄窗，不发送");
});
