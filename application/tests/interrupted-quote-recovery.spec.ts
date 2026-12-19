import { expect, type Locator } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { openInput } from "./interaction-helpers.js";
import {
  mockPlatformConversation,
  test,
} from "./platform-conversation-fixture.js";
import { disconnectedRuntime } from "../packages/core/src/conversation.js";
import { commandSchema } from "../packages/core/src/model.js";
import type { PlatformHistory } from "../apps/web/src/platform-client.js";

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "wait" });
});

async function selectText(locator: Locator, text: string) {
  await locator.scrollIntoViewIfNeeded();
  await locator.evaluate((element, target) => {
    const offset = element.textContent!.indexOf(target);
    if (offset < 0) throw new Error("Selection not found: " + target);
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    let count = 0,
      start = false,
      node: Node | null;
    while ((node = walker.nextNode())) {
      const end = count + node.textContent!.length;
      if (!start && offset < end) {
        range.setStart(node, offset - count);
        start = true;
      }
      if (start && offset + target.length <= end) {
        range.setEnd(node, offset + target.length - count);
        break;
      }
      count = end;
    }
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
  }, text);
}

test("引用被打断的回复（含实时纳秒与刷新后微秒精度）成功送达一次，并可双向跳回原文", async ({
  page,
}) => {
  const rootInputId = randomUUID();
  const attempt = "interrupted-attempt-1";
  const interruptedMessageId = `publication:${attempt}`;
  const streamMessageId = `stream:${attempt}`;
  const liveCreatedAt = "2026-10-15T00:00:01.123456789Z";
  const timelineCreatedAt = "2026-10-15T00:00:01.123456Z";
  let currentReplyCreatedAt = liveCreatedAt;
  const submitted: PlatformHistory["inputs"] = [];
  const sentIds: string[] = [];
  const interruptedText = "SYNTHETIC_INTERRUPTED_PREFIX 这是被打断前已公开的段落。";

  const source = await mockPlatformConversation(page, () => ({
    inputs: [rootInput, ...submitted],
    runtime: {
      ...disconnectedRuntime,
      configured: true,
      connected: true,
      messages: [
        {
          id: currentReplyCreatedAt === liveCreatedAt ? streamMessageId : interruptedMessageId,
          ...source.scope,
          inputId: rootInputId,
          artifactId: null,
          rootId: "root-turn-int",
          publicationKey: attempt,
          kind: "reply",
          interrupted: true,
          incomplete: true,
          createdAt: currentReplyCreatedAt,
          text: interruptedText,
        },
      ],
      deliveries: [
        {
          inputId: rootInputId,
          state: "cancelled",
          error: null,
          retryable: false,
        },
      ],
    },
  }));
  const rootInput = source.input(
    rootInputId,
    "SYNTHETIC_ROOT_QUESTION",
    "2026-10-15T00:00:00.000000Z",
  );

  await page.route("**/api/platform/messages", async (route) => {
    const { commandId, operation } = commandSchema.parse(
      route.request().postDataJSON(),
    );
    expect(operation.type).toBe("record-input");
    if (operation.type !== "record-input") throw new Error("unexpected op");
    sentIds.push(commandId);
    submitted.push({
      ...source.input(commandId, operation.body, "2026-10-15T00:00:05.000Z"),
      ...(operation.textQuotes ? { textQuotes: operation.textQuotes } : {}),
    });
    await route.fulfill({
      status: 202,
      json: { commandId, entityId: commandId },
    });
  });

  await page.goto("/");
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "对话", exact: true })
    .click();
  await openInput(page);

  const interruptedReply = page.locator(
    `[data-message-id="${streamMessageId}"]`,
  );
  await expect(interruptedReply).toBeVisible();
  await selectText(
    interruptedReply.locator("[data-quotable]"),
    "这是被打断前已公开的段落。",
  );
  await page.getByRole("button", { name: "加入对话", exact: true }).click();
  await page
    .getByLabel("引用 1 的评论（可选）")
    .fill("SYNTHETIC_COMMENT_ON_INTERRUPTED");
  await page.keyboard.press("Escape");
  await page
    .getByLabel("AI 输入内容")
    .fill("SYNTHETIC_FOLLOWUP_AFTER_INTERRUPTED");
  await page.getByRole("button", { name: "发送消息", exact: true }).click();

  await expect.poll(() => sentIds.length).toBe(1);
  const sent = page
    .locator(".human-message")
    .filter({ hasText: "SYNTHETIC_FOLLOWUP_AFTER_INTERRUPTED" });
  await expect(sent).toBeVisible();
  await expect(sent.locator(".text-quote-comment")).toContainText(
    "SYNTHETIC_COMMENT_ON_INTERRUPTED",
  );

  // Live jump back to original interrupted text
  await sent
    .getByRole("button", { name: "查看引用 1 的原文", exact: true })
    .click();
  await expect(interruptedReply).toBeInViewport();
  await expect
    .poll(() =>
      page.evaluate(() => ({
        text: window.getSelection()?.toString(),
        messageId:
          window
            .getSelection()
            ?.anchorNode?.parentElement?.closest<HTMLElement>(
              "[data-message-id]",
            )?.dataset.messageId,
      })),
    )
    .toEqual({
      text: "这是被打断前已公开的段落。",
      messageId: streamMessageId,
    });

  // The same message now has its durable publication ID and timeline time.
  currentReplyCreatedAt = timelineCreatedAt;
  await page.reload();
  await openInput(page);

  const reloadedSent = page
    .locator(".human-message")
    .filter({ hasText: "SYNTHETIC_FOLLOWUP_AFTER_INTERRUPTED" });
  await expect(reloadedSent).toBeVisible();
  await reloadedSent
    .getByRole("button", { name: "查看引用 1 的原文", exact: true })
    .click();
  await expect
    .poll(() =>
      page.evaluate(() => ({
        text: window.getSelection()?.toString(),
        messageId:
          window
            .getSelection()
            ?.anchorNode?.parentElement?.closest<HTMLElement>(
              "[data-message-id]",
            )?.dataset.messageId,
      })),
    )
    .toEqual({
      text: "这是被打断前已公开的段落。",
      messageId: interruptedMessageId,
    });
});

test("引用校验失败时保留评论并提供回到输入框修改的恢复操作", async ({
  page,
}) => {
  const rootInputId = randomUUID();
  const submitted: PlatformHistory["inputs"] = [];
  const sentRequests: Array<{ commandId: string; quoteCount: number }> = [];
  let rejectWithQuoteError = true;

  const source = await mockPlatformConversation(page, () => ({
    inputs: [rootInput, ...submitted],
    runtime: {
      ...disconnectedRuntime,
      configured: true,
      connected: true,
      messages: [
        {
          id: "publication:stale-quote",
          ...source.scope,
          inputId: rootInputId,
          artifactId: null,
          rootId: "root-turn-2",
          publicationKey: "stale-quote",
          kind: "reply",
          createdAt: "2026-10-15T00:00:01.000000Z",
          text: "SYNTHETIC_REPLY_TEXT_FOR_RECOVERY",
        },
      ],
      deliveries: [
        {
          inputId: rootInputId,
          state: "completed",
          error: null,
          retryable: false,
        },
      ],
    },
  }));
  const rootInput = source.input(
    rootInputId,
    "SYNTHETIC_BASE_MSG",
    "2026-10-15T00:00:00.000000Z",
  );

  await page.route("**/api/platform/messages", async (route) => {
    const { commandId, operation } = commandSchema.parse(
      route.request().postDataJSON(),
    );
    if (operation.type !== "record-input") throw new Error("unexpected op");
    const quoteCount = operation.textQuotes?.length ?? 0;
    sentRequests.push({ commandId, quoteCount });
    if (rejectWithQuoteError && quoteCount > 0) {
      return route.fulfill({
        status: 400,
        json: { message: "引用的原消息已不可用，请检查引用后重试。" },
      });
    }
    submitted.push({
      ...source.input(commandId, operation.body, "2026-10-15T00:00:06.000Z"),
      ...(operation.textQuotes ? { textQuotes: operation.textQuotes } : {}),
    });
    await route.fulfill({
      status: 202,
      json: { commandId, entityId: commandId },
    });
  });

  await page.goto("/");
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "对话", exact: true })
    .click();
  await openInput(page);

  const reply = page.locator('[data-message-id="publication:stale-quote"]');
  await selectText(reply.locator("[data-quotable]"), "SYNTHETIC_REPLY_TEXT_FOR_RECOVERY");
  await page.getByRole("button", { name: "加入对话", exact: true }).click();
  await page
    .getByLabel("引用 1 的评论（可选）")
    .fill("SYNTHETIC_PRESERVED_COMMENT");
  await page.keyboard.press("Escape");
  await page
    .getByLabel("AI 输入内容")
    .fill("SYNTHETIC_BODY_FOR_RECOVERY");
  await page.getByRole("button", { name: "发送消息", exact: true }).click();

  await expect.poll(() => sentRequests.length).toBe(1);
  const failedCard = page.locator(
    `.human-message[data-input-id="${sentRequests[0]!.commandId}"]`,
  );
  await expect(failedCard).toHaveAttribute("data-submission-state", "failed");
  await expect(failedCard.locator(".local-submission-error")).toContainText(
    "引用的原消息已不可用，请检查引用后重试。",
  );
  await expect(failedCard.locator(".text-quote-comment")).toContainText(
    "SYNTHETIC_PRESERVED_COMMENT",
  );

  // Restore failed message back to composer for editing
  await failedCard
    .getByRole("button", { name: "回到输入框修改", exact: true })
    .click();
  await expect(failedCard).toHaveCount(0);
  const input = page.getByLabel("AI 输入内容");
  await expect(input).toHaveValue("SYNTHETIC_BODY_FOR_RECOVERY");
  await expect(input).toBeFocused();
  const quoteGroup = page.getByRole("group", { name: "选文与评论", exact: true });
  await expect(quoteGroup).toBeVisible();
  const editQuoteBtn = quoteGroup.getByRole("button", {
    name: "编辑引用 1 的评论",
    exact: true,
  });
  await expect(editQuoteBtn).toContainText("SYNTHETIC_PRESERVED_COMMENT");
  await editQuoteBtn.click();
  await expect(
    page.getByLabel("引用 1 的评论（可选）"),
  ).toHaveValue("SYNTHETIC_PRESERVED_COMMENT");
  await page.keyboard.press("Escape");

  // Remove the invalid quote and resend cleanly
  await page.getByRole("button", { name: "移除引用 1", exact: true }).click();
  rejectWithQuoteError = false;
  await page.getByRole("button", { name: "发送消息", exact: true }).click();

  await expect.poll(() => sentRequests.length).toBe(2);
  expect(sentRequests[1]!.quoteCount).toBe(0);
  const deliveredCard = page.locator(
    `.human-message[data-input-id="${sentRequests[1]!.commandId}"]`,
  );
  await expect(deliveredCard).toBeVisible();
  await expect(deliveredCard).not.toHaveAttribute("data-submission-state", "failed");
});
