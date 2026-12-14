import { randomUUID } from "node:crypto";
import {
  conversationClient,
  expect,
  test,
} from "./project-conversation-fixture.js";

test("云端远距高延迟下：即时点击反馈、140ms防闪烁浮层、顶栏进度条、骨架屏、零v1回溯RTT与视图缓存命中", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");

  const client = await conversationClient(page);
  await client.ensurePersonalSpaces();

  const projectId = randomUUID();
  await client.createProject("云端性能测试项目", randomUUID(), projectId);

  const objA = randomUUID();
  const objB = randomUUID();
  await client.createDocument({
    commandId: randomUUID(),
    objectId: objA,
    projectId,
    title: "云端性能测试文档A",
    markdown: "# 云端性能测试文档A\n\n第一版正文内容。",
  });
  const docAContent = await client.resolveContent({
    appId: "morphz.objects",
    appObjectId: objA,
  });
  // 升至 revision 2，用于验证打开非 v1 文档时不再额外请求 versions?beforeRevision=2
  await client.reviseDocument({
    commandId: randomUUID(),
    contentId: docAContent.id,
    expectedRevision: 1,
    title: "云端性能测试文档A",
    markdown: "# 云端性能测试文档A\n\n第二版更新后的正文内容。",
  });

  await client.createDocument({
    commandId: randomUUID(),
    objectId: objB,
    projectId,
    title: "云端性能测试文档B",
    markdown: "# 云端性能测试文档B\n\n用于验证关联与图谱缓存。",
  });
  const docBContent = await client.resolveContent({
    appId: "morphz.objects",
    appObjectId: objB,
  });

  await client.linkWork({
    commandId: randomUUID(),
    fromId: docAContent.id,
    toId: docBContent.id,
    kind: "supports",
    reason: "实测云端加载延迟优化",
  });

  // 注入 350ms 模拟云端 RTT（放行长连接/流）并统计真实 GET 请求
  const inflightGetCounts = new Map<string, number>();
  let maxConcurrentDuplicateGet = 0;
  const requestedUrls: string[] = [];

  await page.route("**/api/**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const key = `${req.method()} ${url.pathname}${url.search}`;
    if (req.method() === "GET" && !url.pathname.includes("/stream")) {
      requestedUrls.push(url.pathname + url.search);
      const nextCount = (inflightGetCounts.get(key) ?? 0) + 1;
      inflightGetCounts.set(key, nextCount);
      if (nextCount > maxConcurrentDuplicateGet) {
        maxConcurrentDuplicateGet = nextCount;
      }
      await new Promise((resolve) => setTimeout(resolve, 350));
      inflightGetCounts.set(key, Math.max(0, (inflightGetCounts.get(key) ?? 1) - 1));
    }
    await route.continue();
  });

  // 1. 冷加载「资料」：应显示骨架屏，并在加载完成后显示文档
  await page
    .getByRole("navigation", { name: "主导航", exact: true })
    .getByRole("button", { name: "资料", exact: true })
    .click();

  await expect(
    page.locator(".library-skeleton-grid, .library-skeleton-list"),
  ).toBeVisible();

  const openDocAButton = page.getByRole("button", {
    name: "打开内容：云端性能测试文档A",
    exact: true,
  });
  await expect(openDocAButton).toBeVisible({ timeout: 15_000 });
  const docACard = page.locator("article.artifact-card").filter({
    has: openDocAButton,
  });

  // 2. 点击打开 rev 2 文档：0ms data-opening + 顶栏进度条；>140ms 出现防闪烁打开浮层；零 versions?beforeRevision=2
  const beforeOpenRequestCount = requestedUrls.length;
  await openDocAButton.click();

  await expect(docACard).toHaveAttribute("data-opening", "true", {
    timeout: 1000,
  });
  await expect(page.locator(".topbar-progress")).toBeVisible({ timeout: 1000 });

  const openingSheet = page.locator(".workspace-opening-sheet");
  await expect(openingSheet).toBeVisible({ timeout: 2000 });
  await expect(openingSheet).toContainText("正在打开「云端性能测试文档A」");

  await expect(page.locator("article.object-paper")).toContainText(
    "第二版更新后的正文内容。",
    { timeout: 15_000 },
  );
  await expect(openingSheet).toHaveCount(0);
  await expect(page.locator(".topbar-progress")).toHaveCount(0);

  const openDocRequests = requestedUrls.slice(beforeOpenRequestCount);
  expect(
    openDocRequests.filter((u) => u.includes("beforeRevision=2")),
  ).toEqual([]);
  expect(maxConcurrentDuplicateGet).toBe(1);

  // 返回资料列表
  await page
    .getByRole("navigation", { name: "主导航", exact: true })
    .getByRole("button", { name: "资料", exact: true })
    .click();
  await expect(openDocAButton).toBeVisible({ timeout: 10_000 });

  // 3. 打开项目主页：/understanding 请求为 0（复用 /overview），切走再切回命中 projectOverviewCache
  const nav = page.getByRole("navigation", { name: "主导航", exact: true });
  const beforeHubIndex = requestedUrls.length;
  await nav
    .getByRole("button", { name: "云端性能测试项目", exact: true })
    .click();

  const hub = page.getByLabel("云端性能测试项目项目主页", { exact: true });
  await expect(hub).toBeVisible({ timeout: 15_000 });
  await expect(hub.locator(".project-hub-section-title", { hasText: "项目理解" })).toBeVisible();
  await expect(hub.locator(".understanding-skeleton")).toHaveCount(0, {
    timeout: 15_000,
  });

  const firstHubRequests = requestedUrls.slice(beforeHubIndex);
  expect(firstHubRequests.some((u) => u.includes("/understanding"))).toBe(false);
  const overviewCountOnFirstVisit = firstHubRequests.filter((u) =>
    u.includes("/overview"),
  ).length;
  expect(overviewCountOnFirstVisit).toBeGreaterThanOrEqual(1);

  // 切到资料再切回项目主页，验证零重复 /overview 与 /understanding 请求
  await nav.getByRole("button", { name: "资料", exact: true }).click();
  await expect(openDocAButton).toBeVisible({ timeout: 10_000 });

  const beforeSecondHubIndex = requestedUrls.length;
  await nav
    .getByRole("button", { name: "云端性能测试项目", exact: true })
    .click();
  await expect(hub).toBeVisible();
  await page.waitForTimeout(150);
  const secondHubRequests = requestedUrls.slice(beforeSecondHubIndex);
  expect(secondHubRequests.filter((u) => u.includes("/overview"))).toEqual([]);
  expect(secondHubRequests.filter((u) => u.includes("/understanding"))).toEqual(
    [],
  );

  // 4. 资料图谱视图：切走再切回命中 contentGraphCache 零重复请求
  await nav.getByRole("button", { name: "资料", exact: true }).click();
  await expect(page.getByRole("button", { name: "图谱视图", exact: true })).toBeVisible();

  const beforeFirstGraphIndex = requestedUrls.length;
  await page.getByRole("button", { name: "图谱视图", exact: true }).click();
  const graphView = page.getByTestId("library-graph-view");
  await expect(graphView).toBeVisible({ timeout: 15_000 });
  await expect
    .poll(
      () =>
        requestedUrls
          .slice(beforeFirstGraphIndex)
          .filter((u) => u.startsWith("/api/platform/content/graph")).length,
    )
    .toBeGreaterThanOrEqual(1);
  await expect(graphView.getByLabel("图谱统计指标")).toBeVisible({
    timeout: 15_000,
  });

  await graphView.getByRole("button", { name: "卡片视图", exact: true }).click();
  await expect(graphView).toHaveCount(0);

  const beforeSecondGraphIndex = requestedUrls.length;
  await page.getByRole("button", { name: "图谱视图", exact: true }).click();
  await expect(graphView).toBeVisible();
  await page.waitForTimeout(150);
  expect(
    requestedUrls
      .slice(beforeSecondGraphIndex)
      .filter((u) => u.startsWith("/api/platform/content/graph")),
  ).toEqual([]);
});
