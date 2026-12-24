import { test, expect, type Route } from "@playwright/test";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { PlatformClient } from "../apps/web/src/platform-client.js";
import { HttpApplicationClient } from "../packages/core/src/http-application-client.js";
import { openLibrary } from "./application-helpers.js";

test("既有 PDF 在阅读器中保留真实画布、中文文字层、分页批注与重开", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto("/");
  const title = "PDF 阅读-" + Date.now();
  await page.getByRole("button", { name: "新建项目", exact: true }).click();
  await page.getByLabel("项目名称", { exact: true }).fill(title);
  await page.getByRole("button", { name: "创建", exact: true }).click();
  const boot = (await (
    await page.request.get("/api/platform/bootstrap")
  ).json()) as { csrfToken: string };
  const platform = await PlatformClient.connect(
    new HttpApplicationClient("http://127.0.0.1:65421"),
  );
  const project = (await platform.allProjects()).find((p) => p.title === title);
  expect(project, "新建项目应保存在 Platform").toBeDefined();
  const imported = await page.request.post("/api/import/pdf", {
    headers: {
      Origin: new URL(page.url()).origin,
      "X-Morphz-Token": boot.csrfToken,
      "X-Command-Id": randomUUID(),
      "X-Project-Id": project!.id,
      "X-Source-Path": "reader.pdf",
      "Content-Type": "application/pdf",
    },
    data: readFileSync(new URL("./fixtures/reader.pdf", import.meta.url)),
  });
  expect(imported.ok(), await imported.text()).toBe(true);
  const { entityId } = (await imported.json()) as { entityId: string };
  await openLibrary(page);
  await page.locator(".artifact-card").filter({ hasText: "reader" }).click();
  // Existing PDFs now open in the same reader as new imports, not the retired
  // object PDF toolbar. Hidden application instances must not match this test.
  const paper = page.locator(".reading-app:visible");
  await expect(paper.locator(".pdf-text-layer")).toContainText("DESIGN NOTES");
  await expect(page.getByText(/阅读进度未保存/)).toHaveCount(0);
  await expect(paper.locator(".pdf-text-layer")).toContainText("合成测试资料");
  await expect(page.getByText("正在渲染第 1 页…")).toHaveCount(0);
  const toolbar = page.locator(".topbar .reader-toolbar");
  await expect(toolbar).toBeVisible();
  await expect(
    page
      .locator(".topbar .breadcrumb strong", { hasText: /^reader$/ })
      .or(toolbar.getByRole("heading", { name: "reader", exact: true })),
  ).toHaveCount(1);
  expect((await toolbar.boundingBox())!.height).toBeLessThanOrEqual(48);
  await page.getByRole("button", { name: "阅读设置", exact: true }).click();
  const settings = paper.getByRole("complementary", { name: "阅读设置" });
  // A fixed-layout PDF is not re-typeset: do not offer inert typography controls.
  await expect(settings.getByLabel("阅读字号", { exact: true })).toHaveCount(0);
  await expect(settings.getByLabel("阅读字体", { exact: true })).toHaveCount(0);
  const readPosition = async () => {
    const response = await page.request.get(
      `/api/reader/state?artifactId=${entityId}&revision=1`,
    );
    expect(response.ok()).toBeTruthy();
    return (
      (await response.json()) as {
        position: {
          location: {
            sourceId: string;
            sectionId: string;
            start: number;
            end: number;
          };
          preferences: { fontSize: number; font: string; theme: string };
          revision: number;
        } | null;
      }
    ).position;
  };
  await expect
    .poll(async () => (await readPosition())?.revision ?? 0)
    .toBeGreaterThan(0);
  type Position = NonNullable<Awaited<ReturnType<typeof readPosition>>>;
  type PositionWrite = {
    artifactId: string;
    revision: number;
    command: {
      action: string;
      artifactId: string;
      artifactRevision: number;
      location: Position["location"];
      preferences: Position["preferences"];
      expectedRevision: number;
    };
  };
  const commandRoute = "**/api/reader/commands";
  let releasePositionWrite = () => {};
  let capturePositionWrite = (_write: PositionWrite) => {};
  const resumePositionWrite = new Promise<void>((resolve) => {
    releasePositionWrite = resolve;
  });
  const capturedPositionWrite = new Promise<PositionWrite>((resolve) => {
    capturePositionWrite = resolve;
  });
  let captured = false;
  const pausePositionWrite = async (route: Route) => {
    const request = route.request();
    if (request.method() !== "POST") {
      await route.continue();
      return;
    }
    const write = request.postDataJSON() as PositionWrite;
    if (
      captured ||
      write.artifactId !== entityId ||
      write.revision !== 1 ||
      write.command?.action !== "save-position" ||
      write.command.artifactId !== entityId ||
      write.command.artifactRevision !== 1 ||
      write.command.preferences.theme !== "paper"
    ) {
      await route.continue();
      return;
    }
    captured = true;
    capturePositionWrite(write);
    await resumePositionWrite;
    await route.continue();
  };
  await page.route(commandRoute, pausePositionWrite);
  try {
    const staleWrite = page.waitForResponse(
      (response) =>
        response.url().endsWith("/api/reader/commands") &&
        response.status() === 409,
    );
    // Hold the real UI request before the external write; live SSE invalidation
    // may otherwise refresh the Reader before it can issue a stale command.
    await settings.getByLabel("阅读主题", { exact: true }).selectOption("paper");
    const uiWrite = await capturedPositionWrite;
    const current = (await readPosition())!;
    expect(uiWrite.command.expectedRevision).toBe(current.revision);
    expect(uiWrite.command.location).toEqual(current.location);
    expect(uiWrite.command.preferences).toEqual({
      ...current.preferences,
      theme: "paper",
    });
    const accepted = await page.request.post("/api/reader/commands", {
      headers: {
        Origin: new URL(page.url()).origin,
        "X-Morphz-Token": boot.csrfToken,
      },
      data: {
        commandId: randomUUID(),
        artifactId: entityId,
        revision: 1,
        command: {
          action: "save-position",
          artifactId: entityId,
          artifactRevision: 1,
          location: current.location,
          preferences: { ...current.preferences, theme: "paper" },
          expectedRevision: current.revision,
        },
      },
    });
    expect(accepted.ok(), await accepted.text()).toBe(true);
    releasePositionWrite();
    await staleWrite;
  } finally {
    releasePositionWrite();
    await page.unroute(commandRoute, pausePositionWrite);
  }
  await expect(page.getByText(/阅读进度未保存/)).toHaveCount(0);
  await expect(paper).toHaveAttribute("data-theme", "paper");
  await settings.getByLabel("阅读主题", { exact: true }).selectOption("system");
  await expect
    .poll(async () => (await readPosition())?.preferences.theme)
    .toBe("system");
  await settings
    .getByRole("button", { name: "关闭阅读侧栏", exact: true })
    .click();
  for (const width of [1440, 760]) {
    await page.setViewportSize({ width, height: 900 });
    await expect
      .poll(async () => {
        const bar = await paper.locator(".reader-viewport").boundingBox();
        const canvas = await paper.locator(".pdf-page").boundingBox();
        // Resizing may briefly unmount the old PDF canvas while its replacement
        // renders. Keep polling the same geometry bound instead of throwing.
        return bar && canvas ? canvas.y - bar.y : Infinity;
      })
      .toBeLessThanOrEqual(64);
    const ocr = paper.locator(".reader-ocr-controls");
    await expect(ocr).not.toHaveAttribute("open");
    expect((await ocr.boundingBox())!.height).toBeLessThanOrEqual(36);
    await ocr.getByText("扫描文字识别", { exact: true }).click();
    await expect(ocr.getByLabel("OCR 阅读顺序", { exact: true })).toBeVisible();
    await ocr.getByText("扫描文字识别", { exact: true }).click();
    const paging = (await page.locator(".reader-page-count").boundingBox())!;
    expect(paging.x + paging.width).toBeLessThanOrEqual(width);
    await expect(toolbar).toHaveJSProperty(
      "scrollWidth",
      await toolbar.evaluate((e) => e.clientWidth),
    );
    await page.screenshot({ path: `test-results/pdf-integrated-${width}.png` });
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  expect(
    await paper
      .locator(".pdf-page canvas")
      .evaluate((canvas: HTMLCanvasElement) => canvas.width),
  ).toBeGreaterThan(300);
  await paper.getByRole("button", { name: "下一页", exact: true }).click();
  await expect(paper.locator(".pdf-text-layer")).toContainText(
    "durable butterfly",
  );
  await expect(page.getByText("正在渲染第 2 页…")).toHaveCount(0);
  await expect(paper.locator(".pdf-page")).toBeVisible();
  await paper
    .locator(".pdf-page")
    .screenshot({ path: "test-results/pdf-page.png" });
  await page.getByRole("button", { name: "搜索资料", exact: true }).click();
  await page.getByLabel("全文搜索").fill("durable butterfly");
  await page.getByLabel("搜索项目范围").selectOption({ label: title });
  await expect(
    page.getByRole("dialog").getByText(/durable butterfly/),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await paper
    .locator(".pdf-text-layer span")
    .filter({ hasText: "durable butterfly" })
    .first()
    .click({ clickCount: 3 });
  await page
    .getByRole("toolbar", { name: "阅读选文操作" })
    .getByRole("button", { name: "批注选文", exact: true })
    .click();
  await page
    .getByLabel("批注内容", { exact: true })
    .fill("这段原文需要进一步解释。");
  await page.getByRole("button", { name: "保存批注", exact: true }).click();
  await expect
    .poll(async () => {
      const response = await page.request.get(
        `/api/reader/marks?artifactId=${entityId}&revision=1&limit=50`,
      );
      expect(response.ok()).toBeTruthy();
      const state = (await response.json()) as {
        marks: Array<{
          location: { sectionId: string };
          kind: string;
          note: string;
          quote: string;
          deletedAt: string | null;
        }>;
      };
      return state.marks.some(
        (mark) =>
          !mark.deletedAt &&
          mark.location.sectionId === "page-2" &&
          mark.kind === "note" &&
          mark.note === "这段原文需要进一步解释。" &&
          mark.quote.includes("durable butterfly"),
      );
    })
    .toBe(true);
  await page.reload();
  await expect(page.getByRole("main")).toBeVisible({ timeout: 20_000 });
  await expect(paper.locator(".pdf-page")).toBeVisible();
  await expect(page.locator(".reader-page-count")).toHaveText("2 / 2");
  await expect(paper.locator(".pdf-text-layer")).toContainText(
    "durable butterfly",
  );
  await page.getByRole("button", { name: "书签与批注", exact: true }).click();
  await expect(
    page.getByRole("complementary", { name: "阅读标注" }),
  ).toContainText("这段原文需要进一步解释。");
  await page.screenshot({
    path: "test-results/pdf-reader.png",
    fullPage: false,
  });
  expect(errors).toEqual([]);
});
