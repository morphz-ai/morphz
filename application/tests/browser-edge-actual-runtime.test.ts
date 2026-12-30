import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID, X509Certificate } from "node:crypto";
import {
  createServer as createHttpServer,
  type RequestListener,
} from "node:http";
import { connect } from "node:net";
import { createServer as createHttpsServer } from "node:https";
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
import { join, sep } from "node:path";
import test from "node:test";
import {
  _electron,
  chromium,
  expect,
  webkit,
  type Page,
} from "@playwright/test";
import {
  executionFilesSchema,
  importedFilePath,
  type ExecutionFile,
} from "../packages/core/src/execution-files.js";
import { profileActualTransportFixture } from "./profile-actual-transport-fixture.js";
import { openExecutionPanel } from "./interaction-helpers.js";

const previewDomain = "morphzusercontent.com";
// Bounded memory, copies declared input 0 to declared output 0, returns 8.
const fixtureWasm =
  "AGFzbQEAAAABEwNgBH9+f38Bf2ADf39/AGAAAX8CKwIGbW9ycGh6CnJlYWRfaW5wdXQAAAZtb3JwaHoMd3JpdGVfb3V0cHV0AAEDAgECBQQBAQECBxACBm1lbW9yeQIAA3J1bgACCh0BGwEBf0EAQgBBAEGAAhAAIQBBAEEAIAAQAUEICw==";

async function openPreviewFixture(directory: string, parentOrigin: string) {
  const key = join(directory, "preview-key.pem");
  const cert = join(directory, "preview-cert.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=*." + previewDomain,
      "-addext",
      "subjectAltName=DNS:*." + previewDomain,
      "-keyout",
      key,
      "-out",
      cert,
    ],
    { stdio: "ignore" },
  );
  const certificate = readFileSync(cert);
  const spki = new X509Certificate(certificate).publicKey.export({
    format: "der",
    type: "spki",
  });
  const {
    createPreviewHandler,
  }: {
    createPreviewHandler(options: {
      parentOrigins: string[];
    }): Promise<RequestListener>;
  } = await import(
    new URL("../apps/preview-host/server.mjs", import.meta.url).href
  );
  const handler = await createPreviewHandler({ parentOrigins: [parentOrigin] });
  const network: {
    path: string | undefined;
    host: string | undefined;
    method: string | undefined;
  }[] = [];
  const server = createHttpsServer(
    { key: readFileSync(key), cert: certificate },
    (request, response) => {
      network.push({
        path: request.url,
        host: request.headers.host,
        method: request.method,
      });
      handler(request, response);
    },
  );
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  assert(address && typeof address !== "string");
  // Proxy only these fixture hostnames to the loopback server. This keeps
  // the production HTTPS origin and CSP without binding a privileged port.
  const proxy = createHttpServer((_, response) =>
    response.writeHead(404).end(),
  );
  const tunnels = new Set<import("node:stream").Duplex>();
  proxy.on("connect", (request, socket, head) => {
    if (
      !/^p-[a-f0-9]{32}\.morphzusercontent\.com:443$/u.test(request.url ?? "")
    ) {
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    tunnels.add(socket);
    const upstream = connect(address.port, "127.0.0.1", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    });
    socket.on("close", () => {
      tunnels.delete(socket);
      upstream.destroy();
    });
    socket.on("error", () => upstream.destroy());
    upstream.on("error", () => socket.destroy());
  });
  await new Promise<void>((done) => proxy.listen(0, "127.0.0.1", done));
  const proxyAddress = proxy.address();
  assert(proxyAddress && typeof proxyAddress !== "string");
  return {
    network,
    args: [
      `--proxy-server=http://127.0.0.1:${proxyAddress.port}`,
      "--ignore-certificate-errors-spki-list=" +
        createHash("sha256").update(spki).digest("base64"),
    ],
    async close() {
      for (const socket of tunnels) socket.destroy();
      proxy.closeAllConnections();
      server.closeAllConnections();
      await Promise.all(
        [proxy, server].map(
          (listener) =>
            new Promise<void>((done) => listener.close(() => done())),
        ),
      );
    },
  };
}

test(
  "Browser Edge stages locally, survives a tab handoff, and transfers only after approval",
  {
    skip: process.env.MORPHZ_BROWSER_EDGE_E2E !== "1",
    timeout: 125_000,
  },
  async () => {
    const inputText = "统计这份文件的金额列。";
    const transferText = "把同一份文件发到沙盒。";
    const returnText = "把沙盒文件取回浏览器。";
    const filename = "browser-edge-验收.csv";
    const moduleName = "browser-program.wasm";
    const previewText = "打开报告的互动预览。";
    const wasmText = "执行浏览器工作区里的 WebAssembly。";
    const wasmPreviewText = "打开 WebAssembly 复制出的文件。";
    const cancelText = "启动用来验收停止功能的计算。";
    const outsidePreviewPath = "/api/browser-preview-should-not-connect";
    let reportPath = "";
    let reportLinked = false;
    let wasmIssued = false;
    let cancelIssued = false;
    let wasmDelivery = false;
    let wasmOutput = "";
    let wasmLinked = false;
    let wasmSource: Extract<ExecutionFile, { kind: "browser" }> | undefined;
    let forbiddenPreviewRequests = 0;
    const programSource = `
      const decoder = new TextDecoder();
      const content = decoder.decode(files.read("csv", 0, 13), { stream: true }) +
        decoder.decode(files.read("csv", 13, files.size("csv")));
      const rows = content.trim().split(/\\r?\\n/).slice(1);
      const sum = rows.reduce((total, row) => total + Number(row.split(",")[1]), 0);
      files.write("index.html", '<link rel="stylesheet" href="./style.css"><h1>浏览器统计报告</h1><button>查看金额</button><p id="total"></p><script type="module" src="./report.js"></script>');
      files.write("style.css", "h1 { color: rgb(21, 94, 117); }");
      files.write("report.js", \`
        import { label } from "./data/label.js";
        const total = document.querySelector("#total");
        let isIsolated = false;
        try { void top.document; } catch { isIsolated = true; }
        total.textContent = isIsolated ? "未读取金额" : "unexpected parent access";
        document.querySelector("button").addEventListener("click", async () => {
          const data = await fetch("./data/summary.json").then((r) => r.json());
          const refused = await fetch("./data/%2fblocked.json").then((r) => r.status === 404);
          total.textContent = label + data.sum + (refused ? "" : " unexpected file access");
        });
      \`);
      files.write("data/label.js", 'export const label = "总金额 ";');
      files.write("data/summary.json", JSON.stringify({ sum }));
      ({ sum, rows: rows.length, network: typeof fetch, host: typeof navigator });
    `;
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
                name: "read",
                arguments: {
                  target: workspaceTarget,
                  path: "/workspace",
                  view: "entries",
                  select: { glob: "*.html", recursive: true },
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
        if (
          !reportLinked &&
          reportPath &&
          reference &&
          messages.includes(previewText)
        ) {
          reportLinked = true;
          return {
            text: `[打开互动报告](morphz://file/${reference.targetId}?path=${encodeURIComponent(reportPath)})`,
          };
        }
        if (
          !wasmLinked &&
          wasmOutput &&
          reference &&
          messages.includes(wasmPreviewText)
        ) {
          wasmLinked = true;
          return {
            text: `[打开 WASM 产物](morphz://file/${reference.targetId}?path=${encodeURIComponent(wasmOutput)})`,
          };
        }
        if (
          !wasmIssued &&
          wasmSource &&
          reference &&
          messages.includes(wasmText)
        ) {
          wasmIssued = true;
          return {
            name: "run_program",
            arguments: {
              target: wasmSource.targetId,
              language: "wasm",
              module_path: importedFilePath(wasmSource),
              inputs: [{ name: "csv", path: importedFilePath(reference) }],
              outputs: ["copy.csv"],
            },
          };
        }
        if (!cancelIssued && reference && messages.includes(cancelText)) {
          cancelIssued = true;
          return {
            name: "run_program",
            arguments: {
              target: reference.targetId,
              language: "javascript",
              source:
                'files.write("unpublished.txt", "must not commit"); while (true) {}',
              outputs: ["unpublished.txt"],
            },
          };
        }
        if (!issued && reference && messages.includes(inputText)) {
          issued = true;
          return {
            name: "run_program",
            arguments: {
              target: reference.targetId,
              language: "javascript",
              source: programSource,
              inputs: [{ name: "csv", path: importedFilePath(reference) }],
              outputs: [
                "index.html",
                "style.css",
                "report.js",
                "data/label.js",
                "data/summary.json",
              ],
            },
          };
        }
        if (wasmIssued && !wasmDelivery && messages.includes(wasmText)) {
          wasmDelivery = true;
          return { text: "BROWSER_EDGE_WASM_COMPLETE" };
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
    const previewHost = await openPreviewFixture(
      fixture.runtimeRoot,
      fixture.origin,
    );
    const browser = await chromium.launch({ args: previewHost.args });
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
      const previewReads: string[] = [];
      const uploaded: string[] = [];
      page.on("request", (request) => {
        const url = new URL(request.url());
        if (
          url.hostname.endsWith("." + previewDomain) &&
          url.pathname.startsWith("/content/")
        )
          previewReads.push(url.pathname);
        if (url.pathname === outsidePreviewPath) forbiddenPreviewRequests++;
        if (request.method() !== "POST") return;
        const path = new URL(request.url()).pathname;
        if (path.includes("/attachments")) uploaded.push(path);
        if (path.endsWith("/jobs/claim")) claims++;
        if (path === "/api/platform/messages") {
          const operation = request.postDataJSON()?.operation;
          for (const file of executionFilesSchema.safeParse(
            operation?.executionFiles,
          ).data ?? []) {
            if (file.kind !== "browser") continue;
            if (file.name === filename) reference = file;
            if (file.name === moduleName) wasmSource = file;
          }
        }
      });
      await page.goto(fixture.origin);
      await page
        .getByRole("navigation", { name: "主导航" })
        .getByRole("button", { name: "对话", exact: true })
        .click();
      const input = page.getByLabel("AI 输入内容");
      await expect(input).toBeVisible({ timeout: 20_000 });
      // A previous attachment only selects its node for that request. These
      // follow-ups have no files and must bind their own thread to this browser.
      const selectBrowser = async (owner: typeof page) => {
        const selector = owner.getByRole("button", {
          name: "默认执行节点",
          exact: true,
        });
        await selector.click();
        await owner
          .getByRole("menuitemradio", { name: "当前浏览器", exact: true })
          .click();
        await expect(selector).toContainText("当前浏览器");
      };
      await input.fill(inputText);
      const drop = async (
        name: "dragenter" | "drop",
        data = {
          filename,
          bytes: Array.from(Buffer.from(original)),
          type: "text/csv",
        },
      ) => {
        await input.evaluate(
          (element, values) => {
            const file = new File(
              [new Uint8Array(values.bytes)],
              values.filename,
              {
                type: values.type,
              },
            );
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
          { name, ...data },
        );
      };
      await drop("dragenter");
      await expect(
        page.getByText("访问本地文件或文件夹", { exact: true }),
      ).toBeVisible();
      await expect(page.getByText("上传到会话", { exact: true })).toBeVisible();
      await expect(
        page.getByText("完整文件将保存为消息附件", { exact: true }),
      ).toBeVisible();
      await expect(
        page.getByText("文件暂存在浏览器，文件夹按需读取", { exact: true }),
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
        "run_program",
      );
      assert.equal(jobs.length, 1);
      assert.equal(jobs[0]?.status, "succeeded");
      const report = JSON.parse(jobs[0]!.output) as {
        summary: string;
        directory: string;
        files: { path: string }[];
      };
      assert.deepEqual(JSON.parse(report.summary), {
        sum: 8,
        rows: 2,
        network: "function",
        host: "undefined",
      });
      assert.equal(report.files.length, 5);
      reportPath = report.directory + "/index.html";
      assert.deepEqual(uploaded, []);
      assert.doesNotMatch(
        JSON.stringify(fixture.requests),
        /BROWSER_RAW_(?:FIRST|SECOND)_CELL/u,
      );
      assert.equal(previewHost.network.length, 0);
      await input.fill(previewText);
      await input.press("Enter");
      const reportLink = publishedFileLink(page, "打开互动报告");
      const dialog = page.getByRole("dialog", { name: "index.html" });
      const preview = dialog
        .frameLocator('iframe[title="index.html"]')
        .frameLocator('iframe[title="文件预览"]');
      const heading = preview.getByRole("heading", { name: "浏览器统计报告" });
      const previewDiagnostics: string[] = [];
      page.on("requestfailed", (request) => {
        if (request.url().includes(previewDomain))
          previewDiagnostics.push(request.failure()?.errorText ?? "failed");
      });
      page.on("console", (message) => {
        if (message.location().url.includes(previewDomain))
          previewDiagnostics.push(message.text().slice(0, 300));
      });
      try {
        // Let the conversation react to the pointer before targeting the
        // button. Hover can reveal message actions and shift the hit area.
        await reportLink.hover();
        await reportLink.click();
        await expect(heading).toBeVisible({ timeout: 12_000 });
      } catch (error) {
        console.error(
          JSON.stringify({
            publishedLinks: await reportLink.count(),
            dialogVisible: await dialog.isVisible(),
            previewFrames: await dialog.locator("iframe").count(),
            fallbackVisible: await dialog
              .getByText("互动预览暂不可用，已显示静态内容。", { exact: true })
              .isVisible(),
            previewNetwork: previewHost.network,
            previewDiagnostics,
          }),
        );
        throw error;
      }
      await expect(heading).toHaveCSS("color", "rgb(21, 94, 117)");
      await expect(preview.getByText("未读取金额")).toBeVisible();
      assert(!previewReads.includes("/content/data/summary.json"));
      await preview.getByRole("button", { name: "查看金额" }).click();
      await expect(preview.getByText("总金额 8")).toBeVisible();
      assert(previewReads.includes("/content/data/summary.json"));
      // A synthetic blocked request only to this isolated test app.
      assert.equal(
        await preview.locator("body").evaluate(async (_, target) => {
          try {
            await fetch(target);
            return false;
          } catch {
            return true;
          }
        }, fixture.origin + outsidePreviewPath),
        true,
      );
      assert.equal(forbiddenPreviewRequests, 0);
      assert(previewHost.network.some(({ path }) => path === "/worker.js"));
      assert(
        previewHost.network.every(
          ({ path, method }) =>
            method === "GET" &&
            ["/", "/shell.js", "/shell.css", "/worker.js"].includes(path ?? ""),
        ),
        JSON.stringify(previewHost.network),
      );
      const firstHost = previewHost.network[0]?.host;
      if (screenshotDir) {
        await page.screenshot({
          path: join(screenshotDir, "browser-edge-interactive-preview.png"),
        });
        await page.setViewportSize({ width: 430, height: 820 });
        await expect(preview.getByText("总金额 8")).toBeVisible();
        await page.screenshot({
          path: join(
            screenshotDir,
            "browser-edge-interactive-preview-narrow.png",
          ),
        });
        await page.setViewportSize({ width: 1280, height: 820 });
      }
      await page
        .getByRole("dialog", { name: "index.html" })
        .getByRole("button", { name: "关闭", exact: true })
        .first()
        .click();
      await reportLink.click();
      await expect(heading).toBeVisible({ timeout: 12_000 });
      assert(previewHost.network.some(({ host }) => host !== firstHost));
      await page
        .getByRole("dialog", { name: "index.html" })
        .getByRole("button", { name: "关闭", exact: true })
        .first()
        .click();

      const shellUrl = (url: URL) =>
        url.hostname.endsWith("." + previewDomain) && url.pathname === "/";
      const requestedFallbackDocuments: string[] = [];
      const watchFallback = (request: import("@playwright/test").Request) => {
        const path = new URL(request.url()).pathname;
        if (path === "/html-preview-frame.html" || path.startsWith("/content/"))
          requestedFallbackDocuments.push(path);
      };
      await page.route(shellUrl, (route) => route.abort());
      page.on("request", watchFallback);
      await page.setViewportSize({ width: 393, height: 852 });
      await reportLink.click();
      await expect(
        dialog.getByText("互动预览暂不可用，已显示静态内容。", { exact: true }),
      ).toBeVisible({ timeout: 12_000 });
      await expect(
        dialog.frameLocator("iframe[srcdoc]").getByRole("heading", {
          name: "浏览器统计报告",
        }),
      ).toBeVisible();
      assert.deepEqual(requestedFallbackDocuments, []);
      if (screenshotDir) {
        await page.screenshot({
          path: join(screenshotDir, "browser-preview-static-mobile.png"),
        });
      }
      await dialog
        .getByRole("button", { name: "关闭", exact: true })
        .first()
        .click();
      page.off("request", watchFallback);
      await page.unroute(shellUrl);
      await page.setViewportSize({ width: 1280, height: 820 });

      await input.fill(wasmText);
      await drop("drop", {
        filename: moduleName,
        bytes: Array.from(Buffer.from(fixtureWasm, "base64")),
        type: "application/wasm",
      });
      await expect(page.getByText(moduleName, { exact: true })).toBeVisible();
      await input.press("Enter");
      const programJobs = (needle: string) =>
        fixture.sql<{
          job_id: string;
          status: string;
          output: string | null;
          error: string | null;
          side_effect_started_at: string | null;
        }>(
          "SELECT job_id, status, output, error, side_effect_started_at FROM edge_execution_commands WHERE provider_node_id = ? AND tool_name = 'run_program' AND arguments LIKE ?",
          reference!.targetId,
          "%" + needle + "%",
        );
      await expect
        .poll(() => programJobs("copy.csv")[0], { timeout: 15_000 })
        .toMatchObject({ status: "succeeded" });
      const wasm = JSON.parse(programJobs("copy.csv")[0]!.output!);
      assert.equal(wasm.summary, "8");
      assert.deepEqual(wasm.files, [
        {
          path: wasm.directory + "/copy.csv",
          bytes: Buffer.byteLength(original),
          sha256: createHash("sha256").update(original).digest("hex"),
        },
      ]);
      // Let the existing turn finish before starting the next execution.
      await expect(
        page.getByText("BROWSER_EDGE_WASM_COMPLETE", { exact: true }),
      ).toBeVisible();
      wasmOutput = wasm.directory + "/copy.csv";
      await input.fill(wasmPreviewText);
      await input.press("Enter");
      await publishedFileLink(page, "打开 WASM 产物").click();
      await expect(
        page.getByRole("dialog", { name: "copy.csv" }).locator("pre"),
      ).toHaveText(original.trim());
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog", { name: "copy.csv" })).toBeHidden();

      await selectBrowser(page);
      await input.fill(cancelText);
      await input.press("Enter");
      await expect(input).toHaveValue("");
      await expect.poll(() => cancelIssued).toBe(true);
      await expect
        .poll(() => programJobs("unpublished.txt")[0]?.status, {
          timeout: 9_000,
        })
        .toEqual("claimed");
      const running = programJobs("unpublished.txt")[0]!;
      const execution = fixture.sql<{ revision: number }>(
        "SELECT revision FROM execution_jobs WHERE id = ?",
        running.job_id,
      )[0]!;
      // Cancellation commits before the worker receives /finish and drains
      // the ready notification. Arm before cancelling so a fast drain counts.
      const jobsPath = `/api/platform/browser-edge/nodes/${reference!.targetId}/jobs/`;
      let cancellationAcknowledged = false;
      const drained = page.waitForResponse((response) => {
        const path = new URL(response.url()).pathname;
        if (path === jobsPath + running.job_id + "/finish" && response.ok())
          cancellationAcknowledged = true;
        return (
          cancellationAcknowledged &&
          path === jobsPath + "claim" &&
          response.status() === 204
        );
      });
      const cancel = await fixture.cancelJob(
        running.job_id,
        execution.revision,
      );
      assert(cancel.ok, await cancel.text());
      await expect
        .poll(() => programJobs("unpublished.txt")[0], { timeout: 4_000 })
        .toMatchObject({
          status: "cancelled",
          output: null,
          side_effect_started_at: null,
        });
      assert.deepEqual(uploaded, []);
      await drained;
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
      await publishedFileLink(follower, "打开取回的文件").click({
        timeout: 20_000,
      });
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
      await publishedFileLink(follower, "打开浏览器报告").click({
        timeout: 20_000,
      });
      const reportDialog = follower.getByRole("dialog", {
        name: "browser-report.html",
        exact: true,
      });
      // The local file read finishes asynchronously, before the frame mounts.
      await expect(reportDialog).toBeVisible({ timeout: 12_000 });
      const iframe = reportDialog.frameLocator("iframe.html-preview-frame");
      await expect(
        iframe.getByRole("heading", { name: "浏览器工作区输出" }),
      ).toBeVisible();
      await expect(
        iframe.getByText("UNSAFE_SCRIPT_RAN", { exact: true }),
      ).toHaveCount(0);
      assert.equal(workspaceTarget, reference!.targetId);
      await follower.keyboard.press("Escape");
      await expect(reportDialog).toBeHidden();
      await selectBrowser(follower);
      await followerInput.fill(editText);
      await followerInput.press("Enter");
      await publishedFileLink(follower, "打开修改后的报告").click({
        timeout: 20_000,
      });
      const fileOperations = fixture.sql<{
        tool_name: string;
        status: string;
        output: string;
      }>(
        "SELECT tool_name, status, output FROM edge_execution_commands WHERE provider_node_id = ? AND tool_name IN ('read', 'edit')",
        workspaceTarget,
      );
      assert.equal(fileOperations.length, 3);
      assert.deepEqual(
        fileOperations
          .map(({ tool_name, status }) => [tool_name, status])
          .sort(),
        [
          ["edit", "succeeded"],
          ["read", "succeeded"],
          ["read", "succeeded"],
        ],
      );
      const edited = fileOperations.find(
        (entry) => entry.tool_name === "edit",
      )!;
      assert.equal(
        JSON.parse(edited.output).sha256,
        createHash("sha256")
          .update(htmlSource.replace("浏览器工作区输出", "浏览器工作区修改后"))
          .digest("hex"),
      );
      await expect(reportDialog).toBeVisible({ timeout: 12_000 });
      await expect(
        iframe.getByRole("heading", { name: "浏览器工作区修改后" }),
      ).toBeVisible();
      await follower.keyboard.press("Escape");
      await expect(reportDialog).toBeHidden();
      assert.deepEqual(
        fileOperations
          .filter((operation) => operation.tool_name === "read" && operation.output.includes('"entries"'))
          .flatMap((operation) => JSON.parse(operation.output).content.entries)
          .map((entry) => entry.ref.id),
        [outputPath],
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
      await follower.getByRole("button", { name: projectTitle, exact: true }).hover();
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
      // Same browser identity, distinct authorized workspaces. Project files
      // must keep the immutable execution addresses on existing messages.
      const routes = fixture.sql<{ profile: string; session: string }>(
        "SELECT json_extract(metadata_json,'$.browser_profile_id') profile, json_extract(metadata_json,'$.session_id') session FROM execution_targets WHERE id IN (?, ?)",
        namedTarget,
        workspaceTarget,
      );
      assert.equal(routes.length, 2);
      assert.match(routes[0]!.profile, /^browser-profile-[0-9a-f]{64}$/u);
      assert.equal(routes[0]!.profile, routes[1]!.profile);
      assert.notEqual(routes[0]!.session, routes[1]!.session);
    } finally {
      await browser.close();
      await previewHost.close();
      await fixture.close();
    }
  },
);

test(
  "Browser is an ordinary selectable execution node with three named or branded profiles",
  { skip: process.env.MORPHZ_BROWSER_EDGE_E2E !== "1", timeout: 90_000 },
  async () => {
    const initial = "FIRST_BROWSER_SELECTION_CHECK";
    const switched = "PEER_BROWSER_SELECTION_CHECK";
    const issued = new Set<string>();
    let listedNodes = false;
    let expectedNodes: string[] = [];
    const fixture = await profileActualTransportFixture({
      browserOnly: true,
      cloudOwner: true,
      deterministicTool(request) {
        const wire = JSON.stringify(request.messages);
        const marker = wire.includes(switched) ? switched : initial;
        if (!wire.includes(marker)) return;
        if (marker === switched && !listedNodes) {
          listedNodes = true;
          return { name: "list_targets", arguments: { status: "online" } };
        }
        if (marker === switched && !issued.has(marker))
          assert.ok(expectedNodes.every((id) => wire.includes(id)));
        if (issued.has(marker)) return { text: "BROWSER_SELECTION_OK" };
        issued.add(marker);
        return {
          name: "write",
          arguments: {
            path: `/workspace/${marker}.txt`,
            content: marker,
            mode: "create",
          },
        };
      },
    });
    const browser = await chromium.launch();
    const edgeAgent =
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/150.0.0.0 Safari/537.36 Edg/150.0.0.0";
    const contexts = await Promise.all(
      [
        edgeAgent,
        "Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1",
        edgeAgent,
      ].map((userAgent, index) =>
        browser.newContext({
          userAgent,
          viewport:
            index === 1
              ? { width: 390, height: 844 }
              : { width: 1280, height: 820 },
          isMobile: index === 1,
          hasTouch: index === 1,
          extraHTTPHeaders: {
            "X-Morphz-Cloud-Proxy-Token": fixture.cloudProxyToken!,
          },
        }),
      ),
    );
    const browserTargets = () =>
      fixture.sql<{ id: string; name: string; revision: number }>(
        "SELECT id, name, revision FROM execution_targets WHERE id LIKE 'browser-edge-%' AND status='online' ORDER BY name",
      );
    try {
      const pages = await Promise.all(
        contexts.map((context) => context.newPage()),
      );
      const openDialogue = async (page: (typeof pages)[number]) => {
        const [bootstrap] = await Promise.all([
          page.waitForResponse(fixture.origin + "/api/platform/bootstrap", {
            timeout: 20_000,
          }),
          page.goto(fixture.origin),
        ]);
        assert.equal(bootstrap.status(), 200);
        const input = page.getByLabel("AI 输入内容");
        const dialogue = page
          .getByRole("navigation", { name: "主导航" })
          .getByRole("button", { name: "对话", exact: true });
        const mobileNavigation = page.getByRole("button", {
          name: "打开导航菜单",
          exact: true,
        });
        await expect(
          input
            .or(dialogue)
            .or(mobileNavigation)
            .filter({ visible: true })
            .first(),
        ).toBeVisible({ timeout: 20_000 });
        if (!(await input.isVisible())) {
          if (
            (await mobileNavigation.isVisible()) &&
            !(await dialogue.isVisible())
          )
            await mobileNavigation.click();
          await dialogue.click();
        }
        await expect(input).toBeVisible();
        return input;
      };
      const [primary, phone, laptop] = pages;
      const input = await openDialogue(primary!);
      const selector = primary!.getByRole("button", {
        name: "默认执行节点",
        exact: true,
      });
      await expect(selector).toContainText("当前浏览器");
      await expect(
        selector.locator('[data-browser-brand="Edge"]'),
      ).toBeVisible();
      await input.fill(initial);
      await input.press("Enter");
      await expect(
        primary!.getByText("BROWSER_SELECTION_OK", { exact: true }).last(),
      ).toBeVisible({ timeout: 30_000 });
      const [firstBrowser] = browserTargets();
      assert.ok(firstBrowser);
      await expect
        .poll(() =>
          fixture
            .sql<{ target_id: string }>(
              "SELECT target_id FROM execution_jobs WHERE tool_name='write' AND status='succeeded' ORDER BY created_at",
            )
            .map((job) => job.target_id),
        )
        .toEqual([firstBrowser.id]);

      await Promise.all([openDialogue(phone!), openDialogue(laptop!)]);
      await expect.poll(() => browserTargets().length).toBe(3);
      const latest = browserTargets();
      const profiles = latest.map(
        ({ id }) =>
          fixture.sql<{ profile: string }>(
            "SELECT json_extract(metadata_json,'$.browser_profile_id') profile FROM execution_targets WHERE id = ?",
            id,
          )[0]!.profile,
      );
      assert.equal(new Set(profiles).size, 3);
      for (const profile of profiles)
        assert.match(profile, /^browser-profile-[0-9a-f]{64}$/u);
      const laptopId = latest.find(
        (target) =>
          target.id !== firstBrowser.id && target.name === "Edge · Mac",
      )?.id;
      assert.ok(laptopId);
      const sameBrowserTab = await contexts[0]!.newPage();
      await openDialogue(sameBrowserTab);
      await expect.poll(() => browserTargets().length).toBe(3);
      await selector.click();
      const menu = primary!.getByRole("menu", { name: "执行节点选项" });
      await expect(
        menu.getByRole("menuitemradio", { name: "当前浏览器", exact: true }),
      ).toBeVisible();
      await expect(
        menu.getByRole("menuitemradio", { name: "Edge · Mac", exact: true }),
      ).toBeVisible();
      await expect(
        menu
          .getByRole("menuitemradio", { name: "Safari · iPhone" })
          .locator('[data-browser-brand="Safari"]'),
      ).toBeVisible();
      const phoneSelector = phone!.getByRole("button", {
        name: "默认执行节点",
        exact: true,
      });
      const phoneMenu = phone!.getByRole("menu", { name: "执行节点选项" });
      await phoneSelector.click();
      await expect(
        phoneMenu.getByRole("menuitemradio", {
          name: "Edge · Mac",
          exact: true,
        }),
      ).toHaveCount(2);
      await phone!.keyboard.press("Escape");
      await expect(phoneMenu).toBeHidden();

      const renameFromMenu = async (rowLabel: string, name: string) => {
        await menu
          .getByRole("menuitemradio", { name: rowLabel, exact: true })
          .hover();
        await menu
          .getByRole("menuitem", { name: `重命名 ${rowLabel}`, exact: true })
          .click();
        const dialog = primary!.getByRole("dialog", { name: "重命名执行节点" });
        await dialog.getByRole("textbox", { name: "节点名称" }).fill(name);
        await dialog.getByRole("button", { name: "保存", exact: true }).click();
        await expect(dialog).toBeHidden();
      };
      await renameFromMenu("当前浏览器", "书房 Mac");
      await expect(selector).toContainText("书房 Mac");
      await selector.click();
      await renameFromMenu("Edge · Mac", "临时名字");
      await selector.click();
      await renameFromMenu("临时名字", "");
      await selector.click();
      await renameFromMenu("Edge · Mac", "随身 Mac");
      await expect(selector).toContainText("书房 Mac");
      assert.deepEqual(
        browserTargets()
          .map(({ id, revision }) => [id, revision])
          .sort(),
        latest.map(({ id, revision }) => [id, revision]).sort(),
      );
      // A fresh tab on the same profile publishes the saved name with its
      // original key. It neither creates a fourth node nor restores the UA name.
      await openDialogue(sameBrowserTab);
      await expect(
        sameBrowserTab.getByRole("button", {
          name: "默认执行节点",
          exact: true,
        }),
      ).toContainText("书房 Mac", { timeout: 15_000 });

      await selector.click();
      await expect(
        menu.getByRole("menuitemradio", { name: "书房 Mac", exact: true }),
      ).toContainText("当前浏览器 · Edge · Mac");
      const peer = menu.getByRole("menuitemradio", {
        name: "随身 Mac",
        exact: true,
      });
      await expect(peer.locator('[data-browser-brand="Edge"]')).toBeVisible();
      expectedNodes = browserTargets().map((target) => target.id);
      await peer.click();
      await expect(selector).toContainText("随身 Mac");
      await input.fill(switched);
      await input.press("Enter");
      await expect
        .poll(
          () =>
            fixture
              .sql<{ target_id: string }>(
                "SELECT target_id FROM execution_jobs WHERE tool_name='write' AND status='succeeded' ORDER BY created_at",
              )
              .map((job) => job.target_id),
          { timeout: 25_000 },
        )
        .toEqual([firstBrowser.id, laptopId]);
      assert.equal(browserTargets().length, 3);

      const fixtures = [
        ["fixture-node-studio", "工作电脑", "edge_node", "办公室 Mac"],
        [
          "fixture-node-sandbox",
          "Cloud Sandbox",
          "managed_cloud_worker",
          "项目沙盒",
        ],
      ] as const;
      for (const [id, baseName, kind, displayName] of fixtures) {
        const registration = await fixture.registerTestTarget(
          id,
          baseName,
          kind,
        );
        assert.equal(registration.status, 201);
        const registered = await registration.json();
        await selector.click();
        await renameFromMenu(
          kind === "managed_cloud_worker" ? "云端沙盒" : baseName,
          displayName,
        );
        await expect(selector).toContainText("随身 Mac");
        const heartbeat = await fixture.registerTestTarget(id, baseName, kind);
        assert.equal(heartbeat.status, 201);
        const after = await heartbeat.json();
        assert.equal(after.name, baseName);
        assert.equal(after.revision, registered.revision);
        assert.equal(after.metadata.user_display_name, displayName);
      }
      await selector.press("ArrowDown");
      await expect(
        menu.getByRole("menuitemradio", { name: "项目沙盒", exact: true }),
      ).toContainText("云端沙盒");
      await expect(
        menu.getByRole("menuitem", { name: "重命名 办公室 Mac", exact: true }),
      ).toBeVisible();
      await expect(
        menu.getByRole("menuitemradio", { name: "随身 Mac", exact: true }),
      ).toHaveAttribute("aria-checked", "true");
      const focused = menu.getByRole("menuitemradio", {
        name: "随身 Mac",
        exact: true,
      });
      await expect(focused).toBeFocused();
      await focused.press("ArrowDown");
      const edit = menu.getByRole("menuitem", {
        name: "重命名 随身 Mac",
        exact: true,
      });
      await expect(edit).toBeFocused();
      await edit.press("Enter");
      await expect(
        primary!.getByRole("dialog", { name: "重命名执行节点" }),
      ).toBeVisible();
      await primary!.keyboard.press("Escape");
      await expect(selector).toBeFocused();
      await selector.click();

      const screenshots = process.env.MORPHZ_BROWSER_EDGE_SCREENSHOTS;
      if (screenshots) {
        await primary!.screenshot({
          path: join(screenshots, "node-picker-light.png"),
          animations: "disabled",
        });
        await primary!.emulateMedia({ colorScheme: "dark" });
        await primary!.screenshot({
          path: join(screenshots, "node-picker-dark.png"),
          animations: "disabled",
        });
        await phoneSelector.click();
        await expect(
          phoneMenu.getByRole("menuitemradio", {
            name: "书房 Mac",
            exact: true,
          }),
        ).toBeVisible();
        await expect(
          phoneMenu.getByRole("menuitemradio", {
            name: "随身 Mac",
            exact: true,
          }),
        ).toBeVisible();
        await expect(
          phoneMenu.getByRole("menuitem", {
            name: "重命名 项目沙盒",
            exact: true,
          }),
        ).toBeVisible();
        await expect(
          phoneMenu.getByRole("menuitemradio", {
            name: "书房 Mac",
            exact: true,
          }),
        ).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
        await phone!.screenshot({
          path: join(screenshots, "node-picker-mobile.png"),
          animations: "disabled",
        });
        await phoneMenu
          .getByRole("menuitem", { name: "重命名 当前浏览器", exact: true })
          .click();
        await expect(
          phone!.getByRole("dialog", { name: "重命名执行节点" }),
        ).toBeVisible();
        await phone!.screenshot({
          path: join(screenshots, "node-rename-mobile.png"),
          animations: "disabled",
        });
      }
    } finally {
      await browser.close();
      await fixture.close();
    }
  },
);

test(
  "Browser Edge sends local PNG bytes as a model image and displays one copy action for local text",
  { skip: process.env.MORPHZ_BROWSER_EDGE_E2E !== "1", timeout: 70_000 },
  async () => {
    const imageBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aF9sAAAAASUVORK5CYII=";
    const inputText = "请读取浏览器工作区里的 PNG。";
    type BrowserFile = Extract<ExecutionFile, { kind: "browser" }>;
    let image: BrowserFile | undefined;
    let note: BrowserFile | undefined;
    let issuedRead = false;
    let receivedImage = false;
    const filePath = (file: BrowserFile) =>
      "/workspace/imports/" + file.id + "/source";
    const fixture = await profileActualTransportFixture({
      deterministicTool(request) {
        const wire = JSON.stringify(request.messages);
        if (!image || !note || !wire.includes(inputText)) return;
        if (!issuedRead) {
          issuedRead = true;
          return {
            name: "read",
            arguments: { target: image.targetId, path: filePath(image) },
          };
        }
        receivedImage =
          wire.includes('"type":"image_url"') &&
          wire.includes("data:image/png;base64," + imageBase64);
        return {
          text: receivedImage
            ? "[打开测试文本](morphz://file/" +
              note.targetId +
              "?path=" +
              encodeURIComponent(filePath(note)) +
              ")"
            : "BROWSER_IMAGE_MISSING",
        };
      },
    });
    const browserEngine =
      process.env.MORPHZ_BROWSER_EDGE_TEST_BROWSER === "webkit"
        ? webkit
        : chromium;
    const options = {
      viewport: { width: 1280, height: 820 },
      colorScheme: "dark" as const,
      ...(browserEngine === webkit ? { isMobile: true, hasTouch: true } : {}),
    };
    const browser =
      browserEngine === webkit ? undefined : await chromium.launch();
    const context = browser
      ? await browser.newContext(options)
      : await webkit.launchPersistentContext(
          join(fixture.runtimeRoot, "webkit-profile"),
          options,
        );
    try {
      const page = await context.newPage();
      const attachments: string[] = [];
      page.on("request", (request) => {
        const path = new URL(request.url()).pathname;
        if (request.method() !== "POST") return;
        if (path.includes("/attachments")) attachments.push(path);
        if (path !== "/api/platform/messages") return;
        const files =
          executionFilesSchema.safeParse(
            request.postDataJSON()?.operation?.executionFiles,
          ).data ?? [];
        for (const file of files) {
          if (file.kind !== "browser") continue;
          if (file.name === "read-in-browser.png") image = file;
          if (file.name === "browser-note.txt") note = file;
        }
      });
      await page.goto(fixture.origin);
      const input = page.getByLabel("AI 输入内容");
      if (!(await input.isVisible())) {
        await page
          .getByRole("navigation", { name: "主导航" })
          .getByRole("button", { name: "对话", exact: true })
          .click();
      }
      await expect(input).toBeVisible();
      await page.setViewportSize({ width: 393, height: 852 });
      await expect(input).toBeVisible();
      await input.fill(inputText);
      await input.evaluate((element, png) => {
        const dataTransfer = new DataTransfer();
        dataTransfer.items.add(
          new File(
            [
              Uint8Array.from(atob(png), (character) =>
                character.charCodeAt(0),
              ),
            ],
            "read-in-browser.png",
            { type: "image/png" },
          ),
        );
        dataTransfer.items.add(
          new File(["只显示一个复制按钮。"], "browser-note.txt", {
            type: "text/plain",
          }),
        );
        const composer = element.closest(".composer")!;
        const rect = composer.getBoundingClientRect();
        element.dispatchEvent(
          new DragEvent("drop", {
            bubbles: true,
            cancelable: true,
            dataTransfer,
            clientX: rect.left + rect.width / 4,
            clientY: rect.top + rect.height / 2,
          }),
        );
      }, imageBase64);
      await expect(
        page.getByText("read-in-browser.png", { exact: true }),
      ).toBeVisible();
      await input.press("Enter");
      await page
        .getByRole("button", { name: "打开测试文本", exact: true })
        .click({ timeout: 25_000 });
      assert.equal(receivedImage, true);
      assert.deepEqual(attachments, []);
      const modal = page.getByRole("dialog");
      await expect(modal.getByText("只显示一个复制按钮。")).toBeVisible();
      await expect(
        modal.getByRole("button", { name: "复制内容", exact: true }),
      ).toHaveCount(1);
      await expect(
        modal.getByRole("button", { name: "关闭", exact: true }),
      ).toHaveCount(1);
      await expect(
        modal.getByRole("button", { name: "下载文件", exact: true }),
      ).toBeVisible();
      const screenshots = process.env.MORPHZ_BROWSER_EDGE_SCREENSHOTS;
      if (screenshots) {
        await page.screenshot({
          path: join(screenshots, "browser-file-preview-mobile.png"),
        });
        if (browserEngine === chromium) {
          await page.setViewportSize({ width: 1280, height: 808 });
          await page.screenshot({
            path: join(screenshots, "browser-file-preview-desktop.png"),
          });
        }
      }
      await modal.getByRole("button", { name: "关闭", exact: true }).click();
      await expect(modal).not.toBeVisible();
    } finally {
      await context.close();
      await browser?.close();
      await fixture.close();
    }
  },
);

// A finished stream:* message can lose data-streaming before publication.
// Replacing it cancels its preview, so click only the persisted reply's link.
function publishedFileLink(page: Page, name: string) {
  return page
    .locator('article[data-message-id^="publication:"]:not([data-streaming])')
    .getByRole("button", { name, exact: true });
}

// Use Chromium's native drag data store. Synthetic File objects don't carry
// an OS path in Electron or a directory handle in a normal browser.
async function dropPaths(
  page: Page,
  files: string[],
  target = page.locator(".composer textarea").first(),
) {
  await expect(page.locator(".startup-splash-overlay")).toHaveCount(0, {
    timeout: 10_000,
  });
  await expect(target).toBeVisible();
  await target.scrollIntoViewIfNeeded();
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  const bounds = await target.boundingBox();
  assert.ok(bounds);
  const point = {
    x: bounds.x + bounds.width / 2,
    y: bounds.y + bounds.height / 2,
    data: { items: [], files, dragOperationsMask: 1 },
  };
  await page.waitForFunction(
    ({ x, y }) => {
      const element = document.elementFromPoint(x, y);
      return Boolean(element && element.closest(".primary-panel"));
    },
    { x: point.x, y: point.y },
    { timeout: 10_000 },
  );
  const session = await page.context().newCDPSession(page);
  try {
    await session.send("Input.dispatchDragEvent", {
      type: "dragEnter",
      ...point,
    });
    await session.send("Input.dispatchDragEvent", {
      type: "dragOver",
      ...point,
    });
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    await session.send("Input.dispatchDragEvent", {
      type: "dragOver",
      ...point,
    });
    await session.send("Input.dispatchDragEvent", {
      type: "drop",
      ...point,
    });
  } finally {
    await session.detach();
  }
}

test(
  "Browser Edge accepts dropped folders without uploading or enumerating them",
  {
    skip: process.env.MORPHZ_BROWSER_EDGE_E2E !== "1",
    timeout: 70_000,
  },
  async () => {
    let mounted:
      Extract<ExecutionFile, { kind: "browser-workspace" }> | undefined;
    let stage = 0;
    const proof = "BROWSER_FOLDER_CONTENT_" + randomUUID();
    const fixture = await profileActualTransportFixture({
      deterministicTool(request) {
        const text = JSON.stringify(request.messages);
        if (!mounted || !text.includes(mounted.path)) return;
        if (!stage && text.includes(proof))
          return { text: "FOLDER_CONTENT_LEAKED" };
        if (stage++ === 0) {
          return {
            name: "read",
            arguments: {
              target: mounted.targetId,
              path: mounted.path + "/proof.txt",
            },
          };
        }
        return {
          text: text.includes(proof) ? "FOLDER_READ_OK" : "FOLDER_READ_FAILED",
        };
      },
    });
    const browser = await chromium.launch();
    try {
      const extra = join(fixture.runtimeRoot, "另一份资料");
      mkdirSync(extra);
      const folder = join(fixture.runtimeRoot, "本机资料");
      mkdirSync(folder);
      writeFileSync(join(folder, "proof.txt"), proof);
      const page = await browser.newPage();
      const uploads: string[] = [];
      page.on("request", (request) => {
        if (request.method() !== "POST") return;
        const path = new URL(request.url()).pathname;
        if (path.includes("/attachments")) uploads.push(path);
        if (path !== "/api/platform/messages") return;
        const files = executionFilesSchema.safeParse(
          request.postDataJSON()?.operation?.executionFiles,
        ).data;
        mounted = files?.find((file) => file.kind === "browser-workspace");
      });
      await page.goto(fixture.origin);
      await page
        .getByRole("navigation", { name: "主导航" })
        .getByRole("button", { name: "对话", exact: true })
        .click();
      const input = page.getByLabel("AI 输入内容");
      await expect(input).toBeVisible();
      await dropPaths(page, [extra, folder]);
      const remove = page.getByRole("button", { name: "移除文件夹 本机资料" });
      await expect(remove).toBeVisible();
      await page.getByRole("button", { name: "移除文件夹 另一份资料" }).click();
      await expect(remove).toBeVisible();
      await expect(
        page.getByRole("button", { name: "发送消息", exact: true }),
      ).toBeEnabled();
      await expect(input).toHaveValue("");
      await expect(
        page.getByRole("button", { name: "转为附件 本机资料" }),
      ).toHaveCount(0);
      assert.equal(mounted, undefined);
      assert.deepEqual(uploads, []);
      await page.getByRole("button", { name: "发送消息", exact: true }).click();
      await expect
        .poll(() => mounted?.name, { timeout: 10000 })
        .toBe("本机资料");
      await expect
        .poll(() => mounted?.path, { timeout: 10000 })
        .toMatch(/^\/workspace\/local\//u);
      await expect(
        page.getByText("FOLDER_READ_OK", { exact: true }),
      ).toBeVisible({ timeout: 18000 });
      const sent = page.locator(".human-message .message-file-chip");
      await expect(sent).toHaveText("本机资料");
      await expect(sent.locator('[data-file-kind="folder"]')).toBeVisible();
      assert.deepEqual(uploads, []);
      assert.equal(fixture.realCalls, 0);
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
    const marker = "TEST_FOLDER_DROP_NATIVE";
    const next = "TEST_NEXT_WITHOUT_FOLDER";
    const proof = "DESKTOP_FOLDER_CONTENT_" + randomUUID();
    let folder = "";
    let issued = false;
    let wrote = false;
    const fixture = await profileActualTransportFixture({
      localModelManagement: true,
      deterministicTool(request) {
        const text = JSON.stringify(request.messages);
        if (/dir\.[a-f0-9]{32}\.[a-f0-9]{64}/.test(text))
          return { text: "UNEXPECTED_PROOF" };
        if (text.includes(next)) return { text: "NEXT_MESSAGE_OK" };
        if (!text.includes(marker)) return;
        if (!issued) {
          if (!text.includes(folder + sep) || text.includes(proof))
            return { text: "FOLDER_REFERENCE_FAILED" };
          issued = true;
          return {
            name: "read",
            arguments: { path: join(folder, "proof.txt") },
          };
        }
        if (!wrote && text.includes(proof)) {
          wrote = true;
          return {
            name: "write",
            arguments: {
              mode: "create",
              path: join(folder, "result.txt"),
              content: "TEST_FOLDER_WRITE",
            },
          };
        }
        return {
          text: wrote ? "FOLDER_READ_OK" : "FOLDER_READ_FAILED",
        };
      },
    });
    folder = join(fixture.runtimeRoot, "..", "测试 文件夹");
    mkdirSync(folder);
    writeFileSync(join(folder, "proof.txt"), proof);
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
      await input.fill(marker);
      const removeFolder = page.getByRole("button", {
        name: "移除文件夹 测试 文件夹",
      });
      await dropPaths(page, [folder, path]);
      await expect(removeFolder).toBeVisible();
      await expect(
        page.getByRole("button", { name: "转为附件 测试 文件夹" }),
      ).toHaveCount(0);
      await expect(
        page.getByRole("button", { name: "转为附件 " + name }),
      ).toBeVisible();
      await dropPaths(page, [folder]);
      await expect(removeFolder).toHaveCount(1);
      const files = page.locator(".composer .message-file-chip");
      await expect(files).toHaveText(["测试 文件夹", name]);
      await expect(
        files.first().locator('[data-file-kind="folder"]'),
      ).toBeVisible();
      await expect(
        files.last().locator('[data-file-kind="file"]'),
      ).toBeVisible();
      const screenshotDir = process.env.MORPHZ_BROWSER_EDGE_SCREENSHOTS;
      if (screenshotDir)
        await page
          .locator(".composer")
          .screenshot({ path: join(screenshotDir, "desktop-folder.png") });
      await page.getByRole("button", { name: "移除文件 " + name }).click();
      await page.reload();
      await expect(removeFolder).toBeVisible();
      await expect(input).toHaveValue(marker);
      assert.equal(issued, false);
      await input.press("Enter");
      await expect(
        page.getByText("FOLDER_READ_OK", { exact: true }),
      ).toBeVisible({ timeout: 20000 });
      assert.equal(fixture.realCalls, 0);
      assert.equal(
        readFileSync(join(folder, "result.txt"), "utf8"),
        "TEST_FOLDER_WRITE",
      );
      const leases = fixture.sql<{ requested_json: string }>(
        "SELECT requested_json FROM capability_leases WHERE id LIKE 'lease_write_%' LIMIT 2",
      );
      assert.equal(leases.length, 1);
      assert.deepEqual(JSON.parse(leases[0]!.requested_json).write_roots, [
        realpathSync(folder),
      ]);
      const sent = page.locator(".human-message .message-file-chip");
      await expect(sent).toHaveText("测试 文件夹");
      await expect(sent.locator('[data-file-kind="folder"]')).toBeVisible();
      if (screenshotDir)
        await sent.screenshot({
          path: join(screenshotDir, "desktop-sent-folder.png"),
        });
      await input.fill(next);
      await input.press("Enter");
      await expect(page.getByText("NEXT_MESSAGE_OK", { exact: true }))
        .toBeVisible({ timeout: 20000 });
      assert.equal(
        fixture.sql("SELECT id FROM capability_leases WHERE id LIKE 'lease_write_%' LIMIT 2").length,
        1,
      );
      await input.fill("TEST 未发送的草稿。");
      await dropPaths(
        page,
        [folder, path],
        page.getByText("FOLDER_READ_OK", { exact: true }),
      );
      await expect(page.getByRole("alert")).toContainText(
        "上传附件不支持文件夹",
      );
      await expect(
        page.getByRole("button", { name: "移除附件 " + name }),
      ).toHaveCount(0);
      await expect(removeFolder).toHaveCount(0);
      await expect(input).toHaveValue("TEST 未发送的草稿。");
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
        page.getByText("不上传文件，文件夹仅供本次任务读写", { exact: true }),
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
          .getByRole("button", { name: "访问本地文件", exact: true })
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
      await expect(files.locator('[data-file-kind="file"]')).toBeVisible();
      await expect(convert).toBeEnabled();
      await expect(uploaded).toHaveCount(0);
      renameSync(path + ".moved", path);
      await convert.click();
      await expect(uploaded).toHaveCount(1);
      await expect(local).toHaveCount(0);
      await expect(input).toHaveValue("TEST 未发送的草稿。");
      await expect(files).toHaveText(name);
      await expect(files.locator('[data-file-kind="uploaded"]')).toBeVisible();
      if (screenshotDir)
        await page.locator(".composer").screenshot({
          path: join(screenshotDir, "desktop-uploaded-file.png"),
        });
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
