import { expect, test } from "@playwright/test";

// Even a failing loading assertion must not leave an immersive app selected
// in the shared isolated center for the next spec.
test.afterEach(async ({ page }) => {
  const home = page.getByRole("button", { name: "浏览器主页", exact: true });
  if ((await home.isVisible()) && (await home.isEnabled())) {
    await home.click();
    await expect(page.getByText("输入网址，开始浏览")).toBeVisible();
  }
  const exit = page.getByRole("button", { name: "返回工作空间", exact: true });
  if (await exit.isVisible()) {
    await exit.click();
    await expect(exit).toHaveCount(0);
  }
  const close = page.getByRole("button", {
    name: "关闭应用 浏览器",
    exact: true,
  });
  if (await close.isVisible()) {
    await close.click();
    await expect(close).toHaveCount(0);
  }
});

test("慢网页加载有就地反馈，结束或失败后停止，不遮住网页或输入", async ({
  page,
}) => {
  await page.addInitScript(() => {
    let current: any = null;
    let sequence = 0;
    const listeners = new Set<(frame: any) => void>();
    (window as any).__finishPage = (error = "") => {
      current = { ...current, loading: false, error };
      for (const listener of listeners)
        listener({
          generation: 1,
          sequence: ++sequence,
          pageId: current.pageId,
          value: current,
        });
    };
    (window as any).morphzDesktop = {
      browser: {
        open: async (target: any) =>
          (current = {
            ...target,
            pageId: "loading-test",
            epoch: "1",
            artifactId: null,
            surface: { partition: "fixture", src: target.url },
            loading: true,
            title: "",
            error: "",
            pending: null,
            granted: false,
            visible: true,
          }),
        state: async () => current,
        onState: (listener: (frame: any) => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        control: async () =>
          (current = { ...current, loading: true, error: "" }),
        visibility: async () => {},
        close: async () => {
          current = null;
        },
      },
    };
  });
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "工作台", exact: true })
    .click();
  await page.getByRole("button", { name: "应用启动台", exact: true }).click();
  await page.getByRole("button", { name: "浏览器 1.0.0", exact: true }).click();
  const address = page.getByRole("textbox", { name: "网站地址" });
  await address.fill("https://loading.invalid/");
  await address.press("Enter");
  const waiting = page.getByRole("status", {
    name: "正在加载网页",
    exact: true,
  });
  await expect(waiting).toBeVisible();
  const bounds = await page.locator(".browser-slot").boundingBox();
  await page.evaluate(() => (window as any).__finishPage());
  await expect(waiting).toHaveCount(0);
  expect(await page.locator(".browser-slot").boundingBox()).toEqual(bounds);
  await page.getByRole("button", { name: "重新载入网页", exact: true }).click();
  await expect(waiting).toBeVisible();
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(waiting.locator("svg")).toHaveCSS("animation-name", "none");
  await page.evaluate(() =>
    (window as any).__finishPage("网页未能载入，请检查地址或重新载入。"),
  );
  await expect(waiting).toHaveCount(0);
  await expect(page.getByRole("alert")).toContainText("网页未能载入");
  await expect(
    page.getByRole("button", { name: "重新载入网页", exact: true }),
  ).toBeEnabled();
  await expect(
    page.getByRole("button", { name: "允许 Agent 协助", exact: true }),
  ).toBeVisible();
});

test("地址栏提交时不丢焦点、不覆盖新输入，并响应宿主快捷方式动作", async ({
  page,
}) => {
  await page.addInitScript(() => {
    let current: any = null;
    let sequence = 0;
    const listeners = new Set<(frame: any) => void>();
    const shortcutListeners = new Set<(payload: any) => void>();
    let resolveDeferredNavigate: ((value: any) => void) | null = null;
    (window as any).__navDefer = false;
    (window as any).__controls = [] as string[];
    (window as any).__resolveDeferredNavigate = () => {
      const resolve = resolveDeferredNavigate;
      resolveDeferredNavigate = null;
      if (resolve) resolve(current);
    };
    (window as any).__emitState = (url: string) => {
      current = { ...current, url, loading: false };
      for (const listener of listeners)
        listener({
          generation: 1,
          sequence: ++sequence,
          pageId: current.pageId,
          value: current,
        });
    };
    (window as any).__emitShortcut = (payload: any) => {
      for (const listener of shortcutListeners) listener(payload);
    };
    (window as any).morphzDesktop = {
      browser: {
        open: async (target: any) =>
          (current = {
            ...target,
            pageId: "loading-test",
            epoch: "1",
            artifactId: null,
            surface: { partition: "fixture", src: target.url },
            loading: false,
            title: "",
            error: "",
            pending: null,
            granted: false,
            visible: true,
          }),
        navigate: async (_pageId: string, url: string) => {
          current = { ...current, url, loading: false, error: "" };
          if ((window as any).__navDefer) {
            return await new Promise((resolve) => {
              resolveDeferredNavigate = resolve;
            });
          }
          return current;
        },
        state: async () => current,
        onState: (listener: (frame: any) => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        onShortcut: (listener: (payload: any) => void) => {
          shortcutListeners.add(listener);
          return () => shortcutListeners.delete(listener);
        },
        control: async (_pageId: string, action: string) => {
          (window as any).__controls.push(action);
          return (current = { ...current, loading: false, error: "" });
        },
        visibility: async () => {},
        close: async () => {
          current = null;
        },
      },
    };
  });
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "工作台", exact: true })
    .click();
  await page.getByRole("button", { name: "应用启动台", exact: true }).click();
  await page.getByRole("button", { name: "浏览器 1.0.0", exact: true }).click();
  const address = page.getByRole("textbox", { name: "网站地址" });
  await address.fill("https://first.invalid/");
  await address.press("Enter");
  await expect(address).toHaveValue("https://first.invalid/");
  await expect(address).toBeFocused();

  // When a page redirects while address bar still holds focus (without new user edits),
  // address bar updates to the redirected URL while preserving focus.
  await page.evaluate(() => {
    (window as any).__emitState("https://redirected.invalid/landed");
  });
  await expect(address).toHaveValue("https://redirected.invalid/landed");
  await expect(address).toBeFocused();

  await page.evaluate(() => {
    (window as any).__navDefer = true;
  });
  await address.fill("https://a.invalid/");
  await address.press("Enter");
  await address.fill("https://b.invalid/");
  await expect(address).toBeFocused();
  await page.evaluate(() => {
    (window as any).__resolveDeferredNavigate();
  });
  await expect(address).toHaveValue("https://b.invalid/");
  await expect(address).toBeFocused();

  await page.evaluate(() => {
    (window as any).__emitState("https://a.invalid/");
  });
  await expect(address).toHaveValue("https://b.invalid/");
  await expect(address).toBeFocused();

  await address.evaluate((el) => (el as HTMLInputElement).blur());
  await expect(address).not.toBeFocused();
  await page.evaluate(() => {
    (window as any).__emitShortcut({
      action: "focus-address",
      pageId: "loading-test",
    });
  });
  await expect(address).toBeFocused();
  expect(
    await address.evaluate(
      (el) =>
        el instanceof HTMLInputElement &&
        el.selectionStart === 0 &&
        el.selectionEnd === el.value.length &&
        el.value === "https://b.invalid/",
    ),
  ).toBe(true);

  await page.evaluate(() => {
    (window as any).__emitShortcut({
      action: "reload",
      pageId: "other-page",
    });
    (window as any).__emitShortcut({
      action: "reload",
      pageId: "loading-test",
    });
  });
  await expect
    .poll(() => page.evaluate(() => (window as any).__controls))
    .toEqual(["reload"]);
});

test("浏览器支持回到起始页、失焦后跟随真实跳转、localhost 自动补全 http 以及错误后重新打开", async ({
  page,
}) => {
  await page.addInitScript(() => {
    let current: any = null;
    let sequence = 0;
    const listeners = new Set<(frame: any) => void>();
    (window as any).__opened = [] as string[];
    (window as any).__closed = [] as string[];
    (window as any).__emitPage = (patch: Record<string, unknown>) => {
      current = { ...current, ...patch };
      for (const listener of listeners)
        listener({
          generation: 1,
          sequence: ++sequence,
          pageId: current.pageId,
          value: current,
        });
    };
    (window as any).morphzDesktop = {
      browser: {
        open: async (target: any) => {
          (window as any).__opened.push(target.url);
          current = {
            ...target,
            pageId: `page-${(window as any).__opened.length}`,
            epoch: "1",
            artifactId: null,
            surface: { partition: "fixture", src: target.url },
            loading: false,
            title: "Test",
            error: "",
            pending: null,
            granted: false,
            visible: true,
          };
          return current;
        },
        navigate: async (_pageId: string, url: string) => {
          current = { ...current, url, loading: false, error: "" };
          return current;
        },
        state: async () => current,
        onState: (listener: (frame: any) => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        control: async () => current,
        visibility: async () => {},
        close: async (pageId: string) => {
          (window as any).__closed.push(pageId);
          current = null;
        },
      },
    };
  });
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "工作台", exact: true })
    .click();
  await page.getByRole("button", { name: "应用启动台", exact: true }).click();
  await page.getByRole("button", { name: "浏览器 1.0.0", exact: true }).click();
  const address = page.getByRole("textbox", { name: "网站地址" });
  await expect(address).toBeVisible();
  const homeButton = page.getByRole("button", {
    name: "浏览器主页",
    exact: true,
  });
  await expect
    .poll(
      async () =>
        (await page.getByText("输入网址，开始浏览").isVisible()) ||
        (await homeButton.isEnabled()),
    )
    .toBe(true);
  if (await homeButton.isEnabled()) {
    await homeButton.click();
  }
  await expect(page.getByText("输入网址，开始浏览")).toBeVisible();
  await page.evaluate(() => {
    (window as any).__opened = [];
    (window as any).__closed = [];
  });

  // localhost automatically expands to http://
  await address.fill("localhost:3000/app");
  await address.press("Enter");
  await expect
    .poll(() => page.evaluate(() => (window as any).__opened))
    .toEqual(["http://localhost:3000/app"]);
  await expect(address).toHaveValue("http://localhost:3000/app");

  // Type a partial URL then blur, then page navigates -> address bar must resync.
  await address.fill("partial-draft");
  await address.evaluate((el) => (el as HTMLInputElement).blur());
  await page.evaluate(() => {
    (window as any).__emitPage({ url: "https://navigated.invalid/docs" });
  });
  await expect(address).toHaveValue("https://navigated.invalid/docs");

  // Crash error shows Reopen and Home buttons.
  await page.evaluate(() => {
    (window as any).__emitPage({ error: "网页视图已退出，请重新打开网站。" });
  });
  const reopen = page.getByRole("button", { name: "重新打开", exact: true });
  await expect(reopen).toBeVisible();
  await reopen.click();
  await expect
    .poll(() => page.evaluate(() => (window as any).__opened.length))
    .toBe(2);

  // Clicking 浏览器主页 returns to start page and clears URL.
  await page.getByRole("button", { name: "浏览器主页", exact: true }).click();
  await expect(page.getByText("输入网址，开始浏览")).toBeVisible();
  await expect(address).toHaveValue("");
  await expect
    .poll(() => page.evaluate(() => (window as any).__closed.length))
    .toBe(2);
});
