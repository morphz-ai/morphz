import { test, expect } from "@playwright/test";
import { randomUUID } from "node:crypto";

test("原内容界面保存批注并在重开后从 Objects 原件恢复", async ({ page }) => {
  const title = `TEST 批注私库 ${randomUUID().slice(0, 8)}`;
  await page.goto("/");
  const boot = (await (
    await page.request.get("/api/platform/bootstrap")
  ).json()) as {
    csrfToken: string;
  };
  const headers = {
    Origin: "http://127.0.0.1:65421",
    "X-Morphz-Token": boot.csrfToken,
  };
  const projectId = randomUUID();
  expect(
    (
      await page.request.post("/api/platform/projects", {
        headers,
        data: { commandId: randomUUID(), projectId, title: "TEST 批注项目" },
      })
    ).ok(),
  ).toBeTruthy();
  const created = await page.request.post("/api/platform/documents", {
    headers,
    data: {
      commandId: randomUUID(),
      objectId: `annotation_${randomUUID().replaceAll("-", "")}`,
      projectId,
      title,
      markdown: "这段真实原文等待批注。",
    },
  });
  expect(created.ok()).toBeTruthy();
  const { contentId } = (await created.json()) as { contentId: string };
  const openCreatedDocument = async () => {
    await page
      .getByRole("navigation", { name: "主导航" })
      .getByRole("button", { name: "资料", exact: true })
      .click();
    // The catalog is paginated. Locate the newly created object through its
    // title filter rather than assuming it must be in the first 50 entries.
    await page.getByRole("textbox", { name: "搜索内容" }).fill(title);
    const entry = page.getByRole("button", { name: `打开内容：${title}` });
    await expect(entry).toBeVisible();
    await entry.click();
  };
  await page.reload();
  await openCreatedDocument();
  await expect(page.locator(".object-paper .document-body")).toContainText(
    "这段真实原文等待批注。",
  );
  await page.locator(".object-paper .document-body p").evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  });
  await page
    .getByRole("toolbar", { name: "选中文本操作" })
    .getByRole("button", { name: "添加笔记", exact: true })
    .click();
  const addPopover = page.getByRole("dialog", { name: "添加高亮笔记" });
  await expect(addPopover).toBeVisible();
  await addPopover.getByLabel("高亮笔记内容", { exact: true }).fill("这句要保留。");
  await addPopover.getByRole("button", { name: "保存", exact: true }).click();
  const marksBar = page.getByRole("region", { name: "高亮与笔记" });
  await expect(marksBar).toContainText("这句要保留。");
  const marksResponse = await page.request.get(
    `/api/reader/marks?artifactId=${encodeURIComponent(contentId)}&revision=1&deleted=false&limit=50`,
  );
  expect(marksResponse.ok()).toBeTruthy();
  expect(
    ((await marksResponse.json()) as { marks: Array<{ note: string }> }).marks[0]
      ?.note,
  ).toBe("这句要保留。");
  await page.reload();
  await openCreatedDocument();
  await expect(marksBar).toContainText("这句要保留。");
  const panel = page.getByRole("complementary", { name: "Morphz 信息" });
  if (!(await panel.isVisible())) {
    await page.getByRole("button", { name: "显示右侧栏", exact: true }).click();
  }
  await panel.getByRole("tab", { name: "批注", exact: true }).click();
  await expect(panel).toContainText("这句要保留。");
});
