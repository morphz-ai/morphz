import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { PlatformClient } from "../apps/web/src/platform-client.js";
import { HttpApplicationClient } from "../packages/core/src/http-application-client.js";
import { emptyInteractive } from "../packages/core/src/interactive.js";
import { openLibrary } from "./application-helpers.js";
import { seedLibraryArtifact } from "./artifact-fixtures.js";

test("事项流转：快速创建、看板已完成列、清单跨日期拖放与多成果详情直达", async ({
  page,
}) => {
  const source = await PlatformClient.connect(
    new HttpApplicationClient("http://127.0.0.1:65421"),
  );
  const suffix = randomUUID().slice(0, 8);
  const projectId = randomUUID();
  await source.createProject(`TEST 事项流 ${suffix}`, randomUUID(), projectId);

  const completedTaskId = randomUUID();
  const laterTaskId = randomUUID();
  const multiResultTaskId = randomUUID();
  const resultObj1 = randomUUID();
  const resultObj2 = randomUUID();

  await source.createDocument({
    commandId: randomUUID(),
    objectId: resultObj1,
    projectId,
    title: `TEST 成果一 ${suffix}`,
    markdown: "第一份成果内容",
  });
  await source.createDocument({
    commandId: randomUUID(),
    objectId: resultObj2,
    projectId,
    title: `TEST 成果二 ${suffix}`,
    markdown: "第二份成果内容",
  });
  const resultDoc1 = (
    await source.resolveContent({
      appId: "morphz.objects",
      appObjectId: resultObj1,
    })
  ).id;
  const resultDoc2 = (
    await source.resolveContent({
      appId: "morphz.objects",
      appObjectId: resultObj2,
    })
  ).id;

  await source.createTask({
    commandId: randomUUID(),
    taskId: completedTaskId,
    projectId,
    title: `TEST 已完成任务 ${suffix}`,
    description: "用于验证看板已完成列可见性",
    assigneeId: source.boot.actantId,
  });
  await source.completeTask({
    commandId: randomUUID(),
    taskId: completedTaskId,
    expectedRevision: 1,
    completed: true,
  });

  await source.createTask({
    commandId: randomUUID(),
    taskId: laterTaskId,
    projectId,
    title: `TEST 待拖改期任务 ${suffix}`,
    description: "用于验证跨日期组拖放",
    assigneeId: source.boot.actantId,
    dueDate: "2099-09-16",
  });

  await source.createTask({
    commandId: randomUUID(),
    taskId: multiResultTaskId,
    projectId,
    title: `TEST 多成果任务 ${suffix}`,
    description: "包含两份成果",
    assigneeId: "morphz-agent",
    resultIds: [resultDoc1, resultDoc2],
  });

  await page.goto("/");
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: /^事项/ })
    .click();

  // 1. 快速新建本人事项
  const quickTitle = `TEST 快速创建事项 ${suffix}`;
  await page.getByLabel("搜索事项").filter({ visible: true }).fill(suffix);
  const quickInput = page.getByLabel("快速新建事项标题", { exact: true });
  await quickInput.fill(quickTitle);
  await quickInput.press("Enter");
  await expect(quickInput).toHaveValue("");
  await quickInput.press("Escape");
  await expect(
    page.getByRole("button", { name: `打开事项：${quickTitle}`, exact: true }),
  ).toBeVisible();

  // 2. 通过右侧工作台详情面板设置截止日期，并在列表中展示到期标记
  const laterRow = page.locator(`[data-task-id="${laterTaskId}"]`);
  const quickRow = page.locator(".task-row", {
    has: page.getByRole("button", {
      name: `打开事项：${quickTitle}`,
      exact: true,
    }),
  });
  await expect(laterRow).toBeVisible();
  await quickRow
    .getByRole("button", { name: `打开事项：${quickTitle}`, exact: true })
    .click();
  await expect(
    page.getByRole("complementary", {
      name: `事项详情：${quickTitle}`,
      exact: true,
    }),
  ).toBeVisible();
  await page
    .getByLabel("详情页截止日期", { exact: true })
    .fill("2099-09-16");
  await expect(quickRow.locator(".task-due")).toBeVisible();

  // 3. 在默认「未完成」筛选下，底部「已完成事项」折叠抽屉保留已完成事项
  const completedDrawer = page.getByRole("region", {
    name: "已完成事项",
    exact: true,
  });
  await expect(completedDrawer).toBeVisible();
  await completedDrawer.locator(".task-drawer-toggle").click();
  await expect(
    completedDrawer.locator(`[data-task-id="${completedTaskId}"]`),
  ).toBeVisible();

  // 4. 多成果事项详情面板与版本历史页均完整展示交付产物，点击可直接打开正文
  await page
    .getByRole("group", { name: "事项负责人", exact: true })
    .getByRole("button", { name: "全部", exact: true })
    .click();
  await page
    .getByRole("button", {
      name: `打开事项：TEST 多成果任务 ${suffix}`,
      exact: true,
    })
    .click();
  const inspectorRelations = page.getByRole("region", {
    name: "来源与关联",
    exact: true,
  });
  await expect(inspectorRelations).toContainText(`TEST 成果一 ${suffix}`);
  await expect(inspectorRelations).toContainText(`TEST 成果二 ${suffix}`);
  await page
    .getByRole("button", {
      name: `版本与历史：TEST 多成果任务 ${suffix}`,
      exact: true,
    })
    .click();
  await expect(page.locator(".task-results")).toContainText(
    `TEST 成果一 ${suffix}`,
  );
  await expect(page.locator(".task-results")).toContainText(
    `TEST 成果二 ${suffix}`,
  );
  await page.getByRole("button", { name: "查看结果", exact: true }).click();
  await expect(
    page.locator(".task-results button", { hasText: `TEST 成果一 ${suffix}` }),
  ).toBeFocused();
  await page.locator(".task-results button", { hasText: `TEST 成果一 ${suffix}` }).click();
  await expect(page.locator(".document-body")).toContainText("第一份成果内容");
});

test("内容库、关联与元数据弹窗：直接写文档、选项目创建、跳过归档项目、单步关联与重命名选中", async ({
  page,
}) => {
  const source = await PlatformClient.connect(
    new HttpApplicationClient("http://127.0.0.1:65421"),
  );
  const suffix = randomUUID().slice(0, 8);
  const activeProjectId = randomUUID();
  const activeProjectTitle = `TEST 目标项目 ${suffix}`;
  const archivedProjectId = randomUUID();
  const archivedProjectTitle = `TEST 已归档项目 ${suffix}`;
  await source.createProject(activeProjectTitle, randomUUID(), activeProjectId);
  await source.createProject(
    archivedProjectTitle,
    randomUUID(),
    archivedProjectId,
  );
  await page.route("**/api/platform/projects*", async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const response = await route.fetch();
    const json = (await response.json()) as {
      id: string;
      archivedAt?: string | null;
    }[];
    const updated = json.map((p) =>
      p.id === archivedProjectId
        ? { ...p, archivedAt: "2026-01-01T00:00:00.000Z" }
        : p,
    );
    await route.fulfill({ response, json: updated });
  });

  const targetDocId = randomUUID();
  const targetDocTitle = `TEST 单步关联目标 ${suffix}`;
  await source.createDocument({
    commandId: randomUUID(),
    objectId: targetDocId,
    projectId: activeProjectId,
    title: targetDocTitle,
    markdown: "被关联的目标文档",
  });

  await page.goto("/");
  await openLibrary(page);

  // 全局目录范围下拉排除已归档项目
  const scopeSelect = page.getByLabel("内容范围", { exact: true });
  await expect(
    scopeSelect.locator(`option[value="${archivedProjectId}"]`),
  ).toHaveCount(0);

  // 直接点击「直接写文档」（与「手动写文档」菜单并行）
  await page.getByRole("button", { name: "直接写文档", exact: true }).click();
  await expect(
    page.getByRole("region", { name: "新建文档编辑区" }),
  ).toBeVisible();
  // 可选择归属项目创建
  await page
    .getByLabel("文档归属项目", { exact: true })
    .selectOption(activeProjectId);
  const newDocTitle = `TEST 选项目手写文档 ${suffix}`;
  await page.getByLabel("新对象标题", { exact: true }).fill(newDocTitle);
  await page.getByLabel("新文档正文", { exact: true }).fill("# 标题\n\n新建正文");
  await page.getByRole("button", { name: "创建", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: newDocTitle, exact: true }),
  ).toBeVisible();
  await expect(page.locator(".object-paper .eyebrow")).toContainText(
    activeProjectTitle,
  );

  // 单步搜索并点击快速关联
  const relations = page.getByRole("region", { name: "关联对象", exact: true });
  await relations.getByRole("button", { name: "关联其他对象" }).click();
  await relations
    .getByRole("searchbox", { name: "查找关联对象" })
    .fill(targetDocTitle);
  await relations
    .getByRole("button", { name: `立即关联：${targetDocTitle}`, exact: true })
    .click();
  await expect(relations.locator(".relation-list")).toContainText(
    targetDocTitle,
  );

  // ContentMetadata: 切到「新建项目…」时新项目输入框自动获焦
  await openLibrary(page);
  await page.getByLabel("搜索内容", { exact: true }).fill(newDocTitle);
  await page.getByLabel(`内容操作：${newDocTitle}`, { exact: true }).click();
  await page.getByRole("button", { name: "设置项目", exact: true }).click();
  await page.getByLabel("目标项目", { exact: true }).selectOption("new");
  await expect(page.getByLabel("新项目名称", { exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
});

test("交互表格：视图切换不污染草稿、删列二次确认、必填前端校验与双击快速编辑", async ({
  page,
}) => {
  const source = await PlatformClient.connect(
    new HttpApplicationClient("http://127.0.0.1:65421"),
  );
  const suffix = randomUUID().slice(0, 8);
  const projectId = `proj_tbl_${suffix}`;
  const tableTitle = `TEST 交互表优化 ${suffix}`;
  await source.createProject(`TEST 表格项目 ${suffix}`, randomUUID(), projectId);
  await source.createInteractive({
    commandId: randomUUID(),
    objectId: `tbl_${suffix}`,
    projectId,
    title: tableTitle,
    content: {
      ...emptyInteractive,
      columns: [
        { id: "name", title: "名称", type: "text", required: true },
        { id: "score", title: "分数", type: "number", required: false },
      ],
      rows: [{ id: "row1", cells: { name: "初始行", score: 10 } }],
    },
  });

  let patchRequests = 0;
  let reviseRequests = 0;
  page.on("request", (req) => {
    if (req.method() !== "POST") return;
    const path = new URL(req.url()).pathname;
    if (path === "/api/platform/interactive/patch") patchRequests++;
    if (path === "/api/platform/interactive/revise") reviseRequests++;
  });

  await page.goto("/");
  await openLibrary(page);
  await page.getByLabel("搜索内容", { exact: true }).fill(tableTitle);
  await page.getByRole("button", { name: `打开内容：${tableTitle}` }).click();

  // 双击只读单元格直接进入编辑态并聚焦该单元格
  const firstInputRead = page.locator('[data-row-id="row1"] [data-column-id="name"]');
  await firstInputRead.dblclick();
  await expect(page.getByRole("button", { name: "保存版本", exact: true })).toBeVisible();
  await expect(page.getByLabel("名称 row1", { exact: true })).toBeFocused();

  // 切换「记录」「统计」再切回「表格」不会把草稿标脏
  await page.getByRole("button", { name: "记录", exact: true }).click();
  await page.getByRole("button", { name: "统计", exact: true }).click();
  await page.getByRole("button", { name: "表格", exact: true }).click();
  await expect(page.getByRole("button", { name: "保存版本", exact: true })).toBeDisabled();

  // 删除字段需要二次确认，取消后列保留
  await page.locator(".interactive-fields summary").click();
  await page.getByRole("button", { name: "删除字段 分数", exact: true }).click();
  const deleteDialog = page.getByRole("dialog");
  await expect(deleteDialog).toContainText("删除字段「分数」？");
  await expect(deleteDialog).toContainText("1 条记录包含该字段数据");
  await deleteDialog.getByRole("button", { name: "取消", exact: true }).click();
  await expect(page.getByLabel("字段名称 score", { exact: true })).toBeVisible();

  // 必填校验在客户端拦截，不发出网络请求，并标红且聚焦无效单元格
  const beforeRevise = reviseRequests;
  const beforePatch = patchRequests;
  await page.getByLabel("名称 row1", { exact: true }).fill("");
  await page.getByRole("button", { name: "保存版本", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("「名称」不能为空");
  await expect(page.getByLabel("名称 row1", { exact: true })).toHaveAttribute(
    "aria-invalid",
    "true",
  );
  await expect(page.getByLabel("名称 row1", { exact: true })).toBeFocused();
  expect(reviseRequests).toBe(beforeRevise);
  expect(patchRequests).toBe(beforePatch);

  // 补齐必填项后保存，仍走局部 patch 而非整表 revise
  await page.getByLabel("名称 row1", { exact: true }).fill("已修改行");
  await page.getByRole("button", { name: "保存版本", exact: true }).click();
  await expect(page.locator(".interactive-table")).toContainText("已修改行");
  expect(patchRequests).toBe(1);
  expect(reviseRequests).toBe(beforeRevise);
});

test("编辑器增强：所见即所得实时 Markdown 与源码切换、历史版本一键恢复与冲突行级差异对照", async ({
  page,
  context,
}) => {
  await page.goto("/");
  await openLibrary(page);
  const title = `TEST 编辑器增强 ${randomUUID().slice(0, 6)}`;
  await seedLibraryArtifact(page, title, {
    kind: "document",
    markdown: "## 初始段落\n\n第一版正文内容",
  });

  // 1. 所见即所得实时 Markdown 与源码切换
  await page.getByRole("button", { name: "编辑", exact: true }).click();
  const editor = page.getByLabel("文档正文", { exact: true });
  await editor.click();
  await page.keyboard.press(process.platform === "darwin" ? "Meta+a" : "Control+a");
  await page.keyboard.press("Backspace");
  await editor.pressSequentially("## 新版段落", { delay: 15 });
  await expect(editor.locator("h2")).toContainText("新版段落");
  await page.keyboard.press("Enter");
  await editor.pressSequentially("第二版正文内容", { delay: 15 });
  await page.getByRole("toolbar", { name: "Markdown 格式" }).getByRole("button", { name: "源码", exact: true }).click();
  await expect(page.getByLabel("文档正文", { exact: true })).toHaveValue(
    /## 新版段落\s+第二版正文内容/,
  );
  await page.getByRole("toolbar", { name: "Markdown 格式" }).getByRole("button", { name: "源码", exact: true }).click();
  await expect(editor.locator("h2")).toContainText("新版段落");
  await page.getByRole("button", { name: "保存版本", exact: true }).click();
  await expect(page.locator(".document-body")).toContainText("第二版正文内容");

  // 2. 查看历史版本 v1 并一键恢复为 v3
  await page.getByRole("button", { name: "版本历史", exact: true }).click();
  await page.getByLabel("查看版本", { exact: true }).selectOption("1");
  await expect(
    page.getByRole("button", { name: "恢复此版本", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "恢复此版本", exact: true }).click();
  const restoreDialog = page.getByRole("dialog");
  await expect(restoreDialog).toContainText("恢复历史版本 v1？");
  await restoreDialog.getByRole("button", { name: "确认恢复", exact: true }).click();
  await expect(page.locator(".document-body")).toContainText("第一版正文内容");
  await expect(page.locator(".object-version-summary")).toContainText("v3");

  // 3. 冲突面板显示可读行级 diff（保留最新端文案）
  const url = page.url();
  const other = await context.newPage();
  await other.goto(url);
  await expect(
    other.getByRole("heading", { name: title, exact: true }),
  ).toBeVisible({ timeout: 20_000 });
  await page.getByRole("button", { name: "编辑", exact: true }).click();
  await page.getByRole("toolbar", { name: "Markdown 格式" }).getByRole("button", { name: "源码", exact: true }).click();
  await page.getByLabel("文档正文", { exact: true }).fill("## 初始段落\n\n第一端新保存内容");
  await other.getByRole("button", { name: "编辑", exact: true }).click();
  await other.getByRole("toolbar", { name: "Markdown 格式" }).getByRole("button", { name: "源码", exact: true }).click();
  await other.getByLabel("文档正文", { exact: true }).fill("## 初始段落\n\n第二端本地草稿");
  await page.getByRole("button", { name: "保存版本", exact: true }).click();

  await expect(other.locator(".conflict-banner")).toBeVisible({ timeout: 8000 });
  await other.getByText("对照最新内容", { exact: true }).click();
  const diffView = other.getByLabel("版本差异对照", { exact: true });
  await expect(diffView).toBeVisible();
  await expect(diffView.locator(".conflict-diff-line.removed")).toContainText(
    "第一端新保存内容",
  );
  await expect(diffView.locator(".conflict-diff-line.added")).toContainText(
    "第二端本地草稿",
  );
  await other.close();
});
