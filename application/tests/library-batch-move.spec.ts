import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  conversationClient,
  expect,
  test,
} from "./project-conversation-fixture.js";

const REVIEW_SHOT_DIR =
  process.env.MORPHZ_TEST_SCREENSHOTS ||
  join(tmpdir(), "morphz-test-screenshots");

async function maybeReviewShot(
  page: import("@playwright/test").Page,
  filename: string,
) {
  if (process.env.MORPHZ_SAVE_REVIEW_SHOTS !== "1") return;
  mkdirSync(REVIEW_SHOT_DIR, { recursive: true });
  await page.screenshot({ path: `${REVIEW_SHOT_DIR}/${filename}` });
}

test("资料页批量设置项目：同名区分、确认清单与目标、真实校验逐项报告失败，并覆盖暗/亮色与390px窄屏", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));

  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.goto("/");

  const client = await conversationClient(page);

  // 创建两个同名参考项目「Morphz」、一个独立源项目「待清理旧项目」以及目标项目「新架构项目」
  const dupOldId = randomUUID();
  const dupNewId = randomUUID();
  const hubSourceId = randomUUID();
  const targetProjectId = randomUUID();
  await client.createProject("Morphz", randomUUID(), dupOldId);
  await client.createProject("Morphz", randomUUID(), dupNewId);
  await client.createProject("待清理旧项目", randomUUID(), hubSourceId);
  await client.createProject("新架构项目", randomUUID(), targetProjectId);

  const createDoc = async (projectId: string, title: string, markdown: string) => {
    const objId = randomUUID();
    await client.createDocument({
      commandId: randomUUID(),
      objectId: objId,
      projectId,
      title,
      markdown,
    });
    const row = await client.resolveContent({
      appId: "morphz.objects",
      appObjectId: objId,
    });
    return { objId, row };
  };

  // 批移前缀统一为「批量移」，便于测试同时搜出正常文档与已归档文档
  const docA = await createDoc(dupOldId, "批量移-正常文档A", "正常可迁移文档 A");
  const docB = await createDoc(hubSourceId, "批量移-正常文档B", "正常可迁移文档 B");
  const docInTarget = await createDoc(
    targetProjectId,
    "批量移-已在目标项目C",
    "已在目标项目 C",
  );
  const docArchived = await createDoc(
    dupOldId,
    "批量移-已归档D",
    "已归档，真实后端校验将拦截移动",
  );
  await client.archiveContent({
    commandId: randomUUID(),
    contentId: docArchived.row.id,
    expectedRevision: docArchived.row.revision,
  });

  const docLinked = await createDoc(
    dupOldId,
    "批量移-应用关联E",
    "挂着认知应用关联，真实后端校验将拦截移动",
  );
  await client.upsertProjectAppLink({
    commandId: randomUUID(),
    linkId: randomUUID(),
    projectId: dupOldId,
    appId: "morphz.writing",
    resourceId: docLinked.row.id,
    resourceKind: "document",
    title: "批量移-应用关联E",
  });

  // 进入全局「资料」页
  await page.reload();
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "资料", exact: true })
    .click();

  // 搜索「批量移」并开启「含已归档」，让 5 项全部可见以测试混合成功/跳过/真实拒绝
  await page.getByLabel("搜索内容", { exact: true }).fill("批量移");
  await page.getByRole("button", { name: "含已归档", exact: true }).click();
  await expect(page.getByText("批量移-正常文档A")).toBeVisible();
  await expect(page.getByText("批量移-已归档D")).toBeVisible();
  await expect(page.getByText("批量移-应用关联E")).toBeVisible();

  // 开启批量管理并验证列表复选框
  const toggleBtn = page.getByRole("button", { name: "批量管理", exact: true });
  await expect(toggleBtn).toBeVisible();
  await toggleBtn.click();

  await page.getByLabel("选择资料：批量移-正常文档A", { exact: true }).check();
  await page
    .getByLabel("选择资料：批量移-已在目标项目C", { exact: true })
    .check();
  await page.getByLabel("选择资料：批量移-已归档D", { exact: true }).check();
  await page.getByLabel("选择资料：批量移-应用关联E", { exact: true }).check();

  const batchBar = page.getByRole("region", { name: "批量整理操作" });
  await expect(batchBar).toContainText("已选 4 项");
  await batchBar.getByRole("button", { name: "批量设置项目", exact: true }).click();

  // 断言确认前明确展示完整待移动清单、同名区分后缀与默认禁用的确认按钮
  const dialog = page.getByRole("dialog", { name: "批量设置项目", exact: true });
  await expect(dialog).toBeVisible();
  const targetSelect = dialog.getByLabel("目标项目", { exact: true });
  await expect(targetSelect).toBeFocused();
  await expect(
    dialog.getByRole("button", { name: /^确认移动/, exact: false }),
  ).toBeDisabled();

  // 验证两个重名「Morphz」项目在下拉框里都能通过后缀唯一区分
  const optionTexts = await targetSelect.locator("option").allTextContents();
  const morphzOptions = optionTexts.filter((text) => text.startsWith("Morphz（"));
  expect(morphzOptions).toHaveLength(2);
  expect(new Set(morphzOptions).size).toBe(2);

  const list = dialog.getByRole("list", { name: "待移动资料清单" });
  await expect(list).toContainText("批量移-正常文档A");
  await expect(list).toContainText("批量移-已在目标项目C");
  await expect(list).toContainText("批量移-已归档D");
  await expect(list).toContainText("已归档（校验将拦截）");
  await expect(list).toContainText("批量移-应用关联E");

  // 选择目标项目「新架构项目」后应显示目标摘要和将跳过提示
  await targetSelect.selectOption(targetProjectId);
  await expect(dialog).toContainText("目标项目：新架构项目");
  await expect(dialog).toContainText("本次将移动 3 项（跳过 1 项已在目标项目）");
  await expect(list).toContainText("已在目标项目 · 将跳过");
  await maybeReviewShot(page, "library-batch-move-confirm.png");

  // 确认提交，等待真实后端逐项校验：1 成功、1 跳过、2 真实失败
  await dialog.getByRole("button", { name: "确认移动 3 项", exact: true }).click();
  await expect(dialog).toContainText("批量移动完成 · 目标项目：新架构项目");
  await expect(dialog).toContainText("成功 1 项 · 失败 2 项 · 跳过 1 项");

  const failureAlert = dialog.getByRole("alert");
  await expect(failureAlert).toContainText("批量移-已归档D");
  await expect(failureAlert).toContainText("已归档资料请先恢复后再移动");
  await expect(failureAlert).toContainText("批量移-应用关联E");
  await expect(failureAlert).toContainText("解除应用关联后再移动");
  await expect(dialog).toContainText("另有 1 项资料已成功移至「新架构项目」");
  await maybeReviewShot(page, "library-batch-move-failures.png");

  await dialog.getByRole("button", { name: "完成", exact: true }).click();
  await expect(dialog).toHaveCount(0);

  // 校验真实持久化结果：A 已进入新架构项目；C 仍在目标项目；D、E 原封不动留在旧 Morphz 项目
  expect((await client.getContent(docA.row.id)).projectId).toBe(targetProjectId);
  expect((await client.getContent(docInTarget.row.id)).projectId).toBe(
    targetProjectId,
  );
  expect((await client.getContent(docArchived.row.id)).projectId).toBe(dupOldId);
  expect((await client.getContent(docLinked.row.id)).projectId).toBe(dupOldId);

  // 失败项在列表中仍保留勾选，便于用户恢复/处理；随后测试切换到「项目 -> 资料」全量成功搬迁 B
  await expect(
    page.getByLabel("选择资料：批量移-已归档D", { exact: true }),
  ).toBeChecked();

  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "项目", exact: true })
    .click();
  await page.getByLabel("打开项目：待清理旧项目", { exact: true }).click();

  await page.getByRole("tab", { name: "资料", exact: true }).click();
  await expect(page.getByText("批量移-正常文档B")).toBeVisible();
  await page.getByRole("button", { name: "批量管理", exact: true }).click();
  await page.getByLabel("选择资料：批量移-正常文档B", { exact: true }).check();
  await page.getByRole("button", { name: "批量设置项目", exact: true }).click();

  const hubDialog = page.getByRole("dialog", { name: "批量设置项目", exact: true });
  await hubDialog.getByLabel("目标项目", { exact: true }).selectOption(targetProjectId);
  await hubDialog.getByRole("button", { name: "确认移动 1 项", exact: true }).click();
  await expect(hubDialog).toHaveCount(0);
  await expect(page.locator(".library-collection")).toContainText(
    "已将 1 项资料移至「新架构项目」",
  );
  expect((await client.getContent(docB.row.id)).projectId).toBe(targetProjectId);

  // 切回全局「资料」页后再缩到 390px 窄屏 + 暗色模式，验证批量管理条无横向溢出
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "资料", exact: true })
    .click();
  await expect(page.getByText("批量移-正常文档A")).toBeVisible();
  await page.emulateMedia({ colorScheme: "dark" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "批量管理", exact: true }).click();
  const overflowX = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflowX).toBeLessThanOrEqual(1);
  expect(errors).toEqual([]);
});
