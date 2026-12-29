import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSettings } from "./settings-helpers.js";
import { test, expect, type Page } from "@playwright/test";
import { openInput } from "./interaction-helpers.js";
import { assertDialogControlMetrics } from "./dialog-control-helpers.js";
import type { ModelSettingsSnapshot } from "../packages/core/src/model-settings.js";

test.afterEach(async ({ page }) => {
  // Platform polling may still be resolving the overridden capability at
  // teardown. Finish handlers before Playwright disposes their response body.
  await page.unrouteAll({ behavior: "wait" });
});

async function prepare(page: Page) {
  await page.route("**/api/platform/bootstrap", async (route) => {
    const { "if-none-match": _etag, ...headers } = route.request().headers();
    const response = await route.fetch({ headers });
    const boot = await response.json();
    await route.fulfill({
      response,
      json: {
        ...boot,
        capabilities: { ...boot.capabilities, modelSettings: true },
      },
    });
  });
  const state: ModelSettingsSnapshot = {
    responseAnnotations: "on",
    catalog: {
      current: "first",
      options: [
        { id: "first", label: "First model" },
        { id: "second", label: "Second model" },
      ],
    },
    accounts: [
      {
        id: "account",
        label: "已有账号",
        kind: "api",
        state: "configured",
        version: "v1",
        models: [
          { id: "first", enabled: true },
          { id: "second", enabled: false },
        ],
      },
    ],
    services: [
      { id: "codex", label: "ChatGPT / Codex", experimental: false },
      { id: "kimi", label: "Kimi", experimental: false },
      { id: "claude", label: "Claude", experimental: false },
      { id: "antigravity", label: "Google Antigravity", experimental: false },
      { id: "grok", label: "Grok", experimental: true },
    ],
    servicesUnavailable: false,
  };
  await page.addInitScript(() => {
    (window as any).__opened = [];
    window.open = ((...args: unknown[]) => {
      (window as any).__opened.push(args);
      return null;
    }) as typeof window.open;
  });
  await page.route("**/api/connection/check", (r) =>
    r.fulfill({
      json: {
        state: "connected",
        modelState: "configured",
        model: "first",
        message: "",
        checkedAt: null,
        configurable: true,
        modelSettingsAvailable: true,
      },
    }),
  );
  await page.route("**/api/model-settings/read", (r) =>
    r.fulfill({ json: state }),
  );
  await page.route("**/api/models", (r) => r.fulfill({ json: state.catalog }));
  return state;
}
async function open(page: Page) {
  await page.goto("/");
  await openSettings(page, "模型");
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  await expect(
    dialog.getByRole("button", { name: "添加账号", exact: true }),
  ).toBeEnabled();
  return dialog;
}

test("账号操作使用有名称的等大图标，窄窗和亮暗保留整行，取消删除不提交并恢复焦点", async ({
  page,
}, info) => {
  const state = await prepare(page);
  state.accounts.push({
    id: "oauth-account",
    label: "已连接的订阅账号与较长中文名称用于完整列表排版验收",
    kind: "oauth",
    state: "ready",
    version: "oauth-v1",
    models: [{ id: "second", enabled: true }],
  });
  const writes: unknown[] = [];
  await page.route("**/api/model-settings/update", (route) => {
    writes.push(route.request().postDataJSON());
    return route.fulfill({ status: 500, json: { message: "不应提交" } });
  });
  const dialog = await open(page);
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await dialog.locator(".model-account-list").scrollIntoViewIfNeeded();
      const buttons = dialog.locator(".model-account-actions button");
      await expect(buttons).toHaveCount(5);
      for (const button of await buttons.all())
        await expect(button).toBeInViewport();
      const metrics = await buttons.evaluateAll((elements) =>
        elements.map((element) => {
          const rect = element.getBoundingClientRect();
          return {
            text: element.textContent?.trim(),
            name: element.getAttribute("aria-label"),
            title: element.getAttribute("title"),
            width: rect.width,
            height: rect.height,
            svg: element.querySelectorAll("svg").length,
          };
        }),
      );
      for (const metric of metrics) {
        expect(metric.text).toBe("");
        expect(metric.name).toBeTruthy();
        expect(metric.title).toBe(metric.name);
        expect(metric.svg).toBe(1);
        expect(metric.width).toBe(metrics[0]!.width);
        expect(metric.height).toBe(metrics[0]!.height);
        expect(metric.width).toBeGreaterThanOrEqual(24);
      }
      expect(
        await dialog
          .locator(".model-account-list")
          .evaluate(
            (element) => element.scrollWidth <= element.clientWidth + 1,
          ),
      ).toBe(true);
      expect(
        await dialog.evaluate(
          (element) => element.scrollWidth <= element.clientWidth + 1,
        ),
      ).toBe(true);
      await page.screenshot({
        path: info.outputPath(`account-icons-${scheme}-${width}.png`),
        animations: "disabled",
      });
    }
  }
  const trigger = dialog.getByRole("button", {
    name: "删除账号：已有账号",
    exact: true,
  });
  await trigger.click();
  await expect(
    dialog.getByRole("region", { name: "确认删除账号" }),
  ).toContainText("已有账号");
  await expect(dialog).toContainText("不会注销服务商账号");
  const cancel = dialog.getByRole("button", { name: "取消", exact: true });
  await expect(cancel).toBeFocused();
  expect(writes).toEqual([]);
  await page.screenshot({
    path: info.outputPath("account-delete-confirmation-narrow-dark.png"),
    animations: "disabled",
  });
  await cancel.click();
  await expect(trigger).toBeFocused();
  await trigger.press("Enter");
  await expect(cancel).toBeFocused();
  await dialog
    .getByRole("button", { name: "返回模型设置", exact: true })
    .click();
  await expect(trigger).toBeFocused();
  await trigger.press("Enter");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  expect(writes).toEqual([]);
});

test("账号删除失败不假成功，处理中禁止重复与离开，API和订阅删除后刷新列表并保留其他账号", async ({
  page,
}, info) => {
  const state = await prepare(page);
  state.accounts.push(
    {
      id: "oauth",
      label: "订阅账号",
      kind: "oauth",
      state: "ready",
      version: "o1",
      models: [],
    },
    {
      id: "retained",
      label: "保留账号",
      kind: "api",
      state: "ready",
      version: "r1",
      models: [{ id: "second", enabled: true }],
    },
  );
  const writes: any[] = [];
  let reject = true;
  let release = () => {};
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/model-settings/update", async (route) => {
    const action = route.request().postDataJSON();
    writes.push(action);
    expect(action.action).toBe("account-delete");
    if (reject)
      return route.fulfill({
        status: 409,
        json: {
          message: "无法删除此账号：仍被其他智能体共用，请刷新设置后检查。",
        },
      });
    await pending;
    state.accounts = state.accounts.filter(
      (account) => account.id !== action.accountId,
    );
    state.catalog = {
      current: "second",
      options: [{ id: "second", label: "Second model" }],
    };
    return route.fulfill({
      json: { kind: "removed", accountId: action.accountId },
    });
  });
  const dialog = await open(page);
  await dialog.getByLabel("默认模型", { exact: true }).selectOption("second");
  await dialog
    .getByRole("button", { name: "删除账号：已有账号", exact: true })
    .click();
  await dialog.getByRole("button", { name: "删除账号", exact: true }).click();
  await expect(dialog.getByRole("alert")).toContainText("仍被其他智能体共用");
  await expect(
    dialog.getByRole("region", { name: "确认删除账号" }),
  ).toContainText("已有账号");
  await expect(dialog.getByRole("status")).toHaveCount(0);
  expect(state.accounts).toHaveLength(3);
  await page.screenshot({
    path: info.outputPath("account-delete-rejected.png"),
    animations: "disabled",
  });
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  await expect(dialog.getByLabel("默认模型", { exact: true })).toHaveValue(
    "second",
  );
  reject = false;
  await dialog
    .getByRole("button", { name: "删除账号：已有账号", exact: true })
    .click();
  await dialog.getByRole("button", { name: "删除账号", exact: true }).click();
  await expect(
    dialog.getByRole("button", { name: "正在删除…", exact: true }),
  ).toBeDisabled();
  await expect(
    dialog.getByRole("button", { name: "取消", exact: true }),
  ).toBeDisabled();
  await expect(
    dialog.getByRole("button", { name: "关闭设置", exact: true }),
  ).toBeDisabled();
  await expect(
    dialog
      .getByRole("navigation", { name: "设置分类" })
      .getByRole("button", { name: "外观", exact: true }),
  ).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeVisible();
  expect(writes).toHaveLength(2);
  release();
  await expect(dialog.getByRole("status")).toHaveText("账号已从此应用删除。");
  await expect(
    dialog.getByRole("button", { name: "删除账号：已有账号", exact: true }),
  ).toHaveCount(0);
  await expect(
    dialog.getByRole("button", { name: "刷新模型设置", exact: true }),
  ).toBeFocused();
  await expect(dialog.getByLabel("默认模型", { exact: true })).toHaveValue(
    "second",
  );
  await dialog
    .getByRole("button", { name: "删除账号：订阅账号", exact: true })
    .click();
  await dialog.getByRole("button", { name: "删除账号", exact: true }).click();
  await expect(
    dialog.getByRole("button", { name: "删除账号：订阅账号", exact: true }),
  ).toHaveCount(0);
  await expect(
    dialog.getByRole("button", { name: "编辑连接：保留账号", exact: true }),
  ).toBeEnabled();
  await dialog
    .getByRole("button", { name: "刷新模型设置", exact: true })
    .click();
  await expect(
    dialog.getByRole("button", { name: "编辑连接：保留账号", exact: true }),
  ).toBeEnabled();
  expect(writes).toEqual([
    { action: "account-delete", accountId: "account", expectedVersion: "v1" },
    { action: "account-delete", accountId: "account", expectedVersion: "v1" },
    { action: "account-delete", accountId: "oauth", expectedVersion: "o1" },
  ]);
  await page.screenshot({
    path: info.outputPath("account-delete-completed.png"),
    animations: "disabled",
  });
});

test("连接缺少密钥时显示明确恢复文案和错误色，保留原模型选择", async ({
  page,
}, info) => {
  await prepare(page);
  const message =
    "此 API 连接缺少密钥。请返回账号列表，打开「编辑连接」填写原 API Key 并保存，再读取模型。";
  const actions: unknown[] = [];
  await page.route("**/api/model-settings/update", (route) => {
    actions.push(route.request().postDataJSON());
    return route.fulfill({ status: 400, json: { message } });
  });
  const dialog = await open(page);
  await dialog
    .getByRole("button", { name: "选择模型：已有账号", exact: true })
    .click();
  await dialog.getByLabel("second", { exact: true }).check();
  await dialog.getByRole("button", { name: "读取并测试", exact: true }).click();
  const alert = dialog.getByRole("alert");
  await expect(alert).toHaveText(message);
  await expect(dialog.getByLabel("first", { exact: true })).toBeChecked();
  await expect(dialog.getByLabel("second", { exact: true })).toBeChecked();
  expect(actions).toEqual([
    { action: "account-refresh", accountId: "account" },
  ]);
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(async () => {
        const geometry = await alert.evaluate((element) => {
          const bounds = element.getBoundingClientRect();
          const probe = document.createElement("span");
          probe.style.color = "var(--danger)";
          element.appendChild(probe);
          const danger = getComputedStyle(probe).color;
          probe.remove();
          return {
            color: getComputedStyle(element).color,
            danger,
            ink: getComputedStyle(element.parentElement!).color,
            fits: bounds.left >= 0 && bounds.right <= innerWidth + 1,
            overflow: element.scrollWidth > element.clientWidth + 1,
          };
        });
        expect(geometry.color).toBe(geometry.danger);
        expect(geometry.color).not.toBe(geometry.ink);
        expect(geometry.fits).toBe(true);
        expect(geometry.overflow).toBe(false);
      }).toPass({ timeout: 3000 });
      await page.screenshot({
        path: info.outputPath(`missing-credential-${scheme}-${width}.png`),
        animations: "disabled",
      });
    }
  }
  await dialog.getByRole("button", { name: "返回模型设置" }).click();
  await expect(
    dialog.getByRole("button", { name: "编辑连接：已有账号", exact: true }),
  ).toBeEnabled();
});

test("Agent 可用模型独立授权，拒绝时保留选择，窄窗口可撤回且不改默认模型", async ({ page }, testInfo) => {
  const state = await prepare(page);
  state.agentModels = [];
  const writes: unknown[] = [];
  let reject = true;
  await page.route("**/api/model-settings/update", async (route) => {
    const action = route.request().postDataJSON();
    writes.push(action);
    if (reject)
      return route.fulfill({ status: 409, json: { message: "授权已变更，请刷新后重试。" } });
    state.agentModels = action.models;
    await route.fulfill({ json: { kind: "saved" } });
  });
  const dialog = await open(page);
  const disclosure = dialog.locator("summary").filter({ hasText: "Agent 可用模型" });
  const primary = dialog.getByRole("checkbox", { name: /First model/ });
  const worker = dialog.getByRole("checkbox", { name: /Second model/ });
  const save = dialog.getByRole("button", { name: "保存授权" });
  await disclosure.focus();
  await page.keyboard.press("Enter");
  await expect(primary).toBeChecked();
  await expect(primary).toBeDisabled();
  await expect(save).toBeDisabled();
  await worker.check();
  await page.screenshot({ path: testInfo.outputPath("agent-wide.png"), animations: "disabled" });
  await save.click();
  await expect(dialog.getByRole("alert")).toContainText("授权已变更");
  await expect(worker).toBeChecked();
  reject = false;
  await save.click();
  await expect(dialog.getByRole("status")).toContainText("授权已保存");
  await expect(disclosure).toContainText("已授权 2 个");
  expect(writes[1]).toEqual({ action: "agent-models", expectedCurrent: "first", expectedModels: [], models: ["second"] });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: "dark" });
  await disclosure.click();
  await expect(worker).toBeChecked();
  await expect(save).toBeDisabled();
  expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("agent-narrow.png"), animations: "disabled" });
  await worker.uncheck();
  await save.click();
  await expect(disclosure).toContainText("已授权 1 个");
  await expect(dialog.getByLabel("默认模型", { exact: true })).toHaveValue("first");
  expect(writes[2]).toEqual({ action: "agent-models", expectedCurrent: "first", expectedModels: ["second"], models: [] });
});

test("响应注解开关持久显示、键盘操作、失败不假成功，保持未保存的模型选择", async ({
  page,
}, testInfo) => {
  const state = await prepare(page);
  const writes: any[] = [];
  let reject = false;
  await page.route("**/api/model-settings/update", async (route) => {
    const action = route.request().postDataJSON();
    writes.push(action);
    if (reject)
      return route.fulfill({
        status: 409,
        json: { message: "设置已被修改，请刷新后重试。" },
      });
    expect(action.action).toBe("response-annotations");
    state.responseAnnotations = action.mode;
    await route.fulfill({ json: { kind: "saved" } });
  });
  const dialog = await open(page);
  const toggle = dialog.getByRole("switch", { name: "执行步骤说明", exact: true });
  await expect(dialog.locator("#response-annotations-help")).toHaveText(
    "智能体调用工具或执行步骤时，附带一句简短说明方便阅读；仅对新请求生效。",
  );
  await expect(toggle).toBeChecked();
  await dialog.getByLabel("默认模型", { exact: true }).selectOption("second");
  await toggle.focus();
  await page.keyboard.press("Space");
  await expect(toggle).not.toBeChecked();
  await expect(dialog.getByRole("status")).toHaveText("执行步骤说明已关闭。");
  await expect(dialog.getByLabel("默认模型", { exact: true })).toHaveValue(
    "second",
  );
  expect(writes).toEqual([
    { action: "response-annotations", mode: "off", expectedMode: "on" },
  ]);
  await page.screenshot({
    path: testInfo.outputPath("annotations-settings-desktop-off.png"),
    animations: "disabled",
  });
  await page.reload();
  await openSettings(page, "模型");
  await expect(toggle).not.toBeChecked();
  reject = true;
  await toggle.click();
  await expect(dialog.getByRole("alert")).toContainText("设置已被修改");
  await expect(toggle).not.toBeChecked();
  reject = false;
  await toggle.click();
  await expect(toggle).toBeChecked();
  await expect(dialog.getByRole("status")).toHaveText("执行步骤说明已开启。");
  await page.screenshot({
    path: testInfo.outputPath("annotations-settings-desktop-on.png"),
    animations: "disabled",
  });
  await page.setViewportSize({ width: 760, height: 820 });
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(toggle).toBeVisible();
  const row = dialog.locator(".settings-row-item").filter({
    has: page.getByRole("switch", { name: "执行步骤说明", exact: true }),
  });
  expect(await row.evaluate((e) => getComputedStyle(e).display)).toBe("flex");
  // Read both rectangles in one paint. A resize between separate protocol
  // calls can pair the wide row with the narrow switch.
  await expect
    .poll(() =>
      row.evaluate((element) => {
        const control = element.querySelector('[role="switch"]');
        if (!control) return Infinity;
        const rowBox = element.getBoundingClientRect();
        if (rowBox.right > innerWidth) return Infinity;
        return rowBox.right - control.getBoundingClientRect().x;
      }),
    )
    .toBeLessThan(48);
  expect(await row.evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true);
  expect(await row.evaluate((e) => getComputedStyle(e).fontSize)).toBe("13px");
  expect(
    await row.evaluate((e) => {
      const style = getComputedStyle(e);
      return [style.marginBlockStart, style.marginBlockEnd];
    }),
  ).toEqual(["0px", "0px"]);
  await page.screenshot({
    path: testInfo.outputPath("annotations-settings-narrow-dark.png"),
    animations: "disabled",
  });
});
test("API 连接可修改地址和替换密钥；独立保存、不回显、冲突可恢复", async ({
  page,
}, testInfo) => {
  await prepare(page);
  const connection = {
    accountId: "account",
    baseUrl: "https://example.com/v1",
    protocol: "openai-responses",
    version: "v1",
    keyEditable: true,
    keyUnavailableReason: null,
    endpointAccounts: ["已有账号"],
    keyAccounts: ["已有账号"],
  };
  const writes: any[] = [];
  let fail = false;
  await page.route("**/api/model-settings/update", (route) => {
    const body = route.request().postDataJSON();
    if (body.action !== "api-connection-read") {
      writes.push(body);
      if (fail)
        return route.fulfill({
          status: 409,
          json: { message: "连接配置已被修改，请重新载入连接后再保存。" },
        });
      if (body.action === "api-endpoint") connection.baseUrl = body.baseUrl;
      connection.version += "x";
    }
    return route.fulfill({ json: { kind: "connection", connection } });
  });
  const dialog = await open(page);
  await dialog
    .getByRole("button", { name: "编辑连接：已有账号", exact: true })
    .click();
  const address = dialog.getByLabel("API 地址（Base URL）", { exact: true });
  const key = dialog.getByLabel("API Key", { exact: true });
  await expect(address).toHaveValue(connection.baseUrl);
  await expect(key).toHaveValue("");
  await expect(dialog.getByRole("button", { name: "更新密钥" })).toBeDisabled();
  await address.fill("https://example.com/next");
  await key.fill("test-new-key");
  await expect(dialog).toContainText("可信服务");
  await dialog.getByRole("button", { name: "保存地址" }).click();
  await expect(dialog.getByRole("status")).toHaveText("API 地址已保存。");
  expect(writes[0]).toEqual({
    action: "api-endpoint",
    accountId: "account",
    expectedVersion: "v1",
    baseUrl: "https://example.com/next",
  });
  await expect(key).toHaveValue("test-new-key");
  await dialog.getByRole("button", { name: "更新密钥" }).click();
  await expect(dialog.getByRole("status")).toHaveText("密钥已更新。");
  await expect(key).toHaveValue("");
  expect(writes[1]).toEqual({
    action: "api-key",
    accountId: "account",
    expectedVersion: "v1x",
    apiKey: "test-new-key",
  });
  fail = true;
  await address.fill("https://example.com/conflict");
  await dialog.getByRole("button", { name: "保存地址" }).click();
  await expect(dialog.getByRole("alert")).toContainText("重新载入连接");
  await expect(address).toHaveValue("https://example.com/conflict");
  fail = false;
  await dialog.getByRole("button", { name: "重新载入连接" }).click();
  await expect(address).toHaveValue("https://example.com/next");
  await assertDialogControlMetrics(dialog);
  for (const width of [760, 320]) {
    await page.setViewportSize({ width, height: 620 });
    const updateKey = dialog.getByRole("button", { name: "更新密钥" });
    if (width >= 760) {
      await expect(updateKey).toBeInViewport();
    } else {
      // Unified settings deliberately keeps a bounded dialog with a scrollable
      // form. At 320px the navigation wraps; verify real mouse and keyboard
      // reachability rather than requiring the whole form in one viewport.
      await page.screenshot({
        path: testInfo.outputPath(`connection-${width}-before-scroll.png`),
      });
      const form = dialog.locator(".settings-content");
      await expect(form).toHaveCSS("overflow-y", "auto");
      await form.hover();
      await page.mouse.wheel(0, 500);
      await expect(updateKey).toBeInViewport();
      await key.fill("unsaved-keyboard-reachability-key");
      await key.press("Tab");
      await expect(updateKey).toBeFocused();
      await expect(updateKey).toBeInViewport();
      await page.screenshot({
        path: testInfo.outputPath(`connection-${width}-after-scroll.png`),
      });
    }
    expect(
      await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
    ).toBe(true);
  }
  await dialog.screenshot({
    path: testInfo.outputPath("api-connection-editor.png"),
  });
  await dialog.getByRole("button", { name: "返回模型设置" }).click();
  await dialog
    .getByRole("button", { name: "编辑连接：已有账号", exact: true })
    .click();
  await expect(key).toHaveValue("");
  expect(writes).toHaveLength(3);
});
test("共用连接明确确认影响范围；外部凭据只读且返回不保存", async ({ page }) => {
  await prepare(page);
  const connection = {
    accountId: "account",
    baseUrl: "https://example.com/v1",
    protocol: "openai-chat",
    version: "v1",
    keyEditable: true,
    keyUnavailableReason: null as string | null,
    endpointAccounts: ["已有账号", "共用账号"],
    keyAccounts: ["已有账号", "共用账号"],
  };
  const writes: unknown[] = [];
  await page.route("**/api/model-settings/update", (route) => {
    const body = route.request().postDataJSON();
    if (body.action !== "api-connection-read") writes.push(body);
    return route.fulfill({ json: { kind: "connection", connection } });
  });
  const dialog = await open(page);
  await dialog.getByRole("button", { name: "编辑连接：已有账号" }).click();
  await dialog
    .getByLabel("API 地址（Base URL）")
    .fill("https://example.com/next");
  await dialog.getByLabel("API Key", { exact: true }).fill("fixture-key");
  await expect(dialog.getByRole("button", { name: "保存地址" })).toBeDisabled();
  await expect(dialog.getByRole("button", { name: "更新密钥" })).toBeDisabled();
  await dialog.getByRole("checkbox", { name: /同时更新共用此地址/ }).check();
  await expect(dialog.getByRole("button", { name: "保存地址" })).toBeEnabled();
  await expect(dialog.getByRole("button", { name: "更新密钥" })).toBeDisabled();
  await dialog.getByRole("checkbox", { name: /同时更新共用此密钥/ }).check();
  await expect(dialog.getByRole("button", { name: "更新密钥" })).toBeEnabled();
  await dialog.getByRole("button", { name: "返回模型设置" }).click();
  expect(writes).toEqual([]);
  connection.keyEditable = false;
  connection.keyUnavailableReason =
    "密钥由外部凭据源管理，请在原凭据源中更新。";
  await dialog.getByRole("button", { name: "编辑连接：已有账号" }).click();
  await expect(dialog.getByLabel("API Key", { exact: true })).toBeDisabled();
  await expect(dialog.getByLabel("API Key", { exact: true })).toHaveValue("");
  await expect(dialog).toContainText("密钥由外部凭据源管理");
  await expect(dialog.getByLabel("API 地址（Base URL）")).toHaveValue(
    connection.baseUrl,
  );
});
test("模型可直接打开；没有多余返回层级，Esc 返回入口且保留草稿", async ({
  page,
}) => {
  await prepare(page);
  let writes = 0;
  await page.route("**/api/model-settings/update", (route) => {
    writes++;
    return route.fulfill({ json: { kind: "saved" } });
  });
  await page.goto("/");
  const input = await openInput(page);
  await input.fill("TEST 直接模型设置保留输入");
  const trigger = page
    .getByRole("button", { name: "用户菜单", exact: true })
    .filter({ visible: true });
  await openSettings(page, "模型");
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  await expect(
    dialog.getByRole("button", { name: "添加账号", exact: true }),
  ).toBeEnabled();
  await expect(
    dialog.getByRole("button", { name: "返回连接详情" }),
  ).toHaveCount(0);
  await dialog.getByRole("button", { name: "添加账号", exact: true }).click();
  await expect(
    dialog.getByRole("button", {
      name: "登录并连接 ChatGPT / Codex",
      exact: true,
    }),
  ).toBeVisible();
  await dialog.getByRole("button", { name: "返回模型设置" }).click();
  await expect(
    dialog.getByRole("heading", { name: "模型", exact: true }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  await openInput(page);
  await expect(input).toHaveValue("TEST 直接模型设置保留输入");
  // Closing restores an outside control. An old leave callback must not
  // commit later and hide the newer input focus when the user returns quickly.
  for (let attempt = 0; attempt < 4; attempt++) {
    await openSettings(page, "模型");
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
    await openInput(page);
    await expect(input).toBeFocused();
    await expect(input).toHaveValue("TEST 直接模型设置保留输入");
  }
  await page.setViewportSize({ width: 380, height: 540 });
  await openSettings(page, "模型");
  await expect(
    dialog.getByRole("button", { name: "添加账号", exact: true }),
  ).toBeVisible();
  expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
    true,
  );
  await page.keyboard.press("Escape");
  expect(writes).toBe(0);
});
test("未提供本机管理能力时不展示不可用的模型入口", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("navigation", { name: "主导航" })).toBeVisible({
    timeout: 20_000,
  });
  await openSettings(page);
  await expect(
    page.getByRole("button", { name: "模型", exact: true }),
  ).toHaveCount(0);
});
test("统一设置切换分类保留账号表单，保存期间禁止离开，关闭后不存密钥", async ({
  page,
}) => {
  await prepare(page);
  let writes = 0;
  let release = () => {};
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/model-settings/update", async (route) => {
    writes++;
    await pending;
    await route.fulfill({ status: 503, json: { message: "测试保存失败" } });
  });
  const dialog = await open(page);
  const navigation = dialog.getByRole("navigation", { name: "设置分类" });
  await dialog.evaluate((element) =>
    Promise.all(element.getAnimations().map((animation) => animation.finished)),
  );
  const frame = await dialog.boundingBox();
  const closePosition = await dialog
    .getByRole("button", { name: "关闭设置", exact: true })
    .boundingBox();
  await expect(navigation.getByRole("button")).toHaveText([
    "通用",
    "外观",
    "输入",
    "身份",
    "权限",
    "模型",
    "工具",
    "消息通道",
    "存储",
    "高级",
  ]);
  await dialog.getByRole("button", { name: "添加账号", exact: true }).click();
  await dialog.getByRole("button", { name: "API Key", exact: true }).click();
  await dialog.getByLabel("名称", { exact: true }).fill("分类切换保留表单");
  await dialog
    .getByLabel("API 地址", { exact: true })
    .fill("https://example.com/v1");
  await dialog
    .getByLabel("API Key", { exact: true })
    .fill("fixture-category-secret");
  await dialog.getByLabel("模型", { exact: true }).fill("test-model");
  for (const name of ["外观", "通用", "消息通道", "工具", "高级"]) {
    await navigation.getByRole("button", { name, exact: true }).click();
    await expect(
      navigation.getByRole("button", { name, exact: true }),
    ).toHaveAttribute("aria-current", "page");
    await expect(page.getByRole("dialog")).toHaveCount(1);
    await expect(dialog.getByLabel("API Key", { exact: true })).toBeHidden();
    expect(await dialog.boundingBox()).toEqual(frame);
    expect(
      await dialog
        .getByRole("button", { name: "关闭设置", exact: true })
        .boundingBox(),
    ).toEqual(closePosition);
  }
  await navigation
    .getByRole("button", { name: "模型", exact: true })
    .click();
  await expect(dialog.getByLabel("名称", { exact: true })).toHaveValue(
    "分类切换保留表单",
  );
  await expect(dialog.getByLabel("API Key", { exact: true })).toHaveValue(
    "fixture-category-secret",
  );
  expect(writes).toBe(0);
  await dialog.getByRole("button", { name: "保存连接", exact: true }).click();
  await expect(
    navigation.getByRole("button", { name: "外观", exact: true }),
  ).toBeDisabled();
  await expect(
    dialog.getByRole("button", { name: "关闭设置", exact: true }),
  ).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeVisible();
  release();
  await expect(dialog.getByRole("alert")).toHaveText("测试保存失败");
  await expect(dialog.getByLabel("API Key", { exact: true })).toHaveValue(
    "fixture-category-secret",
  );
  await page.keyboard.press("Escape");
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain(
    "fixture-category-secret",
  );
  await openSettings(page, "模型");
  await dialog.getByRole("button", { name: "添加账号", exact: true }).click();
  await dialog.getByRole("button", { name: "API Key", exact: true }).click();
  await expect(dialog.getByLabel("API Key", { exact: true })).toBeEmpty();
});
test("模型设置在原窗口内；默认修改立即刷新目录，不跳 Dashboard，不发消息", async ({
  page,
}) => {
  const state = await prepare(page);
  const operations: any[] = [];
  await page.route("**/api/model-settings/update", (r) => {
    const action = r.request().postDataJSON();
    operations.push(action);
    state.catalog.current = action.model;
    return r.fulfill({ json: { kind: "saved" } });
  });
  const dialog = await open(page);
  await dialog.getByLabel("默认模型", { exact: true }).selectOption("second");
  await assertDialogControlMetrics(dialog);
  await dialog.getByRole("button", { name: "设为默认" }).click();
  await expect(dialog).toContainText("默认模型已保存");
  await expect(dialog.getByLabel("默认模型", { exact: true })).toHaveValue(
    "second",
  );
  await dialog.getByRole("button", { name: "关闭设置" }).click();
  await expect(
    page
      .locator(".sidebar-bottom")
      .getByRole("button", { name: "用户菜单", exact: true })
      .filter({ visible: true }),
  ).toBeFocused();
  expect(operations).toEqual([
    { action: "default", model: "second", expectedCurrent: "first" },
  ]);
  expect(await page.evaluate(() => (window as any).__opened)).toEqual([]);
});
test("默认思考强度仅显示模型支持的具体档位，切换后按 CAS 保存并回读", async ({
  page,
}) => {
  const state = await prepare(page);
  state.catalog = {
    current: "first",
    options: [
      {
        id: "first",
        label: "First model",
        supported_reasoning_efforts: ["low", "medium", "high", "xhigh", "max"],
      },
      {
        id: "second",
        label: "Second model",
        supported_reasoning_efforts: ["low", "medium"],
      },
    ],
    reasoning: {
      current: "low",
      levels: ["none", "low", "medium", "high", "xhigh", "max"],
    },
  };
  const operations: any[] = [];
  await page.route("**/api/model-settings/update", (r) => {
    const action = r.request().postDataJSON();
    operations.push(action);
    if (action.action === "default-reasoning" && state.catalog.reasoning) {
      state.catalog.reasoning.current = action.reasoningEffort;
    }
    return r.fulfill({ json: { kind: "saved" } });
  });
  const dialog = await open(page);
  const select = dialog.getByLabel("默认思考强度", { exact: true });
  await expect(select).toHaveValue("low");
  const optionLabels = await select.locator("option").allTextContents();
  const optionValues = await select
    .locator("option")
    .evaluateAll((nodes) => nodes.map((n) => (n as HTMLOptionElement).value));
  expect(optionLabels).toEqual(["低", "中", "高", "极高", "最高"]);
  expect(optionValues).toEqual(["low", "medium", "high", "xhigh", "max"]);
  expect(optionValues).not.toContain("default");
  expect(optionLabels).not.toContain("默认");
  await select.selectOption("high");
  await expect(dialog).toContainText("默认思考强度已保存");
  await expect(select).toHaveValue("high");
  expect(operations).toEqual([
    {
      action: "default-reasoning",
      reasoningEffort: "high",
      expectedCurrentModel: "first",
      expectedReasoningEffort: "low",
    },
  ]);
});
test("API失败保留表单；成功清除密钥；取消、Esc 不残留秘密或破坏草稿", async ({
  page,
}) => {
  await prepare(page);
  let saves = 0;
  const ids: string[] = [];
  await page.route("**/api/model-settings/update", (r) => {
    const action = r.request().postDataJSON();
    if (action.action === "discover")
      return r.fulfill({
        json: { kind: "discovered", models: ["fixture-model"] },
      });
    ids.push(action.requestId);
    saves++;
    return saves === 1
      ? r.fulfill({
          status: 400,
          json: { message: "运行服务未确认操作成功，请刷新后重试。" },
        })
      : r.fulfill({ json: { kind: "saved" } });
  });
  await page.goto("/");
  const input = await openInput(page);
  await input.fill("TEST 设置模型时保留草稿");
  await openSettings(page, "模型");
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  await dialog.getByRole("button", { name: "添加账号", exact: true }).click();
  await dialog.getByRole("button", { name: "API Key", exact: true }).click();
  await dialog.getByLabel("名称", { exact: true }).fill("TEST 接入");
  await dialog
    .getByLabel("API 地址", { exact: true })
    .fill("https://example.com/v1");
  await dialog
    .getByLabel("API Key", { exact: true })
    .fill("fixture-password-not-storage");
  await dialog.getByRole("button", { name: "读取模型", exact: true }).click();
  await expect(dialog).toContainText("已读取 1 个模型");
  await dialog.getByLabel("模型", { exact: true }).fill("fixture-model");
  await dialog.getByRole("button", { name: "保存连接" }).click();
  await expect(dialog.getByRole("alert")).toContainText("未确认");
  await expect(dialog.getByLabel("API Key", { exact: true })).toHaveValue(
    "fixture-password-not-storage",
  );
  await dialog.getByRole("button", { name: "保存连接" }).click();
  await expect(dialog).toContainText("API 连接已保存");
  await expect(dialog.getByLabel("API Key", { exact: true })).toHaveCount(0);
  expect(ids[0]).toBe(ids[1]);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await openInput(page);
  await expect(input).toHaveValue("TEST 设置模型时保留草稿");
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain(
    "fixture-password-not-storage",
  );
});
test("OAuth只打开授权页；回调后进入模型选择；不会把未登录适配器当作账号", async ({
  page,
}) => {
  const state = await prepare(page);
  let cancelCount = 0;
  await page.route("**/api/model-settings/update", (r) => {
    const action = r.request().postDataJSON();
    if (action.action === "oauth-start")
      return r.fulfill({
        json: {
          kind: "login",
          login: {
            loginId: "login-1",
            accountId: "new",
            url: "https://example.com/authorize",
            userCode: "ABCD-EFGH",
            expiresAt: new Date(Date.now() + 60000).toISOString(),
            pollSeconds: 2,
            manualResponse: true,
          },
        },
      });
    if (action.action === "oauth-cancel") {
      cancelCount++;
      return r.fulfill({ json: { kind: "cancelled" } });
    }
    if (action.action === "oauth-poll") {
      state.accounts.push({
        id: "new",
        label: "Codex 登录账号",
        kind: "oauth",
        state: "ready",
        version: "new1",
        models: [{ id: "first", enabled: false }],
      });
      return r.fulfill({ json: { kind: "saved", accountId: "new" } });
    }
    return r.fulfill({ json: { kind: "saved" } });
  });
  const dialog = await open(page);
  await expect(dialog.locator(".model-account-list")).not.toContainText(
    "Codex",
  );
  await dialog.getByRole("button", { name: "添加账号", exact: true }).click();
  await dialog
    .getByRole("button", { name: "登录并连接 ChatGPT / Codex", exact: true })
    .click();
  await expect(dialog).toContainText("等待账号授权");
  await expect(dialog).toContainText("ABCD-EFGH");
  await expect(dialog).toContainText("账号已连接，请选择要使用的模型");
  await expect(dialog.getByLabel("first", { exact: true })).toBeVisible();
  await dialog.getByLabel("first", { exact: true }).check();
  await dialog.getByRole("button", { name: "保存模型", exact: true }).click();
  await expect(dialog).toContainText("可用模型已保存");
  expect(await page.evaluate(() => (window as any).__opened)).toEqual([
    ["https://example.com/authorize", "_blank", "noopener,noreferrer"],
  ]);
  await dialog.getByRole("button", { name: "关闭设置" }).click();
  expect(cancelCount).toBe(0);
});
test("关闭未完成授权会取消本次登录，重新打开不会恢复授权码", async ({
  page,
}) => {
  await prepare(page);
  let cancels = 0;
  await page.route("**/api/model-settings/update", (r) => {
    const action = r.request().postDataJSON();
    if (action.action === "oauth-cancel") {
      cancels++;
      return r.fulfill({ json: { kind: "cancelled" } });
    }
    return r.fulfill({
      json: {
        kind: "login",
        login: {
          loginId: "cancel-login",
          accountId: "new",
          url: "https://example.com/authorize",
          expiresAt: new Date(Date.now() + 60000).toISOString(),
          pollSeconds: 30,
          manualResponse: true,
        },
      },
    });
  });
  const dialog = await open(page);
  await dialog.getByRole("button", { name: "添加账号", exact: true }).click();
  await dialog
    .getByRole("button", { name: "登录并连接 Kimi", exact: true })
    .click();
  await expect(dialog).toContainText("等待账号授权");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => cancels).toBe(1);
  await open(page);
  await expect(
    page.getByRole("dialog", { name: "设置", exact: true }),
  ).not.toContainText("等待账号授权");
});
test("读取失败可以原地重试，模型服务不可用不伪造登录入口", async ({ page }) => {
  const state = await prepare(page);
  let reads = 0;
  state.services = [];
  state.servicesUnavailable = true;
  await page.route("**/api/model-settings/read", (r) =>
    ++reads === 1
      ? r.fulfill({ status: 500, json: { message: "暂时无法读取模型设置。" } })
      : r.fulfill({ json: state }),
  );
  await page.goto("/");
  await openSettings(page, "模型");
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  await dialog.getByRole("button", { name: "重新加载" }).click();
  await dialog.getByRole("button", { name: "添加账号", exact: true }).click();
  await expect(dialog).toContainText("暂时无法读取登录方式");
  await expect(
    dialog.getByRole("button", {
      name: "登录并连接 ChatGPT / Codex",
      exact: true,
    }),
  ).toHaveCount(0);
});

test("读取设置期间仍可关闭，迟到响应不重开窗口", async ({ page }) => {
  const state = await prepare(page);
  let release = () => {};
  const pending = new Promise<void>((r) => {
    release = r;
  });
  await page.route("**/api/model-settings/read", async (r) => {
    await pending;
    await r.fulfill({ json: state }).catch(() => {});
  });
  await page.goto("/");
  await openSettings(page, "模型");
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  await expect(dialog).toContainText("正在读取模型设置");
  await dialog.getByRole("button", { name: "关闭设置" }).click();
  await expect(dialog).toHaveCount(0);
  release();
  await expect(
    page
      .locator(".sidebar-bottom")
      .getByRole("button", { name: "用户菜单", exact: true })
      .filter({ visible: true }),
  ).toBeFocused();
});

test("添加账号有明确标题、连接按钮与单级返回，键盘操作不误触发授权", async ({
  page,
}) => {
  await prepare(page);
  const operations: unknown[] = [];
  let release = () => {};
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/model-settings/update", async (route) => {
    operations.push(route.request().postDataJSON());
    await pending;
    await route.fulfill({
      status: 500,
      json: { message: "测试登录服务暂不可用" },
    });
  });
  const dialog = await open(page);
  await dialog.getByRole("button", { name: "添加账号", exact: true }).click();
  await expect(
    dialog.getByRole("heading", { name: "添加账号", exact: true }),
  ).toBeVisible();
  await expect(dialog.locator(".settings-content header:visible")).toHaveCount(
    1,
  );
  await expect(dialog.getByRole("button", { name: "关闭设置" })).toHaveCount(1);
  await expect(dialog.getByRole("button", { name: /^返回/ })).toHaveCount(1);
  const providers = dialog
    .getByRole("group", { name: "可连接的账号" })
    .getByRole("button");
  await expect(providers).toHaveCount(5);
  for (const button of await providers.all()) {
    await expect(button).toContainText("登录并连接");
    await expect(button).toBeEnabled();
  }
  // Switching method and returning are navigation only, never a login request.
  await dialog
    .getByRole("button", { name: "API Key", exact: true })
    .press("Enter");
  await expect(dialog.getByLabel("API Key", { exact: true })).toBeVisible();
  await dialog
    .getByRole("button", { name: "账号登录", exact: true })
    .press("Space");
  await expect(providers).toHaveCount(5);
  expect(operations).toEqual([]);
  await dialog
    .getByRole("button", { name: "返回模型设置", exact: true })
    .click();
  await expect(
    dialog.getByRole("heading", { name: "模型", exact: true }),
  ).toBeVisible();
  await dialog.getByRole("button", { name: "添加账号", exact: true }).click();
  const connect = dialog.getByRole("button", {
    name: "登录并连接 ChatGPT / Codex",
    exact: true,
  });
  await connect.press("Enter");
  await expect(connect).toHaveText(/正在连接/);
  await expect(connect).toBeDisabled();
  await expect(
    dialog.getByRole("button", { name: "返回模型设置" }),
  ).toBeDisabled();
  await expect
    .poll(() => operations)
    .toEqual([{ action: "oauth-start", service: "codex" }]);
  release();
  await expect(dialog.getByRole("alert")).toContainText("测试登录服务暂不可用");
  await expect(connect).toBeEnabled();
  await expect(connect).toHaveText(/登录并连接/);
  await dialog.getByRole("button", { name: "返回模型设置" }).click();
  await dialog.getByRole("button", { name: "高级", exact: true }).click();
  const details = dialog;
  await expect(
    details.getByRole("heading", { name: "运行服务连接", exact: true }),
  ).toBeVisible();
  await expect(
    details.getByRole("button", { name: "高级", exact: true }),
  ).toBeFocused();
  expect(await page.evaluate(() => (window as any).__opened)).toEqual([]);
});

test("账号入口在四主题亮暗和窄窗下保持整行按钮与清晰选中态", async ({
  page,
}) => {
  await prepare(page);
  const dialog = await open(page);
  await dialog.getByRole("button", { name: "添加账号", exact: true }).click();
  // The dialog enters with a fractional translation. Measure the final
  // hit areas, not differences between two interpolated device positions.
  await dialog.evaluate((element) =>
    Promise.all(element.getAnimations().map((animation) => animation.finished)),
  );
  for (const theme of ["cyan", "iris", "coral", "mono"]) {
    for (const scheme of ["light", "dark"] as const) {
      await page.evaluate(
        ({ theme, scheme }) => {
          const app = document.querySelector<HTMLElement>(".app")!;
          app.dataset.accent = theme;
          app.dataset.appearance = scheme;
          document.documentElement.dataset.appearance = scheme;
        },
        { theme, scheme },
      );
      for (const width of [1380, 760, 320]) {
        await page.setViewportSize({ width, height: 540 });
        // Modal centering follows the workspace ResizeObserver after resize.
        await page.evaluate(() => new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ));
        await expect(async () => {
          const box = await dialog.boundingBox();
          expect(box, `${theme} ${scheme} ${width}px`).not.toBeNull();
          expect(box!.x).toBeGreaterThanOrEqual(0);
          expect(box!.x + box!.width).toBeLessThanOrEqual(width + 1);
        }).toPass({ timeout: 3000 });
        const geometry = await dialog.evaluate((element) => {
          const box = element.getBoundingClientRect();
          const heading = element.querySelector(".settings-subpage-header-left")!;
          const back = heading.querySelector("button")!.getBoundingClientRect();
          const title = heading.querySelector("h2")!.getBoundingClientRect();
          const buttons = [
            ...element.querySelectorAll<HTMLButtonElement>(
              ".model-service-button",
            ),
          ];
          const modes = [
            ...element.querySelectorAll(".settings-segmented button"),
          ];
          return {
            headingHeight: heading.getBoundingClientRect().height,
            headingAlignment: Math.abs(
              back.y + back.height / 2 - title.y - title.height / 2,
            ),
            withinViewport:
              box.left >= 0 &&
              box.right <= innerWidth + 1 &&
              box.top >= 0 &&
              box.bottom <= innerHeight + 1,
            overflow: element.scrollWidth > element.clientWidth + 1,
            modesDistinct:
              getComputedStyle(modes[0]!).backgroundColor !==
              getComputedStyle(modes[1]!).backgroundColor,
            rows: buttons.map((button) => {
              const row = button.getBoundingClientRect(),
                style = getComputedStyle(button);
              const action = button
                .querySelector(".model-service-action")!
                .getBoundingClientRect();
              return {
                height: row.height,
                width: row.width,
                border: style.borderStyle,
                fill: style.backgroundColor,
                fits:
                  action.right <= row.right &&
                  button.scrollWidth <= button.clientWidth + 1,
              };
            }),
          };
        });
        expect(geometry.withinViewport).toBe(true);
        expect(geometry.headingHeight).toBeLessThanOrEqual(36);
        expect(geometry.headingAlignment).toBeLessThanOrEqual(1);
        expect(geometry.overflow).toBe(false);
        expect(geometry.modesDistinct).toBe(true);
        for (const row of geometry.rows) {
          expect(row.height).toBeGreaterThanOrEqual(48);
          expect(row.width).toBeGreaterThan(240);
          expect(row.border).toBe("solid");
          expect(row.fill).not.toBe("rgba(0, 0, 0, 0)");
          expect(row.fits).toBe(true);
        }
      }
    }
  }
});

test("选择模型子页：复选框保持 16x16 单行对齐、警告提示条使用 warning 色调、底部操作栏贴底无大片空白", async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize({ width: 1280, height: 800 });
  const state = await prepare(page);
  state.accounts[0]!.label = "API 连接";
  state.accounts[0]!.models = [
    { id: "gpt-6.1-terra", enabled: false },
    { id: "gpt-6.2-astra", enabled: false },
    { id: "gpt-6.2-sol", enabled: true },
    { id: "gpt-6.3-astra", enabled: true },
    { id: "claude-sonnet-4", enabled: false },
    { id: "claude-opus-4", enabled: false },
    { id: "gemini-2.5-pro", enabled: false },
    { id: "gemini-2.5-flash", enabled: false },
    { id: "deepseek-r1", enabled: false },
    { id: "qwen-max", enabled: false },
  ];
  await page.route("**/api/model-settings/update", (r) =>
    r.fulfill({
      json: {
        kind: "saved",
        warning: "模型列表已更新，但测试调用未通过。配置已保留。",
      },
    }),
  );

  const dialog = await open(page);
  await dialog.getByRole("button", { name: "选择模型：API 连接" }).click();
  await expect(dialog.getByRole("heading", { name: "选择模型" })).toBeVisible();

  await dialog.getByRole("button", { name: "读取并测试" }).click();
  const banner = dialog.locator(".settings-banner");
  await expect(banner).toBeVisible();
  await expect(banner).toHaveAttribute("data-tone", "warning");

  await dialog.getByRole("searchbox", { name: "筛选账号模型" }).fill("gpt");
  const rows = dialog.locator(".model-enabled-list label");
  await expect(rows).toHaveCount(4);
  await expect(dialog.locator(".model-picker-selection-count")).toContainText("2 / 10");

  const metrics = await dialog.evaluate((el) => {
    const content = el.querySelector(".settings-content")!.getBoundingClientRect();
    const footer = el.querySelector(".model-picker-footer")!.getBoundingClientRect();
    const labels = Array.from(el.querySelectorAll(".model-enabled-list label"));
    return {
      footerBottomGap: content.bottom - footer.bottom,
      rows: labels.map((label) => {
        const cb = label.querySelector('input[type="checkbox"]')!.getBoundingClientRect();
        const spanEl = label.querySelector("span")!;
        const span = spanEl.getBoundingClientRect();
        return {
          cbWidth: Math.round(cb.width),
          cbHeight: Math.round(cb.height),
          cbCenterY: cb.top + cb.height / 2,
          textCenterY: span.top + span.height / 2,
          cbRight: cb.right,
          textLeft: span.left,
          selected: label.classList.contains("is-selected"),
          text: spanEl.textContent?.trim(),
        };
      }),
    };
  });

  for (const row of metrics.rows) {
    expect(row.cbWidth).toBe(16);
    expect(row.cbHeight).toBe(16);
    expect(Math.abs(row.cbCenterY - row.textCenterY)).toBeLessThanOrEqual(4);
    expect(row.cbRight).toBeLessThan(row.textLeft);
  }
  expect(metrics.rows.filter((r) => r.selected).map((r) => r.text)).toEqual([
    "gpt-6.2-sol",
    "gpt-6.3-astra",
  ]);
  expect(metrics.footerBottomGap).toBeLessThanOrEqual(28);

  const shotDir =
    process.env.MORPHZ_TEST_SCREENSHOTS ||
    join(tmpdir(), "morphz-model-picker-shots");
  mkdirSync(shotDir, { recursive: true });
  await page.screenshot({ path: `${shotDir}/light.png` });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(100);
  await page.screenshot({ path: `${shotDir}/dark.png` });
});
