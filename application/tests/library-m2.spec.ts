import { mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { test, expect, conversationClient } from "./project-conversation-fixture.js";

const SCREENSHOT_DIR = "/tmp/morphz-m2-review";
const SAVE_SHOTS = process.env.MORPHZ_M2_SCREENSHOTS === "1";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2Z0AAAAASUVORK5CYII=",
  "base64",
);

async function maybeShot(page: import("@playwright/test").Page, name: string) {
  if (!SAVE_SHOTS) return;
  mkdirSync(SCREENSHOT_DIR, { recursive: true });
  await page.screenshot({ path: `${SCREENSHOT_DIR}/${name}.png` });
}

test("资料首屏零N+1预览、统一命名、置顶、归档撤销、空间排序与批量彻底删除（暗/亮色 + 390px）", async ({
  page,
}) => {
  const errors: string[] = [];
  const apiErrors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("response", (res) => {
    if (res.url().includes("/api/platform/content") && res.status() >= 400) {
      apiErrors.push(`${res.status()} ${res.url()}`);
    }
  });

  await page.emulateMedia({ colorScheme: "dark" });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");

  const client = await conversationClient(page);
  const spaces = await client.ensurePersonalSpaces();
  const projectId = randomUUID();
  await client.createProject("星辰研发项目", randomUUID(), projectId);

  const docAObjId = randomUUID();
  await client.createDocument({
    commandId: randomUUID(),
    objectId: docAObjId,
    projectId,
    title: "架构演进摘要",
    markdown: "# 架构演进\n\n这是零额外读取就能在资料列表直接展示的摘要预览正文。".repeat(3),
  });
  const docAId = (
    await client.resolveContent({
      appId: "morphz.objects",
      appObjectId: docAObjId,
    })
  ).id;

  const docBObjId = randomUUID();
  await client.createDocument({
    commandId: randomUUID(),
    objectId: docBObjId,
    projectId: spaces.deskId,
    title: "无项目零散笔记",
    markdown: "一条普通的日常零散笔记正文，用于测试搜索与归档清理。",
  });
  const docBId = (
    await client.resolveContent({
      appId: "morphz.objects",
      appObjectId: docBObjId,
    })
  ).id;

  // 关联一个历史事项到 docA（验证来自事项链接与墓碑保留）
  const taskId = randomUUID();
  await client.createTask({
    commandId: randomUUID(),
    taskId,
    projectId,
    title: "验收架构演进",
    description: "核对交付物",
    assigneeId: client.boot.actantId,
    resultIds: [docAId],
  });
  await client.linkWork({
    commandId: randomUUID(),
    fromId: taskId,
    toId: docAId,
    kind: "produces",
  });

  const objectReads: string[] = [];
  await page.route("**/api/platform/objects/**", async (route) => {
    if (route.request().method() === "GET") {
      objectReads.push(new URL(route.request().url()).pathname);
    }
    await route.continue();
  });

  // 等待启动加载完成，再切到「事项」验证隐藏页静默（不触发资料目录请求或后台轮询）
  await page.reload();
  await expect(page.getByRole("navigation", { name: "主导航" })).toBeVisible({
    timeout: 20_000,
  });
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: /^事项/ })
    .click();
  await expect(page.locator(".task-workbench")).toBeVisible();

  const contentReadsWhileHidden: string[] = [];
  await page.route("**/api/platform/content?**", async (route) => {
    contentReadsWhileHidden.push(route.request().url());
    await route.continue();
  });
  await page.waitForTimeout(400);
  expect(contentReadsWhileHidden).toEqual([]);
  await page.unroute("**/api/platform/content?**");

  // 切到「资料」主视图
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "资料", exact: true })
    .click();

  const rowA = page.locator(".artifact-card").filter({ hasText: "架构演进摘要" });
  const rowB = page.locator(".artifact-card").filter({ hasText: "无项目零散笔记" });
  await expect(rowA).toBeVisible();
  await expect(rowB).toBeVisible();

  // 默认列表态展示单行摘要，且 0 次 GET /api/platform/objects/:id N+1 请求
  await expect(rowA).toContainText("星辰研发项目 · 文档");
  await expect(rowA).toContainText("这是零额外读取就能在资料列表直接展示的摘要预览正文");
  await expect(rowB).not.toContainText("未归项目");
  expect(objectReads.filter((p) => p.includes(docAId) || p.includes(docBId))).toEqual([]);

  // 置顶「无项目零散笔记」（通过更多菜单），应置顶排在第一位
  await page.getByRole("button", { name: "内容操作：无项目零散笔记", exact: true }).click();
  await page.getByRole("button", { name: "置顶", exact: true }).click();
  await expect(page.locator(".artifact-card").first()).toContainText("无项目零散笔记");
  await expect(rowB.locator(".library-pin-mark")).toBeVisible();

  // 收藏「架构演进摘要」（通过卡片快捷星标），在「收藏」视角仅显示收藏项，再点击切回常规列表（无「活跃」按钮）
  await expect(page.getByRole("button", { name: "活跃", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "已置顶", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "收藏：架构演进摘要", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "取消收藏：架构演进摘要", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "收藏", exact: true }).click();
  await expect(rowA).toBeVisible();
  await expect(rowB).toHaveCount(0);
  await page.mouse.move(0, 0);
  await maybeShot(page, "desktop-dark-starred-active");
  await page.getByRole("button", { name: "收藏", exact: true }).click();
  await expect(rowB).toBeVisible();

  await page.mouse.move(0, 0);
  await maybeShot(page, "desktop-dark-list");

  // 验证中等桌面宽度（如 1160x800，主内容区约 900px）筛选栏左右仍在同一行，不折行
  await page.setViewportSize({ width: 1160, height: 800 });
  const leftBox = await page.locator(".library-toolbar-left").boundingBox();
  const rightBox = await page.locator(".library-controls").boundingBox();
  expect(leftBox).not.toBeNull();
  expect(rightBox).not.toBeNull();
  expect(Math.abs(leftBox!.y - rightBox!.y)).toBeLessThan(12);
  await maybeShot(page, "desktop-medium-dark-list");
  await page.setViewportSize({ width: 1440, height: 850 });
  await maybeShot(page, "desktop-wide-dark-list");
  await page.setViewportSize({ width: 1280, height: 800 });

  // 切亮色 & 卡片视图截图检查
  await page.getByLabel("卡片视图", { exact: true }).click();
  await expect(page.locator(".artifact-grid .artifact-card")).toHaveCount(2);
  await maybeShot(page, "desktop-dark-grid");

  await page.emulateMedia({ colorScheme: "light" });
  await page.getByLabel("列表视图", { exact: true }).click();
  await page.mouse.move(0, 0);
  await page.waitForTimeout(150);
  await maybeShot(page, "desktop-light-list");
  await page.getByRole("button", { name: "收藏", exact: true }).click();
  await expect(rowA).toBeVisible();
  await expect(rowB).toHaveCount(0);
  await page.mouse.move(0, 0);
  await maybeShot(page, "desktop-light-starred-active");
  await page.getByRole("button", { name: "收藏", exact: true }).click();
  await expect(rowB).toBeVisible();
  await page.emulateMedia({ colorScheme: "dark" });

  // 搜索人类文档正文关键词（非标题）
  await page.getByLabel("搜索内容", { exact: true }).fill("零额外读取就能在资料列表");
  await expect(rowA).toBeVisible();
  await expect(rowB).toHaveCount(0);
  await maybeShot(page, "desktop-dark-search");
  await page.getByLabel("清除搜索", { exact: true }).click();
  await expect(rowB).toBeVisible();

  // 一键归档「无项目零散笔记」并验证 5 秒撤销 Toast 悬浮定位且不压缩主画布高度
  const canvasHeightBefore = (await page.locator(".workspace-canvas").boundingBox())!.height;
  await page.getByRole("button", { name: "归档：无项目零散笔记", exact: true }).click();
  await expect(rowB).toHaveCount(0);
  const toast = page.locator(".library-undo-toast");
  await expect(toast).toContainText("已归档「无项目零散笔记」");
  await expect(toast).toHaveAttribute("data-kind", "archive");
  await expect(toast).toHaveCSS("position", "fixed");
  const toastBox = (await toast.boundingBox())!;
  expect(toastBox.x).toBeGreaterThanOrEqual(0);
  expect(toastBox.x + toastBox.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  const badgeBox = (await toast.locator(".library-undo-badge").boundingBox())!;
  expect(badgeBox.width).toBeLessThanOrEqual(28);
  expect(badgeBox.height).toBeLessThanOrEqual(28);
  expect(Math.abs(badgeBox.width - badgeBox.height)).toBeLessThanOrEqual(2);
  const undoBtn = toast.getByRole("button", { name: "撤销", exact: true });
  expect((await undoBtn.boundingBox())!.height).toBeLessThanOrEqual(28);
  await expect(toast.locator(".library-undo-progress")).toHaveCSS("animation-duration", "3s");
  const canvasHeightDuring = (await page.locator(".workspace-canvas").boundingBox())!.height;
  expect(Math.abs(canvasHeightDuring - canvasHeightBefore)).toBeLessThanOrEqual(0.5);
  await undoBtn.click();
  await expect(rowB).toBeVisible();

  // 归档两项，切到「已归档」体验空间排序 + 批量彻底删除
  await page.getByRole("button", { name: "归档：无项目零散笔记", exact: true }).click();
  await expect(rowB).toHaveCount(0);
  await page.getByRole("button", { name: "归档：架构演进摘要", exact: true }).click();
  await expect(rowA).toHaveCount(0);

  await page.getByRole("button", { name: "已归档", exact: true }).click();
  await expect(rowA).toBeVisible();
  await expect(rowB).toBeVisible();
  await page.getByLabel("内容排序", { exact: true }).selectOption("size");
  // docA 正文更长，按占用空间降序应排在前面
  await expect(page.locator(".artifact-card").first()).toContainText("架构演进摘要");

  // 勾选全选，展示批量操作条，并验证自定义复选框采用 appearance: none（不显示原生灰底）
  const selectAllArchived = page.getByLabel("全选当前已归档资料", { exact: true });
  await expect(selectAllArchived).toHaveCSS("appearance", "none");
  await selectAllArchived.check();
  await expect(page.locator(".library-batch-bar")).toContainText("已选 2 项");
  await maybeShot(page, "desktop-dark-archived-batch");

  // 恢复 docB，保留 docA 做彻底删除弹窗确认
  await page.getByRole("button", { name: "恢复：无项目零散笔记", exact: true }).click();
  await expect(rowB).toHaveCount(0);

  // 点击单条彻底删除并校验弹窗可访问性及取消默认聚焦
  await page.getByRole("button", { name: "彻底删除：架构演进摘要", exact: true }).click();
  const purgeDialog = page.getByRole("dialog", { name: "彻底删除资料" });
  await expect(purgeDialog).toBeVisible();
  await expect(purgeDialog.getByRole("button", { name: "取消", exact: true })).toBeFocused();
  await expect(purgeDialog).toContainText("预计释放存储空间");
  await expect(purgeDialog).toContainText("占位记录");
  await maybeShot(page, "desktop-dark-purge-dialog");

  await page.getByRole("button", { name: "彻底删除", exact: true }).click();
  await expect(rowA).toHaveCount(0);
  await expect(page.getByText("归档箱是空的", { exact: true })).toBeVisible();
  // 彻底删除后，对应归档的撤销提示也应立即清除
  await expect(page.locator(".library-undo-toast")).toHaveCount(0);
  await maybeShot(page, "desktop-dark-archived-empty");

  // 再次点击「已归档」切回常规资料，验证 390px 窄屏无横向溢出
  await page.getByRole("button", { name: "已归档", exact: true }).click();
  await expect(rowB).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await maybeShot(page, "mobile-390-dark-list");
  const overflowX = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflowX).toBeLessThanOrEqual(1);

  expect(errors).toEqual([]);
  expect(apiErrors).toEqual([]);
  void taskId;
});

test("多格式按钮/拖拽导入与 ProjectHub 内嵌资料 AI 起草回归校验", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");

  const client = await conversationClient(page);
  const projectId = randomUUID();
  await client.createProject("导入与起草测试项目", randomUUID(), projectId);
  await page.reload();

  // 进入「资料」导入 .md 与 .png（无项目筛选时应自动落入无项目 desk）
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "资料", exact: true })
    .click();

  await page.getByLabel("选择要导入的文件", { exact: true }).setInputFiles([
    {
      name: "会议纪要.md",
      mimeType: "text/markdown",
      buffer: Buffer.from("# 周会\n\n确认 M2 发布节点。", "utf8"),
    },
    {
      name: "结构草图.png",
      mimeType: "image/png",
      buffer: TINY_PNG,
    },
  ]);

  await expect(
    page.locator(".artifact-card").filter({ hasText: "会议纪要" }),
  ).toBeVisible();
  await expect(
    page.locator(".artifact-card").filter({ hasText: "结构草图" }),
  ).toBeVisible();

  // 在「资料」页直接拖入文件，只导入资料库、绝不弹出输入框或上传为会话附件
  const collapseBtn = page.getByRole("button", {
    name: "收起 AI 输入框",
    exact: true,
  });
  if (await collapseBtn.isVisible()) {
    await collapseBtn.click();
  }
  const attachmentUploads: string[] = [];
  page.on("request", (req) => {
    if (req.method() === "POST" && req.url().includes("/api/platform/uploads")) {
      attachmentUploads.push(req.url());
    }
  });
  await expect(page.getByLabel("AI 输入内容")).toHaveCount(0);
  await page.locator(".library-collection").evaluate((el) => {
    const data = new DataTransfer();
    data.items.add(
      new File(["# 拖拽资料\n\n仅导入资料，不触发消息附件。"], "拖拽资料笔记.md", {
        type: "text/markdown",
      }),
    );
    el.dispatchEvent(
      new DragEvent("dragenter", {
        dataTransfer: data,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  await expect(page.locator(".library-drop-overlay")).toBeVisible();
  await expect(page.locator(".composer-drop-hint-content")).toHaveCount(0);

  await page.locator(".library-collection").evaluate((el) => {
    const data = new DataTransfer();
    data.items.add(
      new File(["# 拖拽资料\n\n仅导入资料，不触发消息附件。"], "拖拽资料笔记.md", {
        type: "text/markdown",
      }),
    );
    el.dispatchEvent(
      new DragEvent("drop", {
        dataTransfer: data,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  await expect(
    page.locator(".artifact-card").filter({ hasText: "拖拽资料笔记" }),
  ).toBeVisible();
  await expect(page.getByLabel("AI 输入内容")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /移除附件/ })).toHaveCount(0);
  expect(attachmentUploads).toEqual([]);

  // 打开项目主页 -> 「资料」Tab -> 点击「AI 起草」，校验落入文档起草而非事项
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "导入与起草测试项目", exact: true })
    .click();
  const hub = page.locator(".project-hub");
  await hub.getByRole("tab", { name: /^资料/ }).click();
  await maybeShot(page, "project-hub-library-tab");

  await hub.getByRole("button", { name: "让 Morphz 起草", exact: true }).click();
  await expect(page.locator(".composer-scope-trigger:visible")).toHaveText(
    "起草文档",
  );
});
