import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { HttpApplicationClient } from "../packages/core/src/http-application-client.js";
import { PlatformClient } from "../apps/web/src/platform-client.js";

test("快速创建未指派事项，按负责人筛选、指派本人和智能体，再清空并刷新", async ({ page }) => {
  const source = await PlatformClient.connect(new HttpApplicationClient("http://127.0.0.1:65421"));
  const title = `TEST 未指派 ${randomUUID().slice(0, 8)}`;
  const projectId = randomUUID();
  await source.createProject(`${title} 项目`, randomUUID(), projectId);
  await page.goto("/");
  await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: /^事项/ }).click();
  const list = page.getByLabel("事项列表", { exact: true });
  const filter = (name: string) => page.getByRole("group", { name: "事项负责人", exact: true })
    .getByRole("button", { name, exact: true }).click();
  await page.getByLabel("搜索事项").filter({ visible: true }).fill(title);
  await filter("全部");
  const input = list.getByLabel("快速新建事项标题");
  await input.fill(title);
  await list.getByLabel("快速新建归属项目").selectOption(projectId);
  await list.getByRole("group", { name: "快捷指派对象" }).getByRole("button", { name: "未指派" }).click();
  await expect(input).toHaveAttribute("placeholder", "新建未指派事项…");
  await input.press("Enter");
  const row = list.getByRole("button", { name: `打开事项：${title}`, exact: true });
  await expect(row).toBeVisible();
  const id = await list.locator(".task-row").filter({ hasText: title }).getAttribute("data-task-id");
  expect(id).toBeTruthy();
  const head = () => source.taskHead(id!);
  expect((await head()).headVersion).toMatchObject({ assigneeId: null, projectId, execution: "planned", runRequested: 0 });
  for (const owner of ["我的", "智能体"]) {
    await filter(owner);
    await expect(row).toHaveCount(0);
  }
  await filter("未指派");
  await row.click();
  const assignee = page.getByLabel("详情页负责人", { exact: true });
  await expect(assignee).toHaveValue("");
  await expect(page.getByLabel("事项决策操作")).toHaveCount(0);
  await expect(list.getByRole("button", { name: `开始执行：${title}` })).toHaveCount(0);
  await filter("全部");
  await row.click();
  for (const owner of [source.boot.actantId, "morphz-agent", ""]) {
    await assignee.selectOption({ value: owner });
    await expect.poll(async () => (await head()).assigneeId).toBe(owner || null);
    await expect(assignee).toHaveValue(owner);
    await expect(assignee).toBeEnabled();
  }
  await filter("未指派");
  await page.reload();
  await expect(row).toBeVisible();
  await row.click();
  await expect(assignee).toHaveValue("");
  await expect(page.getByLabel("事项决策操作")).toHaveCount(0);
  expect((await head()).headVersion).toMatchObject({ assigneeId: null, execution: "planned", runRequested: 0, modelId: null, notBefore: null, everySeconds: null });
});
