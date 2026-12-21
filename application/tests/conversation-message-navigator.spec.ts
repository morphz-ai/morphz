import { expect } from "@playwright/test";
import { disconnectedRuntime } from "../packages/core/src/conversation.js";
import type { PlatformHistory } from "../apps/web/src/platform-client.js";
import {
  mockPlatformConversation,
  test,
} from "./platform-conversation-fixture.js";

const SCREENSHOT_DIR =
  "/Users/shafreeck/.gemini/antigravity/brain/4f420df9-3f7c-4819-bafd-9791c980bba6/screenshots";

const historyRoute =
  /\/api\/platform\/projects\/[^/]+\/conversations\/[^/]+\/history(?:\?.*)?$/;

test("右侧消息导览轨：横杠刻度、左侧毛玻璃预览卡、多线程交错双向联动及明暗主题截图", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  const inputs: PlatformHistory["inputs"] = [];
  const runtime = {
    ...disconnectedRuntime,
    configured: true,
    connected: true,
    messages: [] as PlatformHistory["runtime"]["messages"],
  };
  const presentation = await mockPlatformConversation(page, () => ({
    inputs,
    runtime,
  }));

  const baseTime = Date.parse("2026-12-21T01:00:00.000Z");
  const at = (secs: number) => new Date(baseTime + secs * 1000).toISOString();

  // Turn 1 (A): long-running thread whose reply arrives much later (after Turn 7)
  inputs.push(
    presentation.input(
      "in_a",
      "帮我重构权限校验链路，并核对微信与桌面端身份是否一致",
      at(0),
    ),
  );

  // Turns 2..7: adjacent quick turns pushing A far above the latest messages
  const topics = [
    ["in_b", "查一下最近一次构建耗时", "构建总耗时 1.69 秒，无类型错误或打包告警。"],
    ["in_c", "确认下桌面端当前运行的 PID", "主进程与本地服务运行正常，通信端口已就绪。"],
    ["in_d", "检查一下左侧栏拖拽排序的视觉规范", "拖拽浮层、占位线与圆角已统一为桌面端规范。"],
    ["in_e", "帮我梳理下浏览器扩展上架清单", "清单、图标、隐私说明与测试账号均已准备完毕。"],
    ["in_f", "共享应用默认启用了吗", "已随构建打包并自动预置到本机应用管理中。"],
    ["in_g", "看看目前 CSS 分层是否符合约束", "10 个入口样式均包裹在组件层内，无新增文件。"],
  ] as const;

  let t = 60;
  for (const [id, prompt, answer] of topics) {
    inputs.push(presentation.input(id, prompt, at(t)));
    runtime.messages.push({
      id: `rep_${id}`,
      ...presentation.scope,
      inputId: id,
      artifactId: null,
      kind: "reply",
      text: `${answer}\n\n这里补充一段细节说明，确保对话具有真实的阅读高度与滚动空间，方便验证消息导览轨的定位与视口对齐行为。`,
      createdAt: at(t + 15),
    });
    t += 60;
  }

  // Late interleaved reply for Thread A arriving after Turn 7!
  runtime.messages.push({
    id: "rep_a_late",
    ...presentation.scope,
    inputId: "in_a",
    inputPreview: "帮我重构权限校验链路，并核对微信与桌面端身份是否一致",
    artifactId: null,
    kind: "reply",
    text: "权限校验链路重构已完成：微信与桌面端现在共用同一主体标识与租户策略，已剔除所有按会话隔离的冗余判断，并通过全部回归测试。\n\n如果你还需要我补一份改动清单，可以直接在这里继续吩咐。",
    createdAt: at(t + 10),
  });
  t += 60;

  // Turns 8..9 at bottom
  for (const [id, prompt, answer] of [
    ["in_h", "那我们下一步先做哪一项？", "建议先完成消息导览体验，再集中做一次线上发布。"],
    ["in_i", "好的，你继续盯着进度", "好的，我会随时同步各线程进展。"],
  ] as const) {
    inputs.push(presentation.input(id, prompt, at(t)));
    runtime.messages.push({
      id: `rep_${id}`,
      ...presentation.scope,
      inputId: id,
      artifactId: null,
      kind: "reply",
      text: `${answer}\n\n当前对话已接近底部，上方还留有第 1 轮交错完成的回复。`,
      createdAt: at(t + 12),
    });
    t += 60;
  }

  await page.route(historyRoute, (route) =>
    route.fulfill({ json: { inputs, runtime, nextCursor: null } }),
  );

  await page.goto("/", { waitUntil: "domcontentloaded" });
  await expect(page.locator('[data-message-id="in_a"]')).toBeVisible({ timeout: 20_000 });

  // Wait for navigator rail on the right edge
  const nav = page.getByRole("navigation", { name: "消息导览" });
  await expect(nav).toBeVisible({ timeout: 20_000 });

  const messagesLog = page.getByRole("log", { name: "对话消息" });
  const navBox = await nav.boundingBox();
  const msgBox = await messagesLog.boundingBox();
  expect(navBox).not.toBeNull();
  expect(msgBox).not.toBeNull();
  // Verify the rail sits on the RIGHT edge of the exchange surface (right of the centered message column).
  expect(navBox!.x).toBeGreaterThanOrEqual(msgBox!.x + msgBox!.width - 12);
  expect(navBox!.x + navBox!.width).toBeLessThanOrEqual(1280);

  // Verify horizontal dash geometry (width > height)
  const firstTick = nav.locator('[data-nav-anchor-id="in_a"]');
  const delayedTick = nav.locator('[data-nav-anchor-id="rep_a_late"]');
  await expect(firstTick).toBeVisible();
  await expect(delayedTick).toBeVisible();
  await expect(delayedTick).toHaveAttribute("data-kind", "delayed-reply");

  const barBox = await firstTick.locator(".conversation-nav-bar").boundingBox();
  expect(barBox).not.toBeNull();
  expect(barBox!.width).toBeGreaterThan(barBox!.height);

  // Hover Thread A prompt tick -> preview card appears to the LEFT, delayed tick lights up linked!
  await firstTick.hover();
  const preview = nav.locator(".conversation-nav-preview");
  await expect(preview).toBeVisible();
  await expect(preview).toContainText("帮我重构权限校验链路");
  await expect(preview).toContainText("权限校验链路重构已完成");
  await expect(delayedTick).toHaveAttribute("data-linked", "true");

  const previewBox = await preview.boundingBox();
  expect(previewBox).not.toBeNull();
  expect(previewBox!.x + previewBox!.width).toBeLessThanOrEqual(navBox!.x + 4);

  // Capture Light mode screenshot showing right-edge dash rail, linked delayed tick & glass preview card
  await page.screenshot({
    path: `${SCREENSHOT_DIR}/conversation-nav-light.png`,
    animations: "disabled",
  });

  // Click "直达回复" inside preview card -> scrolls to rep_a_late and reveals it
  await preview.getByRole("button", { name: "直达回复" }).click();
  const lateReplyArticle = page.locator('[data-message-id="rep_a_late"]');
  await expect(lateReplyArticle).toBeInViewport({ timeout: 5_000 });
  await expect(lateReplyArticle).toHaveAttribute("data-quote-revealed", "true");

  // Click prompt A tick -> scrolls back up to A; verify symmetric "回复在下方" link inside bubble A
  await firstTick.click();
  const promptAArticle = page.locator('[data-message-id="in_a"]');
  await expect(promptAArticle).toBeInViewport({ timeout: 5_000 });
  const delayedLinkInBubble = promptAArticle.getByRole("button", {
    name: "跳转到下方对应的智能体回复",
  });
  await expect(delayedLinkInBubble).toBeVisible();

  // Clicking the symmetric link jumps right back down to the delayed reply
  await delayedLinkInBubble.click();
  await expect(lateReplyArticle).toBeInViewport({ timeout: 5_000 });

  // Hover delayed reply tick -> prompt A tick lights up linked, preview shows "查看原消息"
  await delayedTick.hover();
  await expect(preview).toBeVisible();
  await expect(preview).toContainText("回复");
  await expect(firstTick).toHaveAttribute("data-linked", "true");
  await expect(preview.getByRole("button", { name: "查看原消息" })).toBeVisible();

  // Switch to dark mode via 外观设置 and capture Dark mode screenshot
  await page.getByRole("button", { name: "外观设置", exact: true }).click();
  const darkOption = page.getByRole("button", { name: /深色|暗色/ }).first();
  await expect(darkOption).toBeVisible({ timeout: 10_000 });
  await darkOption.click();
  await page.keyboard.press("Escape");

  await delayedTick.hover();
  await expect(preview).toBeVisible();
  await page.screenshot({
    path: `${SCREENSHOT_DIR}/conversation-nav-dark.png`,
    animations: "disabled",
  });
});
