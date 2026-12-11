import { test, expect } from "@playwright/test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { WorkspaceStore } from "../apps/service/src/store.js";
import { createAppServer } from "../apps/service/src/http.js";
import { openApplicationDomainsHost } from "../packages/application/src/application-domains-host.js";

for (const legacy of [false, true])
  test(`${legacy ? "旧" : "新"}应用协议握手与恢复，加载 iframe 时宿主弹窗单击创建有效`, async ({
    page,
  }) => {
    // Each reload runs the real startup splash. On hosted Linux seven
    // successful rounds can consume almost the entire 30s outer test budget;
    // keep the eight-round persistence test and bound each round separately.
    test.setTimeout(75_000);
    // Protocol fixtures must not add launcher tiles to other tests' shared
    // center: coordinate-based background checks must still hit background.
    const directory = mkdtempSync(join(tmpdir(), "morphz-app-compat-"));
    const store = new WorkspaceStore(join(directory, "workspace.sqlite"));
    const domains = await openApplicationDomainsHost(directory, store);
    const probe = createServer();
    await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
    const port = (probe.address() as { port: number }).port;
    await new Promise<void>((done) => probe.close(() => done()));
    const server = createAppServer(store, {
      port,
      webRoot: resolve("dist/web"),
      bookmarkDomain: domains.browser,
      platformWork: domains.work,
      platformDocuments: domains.content,
      platformScripts: domains.content,
      platformReader: domains.reader,
      messageAttachments: domains.messageAttachments,
      images: domains.images,
      uiPackages: domains.uiPackages,
      notifications: domains.notifications,
      platformTaskRuns: domains.taskRuns(),
      cognitiveApps: domains.cognitiveApps,
    });
    await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
    const origin = `http://127.0.0.1:${port}`;
    try {
      const manifest = JSON.parse(
        readFileSync("examples/applications/scratchpad.json", "utf8"),
      );
      manifest.id = `test.names-${legacy ? "legacy" : "current"}`;
      manifest.title = `协议兼容${legacy ? "旧" : "新"}`;
      if (legacy) {
        manifest.format = "morphz-work-app/v1";
        manifest.version = "1.0.0";
        manifest.ui.html = manifest.ui.html.replaceAll(
          "morphz-app:",
          "morphz-work:",
        );
      }
      await page.goto(origin);
      await page
        .getByRole("navigation", { name: "主导航" })
        .getByRole("button", { name: "工作台", exact: true })
        .click();
      await page.getByRole("button", { name: "应用启动台", exact: true }).click();
      await page.getByLabel("应用包文件").setInputFiles({
        name: "compat.json",
        mimeType: "application/json",
        buffer: Buffer.from(JSON.stringify(manifest)),
      });
      await page.getByRole("button", { name: "允许并安装" }).click();
      await page
        .getByRole("button", {
          name: `${manifest.title} ${manifest.version}`,
          exact: true,
        })
        .click();
      const frame = page.frameLocator(
        `iframe[title="${manifest.title}应用界面"]`,
      );
      await expect(frame.locator("#status")).toContainText("已连接");
      await frame.locator("#note").fill("old and new keep unsaved text local");
      await expect(frame.locator("#status")).toContainText("尚未保存");
      for (let index = 0; index < 8; index++) {
        await test.step(
          `刷新并单击创建 ${index + 1}/8`,
          async () => {
            await page.getByRole("button", { name: "工作台", exact: true }).click();
            await page
              .getByRole("tab", { name: manifest.title, exact: true })
              .click();
            await page.reload();
            // Do not wait for iframe readiness before opening the outer modal: a late
            // iframe load must not steal the one create click from the native dialog.
            await page
              .getByRole("button", { name: "新建项目", exact: true })
              .click();
            await expect(
              page.locator(`iframe[title="${manifest.title}应用界面"]`),
            ).toHaveCSS("pointer-events", "none");
            const title = `名称兼容-${legacy}-${index}-${crypto.randomUUID()}`;
            await page.getByLabel("项目名称", { exact: true }).fill(title);
            await page.getByRole("button", { name: "创建", exact: true }).click();
            await expect(page.getByRole("dialog")).toHaveCount(0);
            const projects = await (
              await page.request.get(origin + "/api/platform/projects")
            ).json();
            expect(
              projects.filter((p: { title: string }) => p.title === title),
            ).toHaveLength(1);
          },
          { timeout: 7_000 },
        );
      }
      await page.getByRole("button", { name: "工作台", exact: true }).click();
      await page
        .getByRole("tab", { name: manifest.title, exact: true })
        .click();
      await expect(frame.locator("#note")).toHaveValue("");
      await expect(frame.locator("#status")).toContainText("已连接");
      await page
        .getByRole("button", {
          name: `关闭应用 ${manifest.title}`,
          exact: true,
        })
        .click();
      await expect(
        page.locator(`iframe[title="${manifest.title}应用界面"]`),
      ).toHaveCount(0);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
      await domains.close();
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
