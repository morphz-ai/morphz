import { expect, test, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import {
  enableExperimentalApps,
  openInput,
  openWorkspaceDesk,
} from "./interaction-helpers.js";
import { PlatformClient } from "../apps/web/src/platform-client.js";
import { httpFixtureClient } from "./http-fixture-client.js";

async function openProjectDocument(page: Page) {
  const source = await PlatformClient.connect(httpFixtureClient());
  const title = `TEST 应用导航 ${randomUUID().slice(0, 8)}`;
  const projectId = `navigation_${randomUUID().replaceAll("-", "")}`;
  await source.createProject(title, randomUUID(), projectId);
  await source.createDocument({
    commandId: randomUUID(),
    objectId: `document_${randomUUID().replaceAll("-", "")}`,
    projectId,
    title: title + "文档",
    markdown: "保留原文与草稿。",
  });
  await page.goto("/");
  await enableExperimentalApps(page);
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "项目", exact: true })
    .click();
  await page.getByRole("button", { name: title, exact: true }).click();
  await page.getByRole("tab", { name: /资料/ }).click();
  await page.getByLabel("打开内容：" + title + "文档", { exact: true }).click();
  const document = page.locator(".object-paper > h1");
  await expect(document).toHaveText(title + "文档");
  await (await openInput(page)).fill("TEST 导航期间保留的草稿");
  await page
    .getByRole("button", { name: "收起 AI 输入框", exact: true })
    .click();
  return { title, document };
}

async function openDeskDocument(page: Page) {
  const source = await PlatformClient.connect(httpFixtureClient());
  const { deskId } = await source.ensurePersonalSpaces();
  const title = `TEST 工作台导航 ${randomUUID().slice(0, 8)}`;
  await source.createDocument({
    commandId: randomUUID(),
    objectId: `deskdoc_${randomUUID().replaceAll("-", "")}`,
    projectId: deskId,
    title: title + "文档",
    markdown: "保留工作台原文与草稿。",
  });
  await page.goto("/");
  await enableExperimentalApps(page);
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "资料", exact: true })
    .click();
  await page.getByLabel("内容范围", { exact: true }).selectOption("all");
  await page.getByLabel("搜索内容", { exact: true }).fill(title + "文档");
  await page.getByLabel("打开内容：" + title + "文档", { exact: true }).click();
  const document = page.locator(".object-paper > h1");
  await expect(document).toHaveText(title + "文档");
  await (await openInput(page)).fill("TEST 导航期间保留的草稿");
  await page
    .getByRole("button", { name: "收起 AI 输入框", exact: true })
    .click();
  return { title, document };
}

for (const operation of ["close", "launch"] as const) {
  test(`${operation === "close" ? "关闭" : "启动"}应用的迟到回执不覆盖后来打开的文档`, async ({
    page,
  }) => {
    const { title, document } =
      operation === "close"
        ? await openProjectDocument(page)
        : await openDeskDocument(page);
    let release!: () => void, committed!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ready = new Promise<void>((resolve) => {
      committed = resolve;
    });
    let captured = false;
    const responsePath = `/api/platform/app-views/${operation}`;
    await page.route(`**${responsePath}`, async (route) => {
      if (captured) return route.continue();
      captured = true;
      const response = await route.fetch();
      committed();
      await held;
      await route.fulfill({ response });
    });
    try {
      if (operation === "close") {
        await openWorkspaceDesk(page);
        await page.getByRole("button", { name: "写作 1.0.0", exact: true }).click();
        await page
          .getByRole("button", { name: "关闭应用 写作", exact: true })
          .click();
        await ready;
        await page
          .getByRole("navigation", { name: "主导航" })
          .getByRole("button", { name: "项目", exact: true })
          .click();
        await page.getByRole("button", { name: title, exact: true }).click();
        const reopenDoc = page.getByRole("button", {
          name: "继续打开：" + title + "文档",
          exact: true,
        });
        const projectOverviewBtn = page
          .getByRole("banner")
          .getByRole("button", { name: title, exact: true });
        await expect(reopenDoc.or(projectOverviewBtn)).toBeVisible();
        if (!(await reopenDoc.isVisible()) && (await projectOverviewBtn.isVisible()))
          await projectOverviewBtn.click();
        await reopenDoc.click();
      } else {
        await openWorkspaceDesk(page);
        await page
          .getByRole("button", { name: "写作 1.0.0", exact: true })
          .click();
        await ready;
        await page
          .getByRole("navigation", { name: "主导航" })
          .getByRole("button", { name: "资料", exact: true })
          .click();
        await page.getByLabel("内容范围", { exact: true }).selectOption("all");
        await page.getByLabel("搜索内容", { exact: true }).fill(title + "文档");
        await page
          .getByLabel("打开内容：" + title + "文档", { exact: true })
          .click();
      }
      const response = page.waitForResponse((r) =>
        r.url().endsWith(responsePath),
      );
      release();
      await response;
      await expect(document).toHaveText(title + "文档");
      // Let the post-mutation read settle; a later callback must still leave
      // the explicitly opened document selected.
      await expect(await openInput(page)).toHaveValue(
        "TEST 导航期间保留的草稿",
      );
    } finally {
      release();
    }
  });
}

test("工作台不显示冗余内容库入口，再次点击工作台回到首页，项目内打开应用保留项目标题", async ({
  page,
}) => {
  const source = await PlatformClient.connect(httpFixtureClient());
  const projectTitle = `TEST 导航标题 ${randomUUID().slice(0, 8)}`;
  const projectId = `nav_title_${randomUUID().replaceAll("-", "")}`;
  await source.createProject(projectTitle, randomUUID(), projectId);

  await page.goto("/");
  await enableExperimentalApps(page);
  await openWorkspaceDesk(page);

  // Workbench strip must not contain a duplicate "查看内容库" teleport button.
  await expect(
    page.getByRole("button", { name: "查看内容库", exact: true }),
  ).toHaveCount(0);

  // Launch Writing in Desk, then return via openWorkspaceDesk -> returns to Desk home.
  await page.getByRole("button", { name: "写作 1.0.0", exact: true }).click();
  await expect(page.locator(".topbar .toolbar-title")).toHaveText("写作");
  await openWorkspaceDesk(page);
  await expect(page.locator(".application-launcher")).toBeVisible();
  await page
    .getByRole("button", { name: "关闭应用 写作", exact: true })
    .click();
  await expect(
    page.locator('[data-sidebar-running-key="morphz.writing@1.0.0"]'),
  ).toHaveCount(0);

  // Open project -> open doc tab -> project title button stays visible in topbar and navigates back to ProjectHub overview.
  await source.createDocument({
    commandId: randomUUID(),
    objectId: `nav_doc_${randomUUID().replaceAll("-", "")}`,
    projectId,
    title: projectTitle + "文档",
    markdown: "用于验证项目内文档标签与项目标题返回。",
  });
  await page.reload();
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "项目", exact: true })
    .click();
  await page.getByRole("button", { name: projectTitle, exact: true }).click();
  await page.getByRole("tab", { name: /资料/ }).click();
  await page
    .getByLabel("打开内容：" + projectTitle + "文档", { exact: true })
    .click();
  await expect(page.locator(".object-paper > h1")).toHaveText(
    projectTitle + "文档",
  );
  const projectBtn = page
    .getByRole("banner")
    .getByRole("button", { name: projectTitle, exact: true });
  await expect(projectBtn).toBeVisible();
  await projectBtn.click();
  await expect(
    page
      .getByRole("banner")
      .getByRole("heading", { name: projectTitle, exact: true }),
  ).toBeVisible();
  await expect(
    page.getByLabel(`${projectTitle}项目主页`, { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "安装应用", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "应用启动台", exact: true }),
  ).toHaveCount(0);
});
