import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { _electron, chromium, expect, type Page } from "@playwright/test";
import { openComposerSettings } from "./interaction-helpers.js";
import { openSettings } from "./settings-helpers.js";
import {
  profileActualTransportFixture,
  profileFixtureCurrentRootId,
} from "./profile-actual-transport-fixture.js";

const send = async (page: Page, text: string, shortcut = "Enter") => {
  const input = page.getByLabel("AI 输入内容");
  await input.fill(text);
  await input.press(shortcut);
  await expect(input).toHaveValue("");
};

const openConversation = async (page: Page) => {
  const input = page.getByLabel("AI 输入内容");
  if (await input.isVisible()) return;
  const welcome = page.getByTestId("first-launch-welcome");
  if (await welcome.isVisible())
    await welcome
      .getByRole("button", { name: "先在本地使用", exact: true })
      .click();
  const tour = page.getByTestId("butterfly-guided-tour");
  if (await tour.isVisible())
    await tour
      .getByRole("button", { name: "跳过功能引导", exact: true })
      .click();
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("button", { name: "对话", exact: true })
    .click();
  await expect(input).toBeVisible();
};

const model = (page: Page) =>
  page.getByRole("combobox", { name: "本次输入模型" });
const target = (page: Page) =>
  page.getByRole("button", { name: "默认执行节点", exact: true });
const row = (page: Page, name: string) =>
  page.getByRole("menuitemradio", { name, exact: true });

test(
  "Web and Desktop share one Session and isolate composer choices and interruption",
  {
    skip: process.env.MORPHZ_COMPOSER_REQUEST_E2E !== "1",
    timeout: 100_000,
  },
  async () => {
    const fixture = await profileActualTransportFixture({
      localModelManagement: true,
      cloudOwner: true,
      additionalModels: ["fixture-web", "fixture-desktop"],
    });
    const userData = realpathSync(
      mkdtempSync(join(tmpdir(), "morphz-embedded-electron-")),
    );
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
    let desktop: Awaited<ReturnType<typeof _electron.launch>> | undefined;
    const status = (root: string) =>
      fixture.sql<{ status: string }>(
        "SELECT status FROM threads WHERE root_turn_id = ?",
        root,
      )[0]?.status;
    try {
      browser = await chromium.launch({
        executablePath: process.env.MORPHZ_TEST_BROWSER_EXECUTABLE,
      });
      for (const [id, name] of [
        ["fixture-work-web", "Web 验收节点"],
        ["fixture-work-desktop", "Desktop 验收节点"],
      ]) {
        assert.equal(
          (await fixture.registerTestTarget(id!, name!, "edge_node")).status,
          201,
        );
      }
      const web = await browser.newPage({
        viewport: { width: 1300, height: 850 },
        extraHTTPHeaders: {
          "X-Morphz-Cloud-Proxy-Token": fixture.cloudProxyToken!,
        },
      });
      await web.goto(fixture.origin);
      await openConversation(web);
      await send(web, "REQUEST_ISOLATION_START");
      await expect(
        web
          .getByText("TEST deterministic provider: request accepted.", {
            exact: true,
          })
          .first(),
      ).toBeVisible({ timeout: 20_000 });

      const nativeEntry = join(userData, "entry.cjs");
      // Mirror the trusted proxy's authentication on this loopback origin only.
      writeFileSync(
        nativeEntry,
        `
      const { app, session } = require("electron");
      app.on("ready", () => {
        session.fromPartition("persist:morphz-app").webRequest.onBeforeSendHeaders(
          { urls: [${JSON.stringify(fixture.origin + "/*")}] },
          (details, done) => done({
            requestHeaders: { ...details.requestHeaders, "X-Morphz-Cloud-Proxy-Token": ${JSON.stringify(fixture.cloudProxyToken)} },
          }),
        );
      });
      require(${JSON.stringify(fileURLToPath(new URL("./fixtures/production-desktop-entry.cjs", import.meta.url)))});
    `,
        { mode: 0o600 },
      );
      desktop = await _electron.launch({
        args: [nativeEntry, "--center=" + fixture.origin],
        timeout: 15_000,
        env: {
          ...Object.fromEntries(
            Object.entries(process.env).filter(
              ([name]) =>
                !name.startsWith("MORPHZ") && name !== "ELECTRON_RUN_AS_NODE",
            ),
          ),
          MORPHZ_APP_EMBEDDED_FIXTURE: userData,
          MORPHZ_APP_DISABLE_MANAGED_RUNTIME: "1",
          MORPHZ_APP_ENV_FILE: "",
        },
      });
      const native = await desktop.firstWindow();
      await openConversation(native);
      await expect(
        native.getByText("REQUEST_ISOLATION_START", { exact: true }),
      ).toBeVisible();
      console.log("Web and native Desktop both opened the shared Session");

      await expect(target(web)).toBeEnabled();
      await target(web).click();
      const renameWeb = web.getByRole("menuitem", {
        name: "重命名 Web 验收节点",
        exact: true,
      });
      const renameDesktop = web.getByRole("menuitem", {
        name: "重命名 Desktop 验收节点",
        exact: true,
      });
      await expect(renameWeb).toHaveCSS("opacity", "0");
      await expect(renameDesktop).toHaveCSS("opacity", "0");
      await row(web, "Web 验收节点").hover();
      await expect(renameWeb).toHaveCSS("opacity", "1");
      await expect(renameWeb).toHaveText("编辑");
      await expect(renameDesktop).toHaveCSS("opacity", "0");
      await renameWeb.click();
      await expect(
        web.getByRole("dialog", { name: "重命名执行节点" }),
      ).toBeVisible();
      await web.keyboard.press("Escape");
      await target(web).click();
      await row(web, "Web 验收节点").click();
      await expect(target(native)).toBeEnabled();
      await target(native).click();
      await row(native, "Desktop 验收节点").click();
      await expect(target(native)).toContainText("Desktop 验收节点");
      await expect(target(web)).toContainText("Web 验收节点");

      await openComposerSettings(web);
      await model(web).selectOption("fixture-web");
      await web.getByRole("button", { name: "审批方式", exact: true }).click();
      await web
        .getByRole("menuitemradio", { name: "自动审批", exact: true })
        .click();
      await web.keyboard.press("Escape");

      await openComposerSettings(native);
      await expect(model(native)).not.toHaveValue("fixture-web");
      await model(native).selectOption("fixture-desktop");
      await expect(native.locator(".composer-approval-choice")).toHaveAttribute(
        "data-approval-mode",
        "request_approval",
      );
      await native.keyboard.press("Escape");
      console.log(
        "The picker exposes only the hovered edit action and choices are independent",
      );

      const first = "REQUEST_ISOLATION_WEB";
      const second = "REQUEST_ISOLATION_DESKTOP";
      const after = "REQUEST_ISOLATION_CUT";
      const prefix = "这是两端都能看见的半截回复。";
      fixture.hold(first);
      await send(web, first);
      const request1 = await fixture.waitRequest(first);
      assert.equal(request1.model, "fixture-web");
      const root1 = profileFixtureCurrentRootId(request1);

      fixture.hold(second);
      await send(native, second);
      const request2 = await fixture.waitRequest(second);
      assert.equal(request2.model, "fixture-desktop");
      const root2 = profileFixtureCurrentRootId(request2);
      assert.notEqual(root1, root2);
      for (const [root, targetId, approval] of [
        [root1, "fixture-work-web", "auto_review"],
        [root2, "fixture-work-desktop", "request_approval"],
      ]) {
        const [settings] = fixture.sql<{
          session_id: string;
          target: string;
          approval: string;
        }>(
          "SELECT session_id, json_extract(payload, '$.target_id') AS target, json_extract(payload, '$.request_permission_mode') AS approval FROM events WHERE id = ?",
          root!,
        );
        assert.deepEqual(
          { ...settings },
          {
            session_id: fixture.sql<{ session_id: string }>(
              "SELECT session_id FROM events WHERE id = ?",
              root1,
            )[0]!.session_id,
            target: targetId,
            approval,
          },
        );
        assert.equal(status(root!), "open");
      }
      const held = fixture.beginHeldTextStream(first, prefix);
      await expect(web.getByText(prefix, { exact: true })).toBeVisible({
        timeout: 15_000,
      });
      await expect(native.getByText(prefix, { exact: true })).toBeVisible({
        timeout: 15_000,
      });

      fixture.hold(after);
      await send(web, after);
      const request3 = await fixture.waitRequest(after);
      assert.match(
        JSON.stringify(request3.messages),
        /interrupted-assistant-reply/,
      );
      assert.ok(JSON.stringify(request3.messages).includes(prefix));
      assert.equal(status(root1), "cancelled");
      assert.equal(status(root2), "open");
      await expect(web.getByText("已打断", { exact: true })).toBeVisible();
      await expect(native.getByText("已打断", { exact: true })).toBeVisible();
      held.append("此迟到文本不应出现");
      held.finish();
      fixture.releaseWithText(second, "Desktop 独立任务正常结束。");
      fixture.releaseWithText(after, "Web 看到半截后继续。");
      await expect(
        native.getByText("Desktop 独立任务正常结束。", { exact: true }),
      ).toBeVisible();
      await expect(
        web.getByText("Web 看到半截后继续。", { exact: true }),
      ).toBeVisible();
      await web.reload();
      await openConversation(web);
      await expect(web.getByText(prefix, { exact: true })).toHaveCount(1);
      await expect(web.getByText("已打断", { exact: true })).toBeVisible();
      await expect(
        web.getByText("此迟到文本不应出现", { exact: false }),
      ).toHaveCount(0);
      console.log(
        "Web kept and persisted its interrupted text while Desktop completed independently",
      );

      const pending = "REQUEST_ISOLATION_PENDING";
      const supplement = "REQUEST_ISOLATION_SUPPLEMENT";
      fixture.hold(pending);
      await send(native, pending);
      const request4 = await fixture.waitRequest(pending);
      const root4 = profileFixtureCurrentRootId(request4);
      fixture.hold(supplement);
      await send(native, supplement);
      const request5 = await fixture.waitRequest(supplement);
      assert.ok(JSON.stringify(request5.messages).includes(pending));
      assert.equal(status(root4), "cancelled");
      assert.equal(
        fixture.sql(
          "SELECT id FROM events WHERE topic='runtime/dialogue_interrupted'",
        ).length,
        1,
      );
      fixture.releaseWithText(supplement, "补充已合并。");
      await expect(
        web.getByText("补充已合并。", { exact: true }),
      ).toBeVisible();

      const continuing = "REQUEST_ISOLATION_PARALLEL_HELD";
      const parallel = "REQUEST_ISOLATION_EXPLICIT_PARALLEL";
      fixture.hold(continuing);
      await send(native, continuing);
      const stillRunning = profileFixtureCurrentRootId(
        await fixture.waitRequest(continuing),
      );
      fixture.hold(parallel);
      await send(native, parallel, "Alt+Enter");
      await fixture.waitRequest(parallel);
      assert.equal(status(stillRunning), "open");
      fixture.releaseWithText(parallel, "显式并发完成。");
      fixture.releaseWithText(continuing, "原工作继续完成。");
      await expect(
        web.getByText("显式并发完成。", { exact: true }),
      ).toBeVisible();
      await expect(
        web.getByText("原工作继续完成。", { exact: true }),
      ).toBeVisible();

      const webSettings = await openSettings(web, "输入");
      const nativeSettings = await openSettings(native, "输入");
      for (const settings of [webSettings, nativeSettings]) {
        for (const name of ["模型与思考档位", "执行节点", "默认审批方式"])
          await expect(
            settings.getByRole("switch", { name, exact: true }),
          ).not.toBeChecked();
      }
      await webSettings
        .getByRole("switch", { name: "模型与思考档位", exact: true })
        .click();
      await expect(
        webSettings.getByRole("switch", {
          name: "模型与思考档位",
          exact: true,
        }),
      ).toBeChecked();
      await expect(
        nativeSettings.getByRole("switch", {
          name: "模型与思考档位",
          exact: true,
        }),
      ).toBeChecked();
      for (const settings of [webSettings, nativeSettings]) {
        await expect(
          settings.getByRole("switch", { name: "执行节点", exact: true }),
        ).not.toBeChecked();
        await expect(
          settings.getByRole("switch", { name: "默认审批方式", exact: true }),
        ).not.toBeChecked();
        await settings
          .getByRole("button", { name: "关闭设置", exact: true })
          .click();
      }
      await openComposerSettings(native);
      await expect(model(native)).toHaveValue("fixture-web");
      await expect(native.locator(".composer-approval-choice")).toHaveAttribute(
        "data-approval-mode",
        "request_approval",
      );
      await native.keyboard.press("Escape");
      await expect(target(native)).toContainText("Desktop 验收节点");
      for (const name of ["执行节点", "默认审批方式"]) {
        const settings = await openSettings(web, "输入");
        const toggle = settings.getByRole("switch", { name, exact: true });
        await toggle.click();
        await expect(toggle).toBeChecked();
        await settings
          .getByRole("button", { name: "关闭设置", exact: true })
          .click();
      }
      await expect(target(native)).toContainText("Web 验收节点");
      await openComposerSettings(native);
      await expect(native.locator(".composer-approval-choice")).toHaveAttribute(
        "data-approval-mode",
        "auto_review",
      );
      await native.keyboard.press("Escape");
      const off = await openSettings(native, "输入");
      const syncNode = off.getByRole("switch", {
        name: "执行节点",
        exact: true,
      });
      await syncNode.click();
      await expect(syncNode).not.toBeChecked();
      await off.getByRole("button", { name: "关闭设置", exact: true }).click();
      await expect(target(native)).toContainText("Desktop 验收节点");
      console.log(
        "Silent supplements re-evaluated both messages, parallel stayed independent, and each preference synced only while enabled",
      );
    } finally {
      try {
        await Promise.all([desktop?.close(), browser?.close()]);
      } finally {
        await fixture.close();
        rmSync(userData, { recursive: true, force: true });
      }
    }
  },
);
