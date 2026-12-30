import { test, expect, type Page } from "@playwright/test";
import { join } from "node:path";
import { PlatformClient } from "../apps/web/src/platform-client.js";
import { HttpApplicationClient } from "../packages/core/src/http-application-client.js";
import { openInput, openWorkspaceDesk, reloadWorkspace } from "./interaction-helpers.js";

const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=";
type DroppedFile = { name: string; image?: boolean; size?: number };

async function dragFiles(
  page: Page,
  files: DroppedFile[],
  options: {
    event?: "dragenter" | "dragover" | "dragleave" | "drop";
    target?: "input" | "button" | "content" | "outside";
    text?: string;
    directory?: boolean;
  } = {},
) {
  const target =
    options.target === "outside"
      ? page.getByRole("navigation", { name: "主导航" })
      : options.target === "input"
        ? page.getByLabel("AI 输入内容")
        : options.target === "button"
          ? page.getByRole("button", { name: "新建或添加", exact: true })
          : page.locator(".primary-panel > main");
  return target.evaluate(
    (element, { files, options, png }) => {
      const data = new DataTransfer();
      if (options.text) data.setData("text/plain", options.text);
      for (const file of files) {
        const bytes = file.image
          ? Uint8Array.from(atob(png), (c) => c.charCodeAt(0))
          : file.size
            ? new Uint8Array(file.size)
            : "TEST 拖入附件";
        data.items.add(
          new File([bytes], file.name, {
            type: file.image ? "image/png" : "text/plain",
          }),
        );
      }
      const event = new DragEvent(options.event ?? "drop", {
        dataTransfer: data,
        bubbles: true,
        cancelable: true,
      });
      const entry = Object.getOwnPropertyDescriptor(
        DataTransferItem.prototype,
        "webkitGetAsEntry",
      );
      if (options.directory)
        Object.defineProperty(DataTransferItem.prototype, "webkitGetAsEntry", {
          configurable: true,
          value(this: DataTransferItem) {
            return { isDirectory: this.getAsFile()?.name === "TEST-folder" };
          },
        });
      try {
        return !element.dispatchEvent(event);
      } finally {
        if (options.directory && entry)
          Object.defineProperty(
            DataTransferItem.prototype,
            "webkitGetAsEntry",
            entry,
          );
      }
    },
    { files, options, png },
  );
}

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "对话", exact: true })
    .click();
  await expect(page.locator("html")).not.toHaveAttribute(
    "data-startup-paint",
    "splash",
    { timeout: 10_000 },
  );
});

test("消息区和输入框各自高亮；离开内容区清除提示，附件不发送也不创建内容", async ({
  page,
}) => {
  const source = await PlatformClient.connect(
    new HttpApplicationClient("http://127.0.0.1:65421"),
  );
  const before = await source.contentCounts();
  const submitted: string[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      new URL(request.url()).pathname === "/api/platform/messages"
    )
      submitted.push(request.url());
  });
  const input = page.getByLabel("AI 输入内容");
  const composer = page.locator(".composer");
  await input.fill("TEST 原文字保留");
  const files = [
    { name: "TEST-drop.txt" },
    { name: "TEST-image.png", image: true },
  ];
  expect(await dragFiles(page, files, { event: "dragenter" })).toBe(true);
  await expect(composer).toHaveAttribute("data-file-drop", "choose");
  await expect(page.locator(".composer-drop-hint-content")).toHaveAttribute(
    "data-current",
    "true",
  );
  expect(
    await dragFiles(page, files, { event: "dragover", target: "input" }),
  ).toBe(true);
  await expect(page.locator(".composer-drop-hint-local")).toHaveAttribute(
    "data-current",
    "true",
  );
  // Both entire regions remain visible as destinations while the input is active.
  const inactiveContent = page.locator(".composer-drop-hint-content");
  await expect(inactiveContent).not.toHaveAttribute("data-current");
  await expect(inactiveContent).not.toHaveCSS(
    "background-color",
    "rgba(0, 0, 0, 0)",
  );
  const upper = (await inactiveContent.boundingBox())!;
  const panel = (await page.locator(".primary-panel").boundingBox())!;
  const inputArea = (await composer.boundingBox())!;
  expect(upper.width).toBeGreaterThan(panel.width * 0.97);
  expect(upper.height).toBeGreaterThan((inputArea.y - panel.y) * 0.95);
  expect(upper.y + upper.height).toBeLessThanOrEqual(inputArea.y);
  const lower = (await page
    .locator(".composer-drop-hint-local")
    .boundingBox())!;
  expect(lower.width).toBeGreaterThan(inputArea.width * 0.98);
  expect(lower.height).toBeGreaterThan(inputArea.height * 0.98);
  await dragFiles(page, files, { event: "dragenter", target: "button" });
  await dragFiles(page, files, { event: "dragleave", target: "input" });
  await expect(composer).toHaveAttribute("data-file-drop", "choose");
  await dragFiles(page, files, { event: "dragleave", target: "button" });
  await expect(composer).not.toHaveAttribute("data-file-drop");
  await page.evaluate(() => {
    document.documentElement.style.zoom = "2";
  });
  await dragFiles(page, files, { event: "dragenter", target: "input" });
  const contentBounds = (await page
    .locator(".composer-drop-hint-content")
    .boundingBox())!;
  const composerBounds = (await composer.boundingBox())!;
  expect(contentBounds.y + contentBounds.height).toBeLessThanOrEqual(
    composerBounds.y,
  );
  await dragFiles(page, files, { event: "dragleave", target: "input" });
  await page.evaluate(() => {
    document.documentElement.style.zoom = "";
  });
  expect(await dragFiles(page, files, { target: "outside" })).toBe(false);
  await expect(page.getByLabel("消息附件", { exact: true })).toHaveCount(0);
  await dragFiles(page, files, { event: "dragenter" });
  expect(
    await dragFiles(page, files, { text: "file:///private/TEST-drop.txt" }),
  ).toBe(true);
  await expect(composer).not.toHaveAttribute("data-file-drop");
  const attachments = page.getByLabel("消息附件", { exact: true });
  await expect(
    attachments.getByRole("button", { name: /^移除附件/ }),
  ).toHaveCount(2);
  await expect(input).toHaveValue("TEST 原文字保留");
  await expect(input).toBeFocused();
  await reloadWorkspace(page);
  await expect(
    attachments.getByRole("button", { name: /^移除附件/ }),
  ).toHaveCount(2);
  await expect(input).toHaveValue("TEST 原文字保留");
  await page.getByRole("button", { name: "移除附件 TEST-image.png" }).click();
  await expect(
    attachments.getByRole("button", { name: /^移除附件/ }),
  ).toHaveCount(1);
  expect(await source.contentCounts()).toEqual(before);
  expect(submitted).toEqual([]);
});

test("文字、路径和URL拖动保留原生行为，消息区混拖文件夹不上传任何文件", async ({
  page,
}) => {
  const uploads: string[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      new URL(request.url()).pathname === "/api/attachments"
    )
      uploads.push(request.url());
  });
  const input = page.getByLabel("AI 输入内容");
  await input.fill("TEST 未改动文字");
  for (const event of ["dragenter", "dragover", "drop"] as const) {
    expect(
      await dragFiles(page, [], {
        event,
        target: "input",
        text: "文字\nfile:///private/example.txt\nhttps://example.com/image.png",
      }),
    ).toBe(false);
    await expect(page.locator(".composer")).not.toHaveAttribute(
      "data-file-drop",
    );
  }
  expect(
    await dragFiles(
      page,
      [{ name: "TEST-other.txt" }, { name: "TEST-folder" }],
      { directory: true },
    ),
  ).toBe(true);
  await expect(page.getByRole("alert")).toContainText("上传附件不支持文件夹");
  await expect(page.getByLabel("消息附件", { exact: true })).toHaveCount(0);
  await expect(input).toHaveValue("TEST 未改动文字");
  expect(uploads).toEqual([]);
});

test("拖入沿用大小和8个附件限制，失败不丢成功附件或文字", async ({ page }) => {
  const uploads: string[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      new URL(request.url()).pathname === "/api/attachments"
    )
      uploads.push(request.url());
  });
  const input = page.getByLabel("AI 输入内容");
  await input.fill("TEST 超限仍保留");
  await dragFiles(page, [
    { name: "TEST-large.txt", size: 20 * 1024 * 1024 + 1 },
    { name: "TEST-valid.txt" },
  ]);
  await expect(page.getByRole("alert")).toContainText("20 MB");
  await expect(
    page.getByRole("button", { name: "移除附件 TEST-valid.txt" }),
  ).toBeEnabled();
  expect(uploads).toHaveLength(1);
  await dragFiles(
    page,
    Array.from({ length: 8 }, (_, i) => ({ name: `TEST-overflow-${i}.txt` })),
  );
  await expect(page.getByRole("alert")).toContainText("最多附加 8 个文件");
  expect(uploads).toHaveLength(1);
  await expect(input).toHaveValue("TEST 超限仍保留");
});

test("上传失败显示真实错误，批次中成功文件仍可预览移除", async ({ page }) => {
  let attempt = 0;
  await page.route("**/api/attachments", async (route) => {
    if (++attempt === 1)
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({
          code: "unavailable",
          message: "TEST 上传不可用",
        }),
      });
    else await route.continue();
  });
  const input = page.getByLabel("AI 输入内容");
  await input.fill("TEST 上传失败保留");
  await dragFiles(page, [
    { name: "TEST-failed.txt" },
    { name: "TEST-success.txt" },
  ]);
  await expect(page.getByRole("alert")).toContainText("TEST-failed.txt");
  await expect(
    page.getByRole("button", { name: "移除附件 TEST-success.txt" }),
  ).toBeEnabled();
  await expect(
    page.getByRole("button", { name: "移除附件 TEST-failed.txt" }),
  ).toHaveCount(0);
  await expect(input).toHaveValue("TEST 上传失败保留");
});

test("上传中重复拖入不会新增上传；切换场景后迟到附件仍归原草稿", async ({
  page,
}) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let uploads = 0;
  await page.route("**/api/attachments", async (route) => {
    uploads++;
    await gate;
    await route.continue();
  });
  const request = page.waitForRequest("**/api/attachments");
  await page.getByLabel("AI 输入内容").fill("TEST 原范围草稿");
  await dragFiles(page, [{ name: "TEST-slow.txt" }]);
  await request;
  await dragFiles(page, [{ name: "TEST-retry.txt" }], { event: "dragenter" });
  await expect(page.locator(".composer")).not.toHaveAttribute("data-file-drop");
  await dragFiles(page, [{ name: "TEST-retry.txt" }]);
  await expect(page.getByRole("alert")).toContainText("请稍后再添加文件");
  await openWorkspaceDesk(page);
  release();
  await expect(page.getByLabel("消息附件", { exact: true })).toHaveCount(0);
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "对话", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "移除附件 TEST-slow.txt" }),
  ).toBeEnabled();
  await expect(
    page.getByRole("button", { name: "移除附件 TEST-retry.txt" }),
  ).toHaveCount(0);
  await expect(page.getByLabel("AI 输入内容")).toHaveValue("TEST 原范围草稿");
  expect(uploads).toBe(1);
});

test("＋可以选本地或附件，同一个草稿里的本地文件上传失败可重试", async ({
  page,
}) => {
  let requests = 0;
  await page.route("**/api/attachments", async (route) => {
    if (++requests === 1)
      await route.fulfill({
        status: 503,
        json: { message: "TEST 附件服务暂不可用" },
      });
    else await route.continue();
  });
  const name = "TEST-local-to-attachment.txt";
  const input = page.getByLabel("AI 输入内容");
  await input.fill("TEST 保留原草稿");
  const plus = page.getByRole("button", { name: "新建或添加", exact: true });
  await plus.click();
  const chooseLocal = page.getByRole("button", {
    name: "访问本地文件",
    exact: true,
  });
  const directUpload = page.getByRole("button", {
    name: "上传到会话",
    exact: true,
  });
  await expect(chooseLocal).toBeVisible();
  await expect(directUpload).toBeVisible();
  const selected = page.waitForEvent("filechooser");
  await chooseLocal.click();
  await (
    await selected
  ).setFiles({
    name,
    mimeType: "text/plain",
    buffer: Buffer.from("TEST browser local file"),
  });
  await expect(
    page.getByRole("button", { name: "移除文件 " + name }),
  ).toBeVisible();
  expect(requests).toBe(0);
  await reloadWorkspace(page);
  const chip = page.locator(".composer .message-file-chip");
  await expect(chip).toHaveText(name);
  await expect(chip.locator('[data-file-kind="file"]')).toBeVisible();
  const convert = page.getByRole("button", { name: "转为附件 " + name });
  await convert.click();
  await expect(page.getByRole("alert")).toContainText("TEST 附件服务暂不可用");
  await expect(convert).toBeEnabled();
  await expect(input).toHaveValue("TEST 保留原草稿");
  await convert.click();
  await expect(
    page.getByRole("button", { name: "移除附件 " + name }),
  ).toHaveCount(1);
  await expect(
    page.getByRole("button", { name: "移除文件 " + name }),
  ).toHaveCount(0);
  await expect(input).toHaveValue("TEST 保留原草稿");
  expect(requests).toBe(2);
  await expect(chip).toHaveText(name);
  await expect(chip.locator('[data-file-kind="uploaded"]')).toBeVisible();

  await plus.click();
  const explicit = page.waitForEvent("filechooser");
  await directUpload.click();
  await (
    await explicit
  ).setFiles({
    name: "TEST-explicit-upload.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("TEST explicit upload"),
  });
  await expect(
    page.getByRole("button", { name: "移除附件 TEST-explicit-upload.txt" }),
  ).toBeVisible();
  expect(requests).toBe(3);
});

test("输入框收起时，拖到内容区仍可上传到草稿", async ({ page }) => {
  await openWorkspaceDesk(page);
  await expect(page.locator(".topbar .toolbar-title")).toHaveText("应用管理");
  // A launcher click can collapse the previous unpinned composer next frame.
  // Start from the focused composer on this surface before collapsing it.
  const input = await openInput(page);
  await page.getByRole("button", { name: "收起 AI 输入框", exact: true }).click();
  await expect(input).toHaveCount(0);
  await expect(page.locator(".composer-reopen")).toBeVisible();
  const files = [{ name: "TEST-collapsed-drop.txt" }];
  await dragFiles(page, files, { event: "dragenter" });
  await expect(page.locator(".composer-drop-hint-content")).toHaveAttribute(
    "data-current",
    "true",
  );
  await expect(page.locator(".composer-drop-hint-local")).toHaveCount(0);
  await dragFiles(page, files);
  await expect(input).toBeVisible();
  await expect(
    page.getByRole("button", { name: "移除附件 TEST-collapsed-drop.txt" }),
  ).toBeVisible();
});

test("云端会话明确字节上传，浏览器本地读取给出独立说明", async ({ page }) => {
  await page.route(/\/api\/platform\/bootstrap(?:\?.*)?$/, async (route) => {
    const { "if-none-match": _etag, ...headers } = route.request().headers();
    const response = await route.fetch({ headers });
    const boot = await response.json();
    await route.fulfill({
      response,
      json: {
        ...boot,
        capabilities: { ...boot.capabilities, cloudWorkspaceProjection: true },
      },
    });
  });
  await reloadWorkspace(page);
  const input = page.getByLabel("AI 输入内容");
  await input.fill("TEST 文件留存位置");
  await dragFiles(page, [{ name: "TEST-cloud.txt" }], { event: "dragenter" });
  const content = page.locator(".composer-drop-hint-content");
  await expect(content).toHaveAttribute("data-current", "true");
  await expect(content).toContainText("上传到云端");
  await expect(content).toContainText("完整文件将保存为消息附件");
  await expect(page.locator(".composer-drop-hint-local")).toContainText(
    "文件仅暂存在当前浏览器",
  );
  const screenshotDir = process.env.MORPHZ_BROWSER_EDGE_SCREENSHOTS;
  if (screenshotDir) {
    await page.screenshot({
      path: join(screenshotDir, "cloud-drag-upload.png"),
      animations: "disabled",
      scale: "css",
    });
  }
  await dragFiles(page, [{ name: "TEST-cloud.txt" }], { event: "dragleave" });
  await page.getByRole("button", { name: "新建或添加", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "上传到云端", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "访问本地文件", exact: true }),
  ).toBeVisible();
});

test("窄屏长文件名在草稿与消息中都只显示一行，上传标记保留", async ({
  page,
}, info) => {
  const name = "TEST-采访提纲与时间线核对".repeat(6) + ".txt";
  await page.getByLabel("AI 输入内容").fill("TEST 核对提纲");
  await page.setViewportSize({ width: 390, height: 780 });
  await dragFiles(page, [{ name }], { target: "input" });
  const draft = page.locator(".composer .message-file-chip");
  await expect(draft).toHaveText(name);
  await expect(draft.locator('[data-file-kind="file"]')).toBeVisible();
  const checkFit = async (chip: typeof draft) => {
    await expect(chip).toHaveText(name);
    const label = chip.locator(".message-file-name");
    await expect(label).toHaveAttribute("title", name);
    expect(
      await label.evaluate((el) => {
        const style = getComputedStyle(el);
        const row = el.closest(".message-attachments")!;
        return (
          style.textOverflow === "ellipsis" &&
          el.scrollWidth > el.clientWidth &&
          el.clientWidth > 0 &&
          el.getBoundingClientRect().height <=
            Math.ceil(parseFloat(style.lineHeight)) &&
          row.scrollWidth <= row.clientWidth + 1
        );
      }),
    ).toBe(true);
  };
  await checkFit(draft);
  await page.getByRole("button", { name: "转为附件 " + name }).click();
  await expect(draft.locator('[data-file-kind="uploaded"]')).toBeVisible();
  await checkFit(draft);
  await page
    .locator(".composer")
    .screenshot({ path: info.outputPath("draft-narrow.png") });
  await page.getByRole("button", { name: "保存输入", exact: true }).click();
  const sent = page
    .locator(".human-message")
    .getByRole("button", { name: "预览附件 " + name, exact: true });
  await expect(sent.locator('[data-file-kind="uploaded"]')).toBeVisible();
  await checkFit(sent);
  await sent.screenshot({ path: info.outputPath("sent-narrow.png") });
});
