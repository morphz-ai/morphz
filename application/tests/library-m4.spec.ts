import { mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { enableExperimentalApps } from "./interaction-helpers.js";
import {
  test,
  expect,
  conversationClient,
} from "./project-conversation-fixture.js";

const REVIEW_DIR = process.env.MORPHZ_M4_REVIEW_DIR || "";

async function maybeShot(page: Page, name: string) {
  if (!REVIEW_DIR) return;
  mkdirSync(REVIEW_DIR, { recursive: true });
  await page.waitForTimeout(240);
  await page.screenshot({ path: join(REVIEW_DIR, `${name}.png`) });
}

async function setVisualAppearance(page: Page, appearance: "dark" | "light") {
  await page.emulateMedia({ colorScheme: appearance });
  await page.evaluate((next) => {
    const key = Object.keys(localStorage).find((k) =>
      k.endsWith(":preferences"),
    );
    if (!key) return;
    const current = JSON.parse(localStorage.getItem(key)!);
    localStorage.setItem(key, JSON.stringify({ ...current, appearance: next }));
  }, appearance);
  await page.reload();
  await page
    .locator(".startup-splash-overlay")
    .waitFor({ state: "detached", timeout: 10_000 })
    .catch(() => {});
  await expect(page.locator(".app")).toHaveAttribute(
    "data-appearance",
    appearance,
  );
}

test("M4 资料 ↔ 写作 ↔ 项目 双向联动、单一事实源与响应式布局", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));

  await page.emulateMedia({ colorScheme: "dark" });
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.goto("/");
  await enableExperimentalApps(page);

  const client = await conversationClient(page);
  const spaces = await client.ensurePersonalSpaces();
  const suffix = randomUUID().slice(0, 6);
  const projectName = `长篇创作项目 ${suffix}`;
  const docTitleV1 = `核心长篇大纲 ${suffix}`;
  const docTitleV2 = `核心长篇大纲修订 ${suffix}`;
  const projectId = randomUUID();
  await client.createProject(projectName, randomUUID(), projectId);

  await client.createDocument({
    commandId: randomUUID(),
    objectId: randomUUID(),
    projectId: spaces.deskId,
    title: docTitleV1,
    markdown: "# 第一卷\n\n初始写作大纲内容，准备进入写作工作台。",
  });

  // 1. 资料 -> 活文档工作面 -> 在写作中打开
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "资料", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: `打开内容：${docTitleV1}`, exact: true }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: `打开内容：${docTitleV1}`, exact: true })
    .click();
  await expect(page.locator(".object-paper .document-body")).toContainText(
    "初始写作大纲内容，准备进入写作工作台。",
  );

  await page
    .getByRole("button", { name: `资料操作：${docTitleV1}`, exact: true })
    .click();
  await page.getByRole("button", { name: "在写作中打开", exact: true }).click();

  const writingTitle = page.getByRole("textbox", {
    name: "文稿标题",
    exact: true,
  });
  const writingBody = page.getByRole("textbox", { name: "正文", exact: true });
  await expect(writingTitle).toHaveValue(docTitleV1, { timeout: 10_000 });
  await expect(writingBody).toContainText("初始写作大纲内容，准备进入写作工作台。");
  await expect(page.locator(".topbar .toolbar-title")).toHaveText("写作");
  await expect(page.locator(".topbar .toolbar-project-title")).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "在资料中打开", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "在阅读模式中打开", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "关联到项目", exact: true }),
  ).toHaveCount(0);

  await maybeShot(page, "01-writing-dark");

  // 2. 在写作工作台修改并自动保存 -> 通过左侧栏回到资料验证 v2 单一事实源
  await writingTitle.fill(docTitleV2);
  await writingBody.click();
  await writingBody.fill(
    "第一卷（写作修订）：在写作工作台扩写后的第二版段落。",
  );
  await expect(page.locator(".writing-topbar-saved")).toHaveText("已保存", {
    timeout: 10_000,
  });

  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "资料", exact: true })
    .click();
  await page
    .getByRole("button", { name: `打开内容：${docTitleV2}`, exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: docTitleV2, exact: true }),
  ).toBeVisible();
  await expect(page.getByText("文档 · v2")).toBeVisible();
  await expect(page.locator(".object-paper .document-body")).toContainText(
    "在写作工作台扩写后的第二版段落。",
  );

  // 3. 在资料工作面再次保存 v3 -> 返回资料列表 -> 从列表菜单「在写作中打开」同步最新 v3
  await page.getByRole("button", { name: "编辑", exact: true }).click();
  await page
    .getByRole("toolbar", { name: "Markdown 格式" })
    .getByRole("button", { name: "源码", exact: true })
    .click();
  await page
    .getByLabel("文档正文", { exact: true })
    .fill(
      "# 第一卷（第三版）\n\n从资料工作面保存的第三版正文，应同步回写作工作台。",
    );
  await page.getByRole("button", { name: "保存版本", exact: true }).click();
  await expect(page.getByText("文档 · v3")).toBeVisible();

  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "资料", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: `打开内容：${docTitleV2}`, exact: true }),
  ).toBeVisible();
  await expect(page.locator(".library-results")).toContainText(
    "从资料工作面保存的第三版正文",
  );

  await page
    .getByRole("button", { name: `内容操作：${docTitleV2}`, exact: true })
    .click();
  await page.getByRole("button", { name: "在写作中打开", exact: true }).click();
  await expect(writingBody).toContainText("从资料工作面保存的第三版正文", {
    timeout: 10_000,
  });

  // 4. 在资料将文档归入系统项目 -> ProjectHub 展示资料并在项目内一键打开写作
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "资料", exact: true })
    .click();
  await page
    .getByRole("button", { name: `内容操作：${docTitleV2}`, exact: true })
    .click();
  await page.getByRole("button", { name: "设置项目", exact: true }).click();
  await page.getByRole("combobox", { name: "目标项目" }).selectOption(projectId);
  await page
    .getByRole("dialog", { name: "设置项目" })
    .getByRole("button", { name: "保存" })
    .click();

  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "项目", exact: true })
    .click();
  await page
    .getByRole("button", { name: `打开项目：${projectName}`, exact: true })
    .click();
  const hub = page.getByLabel(`${projectName}项目主页`, { exact: true });
  await expect(hub).toBeVisible();

  // 切换到项目「资料」Tab 确认已聚合，点击「在写作中打开」同步回写作
  await hub.getByRole("tab", { name: /^资料/ }).click();
  await expect(hub.locator(".library-results")).toContainText(docTitleV2);
  await maybeShot(page, "03-projecthub-writing-link");

  await hub
    .getByRole("button", { name: `内容操作：${docTitleV2}`, exact: true })
    .click();
  await page.getByRole("button", { name: "在写作中打开", exact: true }).click();
  await expect(writingTitle).toHaveValue(docTitleV2, { timeout: 10_000 });
  await expect(writingBody).toContainText("从资料工作面保存的第三版正文");

  // 5. 亮色主题 + 390px 移动端视觉与溢出校验
  await setVisualAppearance(page, "light");
  await expect(writingTitle).toHaveValue(docTitleV2, { timeout: 10_000 });
  await maybeShot(page, "02-writing-light");

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(writingTitle).toBeVisible();
  const mobileLayout = await page.evaluate(() => {
    const app = document.querySelector(".app")!;
    const workspace = document.querySelector(".writing-workspace") as HTMLElement | null;
    const tb = document.querySelector(".topbar") as HTMLElement | null;
    let maxToolbarButtonHeight = 0;
    if (tb) {
      tb.querySelectorAll("button").forEach((btn) => {
        const h = (btn as HTMLElement).getBoundingClientRect().height;
        if (h > maxToolbarButtonHeight) maxToolbarButtonHeight = h;
      });
    }
    return {
      appOverflow: app.scrollWidth > app.clientWidth + 1,
      toolbarOverflow: tb ? tb.scrollWidth > tb.clientWidth + 1 : false,
      maxToolbarButtonHeight,
      hasWorkspace: Boolean(workspace),
    };
  });
  expect(mobileLayout.appOverflow).toBe(false);
  expect(mobileLayout.toolbarOverflow).toBe(false);
  expect(mobileLayout.maxToolbarButtonHeight).toBeLessThan(48);
  expect(mobileLayout.hasWorkspace).toBe(true);
  await maybeShot(page, "04-writing-mobile-390");

  expect(errors).toEqual([]);
});
