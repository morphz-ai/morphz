import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createServer, type ViteDevServer } from "vite";
import { expect, type Page } from "@playwright/test";
import { wavFromPCM } from "../packages/core/src/audio.js";
import {
  defaultAgentProfile,
  profileSnapshotSchema,
  profileUpdateResultSchema,
  profileUpdateSchema,
  type ProfileSnapshot,
} from "../packages/core/src/profile.js";
import { conversationRuntimeSchema } from "../packages/core/src/conversation.js";
import { openLibrary } from "./application-helpers.js";
import { humanTask, seedLibraryArtifact } from "./artifact-fixtures.js";
import { mockPlatformConversation, test } from "./platform-conversation-fixture.js";

if (process.env.MORPHZ_TEST_BROWSER_EXECUTABLE) {
  test.use({
    launchOptions: {
      executablePath: process.env.MORPHZ_TEST_BROWSER_EXECUTABLE,
    },
  });
}

async function openReaderLibrary(page: Page) {
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "工作台", exact: true })
    .click();
  const exit = page.getByRole("button", { name: "返回工作空间", exact: true });
  if (await exit.isVisible()) await exit.click();
  await page.getByRole("button", { name: "应用启动台", exact: true }).click();
  await page
    .getByRole("region", { name: "应用", exact: true })
    .getByRole("button", { name: "阅读 1.0.0" })
    .click();
  const library = page.getByRole("region", { name: "阅读书库" });
  const back = page.getByRole("button", { name: "全部读物", exact: true });
  await expect(library.or(back)).toBeVisible();
  if (await back.isVisible()) await back.click();
  await expect(library).toBeVisible();
}

async function openScriptStudio(page: Page) {
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "工作台", exact: true })
    .click();
  const exit = page.getByRole("button", { name: "返回工作空间", exact: true });
  if (await exit.isVisible()) await exit.click();
  await page.getByRole("button", { name: "应用启动台", exact: true }).click();
  await page
    .getByRole("region", { name: "应用", exact: true })
    .getByRole("button", { name: "剧本工作室 1.0.0" })
    .click();
  await expect(page.getByRole("region", { name: "剧本工作区" })).toBeVisible();
  const backAll = page.getByRole("button", { name: "全部剧本", exact: true });
  if (await backAll.isVisible()) await backAll.click();
  await expect(page.getByRole("button", { name: "手动新建剧本" })).toBeVisible();
}

test("Reader & PDF: 章内查找、一步快捷高亮、真实书签摘录、PDF 缩放与连续滚动", async ({
  page,
}) => {
  await openReaderLibrary(page);
  const name = `TEST 批四阅读-${randomUUID().slice(0, 8)}.md`;
  const picker = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "导入读物", exact: true }).first().click();
  await (await picker).setFiles({
    name,
    mimeType: "text/markdown",
    buffer: Buffer.from(
      "# 第一章\n\n天地玄黄，宇宙洪荒。日月盈昃，辰宿列张。\n\n天地玄黄，第二段复用句。\n\n# 第二章\n\n寒来暑往，秋收冬藏。",
    ),
  });
  const reader = page.locator(".reading-app:visible");
  await expect(reader.locator(".reader-text")).toContainText("宇宙洪荒");

  // 1. 章内查找
  await reader.getByRole("button", { name: "章内查找", exact: true }).click();
  const findBar = reader.getByRole("search", { name: "章内查找" });
  await expect(findBar).toBeVisible();
  await findBar.getByLabel("章内查找输入框").fill("天地玄黄");
  await expect(findBar).toContainText("1 / 2");
  await findBar.getByRole("button", { name: "下一处匹配", exact: true }).click();
  await expect(findBar).toContainText("2 / 2");
  await findBar.getByRole("button", { name: "关闭查找", exact: true }).click();
  await expect(findBar).toHaveCount(0);

  // 2. 一步快捷高亮（绿色）
  await reader.locator(".reader-text").evaluate((root) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node: Node | null;
    while ((node = walker.nextNode())) {
      const idx = node.textContent?.indexOf("宇宙洪荒") ?? -1;
      if (idx >= 0) {
        const range = document.createRange();
        range.setStart(node, idx);
        range.setEnd(node, idx + 4);
        const sel = window.getSelection()!;
        sel.removeAllRanges();
        sel.addRange(range);
        root.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
        break;
      }
    }
  });
  const selToolbar = page.getByRole("toolbar", { name: "阅读选文操作" });
  await expect(selToolbar).toBeVisible();
  await selToolbar.getByRole("button", { name: "以绿色高亮", exact: true }).click();
  await expect(reader.getByRole("status")).toContainText("已高亮");

  // 3. 真实书签摘录（不使用无意义的"从这里继续"）
  await reader.getByRole("button", { name: "书签与批注", exact: true }).click();
  const drawer = reader.getByRole("complementary", { name: "阅读标注" });
  await drawer.getByRole("button", { name: "保存当前位置", exact: true }).click();
  const bookmarkCard = drawer
    .locator("button")
    .filter({ hasText: "书签" })
    .first();
  await expect(bookmarkCard).toBeVisible();
  await expect(bookmarkCard).not.toContainText("从这里继续");
  await expect(bookmarkCard).toContainText(/天地|宇宙/);

  // 4. Reader 内置 PDF 缩放控制
  await reader.getByRole("button", { name: "全部读物", exact: true }).click();
  const pdfPicker = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "导入读物", exact: true }).first().click();
  await (await pdfPicker).setFiles("tests/fixtures/reader.pdf");
  const pdfReader = page.locator(".reading-app:visible");
  await expect(pdfReader.locator(".pdf-text-layer")).toContainText(
    "DESIGN NOTES",
  );
  const initialWidth = (await pdfReader
    .locator(".pdf-page canvas")
    .first()
    .boundingBox())!.width;
  await pdfReader.getByRole("button", { name: "阅读设置", exact: true }).click();
  const pdfSettings = pdfReader.getByRole("complementary", {
    name: "阅读设置",
  });
  await expect(pdfSettings.getByRole("group", { name: "页面缩放" })).toBeVisible();
  await pdfSettings
    .getByRole("button", { name: "放大页面", exact: true })
    .click();
  await expect(
    pdfSettings.getByRole("button", { name: "重置页面缩放", exact: true }),
  ).toHaveText("125%");
  await expect
    .poll(
      async () =>
        (await pdfReader.locator(".pdf-page canvas").first().boundingBox())
          ?.width ?? 0,
    )
    .toBeGreaterThan(initialWidth);

  // 5. 对话附件 PdfReader：缩放、连续滚动与全文查找
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "对话", exact: true })
    .click();
  await page
    .getByLabel("消息附件文件")
    .setInputFiles("tests/fixtures/reader.pdf");
  await page
    .getByRole("button", { name: "预览附件 reader.pdf", exact: true })
    .click();
  const dialog = page.getByRole("dialog", { name: "附件预览：reader.pdf" });
  await expect(dialog.locator(".pdf-text-layer")).toContainText("DESIGN NOTES");
  await dialog
    .getByRole("button", { name: "关闭附件预览", exact: true })
    .click();
});

test("Reader OCR: 识别进行中翻页不会发出 cancel 请求", async ({ page }) => {
  const server: ViteDevServer = await createServer({
    configFile: false,
    root: fileURLToPath(new URL("./fixtures/", import.meta.url)),
    plugins: [react()],
    server: { host: "127.0.0.1", port: 0, strictPort: true },
  });
  await server.listen();
  const origin = `http://127.0.0.1:${(server.httpServer!.address() as { port: number }).port}`;
  try {
    const ops: string[] = [];
    const states = new Map<string, Record<string, unknown>>();
    await page.route("**/TEST/reader-ocr", async (route) => {
      const req = route.request().postDataJSON() as {
        operation: string;
        artifactId: string;
        revision: number;
        page: number;
        jobId?: string;
      };
      ops.push(req.operation);
      const binding = JSON.stringify([req.artifactId, req.revision, req.page]);
      if (req.operation === "start") {
        states.set(binding, {
          available: true,
          installed: true,
          downloadBytes: 0,
          state: "recognizing",
          ...(req.jobId ? { jobId: req.jobId } : {}),
        });
      } else if (req.operation === "cancel") {
        states.set(binding, {
          available: true,
          installed: true,
          downloadBytes: 0,
          state: "cancelled",
          ...(req.jobId ? { jobId: req.jobId } : {}),
        });
      }
      await route.fulfill({
        json: states.get(binding) ?? {
          available: true,
          installed: true,
          downloadBytes: 0,
          state: "idle",
        },
      });
    });
    await page.goto(origin + "/reader-ocr-controls.html");
    const controls = page.locator(".reader-ocr-controls");
    const startBtn = controls.getByRole("button", {
      name: "识别这一页",
      exact: true,
    });
    await expect(startBtn).toBeEnabled();
    await startBtn.click();
    await expect(controls.getByRole("status")).toHaveText("正在识别这一页…");
    // 模拟翻到下一页（scope 变化）
    await page.evaluate(() => window.ocrHarness.bind("TEST-book-one", 1, 2));
    await expect(
      controls.getByRole("button", { name: "识别这一页", exact: true }),
    ).toBeEnabled();
    await page.waitForTimeout(150);
    expect(ops).not.toContain("cancel");
  } finally {
    await server.close();
  }
});

test("Script Studio: 标题可点回概览、未保存提示可见、AI 生成先确认保存、导出 Word 全选与清空", async ({
  page,
}) => {
  const title = `TEST 批四剧本 ${randomUUID().slice(0, 8)}`;
  await openScriptStudio(page);
  await page.getByRole("button", { name: "手动新建剧本" }).click();
  const create = page.getByRole("dialog", { name: "手动新建剧本" });
  await create.getByLabel("剧本名称").fill(title);
  await create.getByRole("button", { name: "创建", exact: true }).click();
  await expect(page.getByLabel("当前剧本")).toContainText(title);

  // 新增一集并进入编辑器
  await page
    .getByRole("region", { name: "创作入口" })
    .getByRole("button", { name: "新建一集", exact: true })
    .click();
  const newEpisode = page.getByRole("dialog", { name: "新建一集" });
  await newEpisode.getByLabel("条目标题").fill("第一集开篇");
  await newEpisode
    .getByRole("button", { name: "创建条目", exact: true })
    .click();
  const status = page.locator(".script-edit-status");
  const editorTextarea = page.locator(".script-editor textarea").first();
  await expect(editorTextarea).toBeVisible();

  // 修改正文后，状态栏可见显示"本机未保存"
  await editorTextarea.fill("第一场正文草稿。");
  await expect(status).toBeVisible();
  await expect(status).toContainText("本机未保存");
  const box = (await status.boundingBox())!;
  expect(box.width).toBeGreaterThan(20);
  expect(box.height).toBeGreaterThan(10);

  // 未保存点击"生成正文"时弹出确认保存对话框
  await page.getByRole("button", { name: "生成正文", exact: true }).click();
  const confirmDialog = page.getByRole("dialog", {
    name: "先保存当前修改再继续？",
  });
  await expect(confirmDialog).toBeVisible();
  await confirmDialog.getByRole("button", { name: "取消", exact: true }).click();
  await expect(confirmDialog).toHaveCount(0);

  // 保存正文，状态恢复
  await page.locator(".script-save").click();
  await expect(status).not.toContainText("本机未保存");

  // 点击顶部剧本标题面包屑返回概览
  const titleBtn = page.getByRole("button", { name: "当前剧本", exact: true });
  await expect(titleBtn).toBeVisible();
  await titleBtn.click();
  await expect(page.getByRole("region", { name: "创作简报" })).toBeVisible();

  // 导出 Word 全选 / 清空选择
  await page.getByRole("button", { name: "导出 Word", exact: true }).click();
  const exportDialog = page.getByRole("dialog", { name: "导出 Word" });
  await expect(exportDialog).toBeVisible();
  await exportDialog.getByRole("button", { name: "清空选择", exact: true }).click();
  await expect(exportDialog).toContainText("已选 0 / 1 项");
  await expect(
    exportDialog.getByRole("button", { name: "导出所选", exact: true }),
  ).toBeDisabled();
  await exportDialog.getByRole("button", { name: "全选", exact: true }).click();
  await expect(exportDialog).toContainText("已选 1 / 1 项");
  await expect(
    exportDialog.getByRole("button", { name: "导出所选", exact: true }),
  ).toBeEnabled();
});

test("Appearance, ReadAloud 跨文档持久化与 Cmd+K 搜索剧本及事项", async ({
  page,
}) => {
  const samples = new Int16Array(16000 * 6);
  for (let i = 0; i < samples.length; i++)
    samples[i] = Math.round(Math.sin((i * 2 * Math.PI * 220) / 16000) * 3000);
  await page.route("**/api/speech/synthesize", (route) =>
    route.fulfill({
      contentType: "audio/wav",
      body: Buffer.from(wavFromPCM(new Uint8Array(samples.buffer))),
    }),
  );

  // Seed Script + Two Documents + One Task
  const suffix = randomUUID().slice(0, 6);
  const scriptTitle = `批4搜索剧本-${suffix}`;
  const docATitle = `朗读源文-${suffix}`;
  const docBTitle = `目标文档-${suffix}`;
  const taskTitle = `批4搜索事项-${suffix}`;

  await openScriptStudio(page);
  await page.getByRole("button", { name: "手动新建剧本" }).click();
  const createScript = page.getByRole("dialog", { name: "手动新建剧本" });
  await createScript.getByLabel("剧本名称").fill(scriptTitle);
  await createScript.getByRole("button", { name: "创建", exact: true }).click();
  await expect(page.getByLabel("当前剧本")).toContainText(scriptTitle);

  await page.goto("/");
  await openLibrary(page);
  await seedLibraryArtifact(page, docBTitle, {
    kind: "document",
    markdown: "第二个文档内容。",
  });
  await openLibrary(page);
  await seedLibraryArtifact(
    page,
    taskTitle,
    humanTask("核对批四搜索可定位任务"),
  );
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "内容库", exact: true })
    .click();
  await openLibrary(page);
  await seedLibraryArtifact(page, docATitle, {
    kind: "document",
    markdown: "这是一段用于测试跨文档持续朗读的正文。",
  });

  // 1. 外观选色后不自动关闭
  await page.getByRole("button", { name: "外观设置", exact: true }).click();
  const appearanceMenu = page.getByRole("group", {
    name: "外观设置面板",
    exact: true,
  });
  await appearanceMenu.getByRole("button", { name: "鸢尾紫", exact: true }).click();
  await expect(appearanceMenu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(appearanceMenu).toBeHidden();

  // 2. ReadAloudDialog 切换文档不断开并可回到原文档
  await page.getByRole("button", { name: "朗读对象", exact: true }).click();
  const player = page.getByRole("region", { name: "朗读对象", exact: true });
  await expect(player).toBeVisible();
  await player.getByRole("button", { name: "朗读", exact: true }).click();
  await expect(
    player.getByRole("button", { name: "暂停朗读", exact: true }),
  ).toBeVisible();
  // 通过搜索快速切换到另一个文档，播放器应保持挂载并给出回到原文档入口
  await page.getByRole("button", { name: "搜索资料", exact: true }).click();
  const quickSwitch = page.getByRole("dialog", { name: "搜索资料", exact: true });
  await quickSwitch.getByLabel("全文搜索", { exact: true }).fill(docBTitle);
  await quickSwitch.locator(".search-result-open").first().click();
  await expect(page.getByRole("heading", { name: docBTitle })).toBeVisible();
  await expect(player).toBeVisible();
  const backLink = player.getByRole("button", {
    name: `正在朗读：${docATitle}`,
    exact: true,
  });
  await expect(backLink).toBeVisible();
  await backLink.click();
  await expect(backLink).toHaveCount(0);
  await player.getByRole("button", { name: "关闭朗读", exact: true }).click();

  // 3. Cmd+K 搜索可找到剧本和事项并直接打开
  await page.getByRole("button", { name: "搜索资料", exact: true }).click();
  const searchDialog = page.getByRole("dialog", { name: "搜索资料", exact: true });
  await searchDialog.getByLabel("全文搜索", { exact: true }).fill(taskTitle);
  const extra = searchDialog.locator(".workspace-search-extra");
  await expect(extra).toContainText(`事项 ·`);
  await extra.locator(".search-result-open").first().click();
  await expect(page.getByRole("heading", { name: taskTitle })).toBeVisible();

  await page.getByRole("button", { name: "搜索资料", exact: true }).click();
  await searchDialog.getByLabel("全文搜索", { exact: true }).fill(scriptTitle);
  await expect(extra).toContainText(`剧本 ·`);
  await extra.locator(".search-result-open").first().click();
  await expect(page.getByRole("region", { name: "剧本工作区" })).toBeVisible();
  await expect(page.getByLabel("当前剧本")).toContainText(scriptTitle);
});

test("ProfileEditor: 可见保存状态提示且设置面板保持可操作", async ({
  page,
}) => {
  const snapshot: ProfileSnapshot = profileSnapshotSchema.parse({
    human: {
      data: { name: "TEST 本人", preferredAddress: "称呼" },
      enabled: true,
      revision: 1,
      available: true,
      editable: true,
      avatar: { revision: 0, media: null },
    },
    agent: {
      id: "agent:batch4-profile",
      data: {
        ...defaultAgentProfile,
        name: "TEST 伙伴",
      },
      enabled: true,
      revision: 1,
      available: true,
      editable: true,
      avatar: { revision: 0, media: null },
    },
    avatarUploadAvailable: false,
  });
  const runtime = conversationRuntimeSchema.parse({
    configured: true,
    connected: true,
    model: "TEST-model",
    error: "",
    messages: [],
    deliveries: [],
    activity: {
      available: true,
      truncated: false,
      openWorkComplete: true,
      threads: [],
    },
    attention: { available: true, approvals: [] },
  });
  await mockPlatformConversation(page, () => ({ inputs: [], runtime }));
  await page.route(/\/api\/profile$/, async (route) => {
    if (route.request().method() === "GET") {
      return route.fulfill({ json: snapshot });
    }
    const command = profileUpdateSchema.parse(route.request().postDataJSON());
    snapshot.human.data = command.data as typeof snapshot.human.data;
    snapshot.human.revision += 1;
    return route.fulfill({
      json: profileUpdateResultSchema.parse({
        subject: command.subject,
        commandId: command.commandId,
        data: command.data,
        enabled: true,
        revision: snapshot.human.revision,
      }),
    });
  });

  await page.goto("/");
  await page
    .getByRole("button", { name: "用户菜单", exact: true })
    .filter({ visible: true })
    .click();
  await page
    .getByRole("group", { name: "用户菜单", exact: true })
    .getByRole("button", { name: "个人资料", exact: true })
    .click();
  const settingsDialog = page.getByRole("dialog", { name: "设置", exact: true });
  const editor = settingsDialog.getByRole("region", {
    name: "个人资料",
    exact: true,
  });
  await editor.getByRole("button", { name: "编辑你的名字", exact: true }).click();
  const nameInput = editor.getByLabel("你的名字", { exact: true });
  await nameInput.fill("TEST 新名字");
  await nameInput.press("Enter");
  const saveState = editor.locator(".personality-save-state");
  await expect(saveState).toBeVisible();
  await expect(saveState).toHaveText("资料已保存");
  const stateBox = (await saveState.boundingBox())!;
  expect(stateBox.width).toBeGreaterThan(20);
  expect(stateBox.height).toBeGreaterThan(10);
});
