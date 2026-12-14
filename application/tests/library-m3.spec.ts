import { mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { test, expect, conversationClient } from "./project-conversation-fixture.js";
import { openInput } from "./interaction-helpers.js";
import { openSettings } from "./settings-helpers.js";

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "wait" });
});

const SCREENSHOT_DIR = "/tmp/morphz-m3-review";
const SAVE_SHOTS = process.env.MORPHZ_M3_SCREENSHOTS === "1";

async function maybeShot(page: Page, name: string) {
  if (!SAVE_SHOTS) return;
  mkdirSync(SCREENSHOT_DIR, { recursive: true });
  await page.screenshot({ path: `${SCREENSHOT_DIR}/${name}.png` });
}

async function selectParagraphText(page: Page, snippet: string, index = 0) {
  await page.locator(".document-body p").nth(index).evaluate((el, needle) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node) {
      const content = node.textContent ?? "";
      const idx = content.indexOf(needle);
      if (idx >= 0) {
        const range = document.createRange();
        range.setStart(node, idx);
        range.setEnd(node, idx + needle.length);
        const sel = window.getSelection()!;
        sel.removeAllRanges();
        sel.addRange(range);
        document.dispatchEvent(new Event("selectionchange"));
        return;
      }
      node = walker.nextNode();
    }
    throw new Error(`Text snippet not found in paragraph: ${needle}`);
  }, snippet);
}

test("M3.1-M3.2 活文档工作面、局部改写对照、统一高亮笔记互通 Reader 与基于资料新建事项", async ({
  page,
}) => {
  const errors: string[] = [];
  const marksReads: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("request", (req) => {
    if (req.url().includes("/api/reader/marks")) {
      marksReads.push(req.url());
    } else if (req.url().includes("/api/application") && req.method() === "POST") {
      const post = req.postData() ?? "";
      if (post.includes("reader.marks")) marksReads.push(post);
    }
  });

  await page.emulateMedia({ colorScheme: "dark" });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");

  const client = await conversationClient(page);
  const spaces = await client.ensurePersonalSpaces();
  const projectId = randomUUID();
  await client.createProject("架构研发项目", randomUUID(), projectId);

  const docObjId = randomUUID();
  await client.createDocument({
    commandId: randomUUID(),
    objectId: docObjId,
    projectId,
    title: "核心系统设计",
    markdown: "# 核心系统设计\n\n第一段需要润色的关键方案文本。\n\n第二段需要补充高亮笔记的核心结论。",
  });

  const deskObjId = randomUUID();
  await client.createDocument({
    commandId: randomUUID(),
    objectId: deskObjId,
    projectId: spaces.deskId,
    title: "无项目随笔草稿",
    markdown: "无项目文档也支持直接新建关联事项。",
  });

  // 打开「资料」并点击「核心系统设计」
  await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "资料", exact: true }).click();
  await expect(page.getByRole("button", { name: "打开内容：核心系统设计" })).toBeVisible();
  await page.getByRole("button", { name: "打开内容：核心系统设计" }).click();
  await expect(page.locator(".document-body")).toContainText("第一段需要润色的关键方案文本。");
  // 未高亮过的普通文档打开时仅读取 1 次 reader.marks 且不报错
  expect(errors).toEqual([]);

  // 1. 双击阅读正文直接进入所见即所得实时 Markdown 编辑，测输入 # 立即渲染、格式条、源码切换与可选自动保存
  await page.locator(".document-body p").first().dblclick();
  const editor = page.getByLabel("文档正文", { exact: true });
  await expect(editor).toBeVisible();

  await editor.click();
  await page.keyboard.press(process.platform === "darwin" ? "Meta+a" : "Control+a");
  await page.keyboard.press("Backspace");
  await editor.pressSequentially("# 实时大标题", { delay: 15 });
  await expect(editor.locator("h1")).toContainText("实时大标题");
  await page.keyboard.press("Enter");
  await editor.pressSequentially("重点", { delay: 15 });
  await page.keyboard.press("Shift+ArrowLeft");
  await page.keyboard.press("Shift+ArrowLeft");
  await page.getByRole("toolbar", { name: "Markdown 格式" }).getByRole("button", { name: "粗体", exact: true }).click();
  await expect(editor.locator("strong")).toContainText("重点");

  await page.getByRole("toolbar", { name: "Markdown 格式" }).getByRole("button", { name: "源码", exact: true }).click();
  const sourceEditor = page.getByLabel("文档正文", { exact: true });
  await expect(sourceEditor).toHaveValue(/# 实时大标题/);
  await expect(sourceEditor).toHaveValue(/\*\*重点\*\*/);
  await sourceEditor.fill(
    "# 核心系统设计\n\n第一段需要润色的关键方案文本。\n\n第二段需要补充高亮笔记的核心结论。\n\n第三段：自动保存验证文本。",
  );
  await page.getByRole("toolbar", { name: "Markdown 格式" }).getByRole("button", { name: "源码", exact: true }).click();
  await expect(editor.locator("h1")).toContainText("核心系统设计");

  await page.getByRole("button", { name: "自动保存", exact: true }).click();
  await expect(page.locator(".document-save-state")).toContainText("已自动保存 v2", {
    timeout: 6000,
  });
  await maybeShot(page, "01-live-split-editor-dark");
  // 保持在编辑态不断流，随后关闭自动保存并退出编辑
  await expect(editor).toBeVisible();
  await page.getByRole("button", { name: "自动保存", exact: true }).click();
  await page.getByRole("button", { name: "取消编辑", exact: true }).click();
  await expect(page.locator(".document-body")).toBeVisible();

  // 2. 划词「局部改写」+ 行级 Diff 对照并替换原文（提交 v3）
  await selectParagraphText(page, "第一段需要润色的关键方案文本。");
  const selToolbar = page.getByRole("toolbar", { name: "选中文本操作" });
  await expect(selToolbar).toBeVisible();
  await selToolbar.getByRole("button", { name: "局部改写", exact: true }).click();

  const rewritePanel = page.getByRole("region", { name: "局部改写协作" });
  await expect(rewritePanel).toBeVisible();
  await rewritePanel.getByLabel("改写候选文本", { exact: true }).fill("第一段已润色并确认定稿的方案文本。");
  await expect(rewritePanel.getByLabel("局部改写差异对照", { exact: true })).toContainText("第一段已润色并确认定稿的方案文本。");
  await maybeShot(page, "02-rewrite-panel-dark");
  await rewritePanel.getByRole("button", { name: "替换原文", exact: true }).click();
  await expect(page.locator(".document-body")).toContainText("第一段已润色并确认定稿的方案文本。");

  // 3. 统一划词高亮与笔记（DocumentMarkPopover + 4 色快捷高亮 + 编辑变更 + 撤销删除 + Reader 互通）
  await page.locator(".document-body p").nth(1).evaluate((el, needle) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node) {
      const content = node.textContent ?? "";
      const idx = content.indexOf(needle);
      if (idx >= 0) {
        const range = document.createRange();
        range.setStart(node, idx);
        range.setEnd(node, idx + needle.length);
        const sel = window.getSelection()!;
        sel.removeAllRanges();
        sel.addRange(range);
        document.dispatchEvent(new Event("selectionchange"));
        return;
      }
      node = walker.nextNode();
    }
    throw new Error("Target highlight text not found");
  }, "第二段需要补充高亮笔记的核心结论。");

  const unifiedToolbar = page.getByRole("toolbar", { name: "选中文本操作" });
  await expect(unifiedToolbar).toBeVisible();
  await expect(unifiedToolbar.getByRole("button", { name: "批注", exact: true })).toHaveCount(0);
  await expect(unifiedToolbar.getByRole("group", { name: "快捷高亮" })).toBeVisible();
  await unifiedToolbar.getByRole("button", { name: "高亮选文", exact: true }).click();

  const marksBar = page.getByRole("region", { name: "高亮与笔记" });
  await expect(marksBar).toBeVisible();
  await marksBar.getByRole("button", { name: "删除高亮笔记", exact: true }).click();

  await selectParagraphText(page, "第二段需要补充高亮笔记的核心结论。", 1);
  await expect(unifiedToolbar).toBeVisible();
  await unifiedToolbar.getByRole("button", { name: "添加笔记", exact: true }).click();
  const addPopover = page.getByRole("dialog", { name: "添加高亮笔记" });
  await expect(addPopover).toBeVisible();
  await addPopover.getByRole("button", { name: "薄荷绿", exact: true }).click();
  await expect(addPopover.locator(".doc-mark-popover-quote")).toHaveAttribute("data-color", "green");
  await addPopover.getByLabel("高亮笔记内容", { exact: true }).fill("核心结论需复核");
  await addPopover.getByRole("button", { name: "保存", exact: true }).click();

  await expect(marksBar).toBeVisible();
  await expect(marksBar).toContainText("核心结论需复核");

  // 点击正文中已高亮文本打开编辑浮窗并调整颜色
  const markPoint = await page.locator(".document-body p").nth(1).evaluate((el, needle) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node) {
      const content = node.textContent ?? "";
      const idx = content.indexOf(needle);
      if (idx >= 0) {
        const range = document.createRange();
        range.setStart(node, idx);
        range.setEnd(node, idx + needle.length);
        const rect = range.getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      }
      node = walker.nextNode();
    }
    throw new Error("Highlighted text rect not found");
  }, "第二段需要补充高亮笔记的核心结论。");
  await page.evaluate(() => window.getSelection()?.removeAllRanges());
  await page.mouse.click(markPoint.x, markPoint.y);
  const editPopover = page.getByRole("dialog", { name: "编辑高亮笔记" });
  await expect(editPopover).toBeVisible();
  await expect(editPopover.getByLabel("高亮笔记内容", { exact: true })).toHaveValue("核心结论需复核");
  await editPopover.getByRole("button", { name: "晴空蓝", exact: true }).click();
  await expect(editPopover.locator(".doc-mark-popover-quote")).toHaveAttribute("data-color", "blue");
  await editPopover.getByRole("button", { name: "关闭笔记弹窗", exact: true }).click();
  await maybeShot(page, "03-marks-bar-dark");

  // 删除高亮并撤销恢复
  await marksBar.getByRole("button", { name: "删除高亮笔记", exact: true }).click();
  await expect(marksBar.getByRole("button", { name: "撤销删除高亮", exact: true })).toBeVisible();
  await marksBar.getByRole("button", { name: "撤销删除高亮", exact: true }).click();
  await expect(marksBar).toContainText("核心结论需复核");

  // 切入 Reader 阅读模式，确认同一批高亮笔记互通可见且「返回资料」可用
  await page.getByRole("button", { name: "资料操作：核心系统设计", exact: true }).click();
  await page
    .getByRole("group", { name: "资料操作", exact: true })
    .getByRole("button", { name: "阅读模式", exact: true })
    .click();
  const readerRegion = page.getByRole("region", { name: "阅读 核心系统设计" });
  await expect(readerRegion).toBeVisible();
  const topbar = page.locator(".topbar");
  await expect(topbar.getByRole("button", { name: "全部读物", exact: true })).toBeVisible();
  await topbar.getByRole("button", { name: /目录与标注|书签与批注|批注/ }).first().click();
  await expect(readerRegion).toContainText("核心结论需复核");
  // 返回文档视图
  await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "资料", exact: true }).click();
  await page.getByRole("button", { name: "打开内容：核心系统设计" }).click();

  // 4. 基于此新建事项（项目资料 -> work_relations 双向可见）
  await page.getByRole("button", { name: "基于此新建事项", exact: true }).click();
  const taskDialog = page.getByRole("dialog", { name: "基于此资料新建事项" });
  await expect(taskDialog).toBeVisible();
  await maybeShot(page, "04-create-task-dialog-dark");
  await taskDialog.getByRole("button", { name: "创建并打开", exact: true }).click();
  await expect(page.locator(".relation-list")).toContainText("核心系统设计");

  // 验证个人「无项目」资料同样支持新建关联事项
  await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "资料", exact: true }).click();
  await page.getByRole("button", { name: "打开内容：无项目随笔草稿" }).click();
  await page.getByRole("button", { name: "基于此新建事项", exact: true }).click();
  const deskTaskDialog = page.getByRole("dialog", { name: "基于此资料新建事项" });
  await deskTaskDialog.getByRole("button", { name: "创建并打开", exact: true }).click();
  await expect(page.locator(".relation-list")).toContainText("无项目随笔草稿");

  expect(marksReads.length).toBeGreaterThanOrEqual(1);
  expect(errors).toEqual([]);
});

test("M3.3-M3.4 对话附件存入资料、智能体回复保存文档与 Composer +/@ 引用资料（亮色 + 390px）", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));

  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize({ width: 1280, height: 800 });

  await page.goto("/");
  const client = await conversationClient(page);
  const spaces = await client.ensurePersonalSpaces();
  const projectId = randomUUID();
  await client.createProject("资料流转项目", randomUUID(), projectId);

  const refObjId = randomUUID();
  await client.createDocument({
    commandId: randomUUID(),
    objectId: refObjId,
    projectId,
    title: "参考规范手册",
    markdown: "这是可以在主输入框通过 + 和 @ 引用到对话里的规范正文。",
  });

  // 注入一条已落盘附件输入与一条已完成的 Agent 回复（其余接口仍直连真实后端）
  const sha = "d".repeat(64);
  const importedAssetName = "项目会议纪要.md";
  let importCallCount = 0;
  let savedFromAttachmentContentId = "";

  await page.route(/\/api\/attachments\//, async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({
        status: 200,
        contentType: "text/markdown; charset=utf-8",
        body: "# 项目会议纪要\n这是从对话附件预览直接存入资料的内容。",
      });
      return;
    }
    await route.continue();
  });

  await page.route("**/api/platform/content/import-attachment", async (route) => {
    importCallCount++;
    const body = route.request().postDataJSON() as {
      commandId: string;
      projectId: string;
      conversationId: string;
      inputId: string;
      assetId: string;
    };
    expect(body.assetId).toBe(sha);
    expect(body.inputId).toBe("input-att-1");
    const targetLibraryProjectId =
      body.projectId === spaces.dialogueId ? spaces.deskId : body.projectId;
    await client.createDocument({
      commandId: randomUUID(),
      objectId: "obj-from-att-1",
      projectId: targetLibraryProjectId,
      title: "项目会议纪要",
      markdown: "# 项目会议纪要\n这是从对话附件预览直接存入资料的内容。",
    });
    const resolved = await client.resolveContent({
      appId: "morphz.objects",
      appObjectId: "obj-from-att-1",
    });
    savedFromAttachmentContentId = resolved.id;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        contentId: resolved.id,
        appId: "morphz.objects",
        kind: "document",
        projectId: targetLibraryProjectId,
        versionRef: "1",
        title: "项目会议纪要",
      }),
    });
  });

  await page.route(
    /\/api\/platform\/projects\/[^/]+\/conversations\/[^/]+\/history(?:\?.*)?$/,
    async (route) => {
      const res = await route.fetch();
      const json = (await res.json()) as {
        inputs?: Array<Record<string, unknown>>;
        runtime?: { messages?: Array<Record<string, unknown>> };
      };
      const pathname = new URL(route.request().url()).pathname;
      const parts = pathname.split("/");
      const routeProjectId = decodeURIComponent(parts[4] ?? "");
      const routeConvId = decodeURIComponent(parts[6] ?? "");
      if (routeProjectId === spaces.dialogueId) {
        const inputs = Array.isArray(json.inputs) ? [...json.inputs] : [];
        if (!inputs.some((item) => item.id === "input-att-1")) {
          inputs.unshift({
            id: "input-att-1",
            projectId: routeProjectId,
            conversationId: routeConvId,
            author: {
              principalId: client.boot.principalId,
              actantId: client.boot.actantId,
            },
            targetActantId: "morphz-agent",
            body: "请帮我保存这份会议纪要附件",
            attachments: [
              { assetId: sha, name: importedAssetName, mime: "text/markdown" },
            ],
            createdAt: "2026-12-13T07:00:00.000Z",
          });
        }
        const runtime = json.runtime ?? {};
        const messages = Array.isArray(runtime.messages)
          ? [...runtime.messages]
          : [];
        if (!messages.some((msg) => msg.id === "reply-save-doc-1")) {
          messages.unshift({
            id: "reply-save-doc-1",
            projectId: routeProjectId,
            conversationId: routeConvId,
            inputId: "input-att-1",
            artifactId: null,
            rootId: null,
            createdAt: "2026-12-13T07:00:05.000Z",
            text: "# 智能体整理方案\n\n这是来自对话智能体回复的可保存方案正文。",
            kind: "reply",
          });
        }
        await route.fulfill({
          response: res,
          json: {
            ...json,
            inputs,
            runtime: {
              ...runtime,
              messages,
            },
          },
        });
        return;
      }
      await route.fulfill({ response: res, json });
    },
  );

  await page.reload();
  await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "对话", exact: true }).click();

  // 1. 附件预览 -> 「存入资料」 -> 「打开资料」
  await expect(page.getByRole("button", { name: `预览附件 ${importedAssetName}` })).toBeVisible();
  await page.getByRole("button", { name: `预览附件 ${importedAssetName}` }).click();
  const previewDialog = page.getByRole("dialog", { name: `附件预览：${importedAssetName}` });
  await expect(previewDialog).toBeVisible();
  await previewDialog.getByRole("button", { name: "存入资料", exact: true }).click();
  await expect(previewDialog.getByRole("button", { name: "打开资料", exact: true })).toBeVisible();
  await maybeShot(page, "05-attachment-saved-light");
  expect(importCallCount).toBe(1);
  await previewDialog.getByRole("button", { name: "打开资料", exact: true }).click();
  await expect(page.getByRole("heading", { name: "项目会议纪要", exact: true })).toBeVisible();
  expect(savedFromAttachmentContentId).not.toBe("");

  // 回到对话验证 Agent 回复「保存为文档」
  await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "对话", exact: true }).click();
  const agentReply = page.locator("article").filter({ hasText: "智能体整理方案" }).first();
  await expect(agentReply).toBeVisible();
  await agentReply.hover();
  const saveDocBtn = agentReply.getByRole("button", { name: "保存为文档", exact: true });
  await expect(saveDocBtn).toBeVisible();
  await saveDocBtn.click();
  await agentReply.hover();
  const openSavedDocBtn = agentReply.getByRole("button", { name: "打开已保存文档", exact: true });
  await expect(openSavedDocBtn).toBeVisible();
  await openSavedDocBtn.click();
  await expect(page.locator(".document-body")).toContainText("这是来自对话智能体回复的可保存方案正文。");

  // 2. Composer `+` 菜单 0 预取验证 + `+` 引用资料 + `@` 键盘导航 & IME 保护
  await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "对话", exact: true }).click();

  let contentListRequests = 0;
  page.on("request", (req) => {
    if (
      req.url().includes("/api/platform/content") &&
      !req.url().includes("import-attachment")
    ) {
      contentListRequests++;
    }
  });

  await page.getByRole("button", { name: "新建或添加", exact: true }).click();
  // 仅打开 + 菜单绝不触发任何资料列表预取
  expect(contentListRequests).toBe(0);
  await page.getByRole("button", { name: "引用资料", exact: true }).click();
  const refPicker = page.getByRole("region", { name: "引用资料" });
  await expect(refPicker).toBeVisible();
  await expect(refPicker).toContainText("参考规范手册");
  await refPicker.getByRole("option", { name: /参考规范手册/ }).first().click();

  const pillsGroup = page.getByRole("group", { name: "已引用资料" });
  await expect(pillsGroup).toContainText("参考规范手册");

  // 测试 `@` 快捷触发 + IME 组合输入保护
  const textarea = page.getByLabel("AI 输入内容", { exact: true });
  await textarea.fill("请结合资料帮我核对 @会议");
  await expect(page.getByRole("region", { name: "引用资料" })).toContainText("项目会议纪要");
  await maybeShot(page, "06-composer-at-picker-light");

  // 模拟 IME 组合输入按 Enter 不应触发选择或发送
  await textarea.evaluate((el) => {
    const ev = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(ev, "isComposing", { value: true });
    el.dispatchEvent(ev);
  });
  await expect(page.getByRole("region", { name: "引用资料" })).toBeVisible();

  await page.getByRole("region", { name: "引用资料" }).getByRole("option", { name: /项目会议纪要/ }).first().click();
  await expect(pillsGroup).toContainText("项目会议纪要");

  // 发送包含 2 个引用资料胶囊的消息，验证气泡呈现可点击芯片并跳转原资料
  await page.getByRole("button", { name: /发送消息|保存输入/ }).click();
  const sentChips = page.getByRole("group", { name: "引用的资料" });
  await expect(sentChips).toContainText("参考规范手册");
  await expect(sentChips).toContainText("项目会议纪要");
  await sentChips.getByRole("button", { name: /参考规范手册/ }).first().click();
  await expect(page.locator(".document-body")).toContainText("规范正文");

  // 390px 窄屏自适应无溢出校验
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator(".document-body p").first().dblclick();
  await expect(page.getByLabel("文档正文", { exact: true })).toBeVisible();
  await maybeShot(page, "07-mobile-live-editor-light");
  const overflow = await page
    .locator(".app")
    .evaluate((el) => el.scrollWidth > el.clientWidth + 1);
  expect(overflow).toBe(false);

  expect(errors).toEqual([]);
});

test("M3.4 暂存文稿入口恢复/丢弃与新建文档自动关联聊天", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));

  await page.emulateMedia({ colorScheme: "dark" });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");

  const client = await conversationClient(page);
  await client.ensurePersonalSpaces();
  const projectId = randomUUID();
  await client.createProject("文稿协同项目", randomUUID(), projectId);
  await client.createDocument({
    commandId: randomUUID(),
    objectId: randomUUID(),
    projectId,
    title: "已发布背景说明",
    markdown: "已有正式资料，用于验证引用选择器中暂存草稿排在最上方。",
  });

  // 1. 进入「资料」并打开新建文档画布，写标题和正文但不点「创建」
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "资料", exact: true })
    .click();
  await page.getByRole("button", { name: "直接写文档" }).click();

  const titleInput = page.getByLabel("新对象标题", { exact: true });
  await expect(titleInput).toBeVisible();
  await titleInput.fill("未发布暂存方案");

  const editor = page.getByLabel("新文档正文", { exact: true });
  await editor.click();
  await editor.pressSequentially("第一段暂存草稿内容，等待与 AI 协同。", {
    delay: 10,
  });

  // 2. 确认底部聊天栏自动关联当前新建草稿，并支持点击「×」取消关联与再关联
  await openInput(page);
  const scopeStrip = page.locator(".composer-scope-association");
  await expect(scopeStrip).toContainText("草稿 · 未发布暂存方案");
  const detachBtn = scopeStrip.getByRole("button", { name: "移除本次输入关联" });
  await expect(detachBtn).toBeVisible();
  await detachBtn.click();
  await expect(scopeStrip).toBeHidden();

  // 通过 + 菜单重新关联当前页面
  await page.getByRole("button", { name: "新建或添加" }).click();
  await page.getByRole("button", { name: /关联当前页面/ }).click();
  await expect(scopeStrip).toContainText("草稿 · 未发布暂存方案");

  // 3. 点别的地方（回到「资料」）后再看，确认顶栏出现草稿指示点且列表顶部有「暂存草稿」卡片
  await page.getByRole("button", { name: "取消", exact: true }).click();
  const draftRegion = page.getByRole("region", { name: "暂存草稿" });
  await expect(draftRegion).toBeVisible();
  await expect(draftRegion).toContainText("未发布暂存方案");
  await expect(draftRegion).toContainText("第一段暂存草稿内容");
  await expect(
    page.getByRole("button", { name: "直接写文档" }).locator(".library-draft-dot"),
  ).toBeVisible();

  // 4. 点击暂存草稿卡片，直接恢复原标题和正文，并确认即使在画布点过 × 后重新打开也能自动重新关联聊天
  await page.getByRole("button", { name: "继续编辑草稿：未发布暂存方案" }).click();
  await expect(page.getByLabel("新对象标题", { exact: true })).toHaveValue(
    "未发布暂存方案",
  );
  await expect(page.getByLabel("新文档正文", { exact: true })).toContainText(
    "第一段暂存草稿内容",
  );
  await expect(scopeStrip).toContainText("草稿 · 未发布暂存方案");
  await detachBtn.click();
  await expect(scopeStrip).toBeHidden();
  await page.getByRole("button", { name: "取消", exact: true }).click();
  await page.getByRole("button", { name: "继续编辑草稿：未发布暂存方案" }).click();
  await expect(page.getByLabel("新对象标题", { exact: true })).toHaveValue(
    "未发布暂存方案",
  );
  await expect(page.getByLabel("新文档正文", { exact: true })).toContainText(
    "第一段暂存草稿内容",
  );
  await expect(scopeStrip).toContainText("草稿 · 未发布暂存方案");

  // 5. 返回后打开「引用资料」选择器与 `@草稿`，验证暂存草稿置顶、选中发送并从气泡底栏一键跳回草稿
  await page.getByRole("button", { name: "取消", exact: true }).click();
  await openInput(page);
  await page.getByRole("button", { name: "新建或添加" }).click();
  await page.getByRole("button", { name: "引用资料", exact: true }).click();
  const picker = page.getByRole("region", { name: "引用资料" });
  await expect(picker).toBeVisible();
  await expect(picker.locator(".library-ref-picker-group").first()).toHaveText("暂存草稿");
  const firstOption = picker.getByRole("option").first();
  await expect(firstOption).toContainText("未发布暂存方案");
  await expect(firstOption).toContainText("草稿");
  await expect(picker).toContainText("已发布背景说明");
  await maybeShot(page, "08-picker-staged-draft-top");

  await firstOption.click();
  const pillsGroup = page.getByRole("group", { name: "已引用资料" });
  await expect(pillsGroup).toContainText("草稿 · 未发布暂存方案");

  const composerBox = page.getByLabel("AI 输入内容", { exact: true });
  await composerBox.fill("请帮我审阅这个草稿");
  await page.getByRole("button", { name: /发送消息|保存输入/ }).click();

  const toggleHistoryBtn = page.getByRole("button", {
    name: "查看交流记录",
    exact: true,
  });
  if (await toggleHistoryBtn.isVisible()) {
    await toggleHistoryBtn.click();
  }
  const sentDraftRefs = page.getByRole("group", { name: "引用的资料" });
  await expect(sentDraftRefs).toContainText("未发布暂存方案");
  await expect(sentDraftRefs).toContainText("草稿");
  await expect(page.locator(".human-message .message-file-chip")).toHaveCount(0);
  await maybeShot(page, "09-bubble-draft-ref-unified");

  // 验证 @草稿 筛选也能置顶命中草稿
  await composerBox.fill("@草稿");
  await expect(picker).toBeVisible();
  await expect(picker.getByRole("option").first()).toContainText("未发布暂存方案");
  await page.getByRole("button", { name: "关闭引用资料选择器", exact: true }).click();
  await composerBox.fill("");

  // 点击发送气泡下的草稿芯片直接跳回继续编辑
  await sentDraftRefs.getByRole("button", { name: "打开暂存草稿：未发布暂存方案" }).click();
  await expect(page.getByLabel("新对象标题", { exact: true })).toHaveValue(
    "未发布暂存方案",
  );
  await expect(page.getByLabel("新文档正文", { exact: true })).toContainText(
    "第一段暂存草稿内容",
  );

  // 6. 返回「资料」并丢弃草稿，确认入口消失
  await page.getByRole("button", { name: "取消", exact: true }).click();
  await page.getByRole("button", { name: "丢弃草稿：未发布暂存方案" }).click();
  await expect(page.getByRole("region", { name: "暂存草稿" })).toBeHidden();
  await expect(
    page.getByRole("button", { name: "直接写文档" }).locator(".library-draft-dot"),
  ).toHaveCount(0);

  expect(errors).toEqual([]);
});

test("M3.5-Batch2 关联对象最近列表、含已归档检索、详情归档撤销、受保护确认与设置存储清理", async ({
  page,
}) => {
  test.setTimeout(90_000);
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");

  const client = await conversationClient(page);
  const projectId = randomUUID();
  await client.createProject("收口验收项目", randomUUID(), projectId);

  const docA = randomUUID();
  await client.createDocument({
    commandId: randomUUID(),
    objectId: docA,
    projectId,
    title: "文档A-最近关联基准",
    markdown: "第一篇基准文档正文，包含足够测试内容以验证全文与关联保留。",
  });
  const docB = randomUUID();
  await client.createDocument({
    commandId: randomUUID(),
    objectId: docB,
    projectId,
    title: "文档B-最近候选对象",
    markdown: "第二篇同项目文档，应直接出现在最近候选列表中并用于测试彻底清理墓碑。",
  });
  const docC = randomUUID();
  await client.createDocument({
    commandId: randomUUID(),
    objectId: docC,
    projectId,
    title: "文档C-极短草稿",
    markdown: "短",
  });

  // 1. 关联对象展开即默认列出同项目最近文档（无需输入搜索词）
  await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "资料", exact: true }).click();
  await expect(page.getByRole("button", { name: "打开内容：文档A-最近关联基准" })).toBeVisible();
  await page.getByRole("button", { name: "打开内容：文档A-最近关联基准" }).click();
  await page.getByRole("button", { name: "关联其他对象", exact: true }).click();
  const recentCandidates = page.getByRole("list", { name: "最近文档与对象" });
  await expect(recentCandidates).toBeVisible();
  await expect(recentCandidates).toContainText("文档B-最近候选对象");
  await recentCandidates.getByRole("button", { name: "立即关联：文档B-最近候选对象", exact: true }).click();
  await expect(page.locator(".relation-list")).toContainText("文档B-最近候选对象");

  // 2. 详情页归档触发 5s Undo Toast 撤销恢复；再次归档后用「含已归档」检索
  await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "资料", exact: true }).click();
  await page.getByRole("button", { name: "打开内容：文档C-极短草稿" }).click();
  await page.getByRole("button", { name: "资料操作：文档C-极短草稿", exact: true }).click();
  await page
    .getByRole("group", { name: "资料操作", exact: true })
    .getByRole("button", { name: "归档资料", exact: true })
    .click();
  const undoToast = page.locator(".library-undo-toast");
  await expect(undoToast).toContainText("已归档「文档C-极短草稿」");
  await undoToast.getByRole("button", { name: "撤销", exact: true }).click();
  await expect(page.getByRole("button", { name: "打开内容：文档C-极短草稿" })).toBeVisible();

  await page.getByRole("button", { name: "打开内容：文档C-极短草稿" }).click();
  await page.getByRole("button", { name: "资料操作：文档C-极短草稿", exact: true }).click();
  await page
    .getByRole("group", { name: "资料操作", exact: true })
    .getByRole("button", { name: "归档资料", exact: true })
    .click();
  await expect(undoToast).toContainText("已归档「文档C-极短草稿」");
  await undoToast.getByRole("button", { name: "关闭操作提示", exact: true }).click();

  await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "资料", exact: true }).click();
  const searchBox = page.getByRole("textbox", { name: "搜索内容" });
  await searchBox.fill("文档C-极短草稿");
  await expect(page.getByRole("button", { name: "打开内容：文档C-极短草稿" })).toHaveCount(0);
  const archivedToggle = page.getByRole("button", { name: "含已归档", exact: true });
  await archivedToggle.click();
  await expect(archivedToggle).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("button", { name: "打开内容：文档C-极短草稿" })).toBeVisible();
  await expect(page.locator(".artifact-card").filter({ hasText: "文档C-极短草稿" })).toContainText("已归档");
  await searchBox.fill("");

  // 3. 基于 文档B 新建关联事项，并建立项目应用关联触发受保护归档确认 (archive_protected)
  await page.getByRole("button", { name: "打开内容：文档B-最近候选对象" }).click();
  await page.getByRole("button", { name: "基于此新建事项", exact: true }).click();
  const taskModal = page.getByRole("dialog", { name: "基于此资料新建事项" });
  await taskModal.getByRole("button", { name: "创建并打开", exact: true }).click();
  await expect(page.locator(".relation-list")).toContainText("文档B-最近候选对象");

  await client.upsertProjectAppLink({
    commandId: randomUUID(),
    linkId: randomUUID(),
    projectId,
    appId: "morphz.writing",
    resourceId: docB,
    resourceKind: "document",
    title: "关联写作工程",
  });

  await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "资料", exact: true }).click();
  await page.getByRole("button", { name: "打开内容：文档B-最近候选对象" }).click();
  await page.getByRole("button", { name: "资料操作：文档B-最近候选对象", exact: true }).click();
  await page
    .getByRole("group", { name: "资料操作", exact: true })
    .getByRole("button", { name: "归档资料", exact: true })
    .click();
  const protectedDialog = page.getByRole("dialog").filter({
    has: page.getByRole("heading", { name: "确认归档受引用资料？", exact: true }),
  });
  await expect(protectedDialog).toBeVisible();
  await protectedDialog.getByRole("button", { name: "仍要归档", exact: true }).click();
  await expect(undoToast).toContainText("已归档「文档B-最近候选对象」");
  await undoToast.getByRole("button", { name: "关闭操作提示", exact: true }).click();

  // 4. 设置 -> 存储与清理 筛选并彻底清理 文档B，回看 文档A 显示墓碑
  await openSettings(page, "存储与清理");
  const cleanupRegion = page.getByRole("region", { name: "存储与清理" });
  await expect(cleanupRegion).toBeVisible();
  await expect(page.locator(".settings-navigation")).toHaveCSS("overflow-y", "auto");
  await expect(page.locator(".settings-content")).toHaveCSS("overflow-y", "auto");
  const settingsDialogBox = (await page.locator(".settings-dialog").boundingBox())!;
  const storageNavBox = (await page
    .locator(".settings-navigation")
    .getByRole("button", { name: "存储与清理", exact: true })
    .boundingBox())!;
  expect(storageNavBox.y + storageNavBox.height).toBeLessThanOrEqual(
    settingsDialogBox.y + settingsDialogBox.height,
  );
  const cleanupCheckBox = (await cleanupRegion
    .getByRole("checkbox", { name: "全选当前列表", exact: true })
    .boundingBox())!;
  expect(cleanupCheckBox.width).toBeLessThanOrEqual(18);
  expect(cleanupCheckBox.height).toBeLessThanOrEqual(18);
  await expect(cleanupRegion).toContainText("文档B-最近候选对象");
  await cleanupRegion.getByRole("button", { name: /空白或极短草稿/, exact: false }).click();
  await expect(cleanupRegion).toContainText("文档C-极短草稿");
  await expect(cleanupRegion).not.toContainText("文档B-最近候选对象");

  await cleanupRegion.getByRole("button", { name: "全部已归档", exact: true }).click();
  await cleanupRegion.getByRole("checkbox", { name: "选择清理：文档B-最近候选对象", exact: true }).check();
  await cleanupRegion.getByRole("button", { name: /彻底删除已选/ }).click();
  const purgeDialog = page.getByRole("dialog", { name: "彻底删除资料" });
  await expect(purgeDialog).toBeVisible();
  await purgeDialog.getByRole("button", { name: "彻底删除", exact: true }).click();
  await expect(cleanupRegion).not.toContainText("文档B-最近候选对象");

  await page.getByRole("button", { name: "关闭设置", exact: true }).click();
  await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "资料", exact: true }).click();
  await page.getByRole("button", { name: "打开内容：文档A-最近关联基准" }).click();
  await expect(page.locator(".relation-list")).toContainText("文档B-最近候选对象（该资料已被彻底清理）");

  // 5. 移除指向已彻底清理资料的残留关联
  await page.getByRole("button", { name: "移除关联：文档B-最近候选对象（该资料已被彻底清理）", exact: true }).click();
  await expect(page.locator(".relation-list")).toHaveCount(0);

  // 6. 跨项目建立关联并验证持久保留与移除
  const otherProjectId = randomUUID();
  await client.createProject("跨项目关联目标库", randomUUID(), otherProjectId);
  await client.createDocument({
    commandId: randomUUID(),
    objectId: randomUUID(),
    projectId: otherProjectId,
    title: "文档D-跨项目对象",
    markdown: "来自另一项目的内容。",
  });
  await page.reload();
  await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "资料", exact: true }).click();
  await page.getByRole("button", { name: "打开内容：文档A-最近关联基准" }).click();
  await page.getByRole("button", { name: "关联其他对象", exact: true }).click();
  const crossCandidates = page.getByRole("list", { name: "最近文档与对象" });
  await expect(crossCandidates).toContainText("文档D-跨项目对象");
  await expect(crossCandidates).toContainText("跨项目关联目标库");
  await crossCandidates.getByRole("button", { name: "立即关联：文档D-跨项目对象", exact: true }).click();
  await expect(page.locator(".relation-list")).toContainText("文档D-跨项目对象");
  await expect(page.locator(".relation-list")).toContainText("跨项目关联目标库");

  await page.reload();
  await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "资料", exact: true }).click();
  await page.getByRole("button", { name: "打开内容：文档A-最近关联基准" }).click();
  await expect(page.locator(".relation-list")).toContainText("文档D-跨项目对象");
  await expect(page.locator(".relation-list")).toContainText("跨项目关联目标库");

  await page.getByRole("button", { name: "移除关联：文档D-跨项目对象", exact: true }).click();
  await expect(page.locator(".relation-list")).toHaveCount(0);
  await page.reload();
  await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "资料", exact: true }).click();
  await page.getByRole("button", { name: "打开内容：文档A-最近关联基准" }).click();
  await expect(page.locator(".relation-list")).toHaveCount(0);

  expect(errors).toEqual([]);
});
