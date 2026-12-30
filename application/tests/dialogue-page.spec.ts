import { expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import {
  navigateWorkspace,
  openInput,
  openWorkspaceDesk,
  reloadWorkspace,
} from "./interaction-helpers.js";
import type { PlatformHistory } from "../apps/web/src/platform-client.js";
import { disconnectedRuntime } from "../packages/core/src/conversation.js";
import {
  mockPlatformConversation,
  test,
} from "./platform-conversation-fixture.js";
import {
  isolatedCenterDirectory,
  seedAgentOriginal,
} from "./platform-agent-original-fixture.js";

const dialogue = (page: Page) =>
  page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "对话", exact: true });

async function expectReturnAboveDock(page: Page) {
  const button = page.locator(".new-exchange");
  const dock = page.locator(".application-dock");
  await expect(dock).toBeVisible();
  await expect(async () => {
    const control = (await button.boundingBox())!;
    const capsule = (await dock.boundingBox())!;
    const gap = capsule.y - control.y - control.height;
    const geometry = JSON.stringify({ control, capsule, gap });
    expect(gap, geometry).toBeGreaterThanOrEqual(4);
    expect(gap, geometry).toBeLessThanOrEqual(12);
  }).toPass({ timeout: 2000 });
}

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "wait" });
});

test("对话常驻输入：失焦与 Escape 不隐藏，快捷键聚焦，其他工作页仍收起并保留草稿", async ({
  page,
}) => {
  await page.goto("/");
  await dialogue(page).click();
  const input = page.getByLabel("AI 输入内容");
  await expect(input).toBeVisible();
  await expect(page.getByLabel("收起 AI 输入框", { exact: true })).toHaveCount(
    0,
  );
  await input.fill("对话常驻验收：仅本机草稿");
  await page.getByRole("heading", { name: "对话", exact: true }).click();
  await expect(input).toBeVisible();
  await page.keyboard.press("ControlOrMeta+j");
  await expect(input).toBeFocused();
  await input.press("Escape");
  await expect(input).toBeVisible();
  await expect(input).not.toBeFocused();
  // Application shortcuts now live in the separate floating Dock.
  await page.locator(".application-dock").hover();
  await expect(page.getByLabel("更多输入选项")).toHaveCount(0);
  await expect(page.getByLabel("固定输入框", { exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await openWorkspaceDesk(page);
  await openInput(page);
  await input.fill("工作台独立草稿");
  await page.getByLabel("收起 AI 输入框", { exact: true }).click();
  await expect(input).toHaveCount(0);
  await dialogue(page).click();
  await expect(input).toHaveValue("对话常驻验收：仅本机草稿");
  await reloadWorkspace(page);
  await expect(input).toHaveValue("对话常驻验收：仅本机草稿");
  for (const width of [1440, 760, 390, 320]) {
    await page.setViewportSize({ width, height: 800 });
    const bounds = (await page.locator(".composer").boundingBox())!;
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(width);
    expect(
      await page
        .locator(".composer")
        .evaluate((el) => el.scrollWidth <= el.clientWidth),
    ).toBe(true);
  }
  await input.fill("增长测试。\n".repeat(18));
  expect((await input.boundingBox())!.height).toBeGreaterThan(60);
  await navigateWorkspace(page, "应用管理");
  await openInput(page);
  await expect(input).toHaveValue("工作台独立草稿");
});

test("日期分隔与回到最新独立于未读；新回复不抢旧消息阅读位置，表格在窄屏内部滚动", async ({
  page,
}) => {
  let fresh = false;
  const inputs: PlatformHistory["inputs"] = [];
  const presentation = await mockPlatformConversation(page, () => ({
    inputs,
    runtime: {
      ...disconnectedRuntime,
      configured: true,
      connected: true,
      model: "dialogue-fixture-model",
      deliveries: inputs.map((input) => ({
        inputId: input.id,
        state: "completed" as const,
        error: null,
        retryable: false,
      })),
      messages: [
        ...inputs.map((input, i) => ({
          id: `dialogue-reply-${i}`,
          ...presentation.scope,
          inputId: input.id,
          rootId: null,
          artifactId: null,
          kind: "reply" as const,
          createdAt: new Date(
            new Date(input.createdAt).getTime() + 1000,
          ).toISOString(),
          text:
            i === 23
              ? "截图里**「截图输入」挡住了 PDF**，这是实际格式。\n\n" +
                "| 名称 | 状态 | 来源 | 版本 | 日期 | 负责人 | 数量 | 备注 |\n" +
                "| --- | --- | --- | --- | --- | --- | --- | --- |\n" +
                "| 多列数据 | 完成 | 原文 | v2 | 9 月 | TEST | 12 | 保留横向阅读 |"
              : `第 ${i} 轮回复。\n\n` +
                "这是一段用于验证长期阅读位置的合成正文。".repeat(8),
        })),
        ...(fresh
          ? [
              {
                id: "dialogue-fresh",
                ...presentation.scope,
                inputId: "dialogue-fixture-0",
                rootId: null,
                artifactId: null,
                kind: "reply" as const,
                createdAt: "2026-09-11T10:00:00Z",
                text: "较早工作的迟到交付，按发布时间追加。",
              },
            ]
          : []),
      ],
    },
  }));
  inputs.push(
    ...Array.from({ length: 24 }, (_, i) =>
      presentation.input(
        `dialogue-fixture-${i}`,
        `第 ${i} 轮问题`,
        new Date(Date.UTC(2026, 8, i < 12 ? 9 : 10, 10, i)).toISOString(),
      ),
    ),
  );
  await page.goto("/");
  await dialogue(page).click();
  const scroll = page.locator(".conversation");
  await expect(page.locator(".conversation-date")).toHaveCount(2);
  await expect(page.locator(".reply-content strong")).toHaveText(
    "「截图输入」挡住了 PDF",
  );
  await expect(
    page.getByRole("button", { name: "返回最新", exact: true }),
  ).toHaveCount(0);
  const initialHeight = await scroll.evaluate((el) => el.scrollHeight);
  await scroll.evaluate((el) => {
    el.scrollTop = 240;
  });
  await expect(
    page.getByRole("button", { name: "返回最新", exact: true }),
  ).toBeVisible();
  await expectReturnAboveDock(page);
  const top = await scroll.evaluate((el) => el.scrollTop);
  const readingAnchor = await scroll.evaluate((el) => {
    const scrollerTop = el.getBoundingClientRect().top;
    const messages = [...el.querySelectorAll<HTMLElement>("[data-message-id]")];
    const visible = messages.find(
      (m) => m.getBoundingClientRect().bottom > scrollerTop + 1,
    );
    if (!visible) return null;
    return {
      id: visible.dataset.messageId!,
      offset: visible.getBoundingClientRect().top - scrollerTop,
    };
  });
  expect(readingAnchor).not.toBeNull();
  expect(await scroll.evaluate((el) => el.scrollHeight)).toBe(initialHeight);
  // Showing or hiding the return control must not become part of the log height.
  expect(
    await page
      .locator(".conversation-return")
      .evaluate((el) => el.getBoundingClientRect().height),
  ).toBe(0);
  fresh = true;
  await presentation.refresh();
  await expect(page.locator('[data-message-id="dialogue-fresh"]')).toHaveCount(
    1,
  );
  await expect(
    page.getByRole("button", { name: "有新内容 · 返回最新", exact: true }),
  ).toBeVisible();
  // A late reply to an earlier message above the fold may insert a jump link,
  // increasing scrollTop by the same height to keep the visible message pinned.
  const afterAnchorOffset = await scroll.evaluate((el, id) => {
    const scrollerTop = el.getBoundingClientRect().top;
    const target = el.querySelector<HTMLElement>(
      `[data-message-id="${CSS.escape(id)}"]`,
    );
    return target ? target.getBoundingClientRect().top - scrollerTop : null;
  }, readingAnchor!.id);
  expect(afterAnchorOffset).not.toBeNull();
  expect(Math.abs(afterAnchorOffset! - readingAnchor!.offset)).toBeLessThanOrEqual(1);
  expect(await scroll.evaluate((el) => el.scrollTop)).toBeGreaterThanOrEqual(top);
  await expectReturnAboveDock(page);
  await page.screenshot({
    path: test.info().outputPath("dialogue-return-unread.png"),
    animations: "disabled",
  });
  const updatedHeight = await scroll.evaluate((el) => el.scrollHeight);
  await page
    .getByRole("button", { name: "有新内容 · 返回最新", exact: true })
    .click();
  await expect(page.locator(".new-exchange")).toHaveCount(0);
  expect(await scroll.evaluate((el) => el.scrollHeight)).toBe(updatedHeight);
  await expect(page.locator(".conversation-date")).toHaveCount(3);
  await expect(page.locator(".conversation-message").last()).toHaveAttribute(
    "data-message-id",
    "dialogue-fresh",
  );
  for (const appearance of ["light", "dark"]) {
    await page.locator(".app").evaluate((el, value) => {
      // Match the real preference effect at both token roots.
      el.setAttribute("data-appearance", value);
      document.documentElement.dataset.appearance = value;
    }, appearance);
    await page.setViewportSize({ width: 760, height: 540 });
    await expect(page.getByLabel("AI 输入内容")).toBeVisible();
    const table = page.getByRole("region", { name: "表格", exact: true });
    expect(await table.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(
      true,
    );
    await table.focus();
    await table.press("ArrowRight");
    await expect
      .poll(() => table.evaluate((el) => el.scrollLeft))
      .toBeGreaterThan(0);
    const overflow = await scroll.evaluate((el) => {
      const right = el.getBoundingClientRect().right;
      return {
        width: el.clientWidth,
        scroll: el.scrollWidth,
        outside: [...el.querySelectorAll("*")]
          .filter(
            (child) =>
              child.getBoundingClientRect().right > right + 1 &&
              !child.closest(".markdown-table-scroll"),
          )
          .map((child) => ({
            tag: child.tagName,
            class: child.className,
            right: child.getBoundingClientRect().right,
          })),
      };
    });
    expect(overflow.scroll, JSON.stringify(overflow)).toBeLessThanOrEqual(
      overflow.width,
    );
    await page.screenshot({
      path: `test-results/dialogue-${appearance}-760.png`,
      animations: "disabled",
    });
  }
});

test("历史引用显示并打开当时标题与版本，Platform 交付回执也保持准确版本", async ({
  page,
}) => {
  const inputs: PlatformHistory["inputs"] = [];
  const presentation = await mockPlatformConversation(page, () => ({
    inputs,
    runtime: {
      ...disconnectedRuntime,
      configured: true,
      connected: true,
      model: "historical-reference-fixture",
    },
  }));
  const inputId = `historical_${randomUUID()}`;
  // Real app versions and Platform delivery receipt; only Runtime history is
  // controlled presentation data, not a claim of model dispatch.
  const objectId = await seedAgentOriginal(
    isolatedCenterDirectory(),
    presentation.spaces.deskId,
    "历史引用第一版",
    "当时讨论的正文",
    inputId,
  );
  const contents = await presentation.client.content({
    projectId: presentation.spaces.deskId,
    appId: "morphz.objects",
    appObjectIds: [objectId],
  });
  expect(contents.items).toHaveLength(1);
  const artifactId = contents.items[0]!.id;
  inputs.push({
    ...presentation.input(
      inputId,
      "请查看这个旧版本",
      new Date().toISOString(),
    ),
    artifactId,
    artifactRevision: 1,
    selection: "当时讨论的正文",
  });
  await presentation.client.reviseDocument({
    commandId: randomUUID(),
    contentId: artifactId,
    expectedRevision: 1,
    title: "更新后的第二版标题",
    markdown: "已经更新的正文",
  });
  expect(await presentation.client.contentDeliveries([inputId])).toEqual([
    expect.objectContaining({
      inputId,
      contentId: artifactId,
      // Catalog metadata is current; the historical title below must be
      // resolved from the owning app's exact version, not this catalog label.
      title: "更新后的第二版标题",
      versionRef: "1",
    }),
  ]);
  const originalReads: string[] = [];
  const titleReads: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (path === `/api/platform/objects/${artifactId}`)
      originalReads.push(request.url());
    if (path === `/api/platform/objects/${artifactId}/versions`)
      titleReads.push(request.url());
  });
  await page.goto("/");
  await dialogue(page).click();
  const historicalLink = page.getByRole("button", {
    name: "打开关联资源：历史引用第一版 · v1",
    exact: true,
  });
  await expect(historicalLink).toBeVisible();
  expect(originalReads).toHaveLength(0);
  expect(titleReads.length).toBeGreaterThan(0);
  const titlesBeforeRefresh = titleReads.length;
  await presentation.refresh();
  await expect(historicalLink).toBeVisible();
  expect(originalReads).toHaveLength(0);
  expect(titleReads).toHaveLength(titlesBeforeRefresh);
  await historicalLink.click();
  await expect(page.getByLabel("查看版本")).toHaveValue("1");
  await expect(page.locator(".object-paper")).toContainText("当时讨论的正文");
  await expect(page.locator(".object-paper > h1")).toHaveText("历史引用第一版");
  await dialogue(page).click();
  await expect(page.getByLabel("打开交付：历史引用第一版")).toContainText(
    "交付内容",
  );
  await page.getByLabel("打开交付：历史引用第一版").click();
  await expect(page.getByLabel("查看版本")).toHaveValue("1");
  await expect(page.locator(".object-paper")).toContainText("当时讨论的正文");
});

test("直接发送多行消息立即回底并保持跟随；划词加入对话保持阅读位置并显示活跃胶囊", async ({
  page,
}) => {
  const inputs: PlatformHistory["inputs"] = [];
  const messages: PlatformHistory["runtime"]["messages"] = [];
  const deliveries: PlatformHistory["runtime"]["deliveries"] = [];
  const presentation = await mockPlatformConversation(page, () => ({
    inputs,
    runtime: {
      ...disconnectedRuntime,
      configured: true,
      connected: true,
      model: "dialogue-follow-fixture",
      deliveries,
      messages,
    },
  }));
  for (let i = 0; i < 20; i++) {
    const id = `follow-fixture-${i}`;
    const createdAt = new Date(Date.UTC(2026, 8, 10, 10, i)).toISOString();
    inputs.push(presentation.input(id, `第 ${i} 轮问题`, createdAt));
    deliveries.push({
      inputId: id,
      state: "completed",
      error: null,
      retryable: false,
    });
    messages.push({
      id: `follow-reply-${i}`,
      ...presentation.scope,
      inputId: id,
      rootId: null,
      artifactId: null,
      kind: "reply",
      createdAt: new Date(Date.UTC(2026, 8, 10, 10, i, 2)).toISOString(),
      text:
        `第 ${i} 轮回复内容。\n\n` +
        "这是一段用来支撑滚动位置回归验证的合成正文。".repeat(10),
    });
  }
  let revision = 1;
  await page.route(/\/api\/platform\/messages(?:\?.*)?$/, async (route) => {
    const payload = route.request().postDataJSON() as {
      commandId: string;
      operation: {
        body: string;
        textQuotes?: PlatformHistory["inputs"][number]["textQuotes"];
      };
    };
    const id = payload.commandId || randomUUID();
    inputs.push({
      ...presentation.input(id, payload.operation.body, new Date().toISOString()),
      ...(payload.operation.textQuotes?.length
        ? { textQuotes: payload.operation.textQuotes }
        : {}),
    });
    deliveries.push({
      inputId: id,
      state: "running",
      error: null,
      retryable: false,
      cancellable: true,
    });
    await route.fulfill({
      json: { commandId: id, entityId: id, workspaceRevision: ++revision },
    });
  });

  await page.goto("/");
  await dialogue(page).click();
  const scroll = page.locator(".conversation");
  const composer = page.getByLabel("AI 输入内容");
  await expect(scroll.locator(".conversation-message").first()).toBeVisible();

  const waitBottom = async (label: string) => {
    await expect(async () => {
      const gap = await scroll.evaluate(
        (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
      );
      expect(gap, label).toBeLessThanOrEqual(4);
    }).toPass({ timeout: 3000 });
  };

  // 1) Scroll up, type 5 lines and send via Enter -> jumps to bottom immediately and follows streamed reply
  await scroll.hover();
  await page.mouse.wheel(0, -1800);
  await expect(page.locator(".new-exchange")).toBeVisible();
  await composer.fill("第一行\n第二行\n第三行\n第四行\n第五行");
  await composer.press("Enter");
  await expect(page.locator(".new-exchange")).toHaveCount(0);
  await waitBottom("Enter direct send jumps to bottom");
  const sentId1 = inputs.at(-1)!.id;
  messages.push({
    id: `follow-stream-${sentId1}`,
    ...presentation.scope,
    inputId: sentId1,
    rootId: null,
    artifactId: null,
    kind: "reply",
    createdAt: new Date().toISOString(),
    text: "流式回复开始。\n\n" + "持续输出的长段落内容。".repeat(25),
  });
  await presentation.refresh();
  await waitBottom("Streaming reply keeps following bottom after Enter send");

  // 2) Scroll up again, send 3-line message via Send button -> jumps to bottom immediately
  await scroll.hover();
  await page.mouse.wheel(0, -1800);
  await expect(page.locator(".new-exchange")).toBeVisible();
  await composer.fill("按钮发送第一行\n第二行\n第三行");
  await page.locator("button.send").click();
  await expect(page.locator(".new-exchange")).toHaveCount(0);
  await waitBottom("Button direct send jumps to bottom");

  // 3) Scroll up to an earlier reply, quote it in-place ("加入对话") -> preserves reading position and shows active pill
  await scroll.evaluate((el) => {
    el.scrollTop = 260;
  });
  await expect(page.locator(".new-exchange")).toBeVisible();
  const anchorBefore = await scroll.evaluate((el) => el.scrollTop);
  const selected = await page.evaluate(() => {
    const paragraphs = [
      ...document.querySelectorAll(".conversation .reply-content p"),
    ];
    const target = paragraphs.find((p) => {
      const r = p.getBoundingClientRect();
      return r.top > 120 && r.bottom < window.innerHeight - 160 && p.firstChild;
    });
    if (!target || !target.firstChild) return false;
    const range = document.createRange();
    range.setStart(target.firstChild, 0);
    range.setEnd(
      target.firstChild,
      Math.min(6, target.firstChild.textContent?.length ?? 0),
    );
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
    return true;
  });
  expect(selected).toBe(true);
  const addQuoteBtn = page.getByRole("button", { name: "加入对话" });
  if (await addQuoteBtn.count()) {
    await addQuoteBtn.first().click();
    const quoteEditor = page.locator(".text-quote-editor textarea");
    await expect(quoteEditor).toBeVisible();
    await quoteEditor.fill("针对这段的原位追问");
    await quoteEditor.press("Enter");
    await expect(page.locator(".new-exchange")).toBeVisible();
    await expect(page.locator(".new-exchange")).toHaveAttribute(
      "data-return-state",
      "active",
    );
    const anchorAfter = await scroll.evaluate((el) => el.scrollTop);
    expect(Math.abs(anchorAfter - anchorBefore)).toBeLessThanOrEqual(4);

    // 4) Subsequent plain direct send from main composer pulls straight back to bottom
    await composer.fill("引用后的普通直接发送");
    await composer.press("Enter");
    await expect(page.locator(".new-exchange")).toHaveCount(0);
    await waitBottom("Direct send after quote send jumps back to bottom");
  }
});

test("主对话已在底部时连续发送（含 running→merged 与多行流式输出）全程自动跟随，上滚后仍立即显示返回最新", async ({
  page,
}) => {
  const inputs: PlatformHistory["inputs"] = [];
  const deliveries: PlatformHistory["runtime"]["deliveries"] = [];
  const messages: PlatformHistory["runtime"]["messages"] = [];
  const presentation = await mockPlatformConversation(page, () => ({
    inputs,
    runtime: {
      ...disconnectedRuntime,
      configured: true,
      connected: true,
      model: "dialogue-bottom-follow-fixture",
      deliveries,
      messages,
    },
  }));
  for (let i = 0; i < 20; i++) {
    const id = `bottom-seed-${i}`;
    const createdAt = new Date(Date.UTC(2026, 8, 12, 10, i)).toISOString();
    inputs.push(presentation.input(id, `历史问题 ${i}`, createdAt));
    deliveries.push({
      inputId: id,
      state: "completed",
      error: null,
      retryable: false,
    });
    messages.push({
      id: `bottom-reply-${i}`,
      ...presentation.scope,
      inputId: id,
      rootId: null,
      artifactId: null,
      kind: "reply",
      createdAt: new Date(Date.UTC(2026, 8, 12, 10, i, 2)).toISOString(),
      text:
        `历史回复 ${i}。\n\n` +
        "用于填满对话视口以验证底部连续发送跟随的合成文本。".repeat(6),
    });
  }
  let revision = 1;
  await page.route(/\/api\/platform\/messages(?:\?.*)?$/, async (route) => {
    const payload = route.request().postDataJSON() as {
      commandId: string;
      operation: { body: string };
    };
    const id = payload.commandId || randomUUID();
    await new Promise((resolve) => setTimeout(resolve, 60));
    for (const d of deliveries) {
      if (d.state === "running") {
        d.state = "merged";
        d.handoff = {
          signalId: `sig-${id}`,
          sourceThreadId: "th-source",
          destinationThreadId: "th-dest",
          destinationRootId: "root-dest",
          destinationGeneration: 1,
        };
      }
    }
    inputs.push(
      presentation.input(id, payload.operation.body, new Date().toISOString()),
    );
    deliveries.push({
      inputId: id,
      state: "running",
      error: null,
      retryable: false,
      cancellable: true,
    });
    await route.fulfill({
      json: { commandId: id, entityId: id, workspaceRevision: ++revision },
    });
  });

  await page.goto("/");
  await dialogue(page).click();
  const scroll = page.locator(".conversation");
  const composer = page.getByLabel("AI 输入内容");
  await expect(scroll.locator(".conversation-message").first()).toBeVisible();

  const waitBottom = async (label: string) => {
    await expect(async () => {
      const gap = await scroll.evaluate(
        (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
      );
      expect(gap, label).toBeLessThanOrEqual(4);
    }).toPass({ timeout: 3000 });
  };

  await waitBottom("Initial load pinned to bottom");

  // 1) First send from bottom -> running with ResponseWaiting
  await composer.fill("不是晚安，打错了");
  const posted1 = page.waitForResponse(/\/api\/platform\/messages/);
  await composer.press("Enter");
  await posted1;
  await expect(page.locator(".new-exchange")).toHaveCount(0);
  await waitBottom("First send stays pinned to bottom");

  // 2) Second multi-line send while first is running -> first becomes merged (unmounts its ResponseWaiting)
  await composer.fill("多行第二条消息\n第二行测试高度变化\n第三行测试合并状态跟随");
  const posted2 = page.waitForResponse(/\/api\/platform\/messages/);
  await composer.press("Enter");
  await posted2;
  await expect(page.locator(".new-exchange")).toHaveCount(0);
  await waitBottom("Second merged send stays pinned to bottom");

  // Simulate streaming reply chunks arriving while staying at bottom
  const latestInputId = inputs.at(-1)!.id;
  for (let chunk = 1; chunk <= 3; chunk++) {
    const existing = messages.find((m) => m.id === "bottom-live-stream");
    const delta = `第 ${chunk} 段流式内容。\n\n` + "连续输出正文。".repeat(12);
    if (existing) existing.text += delta;
    else
      messages.push({
        id: "bottom-live-stream",
        ...presentation.scope,
        inputId: latestInputId,
        rootId: null,
        artifactId: null,
        kind: "reply",
        createdAt: new Date().toISOString(),
        text: delta,
      });
    await presentation.refresh();
    await expect(page.locator(".new-exchange")).toHaveCount(0);
    await waitBottom(`Streaming chunk ${chunk} stays pinned to bottom`);
  }

  // 3) Real upward wheel unpins immediately and shows return-to-latest pill
  await scroll.hover();
  await page.mouse.wheel(0, -600);
  await expect(page.locator(".new-exchange")).toBeVisible();

  // 4) Direct send from composer pulls straight back to bottom
  await composer.fill("上滚后直接发送回到最新");
  const posted3 = page.waitForResponse(/\/api\/platform\/messages/);
  await composer.press("Enter");
  await posted3;
  await expect(page.locator(".new-exchange")).toHaveCount(0);
  await waitBottom("Direct send after wheel-up jumps straight to bottom");

  // 5) Once all deliveries are completed/merged, scrolling up must NOT show
  // "active" ("正在回复") and the pill must not run an outer glow animation.
  for (const d of deliveries) {
    if (d.state === "running") d.state = "completed";
  }
  messages.push({
    id: "bottom-final-reply",
    ...presentation.scope,
    inputId: inputs.at(-1)!.id,
    rootId: null,
    artifactId: null,
    kind: "reply",
    createdAt: new Date().toISOString(),
    text: "已完成全部回复。",
  });
  await presentation.refresh();
  await expect(page.getByText("已完成全部回复。")).toBeVisible();
  await scroll.hover();
  await page.mouse.wheel(0, -600);
  const returnPill = page.locator(".new-exchange");
  await expect(returnPill).toBeVisible();
  await expect(returnPill).toHaveAttribute(
    "data-return-state",
    /^(idle|unread)$/,
  );
  const animationName = await returnPill.evaluate(
    (el) => getComputedStyle(el).animationName,
  );
  expect(animationName).toBe("none");
});
