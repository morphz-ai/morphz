import { test, expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import {
  openInput,
  openWorkspaceDesk,
  reloadWorkspace,
} from "./interaction-helpers.js";
import {
  PlatformClient,
  type PlatformContent,
  type ContentCursor,
} from "../apps/web/src/platform-client.js";
import { HttpApplicationClient } from "../packages/core/src/http-application-client.js";
import { platformInputState } from "./platform-input-state-fixture.js";

// Inspect each actual owner, not a synthetic workspace projection. Navigation
// may persist application views and local recency, but not originals or inputs.
const snapshot = async (page: Page, source: PlatformClient) => {
  const content: PlatformContent[] = [];
  let before: ContentCursor | undefined;
  do {
    const next = await source.content({ limit: 100, before });
    content.push(...next.items);
    before = next.nextCursor ?? undefined;
  } while (before);
  const documents = await Promise.all(
    content
      .filter((entry) => entry.kind === "document")
      .map(async (entry) => ({
        contentId: entry.id,
        original: await source.readDocument(entry.id),
        versions: await source.objectVersions(entry.id),
      })),
  );
  const conversations = await source.allNavigationConversations();
  return {
    content,
    documents,
    conversations,
    inputs: await platformInputState(page, source),
  };
};
const nav = (page: Page, name: string) =>
  page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name, exact: true })
    .click();
const home = async (page: Page) => {
  await openWorkspaceDesk(page);
  await expect(page.locator(".application-launcher")).toBeVisible();
};
const titles = (page: Page) =>
  page.locator(
    '.workspace-recent-title, [aria-label="最近打开的内容"] .project-hub-row-title',
  );
const seed = async (
  source: PlatformClient,
  projectId: string,
  title: string,
  sourceAppId?: string,
) => {
  const created = await source.createDocument({
    commandId: randomUUID(),
    objectId: randomUUID(),
    projectId,
    title,
    markdown: title + "的原始正文",
    ...(sourceAppId ? { sourceAppId } : {}),
  });
  return (created as { contentId: string }).contentId;
};
const read = async (page: Page, title: string) => {
  await nav(page, "资料");
  await page.getByLabel("内容范围", { exact: true }).selectOption("all");
  await page.getByLabel("搜索内容", { exact: true }).fill(title);
  await page.getByLabel("打开内容：" + title, { exact: true }).click();
  await expect(page.locator(".object-paper > h1")).toHaveText(title);
};
const setup = async (page: Page) => {
  const source = await PlatformClient.connect(
    new HttpApplicationClient("http://127.0.0.1:65421"),
  );
  const spaces = await source.ensurePersonalSpaces();
  await page.goto("/");
  const desk = await source.project(spaces.deskId);
  return { source, desk, prefix: "TEST 继续工作 " + randomUUID().slice(0, 8) };
};

test("应用管理不再展示继续工作；项目概览没有访问记录不拿新建内容凑数", async ({
  page,
}) => {
  const { source, desk, prefix } = await setup(page);
  const projectTitle = prefix + "项目";
  const projectId = await source.createProject(
    projectTitle,
    randomUUID(),
    randomUUID(),
  );
  await seed(source, desk.id, prefix + "desk");
  await seed(source, projectId, prefix + "proj");
  await page.reload();
  await home(page);
  await expect(
    page.getByRole("region", { name: "继续工作", exact: true }),
  ).toHaveCount(0);
  const apps = page.getByRole("region", { name: "应用", exact: true });
  await expect(
    apps.getByRole("heading", { name: "已安装", exact: true }),
  ).toBeVisible();
  await expect(
    apps.getByRole("button", { name: "浏览器 1.0.0" }),
  ).toBeVisible();

  await page.getByRole("button", { name: projectTitle, exact: true }).click();
  await expect(
    page.getByRole("list", { name: "最近打开的内容", exact: true }),
  ).toHaveCount(0);
});

test("本空间内容固定进入列表，继续工作和应用标签保留明确阅读与草稿", async ({
  page,
}) => {
  const { source, desk, prefix } = await setup(page);
  const projectTitle = prefix + "项目";
  const projectId = await source.createProject(
    projectTitle,
    randomUUID(),
    randomUUID(),
  );
  const deskTitle = prefix + "工作台原文";
  const projectDocument = prefix + "项目原文";
  await seed(source, desk.id, deskTitle);
  await seed(source, projectId, projectDocument);
  await page.reload();
  const before = await snapshot(page, source);
  const library = page.locator(".library-collection:visible");
  for (const [owner, title, other] of [
    [projectTitle, projectDocument, deskTitle],
  ]) {
    const returnOverview = async () => {
      const btn = page
        .getByRole("banner")
        .getByRole("button", { name: owner!, exact: true });
      if (await btn.isVisible()) await btn.click();
    };
    await read(page, title!);
    if (owner === "工作台") await home(page);
    else {
      await page.getByRole("button", { name: owner!, exact: true }).click();
      await returnOverview();
    }
    const recent = page.getByRole("button", {
      name: "继续打开：" + title,
      exact: true,
    });
    await recent.click();
    await expect(page.locator(".object-paper > h1")).toHaveText(title!);
    await (await openInput(page)).fill(prefix + title + "未发送草稿");
    await returnOverview();
    // Reopening from recent continues to restore the document and draft.
    await recent.click();
    await expect(page.locator(".object-paper > h1")).toHaveText(title!);
    await returnOverview();
    await page.getByRole("tab", { name: /资料/ }).click();
    await expect(library).toBeVisible();
    await expect(
      library.getByLabel("打开内容：" + title, { exact: true }),
    ).toBeVisible();
    await expect(
      library.getByLabel("打开内容：" + other, { exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "所有内容", exact: true }),
    ).toHaveCount(0);
    await library.getByLabel("搜索内容", { exact: true }).fill(title!);
    await library.getByLabel("列表视图", { exact: true }).click();
    await library.getByLabel("打开内容：" + title, { exact: true }).click();
    await expect(await openInput(page)).toHaveValue(
      prefix + title + "未发送草稿",
    );
    await returnOverview();
    await page.getByRole("tab", { name: /资料/ }).click();
    await expect(library).toBeVisible();
    await expect(
      library.getByLabel("列表视图", { exact: true }),
    ).toHaveAttribute("aria-pressed", "true");
    await page
      .getByRole("button", { name: "返回上一位置", exact: true })
      .click();
    await expect(page.locator(".object-paper > h1")).toHaveText(title!);
    await returnOverview();
    await expect(recent).toBeVisible();
    await recent.click();
    await expect(page.locator(".object-paper > h1")).toHaveText(title!);
  }
  expect(await snapshot(page, source)).toEqual(before);
});

test("内容入口失败保留原位置，迟到回执不抢回后来选择的页面", async ({
  page,
}) => {
  const { source, prefix } = await setup(page);
  const title = prefix + "保留原文";
  const otherTitle = prefix + "待打开文档";
  const projectTitle = prefix + "保留项目";
  const projectId = await source.createProject(
    projectTitle,
    randomUUID(),
    randomUUID(),
  );
  await seed(source, projectId, title);
  const otherId = await seed(source, projectId, otherTitle);
  await page.reload();
  await read(page, title);
  await read(page, otherTitle);
  await page.getByRole("button", { name: projectTitle, exact: true }).click();
  await page
    .getByRole("button", { name: "继续打开：" + title, exact: true })
    .click();
  await expect(page.locator(".object-paper > h1")).toHaveText(title);
  let calls = 0;
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/platform/app-views/launch", async (route) => {
    const request = route.request().postDataJSON();
    if (request?.state?.artifactId !== otherId) return route.continue();
    calls++;
    if (calls === 1)
      return route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ message: "测试内容列表打开失败" }),
      });
    if (calls === 2) await held;
    return route.continue();
  });
  await page
    .getByRole("banner")
    .getByRole("button", { name: projectTitle, exact: true })
    .click();
  const openOther = page.getByRole("button", {
    name: "继续打开：" + otherTitle,
    exact: true,
  });
  await openOther.click();
  await expect(page.getByRole("alert")).toHaveText("测试内容列表打开失败");
  await expect(openOther).toBeEnabled();
  await page.getByRole("button", { name: "关闭提示", exact: true }).click();
  await openOther.click();
  await expect.poll(() => calls).toBe(2);
  await nav(page, "项目");
  const response = page.waitForResponse(
    (value) =>
      value.url().endsWith("/api/platform/app-views/launch") &&
      value.request().postDataJSON()?.state?.artifactId === otherId,
  );
  release();
  await response;
  await expect(
    page.getByRole("heading", { name: "项目", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: projectTitle, exact: true }).click();
  await expect(openOther).toBeVisible();
  await openOther.click();
  await expect(page.locator(".object-paper > h1")).toHaveText(otherTitle);
});

test("真实打开顺序、重复访问、刷新与键盘继续；正文草稿和会话不改变", async ({
  page,
}) => {
  const { source, prefix } = await setup(page);
  const projectTitle = prefix + "最近项目";
  const projectId = await source.createProject(
    projectTitle,
    randomUUID(),
    randomUUID(),
  );
  const a = prefix + "旧报告",
    b = prefix + "阅读笔记";
  await seed(source, projectId, a);
  await seed(source, projectId, b);
  await seed(source, projectId, prefix + "新建但没看过");
  await page.reload();
  const before = await snapshot(page, source);
  await read(page, a);
  await read(page, b);
  const input = await openInput(page);
  await input.fill("TEST 阅读笔记未发送的想法");
  const openHub = async () => {
    await page
      .getByRole("navigation", { name: "主导航" })
      .getByRole("button", { name: projectTitle, exact: true })
      .click();
    const back = page
      .getByRole("banner")
      .getByRole("button", { name: projectTitle, exact: true });
    if (await back.isVisible()) await back.click();
  };
  await openHub();
  await expect(titles(page)).toHaveText([b, a]);
  await reloadWorkspace(page);
  await expect(titles(page)).toHaveText([b, a]);
  const openA = page.getByRole("button", {
    name: "继续打开：" + a,
    exact: true,
  });
  await openA.focus();
  await page.keyboard.press("Enter");
  await expect(page.locator(".object-paper > h1")).toHaveText(a);
  await openHub();
  await expect(titles(page)).toHaveText([a, b]);
  await read(page, b);
  await openHub();
  await expect(titles(page)).toHaveText([b, a]);
  await page
    .getByRole("button", { name: "继续打开：" + b, exact: true })
    .click();
  await expect(page.locator(".object-paper > h1")).toHaveText(b);
  await expect(await openInput(page)).toHaveValue("TEST 阅读笔记未发送的想法");
  expect(await snapshot(page, source)).toEqual(before);
});

test("项目概览只看本项目；后台更新不会伪装成打开", async ({
  page,
}) => {
  const { source, desk, prefix } = await setup(page);
  const projectId = await source.createProject(
    prefix + "项目",
    randomUUID(),
    randomUUID(),
  );
  const otherId = await source.createProject(
    prefix + "另一项目",
    randomUUID(),
    randomUUID(),
  );
  const a = prefix + "项目报告",
    b = prefix + "项目笔记",
    c = prefix + "其他内容";
  const id = await seed(source, projectId, a);
  await seed(source, projectId, b);
  await seed(source, otherId, c);
  await page.reload();
  await read(page, a);
  await read(page, b);
  await read(page, c);
  await page.getByRole("button", { name: prefix + "项目", exact: true }).click();
  await expect(titles(page)).toHaveText([b, a]);
  await source.reviseDocument({
    commandId: randomUUID(),
    contentId: id,
    expectedRevision: 1,
    title: a + "（更新）",
    markdown: "后台更新正文",
  });
  await reloadWorkspace(page);
  await expect(titles(page)).toHaveText([b, a + "（更新）"]);
  await page
    .getByRole("button", { name: prefix + "另一项目", exact: true })
    .click();
  await expect(titles(page)).toHaveText([c]);
  expect(desk.id).toBeTruthy();
});

test("打开失败不更改最近顺序，重试成功才前移；迟到打开不抢回导航", async ({
  page,
}) => {
  const { source, prefix } = await setup(page);
  const projectTitle = prefix + "失败恢复项目";
  const projectId = await source.createProject(
    projectTitle,
    randomUUID(),
    randomUUID(),
  );
  const a = prefix + "A",
    b = prefix + "B";
  const id = await seed(source, projectId, a);
  await seed(source, projectId, b);
  await page.reload();
  await read(page, a);
  await read(page, b);
  const openHub = async () => {
    await page
      .getByRole("navigation", { name: "主导航" })
      .getByRole("button", { name: projectTitle, exact: true })
      .click();
    const back = page
      .getByRole("banner")
      .getByRole("button", { name: projectTitle, exact: true });
    if (await back.isVisible()) await back.click();
  };
  await openHub();
  let fail = true;
  let release!: () => void;
  let hold = false;
  let requested = false;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/platform/app-views/launch", async (route) => {
    const request = route.request().postDataJSON();
    if (request?.state?.artifactId !== id) return route.continue();
    if (fail) {
      fail = false;
      return route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ message: "测试打开失败" }),
      });
    }
    if (hold) {
      requested = true;
      await gate;
    }
    return route.continue();
  });
  await page
    .getByRole("button", { name: "继续打开：" + a, exact: true })
    .click();
  await expect(page.getByRole("alert")).toHaveText("测试打开失败");
  await expect(titles(page)).toHaveText([b, a]);
  await page.getByRole("button", { name: "关闭提示", exact: true }).click();
  hold = true;
  await page
    .getByRole("button", { name: "继续打开：" + a, exact: true })
    .click();
  await expect.poll(() => requested).toBe(true);
  const finished = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/platform/app-views/launch") &&
      response.request().postDataJSON()?.state?.artifactId === id,
  );
  await nav(page, "项目");
  release();
  await finished;
  await expect(
    page.getByRole("heading", { name: "项目", exact: true }),
  ).toBeVisible();
  await openHub();
  await expect(titles(page)).toHaveText([b, a]);
  hold = false;
  await page
    .getByRole("button", { name: "继续打开：" + a, exact: true })
    .click();
  await expect(page.locator(".object-paper > h1")).toHaveText(a);
  await openHub();
  await expect(titles(page)).toHaveText([a, b]);
});

test("亮暗与窄窗下应用管理分区清楚可达且无横向溢出", async ({ page }) => {
  await setup(page);
  await home(page);
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    for (const width of [1440, 760, 390]) {
      await page.setViewportSize({ width, height: 960 });
      await expect(
        page.getByRole("region", { name: "继续工作", exact: true }),
      ).toHaveCount(0);
      await expect(
        page.getByRole("region", { name: "应用", exact: true }),
      ).toBeVisible();
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
      await page.screenshot({
        path: `test-results/workspace-launcher-${colorScheme}-${width}.png`,
      });
    }
  }
});

test("查找应用和清除筛选保持启动台的原有应用和顺序", async ({ page }, info) => {
  await setup(page);
  await home(page);
  const search = page.getByRole("textbox", { name: "查找应用" });
  const apps = page
    .getByRole("list", { name: "应用列表" })
    .getByRole("listitem");
  await expect(apps.first()).toBeVisible();
  const before = await apps.allTextContents();
  await search.fill("活动监视器");
  await expect(apps).toHaveCount(1);
  await expect(apps).toContainText("活动监视器");
  for (const query of ["日常", "Routines", "routines"]) {
    await search.fill(query);
    await expect(apps).toHaveCount(1);
    await expect(apps.getByRole("button", { name: /^日常 / })).toHaveAttribute(
      "title",
      "Routines",
    );
    await expect(apps).toContainText("把提醒和定期要做的事交给 Morphz。");
  }
  await page.screenshot({ path: info.outputPath("routines-search.png") });
  await search.fill("TEST-No-Such-Application");
  await expect(page.getByText("未找到匹配的应用")).toBeVisible();
  await search.press("Escape");
  await expect(search).toBeFocused();
  await expect(apps).toHaveText(before);
});

test("写作目录按标题跨页查找，保留项目边界和当前文稿", async ({ page }) => {
  const { source, desk, prefix } = await setup(page);
  const first = prefix + " 拂晓";
  await seed(source, desk.id, first, "morphz.writing");
  for (let i = 0; i < 20; i++)
    await seed(source, desk.id, prefix + " 稿 " + i, "morphz.writing");
  const other = randomUUID();
  await source.createProject(prefix + " 其他项目", randomUUID(), other);
  await seed(source, other, first + " 其他项目");
  await page
    .getByRole("button", { name: "用户菜单", exact: true })
    .filter({ visible: true })
    .click();
  await page
    .getByRole("group", { name: "用户菜单", exact: true })
    .getByRole("button", { name: "设置", exact: true })
    .click();
  const labSettings = page.getByRole("dialog", { name: "设置", exact: true });
  await labSettings.getByRole("button", { name: "高级", exact: true }).click();
  await labSettings.getByRole("switch", { name: "显示实验性应用" }).click();
  await labSettings.getByRole("button", { name: "关闭设置" }).click();
  await home(page);
  await page
    .locator(".application-grid")
    .getByRole("button", { name: /^写作 / })
    .first()
    .click();
  const title = page.getByLabel("文稿标题", { exact: true });
  await title.fill(prefix + " 正在写");
  await page
    .locator(".topbar .writing-topbar-tools")
    .getByRole("button", { name: "文稿", exact: true })
    .click();
  const libraryDialog = page.getByRole("dialog", { name: "文稿", exact: true });
  await expect(libraryDialog).toBeVisible();
  const rows = libraryDialog.locator(".writing-library-list li");
  await expect(rows).toHaveCount(20);
  await expect(rows.filter({ hasText: first })).toHaveCount(0);
  const search = libraryDialog.getByLabel("查找文稿", { exact: true });
  await search.fill(first);
  await expect(rows).toHaveCount(1);
  await expect(
    rows.locator(".writing-library-item-title"),
  ).toHaveText(first);
  await expect(
    libraryDialog.getByRole("button", { name: "继续加载", exact: true }),
  ).toHaveCount(0);
  await libraryDialog.getByRole("button", { name: "清除文稿搜索", exact: true }).click();
  await expect(search).toHaveValue("");
  await expect(rows).toHaveCount(20);
  await libraryDialog
    .getByRole("button", { name: "关闭文稿目录", exact: true })
    .click();
  await expect(libraryDialog).toHaveCount(0);
  await expect(title).toHaveValue(prefix + " 正在写");
});
