import { expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { disconnectedRuntime } from "../packages/core/src/conversation.js";
import {
  mockPlatformConversation,
  test,
} from "./platform-conversation-fixture.js";

async function longReplyFixture(page: import("@playwright/test").Page) {
  const inputId = randomUUID();
  const createdAt = "2026-09-30T00:00:00.000Z";
  const paragraphs = Array.from({ length: 45 }, (_, index) => {
    const num = index + 1;
    if (num === 1) return "### 第一段：保存为文档长消息测试标题";
    if (num === 45) return "这是长消息的最后一段边界内容：END_MARKER_45。";
    return `第 ${num} 段正文内容：用于确保整条回复高度远超两屏，从而验证操作提示出现时不会把正文位置往上拉。`;
  });

  const runtime = {
    ...disconnectedRuntime,
    configured: true,
    connected: true,
    messages: [] as Array<{
      id: string;
      projectId: string;
      conversationId: string;
      inputId: string;
      artifactId: null;
      rootId: null;
      kind: "reply";
      createdAt: string;
      text: string;
    }>,
    deliveries: [
      { inputId, state: "completed" as const, error: null, retryable: false },
    ],
  };

  const source = await mockPlatformConversation(page, () => ({
    inputs: [
      source.input(
        inputId,
        "请给出完整的长篇分析总结，方便我保存为文档。",
        createdAt,
      ),
    ],
    runtime,
  }));

  runtime.messages = [
    {
      id: "publication:long-notice-fixture",
      ...source.scope,
      inputId,
      artifactId: null,
      rootId: null,
      kind: "reply",
      createdAt: "2026-09-30T00:00:00.001Z",
      text: paragraphs.join("\n\n"),
    },
  ];

  await page.goto("/");
  await page.emulateMedia({ colorScheme: "dark" });
  const appearanceTrigger = page.getByRole("button", {
    name: "外观设置",
    exact: true,
  });
  await expect(appearanceTrigger).toBeVisible();
  await appearanceTrigger.click();
  const appearanceMenu = page.getByRole("group", {
    name: "外观设置面板",
    exact: true,
  });
  await appearanceMenu.getByRole("button", { name: "暗色", exact: true }).click();
  await appearanceMenu.getByRole("button", { name: "蝴蝶", exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(page.locator(".app")).toHaveAttribute("data-appearance", "dark");
  await expect(page.locator(".app")).toHaveAttribute(
    "data-ambient-backdrop",
    "butterfly",
  );

  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "对话", exact: true })
    .click();

  const reply = page.locator(
    '[data-message-id="publication:long-notice-fixture"]',
  );
  await expect(reply).toBeVisible();

  const conversation = page.locator(".exchange-panel > .conversation");
  await expect(conversation).toBeVisible();

  const tailMarker = reply.getByText("END_MARKER_45");
  await tailMarker.scrollIntoViewIfNeeded();
  await conversation.evaluate((el) => {
    el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight - 40);
  });

  await expect
    .poll(() => conversation.evaluate((el) => el.scrollTop))
    .toBeGreaterThan(200);

  return { reply, conversation, tailMarker };
}

function parseAlpha(backgroundColor: string): number {
  const rgba = backgroundColor.match(
    /rgba?\([^,]+,[^,]+,[^,]+(?:,\s*([\d.]+))?\)/i,
  );
  if (rgba) return rgba[1] === undefined ? 1 : Number(rgba[1]);
  const slash = backgroundColor.match(/\/\s*([\d.]+)%?\s*\)/);
  if (slash) {
    const raw = Number(slash[1]);
    return backgroundColor.includes("%") ? raw / 100 : raw;
  }
  return 1;
}

test("保存为文档弹出高对比浮层 Toast：不挤压不拉动长消息，悬停暂停并自动消失", async ({
  page,
}, info) => {
  await page.route("**/api/platform/documents", async (route) => {
    await route.fulfill({
      status: 201,
      json: { contentId: randomUUID(), revision: 1 },
    });
  });

  const { reply, conversation, tailMarker } = await longReplyFixture(page);

  const saveBtn = reply.getByRole("button", { name: "保存为文档", exact: true });
  await reply.hover();
  await saveBtn.scrollIntoViewIfNeeded();
  await expect(saveBtn).toBeVisible();

  const before = await conversation.evaluate((el) => ({
    scrollTop: el.scrollTop,
    scrollHeight: el.scrollHeight,
  }));
  const beforeTailTop = (await tailMarker.boundingBox())!.y;

  await saveBtn.click();

  const toast = page.locator(".workspace-toast");
  await expect(toast).toBeVisible();
  await expect(toast).toContainText("已保存为文档：");
  await expect(conversation.locator(".workspace-notice")).toHaveCount(0);

  const after = await conversation.evaluate((el) => ({
    scrollTop: el.scrollTop,
    scrollHeight: el.scrollHeight,
  }));
  const afterTailTop = (await tailMarker.boundingBox())!.y;

  expect(after.scrollHeight).toBe(before.scrollHeight);
  expect(Math.abs(after.scrollTop - before.scrollTop)).toBeLessThanOrEqual(1);
  expect(Math.abs(afterTailTop - beforeTailTop)).toBeLessThanOrEqual(1);

  const toastBox = (await toast.boundingBox())!;
  expect(toastBox.height).toBeLessThanOrEqual(48);

  const toastBg = await toast.evaluate(
    (el) => getComputedStyle(el).backgroundColor,
  );
  expect(parseAlpha(toastBg)).toBeGreaterThanOrEqual(0.9);

  await page.screenshot({
    path: info.outputPath("save-doc-toast-dark-butterfly.png"),
  });

  // 悬停期间不消失
  await toast.hover();
  await expect(toast).toHaveAttribute("data-paused", "true");
  await page.waitForTimeout(1000);
  await expect(toast).toBeVisible();

  // 移开鼠标后在 5s 内自动消失
  await page.mouse.move(10, 10);
  await expect(toast).toHaveCount(0, { timeout: 5500 });
});

test("保存为文档失败时显示高不透明度持久提示，补偿滚动且需手动关闭", async ({
  page,
}) => {
  await page.route("**/api/platform/documents", async (route) => {
    await route.fulfill({
      status: 500,
      json: { message: "TEST 保存为文档失败，请稍后重试。" },
    });
  });

  const { reply, conversation, tailMarker } = await longReplyFixture(page);
  const saveBtn = reply.getByRole("button", { name: "保存为文档", exact: true });
  await reply.hover();
  await saveBtn.scrollIntoViewIfNeeded();
  await expect(saveBtn).toBeVisible();
  const beforeTailTop = (await tailMarker.boundingBox())!.y;

  await saveBtn.click();

  const notice = page.locator(".workspace-notice");
  await expect(notice).toBeVisible();
  await expect(notice).toContainText("TEST 保存为文档失败");

  const noticeBg = await notice.evaluate(
    (el) => getComputedStyle(el).backgroundColor,
  );
  expect(parseAlpha(noticeBg)).toBeGreaterThanOrEqual(0.9);

  const afterTailTop = (await tailMarker.boundingBox())!.y;
  expect(Math.abs(afterTailTop - beforeTailTop)).toBeLessThanOrEqual(2);

  await page.waitForTimeout(4000);
  await expect(notice).toBeVisible();

  await notice.getByRole("button", { name: "关闭提示", exact: true }).click();
  await expect(notice).toHaveCount(0);
  await expect
    .poll(async () => Math.abs((await tailMarker.boundingBox())!.y - beforeTailTop))
    .toBeLessThanOrEqual(2);
  await expect
    .poll(() => conversation.evaluate((el) => el.scrollTop))
    .toBeGreaterThan(200);
});
