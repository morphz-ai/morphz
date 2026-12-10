import { test, expect } from "@playwright/test";
import { PlatformClient } from "../apps/web/src/platform-client.js";
import { HttpApplicationClient } from "../packages/core/src/http-application-client.js";

test("PDF 附件调宽后文字不叠加，分页与草稿保持，不创建内容", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const submittedInputs: string[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      new URL(request.url()).pathname === "/api/platform/messages"
    )
      submittedInputs.push(request.url());
  });
  const source = await PlatformClient.connect(
    new HttpApplicationClient("http://127.0.0.1:65421"),
  );
  const before = await source.contentCounts();
  await page.goto("/");
  await page.getByRole("button", { name: "对话", exact: true }).click();
  const input = page.getByLabel("AI 输入内容");
  await input.fill("PDF 附件回归，不发送");
  await page
    .getByLabel("消息附件文件")
    .setInputFiles("tests/fixtures/reader.pdf");
  await page
    .getByRole("button", { name: "预览附件 reader.pdf", exact: true })
    .click();
  const dialog = page.getByRole("dialog", { name: "附件预览：reader.pdf" });
  const layer = dialog.locator(".pdf-text-layer");
  await expect(layer).toContainText("DESIGN NOTES");
  await expect(dialog.getByText("正在渲染第 1 页…")).toHaveCount(0);
  const originalText = await layer.textContent();
  const originalCount = await layer.locator("span").count();
  const widths: number[] = [];
  let priorWidth: number | undefined;
  for (const width of [1440, 760, 390, 1440]) {
    await page.setViewportSize({ width, height: 960 });
    await expect(layer).toContainText("DESIGN NOTES");
    let renderedWidth = 0;
    await expect
      .poll(async () => {
        // Resize replaces the page: readiness, alignment and width must come
        // from one current DOM sample, not a later detached canvas locator.
        const sample = await dialog.locator(".pdf-page").evaluate((element) => {
          const canvas = element.querySelector("canvas");
          const text = element.querySelector(".pdf-text-layer");
        if (element.getAttribute("aria-busy") !== "false" || !canvas || !text)
            return { width: 0, alignment: Infinity };
          const canvasWidth = canvas.getBoundingClientRect().width;
          const textWidth = text.getBoundingClientRect().width;
          return {
            width: canvasWidth,
            alignment:
              canvasWidth > 0 && textWidth > 0
                ? Math.abs(canvasWidth - textWidth)
                : Infinity,
          };
        });
        renderedWidth = sample.width;
        // setViewportSize acknowledges the viewport, not ResizeObserver and
        // the asynchronous PDF render. Never accept the previous ready page.
        if (priorWidth !== undefined && Math.abs(sample.width - priorWidth) < 2)
          return Infinity;
        return sample.alignment;
      })
      .toBeLessThan(2);
    await expect(layer).toHaveText(originalText!);
    await expect(layer.locator("span")).toHaveCount(originalCount);
    widths.push(renderedWidth);
    priorWidth = renderedWidth;
  }
  expect(Math.max(...widths) - Math.min(...widths)).toBeGreaterThan(100);
  await dialog.getByRole("button", { name: "附件下一页" }).click();
  await expect(layer).toContainText("durable butterfly");
  await dialog.getByRole("button", { name: "附件上一页" }).click();
  await expect(layer).toHaveText(originalText!);
  await expect(layer.locator("span")).toHaveCount(originalCount);
  await dialog.getByRole("button", { name: "关闭附件预览" }).click();
  await expect(input).toHaveValue("PDF 附件回归，不发送");
  await expect(
    page.getByRole("button", { name: "移除附件 reader.pdf" }),
  ).toBeVisible();
  expect(await source.contentCounts()).toEqual(before);
  expect(submittedInputs).toEqual([]);
  expect(errors).toEqual([]);
});
