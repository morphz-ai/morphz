import { expect, type Locator, type Page } from "@playwright/test";

const mainNavigation = (page: Page) =>
  page.getByRole("navigation", { name: "主导航", exact: true });
const mobileNavigationToggle = (page: Page) =>
  page.getByRole("button", { name: "打开导航菜单", exact: true });

async function waitForWorkspaceNavigation(page: Page) {
  await expect(
    mainNavigation(page)
      .or(mobileNavigationToggle(page))
      .filter({ visible: true })
      .first(),
  ).toBeVisible({ timeout: 20_000 });
}

/** Open the real narrow-screen drawer; wide navigation stays in place. */
export async function openWorkspaceNavigation(page: Page) {
  await waitForWorkspaceNavigation(page);
  const toggle = mobileNavigationToggle(page);
  const navigation = mainNavigation(page);
  if (await toggle.isVisible()) await toggle.click();
  await expect(navigation).toBeVisible();
  return navigation;
}

export async function openWorkspaceDesk(page: Page) {
  const exitImmersive = page.getByRole("button", {
    name: "返回工作空间",
    exact: true,
  });
  if (await exitImmersive.isVisible()) await exitImmersive.click();
  const returnDialogue = page.getByRole("button", {
    name: "返回对话",
    exact: true,
  });
  const browserClose = page.getByRole("button", {
    name: "关闭浏览器",
    exact: true,
  });
  if (
    (await browserClose.isVisible()) &&
    (await returnDialogue.isVisible())
  ) {
    await returnDialogue.click();
  }

  const titleLocator = page.locator(".topbar .toolbar-title");
  const toolbarTitle =
    (await titleLocator.count()) > 0
      ? (await titleLocator.first().textContent())?.trim() ?? null
      : null;
  if (toolbarTitle !== "对话" && toolbarTitle !== "应用管理") {
    if (await returnDialogue.isVisible()) {
      await returnDialogue.click();
    } else {
      await navigateWorkspace(page, "对话");
    }
  }
  await openInput(page);

  const expandDock = page.getByRole("button", {
    name: "展开应用 Dock",
    exact: true,
  });
  const allApps = page.getByRole("button", { name: "全部应用", exact: true });
  if (!(await allApps.isVisible()) && (await expandDock.isVisible())) {
    await expandDock.click();
  }
  await expect(allApps).toBeVisible();
  await allApps.click();
  const manage = page.getByRole("button", {
    name: "管理应用",
    exact: true,
  });
  await expect(manage).toBeVisible();
  await manage.click();
  await expect(page.locator("dialog[open]")).toHaveCount(0);
}

/** Open the retired legacy built-in Reader (`morphz.reader@1.0.0`) via real Platform
 * commands without re-exposing it in user-facing app launchers. */
export async function openLegacyReader(page: Page) {
  await page.evaluate(async () => {
    type AnyRecord = Record<string, unknown>;
    const bridge = (
      window as unknown as {
        morphzDesktop?: {
          application?: {
            invoke(req: AnyRecord): Promise<
              | { ok: true; value: AnyRecord }
              | { ok: false; error: { message: string } }
            >;
          };
        };
      }
    ).morphzDesktop?.application;
    const call = async (
      method: string,
      path: string,
      opts?: { post?: boolean; params?: AnyRecord; csrfToken?: string },
    ): Promise<AnyRecord> => {
      if (bridge) {
        const res = await bridge.invoke({
          id: crypto.randomUUID(),
          method,
          ...(opts?.csrfToken ? { identityGeneration: opts.csrfToken } : {}),
          ...(opts?.params !== undefined ? { params: opts.params } : {}),
        });
        if (!res.ok) throw new Error(res.error.message);
        return res.value;
      }
      const res = await fetch(path, {
        method: opts?.post ? "POST" : "GET",
        credentials: "same-origin",
        headers: {
          ...(opts?.post ? { "Content-Type": "application/json" } : {}),
          ...(opts?.csrfToken ? { "X-Morphz-Token": opts.csrfToken } : {}),
        },
        ...(opts?.post && opts.params !== undefined
          ? { body: JSON.stringify(opts.params) }
          : {}),
      });
      if (!res.ok) throw new Error(`${method} failed: HTTP ${res.status}`);
      return (await res.json()) as AnyRecord;
    };
    const boot = await call("platform.bootstrap", "/api/platform/bootstrap");
    const csrfToken = String(boot.csrfToken ?? "");
    const spacesResult = await call(
      "spaces.ensure",
      "/api/platform/spaces/ensure",
      { post: true, csrfToken },
    );
    const deskId = String(
      spacesResult.deskId ??
        (spacesResult.desk as AnyRecord | undefined)?.id ??
        (
          (spacesResult.spaces as AnyRecord[] | undefined)?.find(
            (s) => s.kind === "desk",
          )?.id ?? ""
        ),
    );
    if (!deskId) throw new Error("Unable to resolve personal desk workspace ID");
    const instance = await call(
      "app-views.launch",
      "/api/platform/app-views/launch",
      {
        post: true,
        csrfToken,
        params: {
          commandId: crypto.randomUUID(),
          projectId: deskId,
          appId: "morphz.reader",
          packageVersion: "1.0.0",
          state: {},
        },
      },
    );
    const instanceId = String(instance.id ?? "");
    if (!instanceId) throw new Error("app-views.launch returned no id");
    const prefKey =
      Object.keys(localStorage).find((k) => k.endsWith(":preferences")) ??
      `morphz:${String(boot.centerId)}:${String(boot.principalId)}:preferences`;
    let existing: AnyRecord = {};
    try {
      const raw = localStorage.getItem(prefKey);
      if (raw) existing = JSON.parse(raw) as AnyRecord;
    } catch {
      existing = {};
    }
    const apps =
      existing.applications && typeof existing.applications === "object"
        ? (existing.applications as AnyRecord)
        : {};
    localStorage.setItem(
      prefKey,
      JSON.stringify({
        ...existing,
        view: "desk",
        projectId: deskId,
        projectOpen: false,
        artifactId: null,
        artifactRevision: null,
        scriptLocation: null,
        cognitiveLocation: null,
        readerMode: true,
        applications: { ...apps, [deskId]: instanceId },
      }),
    );
  });
  await page.reload({ waitUntil: "domcontentloaded" });
  const library = page.getByRole("region", { name: "阅读书库", exact: true });
  const back = page.getByRole("button", { name: "全部读物", exact: true });
  const readerRoot = page.locator(".reading-app:visible");
  await expect(library.or(back).or(readerRoot).first()).toBeVisible({
    timeout: 20_000,
  });
}

/** A previous book can be restored instead of the catalog, even in a new tab. */
export async function openLegacyReaderLibrary(page: Page) {
  await openLegacyReader(page);
  const library = page.getByRole("region", { name: "阅读书库" });
  const back = page.getByRole("button", { name: "全部读物", exact: true });
  await expect(library.or(back)).toBeVisible();
  if (await back.isVisible()) await back.click();
  await expect(library).toBeVisible();
}

/** Enable experimental built-in apps (Labs) via Settings -> 高级 -> 实验室. */
export async function enableExperimentalApps(page: Page) {
  await waitForWorkspaceNavigation(page);
  const sidebar = page.locator(".sidebar");
  let openedMobileNav = false;
  if (!(await sidebar.isVisible())) {
    const mobileMenu = mobileNavigationToggle(page);
    if (await mobileMenu.isVisible()) {
      await mobileMenu.click();
      await expect(sidebar).toBeVisible();
      openedMobileNav = true;
    }
  }
  await page
    .getByRole("button", { name: "用户菜单", exact: true })
    .filter({ visible: true })
    .click();
  await page
    .getByRole("group", { name: "用户菜单", exact: true })
    .getByRole("button", { name: "设置", exact: true })
    .click();
  const settingsDialog = page.getByRole("dialog", { name: "设置", exact: true });
  await expect(settingsDialog).toBeVisible();
  await settingsDialog.getByRole("button", { name: "高级", exact: true }).click();
  const toggle = settingsDialog.getByRole("switch", {
    name: "显示实验性应用",
    exact: true,
  });
  await expect(toggle).toBeVisible();
  if (!(await toggle.isChecked())) {
    await toggle.click();
  }
  await expect(toggle).toBeChecked();
  await settingsDialog.getByRole("button", { name: "关闭设置" }).click();
  await expect(settingsDialog).toHaveCount(0);
  if (openedMobileNav) {
    const closeNav = page.getByRole("button", {
      name: "关闭导航菜单",
      exact: true,
    });
    if (await closeNav.isVisible()) await closeNav.click();
    else await page.keyboard.press("Escape");
  }
}

/** Hover a sidebar project heading so hover-revealed actions become clickable. */
export async function hoverProjectHeading(group: Locator) {
  const heading = group.locator(".sidebar-project-heading").first();
  if ((await heading.count()) > 0) await heading.hover();
  else await group.hover();
}

export async function openAppShortcutMenuItem(
  page: Page,
  target: Locator,
  itemName: string,
) {
  await target.click({ button: "right" });
  const menu = page.locator('[data-app-shortcut-menu="true"]');
  await expect(menu).toBeVisible();
  await menu.getByRole("menuitem", { name: itemName, exact: true }).click();
}

export async function navigateWorkspace(page: Page, name: string | RegExp) {
  if (
    name === "工作台" ||
    name === "应用管理" ||
    (name instanceof RegExp && (name.test("工作台") || name.test("应用管理")))
  ) {
    await openWorkspaceDesk(page);
    return;
  }
  const navigation = await openWorkspaceNavigation(page);
  await navigation
    .getByRole("button", { name, exact: typeof name === "string" })
    .click();
}

/** Measure the requested palette after finite transitions, not its midpoint. */
export async function settleTransitions(page: Page) {
  // Do not wait on persistent execution/progress animations.
  await page.evaluate(async () => {
    await new Promise<void>((done) =>
      requestAnimationFrame(() => requestAnimationFrame(() => done())),
    );
    await Promise.all(
      document
        .getAnimations()
        .filter((animation) => animation instanceof CSSTransition)
        .map((animation) => animation.finished.catch(() => undefined)),
    );
  });
}

/** The shell toggle controls visibility; the subject tab chooses activity. */
export async function openExecutionPanel(page: Page) {
  const panel = page.getByRole("complementary", {
    name: "Morphz 信息",
    exact: true,
  });
  // The passive startup skeleton is not the interactive inspector. Decide
  // only after the real navigation has mounted; otherwise it hides a click.
  await waitForWorkspaceNavigation(page);
  if (!(await panel.isVisible()))
    await page.getByRole("button", { name: "显示右侧栏", exact: true }).click();
  await panel.getByRole("tab", { name: "活动", exact: true }).click();
}

/** The document load event can precede the asynchronous workspace mount.
 * This panel is absent in the startup skeleton, even with hidden navigation. */
export async function waitForWorkspaceMount(page: Page) {
  await expect(page.locator(".primary-panel[data-interaction]")).toBeAttached({
    timeout: 20_000,
  });
}

/** Feature assertions after refresh should start with the workspace, not the splash. */
export async function reloadWorkspace(page: Page) {
  await page.reload();
  await waitForWorkspaceMount(page);
}

/** Returning to work does not force its unpinned composer open. */
export async function openInput(page: Page) {
  await waitForWorkspaceMount(page);
  const input = page.getByLabel("AI 输入内容");
  const reopen = page.locator(".composer-reopen");
  await expect(input.or(reopen)).toBeVisible();
  // A preceding outside click may still be completing the next-frame collapse.
  // Re-resolve both states instead of waiting forever on a textarea that unmounted.
  await expect(async () => {
    if (await reopen.isVisible()) await reopen.click({ timeout: 1000 });
    await input.focus({ timeout: 1000 });
    await expect(input).toBeFocused({ timeout: 1000 });
  }).toPass({ timeout: 5000 });
  // Focus/layout can resolve before an out-of-process application iframe has
  // presented its resized hit-test surface. Wait for the visible frame, not
  // an arbitrary timeout, before the next real mouse action.
  await page.evaluate(
    () =>
      new Promise<void>((done) => {
        requestAnimationFrame(() => requestAnimationFrame(() => done()));
      }),
  );
  return input;
}

/** Use the same panel action, directly or in its narrow-width overflow menu. */
export async function composerAction(page: Page, name: string) {
  const panel = page.locator(".exchange-panel");
  if (
    [
      "固定输入框",
      "取消固定输入框",
      "展开完整记录",
      "返回工作内容",
    ].includes(name)
  )
    // ResizeObserver can replace More with direct buttons after a viewport
    // change. Wait only for that layout decision before choosing a branch;
    // never retry an already clicked toggle, reopen input, or accept hiding.
    await expect
      .poll(
        () =>
          panel.evaluate((root) => {
            const controls = root.querySelector<HTMLElement>(
              ".exchange-view-tools",
            );
            if (
              !root.hasAttribute("data-open") ||
              !controls ||
              !controls.getClientRects().length
            )
              throw new Error(
                "Exchange controls unexpectedly hidden or missing",
              );
            return (
              controls.hasAttribute("data-compact") === root.clientWidth <= 620
            );
          }),
        {
          timeout: 5000,
          message: "Exchange controls must match the actual panel breakpoint",
        },
      )
      .toBe(true);
  const direct = panel.getByRole("button", { name, exact: true });
  if (await direct.isVisible()) {
    await direct.click();
    return;
  }
  const more = panel.getByRole("button", {
    name: "更多交流选项",
    exact: true,
  });
  if (!(await more.isVisible())) {
    // A missing or incorrectly named wide control remains a real failure.
    await direct.click();
    return;
  }
  if ((await more.getAttribute("aria-expanded")) !== "true") await more.click();
  const menu = panel.getByRole("group", { name: "交流选项", exact: true });
  await expect(menu).toBeVisible();
  await menu.getByRole("button", { name, exact: true }).click();
}

/** Focus restores writing only; reading requires its explicit panel action. */
export async function openExchangeReading(page: Page) {
  await openInput(page);
  const reading = page.locator(".exchange-panel > .conversation");
  if (!(await reading.isVisible())) await composerAction(page, "查看交流记录");
  await expect(reading).toBeVisible();
  return reading;
}

/** Files and screenshots share the explicit + input menu, not the app Dock. */
export async function openComposerMedia(page: Page) {
  const trigger = page.getByRole("button", {
    name: "新建或添加",
    exact: true,
  });
  await expect(trigger).toBeVisible();
  if ((await trigger.getAttribute("aria-expanded")) !== "true")
    await trigger.click();
  const menu = page.getByRole("group", { name: "新建与添加", exact: true });
  await expect(menu).toBeVisible();
  return menu;
}

/** Next-input model and persistent Session permissions share a menu; no send. */
export async function openComposerSettings(page: Page) {
  const trigger = page.getByRole("button", { name: "执行设置", exact: true });
  await expect(trigger).toBeVisible();
  if ((await trigger.getAttribute("aria-expanded")) !== "true")
    await trigger.click();
  const menu = page.getByRole("group", {
    name: "执行设置",
    exact: true,
  });
  await expect(menu).toBeVisible();
  return menu;
}
