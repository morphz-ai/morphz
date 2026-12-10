import { randomUUID } from "node:crypto";
import { expect, type Page } from "@playwright/test";
import type { PlatformHistory } from "../apps/web/src/platform-client.js";
import { disconnectedRuntime } from "../packages/core/src/conversation.js";
import {
  mockPlatformConversation,
  test,
} from "./platform-conversation-fixture.js";
import { navigateWorkspace, openInput } from "./interaction-helpers.js";

const quoteText =
  "这种固定消息提醒可以不经过模型求值。".repeat(10) +
  "\n\n第二段保持完整：https://example.invalid/" +
  "long-path-".repeat(40) +
  "\n末尾验证：引用内容没有被截断。";
const comment = "就算需要求值，也不一定需要创建一个目标。";

async function prepare(page: Page, body = "", text = quoteText) {
  const inputs: PlatformHistory["inputs"] = [];
  const fixture = await mockPlatformConversation(page, () => ({
    inputs,
    runtime: {
      ...disconnectedRuntime,
      configured: true,
      connected: true,
      messages: [],
      deliveries: inputs.map((input) => ({
        inputId: input.id,
        state: "completed" as const,
        error: null,
        retryable: false,
      })),
    },
  }));
  const source = fixture.input(
    "quote-preview-source",
    text,
    "2026-10-02T13:49:00.000Z",
  );
  const sent = fixture.input(
    "quote-preview-sent",
    body,
    "2026-10-02T13:49:01.000Z",
  );
  sent.textQuotes = [
    {
      id: randomUUID(),
      text,
      comment,
      source: {
        kind: "message",
        ...fixture.scope,
        title: "Morphz",
        messageId: source.id,
        inputId: source.id,
        createdAt: source.createdAt,
      },
      anchor: { start: 0, end: text.length, prefix: "", suffix: "" },
    },
  ];
  inputs.push(source, sent);
  await page.goto("/");
  await navigateWorkspace(page, "对话");
  await openInput(page);
  const message = page.locator(
    '.human-message[data-input-id="quote-preview-sent"]',
  );
  const quote = message.getByRole("button", {
    name: "查看引用 1 的原文",
    exact: true,
  });
  const preview = message.getByRole("region", { name: "引用 1 全文" });
  await expect(quote).toBeVisible();
  await page.mouse.move(0, 0);
  return { message, quote, preview, fixture, sent };
}

test("长多段引用默认一行ellipsis，全文与评论未截断，引用-only无多余尾距", async ({
  page,
}, testInfo) => {
  const { message, quote } = await prepare(page);
  const line = quote.locator("span > span");
  await expect(line).toHaveText(quoteText);
  await expect(quote.locator("small")).toHaveCount(0);
  await expect(quote).toHaveAttribute("title", "查看原文 · Morphz");
  await expect(message.locator(".text-quote-comment")).toHaveText(comment);
  expect(
    await line.evaluate((e) => ({
      whiteSpace: getComputedStyle(e).whiteSpace,
      ellipsis: getComputedStyle(e).textOverflow,
      height: e.getBoundingClientRect().height,
      lineHeight: Number.parseFloat(getComputedStyle(e).lineHeight),
      overflowing: e.scrollWidth > e.clientWidth,
    })),
  ).toMatchObject({
    whiteSpace: "nowrap",
    ellipsis: "ellipsis",
    overflowing: true,
  });
  const metrics = await message.evaluate((e) => {
    const comment = e.querySelector(".text-quote-comment")!;
    const line = e.querySelector(".sent-text-quote > span > span")!;
    const style = getComputedStyle(e);
    return {
      bottomGap:
        e.getBoundingClientRect().bottom -
        comment.getBoundingClientRect().bottom,
      inset:
        parseFloat(style.paddingBottom) + parseFloat(style.borderBottomWidth),
      lines:
        line.getBoundingClientRect().height /
        Number.parseFloat(getComputedStyle(line).lineHeight),
      horizontalOverflow: e.scrollWidth > e.clientWidth,
      emptyParagraphs: [...e.querySelectorAll("p")].filter(
        (p) => !p.textContent?.trim(),
      ).length,
    };
  });
  expect(metrics.lines).toBeCloseTo(1, 1);
  expect(metrics.bottomGap).toBeCloseTo(metrics.inset, 1);
  expect(metrics.horizontalOverflow).toBe(false);
  expect(metrics.emptyParagraphs).toBe(0);
  // One line of source text plus the existing padding, not a hidden author row.
  expect((await quote.boundingBox())!.height).toBeLessThanOrEqual(34);
  await page.screenshot({
    path: testInfo.outputPath("quote-preview-default.png"),
  });
});

test("有实际正文时引用后保留8px间距，而不是移除所有内容间隔", async ({
  page,
}) => {
  const { message } = await prepare(page, "这里有实际正文。");
  expect(
    await message.evaluate(
      (e) =>
        e.querySelector(":scope > p")!.getBoundingClientRect().top -
        e.querySelector(".text-quote-comment")!.getBoundingClientRect().bottom,
    ),
  ).toBeCloseTo(8, 1);
});

test("悬停全文可跨间隙阅读，不改变气泡高度；Escape关闭后主按钮仍跳原文", async ({
  page,
}, testInfo) => {
  const { message, quote, preview } = await prepare(page);
  const height = (await message.boundingBox())!.height;
  await quote.hover();
  await expect(preview).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath("quote-preview-full.png"),
  });
  await expect(preview.locator(".sent-text-quote-preview-text")).toHaveText(
    quoteText,
  );
  await preview.hover();
  await page.waitForTimeout(220);
  await expect(preview).toBeVisible();
  expect((await message.boundingBox())!.height).toBeCloseTo(height, 1);
  await page.keyboard.press("Escape");
  await expect(preview).not.toBeVisible();
  await expect(quote).toBeFocused();
  await quote.click();
  await expect(
    page.locator('[data-input-id="quote-preview-source"]'),
  ).toHaveAttribute("data-quote-revealed", "true");
});

test("键盘focus显示全文，Tab可进入滚动面板，Escape关闭不跳原文", async ({
  page,
}) => {
  const { quote, preview } = await prepare(page);
  await quote.focus();
  await expect(preview).toBeVisible();
  await quote.hover();
  await page.mouse.move(0, 0);
  await page.waitForTimeout(220);
  await expect(preview).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(preview).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(preview).not.toBeVisible();
  await expect(quote).toBeFocused();
});

test("窄窗200%缩放与reduced-motion下长全文仍在视口内且可滚动", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 700 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  const { message, quote, preview } = await prepare(
    page,
    "",
    "完整长引用。".repeat(4000),
  );
  await page.locator(".app").evaluate((e) => {
    (e as HTMLElement).style.zoom = "2";
  });
  await quote.scrollIntoViewIfNeeded();
  await quote.focus();
  await expect(preview).toBeVisible();
  const box = (await preview.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(390);
  expect(box.y + box.height).toBeLessThanOrEqual(700);
  expect(await preview.evaluate((e) => e.scrollHeight > e.clientHeight)).toBe(
    true,
  );
  expect(await message.evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(
    true,
  );
  await preview.focus();
  await page.keyboard.press("End");
  await expect
    .poll(() => preview.evaluate((e) => e.scrollTop))
    .toBeGreaterThan(0);
  await page.screenshot({
    path: testInfo.outputPath("quote-preview-narrow-200.png"),
  });
});

test("引用全文浮层同样避开左右侧栏，调整布局与200%缩放后仍可读", async ({
  page,
}, info) => {
  const { quote, preview } = await prepare(page);
  await page.getByRole("button", { name: "显示右侧栏", exact: true }).click();
  await quote.focus();
  for (const [width, height, zoom] of [
    [1440, 960, 1],
    [1024, 768, 1],
    [760, 540, 1],
    [1440, 960, 2],
  ]) {
    await page.setViewportSize({ width: width!, height: height! });
    await page.locator(".app").evaluate((node, scale) => {
      (node as HTMLElement).style.zoom = String(scale);
      (node as HTMLElement).style.height = `calc(100dvh / ${scale})`;
    }, zoom!);
    await expect(preview).toBeVisible();
    await expect
      .poll(() =>
        preview.evaluate((element) => {
          const box = element.getBoundingClientRect();
          const work = document
            .querySelector(".primary-panel")!
            .getBoundingClientRect();
          const inspector = document
            .querySelector(".workspace-inspector")!
            .getBoundingClientRect();
          return (
            box.left >= Math.max(0, work.left) - 0.5 &&
            box.right <=
              Math.min(innerWidth, work.right, inspector.left) + 0.5 &&
            box.top >= Math.max(0, work.top) - 0.5 &&
            box.bottom <= Math.min(innerHeight, work.bottom) + 0.5 &&
            element.scrollWidth <= element.clientWidth
          );
        }),
      )
      .toBe(true);
    await expect(preview.locator(".sent-text-quote-preview-text")).toHaveText(
      quoteText,
    );
  }
  await page.screenshot({
    path: info.outputPath("quote-preview-content-boundary-200.png"),
  });
});

test.describe("触控引用全文", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 700 } });
  test("全文按钮不触发原文跳转，点击外部关闭", async ({ page }) => {
    const { message, preview } = await prepare(page);
    const full = message.getByRole("button", {
      name: "阅读引用 1 的全文",
      exact: true,
    });
    await expect(full).toBeVisible();
    await full.tap();
    await expect(preview).toBeVisible();
    await page.waitForTimeout(220);
    await expect(preview).toBeVisible();
    await expect(full).toHaveAttribute("aria-expanded", "true");
    await expect(
      page.locator('[data-input-id="quote-preview-source"]'),
    ).not.toHaveAttribute("data-quote-revealed", "true");
    const drawer = page.getByRole("button", {
      name: "打开导航菜单",
      exact: true,
    });
    await drawer.tap();
    await expect(preview).not.toBeVisible();
    await expect(
      page.getByRole("navigation", { name: "主导航", exact: true }),
    ).toBeVisible();
  });
});
