import { expect } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { disconnectedRuntime } from "../packages/core/src/conversation.js";
import type { PlatformHistory } from "../apps/web/src/platform-client.js";
import {
  mockPlatformConversation,
  test,
} from "./platform-conversation-fixture.js";

const SCREENSHOT_DIR =
  process.env.MORPHZ_TEST_SCREENSHOTS ||
  join(tmpdir(), "morphz-test-screenshots");
mkdirSync(SCREENSHOT_DIR, { recursive: true });

const historyRoute =
  /\/api\/platform\/projects\/[^/]+\/conversations\/[^/]+\/history(?:\?.*)?$/;

test("右侧消息导览轨：紧凑垂直居中、等长基线、正圆晚回复圆点横杠、高斯鱼眼波纹及三图验收", async ({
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

  // Turn 1 (A): long-running thread whose reply arrives much later (interleaved after Turn 15)
  inputs.push(
    presentation.input(
      "in_a",
      "帮我重构权限校验链路，并核对微信与桌面端身份是否一致",
      at(0),
    ),
  );

  // Build 18 adjacent quick/medium/long turns so the rail displays ~20 ticks with natural length variation
  const longDetail =
    "我已逐项核对核心链路、边界条件、并发重试、以及跨平台缓存失效策略，确保在桌面对话、微信通道与浏览器扩展之间共用完全一致的主体身份和授权快照。".repeat(
      7,
    );
  const mediumDetail =
    "这里补充一段中等长度的实现说明，涵盖事件订阅顺序、关键阈值设定以及回归测试覆盖范围，方便快速浏览每轮结论。";

  const topics: readonly [string, string, string][] = [
    ["in_02", "好的", "收到。"],
    ["in_03", "查一下最近一次构建耗时", "构建总耗时 1.69 秒，无类型错误。"],
    ["in_04", "确认桌面端 PID", "运行正常。"],
    ["in_05", "检查左侧栏拖拽排序视觉规范", mediumDetail],
    ["in_06", "梳理浏览器扩展上架清单", "清单、图标、隐私说明均已准备。"],
    ["in_07", "共享应用默认启用了吗", "已默认启用。"],
    ["in_08", "核对 CSS 分层约束", "10 个入口样式均在组件层内，无新增文件。"],
    ["in_09", "展开讲一下消息导览的设计取舍", longDetail],
    ["in_10", "好，继续", "明白。"],
    ["in_11", "检查亮色模式对比度", mediumDetail],
    ["in_12", "检查暗色模式玻璃边缘光", "高光边和阴影层级已匹配当前令牌。"],
    ["in_13", "看看窄窗口下的隐藏阈值", "宽度小于 640px 自动隐藏导览轨。"],
    ["in_14", "补一份完整的滚动定位方案", longDetail],
    ["in_15", "确认键盘快捷键", "Alt+上下方向键。"],
    ["in_16", "微调预览卡悬停桥接", "已覆盖右侧 14px 间隙，无断触。"],
  ];

  let t = 60;
  for (const [id, prompt, answer] of topics) {
    inputs.push(presentation.input(id, prompt, at(t)));
    runtime.messages.push({
      id: `rep_${id}`,
      ...presentation.scope,
      inputId: id,
      artifactId: null,
      kind: "reply",
      text: answer,
      createdAt: at(t + 15),
    });
    t += 60;
  }

  // Late interleaved reply for Thread A arriving near the bottom!
  runtime.messages.push({
    id: "rep_a_late",
    ...presentation.scope,
    inputId: "in_a",
    inputPreview: "帮我重构权限校验链路，并核对微信与桌面端身份是否一致",
    artifactId: null,
    kind: "reply",
    text: `权限校验链路重构已完成：微信与桌面端现在共用同一主体标识与租户策略，已剔除所有按会话隔离的冗余判断，并通过全部回归测试。${longDetail}`,
    createdAt: at(t + 10),
  });
  t += 60;

  // Final 3 turns at the bottom
  for (const [id, prompt, answer] of [
    ["in_17", "那我们下一步先做哪一项？", "建议先完成消息导览体验，再集中做一次线上发布。"],
    ["in_18", "可以，帮我盯紧", "好的。"],
    ["in_19", "最后确认一下重启后是否生效", mediumDetail],
  ] as const) {
    inputs.push(presentation.input(id, prompt, at(t)));
    runtime.messages.push({
      id: `rep_${id}`,
      ...presentation.scope,
      inputId: id,
      artifactId: null,
      kind: "reply",
      text: answer,
      createdAt: at(t + 12),
    });
    t += 60;
  }

  await page.route(historyRoute, (route) =>
    route.fulfill({ json: { inputs, runtime, nextCursor: null } }),
  );

  await page.goto("/", { waitUntil: "domcontentloaded" });
  await expect(page.locator('[data-message-id="in_a"]')).toBeVisible({ timeout: 20_000 });

  const nav = page.getByRole("navigation", { name: "消息导览" });
  await expect(nav).toBeVisible({ timeout: 20_000 });

  // 1) Crisp 3x3 round dot strictly left of the bar on delayed-reply ticks only
  const dotLoc = nav.locator(".conversation-nav-reply-dot");
  await expect(dotLoc).toHaveCount(1);
  const delayedTickInit = nav.locator('[data-nav-anchor-id="rep_a_late"]');
  const dotBox = await delayedTickInit.locator(".conversation-nav-reply-dot").boundingBox();
  const delayedBarBox = await delayedTickInit.locator(".conversation-nav-bar").boundingBox();
  expect(dotBox).not.toBeNull();
  expect(delayedBarBox).not.toBeNull();
  expect(Math.round(dotBox!.width)).toBe(3);
  expect(Math.round(dotBox!.height)).toBe(3);
  expect(dotBox!.x + dotBox!.width).toBeLessThan(delayedBarBox!.x);

  // 2) Right-edge placement
  const messagesLog = page.getByRole("log", { name: "对话消息" });
  const navBox = await nav.boundingBox();
  const msgBox = await messagesLog.boundingBox();
  expect(navBox).not.toBeNull();
  expect(msgBox).not.toBeNull();
  expect(navBox!.x).toBeGreaterThanOrEqual(msgBox!.x + msgBox!.width - 12);
  expect(navBox!.x + navBox!.width).toBeLessThanOrEqual(1280);

  // 3) True vertical centering relative to the conversation viewport (error <= 4px)
  const rail = nav.locator(".conversation-nav-rail");
  const scrollerBox = await page.locator("section.conversation").boundingBox();
  const railBox = await rail.boundingBox();
  expect(scrollerBox).not.toBeNull();
  expect(railBox).not.toBeNull();
  const scrollerCenterY = scrollerBox!.y + scrollerBox!.height / 2;
  const railCenterY = railBox!.y + railBox!.height / 2;
  expect(Math.abs(railCenterY - scrollerCenterY)).toBeLessThanOrEqual(4);

  // 4) Uniform 8px resting bar widths (including delayed-reply bar!) and tight 9px..11px pitch
  const allTickMetrics = await nav.locator(".conversation-nav-tick").evaluateAll((els) =>
    els.map((el) => {
      const r = el.getBoundingClientRect();
      const bar = el.querySelector(".conversation-nav-bar")!.getBoundingClientRect();
      return {
        id: el.getAttribute("data-nav-anchor-id"),
        isCurrent: el.hasAttribute("data-current"),
        tickCenterY: r.top + r.height / 2,
        tickHeight: r.height,
        barWidth: bar.width,
        barHeight: bar.height,
      };
    }),
  );
  expect(allTickMetrics.length).toBeGreaterThanOrEqual(15);
  for (let i = 0; i < allTickMetrics.length; i++) {
    const m = allTickMetrics[i]!;
    expect(m.tickHeight).toBeLessThanOrEqual(11);
    expect(Math.round(m.barHeight)).toBe(2);
    if (m.isCurrent) {
      expect(Math.abs(m.barWidth - 14)).toBeLessThanOrEqual(0.5);
    } else {
      expect(Math.abs(m.barWidth - 8)).toBeLessThanOrEqual(0.5);
    }
    if (i > 0) {
      const pitch = m.tickCenterY - allTickMetrics[i - 1]!.tickCenterY;
      expect(pitch).toBeGreaterThanOrEqual(9);
      expect(pitch).toBeLessThanOrEqual(11);
    }
  }

  // 5) Hover middle tick (in_09): verify smooth Gaussian fisheye wave 26 > 19 > 14 > 10 > 8
  const midTick = nav.locator('[data-nav-anchor-id="in_09"]');
  await midTick.hover();
  const preview = nav.locator(".conversation-nav-preview");
  await expect(preview).toBeVisible();
  await expect(preview).toContainText("展开讲一下消息导览的设计取舍");
  await page.waitForTimeout(260);

  const waveWidths = await nav.evaluate((root) => {
    const ids = ["in_09", "in_08", "in_07", "in_06", "in_05"];
    return ids.map((id) => {
      const bar = root.querySelector(
        `[data-nav-anchor-id="${id}"] .conversation-nav-bar`,
      )!;
      return Math.round(bar.getBoundingClientRect().width);
    });
  });
  expect(waveWidths).toEqual([26, 19, 14, 10, 8]);

  await page.screenshot({
    path: `${SCREENSHOT_DIR}/conversation-nav-light.png`,
    animations: "disabled",
  });
  await page.screenshot({
    path: `${SCREENSHOT_DIR}/conversation-nav-closeup.png`,
    clip: { x: 860, y: 170, width: 420, height: 360 },
    animations: "disabled",
  });

  // 6) Verify Thread A <-> interleaved delayed reply bidirectional link
  const firstTick = nav.locator('[data-nav-anchor-id="in_a"]');
  const delayedTick = nav.locator('[data-nav-anchor-id="rep_a_late"]');
  await expect(delayedTick).toHaveAttribute("data-kind", "delayed-reply");

  await firstTick.hover();
  await expect(preview).toBeVisible();
  await expect(preview).toContainText("帮我重构权限校验链路");
  await expect(delayedTick).toHaveAttribute("data-linked", "true");

  const previewBox = await preview.boundingBox();
  expect(previewBox).not.toBeNull();
  expect(previewBox!.x + previewBox!.width).toBeLessThanOrEqual(navBox!.x + 4);

  // Click "直达回复" inside preview card -> scrolls to rep_a_late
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
  await delayedLinkInBubble.click();
  await expect(lateReplyArticle).toBeInViewport({ timeout: 5_000 });

  // Switch to dark mode and hover delayed reply tick for Dark screenshot
  await page.getByRole("button", { name: "外观设置", exact: true }).click();
  const darkOption = page.getByRole("button", { name: /深色|暗色/ }).first();
  await expect(darkOption).toBeVisible({ timeout: 10_000 });
  await darkOption.click();
  await page.keyboard.press("Escape");

  await delayedTick.hover();
  await expect(preview).toBeVisible();
  await expect(firstTick).toHaveAttribute("data-linked", "true");
  await expect(preview.getByRole("button", { name: "查看原消息" })).toBeVisible();
  await page.waitForTimeout(260);
  await page.screenshot({
    path: `${SCREENSHOT_DIR}/conversation-nav-dark.png`,
    animations: "disabled",
  });
});
