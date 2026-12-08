import {
  _electron,
  test,
  expect,
  type ElectronApplication,
  type Locator,
  type Page,
} from "@playwright/test";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { openInput } from "./interaction-helpers.js";

async function mainVisible(app: ElectronApplication) {
  return app.evaluate(
    ({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()
        .find((window) => window.webContents.getURL() === "morphz://app/")
        ?.isVisible() ?? false,
  );
}

async function focusMain(app: ElectronApplication) {
  await app.evaluate(({ app, BrowserWindow }) => {
    const main = BrowserWindow.getAllWindows().find(
      (window) => window.webContents.getURL() === "morphz://app/",
    );
    if (!main?.isVisible()) throw new Error("截图操作前主窗口必须已恢复可见");
    if (!main.isFocused()) {
      app.focus({ steal: true });
      main.focus();
    }
  });
  await expect
    .poll(
      () =>
        app.evaluate(({ BrowserWindow }) => {
          const main = BrowserWindow.getAllWindows().find(
            (window) => window.webContents.getURL() === "morphz://app/",
          );
          return Boolean(main?.isVisible() && main.isFocused());
        }),
      { message: "原生截图回归需要已解锁的 macOS 前台窗口" },
    )
    .toBe(true);
}

async function clickCapture(
  app: ElectronApplication,
  button: Locator,
  alt = false,
) {
  await expect(button).toBeEnabled();
  await button.scrollIntoViewIfNeeded();
  const box = await button.boundingBox();
  if (!box) throw new Error("原生截图动作必须来自可见按钮。");
  // Resolve the locator and wait on UI readiness before acquiring focus. A
  // Playwright locator click can spend several renderer turns preparing and
  // then inject input even after the native window has become inactive.
  await focusMain(app);
  await app.evaluate(
    ({ app, BrowserWindow }, { x, y, alt }) => {
      const main = BrowserWindow.getAllWindows().find(
        (window) => window.webContents.getURL() === "morphz://app/",
      );
      if (!main?.isVisible()) throw new Error("截图操作前主窗口必须已恢复可见");
      if (!main.isFocused()) {
        app.focus({ steal: true });
        main.focus();
      }
      if (!main.isFocused()) throw new Error("原生截图点击时主窗口未激活。");
      // Send the pointer to the focused native window, without any later
      // refocus, capture retry, or bypass of the production IPC focus check.
      const input = {
        x,
        y,
        button: "left" as const,
        clickCount: 1,
        modifiers: alt ? ["alt" as const] : [],
      };
      main.webContents.sendInputEvent({ type: "mouseDown", ...input });
      main.webContents.sendInputEvent({ type: "mouseUp", ...input });
    },
    {
      x: Math.round(box.x + box.width / 2),
      y: Math.round(box.y + box.height / 2),
      alt,
    },
  );
}

async function picker(app: ElectronApplication): Promise<Page> {
  await expect
    .poll(() =>
      app.windows().some((page) => page.url().endsWith("/region-picker.html")),
    )
    .toBe(true);
  const page = app
    .windows()
    .find((page) => page.url().endsWith("/region-picker.html"))!;
  await expect(page.getByRole("status")).toBeVisible();
  return page;
}

async function selectRegion(page: Page, diagnosticErrors: string[]) {
  await page.mouse.move(160, 160);
  await page.mouse.down();
  await page.mouse.move(340, 290);
  // Selection destroys this auxiliary target during pointerup. Its native
  // close may beat Playwright's input acknowledgement; await that exact
  // lifecycle event and retain the caller's mandatory capture/read outcomes.
  const closed = page.waitForEvent("close", { timeout: 5000 });
  await Promise.all([
    closed,
    page.mouse.up().catch((error: unknown) => {
      if (
        !page.isClosed() ||
        !(error instanceof Error) ||
        !error.message.includes(
          "Target page, context or browser has been closed",
        )
      )
        throw error;
      diagnosticErrors.push(`picker pointerup completion: ${String(error)}`);
    }),
  ]);
}

test("真实 Electron：Option 截图仅隐藏主窗口，选完、取消、失败恢复，关窗不复活", async ({}, testInfo) => {
  test.skip(process.platform !== "darwin", "原生截图后端当前仅接入 macOS");
  test.setTimeout(45000);
  const fixture = await mkdtemp(join(tmpdir(), "morphz-embedded-electron-"));
  const env: Record<string, string> = Object.fromEntries(
    Object.entries({
      ...process.env,
      MORPHZ_APP_EMBEDDED_FIXTURE: fixture,
      MORPHZ_APP_ENV_FILE: "",
    }).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
  delete env.ELECTRON_RUN_AS_NODE;
  let app: ElectronApplication | undefined;
  let page: Page | undefined;
  let rendererEvents: unknown;
  const snapshots: unknown[] = [];
  const diagnosticErrors: string[] = [];
  let stderr = "";
  let stdout = "";
  const recordState = async (stage: string) => {
    try {
      const native = await app!.evaluate(({ BrowserWindow }) => ({
        at: Date.now(),
        windows: BrowserWindow.getAllWindows().map((window) => ({
          id: window.id,
          url: window.webContents.getURL(),
          visible: window.isVisible(),
          focused: window.isFocused(),
        })),
      }));
      const renderer = await page!.evaluate(() => ({
        at: Date.now(),
        focused: document.hasFocus(),
        activeElement: document.activeElement?.outerHTML,
        capturing: document
          .querySelector(".capture-dialog")
          ?.getAttribute("data-capturing"),
        alerts: Array.from(
          document.querySelectorAll(".capture-dialog [role='alert']"),
          (element) => element.textContent,
        ),
      }));
      snapshots.push({ stage, native, renderer });
    } catch (error) {
      diagnosticErrors.push(`${stage}: ${String(error)}`);
    }
  };
  try {
    await promisify(execFile)(
      process.execPath,
      ["tests/fixtures/prepare-capture-center.mjs", fixture],
      { env, timeout: 10000, maxBuffer: 65536 },
    );
    app = await _electron.launch({
      args: ["tests/fixtures/capture-desktop-entry.cjs"],
      env,
    });
    app.process().stderr?.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-65536);
    });
    app.process().stdout?.on("data", (chunk) => {
      stdout = (stdout + chunk).slice(-65536);
    });
    await expect
      .poll(() => app!.windows().some((page) => page.url() === "morphz://app/"))
      .toBe(true);
    // Electron exposes the target URL before the production window is shown.
    await expect.poll(() => mainVisible(app!)).toBe(true);
    page = app.windows().find((page) => page.url() === "morphz://app/")!;
    // Observe native focus and the existing renderer error presentation only.
    // These observers do not wrap capture.select or intervene in a capture.
    await app.evaluate(({ app, BrowserWindow }) => {
      const events: unknown[] = [];
      (globalThis as any).__captureWindowDiagnostic = events;
      const observe = (window: InstanceType<typeof BrowserWindow>) => {
        const record = (type: string, detail?: unknown) => {
          events.push({
            at: Date.now(),
            type,
            id: window.id,
            url: window.isDestroyed() ? null : window.webContents.getURL(),
            visible: window.isDestroyed() ? null : window.isVisible(),
            focused: window.isDestroyed() ? null : window.isFocused(),
            detail,
          });
        };
        for (const type of ["focus", "blur", "show", "hide", "closed"])
          window.on(type as "focus", () => record(type));
        window.webContents.on("before-input-event", (_event, input) => {
          if (input.key === "Escape" || input.key === "Alt")
            record("key", input);
        });
        record("observed");
      };
      BrowserWindow.getAllWindows().forEach(observe);
      app.on("browser-window-created", (_event, window) => observe(window));
    });
    await page.evaluate(() => {
      const events: unknown[] = [];
      (window as any).__captureWindowDiagnostic = events;
      const record = (type: string, detail?: unknown) => {
        events.push({
          at: Date.now(),
          type,
          focused: document.hasFocus(),
          activeElement: document.activeElement?.outerHTML,
          detail,
        });
      };
      for (const type of ["focus", "blur", "focusin", "focusout"])
        window.addEventListener(type, () => record(type), { capture: true });
      for (const type of ["keydown", "keyup"])
        window.addEventListener(
          type,
          (event) => {
            const key = event as KeyboardEvent;
            if (key.key === "Escape" || key.key === "Alt")
              record(type, { key: key.key, alt: key.altKey });
          },
          { capture: true },
        );
      let previousAlerts = "";
      new MutationObserver(() => {
        const alerts = Array.from(
          document.querySelectorAll(".capture-dialog [role='alert']"),
          (element) => element.textContent,
        );
        const current = JSON.stringify(alerts);
        if (current !== previousAlerts) {
          previousAlerts = current;
          // CaptureDialog presents the actual capture.select rejection message.
          record("capture-select-alerts", alerts);
        }
      }).observe(document.body, {
        subtree: true,
        childList: true,
        characterData: true,
      });
      record("observed");
    });
    await focusMain(app);
    const input = await openInput(page);
    await input.fill("Electron 截图隔离回归：保留草稿");
    const add = page.getByRole("button", { name: "新建或添加", exact: true });
    await add.click();
    const trigger = page.getByRole("button", { name: "截图输入", exact: true });
    await clickCapture(app, trigger, true);
    const firstPicker = await picker(app);
    expect(await mainVisible(app)).toBe(false);
    // Auxiliary-window activation must not restore the main window into the shot.
    await app.evaluate(({ app }) => app.emit("activate"));
    expect(await mainVisible(app)).toBe(false);
    await selectRegion(firstPicker, diagnosticErrors);
    const dialog = page.getByRole("dialog", { name: "截图输入", exact: true });
    await expect(dialog.getByAltText("待确认的截图")).toBeVisible();
    expect(await mainVisible(app)).toBe(true);
    const reads = () =>
      app!.evaluate(() => (globalThis as any).__captureWindowFixture.reads);
    expect(await reads()).toEqual([{ visible: false }]);

    // Real Chromium zoom changes the CSS viewport, not just the screenshot size.
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()
        .find((window) => window.webContents.getURL() === "morphz://app/")!
        .webContents.setZoomFactor(2);
    });
    await expect
      .poll(() =>
        dialog.evaluate((el) => {
          const box = el.getBoundingClientRect();
          return (
            box.left >= 0 &&
            box.right <= innerWidth &&
            box.top >= 0 &&
            box.bottom <= innerHeight &&
            el.scrollWidth <= el.clientWidth
          );
        }),
      )
      .toBe(true);
    await expect(
      dialog.getByRole("button", { name: "添加到消息", exact: true }),
    ).toBeInViewport();
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()
        .find((window) => window.webContents.getURL() === "morphz://app/")!
        .webContents.setZoomFactor(1);
    });

    const retry = dialog.getByRole("button", { name: "重新划区", exact: true });
    await clickCapture(app, retry);
    const normalPicker = await picker(app);
    expect(await mainVisible(app)).toBe(true);
    await selectRegion(normalPicker, diagnosticErrors);
    await expect(dialog.getByAltText("待确认的截图")).toBeVisible();
    expect(await reads()).toEqual([{ visible: false }, { visible: true }]);

    await clickCapture(app, retry, true);
    const cancelledPicker = await picker(app);
    expect(await mainVisible(app)).toBe(false);
    await cancelledPicker.keyboard.press("Escape").catch((error) => {
      // Escape destroys the native picker on keydown, before Playwright sends keyup.
      diagnosticErrors.push(`picker Escape: ${String(error)}`);
      if (!cancelledPicker.isClosed()) throw error;
    });
    await recordState("after-picker-cancel");
    await expect(dialog.getByAltText("待确认的截图")).toBeVisible();
    expect(await mainVisible(app)).toBe(true);
    expect(await reads()).toHaveLength(2);
    await recordState("after-cancel-preview-restored");

    await app.evaluate(() => {
      (globalThis as any).__captureWindowFixture.fail = true;
    });
    await clickCapture(app, retry, true);
    await selectRegion(await picker(app), diagnosticErrors);
    await expect(dialog.getByRole("alert")).toContainText("截图未成功");
    expect(await mainVisible(app)).toBe(true);
    await expect(dialog.getByAltText("待确认的截图")).toBeVisible();
    await dialog.getByRole("button", { name: "关闭截图输入" }).click();
    await expect(input).toHaveValue("Electron 截图隔离回归：保留草稿");
    await expect(add).toBeFocused();

    await add.click();
    await clickCapture(app, trigger, true);
    await picker(app);
    await recordState("before-intentional-main-close");
    rendererEvents = await page
      .evaluate(() => (window as any).__captureWindowDiagnostic)
      .catch((error) => ({ error: String(error) }));
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()
        .find((window) => window.webContents.getURL() === "morphz://app/")!
        .close();
    });
    await expect.poll(() => app!.windows().length).toBe(0);
  } finally {
    // Retain startup evidence even when no main renderer was ever observed.
    await testInfo.attach("capture-startup-process", {
      body: Buffer.from(
        JSON.stringify(
          {
            softwareRendering: env.MORPHZ_TEST_SOFTWARE_RENDERING === "1",
            stderr,
            stdout,
            startupFailure: await readFile(
              join(fixture, "profile", "desktop-startup-failure.json"),
              "utf8",
            ).catch(() => null),
          },
          null,
          2,
        ),
      ),
      contentType: "application/json",
    });
    if (app && page) {
      if (!page.isClosed()) await recordState("before-fixture-cleanup");
      const nativeEvents = await app
        .evaluate(() => (globalThis as any).__captureWindowDiagnostic)
        .catch((error) => ({ error: String(error) }));
      if (!page.isClosed()) {
        rendererEvents = await page
          .evaluate(() => (window as any).__captureWindowDiagnostic)
          .catch((error) => ({ error: String(error) }));
      }
      await testInfo.attach("capture-window-focus-diagnostic", {
        body: Buffer.from(
          JSON.stringify(
            { snapshots, nativeEvents, rendererEvents, diagnosticErrors },
            null,
            2,
          ),
        ),
        contentType: "application/json",
      });
    }
    await app?.close();
    await rm(fixture, { recursive: true, force: true });
  }
});
