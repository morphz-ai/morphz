import { openSettings } from "./settings-helpers.js";
import { test, expect } from "@playwright/test";
import { openApplicationLauncher, openLibrary } from "./application-helpers.js";
import {
  openInput,
  composerAction,
  navigateWorkspace,
  openWorkspaceDesk,
} from "./interaction-helpers.js";

test("工作台与项目拥有独立空间；应用恢复、对话归属和各窗口尺寸保持", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.locator(".wordmark")).toHaveText("Morphz");
  const nav = page.getByRole("navigation", { name: "主导航" });
  await openApplicationLauncher(page);
  await expect(
    page.getByRole("heading", { name: "应用管理", exact: true }),
  ).toBeVisible();
  for (const label of ["导航甲", "导航乙"]) {
    await page.getByRole("button", { name: "新建项目", exact: true }).click();
    await page.getByLabel("项目名称", { exact: true }).fill(label);
    await page.getByRole("button", { name: "创建", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: label, exact: true }),
    ).toBeVisible();
    await page.getByRole("tab", { name: /^资料/ }).click();
    await page.getByRole("button", { name: "直接写文档", exact: true }).click();
    await page.getByLabel("新对象标题", { exact: true }).fill(label + "文档");
    await page.getByLabel("新文档正文").fill(label + " 的独立内容。");
    await page.getByRole("button", { name: "创建", exact: true }).click();
    await expect(page.locator(".object-paper > h1")).toHaveText(label + "文档");
    await (await openInput(page)).fill(label + " 的对象消息");
    await page.getByRole("button", { name: "保存输入", exact: true }).click();
    await expect(page.locator(".conversation-heading")).toHaveCount(0);
    await expect(
      page.getByRole("region", { name: "AI 输入", exact: true }).getByLabel(
        // After saving, the fresh draft follows the live object. The
        // persisted message below must still retain its exact v1 reference.
        new RegExp(
          `^输入关联：${label}文档(?: · v1)?(?: · 应用：(资料|内容) · morphz\\.objects@1\\.0\\.0)?$`,
        ),
      ),
    ).toContainText(label + "文档");
    if (await page.getByLabel("查看交流记录").isVisible())
      await composerAction(page, "查看交流记录");
    await expect(
      page.getByRole("log", { name: "对话消息" }).getByRole("button", {
        name: `打开关联资源：${label}文档 · v1`,
        exact: true,
      }),
    ).toBeVisible();
    await expect(page.getByRole("log", { name: "对话消息" })).toContainText(
      label + " 的对象消息",
    );
  }
  await openWorkspaceDesk(page);
  await openLibrary(page);
  await expect(page.getByLabel("内容范围", { exact: true })).toHaveValue("all");
  await expect(
    page.locator(".artifact-card").filter({ hasText: "导航甲文档" }),
  ).toBeVisible();
  await expect(
    page.locator(".artifact-card").filter({ hasText: "导航乙文档" }),
  ).toBeVisible();
  await openSettings(page, "外观");
  await page.getByRole("button", { name: "亮色", exact: true }).click();
  await page.keyboard.press("Escape");
  const project = async (name: string) => {
    await page.locator(".project-link").filter({ hasText: name }).click();
    await openInput(page);
  };
  await project("导航甲");
  if (!(await page.locator(".object-paper > h1").isVisible())) {
    await page.getByRole("tab", { name: /资料/ }).click();
    await page.getByLabel("打开内容：导航甲文档", { exact: true }).click();
    await openInput(page);
  }
  await expect(page.locator(".object-paper > h1")).toHaveText("导航甲文档");
  const conversation = () => composerAction(page, "查看交流记录");
  if (await page.getByLabel("查看交流记录").isVisible()) await conversation();
  await page.getByRole("button", { name: "当前作品", exact: true }).click();
  await expect(
    page.locator(".human-message").filter({ hasText: "导航甲 的对象消息" }),
  ).toHaveCount(1);
  await expect(
    page.locator(".human-message").filter({ hasText: "导航乙 的对象消息" }),
  ).toHaveCount(0);
  await page.getByRole("button", { name: "全部交流", exact: true }).click();
  await expect(
    page.locator(".human-message").filter({ hasText: "导航乙 的对象消息" }),
  ).toHaveCount(1);
  await nav.getByRole("button", { name: "项目", exact: true }).click();
  await expect(page.getByRole("region", { name: "项目目录" })).toBeVisible();
  await page.getByLabel("搜索项目", { exact: true }).fill("导航甲");
  await expect(page.locator(".project-card")).toHaveCount(1);
  await page.locator(".project-card").click();
  const navProjectOverview = page
    .getByRole("banner")
    .getByRole("button", { name: "导航甲", exact: true });
  const navLibraryTab = page.getByRole("tab", { name: /^资料/ });
  await expect(navLibraryTab.or(navProjectOverview)).toBeVisible();
  if (!(await navLibraryTab.isVisible()) && (await navProjectOverview.isVisible()))
    await navProjectOverview.click();
  await navLibraryTab.click();
  await expect(page.getByLabel("内容范围", { exact: true })).toHaveCount(0);
  await expect(page.locator(".library-collection")).toHaveAttribute(
    "aria-label",
    "导航甲的资料",
  );
  await expect(page.locator(".artifact-card")).toHaveCount(1);
  await expect(page.locator(".artifact-card")).toContainText("导航甲文档");
  await page.reload();
  const reloadedLibraryTab = page.getByRole("tab", { name: /^资料/ });
  await expect(reloadedLibraryTab.or(page.locator(".artifact-card"))).toBeVisible();
  if (await reloadedLibraryTab.isVisible()) await reloadedLibraryTab.click();
  await expect(page.locator(".artifact-card")).toHaveCount(1);
  await page.locator(".artifact-card").click();
  await expect(page.locator(".object-paper > h1")).toHaveText("导航甲文档");
  await openInput(page);
  await page.getByLabel("AI 输入内容").fill("甲项目未发送的草稿");
  await project("导航乙");
  await expect(page.getByLabel("AI 输入内容")).toHaveValue("");
  await page.getByLabel("AI 输入内容").fill("乙项目未发送的草稿");
  await project("导航甲");
  await expect(page.getByLabel("AI 输入内容")).toHaveValue(
    "甲项目未发送的草稿",
  );
});

test("保留光影背景时，五种窗口宽度均能从项目目录返回工作台", async ({
  page,
}) => {
  // One draft must survive all five round trips and screenshots under
  // software rendering. Keep the individual focus and action limits intact.
  test.setTimeout(60_000);
  await page.goto("/");
  await openWorkspaceDesk(page);
  const draft = "TEST 切换窗口保持工作台草稿";
  await (await openInput(page)).fill(draft);
  // Retain the narrow-window interaction coverage with the real scenery
  // enabled; do not run its software renderer during the whole data setup.
  await openSettings(page, "外观");
  await page
    .getByRole("group", { name: "背景" })
    .getByRole("button", { name: "光影", exact: true })
    .click();
  await page.keyboard.press("Escape");
  await expect(page.locator(".app")).toHaveAttribute(
    "data-ambient-backdrop",
    "scenery",
  );
  for (const width of [1380, 1024, 760, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    await openInput(page);
    await expect(page.getByLabel("AI 输入内容")).toBeVisible();
    expect(
      await page
        .locator(".app")
        .evaluate((el) => el.scrollWidth > el.clientWidth + 1),
    ).toBe(false);
    await navigateWorkspace(page, "项目");
    await expect(page.locator(".project-directory")).toBeVisible();
    await page.screenshot({
      path: `test-results/projects-${width}.png`,
      animations: "disabled",
    });
    await navigateWorkspace(page, "应用管理");
    await expect(await openInput(page)).toHaveValue(draft);
    await expect(page.locator(".app")).toHaveAttribute(
      "data-ambient-backdrop",
      "scenery",
    );
  }
});

test("工作台明暗主题分别保留光影和纯色画布的材质与尺寸", async ({ page }) => {
  // This checks the real App's visual materials and geometry. The independent
  // native graphics gate checks the actual WebGL frames and motion instead.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  await openApplicationLauncher(page);
  await openLibrary(page);
  await openSettings(page, "外观");
  await page.getByRole("button", { name: "暗色", exact: true }).click();
  await page.getByRole("button", { name: "电光青", exact: true }).click();
  const backdrop = page.getByRole("group", { name: "背景" });
  await expect(
    backdrop.getByRole("button", { name: "光影", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".app")).toHaveAttribute(
    "data-ambient-backdrop",
    "scenery",
  );
  await page.keyboard.press("Escape");
  await expect(page.locator(".app")).toHaveAttribute(
    "data-ambient-backdrop",
    "scenery",
  );
  await expect(page.locator(".app")).toHaveAttribute(
    "data-ambient-theme",
    "dark",
  );
  await expect(page.getByTestId("cosmic-backdrop")).toHaveAttribute(
    "data-reduced-motion",
    "true",
  );
  await expect(page.locator(".sidebar")).toHaveCSS("width", "280px");
  await expect(page.locator(".sidebar")).toHaveCSS(
    "background-color",
    "rgba(10, 14, 22, 0.44)",
  );
  await expect(page.locator(".sidebar")).toHaveCSS("background-image", "none");
  await expect(page.locator(".sidebar")).toHaveCSS("box-shadow", "none");
  await expect(page.locator(".workspace")).toHaveCSS(
    "background-color",
    "rgba(0, 0, 0, 0)",
  );
  await expect(page.locator(".workspace-canvas")).toHaveCSS("margin", "4px");
  await page.screenshot({
    path: "test-results/workbench-scenery-dark.png",
    animations: "disabled",
  });
  await openSettings(page, "外观");
  await page.getByRole("button", { name: "亮色", exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(page.locator(".app")).toHaveAttribute(
    "data-ambient-backdrop",
    "scenery",
  );
  await expect(page.locator(".app")).toHaveAttribute(
    "data-ambient-theme",
    "light",
  );
  await expect(page.locator(".sidebar")).toHaveCSS("width", "280px");
  await expect(page.locator(".sidebar")).toHaveCSS(
    "background-color",
    "rgba(242, 245, 250, 0.62)",
  );
  await expect(page.locator(".workspace")).toHaveCSS(
    "background-color",
    "rgba(0, 0, 0, 0)",
  );
  await expect(page.locator(".workspace-canvas")).toHaveCSS("margin", "4px");
  await page.screenshot({
    path: "test-results/workbench-scenery-light.png",
    animations: "disabled",
  });
  await openSettings(page, "外观");
  await page.getByRole("button", { name: "暗色", exact: true }).click();
  await page
    .getByRole("group", { name: "背景" })
    .getByRole("button", { name: "纯色", exact: true })
    .click();
  await page.keyboard.press("Escape");
  await expect(page.locator(".app")).not.toHaveAttribute(
    "data-ambient-backdrop",
    /.+/,
  );
  await expect(page.locator(".sidebar")).toHaveCSS("width", "280px");
  await expect(page.locator(".sidebar")).toHaveCSS(
    "background-color",
    "rgb(18, 18, 20)",
  );
  await expect(page.locator(".workspace")).toHaveCSS(
    "background-color",
    "rgb(18, 18, 20)",
  );
  await expect(page.locator(".workspace-canvas")).toHaveCSS(
    "background-color",
    "rgb(27, 27, 31)",
  );
  await expect(page.locator(".workspace-canvas")).toHaveCSS(
    "margin",
    "4px",
  );
  await expect(page.locator(".sidebar")).toHaveCSS("background-image", "none");
  await expect(page.locator(".sidebar")).toHaveCSS("box-shadow", "none");
  await page.screenshot({
    path: "test-results/workbench-dark.png",
    animations: "disabled",
  });
  await openSettings(page, "外观");
  await page.getByRole("button", { name: "亮色", exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(page.locator(".sidebar")).toHaveCSS("width", "280px");
  await expect(page.locator(".sidebar")).toHaveCSS(
    "background-color",
    "rgb(243, 243, 246)",
  );
  await expect(page.locator(".workspace")).toHaveCSS(
    "background-color",
    "rgb(243, 243, 246)",
  );
  await expect(page.locator(".workspace-canvas")).toHaveCSS(
    "background-color",
    "rgb(255, 255, 255)",
  );
  await expect(page.locator(".workspace-canvas")).toHaveCSS(
    "margin",
    "4px",
  );
});

test("光影、蝴蝶与纯色背景切换时桌面壳层与内容区零位移", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  await expect(page.locator(".workspace-canvas")).toBeVisible();

  const snapshotGeometry = async () =>
    page.evaluate(() => {
      const pick = (selector: string) => {
        const el = document.querySelector<HTMLElement>(selector);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return {
          x: r.x,
          y: r.y,
          width: r.width,
          height: r.height,
        };
      };
      return {
        sidebar: pick(".sidebar"),
        sidebarHeader: pick(".sidebar-header"),
        sidebarTools: pick(".sidebar-tools"),
        sidebarToggle: pick(".sidebar-toggle"),
        workspaceCanvas: pick(".workspace-canvas"),
        topbar: pick(".workspace-canvas > .topbar"),
        workspaceBody: pick(".workspace-canvas > .workspace-body"),
        inspectorControls: pick(".workspace-inspector-controls"),
      };
    });

  const selectBackdrop = async (label: "光影" | "蝴蝶" | "纯色") => {
    await openSettings(page, "外观");
    await page
      .getByRole("group", { name: "背景" })
      .getByRole("button", { name: label, exact: true })
      .click();
    await page.keyboard.press("Escape");
  };

  await selectBackdrop("光影");
  await expect(page.locator(".app")).toHaveAttribute("data-ambient-backdrop", "scenery");
  const sceneryRects = await snapshotGeometry();

  await selectBackdrop("蝴蝶");
  await expect(page.locator(".app")).toHaveAttribute("data-ambient-backdrop", "butterfly");
  const butterflyRects = await snapshotGeometry();

  await selectBackdrop("纯色");
  await expect(page.locator(".app")).not.toHaveAttribute("data-ambient-backdrop", /.+/);
  const solidRects = await snapshotGeometry();

  for (const key of Object.keys(sceneryRects) as Array<keyof typeof sceneryRects>) {
    const base = sceneryRects[key]!;
    expect(base, `${key} should exist`).not.toBeNull();
    for (const [modeName, target] of [
      ["蝴蝶", butterflyRects[key]!],
      ["纯色", solidRects[key]!],
    ] as const) {
      expect(Math.abs(target.x - base.x), `${modeName} ${key}.x`).toBeLessThanOrEqual(0.5);
      expect(Math.abs(target.y - base.y), `${modeName} ${key}.y`).toBeLessThanOrEqual(0.5);
      expect(Math.abs(target.width - base.width), `${modeName} ${key}.width`).toBeLessThanOrEqual(0.5);
      expect(Math.abs(target.height - base.height), `${modeName} ${key}.height`).toBeLessThanOrEqual(0.5);
    }
  }
});
