import { test, expect, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { openApplicationLauncher } from "./application-helpers.js";
import {
  enableExperimentalApps,
  openWorkspaceNavigation,
  reloadWorkspace,
  waitForWorkspaceMount,
} from "./interaction-helpers.js";

const shotDir = process.env.CAPTURE_REVIEW_SHOTS || "";
async function shot(page: Page, name: string) {
  if (!shotDir) return;
  mkdirSync(shotDir, { recursive: true });
  await page.waitForTimeout(220);
  await page.screenshot({ path: join(shotDir, `${name}.png`), fullPage: false });
}

async function setVisualTheme(
  page: Page,
  appearance: "dark" | "light",
  ambientBackdrop: "scenery" | "solid",
) {
  await page.emulateMedia({ colorScheme: appearance });
  await page.evaluate(
    ({ appearance, ambientBackdrop }) => {
      const key = Object.keys(localStorage).find((k) =>
        k.endsWith(":preferences"),
      );
      if (!key) throw new Error("Missing scoped preference record");
      const current = JSON.parse(localStorage.getItem(key)!);
      localStorage.setItem(
        key,
        JSON.stringify({ ...current, appearance, ambientBackdrop }),
      );
    },
    { appearance, ambientBackdrop },
  );
  await page.reload();
  await page
    .locator(".startup-splash-overlay")
    .waitFor({ state: "detached", timeout: 10_000 })
    .catch(() => {});
  await expect(page.locator(".app")).toHaveAttribute(
    "data-appearance",
    appearance,
  );
  if (ambientBackdrop === "scenery") {
    await expect(page.locator(".app")).toHaveAttribute(
      "data-ambient-backdrop",
      "scenery",
    );
  }
}

async function expectCleanProjectTopbarAndCapsule(page: Page) {
  await expect(
    page.getByRole("button", { name: "安装应用", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "查看项目内容", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "应用启动台", exact: true }),
  ).toHaveCount(0);
  await expect(page.locator(".primary-panel")).toHaveAttribute(
    "data-interaction",
    "hidden",
  );
  await expect(page.locator(".composer-reopen")).toBeVisible();
  await expect(page.getByLabel("AI 输入内容")).toHaveCount(0);
}

test("项目主页、极简顶栏、悬浮收起、独立上下文与剧本工作室关联闭环", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const suffix = String(Date.now()).slice(-6);
  const sparseName = `TEST 稀疏项目-${suffix}`;
  const sharedName = `TEST 枢纽共享-${suffix}`;
  const isolatedName = `TEST 枢纽独立-${suffix}`;
  const scriptName = `TEST 关联剧本-${suffix}`;

  await page.goto("/");
  await waitForWorkspaceMount(page);
  await expect(page.locator(".wordmark")).toHaveText("Morphz");

  // 1. 创建一个稀疏的默认（共享上下文）项目：仅填名称 + 1条待办，重点验证深色光影稀疏态 & 悬浮胶囊收起
  await page.getByRole("button", { name: "新建项目", exact: true }).click();
  const sparseDialog = page.getByRole("dialog", { name: "新建项目", exact: true });
  await sparseDialog.getByLabel("项目名称", { exact: true }).fill(sparseName);
  await sparseDialog.getByRole("button", { name: "创建", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  const sparseHub = page.getByLabel(`${sparseName}项目主页`, { exact: true });
  await expect(sparseHub).toBeVisible();
  await expect(sparseHub).not.toContainText("共享上下文");
  await expect(sparseHub).not.toContainText("独立上下文");
  await expect(sparseHub).not.toContainText("工作指引");
  await expectCleanProjectTopbarAndCapsule(page);

  await sparseHub
    .getByRole("tablist", { name: "项目功能分区", exact: true })
    .getByRole("tab", { name: /事项/ })
    .click();
  await sparseHub
    .getByLabel("快速新建事项标题", { exact: true })
    .fill("明天干嘛呢？");
  await sparseHub.locator(".task-compose-submit").click();
  await expect(
    sparseHub
      .getByRole("tabpanel", { name: /事项/ })
      .getByRole("button", { name: "打开事项：明天干嘛呢？", exact: true }),
  ).toBeVisible();
  await sparseHub
    .getByRole("tablist", { name: "项目功能分区", exact: true })
    .getByRole("tab", { name: "概览", exact: true })
    .click();

  if (shotDir) {
    await setVisualTheme(page, "dark", "scenery");
    await expect(sparseHub).toBeVisible();
    await expectCleanProjectTopbarAndCapsule(page);
    await shot(page, "dark-scenery-01-sparse-1440");

    await setVisualTheme(page, "light", "solid");
    await expect(sparseHub).toBeVisible();
    await shot(page, "light-02-sparse-1440");
  }

  // 2. 打开新建项目弹窗（折叠态 + 展开填写简述），创建主力验收项目
  await page.getByRole("button", { name: "新建项目", exact: true }).click();
  const createDialog = page.getByRole("dialog", { name: "新建项目", exact: true });
  await expect(createDialog).toBeVisible();
  await createDialog.getByLabel("项目名称", { exact: true }).fill(sharedName);
  await shot(page, "01-create-dialog-collapsed-1440");

  await createDialog.locator(".project-advanced-options > summary").click();
  await createDialog
    .getByLabel("项目简述", { exact: true })
    .fill("验证无卡片项目主页、目录继承和跨应用关联体验。");
  await createDialog.getByRole("button", { name: "创建", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  // 3. 验证默认（共享）项目不显示「共享上下文」冗余徽标、不重复项目标题、无「工作指引」、顶栏干净、仅显示悬浮胶囊
  const hub = page.getByLabel(`${sharedName}项目主页`, { exact: true });
  await expect(hub).toBeVisible();
  await expect(
    hub.getByRole("heading", { name: sharedName, exact: true }),
  ).toHaveCount(0);
  await expect(hub).not.toContainText("共享上下文");
  await expect(hub).not.toContainText("独立上下文");
  await expect(hub).not.toContainText("工作指引");
  await expect(hub).toContainText(
    "验证无卡片项目主页、目录继承和跨应用关联体验。",
  );
  await expectCleanProjectTopbarAndCapsule(page);

  // 无右上角「进入对话 / 打开项目对话」重复按钮，仅 3 个一级 Tab（无「对话」Tab）
  await expect(hub.getByRole("tab")).toHaveCount(3);
  await expect(hub.getByRole("tab", { name: /对话/ })).toHaveCount(0);
  await expect(
    hub.getByRole("button", { name: /^(进入对话|打开项目对话)$/ }),
  ).toHaveCount(0);

  // 点击底栏「向 Morphz 输入」展开胶囊并聚焦输入框；点击主页空白处回到悬浮胶囊
  await page.locator(".composer-reopen").click();
  await expect(page.getByLabel("AI 输入内容")).toBeFocused();
  await hub.locator(".project-hub-section-title").first().click();
  await expect(page.locator(".composer-reopen")).toBeVisible();
  await expect(page.locator(".primary-panel")).toHaveAttribute(
    "data-interaction",
    "hidden",
  );

  // 右栏「项目对话」可直接新建并打开专项命名对话（平时不占常驻大表单）
  const convSection = hub.getByRole("region", { name: "项目对话", exact: true });
  await expect(convSection).toBeVisible();
  await expect(hub.getByLabel("新命名对话标题", { exact: true })).toHaveCount(0);
  await convSection.getByRole("button", { name: "新建项目对话", exact: true }).click();
  await expect(hub.getByLabel("新命名对话标题", { exact: true })).toBeVisible();
  await hub.getByLabel("新命名对话标题", { exact: true }).fill("方案讨论");
  await convSection.getByRole("button", { name: "创建", exact: true }).click();
  await expect(page.getByLabel("AI 输入内容")).toBeFocused();
  await expect(hub.getByLabel("新命名对话标题", { exact: true })).toHaveCount(0);
  await hub.locator(".project-hub-section-title").first().click();
  await expect(page.locator(".composer-reopen")).toBeVisible();

  // 4. 在「事项 / 资料」页签中新建项目事项并校验各页签功能
  const tablist = hub.getByRole("tablist", { name: "项目功能分区", exact: true });
  await tablist.getByRole("tab", { name: /事项/ }).click();
  const quickTaskInput = hub.getByLabel("快速新建事项标题", { exact: true });
  await expect(quickTaskInput).toBeVisible();
  await quickTaskInput.fill(`整理 ${sharedName} 首周清单`);
  await hub.locator(".task-compose-submit").click();
  await expect(
    hub
      .getByRole("tabpanel", { name: /事项/ })
      .getByRole("button", {
        name: `打开事项：整理 ${sharedName} 首周清单`,
        exact: true,
      }),
  ).toBeVisible();

  await tablist.getByRole("tab", { name: /资料/ }).click();
  await expect(hub.locator(".library-collection")).toBeVisible();

  await tablist.getByRole("tab", { name: "概览", exact: true }).click();
  await expect(hub.getByLabel("项目焦点事项", { exact: true })).toContainText(
    `整理 ${sharedName} 首周清单`,
  );

  // 5. 在项目目录验证新建「独立上下文」项目：此时才显示「独立上下文」徽标
  const nav = await openWorkspaceNavigation(page);
  await nav.getByRole("button", { name: "项目", exact: true }).click();
  await expect(page.getByRole("region", { name: "项目目录" })).toBeVisible();
  await page.getByLabel("搜索项目", { exact: true }).fill(sharedName);
  await expect(page.locator(".project-card")).toHaveCount(1);
  await page.getByLabel("清除项目搜索", { exact: true }).click();

  await page.getByRole("button", { name: "新建项目", exact: true }).click();
  const isoDialog = page.getByRole("dialog", { name: "新建项目", exact: true });
  await isoDialog.getByLabel("项目名称", { exact: true }).fill(isolatedName);
  await isoDialog.locator(".project-advanced-options > summary").click();
  await isoDialog.getByLabel("使用独立上下文", { exact: true }).check();
  await isoDialog.getByRole("button", { name: "创建", exact: true }).click();

  const isoHub = page.getByLabel(`${isolatedName}项目主页`, { exact: true });
  await expect(isoHub).toBeVisible();
  await expect(isoHub).toContainText("独立上下文");
  await expectCleanProjectTopbarAndCapsule(page);
  await isoHub.getByRole("button", { name: "项目主对话", exact: true }).click();
  await expect(page.getByLabel("AI 输入内容")).toBeFocused();
  await isoHub.locator(".project-hub-section-title").first().click();
  await expect(page.locator(".composer-reopen")).toBeVisible();

  // 6. 在工作台打开剧本工作室并手动新建剧本，关联进共享项目再跳回验证
  await enableExperimentalApps(page);
  await openApplicationLauncher(page);
  await page
    .getByRole("region", { name: "应用", exact: true })
    .getByRole("button", { name: "剧本工作室 1.0.0", exact: true })
    .click();
  await page.getByRole("button", { name: "手动新建剧本" }).click();
  const createScript = page.getByRole("dialog", { name: "手动新建剧本" });
  await createScript.getByLabel("剧本名称").fill(scriptName);
  await createScript.getByRole("button", { name: "创建" }).click();
  await expect(
    page.getByRole("button", { name: "关联项目", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "关联项目", exact: true }).click();

  const assocDialog = page.getByRole("dialog", { name: "关联到项目", exact: true });
  await expect(assocDialog).toBeVisible();
  await assocDialog.getByLabel("搜索目标项目", { exact: true }).fill(sharedName);
  await assocDialog
    .getByRole("button", { name: new RegExp(sharedName) })
    .click();
  await expect(page.getByRole("dialog", { name: "关联到项目" })).toHaveCount(0);

  // 7. 返回共享项目验证收起态、持久化、深色光影/浅色截图与窄屏排版
  const navBack = await openWorkspaceNavigation(page);
  await navBack.getByRole("button", { name: "项目", exact: true }).click();
  await page.getByLabel(`打开项目：${sharedName}`, { exact: true }).click();
  await expect(hub).toContainText(scriptName);
  await expect(hub).toContainText("验证无卡片项目主页、目录继承和跨应用关联体验。");
  await expectCleanProjectTopbarAndCapsule(page);

  if (shotDir) {
    // 浅色充实态宽/窄屏截图
    await setVisualTheme(page, "light", "solid");
    await expect(hub).toBeVisible();
    await shot(page, "light-01-populated-1440");
    await page.setViewportSize({ width: 720, height: 900 });
    await page.waitForTimeout(300);
    await shot(page, "light-03-populated-720");

    // 深色光影充实态：宽屏（概览/事项/行内新建对话）与窄屏
    await page.setViewportSize({ width: 1440, height: 960 });
    await setVisualTheme(page, "dark", "scenery");
    await expect(hub).toBeVisible();
    await expect(hub).toContainText(scriptName);
    await shot(page, "dark-scenery-02-populated-1440");

    await tablist.getByRole("tab", { name: /事项/ }).click();
    await shot(page, "dark-scenery-03-tasks-1440");

    await tablist.getByRole("tab", { name: "概览", exact: true }).click();
    await hub
      .getByRole("region", { name: "项目对话", exact: true })
      .getByRole("button", { name: "新建项目对话", exact: true })
      .click();
    await shot(page, "dark-scenery-04-inline-new-conv-1440");
    await hub
      .getByRole("region", { name: "项目对话", exact: true })
      .getByRole("button", { name: "取消", exact: true })
      .click();

    await page.setViewportSize({ width: 720, height: 900 });
    await page.waitForTimeout(300);
    await shot(page, "dark-scenery-05-populated-720");
    await page.setViewportSize({ width: 1440, height: 960 });
  }

  // 8. 刷新保留持久态并验证关联剧本直达跳转闭环
  await reloadWorkspace(page);
  await expect(hub).not.toContainText("工作指引");
  await expect(hub).toContainText("验证无卡片项目主页、目录继承和跨应用关联体验。");
  await expect(hub).toContainText(scriptName);
  await hub
    .locator(".project-hub-applink-open")
    .filter({ hasText: scriptName })
    .click();
  await expect(page.getByRole("region", { name: "剧本工作区" })).toBeVisible();
});
