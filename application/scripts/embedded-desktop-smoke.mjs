import { _electron, expect } from "@playwright/test";
import { openWorkspaceDesk } from "../tests/interaction-helpers.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { tmpdir } from "node:os";
const fixture = mkdtempSync(join(tmpdir(), "morphz-embedded-electron-"));
const isolatedEnv = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) =>
      !key.startsWith("MORPHZ_APP_") &&
      !key.startsWith("MORPHZWORK_") &&
      key !== "DOUBAO_API_KEY",
  ),
);
const env = {
  ...isolatedEnv,
  MORPHZ_APP_EMBEDDED_FIXTURE: fixture,
  MORPHZ_APP_E2E_FIRST_LAUNCH: "1",
  MORPHZ_APP_ENV_FILE: "",
};
delete env.ELECTRON_RUN_AS_NODE;
let app;
try {
  app = await _electron.launch({
    args: ["tests/fixtures/production-desktop-entry.cjs"],
    env,
  });
  // Preference recovery may briefly create a hidden, inert reader window.
  await expect
    .poll(() => app.windows().some((page) => page.url() === "morphz://app/"), {
      timeout: 20000,
    })
    .toBe(true);
  const page = app.windows().find((page) => page.url() === "morphz://app/");
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const welcome = page.getByTestId("first-launch-welcome");
  const tour = page.getByTestId("butterfly-guided-tour");
  await expect(welcome).toBeVisible();
  await expect(welcome.getByRole("button", { name: "登录云端账号" })).toBeEnabled();
  await welcome.getByRole("button", { name: "先在本地使用", exact: true }).click();
  await expect(welcome).toHaveCount(0);
  await expect(page.locator(".wordmark")).toHaveText("Morphz");
  await expect(page.getByRole("region", { name: "当前对话" })).toBeVisible();
  await expect(tour).toBeVisible();
  await tour.getByRole("button", { name: "跳过功能引导", exact: true }).click();
  await expect(tour).toHaveCount(0);
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const { mode, welcomeCompleted, tourCompleted } =
          await window.morphzDesktop.cloud.state();
        return { mode, welcomeCompleted, tourCompleted };
      }),
    )
    .toEqual({ mode: "local", welcomeCompleted: true, tourCompleted: true });
  assert.equal(page.url(), "morphz://app/");
  assert.equal(await page.evaluate(() => typeof window.require), "undefined");
  const searchTransport = await page.evaluate(async () => {
    const bridge = window.morphzDesktop.application;
    const boot = await bridge.invoke({ id: crypto.randomUUID(), method: "platform.bootstrap" });
    if (!boot.ok) throw new Error("Failed to open the isolated desktop center");
    const invoke = (method, params) => bridge.invoke({
      id: crypto.randomUUID(), method, identityGeneration: boot.value.csrfToken, params,
    });
    const initial = await invoke("web-search-settings.read");
    const key = await invoke("web-search-settings.update", {
      provider: "exa", action: "save-key", apiKey: "fixture-not-a-provider-key",
      expectedRevision: 0, commandId: crypto.randomUUID(),
    });
    const on = await invoke("web-search-settings.update", {
      provider: "exa", action: "toggle", enabled: true,
      expectedRevision: 1, commandId: crypto.randomUUID(),
    });
    const removed = await invoke("web-search-settings.update", {
      provider: "exa", action: "remove-key",
      expectedRevision: 2, commandId: crypto.randomUUID(),
    });
    return { initial, key, on, removed };
  });
  assert.ok(searchTransport.initial.ok && searchTransport.initial.value.sources.length === 3);
  assert.ok(searchTransport.initial.value.sources.every((source) => !source.enabled && !source.hasApiKey));
  assert.deepEqual(searchTransport.key, { ok: true, value: { provider: "exa", enabled: false, hasApiKey: true, revision: 1 } });
  assert.deepEqual(searchTransport.on, { ok: true, value: { provider: "exa", enabled: true, hasApiKey: true, revision: 2 } });
  assert.deepEqual(searchTransport.removed, { ok: true, value: { provider: "exa", enabled: false, hasApiKey: false, revision: 3 } });
  console.log("Embedded Electron: web-search settings round trip over the real preload/IPC.");
  const state = await page.evaluate(async () => {
    const bridge = window.morphzDesktop.application;
    const boot = await bridge.invoke({
      id: crypto.randomUUID(),
      method: "platform.bootstrap",
    });
    if (!boot.ok) throw new Error(JSON.stringify(boot));
    const command = {
      commandId: crypto.randomUUID(),
      projectId: crypto.randomUUID(),
      title: "内嵌 Electron 隔离验收",
    };
    const first = await bridge.invoke({
      id: crypto.randomUUID(),
      method: "projects.create",
      identityGeneration: boot.value.csrfToken,
      params: command,
    });
    const duplicate = await bridge.invoke({
      id: crypto.randomUUID(),
      method: "projects.create",
      identityGeneration: boot.value.csrfToken,
      params: command,
    });
    const forbidden = await bridge.invoke({
      id: crypto.randomUUID(),
      method: "sql",
      params: "select",
    });
    const retired = await Promise.all(
      ["workspace", "command"].map((method) =>
        bridge.invoke({
          id: crypto.randomUUID(),
          method,
          identityGeneration: boot.value.csrfToken,
          params: command,
        }),
      ),
    );
    const noHTTP = await fetch("/api/workspace");
    localStorage.setItem("fixture-recovery", "retained");
    return {
      centerId: boot.value.centerId,
      principalId: boot.value.principalId,
      projectId: command.projectId,
      first,
      duplicate,
      forbidden,
      retired,
      noHTTP: noHTTP.status,
      secure: isSecureContext,
    };
  });
  assert.ok(state.secure);
  assert.equal(state.first.ok, true);
  assert.equal(state.first.value, state.projectId);
  assert.deepEqual(state.first, state.duplicate);
  assert.equal(state.forbidden.ok, false);
  assert.ok(state.retired.every((reply) => !reply.ok));
  assert.equal(state.noHTTP, 404);
  {
    const recovery = await app.evaluate(
      async ({ BrowserWindow, session }, path) => {
        const { collectLegacyPreferences, restorePreferences, emptyPage } =
          globalThis.__fixturePreferences;
        const appSession = session.fromPartition("persist:morphz-app");
        const identity = {
          centerId: "fixture-center",
          principalId: "fixture-human",
        };
        const prefix = "morphzwork:fixture-center:fixture-human:";
        const owner = "12345678-1234-4234-9234-123456789abc";
        const pending = JSON.stringify({
          commandId: "same-command",
          attachment: "same-attachment",
        });
        const original = new BrowserWindow({
          show: false,
          webPreferences: {
            session: appSession,
            sandbox: true,
            nodeIntegration: false,
          },
        });
        appSession.protocol.handle("http", () => emptyPage());
        try {
          await original.loadURL("http://127.0.0.1:65510/");
          await original.webContents.executeJavaScript(
            `localStorage.setItem(${JSON.stringify(prefix + "desktop:last-window")}, ${JSON.stringify(owner)}); localStorage.setItem(${JSON.stringify(prefix + "pending:message")}, ${JSON.stringify(pending)}); localStorage.setItem('morphzwork:other:other:draft', 'private-other');`,
          );
        } finally {
          original.destroy();
          appSession.protocol.unhandle("http");
        }
        const seed = await collectLegacyPreferences(
          BrowserWindow,
          appSession,
          ["http://127.0.0.1:65510"],
          identity,
        );
        const target = new BrowserWindow({
          show: false,
          webPreferences: {
            session: appSession,
            sandbox: true,
            nodeIntegration: false,
          },
        });
        try {
          await restorePreferences(target, seed);
          return await target.webContents.executeJavaScript(
            `({pending: localStorage.getItem(${JSON.stringify(seed.prefix + "pending:message")}), owner: sessionStorage.getItem('morphz:window'), other: localStorage.getItem('morphzwork:other:other:draft')})`,
          );
        } finally {
          target.destroy();
        }
      },
      join(process.cwd(), "apps/desktop/preferences.cjs"),
    );
    assert.deepEqual(recovery, {
      pending: JSON.stringify({
        commandId: "same-command",
        attachment: "same-attachment",
      }),
      owner: "12345678-1234-4234-9234-123456789abc",
      other: null,
    });
  }
  await expect(
    page.getByRole("button", { name: "内嵌 Electron 隔离验收", exact: true }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "内嵌 Electron 隔离验收", exact: true })
    .click();
  // Explicit Reader import saves an original and registers its Platform reference.
  const imported = await page.evaluate(
    async ({ projectId, data }) => {
      const bridge = window.morphzDesktop.application;
      const boot = await bridge.invoke({
        id: crypto.randomUUID(),
        method: "platform.bootstrap",
      });
      return bridge.invoke({
        id: crypto.randomUUID(),
        method: "reader.import",
        identityGeneration: boot.value.csrfToken,
        params: {
          commandId: crypto.randomUUID(),
          projectId,
          relativePath: "reader.pdf",
          data: new Uint8Array(data),
        },
      });
    },
    {
      projectId: state.projectId,
      data: [...readFileSync("tests/fixtures/reader.pdf")],
    },
  );
  assert.equal(imported.ok, true, JSON.stringify(imported));
  await openWorkspaceDesk(page);
  await page.getByRole("button", { name: "查看项目内容", exact: true }).click();
  await page.locator(".artifact-card").filter({ hasText: "reader" }).click();
  const reader = page.locator(".reading-app:visible");
  await expect(reader.locator(".pdf-text-layer")).toContainText("DESIGN NOTES");
  await expect(reader.locator(".pdf-text-layer")).toContainText("合成测试资料");
  await reader.getByRole("button", { name: "下一页", exact: true }).click();
  await expect(reader.locator(".pdf-text-layer")).toContainText(
    "durable butterfly",
  );
  assert.ok(
    await reader
      .locator(".pdf-page canvas")
      .evaluate((canvas) => canvas.width > 300),
  );
  {
    const source = join(fixture, "embedded-native-source.md");
    writeFileSync(source, "Embedded source revision one");
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({
        canceled: false,
        filePaths: [path],
      });
    }, source);
    const projectId = state.projectId;
    const contentIds = async () =>
      page.evaluate(async (projectId) => {
        const bridge = window.morphzDesktop.application;
        const boot = await bridge.invoke({
          id: crypto.randomUUID(),
          method: "platform.bootstrap",
        });
        if (!boot.ok) throw new Error(JSON.stringify(boot));
        const result = await bridge.invoke({
          id: crypto.randomUUID(),
          method: "content.list",
          identityGeneration: boot.value.csrfToken,
          params: { projectId, limit: 100 },
        });
        if (!result.ok) throw new Error(JSON.stringify(result));
        return result.value.map((item) => item.id).sort();
      }, projectId);
    const beforeFileRead = await contentIds();
    const grant = await page.evaluate(
      (projectId) => window.morphzDesktop.files.choose(projectId, "file"),
      projectId,
    );
    assert.equal(grant.text, "Embedded source revision one");
    writeFileSync(source, "Embedded source revision two");
    const refreshed = await page.evaluate(
      ({ projectId, grantId }) =>
        window.morphzDesktop.files.read({ projectId, grantId, path: "" }),
      { projectId, grantId: grant.reference.grantId },
    );
    assert.equal(refreshed.text, "Embedded source revision two");
    assert.deepEqual(
      await contentIds(),
      beforeFileRead,
      "Original file is not imported or synchronized",
    );
    await page.evaluate(
      ({ projectId, grantId }) =>
        window.morphzDesktop.files.revoke({ projectId, grantId }),
      { projectId, grantId: grant.reference.grantId },
    );
    // An isolated guest receives a synthetic page in its own session;
    // no application HTTP service or external network is involved.
    const partition =
      "persist:morphz-browser-" +
      createHash("sha256")
        .update(state.centerId + ":" + state.principalId)
        .digest("hex");
    await app.evaluate(({ session }, partition) => {
      session
        .fromPartition(partition)
        .protocol.handle(
          "https",
          () =>
            new Response(
              "<!doctype html><title>Embedded native browser</title><p>Isolated website</p>",
              { headers: { "Content-Type": "text/html" } },
            ),
        );
    }, partition);
    const browser = await page.evaluate(async (projectId) => {
      const browser = window.morphzDesktop.browser;
      const opened = await browser.open({
        projectId,
        url: "https://embedded-fixture.invalid/",
      });
      const guest = document.createElement("webview");
      guest.id = "embedded-browser-fixture";
      guest.setAttribute("partition", opened.surface.partition);
      guest.setAttribute("src", opened.surface.src);
      guest.style.cssText =
        "position:fixed;left:350px;top:150px;width:600px;height:350px;z-index:100";
      document.body.append(guest);
      await browser.visibility(opened.pageId, true);
      return opened;
    }, projectId);
    assert.equal(browser.granted, false);
    await expect
      .poll(() =>
        page.evaluate(
          async () => (await window.morphzDesktop.browser.state())?.title,
        ),
      )
      .toBe("Embedded native browser");
    const websiteIsolation = await app.evaluate(async ({ webContents }) => {
      const site = webContents
        .getAllWebContents()
        .find((web) => web.getURL() === "https://embedded-fixture.invalid/");
      return site.executeJavaScript(
        "({node: typeof require, bridge: typeof window.morphzDesktop})",
      );
    });
    assert.deepEqual(websiteIsolation, {
      node: "undefined",
      bridge: "undefined",
    });
    await page.evaluate(async (id) => {
      await window.morphzDesktop.browser.close(id);
      document.getElementById("embedded-browser-fixture")?.remove();
    }, browser.pageId);
  }
  const manifest = JSON.parse(
    readFileSync("examples/applications/scratchpad.json", "utf8"),
  );
  manifest.id = "test.embedded-isolation";
  manifest.title = "内嵌沙箱验收";
  manifest.permissions = ["artifacts.read"];
  await page.evaluate(async (manifest) => {
    const bridge = window.morphzDesktop.application;
    const boot = await bridge.invoke({
      id: crypto.randomUUID(),
      method: "platform.bootstrap",
    });
    if (!boot.ok) throw new Error(JSON.stringify(boot));
    const call = async (method, params) => {
      const reply = await bridge.invoke({
        id: crypto.randomUUID(),
        method,
        identityGeneration: boot.value.csrfToken,
        params,
      });
      if (!reply.ok) throw new Error(JSON.stringify(reply));
      return reply.value;
    };
    await call("apps.install", { commandId: crypto.randomUUID(), manifest });
    const spaces = await call("spaces.ensure");
    await call("app-views.launch", {
      commandId: crypto.randomUUID(),
      projectId: spaces.deskId,
      appId: manifest.id,
      packageVersion: manifest.version,
      state: {},
    });
  }, manifest);
  // The desk no longer has a permanent sidebar item. Reach it through the
  // current application launcher without dropping the sandbox assertions.
  const reopenInput = page.locator(".composer-reopen");
  if (await reopenInput.isVisible()) await reopenInput.click();
  const expandDock = page.getByRole("button", { name: "展开应用 Dock", exact: true });
  const allApps = page.getByRole("button", { name: "全部应用", exact: true });
  if (!(await allApps.isVisible()) && await expandDock.isVisible()) await expandDock.click();
  await allApps.click();
  await page.getByRole("button", { name: "在工作台管理应用", exact: true }).click();
  await page.getByRole("button", { name: "关闭应用管理", exact: true }).click();
  await expect(
    page.getByRole("region", { name: "认知应用工作空间" }),
  ).toBeVisible();
  await page.getByRole("tab", { name: "内嵌沙箱验收" }).click();
  const frame = page.frameLocator('iframe[title="内嵌沙箱验收应用界面"]');
  await expect(frame.locator("#status")).toContainText("已连接");
  const save = frame.getByRole("button", { name: "保存为文档" });
  assert.deepEqual(
    await frame.locator("body").evaluate(async () => {
      let parentBlocked = false,
        networkBlocked = false;
      try {
        void parent.document.body;
      } catch {
        parentBlocked = true;
      }
      try {
        await fetch("/api/workspace");
      } catch {
        networkBlocked = true;
      }
      return {
        parentBlocked,
        networkBlocked,
        node: typeof window.require,
        desktop: typeof window.morphzDesktop,
      };
    }),
    {
      parentBlocked: true,
      networkBlocked: true,
      node: "undefined",
      desktop: "undefined",
    },
  );
  await frame.locator("#note").fill("越权写入不应成功");
  await expect(save).toBeEnabled();
  // Let iframe layout/loading finish after the native input and drive its
  // actual button activation. This asserts Host authorization, not pointer
  // hit-testing through a resizable App frame (covered by GUI acceptance).
  await save.evaluate((button) => button.click());
  await expect(frame.locator("#status")).toContainText("权限");
  // Verify the actual custom-scheme document and browser isolation without
  // storing or evaluating any external input. This fixture touches only its
  // own profile; the production Host does not get any preview commands.
  await page.evaluate(() => {
    const channel = crypto.randomUUID();
    const preview = document.createElement("iframe");
    preview.id = "embedded-html-preview-fixture";
    preview.sandbox.value = "allow-scripts";
    preview.referrerPolicy = "no-referrer";
    preview.src = `/html-preview-frame.html#${channel}`;
    const ready = (event) => {
      if (event.source !== preview.contentWindow || event.origin !== "null" ||
          event.data?.type !== "morphz-html-preview-ready" ||
          event.data?.channel !== channel) return;
      window.removeEventListener("message", ready);
      preview.contentWindow.postMessage({
        type: "morphz-html-preview",
        channel,
        html: '<p id="preview-proof">ready</p><script>document.getElementById("preview-proof").textContent="rendered";</script>',
      }, "*");
    };
    window.addEventListener("message", ready);
    document.body.appendChild(preview);
  });
  const previewProof = page
    .frameLocator("#embedded-html-preview-fixture")
    .locator("#preview-proof");
  await expect(previewProof).toHaveText("rendered");
  assert.deepEqual(
    await previewProof.evaluate(() => ({
      origin: globalThis.origin,
      frameElement: window.frameElement === null,
      desktop: typeof window.morphzDesktop,
    })),
    { origin: "null", frameElement: true, desktop: "undefined" },
  );
  await page.locator("#embedded-html-preview-fixture").evaluate((node) => node.remove());
  await page.reload();
  await expect(page.locator(".wordmark")).toHaveText("Morphz");
  await expect(welcome).toHaveCount(0);
  await expect(tour).toHaveCount(0);
  const restored = await page.evaluate(async () => {
    const reply = await window.morphzDesktop.application.invoke({
      id: crypto.randomUUID(),
      method: "platform.bootstrap",
    });
    return { reply, storage: localStorage.getItem("fixture-recovery") };
  });
  assert.equal(restored.reply.ok, true);
  assert.equal(restored.reply.value.centerId, state.centerId);
  assert.equal(restored.storage, "retained");
  assert.deepEqual(errors, []);
  if (process.platform === "darwin") {
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].close(),
    );
    await expect.poll(() => app.windows().length).toBe(0);
    await app.evaluate(({ app }) => app.emit("activate"));
    await expect
      .poll(() =>
        app.windows().some((window) => window.url() === "morphz://app/"),
      )
      .toBe(true);
    const reopened = app
      .windows()
      .find((window) => window.url() === "morphz://app/");
    await expect(reopened.locator(".wordmark")).toHaveText("Morphz");
    assert.equal(
      await reopened.evaluate(() => localStorage.getItem("fixture-recovery")),
      "retained",
    );
  }
  const transport = new DatabaseSync(
    join(fixture, "data", "workspace.sqlite"),
    {
      readOnly: true,
    },
  );
  try {
    assert.deepEqual(
      transport
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('workspace','commands','assets','artifact_outputs','script_outputs','publication_sections')",
        )
        .all(),
      [],
      "The real embedded entry must not recreate retired business or BLOB tables",
    );
  } finally {
    transport.close();
  }
  console.log(
    "Embedded Electron: real bundled morphz:// entry, secure preload, Platform project/idempotent receipt, Reader original/PDF render, native in-place file read without import, isolated native browser, sandbox iframe, reload storage and close/activate lifecycle passed; no application TCP listener or legacy business tables. Isolated fixture, not original-window acceptance.",
  );
} finally {
  await app?.close();
  rmSync(fixture, { recursive: true, force: true });
}
