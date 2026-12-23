import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import test from "node:test";
import react from "@vitejs/plugin-react";
import { chromium, type Page } from "@playwright/test";
import { build, transformWithOxc } from "vite";
import { mountedAppPostcss } from "./fixtures/current-app-css.js";
import { controlRoleBrowserFixture } from "./fixtures/control-role-57e7d4ce.js";
import { compareExchangePaint } from "./exchange-paint-comparison.js";
import { captureControlRolePaint } from "./fixtures/control-role-capture.js";

// Current contracts mount complete real components. Historical equality is an
// explicit one-time lane, not a permanent lock of adjacent component sources.
const migration =
  process.env.MORPHZ_TEST_CONTROL_ROLE_MIGRATION_EQUIVALENCE === "1";
type Part = {
  identity: number;
  tag: string;
  label: string;
  classes: string;
  type: string | null;
  disabled: boolean;
  value: string | null;
  pressed: string | null;
  rect: number[];
  style: Record<string, string>;
  svg: number[][];
};
type Snapshot = {
  facts: {
    mode: string;
    appearance: string;
    accent: string;
    zoom: number;
    outside: boolean;
  };
  media: { coarse: boolean; reduced: boolean; contrast: boolean };
  parts: Part[];
  dialog: boolean;
  portal: string | null;
  events: unknown[];
  requests: string[];
};
const digest = (bytes: Buffer) =>
  createHash("sha256").update(bytes).digest("hex");
function archivedCSS(path: string | undefined, lane: "baseline" | "candidate") {
  assert.ok(
    path,
    "explicit migration requires its independently frozen compiled lane",
  );
  const text = readFileSync(path, "utf8");
  const build = JSON.parse(
    text.split("R1_BUILD_JSON_BEGIN\n")[1]!.split("\nR1_BUILD_JSON_END")[0]!,
  ) as {
    baseline: string;
    lane: string;
    write: boolean;
    rendererSourceArchiveCount: number;
    files: Array<{ file: string; sha256: string; gzipBase64?: string }>;
  };
  assert.equal(build.baseline, "57e7d4ce97416bf39fc2a1eb2f00951bca6def8d");
  assert.equal(build.lane, lane);
  assert.equal(build.write, false);
  assert.equal(build.rendererSourceArchiveCount, 208);
  const css = build.files.filter((file) => file.file.endsWith(".css"));
  assert.equal(css.length, 1);
  const bytes = gunzipSync(Buffer.from(css[0]!.gzipBase64!, "base64"));
  assert.equal(digest(bytes), css[0]!.sha256);
  if (lane === "baseline")
    assert.equal(
      digest(bytes),
      "a3dbc05579ac7381225737c70bc3a246b366682dd18c2fffddb7f609d8357b28",
    );
  return bytes.toString();
}
async function settle(page: Page) {
  await page.evaluate(async () => {
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
    await Promise.all(
      document
        .getAnimations()
        .filter(
          (animation) =>
            animation.effect?.getComputedTiming().iterations !== Infinity,
        )
        .map((animation) => animation.finished.catch(() => {})),
    );
  });
}
const snapshot = (page: Page) =>
  page.evaluate(() =>
    (window as any).controlRoles.snapshot(),
  ) as Promise<Snapshot>;
const configure = async (page: Page, facts: Partial<Snapshot["facts"]>) => {
  await page.evaluate(
    (value) => (window as any).controlRoles.configure(value),
    facts,
  );
  await settle(page);
};
const part = (value: Snapshot, label: string) => {
  const item = value.parts.find((item) => item.label === label);
  assert.ok(item, "real complete consumer: " + label);
  return item;
};

test(
  "real control consumers preserve role, Browser feature, native portal and interaction paint contracts",
  { timeout: 180_000 },
  async (context) => {
    const executable = process.env.MORPHZ_TEST_BROWSER_EXECUTABLE;
    assert.ok(
      existsSync(executable || chromium.executablePath()),
      "required browser capability: use the default npm test preparation",
    );
    const cache = mkdtempSync(join(tmpdir(), "morphz-control-role-cache-"));
    let activeBrowser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    context.after(async () => {
      try {
        await activeBrowser?.close();
      } finally {
        rmSync(cache, { recursive: true, force: true });
      }
    });
    let currentCSS: string;
    if (migration)
      currentCSS = archivedCSS(
        process.env.MORPHZ_TEST_CONTROL_ROLE_CANDIDATE_BUILD,
        "candidate",
      );
    else {
      const result = await build({
        configFile: false,
        css: { postcss: mountedAppPostcss() },
        root: resolve("apps/web"),
        cacheDir: cache,
        plugins: [react()],
        logLevel: "error",
        build: {
          write: false,
          assetsInlineLimit: 0,
          rolldownOptions: { input: resolve("apps/web/index.html") },
        },
      });
      assert.ok(!Array.isArray(result) && "output" in result);
      const css = result.output.filter(
        (file) =>
          file.type === "asset" &&
          file.fileName.endsWith(".css") &&
          !file.fileName.startsWith("assets/katex-"),
      );
      assert.equal(css.length, 1);
      const output = css[0]!;
      assert.equal(output.type, "asset");
      assert.ok("source" in output);
      currentCSS = Buffer.from(output.source).toString();
    }
    const oldCSS = migration
      ? archivedCSS(
          process.env.MORPHZ_TEST_CONTROL_ROLE_BASELINE_BUILD,
          "baseline",
        )
      : undefined;
    const fixture = controlRoleBrowserFixture
      .replaceAll("__SOURCE__", resolve("apps/web/src"))
      .replaceAll("__CORE__", resolve("packages/core/src"));
    // Both paint lanes run the same immutable production component bundle;
    // only their approved stylesheet differs. HMR cannot reload a control
    // while observing focus, portaled layout or pointer input.
    const compiled = await build({
      configFile: false,
      root: resolve("apps/web"),
      cacheDir: cache,
      logLevel: "error",
      mode: "development",
      define: { "process.env.NODE_ENV": JSON.stringify("development") },
      build: {
        write: false,
        minify: false,
        lib: { entry: "/__control-fixture.tsx", name: "ControlRoleFixture", formats: ["iife"] },
      },
      plugins: [
        {
          name: "actual-control-role-components",
          enforce: "pre",
          resolveId(id) {
            if (id === "/__control-fixture.tsx") return "\0" + id;
          },
          load(id) {
            if (id === "\0/__control-fixture.tsx")
              return transformWithOxc(fixture, "control-role-fixture.tsx");
            if (id.split("?")[0]!.endsWith(".css")) return ""; // Once, already compiled in real main order.
          },
        },
        react(),
      ],
    });
    const builds = Array.isArray(compiled) ? compiled : [compiled];
    assert.equal(builds.length, 1);
    const result = builds[0]!;
    assert.ok("output" in result);
    const chunks = result.output.filter((file) => file.type === "chunk");
    assert.equal(chunks.length, 1, "fixture contains the full local component graph");
    const compiledControls = chunks[0]!.code;
    const browser = await chromium.launch({
      headless: true,
      executablePath: executable || undefined,
    });
    activeBrowser = browser;
    const errors: string[] = [],
      business: string[] = [],
      coverage: string[] = [],
      paint: unknown[] = [];
    const lanes = migration ? ["old", "current"] : ["current"];
    const configurations = [
      ...["cyan", "iris", "coral", "mono"].flatMap((accent) =>
        ["light", "dark"].map((appearance) => ({
          accent,
          appearance,
          width: 1200,
          height: 900,
          zoom: 1,
          coarse: false,
          reduced: false,
          contrast: false,
          outside: false,
        })),
      ),
      {
        accent: "cyan",
        appearance: "light",
        width: 760,
        height: 720,
        zoom: 1,
        coarse: true,
        reduced: true,
        contrast: true,
        outside: false,
      },
      {
        accent: "coral",
        appearance: "dark",
        width: 1440,
        height: 960,
        zoom: 2,
        coarse: true,
        reduced: true,
        contrast: true,
        outside: false,
      },
      ...["light", "dark"].map((appearance) => ({
        accent: "cyan",
        appearance,
        width: 1200,
        height: 900,
        zoom: 1,
        coarse: false,
        reduced: false,
        contrast: false,
        outside: true,
      })),
    ];
    for (const configuration of configurations) {
      const records: Array<{ snapshots: Snapshot[]; images: Buffer[] }> = [];
      for (const lane of lanes) {
        const browserContext = await browser.newContext({
          viewport: {
            width: configuration.width,
            height: configuration.height,
          },
          isMobile: configuration.coarse,
          hasTouch: configuration.coarse,
          colorScheme: configuration.appearance as "light" | "dark",
          reducedMotion: configuration.reduced ? "reduce" : "no-preference",
          contrast: configuration.contrast ? "more" : "no-preference",
          offline: true,
        });
        try {
          const page = await browserContext.newPage();
          const inputSession = await browserContext.newCDPSession(page);
          page.on("pageerror", (error) => errors.push(error.message));
          const origin = "http://127.0.0.1";
          const entry = `${origin}/__controls?lane=${lane}`;
          await page.route("**/*", (route) => {
            const request = route.request().url();
            if (request === entry) return route.fulfill({
              contentType: "text/html; charset=utf-8",
              body: '<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="icon" href="data:,"><link rel="stylesheet" href="/__control.css"></head><body><div id="root"></div><script src="/__control.js"></script></body></html>',
            });
            if (request === `${origin}/__control.js`)
              return route.fulfill({ contentType: "text/javascript", body: compiledControls });
            if (request === `${origin}/__control.css`)
              return route.fulfill({ contentType: "text/css", body: lane === "old" ? oldCSS! : currentCSS });
            if (new URL(request).pathname.startsWith("/api/")) business.push(request);
            return route.abort();
          });
          await page.goto(entry);
          await page.waitForFunction(() =>
            (window as any).controlRoles?.ready(),
          );
          const snapshots: Snapshot[] = [],
            images: Buffer[] = [];
          const record = async (phase: string) => {
            await settle(page);
            const value = await snapshot(page);
            snapshots.push(value);
            const mediaContext = JSON.stringify({
              lane,
              phase,
              configuration,
              media: value.media,
            });
            assert.equal(
              value.media.coarse,
              configuration.coarse,
              mediaContext,
            );
            assert.equal(
              value.media.reduced,
              configuration.reduced,
              mediaContext,
            );
            assert.equal(
              value.media.contrast,
              configuration.contrast,
              mediaContext,
            );
            if (!configuration.outside)
              assert.equal(value.facts.accent, configuration.accent);
            images.push(
              await captureControlRolePaint(
                page,
                inputSession,
                configuration.coarse,
              ),
            );
            coverage.push(
              [
                lane,
                configuration.appearance,
                configuration.accent,
                configuration.zoom,
                configuration.outside,
                phase,
              ].join(":"),
            );
            return value;
          };
          await configure(page, configuration);
          const addressPart = part(await record("browser"), "网站地址");
          assert.equal(
            addressPart.style["font-size"],
            configuration.coarse
              ? "16px"
              : configuration.outside
                ? "12px"
                : "13px",
            "feature Browser recipe follows coarse common16",
          );
          if (migration) {
            assert.equal(addressPart.style["min-width"], "60px");
          } else {
            // The toolbar form supplies the floor; the flexing input must be
            // allowed to shrink without pushing siblings out of the viewport.
            assert.equal(addressPart.style["min-width"], "0px");
            const form = (await page
              .locator(".browser-toolbar form")
              .boundingBox())!;
            assert.ok(addressPart.rect[2]! > 0);
            assert.ok(addressPart.rect[0]! >= form.x - 1);
            assert.ok(
              addressPart.rect[0]! + addressPart.rect[2]! <=
                form.x + form.width + 1,
            );
          }
          assert.equal(addressPart.style["border-top-width"], "0px");
          assert.equal(
            addressPart.style["background-color"],
            "rgba(0, 0, 0, 0)",
          );
          assert.equal(
            addressPart.type,
            null,
            "original native input type omission",
          );
          if (!configuration.outside) {
            const icon = part(await snapshot(page), "原交流图标");
            assert.equal(icon.type, null, "IconButton does not inject type");
            assert.equal(
              icon.rect[2],
              configuration.coarse
                ? 44 * configuration.zoom
                : 32 * configuration.zoom,
            );
            await page.evaluate(() => {
              (window as any).roleNodes = (
                window as any
              ).controlRoles.identity();
            });
            await page
              .getByRole("button", { name: "原交流图标", exact: true })
              .focus();
            const focused = part(await record("icon-focus"), "原交流图标");
            assert.equal(focused.style["outline-style"], "solid");
            assert.equal(
              await page.evaluate(() =>
                (window as any).controlRoles.same((window as any).roleNodes),
              ),
              true,
              "same actual native controls, not remount",
            );
          }
          await page
            .getByRole("button", { name: "编辑当前收藏", exact: true })
            .click();
          await page
            .getByRole("textbox", { name: "收藏名称", exact: true })
            .waitFor();
          await page.waitForFunction(() =>
            (window as any).controlRoles
              .snapshot()
              .requests.includes("bookmarkList"),
          );
          const portal = await record("bookmark-portal");
          assert.equal(portal.dialog, true);
          assert.equal(
            portal.portal,
            configuration.outside ? "" : "workspace",
            "original workspace-or-body portal target",
          );
          assert.notEqual(
            part(portal, "收藏名称").style["font-size"],
            "12px",
            "portaled form is not a Browser toolbar descendant",
          );
          await page
            .getByRole("button", { name: "关闭收藏", exact: true })
            .click();
          await configure(page, { mode: "project" });
          await page
            .getByRole("textbox", { name: "项目名称", exact: true })
            .waitFor();
          assert.equal(
            part(await record("native-primary-disabled"), "创建").disabled,
            true,
          );
          await page
            .getByRole("textbox", { name: "项目名称", exact: true })
            .fill("原项目名称");
          const createButton = page.getByRole("button", {
            name: "创建",
            exact: true,
          });
          await createButton.hover();
          const enabled = part(await record("primary-hover"), "创建");
          assert.equal(enabled.disabled, false);
          assert.equal(
            await createButton.evaluate(
              (element) => (element as HTMLButtonElement).type,
            ),
            "submit",
            "create action retains real submit button semantics",
          );
          await createButton.focus();
          await record("primary-focus");
          await page.mouse.down();
          await record("primary-active");
          await page.mouse.up();
          await page
            .getByRole("button", { name: "保存中…", exact: true })
            .waitFor();
          assert.equal(
            part(await record("primary-busy"), "保存中…").disabled,
            true,
          );
          await page.evaluate(() => (window as any).controlRoles.release());
          await configure(page, { mode: "document" });
          await page
            .getByRole("textbox", { name: "新对象标题", exact: true })
            .waitFor();
          const document = await record("document-fields");
          assert.ok(
            ["DIV", "TEXTAREA"].includes(part(document, "新文档正文").tag),
          );
          assert.equal(part(document, "取消").type, "button");
          await configure(page, { mode: "editor" });
          // The shared selection action is transient now, not a permanent
          // "围绕选中文本输入" toolbar button. Exercise the actual secondary
          // control whose paint/focus behavior this lane owns.
          await page
            .getByRole("button", { name: "版本历史", exact: true })
            .waitFor();
          await page
            .getByRole("button", { name: "版本历史", exact: true })
            .hover();
          const editor = await record("real-secondary");
          assert.ok(
            part(editor, "版本历史").classes.includes("doc-toolbar-icon-btn"),
          );
          await page
            .getByRole("button", { name: "版本历史", exact: true })
            .focus();
          await record("secondary-focus");
          await page
            .getByRole("button", { name: "版本历史", exact: true })
            .click();
          assert.equal(
            part(await record("editor-select"), "查看版本").tag,
            "SELECT",
          );
          await configure(page, { mode: "table" });
          await page
            .getByRole("button", { name: "添加记录", exact: true })
            .waitFor();
          const table = await record("real-outline");
          assert.ok(part(table, "添加记录").classes.includes("outline-button"));
          assert.equal(part(table, "名称 row1").tag, "INPUT");
          await page
            .getByRole("button", { name: "添加记录", exact: true })
            .hover();
          await record("outline-hover");
          await page
            .getByRole("button", { name: "添加记录", exact: true })
            .focus();
          await record("outline-focus");
          records.push({ snapshots, images });
        } finally {
          await browserContext.close();
        }
      }
      if (migration) {
        assert.deepEqual(
          records[1]!.snapshots,
          records[0]!.snapshots,
          "all actual computed paint/geometry/attributes/actions, " +
            JSON.stringify(configuration),
        );
        for (let index = 0; index < records[0]!.images.length; index++) {
          const result = await compareExchangePaint(
            records[0]!.images[index]!,
            records[1]!.images[index]!,
          );
          paint.push({
            configuration,
            index,
            ...result,
            comparatorResult: result.comparatorResult?.errorMessage ?? null,
          });
          assert.equal(
            result.comparatorResult,
            null,
            "finite AA/1LSB screenshot oracle; paired exact tuples/computed geometry",
          );
        }
      }
    }
    assert.deepEqual(errors, []);
    assert.deepEqual(
      business,
      [],
      "no real business requests or Runtime/model capability",
    );
    context.diagnostic(
      JSON.stringify({
        migration,
        configurations: configurations.length,
        phases: coverage.length,
        paint,
        limits:
          "actual controlled React/native HTML modal, not Electron guest/native compositor, business authorization, or original user window",
      }),
    );
  },
);

test(
  "control paint capture preserves actual touch and mouse capabilities without manufacturing a missing device",
  { timeout: 60_000 },
  async (check) => {
    const executable = process.env.MORPHZ_TEST_BROWSER_EXECUTABLE;
    assert.ok(existsSync(executable || chromium.executablePath()));
    const browser = await chromium.launch({
      headless: true,
      executablePath: executable || undefined,
    });
    try {
      for (const hasTouch of [false, true])
        for (const isMobile of [false, true])
          await check.test(JSON.stringify({ hasTouch, isMobile }), async () => {
            const context = await browser.newContext({
              viewport: { width: 390, height: 660 },
              hasTouch,
              isMobile,
            });
            try {
              const page = await context.newPage();
              const inputSession = await context.newCDPSession(page);
              await page.setContent(
                '<meta name="viewport" content="width=device-width, initial-scale=1"><button>Native input probe</button><div style="height:3000px">Synthetic capture fixture</div>',
              );
              await page.evaluate(() => {
                Reflect.set(window, "nativeInputEvents", []);
                Reflect.set(window, "nativeClickEvents", []);
                document
                  .querySelector("button")!
                  .addEventListener("click", (event) => {
                    Reflect.get(window, "nativeClickEvents").push(
                      event.isTrusted,
                    );
                  });
                document
                  .querySelector("button")!
                  .addEventListener("pointerdown", (event) => {
                    Reflect.get(window, "nativeInputEvents").push({
                      pointer: event.pointerType,
                      trusted: event.isTrusted,
                    });
                  });
              });
              const button = page.getByRole("button", {
                name: "Native input probe",
                exact: true,
              });
              await button.hover();
              await page.mouse.down();
              await captureControlRolePaint(page, inputSession, hasTouch);
              await page.mouse.up();
              assert.deepEqual(
                await page.evaluate(() =>
                  Reflect.get(window, "nativeClickEvents"),
                ),
                [true],
                "viewport capture preserves activation from a held native gesture",
              );
              for (const fullPage of [false, true]) {
                const image = await captureControlRolePaint(
                  page,
                  inputSession,
                  hasTouch,
                  { fullPage },
                );
                assert.ok(image.length > 0, "real screenshot bytes");
                if (hasTouch) await button.tap();
                else await button.click();
              }
              assert.deepEqual(
                await page.evaluate(() =>
                  Reflect.get(window, "nativeInputEvents"),
                ),
                [
                  { pointer: "mouse", trusted: true },
                  ...Array.from({ length: 2 }, () => ({
                    pointer: hasTouch ? "touch" : "mouse",
                    trusted: true,
                  })),
                ],
                "native events still come from the requested real input device",
              );
              if (!hasTouch) {
                await assert.rejects(
                  captureControlRolePaint(page, inputSession, true),
                  /native input premise/,
                );
                assert.equal(
                  await page.evaluate(() => navigator.maxTouchPoints),
                  0,
                  "an absent touch premise is rejected, never repaired into a pass",
                );
              }
            } finally {
              await context.close();
            }
          });
    } finally {
      await browser.close();
    }
  },
);
