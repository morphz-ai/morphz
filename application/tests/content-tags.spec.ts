import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { test, expect, conversationClient } from "./project-conversation-fixture.js";

const SHOT_DIR =
  process.env.MORPHZ_TEST_SCREENSHOTS ||
  join(tmpdir(), "morphz-content-tags-shots");

test("资料标签：多标签增删、复用、按标签筛选、排序不变式、详情页编辑、空闲静默与亮暗色/390px", async ({
  page,
}) => {
  mkdirSync(SHOT_DIR, { recursive: true });
  const errors: string[] = [];
  const apiErrors: string[] = [];
  const tagRequests: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("response", (res) => {
    const url = res.url();
    if (url.includes("/api/platform/content/tags") && res.request().method() === "GET") {
      tagRequests.push(url);
    }
    if (url.includes("/api/platform/content") && res.status() >= 400) {
      apiErrors.push(`${res.status()} ${url}`);
    }
  });

  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");

  const client = await conversationClient(page);
  const spaces = await client.ensurePersonalSpaces();
  const projectId = randomUUID();
  await client.createProject("产品规划项目", randomUUID(), projectId);

  // 先创建较旧的未归项目资料，再创建较新的项目资料
  const olderObjId = randomUUID();
  await client.createDocument({
    commandId: randomUUID(),
    objectId: olderObjId,
    projectId: spaces.deskId,
    title: "零散灵感备忘",
    markdown: "# 零散灵感\n\n未归项目的零散资料。",
  });
  await page.waitForTimeout(40);
  const newerObjId = randomUUID();
  await client.createDocument({
    commandId: randomUUID(),
    objectId: newerObjId,
    projectId,
    title: "季度路线图草案",
    markdown: "# 季度路线图\n\n归属项目的正式资料。",
  });

  await page.reload();
  await expect(page.getByRole("navigation", { name: "主导航" })).toBeVisible({
    timeout: 20_000,
  });
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "资料", exact: true })
    .click();

  const olderCard = page.locator(".artifact-card").filter({ hasText: "零散灵感备忘" });
  const newerCard = page.locator(".artifact-card").filter({ hasText: "季度路线图草案" });
  await expect(olderCard).toBeVisible();
  await expect(newerCard).toBeVisible();

  // 记录打标签前的默认「最近修改」顺序（较新的项目资料应在较旧的未归项目资料前）
  const beforeOrder = await page.locator(".artifact-card h2").allTextContents();
  expect(beforeOrder.indexOf("季度路线图草案")).toBeLessThan(
    beforeOrder.indexOf("零散灵感备忘"),
  );

  // 关闭状态下不得发起任何 /api/platform/content/tags 请求
  await page.waitForTimeout(250);
  expect(tagRequests.length).toBe(0);

  // 1. 给较旧的未归项目资料打开「管理标签」弹窗，添加两个标签并移除一个后再保存
  await olderCard.getByRole("button", { name: /内容操作：零散灵感备忘/ }).click();
  await page.getByRole("group", { name: "内容操作" }).getByRole("button", { name: "管理标签" }).click();
  const dialog = page.getByRole("dialog", { name: "管理标签" });
  await expect(dialog).toBeVisible();
  const input = dialog.getByRole("textbox", { name: "新标签名称" });
  await input.fill("灵感");
  await input.press("Enter");
  await input.fill("待整理");
  await input.press("Enter");
  await input.fill("临时");
  await input.press("Enter");
  await dialog.getByRole("button", { name: "移除标签：临时" }).click();
  await page.screenshot({ path: `${SHOT_DIR}/dialog-light.png` });
  await dialog.getByRole("button", { name: "保存" }).click();
  await expect(dialog).toBeHidden();

  await expect(olderCard.locator(".content-tag-chip", { hasText: "灵感" })).toBeVisible();
  await expect(olderCard.locator(".content-tag-chip", { hasText: "待整理" })).toBeVisible();

  // 核心不变式：打标签不得打乱按最近修改时间的顺序
  const afterOrder = await page.locator(".artifact-card h2").allTextContents();
  expect(afterOrder.indexOf("季度路线图草案")).toBeLessThan(
    afterOrder.indexOf("零散灵感备忘"),
  );

  // 2. 在第二份项目资料弹窗中复用已有标签「灵感」并新增「路线图」
  await newerCard.getByRole("button", { name: /内容操作：季度路线图草案/ }).click();
  await page.getByRole("group", { name: "内容操作" }).getByRole("button", { name: "管理标签" }).click();
  await expect(dialog).toBeVisible();
  const suggestion = dialog.locator(".content-tag-suggestion", { hasText: "灵感" });
  await expect(suggestion).toBeVisible();
  const suggestionReads = tagRequests.length;
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(page.locator("html")).toHaveCSS("color-scheme", "dark");
  await suggestion.click();
  await page.emulateMedia({ colorScheme: "light" });
  await expect(dialog.getByRole("button", { name: "移除标签：灵感" })).toBeVisible();
  expect(tagRequests.length).toBe(suggestionReads);
  const input2 = dialog.getByRole("textbox", { name: "新标签名称" });
  await input2.fill("路线图");
  await input2.press("Enter");
  await dialog.getByRole("button", { name: "保存" }).click();
  await expect(dialog).toBeHidden();
  await expect(newerCard.locator(".content-tag-chip", { hasText: "灵感" })).toBeVisible();
  await expect(newerCard.locator(".content-tag-chip", { hasText: "路线图" })).toBeVisible();

  // 3. 刷新页面确认标签持久化
  await page.reload();
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "资料", exact: true })
    .click();
  await expect(olderCard.locator(".content-tag-chip", { hasText: "待整理" })).toBeVisible();
  await expect(newerCard.locator(".content-tag-chip", { hasText: "路线图" })).toBeVisible();

  // 4. 通过工具栏标签筛选器按标签筛选 + 截图（亮色）
  const tagTrigger = page.locator(".library-tag-trigger");
  await tagTrigger.click();
  const popover = page.locator(".library-tag-popover");
  await expect(popover).toBeVisible();
  await popover.locator(".library-tag-option", { hasText: "灵感" }).click();
  await expect(olderCard).toBeVisible();
  await expect(newerCard).toBeVisible();
  // A parent render between pointerdown and click must neither reload the
  // unchanged catalog nor detach the option that received the press.
  const pending = popover.locator(".library-tag-option", { hasText: "待整理" });
  const catalogReads = tagRequests.length;
  await pending.hover();
  await page.mouse.down();
  try {
    await page.emulateMedia({ colorScheme: "dark" });
    await expect(page.locator("html")).toHaveCSS("color-scheme", "dark");
  } finally {
    await page.mouse.up();
  }
  await page.emulateMedia({ colorScheme: "light" });
  await expect(pending).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("html")).toHaveCSS("color-scheme", "light");
  expect(tagRequests.length).toBe(catalogReads);
  await expect(olderCard).toBeVisible();
  await expect(newerCard).toHaveCount(0);
  await page.screenshot({ path: `${SHOT_DIR}/library-filter-light.png` });

  // 关闭弹层并检查空闲期不发起额外标签轮询
  await popover.getByRole("button", { name: "关闭" }).click();
  await expect(popover).toBeHidden();
  const countAfterClose = tagRequests.length;
  await page.waitForTimeout(600);
  expect(tagRequests.length).toBe(countAfterClose);

  // 暗色主题截图 + 清除筛选后卡片 chip 点击筛选
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(100);
  await page.screenshot({ path: `${SHOT_DIR}/library-filtered-dark.png` });
  await page.locator(".library-active-tags").getByRole("button", { name: "清除标签筛选" }).click();
  await expect(newerCard).toBeVisible();

  // 通过卡片标签 chip 直接筛选
  await newerCard.locator(".content-tag-chip", { hasText: "路线图" }).click();
  await expect(newerCard).toBeVisible();
  await expect(olderCard).toHaveCount(0);
  await page.locator(".library-active-tags").getByRole("button", { name: "清除标签筛选" }).click();

  // 5. 窄屏 390px 检查无水平溢出 + 截图
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(150);
  const narrowOverflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(narrowOverflow.scrollWidth).toBeLessThanOrEqual(narrowOverflow.clientWidth + 1);
  await page.screenshot({ path: `${SHOT_DIR}/library-narrow-390.png` });

  // 6. 恢复桌面视口，打开文档详情页查看并修改标签
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.emulateMedia({ colorScheme: "light" });
  await newerCard.locator(".artifact-card-open").click();
  const tagBar = page.locator(".artifact-tag-bar");
  await expect(tagBar).toBeVisible();
  await expect(tagBar).toContainText("灵感");
  await expect(tagBar).toContainText("路线图");
  await tagBar.getByRole("button", { name: "管理标签" }).click();
  await expect(dialog).toBeVisible();
  const docInput = dialog.getByRole("textbox", { name: "新标签名称" });
  await docInput.fill("已审阅");
  await docInput.press("Enter");
  await dialog.getByRole("button", { name: "保存" }).click();
  await expect(dialog).toBeHidden();
  await expect(tagBar).toContainText("已审阅");
  await page.screenshot({ path: `${SHOT_DIR}/artifact-detail-light.png` });

  expect(errors).toEqual([]);
  expect(apiErrors).toEqual([]);
});
