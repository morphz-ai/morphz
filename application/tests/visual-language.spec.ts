import { openSettings } from "./settings-helpers.js";
import { test, expect, type Locator } from "@playwright/test";
import { openLibrary } from "./application-helpers.js";
import { seedLibraryArtifact, humanTask } from "./artifact-fixtures.js";
import { PlatformClient } from "../apps/web/src/platform-client.js";
import { HttpApplicationClient } from "../packages/core/src/http-application-client.js";
import { platformInputState } from "./platform-input-state-fixture.js";

async function action(
  control: Locator,
  label: string,
  surface: Locator = control,
) {
  await expect(control).toHaveText(label);
  await expect(control.locator("svg")).toHaveCount(1);
  await expect(surface).toHaveCSS("border-style", "solid");
  await expect(surface).toHaveCSS("border-width", "1px");
  expect(
    await surface.evaluate((el) => getComputedStyle(el).backgroundColor),
  ).not.toBe("rgba(0, 0, 0, 0)");
  expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(28);
}

async function iconAction(control: Locator) {
  await expect(control.locator("svg")).toHaveCount(1);
  expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(28);
}

test("常用操作用图标与短标签区分正文，完整语义及未发送状态保留", async ({
  page,
}) => {
  const source = await PlatformClient.connect(
    new HttpApplicationClient("http://127.0.0.1:65421"),
  );
  await source.ensurePersonalSpaces();
  await page.goto("/");
  const before = await platformInputState(page, source);
  await openLibrary(page);
  const draftButton = page.getByRole("button", {
    name: "让 Morphz 起草",
    exact: true,
  });
  await expect(draftButton).toBeVisible();
  await expect(draftButton).toHaveAttribute("title", /AI 起草文档/);
  await expect(draftButton.locator("svg")).toHaveCount(1);
  await expect(
    page.getByRole("button", { name: "导入资料", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "直接写文档", exact: true }),
  ).toBeVisible();
  await seedLibraryArtifact(page, "统一视觉规则回归", {
    kind: "document",
    markdown: "## 明确层级\n\n正文、辅助信息与操作不应混为一谈。",
  });
  await iconAction(page.getByRole("button", { name: "朗读对象", exact: true }));
  await iconAction(page.getByRole("button", { name: "版本历史", exact: true }));
  await expect(
    page.getByRole("button", { name: "编辑", exact: true }),
  ).toBeVisible();
  // Document comments share the selection-driven entry with other surfaces;
  // the old permanent toolbar button has been retired.
  await expect(
    page.getByRole("button", { name: "围绕选中文本输入", exact: true }),
  ).toHaveCount(0);
  await page
    .locator(".document-body p")
    .filter({ hasText: "正文、辅助信息与操作不应混为一谈。" })
    .click({ clickCount: 3 });
  const comment = page.getByRole("button", {
    name: "将选文加入对话",
    exact: true,
  });
  // The paired selection actions share one outlined surface; each action still
  // keeps its own visible label, icon and original minimum hit height.
  await action(
    comment,
    "加入对话",
    page.getByRole("toolbar", { name: "选中文本操作", exact: true }),
  );
  await expect(comment).toHaveCSS("border-width", "0px");
  await comment.click();
  await expect(
    page.getByRole("dialog", { name: "引用 1 的评论", exact: true }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(
    page
      .getByRole("group", { name: "选文与评论", exact: true })
      .getByRole("button", { name: "编辑引用 1 的评论", exact: true }),
  ).toHaveAttribute("title", /正文、辅助信息与操作不应混为一谈。/);

  for (const appearance of ["亮色", "暗色"]) {
    await openSettings(page, "外观");
    await page.getByRole("button", { name: appearance, exact: true }).click();
    await page.keyboard.press("Escape");
    await page.locator(".object-paper > h1").click();
    await page.screenshot({
      path: `test-results/visual-actions-${appearance}.png`,
    });
  }
  await openLibrary(page);
  await seedLibraryArtifact(
    page,
    "统一操作层级回归",
    humanTask("只检查控件，不执行工作。"),
  );
  await action(
    page.getByRole("button", { name: "补充或调整", exact: true }),
    "补充",
  );
  // Completion must retain its consequence in the visible label.
  await expect(
    page.getByRole("button", { name: "提交结果并完成", exact: true }),
  ).toHaveText("提交结果并完成");
  expect(await platformInputState(page, source)).toEqual(before);
});
