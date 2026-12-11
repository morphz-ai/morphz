import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { _electron, chromium, expect } from "@playwright/test";
import {
  executionFilesSchema,
  importedFilePath,
  type ExecutionFile,
} from "../packages/core/src/execution-files.js";
import { profileActualTransportFixture } from "./profile-actual-transport-fixture.js";
import { openExecutionPanel } from "./interaction-helpers.js";

test(
  "Browser Edge stages locally, survives a tab handoff, and transfers only after approval",
  {
    skip: process.env.MORPHZ_BROWSER_EDGE_E2E !== "1",
    timeout: 90_000,
  },
  async () => {
    const inputText = "统计这份文件的金额列。";
    const transferText = "把同一份文件发到沙盒。";
    const returnText = "把沙盒文件取回浏览器。";
    const filename = "browser-edge-验收.csv";
    const original =
      "reference,金额\r\nBROWSER_RAW_FIRST_CELL,3\r\nBROWSER_RAW_SECOND_CELL,5\r\n";
    let reference: Extract<ExecutionFile, { kind: "browser" }> | undefined;
    let transferredPath = "";
    let issued = false;
    let transferIssued = false;
    let returnIssued = false;
    const downloadedPath = "/workspace/from-cloud.csv";
    let artifactWritten = false;
    let workspaceTarget = "";
    const writeText = "在浏览器生成一份 HTML。";
    const editText = "查看并修改浏览器报告。";
    const namedText = "在新对话中使用浏览器工作区。";
    const mountedText = "将一份报告保存到我选的文件夹。";
    let editStage = 0;
    let mountedPath = "";
    let wroteMounted = false;
    let namedTarget = "";
    const htmlSource = `<h1>浏览器工作区输出</h1><script>document.body.append("UNSAFE_SCRIPT_RAN")</script>`;
    const outputPath = "/workspace/browser-report.html";
    const fixture = await profileActualTransportFixture({
      deterministicTool(request) {
        const messages = JSON.stringify(request.messages);
        if (namedTarget && messages.includes(namedText))
          return { text: "BROWSER_EDGE_NAMED" };
        if (workspaceTarget && mountedPath && messages.includes(mountedText)) {
          if (!wroteMounted) {
            wroteMounted = true;
            return {
              name: "write",
              arguments: {
                target: workspaceTarget,
                path: mountedPath + "/report.txt",
                content: "浏览器本地文件夹文件",
                mode: "create",
              },
            };
          }
          return { text: "BROWSER_EDGE_MOUNTED" };
        }
        if (reference && !workspaceTarget && messages.includes(returnText)) {
          if (!returnIssued) {
            returnIssued = true;
            return {
              name: "transfer",
              arguments: {
                source: { target_id: "target-default", path: transferredPath },
                destination: {
                  target_id: reference.targetId,
                  path: downloadedPath,
                },
              },
            };
          }
          return {
            text: `[打开取回的文件](morphz://file/${reference.targetId}?path=${encodeURIComponent(downloadedPath)})`,
          };
        }
        if (workspaceTarget && messages.includes(editText)) {
          switch (editStage++) {
            case 0:
              return {
                name: "list_files",
                arguments: {
                  target: workspaceTarget,
                  path: "/workspace",
                  glob: "*.html",
                },
              };
            case 1:
              return {
                name: "read",
                arguments: { target: workspaceTarget, path: outputPath },
              };
            case 2:
              return {
                name: "edit",
                arguments: {
                  target: workspaceTarget,
                  path: outputPath,
                  expected_sha256: createHash("sha256")
                    .update(htmlSource)
                    .digest("hex"),
                  edits: [
                    {
                      old_text: "浏览器工作区输出",
                      new_text: "浏览器工作区修改后",
                    },
                  ],
                },
              };
            default:
              return {
                text: `[打开修改后的报告](morphz://file/${workspaceTarget}?path=${encodeURIComponent(outputPath)})`,
              };
          }
        }
        if (workspaceTarget && messages.includes(writeText)) {
          if (!artifactWritten) {
            artifactWritten = true;
            return {
              name: "write",
              arguments: {
                target: workspaceTarget,
                path: outputPath,
                content: htmlSource,
                mode: "create",
              },
            };
          }
          return {
            text: `[打开浏览器报告](morphz://file/${workspaceTarget}?path=${encodeURIComponent(outputPath)})`,
          };
        }
        if (!transferIssued && reference && messages.includes(transferText)) {
          transferIssued = true;
          return {
            name: "transfer",
            arguments: {
              source: {
                target_id: reference.targetId,
                path: importedFilePath(reference),
              },
              destination: {
                target_id: "target-default",
                path: transferredPath,
              },
            },
          };
        }
        if (!issued && reference && messages.includes(inputText)) {
          issued = true;
          return {
            name: "browser_csv_stats",
            arguments: {
              target: reference.targetId,
              path: importedFilePath(reference),
              sum_column: "金额",
            },
          };
        }
        return {
          text: transferIssued
            ? "BROWSER_EDGE_TRANSFER_COMPLETE"
            : issued
              ? "BROWSER_EDGE_STATS_COMPLETE"
              : "浏览器执行节点验证。",
        };
      },
    });
    transferredPath = join(fixture.runtimeRoot, "browser-edge-cloud.csv");
    const browser = await chromium.launch();
    try {
      const context = await browser.newContext({
        viewport: { width: 1280, height: 820 },
      });
      // Supply an isolated FileSystem handle in place of the system picker.
      // Reads and writes still cross the real Browser Worker and Runtime.
      await context.addInitScript({
        content: `
        Object.defineProperty(window, "showDirectoryPicker", {
          configurable: true,
          value: async () => {
            const root = await navigator.storage.getDirectory();
            return root.getDirectoryHandle("fixture-mount", { create: true });
          },
        });
      `,
      });
      const page = await context.newPage();
      let claims = 0;
      const uploaded: string[] = [];
      page.on("request", (request) => {
        if (request.method() !== "POST") return;
        const path = new URL(request.url()).pathname;
        if (path.includes("/attachments")) uploaded.push(path);
        if (path.endsWith("/jobs/claim")) claims++;
        if (path === "/api/platform/messages") {
          const operation = request.postDataJSON()?.operation;
          reference = executionFilesSchema
            .safeParse(operation?.executionFiles)
            .data?.find((file) => file.kind === "browser");
        }
      });
      await page.goto(fixture.origin);
      await page
        .getByRole("navigation", { name: "主导航" })
        .getByRole("button", { name: "对话", exact: true })
        .click();
      const input = page.getByLabel("AI 输入内容");
      await expect(input).toBeVisible({ timeout: 20_000 });
      await input.fill(inputText);
      const drop = async (name: "dragenter" | "drop") => {
        await input.evaluate(
          (element, values) => {
            const file = new File([values.original], values.filename, {
              type: "text/csv",
            });
            const dataTransfer = new DataTransfer();
            dataTransfer.items.add(file);
            const rect = element.closest(".composer")!.getBoundingClientRect();
            element.dispatchEvent(
              new DragEvent(values.name, {
                bubbles: true,
                cancelable: true,
                dataTransfer,
                clientX: rect.left + rect.width / 4,
                clientY: rect.top + rect.height / 2,
              }),
            );
          },
          { name, original, filename },
        );
      };
      await drop("dragenter");
      await expect(
        page.getByText("供 AI 读取本地文件", { exact: true }),
      ).toBeVisible();
      await expect(page.getByText("上传到会话", { exact: true })).toBeVisible();
      await expect(
        page.getByText("完整文件将保存为消息附件", { exact: true }),
      ).toBeVisible();
      await expect(
        page.getByText("文件仅暂存在当前浏览器", { exact: true }),
      ).toBeVisible();
      const screenshotDir = process.env.MORPHZ_BROWSER_EDGE_SCREENSHOTS;
      if (screenshotDir) {
        await page.screenshot({
          path: join(screenshotDir, "browser-edge-drag-wide.png"),
        });
        await page.setViewportSize({ width: 430, height: 820 });
        await drop("dragenter");
        await page.screenshot({
          path: join(screenshotDir, "browser-edge-drag-narrow.png"),
        });
        await page.setViewportSize({ width: 1280, height: 820 });
      }
      await drop("drop");
      await expect(page.getByText(filename, { exact: true })).toBeVisible();
      await expect(input).toHaveValue(inputText);
      assert.deepEqual(uploaded, []);
      await input.press("Enter");
      await expect
        .poll(() => Boolean(reference), { timeout: 30_000 })
        .toEqual(true);
      await expect(
        page.getByText("BROWSER_EDGE_STATS_COMPLETE", { exact: true }).last(),
      ).toBeVisible({ timeout: 35_000 });
      const jobs = fixture.sql<{ status: string; output: string }>(
        "SELECT status, output FROM edge_execution_commands WHERE provider_node_id = ? AND tool_name = ?",
        reference!.targetId,
        "browser_csv_stats",
      );
      assert.equal(jobs.length, 1);
      assert.equal(jobs[0]?.status, "succeeded");
      assert.deepEqual(JSON.parse(jobs[0]!.output), {
        rows: 2,
        columns: 2,
        sum_column: "金额",
        sum: 8,
        numeric_values: 2,
      });
      assert.deepEqual(uploaded, []);
      assert.doesNotMatch(
        JSON.stringify(fixture.requests),
        /BROWSER_RAW_(?:FIRST|SECOND)_CELL/u,
      );
      const idleClaims = claims;
      if (screenshotDir)
        await page.screenshot({
          path: join(screenshotDir, "browser-edge-history.png"),
        });
      await page
        .getByRole("button", { name: new RegExp(filename, "u") })
        .click();
      await expect(
        page
          .getByRole("dialog", { name: filename })
          .getByText(/BROWSER_RAW_FIRST_CELL/),
      ).toBeVisible();
      await page.keyboard.press("Escape");
      const profile = await browser.newContext();
      const otherDevice = await profile.newPage();
      await otherDevice.goto(fixture.origin);
      await otherDevice
        .getByRole("navigation", { name: "主导航" })
        .getByRole("button", { name: "对话", exact: true })
        .click();
      await otherDevice
        .getByRole("button", { name: new RegExp(filename, "u") })
        .click();
      await expect(
        otherDevice
          .getByRole("dialog")
          .getByText("请在保存文件的原浏览器打开。"),
      ).toBeVisible();
      await profile.close();
      // Include one connection-heartbeat interval, and keep the observed Task
      // inbox untouched throughout a healthy idle period.
      await page.waitForTimeout(16_000);
      assert.equal(claims, idleClaims);

      const follower = await context.newPage();
      const mountWire: string[] = [];
      follower.on("response", (response) => {
        if (!mountedPath) return;
        const path = new URL(response.url()).pathname;
        if (path.includes("/jobs/"))
          mountWire.push(path.split("/").at(-1) + ":" + response.status());
      });
      let wakeups = 0;
      let transfers = 0;
      follower.on("request", (request) => {
        if (request.url().endsWith("/jobs/wakeups")) wakeups++;
        if (
          request.method() === "PUT" &&
          request.url().endsWith("/artifact/upload")
        )
          transfers++;
      });
      await follower.goto(fixture.origin);
      await follower
        .getByRole("navigation", { name: "主导航" })
        .getByRole("button", { name: "对话", exact: true })
        .click();
      await expect(follower.getByText(filename, { exact: true })).toBeVisible();
      assert.equal(wakeups, 0);
      await page.close();
      await expect.poll(() => wakeups, { timeout: 3_000 }).toBe(1);
      const followerInput = follower.getByLabel("AI 输入内容");
      await followerInput.fill(transferText);
      await followerInput.press("Enter");
      await openExecutionPanel(follower);
      await follower.getByRole("tab", { name: "授权", exact: true }).click();
      const allow = follower
        .getByRole("tabpanel", { name: "授权", exact: true })
        .getByRole("button", { name: "仅允许这一次", exact: true });
      await expect(allow).toBeVisible({ timeout: 20_000 });
      assert.equal(transfers, 0);
      assert.equal(existsSync(transferredPath), false);
      await allow.click();
      await expect
        .poll(() => existsSync(transferredPath), { timeout: 20_000 })
        .toBe(true);
      assert.equal(readFileSync(transferredPath, "utf8"), original);
      assert.equal(transfers, 1);
      await expect(
        follower
          .getByText("BROWSER_EDGE_TRANSFER_COMPLETE", { exact: true })
          .last(),
      ).toBeVisible();
      await followerInput.fill(returnText);
      await followerInput.press("Enter");
      await expect(allow).toBeVisible({ timeout: 15_000 });
      await allow.click();
      await follower
        .getByRole("button", { name: "打开取回的文件", exact: true })
        .click({ timeout: 20_000 });
      await expect(
        follower
          .getByRole("dialog", { name: "from-cloud.csv" })
          .getByText(/BROWSER_RAW_FIRST_CELL/),
      ).toBeVisible();
      await follower.keyboard.press("Escape");

      await follower
        .getByRole("button", { name: "新建或添加", exact: true })
        .click();
      await follower
        .getByRole("button", { name: "使用浏览器工作区", exact: true })
        .click();
      follower.on("request", (request) => {
        if (new URL(request.url()).pathname === "/api/platform/messages") {
          const operation = request.postDataJSON()?.operation;
          const refs = executionFilesSchema.safeParse(
            operation?.executionFiles,
          ).data;
          const work = refs?.find((file) => file.kind === "browser-workspace");
          if (operation?.body === namedText) namedTarget = work?.targetId ?? "";
          else workspaceTarget = work?.targetId ?? workspaceTarget;
          if (operation?.body === mountedText) mountedPath = work?.path ?? "";
        }
      });
      await followerInput.fill(writeText);
      await followerInput.press("Enter");
      await follower
        .getByRole("button", { name: "打开浏览器报告", exact: true })
        .click({ timeout: 20_000 });
      const iframe = follower.frameLocator("iframe.html-preview-frame");
      await expect(
        iframe.getByRole("heading", { name: "浏览器工作区输出" }),
      ).toBeVisible();
      await expect(
        iframe.getByText("UNSAFE_SCRIPT_RAN", { exact: true }),
      ).toHaveCount(0);
      assert.equal(workspaceTarget, reference!.targetId);
      await follower.keyboard.press("Escape");
      await followerInput.fill(editText);
      await followerInput.press("Enter");
      await follower
        .getByRole("button", { name: "打开修改后的报告", exact: true })
        .click({ timeout: 20_000 });
      await expect(
        iframe.getByRole("heading", { name: "浏览器工作区修改后" }),
      ).toBeVisible();
      await follower.keyboard.press("Escape");
      const fileOperations = fixture.sql<{
        tool_name: string;
        status: string;
        output: string;
      }>(
        "SELECT tool_name, status, output FROM edge_execution_commands WHERE provider_node_id = ? AND tool_name IN ('list_files', 'read', 'edit')",
        workspaceTarget,
      );
      assert.equal(fileOperations.length, 3);
      assert(
        fileOperations.every((operation) => operation.status === "succeeded"),
      );
      assert.deepEqual(
        JSON.parse(
          fileOperations.find(
            (operation) => operation.tool_name === "list_files",
          )!.output,
        ).entries,
        [{ path: outputPath, kind: "file" }],
      );

      await follower
        .getByRole("button", { name: "新建或添加", exact: true })
        .click();
      await follower
        .getByRole("button", { name: "连接本机文件夹", exact: true })
        .click();
      await expect(
        follower.getByText("fixture-mount", { exact: true }),
      ).toBeVisible();
      await followerInput.fill(mountedText);
      await followerInput.press("Enter");
      await expect
        .poll(
          () => {
            if (!mountedPath)
              return { mountedPath: false, status: "pending submission" };
            const rows = fixture.sql<{
              status: string;
              error: string | null;
              revision: number;
              side_effect_started_at: string | null;
            }>(
              "SELECT status, error, revision, side_effect_started_at FROM edge_execution_commands WHERE provider_node_id = ? AND tool_name = 'write' AND arguments LIKE ?",
              workspaceTarget,
              "%" + mountedPath + "%",
            );
            return {
              mountedPath: true,
              status: rows[0]?.status ?? "pending command",
              error: rows[0]?.error,
              revision: rows[0]?.revision,
              effects: Boolean(rows[0]?.side_effect_started_at),
              wire: mountWire,
            };
          },
          { timeout: 15_000 },
        )
        .toMatchObject({ mountedPath: true, status: "succeeded" });
      await expect(
        follower.getByText("BROWSER_EDGE_MOUNTED", { exact: true }).last(),
      ).toBeVisible({ timeout: 15_000 });
      const localContent = await follower.evaluate(async () => {
        const root = await navigator.storage.getDirectory();
        const selected = await root.getDirectoryHandle("fixture-mount");
        return (
          await (await selected.getFileHandle("report.txt")).getFile()
        ).text();
      });
      assert.equal(localContent, "浏览器本地文件夹文件");

      const projectTitle = "浏览器节点首发验证";
      const boot = (await (
        await follower.request.get(fixture.origin + "/api/platform/bootstrap")
      ).json()) as { csrfToken: string };
      const project = await follower.request.post(
        fixture.origin + "/api/platform/projects",
        {
          headers: { Origin: fixture.origin, "x-morphz-token": boot.csrfToken },
          data: {
            commandId: randomUUID(),
            projectId: "test_browser_edge_" + randomUUID().replaceAll("-", ""),
            title: projectTitle,
          },
        },
      );
      assert(project.ok(), await project.text());
      await follower.reload();
      await follower
        .getByRole("button", {
          name: "新建项目对话：" + projectTitle,
          exact: true,
        })
        .click();
      await follower
        .getByRole("button", { name: "新建或添加", exact: true })
        .click();
      await follower
        .getByRole("button", { name: "使用浏览器工作区", exact: true })
        .click();
      await follower.getByLabel("AI 输入内容").fill(namedText);
      await follower.getByLabel("AI 输入内容").press("Enter");
      await expect(
        follower.getByText("BROWSER_EDGE_NAMED", { exact: true }).last(),
      ).toBeVisible({ timeout: 20_000 });
      assert.match(namedTarget, /^browser-edge-/u);
      assert.notEqual(namedTarget, workspaceTarget);
    } finally {
      await browser.close();
      await fixture.close();
    }
  },
);

test(
  "Native Desktop stages an actual disk path, handles an offline node, and converts only after explicit upload",
  {
    skip: process.env.MORPHZ_BROWSER_EDGE_E2E !== "1",
    timeout: 70_000,
  },
  async () => {
    const fixture = await profileActualTransportFixture({
      localModelManagement: true,
    });
    const root = realpathSync(
      mkdtempSync(join(tmpdir(), "morphz-embedded-electron-")),
    );
    const isolatedEnv = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !key.startsWith("MORPHZ") && key !== "ELECTRON_RUN_AS_NODE",
      ),
    );
    const directory = join(root, "data");
    mkdirSync(directory, { mode: 0o700 });
    copyFileSync(
      join(fixture.runtimeRoot, "../host-control/runtime.json"),
      join(directory, "runtime.json"),
    );
    const name = "TEST-本机引用.txt";
    const path = join(root, name);
    writeFileSync(path, "TEST existing local bytes");
    let app: Awaited<ReturnType<typeof _electron.launch>> | undefined;
    let closedRuntime = false;
    try {
      app = await _electron.launch({
        args: ["tests/fixtures/production-desktop-entry.cjs"],
        env: {
          ...isolatedEnv,
          MORPHZ_APP_EMBEDDED_FIXTURE: root,
          MORPHZ_APP_DISABLE_MANAGED_RUNTIME: "1",
          MORPHZ_APP_ENV_FILE: "",
        },
      });
      await expect
        .poll(
          () => app!.windows().some((page) => page.url() === "morphz://app/"),
          {
            timeout: 20_000,
          },
        )
        .toBe(true);
      const page = app
        .windows()
        .find((window) => window.url() === "morphz://app/")!;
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
      await expect
        .poll(async () =>
          page.evaluate(async () => {
            const reply = await window.morphzDesktop!.application!.invoke({
              id: crypto.randomUUID(),
              method: "platform.bootstrap",
            });
            return (
              reply.ok &&
              (reply.value as { capabilities: { browserEdge: boolean } })
                .capabilities.browserEdge
            );
          }),
        )
        .toBe(true);
      const input = page.getByLabel("AI 输入内容");
      await input.fill("TEST 未发送的草稿。");
      const local = page.getByRole("button", { name: "移除文件 " + name });
      const uploaded = page.getByRole("button", { name: "移除附件 " + name });
      await page.evaluate(() => {
        const input = document.createElement("input");
        input.type = "file";
        input.id = "fixture-native-source";
        input.hidden = true;
        document.body.append(input);
      });
      await page.locator("#fixture-native-source").setInputFiles(path);
      async function drag(event: "dragenter" | "drop") {
        const result = await input.evaluate((element, type) => {
          const source = document.querySelector<HTMLInputElement>(
            "#fixture-native-source",
          )!;
          const dataTransfer = new DataTransfer();
          dataTransfer.items.add(source.files![0]!);
          return !element.dispatchEvent(
            new DragEvent(type, {
              dataTransfer,
              bubbles: true,
              cancelable: true,
            }),
          );
        }, event);
        assert.equal(result, true);
      }
      const screenshotDir = process.env.MORPHZ_BROWSER_EDGE_SCREENSHOTS;
      if (screenshotDir) {
        await page
          .getByRole("button", { name: "外观设置", exact: true })
          .click();
        await page.getByRole("button", { name: "暗色", exact: true }).click();
        await page.keyboard.press("Escape");
        await expect(page.locator(".app")).toHaveAttribute(
          "data-appearance",
          "dark",
        );
        await input.focus();
      }
      await drag("dragenter");
      await expect(page.locator(".composer-drop-hint-local")).toHaveAttribute(
        "data-current",
        "true",
      );
      await expect(
        page.getByText("只添加文件路径，原文件留在本机", { exact: true }),
      ).toBeVisible();
      if (screenshotDir) {
        await page.screenshot({
          path: join(screenshotDir, "desktop-local-drop.png"),
          animations: "disabled",
          scale: "css",
        });
      }
      await drag("drop");
      await expect(local).toBeVisible();
      await expect(uploaded).toHaveCount(0);
      await local.click();

      const plus = page.getByRole("button", {
        name: "新建或添加",
        exact: true,
      });
      async function chooseLocal() {
        await plus.click();
        const chosen = page.waitForEvent("filechooser");
        await page
          .getByRole("button", { name: "供 AI 读取本地文件", exact: true })
          .click();
        await (await chosen).setFiles(path);
      }
      await chooseLocal();
      await expect(local).toBeVisible();
      await expect(uploaded).toHaveCount(0);
      await expect(input).toHaveValue("TEST 未发送的草稿。");
      if (screenshotDir) {
        await input.focus();
        await page.screenshot({
          path: join(screenshotDir, "desktop-local-file.png"),
          animations: "disabled",
          scale: "css",
        });
      }
      await page.reload();
      const convert = page.getByRole("button", { name: "转为附件 " + name });
      await expect(convert).toBeVisible();
      renameSync(path, path + ".moved");
      await convert.click();
      await expect(page.getByRole("alert")).toContainText("请重新添加");
      await expect(convert).toBeEnabled();
      await expect(uploaded).toHaveCount(0);
      renameSync(path + ".moved", path);
      await convert.click();
      await expect(uploaded).toHaveCount(1);
      await expect(local).toHaveCount(0);
      await expect(input).toHaveValue("TEST 未发送的草稿。");
      await page.getByRole("button", { name: "预览附件 " + name }).click();
      await expect(
        page.getByText("TEST existing local bytes", { exact: true }),
      ).toBeVisible();
      await page.keyboard.press("Escape");

      closedRuntime = true;
      await fixture.close();
      await chooseLocal();
      await expect(page.getByRole("alert")).toContainText("本机执行节点未连接");
      await expect(local).toHaveCount(0);
      await expect(uploaded).toHaveCount(1);
      await expect(input).toHaveValue("TEST 未发送的草稿。");
    } finally {
      await app?.close();
      if (!closedRuntime) await fixture.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
);
