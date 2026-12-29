import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import react from "@vitejs/plugin-react";
import { build } from "vite";
import { chromium, expect } from "@playwright/test";
import { mountedAppPostcss } from "./fixtures/current-app-css.js";

test("real Desktop and Dashboard discussion components preserve main drafts, scope subscriptions, and fit both themes and viewport sizes", async (context) => {
  const cache = await mkdtemp(resolve(tmpdir(), "morphz-discussions-ui-"));
  const executable = process.env.MORPHZ_TEST_BROWSER_EXECUTABLE;
  assert(
    existsSync(executable || chromium.executablePath()),
    "test entry must prepare a browser",
  );
  const browser = await chromium.launch({
    headless: true,
    executablePath: executable || undefined,
  });
  context.after(async () => {
    await browser.close();
    await rm(cache, { recursive: true, force: true });
  });
  const screenshots = process.env.MORPHZ_DISCUSSION_REVIEW_DIR;
  if (screenshots) await mkdir(screenshots, { recursive: true });
  const geometry: unknown[] = [];
  const desktopCss = [
    ...readFileSync("apps/web/src/main.tsx", "utf8").matchAll(
      /import\s+["'](\.\/[^"']+\.css)["'];/g,
    ),
  ]
    .map(
      (match) =>
        `import ${JSON.stringify(resolve("apps/web/src", match[1]!))};`,
    )
    .join("\n");
  // Each complete surface keeps the original 60s test limit and all four
  // viewport/theme combinations. An earlier suite-wide timer coupled the
  // second surface to the first surface's compile and browser work.
  for (const lane of ["desktop", "dashboard"] as const)
    await context.test(lane, { timeout: 60000 }, async (context) => {
      const fixture = resolve(
        `tests/fixtures/${lane === "desktop" ? "comment" : "dashboard"}-discussions-mounted.tsx`,
      );
      const entry =
        (lane === "desktop"
          ? desktopCss
          : `import ${JSON.stringify(resolve("../dashboard/src/index.css"))};\nimport ${JSON.stringify(resolve("../dashboard/src/App.css"))};`) +
        `\nimport ${JSON.stringify(fixture)};`;
      const output = await build({
        configFile: false,
        root: resolve("apps/web"),
        cacheDir: cache,
        css: lane === "desktop" ? { postcss: mountedAppPostcss() } : undefined,
        mode: "development",
        resolve: { dedupe: ["react", "react-dom"] },
        define: {
          "process.env.NODE_ENV": JSON.stringify("development"),
          "import.meta.env.DEV": "true",
          "import.meta.env.PROD": "false",
        },
        build: {
          write: false,
          minify: false,
          cssMinify: false,
          lib: {
            entry: "/__discussions.js",
            name: "DiscussionFixture",
            formats: ["iife"],
          },
        },
        plugins: [
          react(),
          {
            name: "discussion-fixture",
            resolveId: (id) =>
              id === "/__discussions.js" ? "\0discussion-fixture" : undefined,
            load: (id) => (id === "\0discussion-fixture" ? entry : undefined),
          },
        ],
        logLevel: "error",
      });
      const outputs = Array.isArray(output) ? output : [output];
      assert.equal(outputs.length, 1);
      const built = outputs[0]!;
      assert("output" in built);
      const javascript = built.output.find((item) => item.type === "chunk")!;
      assert(javascript.type === "chunk");
      const stylesheet = built.output
        .filter(
          (item) => item.type === "asset" && item.fileName.endsWith(".css"),
        )
        .map((item) => (item.type === "asset" ? item.source : ""))
        .join("\n");
      for (const theme of ["light", "dark"])
        for (const width of [1440, 760]) {
          const page = await browser.newPage({
              viewport: { width, height: 900 },
              hasTouch: width === 760,
            }),
            errors: string[] = [];
          page.setDefaultTimeout(5000);
          // Cold Chromium navigation and parsing the real application bundle
          // are fixture setup, not an interaction. The lane still has one
          // 60s deadline for all four pages, including reloads and checks.
          page.setDefaultNavigationTimeout(60_000);
          page.on("pageerror", (error) => errors.push(error.message));
          await page.route("**/*", async (route) => {
            const path = new URL(route.request().url()).pathname;
            if (path === "/fixture")
              await route.fulfill({
                contentType: "text/html",
                body: '<!doctype html><html lang="zh"><head><meta charset="UTF-8"><link rel="stylesheet" href="/fixture.css"></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>',
              });
            else if (path === "/fixture.js")
              await route.fulfill({
                contentType: "text/javascript",
                body: javascript.code,
              });
            else if (path === "/fixture.css")
              await route.fulfill({
                contentType: "text/css",
                body: stylesheet,
              });
            else await route.abort("failed");
          });
          context.after(async () => {
            if (errors.length)
              context.diagnostic(
                JSON.stringify({ lane, theme, width, errors }),
              );
            if (!page.isClosed()) await page.close();
          });
          const response = await page.goto(
            `http://${lane === "desktop" ? "localhost" : "fixture.test"}/fixture?theme=${theme}`,
          );
          assert.equal(response?.status(), 200, `${lane} ${theme} ${width} fixture`);
          await expect(page.locator("#source-a")).toBeVisible();
          const discussSelection = async () => {
            await page.locator("#source-a").evaluate((node) => {
              const selection = getSelection()!,
                range = document.createRange();
              range.selectNodeContents(node);
              selection.removeAllRanges();
              selection.addRange(range);
              document.dispatchEvent(new Event("selectionchange"));
            });
            await expect(
              page.getByRole("button", { name: "加入对话", exact: true }),
            ).toBeVisible();
            await page
              .getByRole("button", { name: "讨论", exact: true })
              .click();
          };
          if (lane === "desktop") await discussSelection();
          else
            await page.evaluate(() =>
              Reflect.get(window, "discussionFixture").open("a"),
            );
          const input = page.getByRole("textbox", {
            name: "讨论消息",
            exact: true,
          });
          const send = async (draft: string) => {
            await input.fill(draft);
            await input.press("Enter");
            if (lane === "dashboard" && width === 760) {
              // On a touch-only viewport Enter is a newline. The explicit
              // form submission must still send that same discussion draft.
              await expect(input).toHaveValue(draft + "\n");
              await page
                .getByRole("button", { name: "发送讨论消息", exact: true })
                .click();
            }
            await expect(input).toHaveValue("");
          };
          await expect(input).toBeVisible();
          const question = "这段如何保留主线？";
          if (lane === "desktop" && theme === "light") {
            const commands = () => page.evaluate(() =>
              Reflect.get(window, "discussionFixture").report().requests
                .filter((r: { method: string }) => r.method === "platform.message")
                .map((r: { params: unknown }) => r.params),
            );
            await page.evaluate(() =>
              sessionStorage.setItem("fail-next-discussion-send", "1"),
            );
            await input.fill(question);
            await input.press("Enter");
            const retry = page.locator(".discussion-error button");
            await expect(retry).toBeVisible();
            const original = await commands();
            assert.equal(original.length, 1);
            await page.reload();
            await expect(page.locator("#source-a")).toBeVisible();
            await discussSelection();
            await expect(input).toHaveValue(question);
            await expect(retry).toBeEnabled();
            await expect(page.locator(".discussion-message.input")).toHaveCount(0);
            assert.deepEqual(await commands(), [], "never auto-send a restored draft");
            if (screenshots)
              await page.screenshot({
                path: resolve(screenshots, `desktop-retry-${width}.png`),
              });
            await retry.click();
            await expect(input).toHaveValue("");
            assert.deepEqual(await commands(), original, "retry the exact stored request once");
          } else await send(question);
          const first = await page.evaluate(
            () => Reflect.get(window, "discussionFixture").report().active,
          );
          const panel = page.getByRole("region", { name: "讨论", exact: true });
          const dotsClass =
            lane === "desktop" ? ".response-dots" : ".stream-typing";
          const dots = panel.locator(dotsClass);
          await expect(
            panel.getByText(
              lane === "desktop" ? "等待模型输出…" : "等待模型求值",
              { exact: true },
            ),
          ).toBeVisible();
          await expect(dots).toBeVisible();
          const paint = (node: Element) => {
            const dot = getComputedStyle(node.firstElementChild!);
            const label = getComputedStyle(
              (node.parentElement?.querySelector(".response-label") ??
                node.nextElementSibling)!,
            );
            return [
              dot.animationName,
              dot.animationDuration,
              dot.backgroundColor,
              label.fontSize,
              label.color,
            ];
          };
          const motion = await dots.evaluate(paint);
          assert.notEqual(motion[0], "none");
          assert.deepEqual(
            motion,
            await page.locator(`#main-waiting ${dotsClass}`).evaluate(paint),
          );
          if (lane === "desktop")
            await expect(panel.locator(".response-elapsed")).toBeVisible();
          await page.emulateMedia({ reducedMotion: "reduce" });
          await expect(dots.locator(":scope > *").first()).toHaveCSS(
            "animation-name",
            "none",
          );
          await page.emulateMedia({ reducedMotion: "no-preference" });
          const beforePhase = await page.evaluate(
            () =>
              Reflect.get(window, "discussionFixture").report().requests.length,
          );
          await page.evaluate(
            (id) =>
              Reflect.get(window, "discussionFixture").phase(id, "reasoning"),
            first,
          );
          await expect(
            panel.getByText(lane === "desktop" ? "正在思考…" : "正在思考", {
              exact: true,
            }),
          ).toBeVisible();
          assert.equal(
            await page.evaluate(
              () =>
                Reflect.get(window, "discussionFixture").report().requests
                  .length,
            ),
            beforePhase,
            "a phase transition never fetches history",
          );
          if (screenshots)
            await page.screenshot({
              path: resolve(
                screenshots,
                `${lane}-${theme}-${width}-waiting.png`,
              ),
              fullPage: true,
            });
          {
            await expect
              .poll(() =>
                page.evaluate(
                  () =>
                    Reflect.get(window, "discussionFixture")
                      .report()
                      .subscriptions.filter(
                        (scope: { kind?: string }) =>
                          scope.kind !== "discussion-replies",
                      ).length,
                ),
              )
              .toBe(lane === "dashboard" ? 2 : 1);
            await page.evaluate(
              (id) =>
                Reflect.get(window, "discussionFixture").prefix(
                  id,
                  "TEST 完整前缀",
                ),
              first,
            );
            await expect(
              page.getByText("TEST 完整前缀", { exact: true }),
            ).toBeVisible();
            const reads = await page.evaluate(
              () =>
                Reflect.get(window, "discussionFixture").report().requests
                  .length,
            );
            await page.evaluate(
              (id) =>
                Reflect.get(window, "discussionFixture").prefix(id, " + 增量"),
              first,
            );
            await expect(
              page.getByText("TEST 完整前缀 + 增量", { exact: true }),
            ).toBeVisible();
            if (lane === "desktop") {
              await expect(dots).toHaveCount(0);
              await expect(
                panel
                  .locator("[data-stream-active=true] .stream-text-reveal")
                  .first(),
              ).toBeVisible();
            } else {
              const stream = panel.locator(".stream-caret");
              await expect(stream).toHaveCount(1);
              assert.equal(
                await stream.evaluate(
                  (node) =>
                    getComputedStyle(node.previousElementSibling!, "::after")
                      .width,
                ),
                "2px",
                "the shared caret sits at the end of the visible text line",
              );
              await expect(dots).toHaveCount(1);
            }
            if (screenshots)
              await page.screenshot({
                path: resolve(
                  screenshots,
                  `${lane}-${theme}-${width}-streaming.png`,
                ),
                fullPage: true,
              });
            assert.equal(
              await page.evaluate(
                () =>
                  Reflect.get(window, "discussionFixture").report().requests
                    .length,
              ),
              reads,
              "healthy deltas do not read history",
            );
          }
          if (lane === "dashboard") {
            const sharedStyles = await page.evaluate(() => {
              const reference = document.querySelector("#source-b")!,
                message = document.querySelector(
                  ".dashboard-discussion .message-row.user .message-body",
                )!,
                referenceField = document.querySelector("#main-draft")!,
                field = document.querySelector(
                  ".dashboard-discussion textarea",
                )!;
              return {
                reference: [
                  getComputedStyle(reference).fontFamily,
                  getComputedStyle(reference).fontSize,
                  getComputedStyle(reference).lineHeight,
                  getComputedStyle(reference).backgroundColor,
                  getComputedStyle(reference).borderRadius,
                  getComputedStyle(reference).padding,
                ],
                message: [
                  getComputedStyle(message).fontFamily,
                  getComputedStyle(message).fontSize,
                  getComputedStyle(message).lineHeight,
                  getComputedStyle(message).backgroundColor,
                  getComputedStyle(message).borderRadius,
                  getComputedStyle(message).padding,
                ],
                referenceField: [
                  getComputedStyle(referenceField).fontFamily,
                  getComputedStyle(referenceField).fontSize,
                  getComputedStyle(referenceField).lineHeight,
                  getComputedStyle(referenceField).color,
                  getComputedStyle(referenceField).backgroundColor,
                ],
                field: [
                  getComputedStyle(field).fontFamily,
                  getComputedStyle(field).fontSize,
                  getComputedStyle(field).lineHeight,
                  getComputedStyle(field).color,
                  getComputedStyle(field).backgroundColor,
                ],
              };
            });
            assert.deepEqual(
              sharedStyles.message,
              sharedStyles.reference,
              "discussion messages share the main chat recipe",
            );
            assert.deepEqual(
              sharedStyles.field,
              sharedStyles.referenceField,
              "discussion input shares the main composer recipe",
            );
          }
          await expect(page.locator(".discussion-source-mark")).toHaveCount(1);
          const markerHit = await page
            .locator(".discussion-source-mark")
            .evaluate((element) => {
              const rect = element.getBoundingClientRect();
              return {
                width: rect.width,
                height: rect.height,
                coarse: matchMedia("(pointer: coarse)").matches,
              };
            });
          assert.equal(
            markerHit.coarse,
            width === 760,
            "narrow captures exercise actual coarse-pointer CSS",
          );
          assert.ok(
            markerHit.width >= (markerHit.coarse ? 44 : 24) &&
              markerHit.height >= (markerHit.coarse ? 44 : 24),
            JSON.stringify(markerHit),
          );
          if (markerHit.coarse) {
            const controls = await page
              .locator(
                lane === "desktop"
                  ? ".comment-discussion button"
                  : ".dashboard-discussion button",
              )
              .evaluateAll((buttons) =>
                buttons.map((button) => {
                  const rect = button.getBoundingClientRect();
                  return {
                    name:
                      button.getAttribute("aria-label") || button.textContent,
                    width: rect.width,
                    height: rect.height,
                  };
                }),
              );
            assert.ok(
              controls.every(
                (control) => control.width >= 44 && control.height >= 44,
              ),
              JSON.stringify({ lane, theme, width, controls }),
            );
          }
          await expect(page.locator("#source-a")).toHaveAttribute(
            "data-discussion-marked",
            "true",
          );
          await expect
            .poll(() =>
              page.evaluate(() =>
                Array.from(CSS.highlights.values())
                  .flatMap((highlight) =>
                    Array.from(highlight).map((range) => range.toString()),
                  )
                  .includes("每个评论都可以独立运行，并在原处继续追问。"),
              ),
            )
            .toBe(true);
          await expect(
            page.getByRole("button", { name: "新建讨论", exact: true }),
          ).toHaveCount(0);
          await page.getByRole("button", { name: "讨论", exact: true }).click();
          await expect(
            page.getByRole("button", { name: "新建讨论", exact: true }),
          ).toBeVisible();
          await page
            .getByRole("heading", { name: "让讨论留在内容旁", exact: true })
            .click();
          await expect(input).toHaveCount(0);
          await expect(page.locator(".discussion-source-mark")).toHaveCount(1);
          await page.locator(".discussion-source-mark").click();
          await expect(input).toBeVisible();
          await expect(
            page.getByText("这段如何保留主线？", { exact: true }),
          ).toBeVisible();
          await page
            .getByRole("button", { name: "关闭讨论", exact: true })
            .click();
          await expect
            .poll(() =>
              page.evaluate(
                () =>
                  Reflect.get(window, "discussionFixture")
                    .report()
                    .subscriptions.filter(
                      (scope: { kind?: string }) =>
                        scope.kind !== "discussion-replies",
                    ).length,
              ),
            )
            .toBe(0);
          const count = await page.evaluate(
            () =>
              Reflect.get(window, "discussionFixture").report().requests.length,
          );
          await page.clock.install();
          await page.clock.runFor(30000);
          assert.equal(
            await page.evaluate(
              () =>
                Reflect.get(window, "discussionFixture").report().requests
                  .length,
            ),
            count,
            "closed healthy owner must be silent",
          );
          await page.evaluate(() =>
            Reflect.get(window, "discussionFixture").connection(false),
          );
          await expect
            .poll(() =>
              page.evaluate(
                () =>
                  Reflect.get(window, "discussionFixture").report().connected,
              ),
            )
            .toBe(false);
          await page.evaluate(() =>
            Reflect.get(window, "discussionFixture").connection(true),
          );
          await expect
            .poll(() =>
              page.evaluate(
                () =>
                  Reflect.get(window, "discussionFixture").report().requests
                    .length,
              ),
            )
            .toBe(count + 2);
          await expect(page.locator(".discussion-source-mark")).toHaveCount(1);
          await page.evaluate(() =>
            Reflect.get(window, "discussionFixture").open("b"),
          );
          await send("第二段独立讨论");
          const second = await page.evaluate(
            () => Reflect.get(window, "discussionFixture").report().active,
          );
          assert.notEqual(first, second);
          await expect(dots).toHaveCount(1);
          await page.evaluate(
            (id) =>
              Reflect.get(window, "discussionFixture").phase(id, "settled"),
            second,
          );
          await expect(dots).toHaveCount(0);
          await expect(page.locator(".discussion-source-mark")).toHaveCount(2);
          const markRects = await page
            .locator(".discussion-source-mark")
            .evaluateAll((elements) =>
              elements.map((element) => {
                const r = element.getBoundingClientRect();
                return {
                  left: r.left,
                  right: r.right,
                  top: r.top,
                  bottom: r.bottom,
                };
              }),
            );
          const [markA, markB] = markRects;
          assert.ok(
            markA &&
              markB &&
              !(
                Math.min(markA.right, markB.right) >
                  Math.max(markA.left, markB.left) &&
                Math.min(markA.bottom, markB.bottom) >
                  Math.max(markA.top, markB.top)
              ),
            JSON.stringify({ lane, theme, width, markRects }),
          );
          if (lane === "desktop") {
            await page.evaluate((rect) => {
              const overlay = document.createElement("div");
              overlay.className = "exchange-surface";
              overlay.style.position = "fixed";
              overlay.style.left = `${rect.left}px`;
              overlay.style.top = `${rect.top}px`;
              overlay.style.width = `${rect.right - rect.left}px`;
              overlay.style.height = `${rect.bottom - rect.top}px`;
              overlay.style.zIndex = "50";
              overlay.style.background = "var(--paper)";
              overlay.id = "test-floating-exchange-occlusion";
              document.body.appendChild(overlay);
            }, markA);
            await expect(page.locator(".discussion-source-mark")).toHaveCount(
              1,
            );
            await page.evaluate(() =>
              document
                .getElementById("test-floating-exchange-occlusion")
                ?.remove(),
            );
            await expect(page.locator(".discussion-source-mark")).toHaveCount(
              2,
            );

            const sourceARect = await page
              .locator("#source-a")
              .evaluate((el) => {
                const r = el.getBoundingClientRect();
                return {
                  left: r.left,
                  top: r.top,
                  right: r.right,
                  bottom: r.bottom,
                };
              });
            await page.evaluate(() => {
              window.dispatchEvent(new Event("resize"));
            });
            await page.evaluate(
              () =>
                new Promise<void>((r) =>
                  requestAnimationFrame(() => requestAnimationFrame(() => r())),
                ),
            );
            await page.evaluate(
              ({ mark }) => {
                const discussionPanel = document.querySelector<HTMLElement>(
                  ".comment-discussion",
                )!;
                discussionPanel.dataset.prevLeft = discussionPanel.style.left;
                discussionPanel.dataset.prevTop = discussionPanel.style.top;
                discussionPanel.style.left = `${Math.max(0, mark.left - 4)}px`;
                discussionPanel.style.top = `${Math.max(0, mark.top - 4)}px`;
              },
              { mark: markA },
            );
            await expect(page.locator(".discussion-source-mark")).toHaveCount(
              2,
            );
            assert.equal(
              await page.evaluate(
                ({ x, y }) =>
                  Boolean(
                    document
                      .elementsFromPoint(x, y)[0]
                      ?.closest(".comment-discussion"),
                  ),
                {
                  x: (markA.left + markA.right) / 2,
                  y: (markA.top + markA.bottom) / 2,
                },
              ),
              true,
              "open .comment-discussion should cover overlapped background marks cleanly in stacking order",
            );
            await page.evaluate(
              ({ source }) => {
                const discussionPanel = document.querySelector<HTMLElement>(
                  ".comment-discussion",
                )!;
                discussionPanel.style.left = `${Math.max(0, (source.left + source.right) / 2 - 100)}px`;
                discussionPanel.style.top = `${Math.max(0, source.top - 4)}px`;
              },
              { source: sourceARect },
            );
            assert.equal(
              await page.evaluate(
                ({ x, y }) =>
                  Boolean(
                    document
                      .elementsFromPoint(x, y)[0]
                      ?.closest(".comment-discussion"),
                  ),
                {
                  x: (sourceARect.left + sourceARect.right) / 2,
                  y: (sourceARect.top + sourceARect.bottom) / 2,
                },
              ),
              true,
              "foreground .comment-discussion must cover sourceARect before click-through check",
            );
            await page.mouse.click(
              (sourceARect.left + sourceARect.right) / 2,
              (sourceARect.top + sourceARect.bottom) / 2,
            );
            assert.equal(
              await page.evaluate(
                () => Reflect.get(window, "discussionFixture").report().active,
              ),
              second,
              "clicking non-button area inside foreground .comment-discussion must not click-through to background highlight",
            );
            await page.evaluate(() => {
              const discussionPanel = document.querySelector<HTMLElement>(
                ".comment-discussion",
              )!;
              discussionPanel.style.left =
                discussionPanel.dataset.prevLeft ?? "";
              discussionPanel.style.top = discussionPanel.dataset.prevTop ?? "";
              delete discussionPanel.dataset.prevLeft;
              delete discussionPanel.dataset.prevTop;
              window.dispatchEvent(new Event("resize"));
            });
            await expect(page.locator(".discussion-source-mark")).toHaveCount(
              2,
            );
          }
          if (lane === "dashboard") {
            await page.evaluate(
              (id) =>
                Reflect.get(window, "discussionFixture").prefix(
                  id,
                  " + 关闭期间进展",
                ),
              first,
            );
            await page
              .getByRole("button", { name: "关闭讨论", exact: true })
              .click();
            await page.evaluate(() =>
              Reflect.get(window, "discussionFixture").open("a"),
            );
            await expect(
              page.getByText("TEST 完整前缀 + 增量 + 关闭期间进展", {
                exact: true,
              }),
            ).toBeVisible();
          }
          await page.evaluate(
            (id) => Reflect.get(window, "discussionFixture").finish(id),
            first,
          );
          await page
            .getByRole("button", { name: "关闭讨论", exact: true })
            .click();
          await page.evaluate(() =>
            Reflect.get(window, "discussionFixture").open("a"),
          );
          // Selecting the accepted discussion is a deliberate, exact source read.
          await page.getByRole("button", { name: "讨论", exact: true }).click();
          await page
            .getByRole("button", { name: "这段如何保留主线？", exact: true })
            .click();
          await expect(
            page.getByRole("link", { name: "查看来源" }),
          ).toBeVisible();
          await input.fill("保持层次，继续说明");
          const report = await page.evaluate(() =>
            Reflect.get(window, "discussionFixture").report(),
          );
          assert.equal(report.draft, "TEST：这段主聊天草稿必须保留。");
          assert.equal(report.model, "test-main-model · max");
          const metrics = await page
            .locator(
              lane === "desktop"
                ? ".comment-discussion"
                : ".dashboard-discussion",
            )
            .evaluate((element) => {
              const r = element.getBoundingClientRect(),
                input = element.querySelector("textarea")!,
                style = getComputedStyle(input);
              return {
                x: r.x,
                y: r.y,
                width: r.width,
                height: r.height,
                right: r.right,
                bottom: r.bottom,
                viewport: innerWidth,
                fontSize: style.fontSize,
                focused: document.activeElement === input,
                innerOutline: style.outlineStyle,
                lineHeight: style.lineHeight,
                overflow: element.scrollWidth > element.clientWidth,
              };
            });
          assert(
            metrics.x >= 0 &&
              metrics.y >= 0 &&
              metrics.right <= width + 1 &&
              metrics.bottom <= 901,
            JSON.stringify(metrics),
          );
          assert(!metrics.overflow, JSON.stringify(metrics));
          assert.equal(metrics.focused, true);
          assert.equal(
            metrics.innerOutline,
            "none",
            "composer boundary owns the single focus cue",
          );
          geometry.push({ lane, theme, viewportWidth: width, ...metrics });
          assert.deepEqual(errors, []);
          if (screenshots)
            await page.screenshot({
              path: resolve(screenshots, `${lane}-${theme}-${width}.png`),
              fullPage: true,
            });
          await page
            .getByRole("button", { name: "关闭讨论", exact: true })
            .click();
          if (screenshots)
            await page.screenshot({
              path: resolve(
                screenshots,
                `${lane}-${theme}-${width}-closed.png`,
              ),
              fullPage: true,
            });
          await page.reload();
          await expect(page.locator(".discussion-source-mark")).toHaveCount(2);
          await expect(page.locator("#source-a")).toHaveAttribute(
            "data-discussion-marked",
            "true",
          );
          const afterReload = await page.evaluate(
            () => Reflect.get(window, "discussionFixture").report().requests,
          );
          assert.equal(
            afterReload.filter(
              (request: any) =>
                request.method === "discussions.history" ||
                request.method === "discussions.read" ||
                request.path?.includes("/timeline"),
            ).length,
            0,
            "restoring source marks never preloads discussion bodies",
          );
          assert.equal(
            afterReload.filter(
              (request: any) =>
                request.method === "discussions.list" ||
                request.path?.includes("/lanes?"),
            ).length,
            2,
            "one metadata page per visible source; no directory drain",
          );
          await page.locator(".discussion-source-mark").first().click();
          await expect(
            page.getByRole("link", { name: "查看来源" }),
          ).toBeVisible();
          await expect(input).toHaveValue("保持层次，继续说明");
          assert.equal(
            await page.locator("#main-draft").inputValue(),
            "TEST：这段主聊天草稿必须保留。",
          );
          if (lane === "desktop") {
            await page
              .getByRole("button", { name: "关闭讨论", exact: true })
              .click();
            const beforeNotice = await page.evaluate(
              () =>
                Reflect.get(window, "discussionFixture").report().requests
                  .length,
            );
            await page.evaluate(
              ([a, b]) => {
                const fixture = Reflect.get(window, "discussionFixture");
                fixture.publishReply(a, "独立回复甲");
                fixture.publishReply(b, "独立回复乙");
              },
              [first, second],
            );
            const unread = page.getByRole("button", {
              name: /查看此处讨论.*有新回复/,
            });
            await expect(unread).toHaveCount(2);
            assert.equal(
              await page.evaluate(
                () =>
                  Reflect.get(window, "discussionFixture").report().requests
                    .length,
              ),
              beforeNotice,
              "unread notices for closed discussions do not open either transcript",
            );
            await unread.first().click();
            await expect(
              page.getByText("独立回复甲", { exact: true }),
            ).toBeVisible();
            await expect(unread).toHaveCount(1);
            const sends = () =>
              page.evaluate(
                () =>
                  Reflect.get(window, "discussionFixture")
                    .report()
                    .requests.filter(
                      (request: { method: string }) =>
                        request.method === "platform.message",
                    ).length,
              );
            const beforeJoin = await sends();
            await page
              .getByRole("button", { name: "加入对话", exact: true })
              .click();
            const citation = page.getByRole("button", {
              name: "查看引用 1 的原文和讨论回复",
            });
            await expect(citation).toBeVisible();
            await expect(page.locator("#main-draft")).toHaveValue(
              "TEST：这段主聊天草稿必须保留。",
            );
            assert.equal(
              await sends(),
              beforeJoin,
              "including a reply does not send a main input",
            );
            await citation.click();
            await expect(page.locator("[data-quote-target]")).toContainText(
              "独立回复甲",
            );
            await expect(
              page.getByRole("button", {
                name: "每个评论都可以独立运行，并在原处继续追问。",
              }),
            ).toBeVisible();
            if (screenshots)
              await page.screenshot({
                path: resolve(
                  screenshots,
                  `desktop-${theme}-${width}-reply-citation.png`,
                ),
              });
          }
          await page.evaluate(
            (id) => Reflect.get(window, "discussionFixture").long(id),
            first,
          );
          for (const zoom of [1, 2]) {
            await page.evaluate((zoom) => {
              const host =
                document.querySelector<HTMLElement>(".app,.page-shell")!;
              host.style.zoom = String(zoom);
              const source = document.querySelector<HTMLElement>("#source-a")!;
              Object.assign(source.style, {
                position: "fixed",
                left: "32px",
                top: `${Math.min(420, innerHeight / zoom - 200)}px`,
                width: `${Math.min(330, innerWidth / zoom - 64)}px`,
              });
            }, zoom);
            let lastLayout: unknown;
            await expect
              .poll(
                async () =>
                  (lastLayout = await page
                    .locator(
                      lane === "desktop"
                        ? ".comment-discussion"
                        : ".dashboard-discussion",
                    )
                    .evaluate((panel) => {
                      const sourceRange = document.createRange();
                      sourceRange.selectNodeContents(
                        document.querySelector("#source-a")!,
                      );
                      const r = panel.getBoundingClientRect(),
                        source = sourceRange.getBoundingClientRect(),
                        composer = document
                          .querySelector("[data-text-popover-blocker]")!
                          .getBoundingClientRect();
                      const body = panel.querySelector(".discussion-messages")!;
                      const clear =
                        r.width > 100 &&
                        r.height > 100 &&
                        (r.right <= source.left + 0.5 ||
                          r.left >= source.right - 0.5 ||
                          r.bottom <= source.top + 0.5 ||
                          r.top >= source.bottom - 0.5) &&
                        (r.right <= composer.left + 0.5 ||
                          r.left >= composer.right - 0.5 ||
                          r.bottom <= composer.top + 0.5 ||
                          r.top >= composer.bottom - 0.5) &&
                        r.left >= 0 &&
                        r.right <= innerWidth + 1 &&
                        r.top >= 0 &&
                        r.bottom <= innerHeight + 1 &&
                        body.scrollHeight > body.clientHeight &&
                        body.clientHeight >=
                          2 *
                            Number.parseFloat(
                              getComputedStyle(
                                body.querySelector(".message-body") ??
                                  body.querySelector(".discussion-message")!,
                              ).lineHeight,
                            );
                      return {
                        clear,
                        coarse: matchMedia("(pointer: coarse)").matches,
                        controls: Array.from(
                          panel.querySelectorAll("button"),
                        ).map((button) => ({
                          name:
                            button.getAttribute("aria-label") ||
                            button.textContent,
                          width: button.getBoundingClientRect().width,
                          height: button.getBoundingClientRect().height,
                        })),
                        panel: r.toJSON(),
                        source: source.toJSON(),
                        composer: composer.toJSON(),
                        scrollHeight: body.scrollHeight,
                        clientHeight: body.clientHeight,
                        placement: (panel as HTMLElement).dataset.textPlacement,
                      };
                    })),
              )
              .toMatchObject({ clear: true })
              .catch(async (error) => {
                context.diagnostic(
                  JSON.stringify({ lane, theme, width, zoom, lastLayout }),
                );
                if (screenshots)
                  await page.screenshot({
                    path: resolve(
                      screenshots,
                      `${lane}-${theme}-${width}-long-${zoom}x-failure.png`,
                    ),
                  });
                throw error;
              });
            const targetLayout = lastLayout as {
              coarse: boolean;
              controls: { width: number; height: number }[];
            };
            assert.equal(
              targetLayout.coarse,
              width === 760,
              JSON.stringify({ lane, theme, width, zoom, lastLayout }),
            );
            if (targetLayout.coarse)
              assert.ok(
                targetLayout.controls.every(
                  (control) =>
                    control.width >= 44 * zoom && control.height >= 44 * zoom,
                ),
                JSON.stringify({ lane, theme, width, zoom, lastLayout }),
              );
            geometry.push({
              lane,
              theme,
              viewportWidth: width,
              zoom,
              ...(lastLayout as object),
            });
            if (screenshots)
              await page.screenshot({
                path: resolve(
                  screenshots,
                  `${lane}-${theme}-${width}-long-${zoom}x.png`,
                ),
                // The fixture itself becomes taller under CSS zoom. Keep the
                //2x capture at the real viewport instead of changing device
                //metrics for a full-page screenshot midway through hit testing.
                fullPage: zoom === 1,
              });
          }
          await page.close();
        }
    });
  assert.equal(
    geometry.length,
    24,
    "both surfaces must report all eight viewport/theme cases and both zooms",
  );
  if (screenshots)
    await writeFile(
      resolve(screenshots, "geometry.json"),
      JSON.stringify(geometry, null, 2),
    );
  context.diagnostic(
    JSON.stringify({ components: 2, viewports: geometry.length, geometry }),
  );
});

test(
  "DiscussionMarks respects 200% zoom occlusion and bounds scroll rect reads in long blocks",
  { timeout: 60000 },
  async (context) => {
    const esbuild = await import("esbuild");
    const compiled = esbuild.transformSync(
      readFileSync(
        resolve("packages/core/src/discussion-marks-dom.ts"),
        "utf8",
      ),
      { loader: "ts", format: "iife", globalName: "DiscussionBundle" },
    ).code;
    const executable = process.env.MORPHZ_TEST_BROWSER_EXECUTABLE;
    const browser = await chromium.launch({
      headless: true,
      executablePath: executable || undefined,
    });
    context.after(async () => {
      await browser.close();
    });

    // 1. 200% zoom partial bottom-edge overlap with floating overlay
    const zoomPage = await browser.newPage({
      viewport: { width: 900, height: 750 },
    });
    try {
      await zoomPage.setContent(
        '<style>body{margin:0;font:15px/1.5 sans-serif}.app{zoom:2}main{position:absolute;left:32px;top:28px;width:320px;height:310px;overflow:auto}#root{margin:0;min-height:100%}li{margin:0;list-style:none}[data-discussion-marked]{padding-inline-end:40px}.exchange-surface{position:fixed;left:32px;width:320px;height:38px;z-index:10;background:#126}#marks{position:fixed;top:0;left:0;width:0;height:0;overflow:visible;pointer-events:none;z-index:106}#marks button{width:24px;height:24px;position:absolute;pointer-events:auto}</style><div class="app"><main><div id="root" data-text-source><ul><li id="line"></li></ul></div></main><div id="marks" data-discussion-ui></div></div>',
      );
      await zoomPage.addScriptTag({ content: compiled });
      const overlap = (await zoomPage.evaluate(`(async () => {
        const line = document.querySelector("#line");
        for (let i = 0; i < 36; i++) {
          const span = document.createElement(i % 2 === 0 ? "strong" : "em");
          span.textContent = "abcdefghij ";
          if (i === 18) span.id = "anchor";
          line.append(span);
        }
        const r = document.querySelector("#anchor").getBoundingClientRect();
        const overlay = document.createElement("div");
        overlay.className = "exchange-surface";
        overlay.style.top = ((r.top + (r.height - 24) / 2 + 30) / 2) + "px";
        document.querySelector(".app").append(overlay);
        const owner = new window.DiscussionBundle.DiscussionMarks({
          selector: "[data-text-source]",
          describe: () => ({ key: "chapter", quote: {} }),
          read: async () => ({
            items: [{ id: "anchor", preview: "anchor" }],
            nextCursor: null,
          }),
          range: () => {
            const range = document.createRange();
            range.selectNodeContents(document.querySelector("#anchor"));
            return range;
          },
          open: () => {},
        });
        owner.subscribe(() => {
          const container = document.querySelector("#marks");
          container.replaceChildren(
            ...owner.marks.map((mark) => {
              const b = document.createElement("button");
              b.style.left = (mark.x / 2) + "px";
              b.style.top = (mark.y / 2) + "px";
              return b;
            }),
          );
        });
        owner.start();
        await new Promise((resolve, reject) => {
          const deadline = Date.now() + 4000;
          const id = setInterval(() => {
            if (document.querySelector("#root")?.hasAttribute("data-discussion-marked")) {
              clearInterval(id);
              resolve(undefined);
            } else if (Date.now() > deadline) {
              clearInterval(id);
              reject(new Error("timeout waiting for #root[data-discussion-marked]"));
            }
          }, 16);
        });
        await new Promise((r) =>
          requestAnimationFrame(() => requestAnimationFrame(r)),
        );
        const countWhileCovered = owner.marks.length;
        overlay.remove();
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("timeout waiting for zoom mark unmask")), 4000);
          const off = owner.subscribe(() => {
            clearTimeout(timer);
            off();
            resolve(undefined);
          });
        });
        const btn = document
          .querySelector("#marks button")
          ?.getBoundingClientRect();
        return {
          countWhileCovered,
          renderedSize: btn ? [btn.width, btn.height] : null,
        };
      })()`)) as {
        countWhileCovered: number;
        renderedSize: [number, number] | null;
      };
      assert.equal(overlap.countWhileCovered, 0);
      assert.deepEqual(overlap.renderedSize, [48, 48]);
    } finally {
      await zoomPage.close();
    }

    // 2. 4000-span long block scroll rect-read budget
    const scrollPage = await browser.newPage({
      viewport: { width: 900, height: 750 },
    });
    try {
      await scrollPage.setContent(
        '<style>body{margin:0;font:15px/1.5 sans-serif}main{position:absolute;left:32px;top:28px;width:320px;height:310px;overflow:auto}#root{min-height:100%}li{list-style:none}</style><div class="app"><main><div id="root" data-text-source><ul><li id="line"></li></ul></div></main></div>',
      );
      await scrollPage.addScriptTag({ content: compiled });
      const scrollStats = (await scrollPage.evaluate(`(async () => {
        const line = document.querySelector("#line");
        for (let i = 0; i < 4000; i++) {
          const span = document.createElement(i % 2 === 0 ? "strong" : "em");
          span.textContent = "abcdefghij ";
          if (i === 0) span.id = "anchor";
          line.append(span);
        }
        let reads = 0;
        const orig = Range.prototype.getClientRects;
        Range.prototype.getClientRects = function () {
          reads++;
          return orig.call(this);
        };
        const owner = new window.DiscussionBundle.DiscussionMarks({
          selector: "[data-text-source]",
          describe: () => ({ key: "chapter", quote: {} }),
          read: async () => ({
            items: [{ id: "anchor", preview: "anchor" }],
            nextCursor: null,
          }),
          range: () => {
            const range = document.createRange();
            range.selectNodeContents(document.querySelector("#anchor"));
            return range;
          },
          open: () => {},
        });
        owner.start();
        await new Promise((resolve, reject) => {
          const deadline = Date.now() + 4000;
          const id = setInterval(() => {
            if (owner.marks.length > 0) {
              clearInterval(id);
              resolve(undefined);
            } else if (Date.now() > deadline) {
              clearInterval(id);
              reject(new Error("timeout waiting for scrollPage initial marks"));
            }
          }, 16);
        });
        await new Promise((r) =>
          requestAnimationFrame(() => requestAnimationFrame(r)),
        );
        const initialReads = reads;
        const scroller = document.querySelector("main");
        const perScroll = [];
        for (let step = 1; step <= 4; step++) {
          scroller.scrollTop = step % 2;
          const before = reads;
          scroller.dispatchEvent(new Event("scroll", { bubbles: false }));
          await new Promise((r) =>
            requestAnimationFrame(() => requestAnimationFrame(r)),
          );
          perScroll.push(reads - before);
        }
        return { initialReads, perScroll };
      })()`)) as { initialReads: number; perScroll: number[] };
      assert.ok(scrollStats.initialReads <= 15, JSON.stringify(scrollStats));
      assert.ok(
        scrollStats.perScroll.every((n) => n <= 2),
        JSON.stringify(scrollStats),
      );
    } finally {
      await scrollPage.close();
    }
  },
);

test(
  "DiscussionMarks bounds long multi-line scroll reads and tracks visible cross-paragraph lines",
  { timeout: 60000 },
  async (context) => {
    const esbuild = await import("esbuild");
    const compiled = esbuild.transformSync(
      readFileSync(
        resolve("packages/core/src/discussion-marks-dom.ts"),
        "utf8",
      ),
      { loader: "ts", format: "iife", globalName: "DiscussionBundle" },
    ).code;
    const executable = process.env.MORPHZ_TEST_BROWSER_EXECUTABLE;
    assert(
      existsSync(executable || chromium.executablePath()),
      "test entry must prepare a browser",
    );
    const browser = await chromium.launch({
      headless: true,
      executablePath: executable || undefined,
    });
    context.after(async () => {
      await browser.close();
    });

    // 1. Long selection (~11,550 chars) with real discussionRange:
    //    both 4,000 inline spans and a single 11,550+ char Text node,
    //    measuring both Range.getClientRects call counts AND total returned rects.
    for (const singleTextNode of [false, true]) {
      const longPage = await browser.newPage({
        viewport: { width: 900, height: 750 },
      });
      try {
        await longPage.setContent(
          '<style>body{margin:0;font:15px/1.5 sans-serif}main{position:absolute;left:32px;top:28px;width:440px;height:310px;overflow:auto}#root{min-height:100%}li{list-style:none}[data-discussion-marked]{padding-inline-end:44px}#marks{position:fixed;top:0;left:0;width:0;height:0;overflow:visible;pointer-events:none;z-index:106}#marks button{width:24px;height:24px;position:absolute;pointer-events:auto}</style><div class="app"><main><div id="root" data-text-source><ul><li id="line"></li></ul></div></main><div id="marks" data-discussion-ui></div></div>',
        );
        await longPage.addScriptTag({ content: compiled });
        const stats = (await longPage.evaluate(`(async () => {
          const line = document.querySelector("#line");
          if (${singleTextNode}) {
            line.textContent = Array.from({ length: 2400 }, () => "abcdefghij ").join("");
          } else {
            for (let i = 0; i < 4000; i++) {
              const span = document.createElement(i % 2 === 0 ? "strong" : "em");
              span.textContent = "abcdefghij ";
              line.append(span);
            }
          }
          let rectCalls = 0;
          let totalRects = 0;
          let elRectReads = 0;
          let rangeResolves = 0;
          const origRects = Range.prototype.getClientRects;
          Range.prototype.getClientRects = function () {
            rectCalls++;
            const list = origRects.call(this);
            totalRects += list.length;
            return list;
          };
          const origElRect = Element.prototype.getBoundingClientRect;
          Element.prototype.getBoundingClientRect = function () {
            elRectReads++;
            return origElRect.call(this);
          };
          const owner = new window.DiscussionBundle.DiscussionMarks({
            selector: "[data-text-source]",
            describe: () => ({ key: "chapter", quote: {} }),
            read: async () => ({
              items: [
                {
                  id: "long-anchor",
                  preview: "abcdefghij",
                  locator: { anchor: { start: 0, end: 11550 } },
                },
              ],
              nextCursor: null,
            }),
            range: (root, mark) => {
              rangeResolves++;
              return window.DiscussionBundle.discussionRange(root, mark);
            },
            open: () => {},
          });
          owner.subscribe(() => {
            const container = document.querySelector("#marks");
            container.replaceChildren(
              ...owner.marks.map((mark) => {
                const b = document.createElement("button");
                b.style.left = mark.x + "px";
                b.style.top = mark.y + "px";
                return b;
              }),
            );
          });
          owner.start();
          await new Promise((resolve, reject) => {
            const deadline = Date.now() + 4000;
            const id = setInterval(() => {
              if (owner.marks.length > 0) {
                clearInterval(id);
                resolve(undefined);
              } else if (Date.now() > deadline) {
                clearInterval(id);
                reject(new Error("timeout waiting for longPage marks"));
              }
            }, 16);
          });
          await new Promise((r) =>
            requestAnimationFrame(() => requestAnimationFrame(r)),
          );
          const resolvesBeforeScroll = rangeResolves;
          const scroller = document.querySelector("main");
          const scrollSteps = [240, 620, 1180, 1840, 2500];
          const newLineResults = [];
          for (const target of scrollSteps) {
            const beforeCalls = rectCalls;
            const beforeTotalRects = totalRects;
            const beforeElRects = elRectReads;
            scroller.scrollTop = target;
            scroller.dispatchEvent(new Event("scroll", { bubbles: false }));
            await new Promise((r) =>
              requestAnimationFrame(() => requestAnimationFrame(r)),
            );
            const deltaCalls = rectCalls - beforeCalls;
            const deltaTotalRects = totalRects - beforeTotalRects;
            const deltaElRects = elRectReads - beforeElRects;
            const clip = origElRect.call(scroller);
            const mark = owner.marks[0];
            let visibleLineRight = -Infinity;
            if (mark) {
              const lineTop = mark.y + 8;
              const lineBottom = mark.y + 16;
              if (${singleTextNode}) {
                const r = document.createRange();
                r.selectNodeContents(line.firstChild);
                for (const rect of origRects.call(r)) {
                  if (rect.bottom > clip.top && rect.top < clip.bottom && rect.bottom > lineTop && rect.top < lineBottom) {
                    if (rect.right > visibleLineRight) visibleLineRight = rect.right;
                  }
                }
              } else {
                for (const child of line.children) {
                  const r = origElRect.call(child);
                  if (r.bottom > clip.top && r.top < clip.bottom && r.bottom > lineTop && r.top < lineBottom) {
                    if (r.right > visibleLineRight) visibleLineRight = r.right;
                  }
                }
              }
            }
            newLineResults.push({
              target,
              deltaCalls,
              deltaTotalRects,
              deltaElRects,
              markCount: owner.marks.length,
              markX: mark?.x ?? null,
              visibleLineRight,
            });
          }
          const beforeCachedCalls = rectCalls;
          const beforeCachedRects = totalRects;
          scroller.scrollTop = 620;
          scroller.dispatchEvent(new Event("scroll", { bubbles: false }));
          await new Promise((r) =>
            requestAnimationFrame(() => requestAnimationFrame(r)),
          );
          const cachedCalls = rectCalls - beforeCachedCalls;
          const cachedTotalRects = totalRects - beforeCachedRects;
          const resolvesDuringScrolls = rangeResolves - resolvesBeforeScroll;
          return {
            newLineResults,
            cachedCalls,
            cachedTotalRects,
            resolvesDuringScrolls,
          };
        })()`)) as {
          newLineResults: {
            target: number;
            deltaCalls: number;
            deltaTotalRects: number;
            deltaElRects: number;
            markCount: number;
            markX: number | null;
            visibleLineRight: number;
          }[];
          cachedCalls: number;
          cachedTotalRects: number;
          resolvesDuringScrolls: number;
        };
        assert.equal(
          stats.resolvesDuringScrolls,
          0,
          JSON.stringify({ singleTextNode, stats }),
        );
        assert.ok(
          stats.cachedCalls <= 2 && stats.cachedTotalRects <= 4,
          JSON.stringify({ singleTextNode, stats }),
        );
        for (const step of stats.newLineResults) {
          assert.equal(
            step.markCount,
            1,
            JSON.stringify({ singleTextNode, step }),
          );
          assert.ok(
            step.deltaCalls <= 20,
            JSON.stringify({ singleTextNode, step }),
          );
          assert.ok(
            step.deltaTotalRects <= 40,
            JSON.stringify({ singleTextNode, step }),
          );
          assert.ok(
            step.deltaElRects <= 60,
            JSON.stringify({ singleTextNode, step }),
          );
          assert.ok(
            step.markX !== null && step.markX >= step.visibleLineRight + 7,
            JSON.stringify({ singleTextNode, step }),
          );
        }
      } finally {
        await longPage.close();
      }
    }

    // 1b. Three-paragraph selection where middle paragraph (#p2, 2,600 inline spans)
    //     is COMPLETELY selected: entering #p2 measures only the top visible line (not #p2's full box),
    //     and scrolling into #p3 opens the same discussion when clicking either the highlight or mark.
    const threeParaPage = await browser.newPage({
      viewport: { width: 900, height: 650 },
    });
    try {
      await threeParaPage.setContent(
        '<style>body{margin:0;background:#fff;font:15px/1.6 sans-serif}main{position:absolute;left:32px;top:24px;width:540px;height:280px;overflow:auto}#root{padding-inline-end:44px;padding-bottom:400px}#p1,#p2,#p3{margin:0 0 18px 0}#marks{position:fixed;top:0;left:0;width:0;height:0;overflow:visible;pointer-events:none;z-index:106}#marks button{width:24px;height:24px;position:absolute;pointer-events:auto}</style><div class="app"><main><div id="root" data-text-source><p id="p1"></p><p id="p2"></p><p id="p3"></p></div></main><div id="marks" data-discussion-ui></div></div>',
      );
      await threeParaPage.addScriptTag({ content: compiled });
      await threeParaPage.evaluate(`(async () => {
        const p1 = document.querySelector("#p1");
        p1.textContent = Array.from({ length: 18 }, (_, i) => "Leading paragraph line " + i + " before the middle block.").join(" ");
        const p2 = document.querySelector("#p2");
        for (let i = 0; i < 2600; i++) {
          const span = document.createElement(i % 2 === 0 ? "strong" : "em");
          span.textContent = "seg" + String(i % 100).padStart(2, "0") + " ";
          p2.append(span);
        }
        const p3 = document.querySelector("#p3");
        p3.textContent = "Quote then the rest of the visible sentence continues underneath.";
        const fullEnd = p1.textContent.length + p2.textContent.length + 5;

        window.__threeParaState = {
          rectCalls: 0,
          totalRects: 0,
          opened: [],
        };
        const origRects = Range.prototype.getClientRects;
        window.__origRangeRects = origRects;
        Range.prototype.getClientRects = function () {
          window.__threeParaState.rectCalls++;
          const list = origRects.call(this);
          window.__threeParaState.totalRects += list.length;
          return list;
        };
        const owner = new window.DiscussionBundle.DiscussionMarks({
          selector: "[data-text-source]",
          describe: () => ({ key: "three-para", quote: { id: "three-para" } }),
          read: async () => ({
            items: [
              {
                id: "three-para-anchor",
                preview: "Leading",
                locator: { anchor: { start: 0, end: fullEnd } },
              },
            ],
            nextCursor: null,
          }),
          range: (root, mark) => window.DiscussionBundle.discussionRange(root, mark),
          open: (id, _quote, point) => {
            window.__threeParaState.opened.push({ id, x: point.x, y: point.y });
          },
        });
        window.__threeParaOwner = owner;
        owner.subscribe(() => {
          const container = document.querySelector("#marks");
          container.replaceChildren(
            ...owner.marks.map((mark) => {
              const b = document.createElement("button");
              b.className = "discussion-source-mark";
              b.style.left = mark.x + "px";
              b.style.top = mark.y + "px";
              b.textContent = "·";
              b.addEventListener("click", () => owner.open(mark));
              return b;
            }),
          );
        });
        owner.start();
        await new Promise((resolve, reject) => {
          const deadline = Date.now() + 4000;
          const id = setInterval(() => {
            if (owner.marks.length > 0) {
              clearInterval(id);
              resolve(undefined);
            } else if (Date.now() > deadline) {
              clearInterval(id);
              reject(new Error("timeout waiting for threeParaPage marks"));
            }
          }, 16);
        });
        await new Promise((r) =>
          requestAnimationFrame(() => requestAnimationFrame(r)),
        );
      })()`);

      const p2Metrics = (await threeParaPage.evaluate(`(async () => {
        const scroller = document.querySelector("main");
        const p1 = document.querySelector("#p1");
        const p2 = document.querySelector("#p2");
        const st = window.__threeParaState;
        const owner = window.__threeParaOwner;

        const scrollAndWait = async (top) => {
          const beforeCalls = st.rectCalls;
          const beforeRects = st.totalRects;
          scroller.scrollTop = top;
          scroller.dispatchEvent(new Event("scroll", { bubbles: false }));
          await new Promise((r) =>
            requestAnimationFrame(() => requestAnimationFrame(r)),
          );
          return {
            deltaCalls: st.rectCalls - beforeCalls,
            deltaRects: st.totalRects - beforeRects,
          };
        };

        const measureVisibleP2Line = (mark) => {
          const clip = scroller.getBoundingClientRect();
          const lineTop = mark.y + 8;
          const lineBottom = mark.y + 16;
          let right = -Infinity;
          let firstTop = Infinity;
          let firstHeight = 0;
          for (const child of p2.children) {
            const r = child.getBoundingClientRect();
            if (r.bottom > clip.top && r.top < clip.bottom) {
              if (r.top < firstTop) {
                firstTop = r.top;
                firstHeight = r.height;
              }
              if (r.bottom > lineTop && r.top < lineBottom && r.right > right) {
                right = r.right;
              }
            }
          }
          return { right, firstTop, firstHeight };
        };

        const enterTop = Math.ceil(
          p1.getBoundingClientRect().bottom - scroller.getBoundingClientRect().top + 18,
        );
        const enterStats = await scrollAndWait(enterTop);
        const enterMark = owner.marks[0];
        const enterLine = enterMark ? measureVisibleP2Line(enterMark) : null;

        const deepStats = await scrollAndWait(enterTop + 960);
        const deepMark = owner.marks[0];
        const deepLine = deepMark ? measureVisibleP2Line(deepMark) : null;

        const cachedStats = await scrollAndWait(enterTop);
        return {
          p2Height: p2.getBoundingClientRect().height,
          enterStats,
          enterMark,
          enterLine,
          deepStats,
          deepMark,
          deepLine,
          cachedStats,
        };
      })()`)) as {
        p2Height: number;
        enterStats: { deltaCalls: number; deltaRects: number };
        enterMark: { x: number; y: number } | undefined;
        enterLine: {
          right: number;
          firstTop: number;
          firstHeight: number;
        } | null;
        deepStats: { deltaCalls: number; deltaRects: number };
        deepMark: { x: number; y: number } | undefined;
        deepLine: {
          right: number;
          firstTop: number;
          firstHeight: number;
        } | null;
        cachedStats: { deltaCalls: number; deltaRects: number };
      };
      assert.ok(p2Metrics.p2Height > 1000, JSON.stringify(p2Metrics));
      assert.ok(
        p2Metrics.enterStats.deltaCalls <= 20 &&
          p2Metrics.enterStats.deltaRects <= 40,
        JSON.stringify(p2Metrics),
      );
      assert.ok(
        p2Metrics.enterMark &&
          p2Metrics.enterLine &&
          Math.abs(
            p2Metrics.enterMark.y -
              (p2Metrics.enterLine.firstTop +
                (p2Metrics.enterLine.firstHeight - 24) / 2),
          ) <= 6 &&
          p2Metrics.enterMark.x >= p2Metrics.enterLine.right + 7,
        JSON.stringify(p2Metrics),
      );
      assert.ok(
        p2Metrics.deepStats.deltaCalls <= 20 &&
          p2Metrics.deepStats.deltaRects <= 40,
        JSON.stringify(p2Metrics),
      );
      assert.ok(
        p2Metrics.deepMark &&
          p2Metrics.deepLine &&
          p2Metrics.deepMark.x >= p2Metrics.deepLine.right + 7,
        JSON.stringify(p2Metrics),
      );
      assert.ok(
        p2Metrics.cachedStats.deltaCalls <= 2 &&
          p2Metrics.cachedStats.deltaRects <= 4,
        JSON.stringify(p2Metrics),
      );

      // Scroll p2 completely above viewport into #p3, then click highlighted "Quote" & mark
      const p3Check = (await threeParaPage.evaluate(`(async () => {
        const scroller = document.querySelector("main");
        const p2 = document.querySelector("#p2");
        const p3 = document.querySelector("#p3");
        const owner = window.__threeParaOwner;
        scroller.scrollTop += Math.ceil(
          p2.getBoundingClientRect().bottom - scroller.getBoundingClientRect().top + 12,
        );
        scroller.dispatchEvent(new Event("scroll", { bubbles: false }));
        await new Promise((r) =>
          requestAnimationFrame(() => requestAnimationFrame(r)),
        );
        const p3Full = document.createRange();
        p3Full.selectNodeContents(p3);
        const p3LineRight = p3Full.getBoundingClientRect().right;
        const markBtn = document.querySelector(".discussion-source-mark");
        const markRect = markBtn?.getBoundingClientRect() ?? null;
        const quoteRange = document.createRange();
        quoteRange.setStart(p3.firstChild, 0);
        quoteRange.setEnd(p3.firstChild, 5);
        const quoteRect = quoteRange.getBoundingClientRect();
        return {
          p2Bottom: p2.getBoundingClientRect().bottom,
          scrollerTop: scroller.getBoundingClientRect().top,
          p3LineRight,
          markLeft: markRect?.left ?? null,
          quotePoint: {
            x: quoteRect.left + quoteRect.width / 2,
            y: quoteRect.top + quoteRect.height / 2,
          },
          markPoint: markRect
            ? {
                x: markRect.left + markRect.width / 2,
                y: markRect.top + markRect.height / 2,
              }
            : null,
        };
      })()`)) as {
        p2Bottom: number;
        scrollerTop: number;
        p3LineRight: number;
        markLeft: number | null;
        quotePoint: { x: number; y: number };
        markPoint: { x: number; y: number } | null;
      };
      assert.ok(
        p3Check.p2Bottom <= p3Check.scrollerTop,
        JSON.stringify(p3Check),
      );
      assert.ok(
        p3Check.markLeft !== null &&
          p3Check.markLeft >= p3Check.p3LineRight + 7,
        JSON.stringify(p3Check),
      );
      await threeParaPage.mouse.click(
        p3Check.quotePoint.x,
        p3Check.quotePoint.y,
      );
      assert.ok(p3Check.markPoint !== null);
      await threeParaPage.mouse.click(
        p3Check.markPoint!.x,
        p3Check.markPoint!.y,
      );
      const openedIds = (await threeParaPage.evaluate(
        `window.__threeParaState.opened.map((item) => item.id)`,
      )) as string[];
      assert.deepEqual(openedIds, ["three-para-anchor", "three-para-anchor"]);
    } finally {
      await threeParaPage.close();
    }

    // 2. Cross-paragraph selection (both single-text-node and multi-span p2):
    //    once p1 scrolls above viewport, mark aligns to p2's full line end, never overlapping p2 text.
    const reviewScreenshots = process.env.MORPHZ_DISCUSSION_REVIEW_DIR;
    if (reviewScreenshots) await mkdir(reviewScreenshots, { recursive: true });
    for (const multiSpanP2 of [false, true]) {
      const crossPage = await browser.newPage({
        viewport: { width: 900, height: 600 },
      });
      try {
        await crossPage.setContent(
          '<style>body{margin:0;background:#fff;font:15px/1.6 sans-serif}main{position:absolute;left:32px;top:24px;width:620px;height:280px;overflow:auto}#root{padding-inline-end:44px;min-height:900px}#p1{margin:0 0 18px 0}#p2{margin:0}#marks{position:fixed;top:0;left:0;width:0;height:0;overflow:visible;pointer-events:none;z-index:106}#marks button{width:24px;height:24px;position:absolute;border:1px solid #444;border-radius:4px;background:#f3f3f3;pointer-events:auto}</style><div class="app"><main><div id="root" data-text-source><p id="p1"></p><p id="p2"></p></div></main><div id="marks" data-discussion-ui></div></div>',
        );
        await crossPage.addScriptTag({ content: compiled });
        const result = (await crossPage.evaluate(`(async () => {
          const p1 = document.querySelector("#p1");
          p1.textContent = Array.from({ length: 24 }, (_, i) => "Leading paragraph line " + i + " fills the viewport before scrolling past the fold.").join(" ");
          const p2 = document.querySelector("#p2");
          if (${multiSpanP2}) {
            const s1 = document.createElement("span");
            s1.id = "q2";
            s1.textContent = "Quote";
            const s2 = document.createElement("span");
            s2.textContent = " then the rest of the visible sentence continues underneath.";
            p2.append(s1, s2);
          } else {
            p2.textContent = "Quote then the rest of the visible sentence continues underneath.";
          }
          const owner = new window.DiscussionBundle.DiscussionMarks({
            selector: "[data-text-source]",
            describe: () => ({ key: "cross", quote: {} }),
            read: async () => ({
              items: [{ id: "cross-anchor", preview: "Leading" }],
              nextCursor: null,
            }),
            range: () => {
              const range = document.createRange();
              range.setStart(p1.firstChild, 0);
              if (${multiSpanP2}) {
                const q2 = document.querySelector("#q2");
                range.setEnd(q2.firstChild, q2.firstChild.length);
              } else {
                range.setEnd(p2.firstChild, 5);
              }
              return range;
            },
            open: () => {},
          });
          owner.subscribe(() => {
            const container = document.querySelector("#marks");
            container.replaceChildren(
              ...owner.marks.map((mark) => {
                const b = document.createElement("button");
                b.className = "discussion-source-mark";
                b.style.left = mark.x + "px";
                b.style.top = mark.y + "px";
                b.textContent = "·";
                return b;
              }),
            );
          });
          owner.start();
          await new Promise((resolve, reject) => {
            const deadline = Date.now() + 4000;
            const id = setInterval(() => {
              if (owner.marks.length > 0) {
                clearInterval(id);
                resolve(undefined);
              } else if (Date.now() > deadline) {
                clearInterval(id);
                reject(new Error("timeout waiting for crossPage marks"));
              }
            }, 16);
          });
          await new Promise((r) =>
            requestAnimationFrame(() => requestAnimationFrame(r)),
          );
          const scroller = document.querySelector("main");
          const p1Rect = p1.getBoundingClientRect();
          const scrollerRect = scroller.getBoundingClientRect();
          scroller.scrollTop = Math.ceil(p1Rect.bottom - scrollerRect.top + 8);
          scroller.dispatchEvent(new Event("scroll", { bubbles: false }));
          await new Promise((r) =>
            requestAnimationFrame(() => requestAnimationFrame(r)),
          );
          const p2FullRange = document.createRange();
          p2FullRange.selectNodeContents(p2);
          const p2Rect = p2FullRange.getBoundingClientRect();
          const markBtn = document.querySelector(".discussion-source-mark");
          const markRect = markBtn?.getBoundingClientRect() ?? null;
          return {
            p1BottomAfterScroll: p1.getBoundingClientRect().bottom,
            scrollerTop: scroller.getBoundingClientRect().top,
            p2LineRight: p2Rect.right,
            markCount: owner.marks.length,
            markLeft: markRect?.left ?? null,
            markTop: markRect?.top ?? null,
          };
        })()`)) as {
          p1BottomAfterScroll: number;
          scrollerTop: number;
          p2LineRight: number;
          markCount: number;
          markLeft: number | null;
          markTop: number | null;
        };
        assert.ok(
          result.p1BottomAfterScroll <= result.scrollerTop,
          JSON.stringify(result),
        );
        assert.equal(result.markCount, 1, JSON.stringify(result));
        assert.ok(
          result.markLeft !== null && result.markLeft >= result.p2LineRight + 7,
          JSON.stringify({ multiSpanP2, result }),
        );
        if (!multiSpanP2 && reviewScreenshots) {
          await crossPage.screenshot({
            path: resolve(
              reviewScreenshots,
              "discussion-cross-paragraph-fixed.png",
            ),
          });
        }
      } finally {
        await crossPage.close();
      }
    }
  },
);

test(
  "DiscussionMarks syncs occlusion with production Dock hover/focus/expanded visibility without scrolling and recovers immediately",
  { timeout: 60000 },
  async (context) => {
    const cache = await mkdtemp(resolve(tmpdir(), "morphz-dock-occlusion-"));
    const executable = process.env.MORPHZ_TEST_BROWSER_EXECUTABLE;
    assert(
      existsSync(executable || chromium.executablePath()),
      "test entry must prepare a browser",
    );
    const desktopCss = [
      ...readFileSync("apps/web/src/main.tsx", "utf8").matchAll(
        /import\s+["'](\.\/[^"']+\.css)["'];/g,
      ),
    ]
      .map(
        (match) =>
          `import ${JSON.stringify(resolve("apps/web/src", match[1]!))};`,
      )
      .join("\n");
    const built = await build({
      configFile: false,
      root: resolve("apps/web"),
      cacheDir: cache,
      mode: "development",
      define: {
        "process.env.NODE_ENV": JSON.stringify("development"),
        "import.meta.env.DEV": "true",
        "import.meta.env.PROD": "false",
      },
      build: {
        write: false,
        minify: false,
        cssMinify: false,
        lib: {
          entry: "/__dock_css.js",
          name: "DockCss",
          formats: ["iife"],
        },
      },
      plugins: [
        {
          name: "dock-css-fixture",
          resolveId: (id) =>
            id === "/__dock_css.js" ? "\0dock-css" : undefined,
          load: (id) => (id === "\0dock-css" ? desktopCss : undefined),
        },
      ],
      logLevel: "error",
    });
    const out = Array.isArray(built) ? built[0]! : built;
    assert("output" in out);
    const stylesheet = out.output
      .filter((item) => item.type === "asset" && item.fileName.endsWith(".css"))
      .map((item) => (item.type === "asset" ? item.source : ""))
      .join("\n");

    const esbuild = await import("esbuild");
    const marksScript = esbuild.transformSync(
      readFileSync(
        resolve("packages/core/src/discussion-marks-dom.ts"),
        "utf8",
      ),
      { loader: "ts", format: "iife", globalName: "DiscussionBundle" },
    ).code;
    const browser = await chromium.launch({
      headless: true,
      executablePath: executable || undefined,
    });
    context.after(async () => {
      await browser.close();
      await rm(cache, { recursive: true, force: true });
    });

    const page = await browser.newPage({
      viewport: { width: 960, height: 640 },
    });
    try {
      await page.setContent(`<!doctype html><html data-appearance="light"><head><meta charset="utf-8"><style>${stylesheet}
      body{margin:0}
      .app{display:block;height:100dvh}
      .workspace{height:100%;display:block}
      .workspace-canvas{height:100%;margin:0;display:block}
      .workspace-body{height:100%;display:block}
      .primary-panel{position:relative;height:100%}
      .reader-scroll{height:100%;overflow:auto;padding:24px}
      #doc{position:relative;margin-top:430px;display:inline-block;padding-inline-end:40px}
      .discussion-mark-layer button{width:24px;height:24px;position:absolute;pointer-events:auto}
      </style></head><body>
      <div class="app without-collaboration" data-appearance="light" data-accent="cyan">
        <main class="workspace"><div class="workspace-canvas"><div class="workspace-body">
          <div class="primary-panel" data-interaction="input">
            <div class="reader-scroll">
              <p id="doc" data-text-source><span id="anchor">讨论标记紧贴在折叠态底栏 Dock 展开的坐标之下</span></p>
            </div>
            <div class="exchange-surface">
              <div class="exchange-panel" data-open="true">
                <div class="composer-dock" style="display:flex;justify-content:center">
                  <div class="application-dock-slot">
                    <div class="application-dock">
                      <button type="button" id="dock-target" class="application-dock-shortcut">应用</button>
                    </div>
                  </div>
                  <button type="button" class="composer-reopen">打开输入框</button>
                </div>
              </div>
            </div>
            <div class="discussion-mark-layer" data-discussion-ui="true"></div>
          </div>
        </div></div></main>
      </div></body></html>`);
      await page.addScriptTag({ content: marksScript });

      const initial = (await page.evaluate(`(async () => {
        const dockBtn = document.getElementById("dock-target");
        const doc = document.getElementById("doc");
        const anchor = document.getElementById("anchor");
        const dockRect = dockBtn.getBoundingClientRect();
        const anchorRect = anchor.getBoundingClientRect();
        const scroller = document.querySelector(".reader-scroll");
        const padLeft = Math.max(
          24,
          Math.round(dockRect.left + dockRect.width / 2 - anchorRect.width - 20),
        );
        scroller.style.paddingLeft = padLeft + "px";
        const freshDock = dockBtn.getBoundingClientRect();
        const freshAnchor = anchor.getBoundingClientRect();
        const curMargin = Number.parseFloat(getComputedStyle(doc).marginTop) || 0;
        doc.style.marginTop = Math.max(0, Math.round(curMargin + freshDock.top - freshAnchor.top)) + "px";

        let opens = 0;
        let dockClicks = 0;
        dockBtn.addEventListener("click", () => {
          dockClicks++;
        });
        const owner = new window.DiscussionBundle.DiscussionMarks({
          selector: "[data-text-source]",
          describe: () => ({ key: "dock-doc", quote: {} }),
          read: async () => ({
            items: [{ id: "dock-m1", preview: "讨论标记紧贴在折叠态底栏 Dock 展开的坐标之下" }],
            nextCursor: null,
          }),
          range: () => {
            const r = document.createRange();
            r.selectNodeContents(anchor);
            return r;
          },
          open: () => {
            opens++;
          },
        });
        owner.subscribe(() => {
          const layer = document.querySelector(".discussion-mark-layer");
          layer.replaceChildren(
            ...owner.marks.map((m) => {
              const btn = document.createElement("button");
              btn.type = "button";
              btn.className = "discussion-source-mark";
              btn.style.left = m.x + "px";
              btn.style.top = m.y + "px";
              btn.textContent = String(m.count);
              btn.addEventListener("click", () => owner.open(m));
              return btn;
            }),
          );
        });
        let fadeFreeze = null;
        const cleanupFreeze = (finishPaused) => {
          if (!fadeFreeze) return;
          fadeFreeze.slot.removeEventListener("transitionrun", fadeFreeze.onRun);
          fadeFreeze.slot.removeEventListener("transitionend", fadeFreeze.onEnd);
          clearTimeout(fadeFreeze.timer);
          if (finishPaused) {
            for (const anim of fadeFreeze.slot.getAnimations()) {
              if (anim.playState === "paused") anim.finish();
            }
          }
          fadeFreeze = null;
        };
        window.__dockFixture = {
          owner,
          report: () => {
            const slot = document.querySelector(".application-dock-slot");
            const style = getComputedStyle(slot);
            return {
              marks: owner.marks.length,
              opens,
              dockClicks,
              dockVisibility: style.visibility,
              dockOpacity: Number.parseFloat(style.opacity),
              dockPointerEvents: style.pointerEvents,
            };
          },
          inspectHit: (x, y) => {
            const slot = document.querySelector(".application-dock-slot");
            const style = getComputedStyle(slot);
            const hits = document.elementsFromPoint(x, y);
            const first = hits[0] ?? null;
            return {
              marks: owner.marks.length,
              dockVisibility: style.visibility,
              dockOpacity: Number.parseFloat(style.opacity),
              dockPointerEvents: style.pointerEvents,
              transitionDuration: style.transitionDuration,
              pausedAnimations: slot
                .getAnimations()
                .filter((anim) => anim.playState === "paused").length,
              transitionEndCount: fadeFreeze ? fadeFreeze.transitionEndCount : 0,
              hitInsideDock: !!first?.closest(".application-dock-slot"),
              hitInsideMark: !!first?.closest(".discussion-source-mark"),
            };
          },
          armFadeFreeze: async (progress, expectedProps) => {
            cleanupFreeze(true);
            const slot = document.querySelector(".application-dock-slot");
            const expected = new Set(expectedProps);
            // Hidden visibility is discrete; opacity may still be fading
            // out. Finish that previous phase before observing the next
            // hover, so a queued fade-out event cannot end the new witness.
            for (const anim of slot.getAnimations()) {
              if (expected.has(anim.transitionProperty)) anim.finish();
            }
            void getComputedStyle(slot).opacity;
            await new Promise((done) =>
              requestAnimationFrame(() => requestAnimationFrame(done)),
            );
            const frozenProps = new Set();
            let resolveReady;
            let rejectReady;
            const readyPromise = new Promise((res, rej) => {
              resolveReady = res;
              rejectReady = rej;
            });
            const state = {
              slot,
              frozenProps,
              transitionEndCount: 0,
              readyPromise,
              timer: setTimeout(() => {
                rejectReady(
                  new Error(
                    "timeout waiting to freeze transitions: expected=" +
                      JSON.stringify([...expected]) +
                      " frozen=" +
                      JSON.stringify([...frozenProps]),
                  ),
                );
              }, 4000),
              onEnd: (event) => {
                if (event.target === slot && frozenProps.has(event.propertyName))
                  state.transitionEndCount++;
              },
              onRun: () => {
                for (const anim of slot.getAnimations()) {
                  const prop = anim.transitionProperty;
                  if (!prop || !expected.has(prop) || frozenProps.has(prop)) continue;
                  if (anim.playState === "finished") continue;
                  const duration = anim.effect?.getTiming().duration;
                  if (typeof duration !== "number" || !(duration > 0)) continue;
                  anim.pause();
                  anim.currentTime = duration * progress;
                  frozenProps.add(prop);
                }
                if (expected.size === frozenProps.size) {
                  clearTimeout(state.timer);
                  resolveReady();
                }
              },
            };
            slot.addEventListener("transitionrun", state.onRun);
            slot.addEventListener("transitionend", state.onEnd);
            fadeFreeze = state;
          },
          waitFadeFrozen: async () => {
            if (!fadeFreeze) throw new Error("fade freeze not armed");
            fadeFreeze.onRun();
            await fadeFreeze.readyPromise;
            await new Promise((r) => requestAnimationFrame(r));
            return {
              frozenProps: [...fadeFreeze.frozenProps],
              transitionEndCount: fadeFreeze.transitionEndCount,
            };
          },
          releaseFadeFreeze: () => {
            cleanupFreeze(true);
          },
        };
        owner.start();
        await new Promise((resolve, reject) => {
          const deadline = Date.now() + 4000;
          const timer = setInterval(() => {
            if (owner.marks.length === 1) {
              clearInterval(timer);
              resolve();
            } else if (Date.now() > deadline) {
              clearInterval(timer);
              reject(new Error("timeout waiting for initial mark over dock coordinate"));
            }
          }, 16);
        });
        const markRect = document
          .querySelector(".discussion-source-mark")
          .getBoundingClientRect();
        const targetRect = dockBtn.getBoundingClientRect();
        return {
          markRect: {
            x: markRect.left,
            y: markRect.top,
            w: markRect.width,
            h: markRect.height,
          },
          targetRect: {
            x: targetRect.left,
            y: targetRect.top,
            w: targetRect.width,
            h: targetRect.height,
          },
          scrollTopBefore: scroller.scrollTop,
          state: window.__dockFixture.report(),
        };
      })()`)) as {
        markRect: { x: number; y: number; w: number; h: number };
        targetRect: { x: number; y: number; w: number; h: number };
        scrollTopBefore: number;
        state: {
          marks: number;
          opens: number;
          dockClicks: number;
          dockVisibility: string;
          dockOpacity: number;
          dockPointerEvents: string;
        };
      };

      assert.equal(initial.state.marks, 1);
      assert.equal(initial.state.dockVisibility, "hidden");
      assert.equal(initial.state.dockPointerEvents, "none");
      assert.ok(
        initial.markRect.x < initial.targetRect.x + initial.targetRect.w &&
          initial.markRect.x + initial.markRect.w > initial.targetRect.x &&
          initial.markRect.y < initial.targetRect.y + initial.targetRect.h &&
          initial.markRect.y + initial.markRect.h > initial.targetRect.y,
        `expected mark box to overlap hidden Dock slot initially: ${JSON.stringify(initial)}`,
      );

      const cx = initial.markRect.x + initial.markRect.w / 2;
      const cy = initial.markRect.y + initial.markRect.h / 2;
      const initialTransition = await page.evaluate(
        () =>
          getComputedStyle(document.querySelector(".application-dock-slot")!)
            .transitionDuration,
      );
      assert.match(initialTransition, /0\.18s/);

      // 1. Pure hover-in hides the mark and pure hover-out restores it immediately without scrolling
      await page.locator(".composer-reopen").hover();
      await expect(page.locator(".discussion-source-mark")).toHaveCount(0);
      await expect(page.locator(".application-dock-slot")).toHaveCSS(
        "visibility",
        "visible",
      );
      await page.mouse.move(10, 10);
      await expect(page.locator(".discussion-source-mark")).toHaveCount(1);
      await expect(page.locator(".application-dock-slot")).toHaveCSS(
        "visibility",
        "hidden",
      );
      assert.equal(
        await page.evaluate(
          () => document.querySelector(".reader-scroll")!.scrollTop,
        ),
        initial.scrollTopBefore,
      );

      // 2a. Production CSS: capture transitionrun, freeze at 1/3 progress, and verify real click hits Dock mid-fade-in
      await page.evaluate(() =>
        (window as any).__dockFixture.armFadeFreeze(1 / 3, ["opacity"]),
      );
      await page.locator(".composer-reopen").hover();
      const frozen = (await page.evaluate(() =>
        (window as any).__dockFixture.waitFadeFrozen(),
      )) as { frozenProps: string[]; transitionEndCount: number };
      assert.equal(frozen.frozenProps.includes("opacity"), true);
      assert.equal(frozen.transitionEndCount, 0);
      const midFade = (await page.evaluate(
        ({ x, y }) => (window as any).__dockFixture.inspectHit(x, y),
        { x: cx, y: cy },
      )) as {
        marks: number;
        dockVisibility: string;
        dockOpacity: number;
        dockPointerEvents: string;
        pausedAnimations: number;
        transitionEndCount: number;
        hitInsideDock: boolean;
        hitInsideMark: boolean;
      };
      assert.equal(midFade.marks, 0);
      assert.equal(midFade.dockVisibility, "visible");
      assert.equal(midFade.dockPointerEvents, "auto");
      assert.equal(midFade.pausedAnimations, 1, JSON.stringify(midFade));
      assert.ok(
        midFade.dockOpacity > 0 && midFade.dockOpacity < 1,
        `expected paused click probe mid-fade-in (0 < opacity < 1), got ${JSON.stringify(midFade)}`,
      );
      assert.equal(midFade.hitInsideDock, true);
      assert.equal(midFade.hitInsideMark, false);
      await page.mouse.click(cx, cy);
      const afterClick = (await page.evaluate(() =>
        (window as any).__dockFixture.report(),
      )) as {
        marks: number;
        opens: number;
        dockClicks: number;
        dockVisibility: string;
        dockOpacity: number;
        dockPointerEvents: string;
      };
      assert.equal(afterClick.marks, 0);
      assert.equal(afterClick.opens, 0);
      assert.equal(afterClick.dockClicks, 1);
      assert.equal(afterClick.dockVisibility, "visible");
      assert.equal(afterClick.dockPointerEvents, "auto");
      assert.ok(
        afterClick.dockOpacity > 0 && afterClick.dockOpacity < 1,
        `expected click to complete while transition remained paused mid-fade-in, got ${JSON.stringify(afterClick)}`,
      );
      await page.evaluate(() =>
        (window as any).__dockFixture.releaseFadeFreeze(),
      );

      // 2b. Engine defense-in-depth: even if visibility transitions over 180ms, pausing at 1/3 proves Dock still wins mid-fade-in
      await page.mouse.click(10, 10);
      await expect(page.locator(".discussion-source-mark")).toHaveCount(1);
      await expect(page.locator(".application-dock-slot")).toHaveCSS(
        "visibility",
        "hidden",
      );
      await page.evaluate(async () => {
        const slot = document.querySelector(
          ".application-dock-slot",
        ) as HTMLElement;
        slot.style.transition = "opacity 180ms ease, visibility 180ms ease";
        await (window as any).__dockFixture.armFadeFreeze(1 / 3, [
          "opacity",
          "visibility",
        ]);
      });
      await page.locator(".composer-reopen").hover();
      const frozenLegacy = (await page.evaluate(() =>
        (window as any).__dockFixture.waitFadeFrozen(),
      )) as { frozenProps: string[]; transitionEndCount: number };
      assert.equal(frozenLegacy.frozenProps.includes("opacity"), true);
      assert.equal(frozenLegacy.frozenProps.includes("visibility"), true);
      assert.equal(frozenLegacy.transitionEndCount, 0);
      const midLegacyFade = (await page.evaluate(
        ({ x, y }) => (window as any).__dockFixture.inspectHit(x, y),
        { x: cx, y: cy },
      )) as {
        marks: number;
        dockVisibility: string;
        dockOpacity: number;
        dockPointerEvents: string;
        pausedAnimations: number;
        transitionEndCount: number;
        hitInsideDock: boolean;
        hitInsideMark: boolean;
      };
      assert.equal(midLegacyFade.marks, 0);
      assert.equal(midLegacyFade.dockVisibility, "visible");
      assert.equal(midLegacyFade.dockPointerEvents, "auto");
      assert.equal(
        midLegacyFade.pausedAnimations,
        2,
        JSON.stringify(midLegacyFade),
      );
      assert.ok(
        midLegacyFade.dockOpacity > 0 && midLegacyFade.dockOpacity < 1,
        `expected paused legacy probe mid-fade-in (0 < opacity < 1), got ${JSON.stringify(midLegacyFade)}`,
      );
      assert.equal(midLegacyFade.hitInsideDock, true);
      assert.equal(midLegacyFade.hitInsideMark, false);
      await page.mouse.click(cx, cy);
      const afterLegacyClick = (await page.evaluate(() =>
        (window as any).__dockFixture.report(),
      )) as {
        marks: number;
        opens: number;
        dockClicks: number;
        dockVisibility: string;
        dockOpacity: number;
        dockPointerEvents: string;
      };
      assert.equal(afterLegacyClick.marks, 0);
      assert.equal(afterLegacyClick.opens, 0);
      assert.equal(afterLegacyClick.dockClicks, 2);
      assert.equal(afterLegacyClick.dockVisibility, "visible");
      assert.equal(afterLegacyClick.dockPointerEvents, "auto");
      assert.ok(
        afterLegacyClick.dockOpacity > 0 && afterLegacyClick.dockOpacity < 1,
        `expected legacy click to complete while transition remained paused mid-fade-in, got ${JSON.stringify(afterLegacyClick)}`,
      );
      await page.evaluate(() => {
        (window as any).__dockFixture.releaseFadeFreeze();
        const slot = document.querySelector(
          ".application-dock-slot",
        ) as HTMLElement;
        slot.style.transition = "";
      });

      // 3. Moving pointer away and clearing button focus restores the mark without any scroll
      await page.mouse.click(10, 10);
      await expect(page.locator(".discussion-source-mark")).toHaveCount(1);
      assert.equal(
        await page.evaluate(
          () => document.querySelector(".reader-scroll")!.scrollTop,
        ),
        initial.scrollTopBefore,
      );

      // 4. Focus-within and data-expanded attribute toggles also sync without scrolling
      await page.locator(".composer-reopen").focus();
      await expect(page.locator(".discussion-source-mark")).toHaveCount(0);
      await page.evaluate(() =>
        (document.activeElement as HTMLElement | null)?.blur(),
      );
      await expect(page.locator(".discussion-source-mark")).toHaveCount(1);

      await page.evaluate(() =>
        document
          .querySelector(".application-dock-slot")!
          .setAttribute("data-expanded", "true"),
      );
      await expect(page.locator(".discussion-source-mark")).toHaveCount(0);
      await page.evaluate(() =>
        document
          .querySelector(".application-dock-slot")!
          .removeAttribute("data-expanded"),
      );
      await expect(page.locator(".discussion-source-mark")).toHaveCount(1);
    } finally {
      await page.close();
    }
  },
);

test(
  "DiscussionMarks scopes anchor cache invalidation to the mutated source while adjacent streaming updates occlusion",
  { timeout: 60000 },
  async (context) => {
    const esbuild = await import("esbuild");
    const compiled = esbuild.transformSync(
      readFileSync(
        resolve("packages/core/src/discussion-marks-dom.ts"),
        "utf8",
      ),
      { loader: "ts", format: "iife", globalName: "DiscussionBundle" },
    ).code;
    const executable = process.env.MORPHZ_TEST_BROWSER_EXECUTABLE;
    const browser = await chromium.launch({
      headless: true,
      executablePath: executable || undefined,
    });
    context.after(async () => {
      await browser.close();
    });

    const page = await browser.newPage({
      viewport: { width: 980, height: 760 },
    });
    try {
      await page.setContent(`<!doctype html><html><head><meta charset="utf-8"><style>
      body{margin:0;font:15px/1.6 sans-serif}
      main{padding:24px}
      #doc{width:460px;padding-inline-end:40px}
      .exchange-surface{position:fixed;right:24px;bottom:24px;width:360px;background:#fff;border:1px solid #ccc;z-index:20}
      .exchange-panel{display:flex;flex-direction:column}
      .conversation{max-height:240px;overflow:auto;padding:8px}
      .discussion-mark-layer{position:fixed;inset:0;pointer-events:none;z-index:15}
      .discussion-source-mark{position:absolute;width:24px;height:24px;pointer-events:auto}
      </style></head><body>
      <main>
        <article id="doc" data-text-source="doc-1"></article>
        <section class="exchange-surface">
          <div class="exchange-panel" data-open="true">
            <div class="conversation">
              <p id="stream-msg">正在输出：</p>
            </div>
          </div>
        </section>
      </main>
      <div class="discussion-mark-layer" data-discussion-ui="true"></div>
      </body></html>`);
      await page.addScriptTag({ content: compiled });

      const metrics = (await page.evaluate(`(async () => {
        const doc = document.getElementById("doc");
        const p = document.createElement("p");
        p.id = "anchor-line";
        p.textContent = "静态长文讨论锚点段：此处文字在旁边会话输出期间保持完全不变。";
        doc.appendChild(p);
        for (let i = 0; i < 120; i++) {
          const extra = document.createElement("p");
          extra.textContent = "未修改的静态背景段落 " + i + "：" + "长文正文内容。".repeat(4);
          doc.appendChild(extra);
        }

        let docReads = 0;
        let docRangeCalls = 0;
        const anchorText = "静态长文讨论锚点段";
        const owner = new window.DiscussionBundle.DiscussionMarks({
          selector: "[data-text-source]",
          describe: (el) => ({ key: el.dataset.textSource, quote: {} }),
          read: async () => {
            docReads++;
            return {
              items: [{ id: "m-static", preview: anchorText }],
              nextCursor: null,
            };
          },
          range: (root, mark) => {
            docRangeCalls++;
            return window.DiscussionBundle.discussionRange(root, mark);
          },
          open: () => {},
        });
        owner.subscribe(() => {
          const layer = document.querySelector(".discussion-mark-layer");
          layer.replaceChildren(
            ...owner.marks.map((m) => {
              const btn = document.createElement("button");
              btn.type = "button";
              btn.className = "discussion-source-mark";
              btn.style.left = m.x + "px";
              btn.style.top = m.y + "px";
              btn.textContent = "1";
              return btn;
            }),
          );
        });
        owner.start();
        await new Promise((resolve, reject) => {
          const deadline = Date.now() + 4000;
          const timer = setInterval(() => {
            if (owner.marks.length === 1) {
              clearInterval(timer);
              resolve();
            } else if (Date.now() > deadline) {
              clearInterval(timer);
              reject(new Error("timeout waiting for static doc mark"));
            }
          }, 16);
        });
        const initialMark = owner.marks[0];
        const initialRangeCalls = docRangeCalls;
        const initialReads = docReads;

        const conv = document.querySelector(".conversation");
        const stream = document.getElementById("stream-msg");
        for (let step = 1; step <= 10; step++) {
          stream.textContent += " 第" + step + "段流式输出。";
          const extra = document.createElement("div");
          extra.textContent = "增量块 " + step;
          conv.appendChild(extra);
          await new Promise((r) =>
            requestAnimationFrame(() => requestAnimationFrame(r)),
          );
        }
        const rangeCallsAfterAdjacentStream = docRangeCalls;
        const readsAfterAdjacentStream = docReads;

        const surface = document.querySelector(".exchange-surface");
        surface.style.left = Math.max(0, initialMark.x - 16) + "px";
        surface.style.top = Math.max(0, initialMark.y - 16) + "px";
        surface.style.height = "120px";
        await new Promise((r) =>
          requestAnimationFrame(() => requestAnimationFrame(r)),
        );
        const marksWhileCovered = owner.marks.length;
        const rangeCallsWhileCovered = docRangeCalls;

        surface.style.left = "";
        surface.style.top = "";
        surface.style.height = "";
        await new Promise((r) =>
          requestAnimationFrame(() => requestAnimationFrame(r)),
        );
        const marksAfterUncover = owner.marks.length;
        const rangeCallsAfterUncover = docRangeCalls;

        const tail = document.createElement("p");
        tail.textContent = "原文自身新增一段内容。";
        doc.appendChild(tail);
        await new Promise((r) =>
          requestAnimationFrame(() => requestAnimationFrame(r)),
        );
        return {
          initialReads,
          initialRangeCalls,
          readsAfterAdjacentStream,
          rangeCallsAfterAdjacentStream,
          marksWhileCovered,
          rangeCallsWhileCovered,
          marksAfterUncover,
          rangeCallsAfterUncover,
          rangeCallsAfterDocEdit: docRangeCalls,
        };
      })()`)) as {
        initialReads: number;
        initialRangeCalls: number;
        readsAfterAdjacentStream: number;
        rangeCallsAfterAdjacentStream: number;
        marksWhileCovered: number;
        rangeCallsWhileCovered: number;
        marksAfterUncover: number;
        rangeCallsAfterUncover: number;
        rangeCallsAfterDocEdit: number;
      };

      assert.equal(metrics.initialReads, 1);
      assert.equal(metrics.initialRangeCalls, 1);
      assert.equal(metrics.readsAfterAdjacentStream, 1);
      assert.equal(metrics.rangeCallsAfterAdjacentStream, 1);
      assert.equal(metrics.marksWhileCovered, 0);
      assert.equal(metrics.rangeCallsWhileCovered, 1);
      assert.equal(metrics.marksAfterUncover, 1);
      assert.equal(metrics.rangeCallsAfterUncover, 1);
      assert.ok(
        metrics.rangeCallsAfterDocEdit > metrics.rangeCallsAfterUncover,
        `expected doc mutation to re-parse anchor: ${JSON.stringify(metrics)}`,
      );
    } finally {
      await page.close();
    }
  },
);

test(
  "DiscussionMarks hides offscreen passage marks and observeTextPopover preserves inner scrollTop",
  { timeout: 60000 },
  async (context) => {
    const esbuild = await import("esbuild");
    const compiledMarks = esbuild.transformSync(
      readFileSync(
        resolve("packages/core/src/discussion-marks-dom.ts"),
        "utf8",
      ),
      { loader: "ts", format: "iife", globalName: "DiscussionBundle" },
    ).code;
    const compiledPopover = esbuild.buildSync({
      entryPoints: [resolve("packages/core/src/text-popover-layout.ts")],
      bundle: true,
      format: "iife",
      globalName: "PopoverLayoutBundle",
      write: false,
    }).outputFiles![0]!.text;
    const executable = process.env.MORPHZ_TEST_BROWSER_EXECUTABLE;
    assert(
      existsSync(executable || chromium.executablePath()),
      "test entry must prepare a browser",
    );
    const browser = await chromium.launch({
      headless: true,
      executablePath: executable || undefined,
    });
    context.after(() => browser.close());
    const page = await browser.newPage({
      viewport: { width: 900, height: 600 },
    });
    try {
      await page.setContent(
        `<style>
          body{margin:0;font:15px/1.6 sans-serif}
          .scroller{position:absolute;left:24px;top:24px;width:540px;height:260px;overflow:auto}
          .document-body{padding-inline-end:44px;min-height:1400px}
          .discussion-mark-layer{position:fixed;top:0;left:0;width:0;height:0;overflow:visible;pointer-events:none;z-index:106}
          .discussion-source-mark{position:absolute;width:24px;height:24px;pointer-events:auto}
          .comment-discussion{position:fixed;display:flex;flex-direction:column;width:320px;max-height:240px;overflow:hidden;border:1px solid #444}
          .comment-discussion-header{flex-shrink:0;padding:8px}
          .discussion-messages{flex:1 1 auto;min-height:0;overflow-y:auto;padding:8px 12px}
        </style>
        <div class="app">
          <div class="primary-panel scroller">
            <div class="document-body" data-text-source>
              <p id="target">需要讨论的核心段落内容在这里，向上滚动离开视口后气泡应同步隐藏。</p>
              <div style="height:1200px">长文档后续正文</div>
            </div>
          </div>
          <div id="marks" class="discussion-mark-layer" data-discussion-ui></div>
          <section class="comment-discussion" data-quote-ui="true">
            <header class="comment-discussion-header">讨论</header>
            <div class="discussion-messages">
              <div style="height:600px">超长讨论回复内容</div>
            </div>
          </section>
        </div>`,
      );
      await page.addScriptTag({ content: compiledMarks });
      await page.addScriptTag({ content: compiledPopover });
      const result = (await page.evaluate(`(async () => {
        const target = document.getElementById("target");
        const scroller = document.querySelector(".scroller");
        const owner = new window.DiscussionBundle.DiscussionMarks({
          selector: "[data-text-source]",
          describe: () => ({ key: "doc-offscreen", quote: {} }),
          read: async () => ({
            items: [{ id: "offscreen-mark-1", preview: "核心段落" }],
            nextCursor: null,
          }),
          range: () => {
            const r = document.createRange();
            r.selectNodeContents(target.firstChild);
            return r;
          },
          open: () => {},
        });
        owner.subscribe(() => {
          const container = document.getElementById("marks");
          container.replaceChildren(
            ...owner.marks.map((mark) => {
              const btn = document.createElement("button");
              btn.className = "discussion-source-mark";
              btn.style.left = mark.x + "px";
              btn.style.top = mark.y + "px";
              btn.textContent = "·";
              return btn;
            }),
          );
        });
        owner.start();
        await new Promise((resolve, reject) => {
          const deadline = Date.now() + 4000;
          const id = setInterval(() => {
            if (owner.marks.length === 1) {
              clearInterval(id);
              resolve(undefined);
            } else if (Date.now() > deadline) {
              clearInterval(id);
              reject(new Error("timeout waiting for initial mark"));
            }
          }, 16);
        });
        const initialCount = document.querySelectorAll(".discussion-source-mark").length;

        scroller.scrollTop = 420;
        scroller.dispatchEvent(new Event("scroll", { bubbles: false }));
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const offscreenCount = document.querySelectorAll(".discussion-source-mark").length;

        scroller.scrollTop = 0;
        scroller.dispatchEvent(new Event("scroll", { bubbles: false }));
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const restoredCount = document.querySelectorAll(".discussion-source-mark").length;

        const panel = document.querySelector(".comment-discussion");
        const messages = document.querySelector(".discussion-messages");
        const stop = window.PopoverLayoutBundle.observeTextPopover(panel, () => {
          void window.PopoverLayoutBundle.positionTextPopover(panel, { x: 40, y: 40 }, "right-start");
        });
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        messages.scrollTop = 180;
        messages.dispatchEvent(new Event("scroll", { bubbles: false }));
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const preservedScrollTop = messages.scrollTop;
        stop();

        return { initialCount, offscreenCount, restoredCount, preservedScrollTop };
      })()`)) as {
        initialCount: number;
        offscreenCount: number;
        restoredCount: number;
        preservedScrollTop: number;
      };

      assert.equal(result.initialCount, 1);
      assert.equal(result.offscreenCount, 0);
      assert.equal(result.restoredCount, 1);
      assert.ok(
        result.preservedScrollTop >= 150,
        `expected inner scrollTop preserved after scroll, got ${result.preservedScrollTop}`,
      );
    } finally {
      await page.close();
    }
  },
);
