import { randomUUID } from "node:crypto";
import { test, expect, conversationClient } from "./project-conversation-fixture.js";

test("资料多原因关联、图谱单边聚合、抽屉增删改、筛选、按需静默与深浅/窄屏适配", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));

  await page.emulateMedia({ colorScheme: "dark" });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");

  const client = await conversationClient(page);
  await client.ensurePersonalSpaces();

  const p1Id = randomUUID();
  const p2Id = randomUUID();
  await client.createProject("图谱主项目", randomUUID(), p1Id);
  await client.createProject("图谱跨项目", randomUUID(), p2Id);

  const objA = randomUUID();
  const objB = randomUUID();
  const objC = randomUUID();

  await client.createDocument({
    commandId: randomUUID(),
    objectId: objA,
    projectId: p1Id,
    title: "实验设计核心方案",
    markdown: "# 实验设计核心方案\n\n探讨图谱单边聚合与多原因关联。",
  });
  await client.createDocument({
    commandId: randomUUID(),
    objectId: objB,
    projectId: p2Id,
    title: "性能基线测评报告",
    markdown: "# 性能基线测评报告\n\n包含延迟实测与边界条件内存开销数据。",
  });
  await client.createDocument({
    commandId: randomUUID(),
    objectId: objC,
    projectId: p1Id,
    title: "独立背景备忘录",
    markdown: "# 独立背景备忘录\n\n初始处于孤立状态的背景笔记。",
  });

  // 同时导入一本阅读器读物（kind = "publication"），验证真实读物节点可通过图谱校验并展示
  const boot = (await (
    await page.request.get("/api/platform/bootstrap")
  ).json()) as { csrfToken: string };
  const origin = new URL(page.url()).origin;
  const pubRes = await page.request.post("/api/import/reading", {
    headers: {
      Origin: origin,
      "X-Morphz-Token": boot.csrfToken,
      "X-Command-Id": randomUUID(),
      "X-Project-Id": p1Id,
      "X-Source-Path": encodeURIComponent("扩展参考读物.md"),
    },
    data: Buffer.from("# 扩展参考读物\n\n验证 publication 类型节点可正常入图。", "utf8"),
  });
  expect(pubRes.ok(), await pubRes.text()).toBeTruthy();

  const docAId = (
    await client.resolveContent({ appId: "morphz.objects", appObjectId: objA })
  ).id;
  const docBId = (
    await client.resolveContent({ appId: "morphz.objects", appObjectId: objB })
  ).id;

  await client.linkWork({
    commandId: randomUUID(),
    fromId: docAId,
    toId: docBId,
    kind: "supports",
    reason: "实测延迟指标支撑了方案设计",
  });
  await client.linkWork({
    commandId: randomUUID(),
    fromId: docBId,
    toId: docAId,
    kind: "contradicts",
    reason: "边界条件下存在内存冲突问题",
  });

  await page.reload();
  await expect(page.getByRole("navigation", { name: "主导航" })).toBeVisible({
    timeout: 20_000,
  });
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "资料", exact: true })
    .click();

  // 1. 验证文档详情 ObjectRelations 分组显示数量徽标 2 及内联编辑持久化
  await page.getByRole("button", { name: "打开内容：实验设计核心方案" }).click();
  const relationsRegion = page.getByRole("region", { name: "关联对象" });
  await expect(relationsRegion).toBeVisible();
  const groupCard = relationsRegion.locator(".relation-group-card", {
    hasText: "性能基线测评报告",
  });
  await expect(groupCard).toBeVisible();
  await expect(groupCard.locator(".relation-group-count")).toHaveText("2");
  await expect(groupCard).toContainText("实测延迟指标支撑了方案设计");
  await expect(groupCard).toContainText("边界条件下存在内存冲突问题");

  await groupCard
    .getByRole("button", { name: "编辑关联原因：实测延迟指标支撑了方案设计" })
    .click();
  await groupCard
    .getByRole("textbox", { name: "编辑关联原因" })
    .fill("实测首屏延迟下降 42% 支撑方案");
  await groupCard.getByRole("button", { name: "保存", exact: true }).click();
  await expect(groupCard).toContainText("实测首屏延迟下降 42% 支撑方案");

  await page.reload();
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "资料", exact: true })
    .click();

  // 1b. 验证顶栏不出现冗余「列表/图谱」胶囊，统一使用筛选栏右侧 .layout-switch 切换列表/卡片/图谱
  const graphRequests: string[] = [];
  const directoryRequests: string[] = [];
  page.on("request", (req) => {
    if (req.method() !== "GET") return;
    const url = new URL(req.url());
    if (url.pathname === "/api/platform/content/graph") {
      graphRequests.push(url.pathname + url.search);
    } else if (url.pathname === "/api/platform/content") {
      directoryRequests.push(url.pathname + url.search);
    }
  });

  await expect(page.getByRole("tablist", { name: "资料视图" })).toHaveCount(0);
  await page.getByRole("button", { name: "图谱视图", exact: true }).click();
  await expect(page.getByTestId("library-graph-view")).toBeVisible();
  await expect.poll(() => graphRequests.length).toBeGreaterThanOrEqual(1);
  const firstGraphCount = graphRequests.length;
  await page
    .getByTestId("library-graph-view")
    .getByRole("button", { name: "卡片视图", exact: true })
    .click();
  await expect(page.getByTestId("library-graph-view")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "图谱视图", exact: true })).toBeVisible();

  // 2. 从筛选栏 .layout-switch 切回「图谱视图」并验证缓存命中（零重复请求）与健康空闲静默
  await page.getByRole("button", { name: "图谱视图", exact: true }).click();

  const graphView = page.getByTestId("library-graph-view");
  await expect(graphView).toBeVisible();
  expect(graphRequests.length).toBe(firstGraphCount);

  const canvasBox = await graphView.locator("canvas").boundingBox();
  expect(canvasBox).not.toBeNull();
  expect(canvasBox!.width).toBeGreaterThan(200);
  expect(canvasBox!.height).toBeGreaterThan(200);

  // 验证透明元信息行统计（4 资料 · 2 关联）
  const stats = graphView.getByLabel("图谱统计指标");
  await expect(stats).toContainText("4 资料");
  await expect(stats).toContainText("2 关联");
  await expect(stats).not.toContainText("条原因");
  await expect(stats).not.toContainText("组连线");

  // 等待健康空闲 800ms：图谱模式下目录请求为 0，图谱请求也不重复增长
  const settledGraphCount = graphRequests.length;
  const settledDirCount = directoryRequests.length;
  await page.waitForTimeout(800);
  expect(graphRequests.length).toBe(settledGraphCount);
  expect(directoryRequests.length).toBe(settledDirCount);

  // 3. 通过图内搜索原因打开聚合连线详情抽屉，并完成增/改/删全链路
  const searchInput = graphView.getByRole("searchbox", {
    name: "搜索图谱节点或原因",
  });
  await searchInput.click();
  await searchInput.fill("内存冲突");

  const popover = graphView.getByRole("region", { name: "图谱搜索结果" });
  await expect(popover).toBeVisible();
  await popover
    .getByRole("button", { name: /实验设计核心方案|性能基线测评报告/ })
    .first()
    .click();

  const inspector = graphView.getByRole("complementary", {
    name: "关联图谱详情",
  });
  await expect(inspector).toBeVisible();
  await expect(inspector.locator(".library-graph-count-badge")).toHaveText("2");
  await expect(inspector).not.toContainText("条原因");
  await expect(inspector).toContainText("跨项目");
  await expect(inspector).toContainText("实测首屏延迟下降 42% 支撑方案");
  await expect(inspector).toContainText("边界条件下存在内存冲突问题");
  const countBox = await inspector.locator(".library-graph-count-badge").boundingBox();
  const kindBox = await inspector.locator(".relation-kind-pill").first().boundingBox();
  expect(countBox).not.toBeNull();
  expect(kindBox).not.toBeNull();
  expect(countBox!.height).toBeLessThanOrEqual(26);
  expect(kindBox!.height).toBeLessThanOrEqual(26);

  // 补充第 3 条关联（extends）
  await inspector
    .getByRole("combobox", { name: "补充关联类型" })
    .selectOption("extends");
  await inspector
    .getByRole("textbox", { name: "补充关联原因" })
    .fill("第三条原因：补充了异步指标延伸维度");
  await inspector.getByRole("button", { name: "添加", exact: true }).click();
  await expect(inspector.locator(".library-graph-count-badge")).toHaveText("3");
  await expect(inspector).toContainText("第三条原因：补充了异步指标延伸维度");
  await expect(stats).toContainText("3 关联");

  // 内联编辑其中一条
  await inspector
    .getByRole("button", {
      name: "编辑原因：第三条原因：补充了异步指标延伸维度",
    })
    .click();
  await inspector
    .getByRole("textbox", { name: "修改关联原因" })
    .fill("第三条原因：已核对完成");
  await inspector.getByRole("button", { name: "保存", exact: true }).click();
  await expect(inspector).toContainText("第三条原因：已核对完成");

  // 移除该条关联，回落 2
  await inspector
    .getByRole("button", { name: "移除原因：第三条原因：已核对完成" })
    .click();
  await expect(inspector.locator(".library-graph-count-badge")).toHaveText("2");
  await expect(stats).toContainText("2 关联");
  await inspector.getByRole("button", { name: "关闭详情" }).click();
  await expect(inspector).toBeHidden();

  // 4. 类型筛选 & 未关联开关
  await graphView
    .getByRole("tablist", { name: "按关联类型筛选" })
    .getByRole("tab", { name: "冲突" })
    .click();
  await expect(stats).toContainText("1 关联");

  await graphView.getByRole("button", { name: "未关联", exact: true }).click();
  await expect(stats).toContainText("2 资料");

  await graphView
    .getByRole("tablist", { name: "按关联类型筛选" })
    .getByRole("tab", { name: "全部" })
    .click();
  await graphView.getByRole("button", { name: "未关联", exact: true }).click();
  await expect(stats).toContainText("4 资料");

  // 5. 新建资料关联弹窗
  await graphView.getByRole("button", { name: "新建资料关联" }).click();
  const dialog = page.getByRole("dialog", { name: "新建资料关联" });
  await expect(dialog).toBeVisible();
  await dialog
    .getByRole("combobox", { name: "选择源资料" })
    .selectOption({ label: "实验设计核心方案（图谱主项目）" });
  await dialog
    .getByRole("combobox", { name: "选择目标资料" })
    .selectOption({ label: "独立背景备忘录（图谱主项目）" });
  await dialog
    .getByRole("combobox", { name: "选择关联类型" })
    .selectOption("derives_from");
  await dialog
    .getByRole("textbox", { name: "填写关联原因" })
    .fill("核心方案概念派生自该备忘录");
  await dialog.getByRole("button", { name: "建立关联", exact: true }).click();

  await expect(inspector).toBeVisible();
  await expect(inspector).toContainText("核心方案概念派生自该备忘录");
  await expect(stats).toContainText("3 关联");

  // 6. 亮暗切换 & 390px 窄屏无横向溢出
  await page.emulateMedia({ colorScheme: "light" });
  await page.waitForTimeout(150);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(150);
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflow).toBeLessThanOrEqual(1);
  expect(pageErrors).toEqual([]);
});
