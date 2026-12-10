import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import react from "@vitejs/plugin-react";
import { chromium, expect, type Browser } from "@playwright/test";
import { createServer, transformWithOxc, type ViteDevServer } from "vite";
import {
  currentAppCSSImports,
  mountedAppPostcss,
} from "./fixtures/current-app-css.js";
import {
  executionJobTarget,
  executionTargetDescription,
  executionTargetLabel,
} from "../apps/web/src/execution-target.js";
import { executionSnapshotJobPresentation } from "../apps/web/src/execution-presentation.js";
import { jobSchema } from "../packages/core/src/execution.js";

const SCRATCH_SHOT_DIR =
  "/Users/shafreeck/.gemini/antigravity/brain/4f420df9-3f7c-4819-bafd-9791c980bba6/scratch";

test("executionTarget helpers normalize Cloud Sandbox, Edge hostnames, Managed SSH, local, and skip platform tools", () => {
  assert.equal(
    executionTargetLabel({ id: "local", kind: "in_process_local", name: "local" }),
    "本机",
  );
  assert.equal(
    executionTargetLabel({
      id: "sandbox-1",
      kind: "edge_node",
      name: "f48129abcdef1234",
      workspace_root: "/workspace",
    }),
    "云端沙盒",
  );
  assert.equal(
    executionTargetLabel({
      id: "edge-1",
      kind: "edge_node",
      name: "本机 · mbp-m4pro.local",
      workspace_root: "/Users/test",
    }),
    "mbp-m4pro.local",
  );
  assert.equal(
    executionTargetLabel({
      id: "edge-2",
      kind: "edge_node",
      name: "mini-m4.local",
    }),
    "mini-m4.local",
  );
  assert.equal(
    executionTargetLabel({
      id: "ssh-1",
      kind: "managed_ssh",
      name: "vultr",
    }),
    "vultr",
  );
  assert.match(
    executionTargetDescription({
      id: "edge-1",
      kind: "edge_node",
      name: "mbp-m4pro.local",
      workspace_root: "/Users/test",
    })!,
    /执行节点：mbp-m4pro\.local（边缘节点） · 工作目录：\/Users\/test · edge-1/,
  );

  const platformJob = jobSchema.parse({
    id: "job-platform",
    revision: 1,
    session_id: "sess-1",
    context_id: "ctx-1",
    thread_id: "t-1",
    target_id: "local",
    tool_name: "morphz_platform",
    status: "succeeded",
    created_at: "2026-12-10T02:30:00Z",
    updated_at: "2026-12-10T02:30:00Z",
  });
  assert.equal(executionJobTarget(platformJob), null);

  const bgJob = jobSchema.parse({
    id: "job-bg",
    revision: 1,
    session_id: "sess-1",
    context_id: "ctx-1",
    thread_id: "t-1",
    target_id: "edge-2",
    tool_name: "exec/background",
    status: "running",
    created_at: "2026-12-10T02:35:00Z",
    updated_at: "2026-12-10T02:35:00Z",
  });
  assert.equal(
    executionSnapshotJobPresentation(bgJob, {
      projects: [],
      conversations: [],
      inputs: [],
      artifacts: [],
    } as unknown as Parameters<typeof executionSnapshotJobPresentation>[1]).title,
    "后台执行命令",
  );
});

test(
  "ExecutionSidebar and ExecutionJobCard render node provenance, exec/background friendly title/annotation and command preview",
  { timeout: 180_000 },
  async () => {
    const executable = process.env.MORPHZ_TEST_BROWSER_EXECUTABLE;
    assert.ok(
      existsSync(executable || chromium.executablePath()),
      "an installed test browser is required; no skip fallback",
    );
    mkdirSync(SCRATCH_SHOT_DIR, { recursive: true });
    const cache = mkdtempSync(join(tmpdir(), "morphz-exec-target-"));
    let server: ViteDevServer | undefined;
    let browser: Browser | undefined;

    try {
      server = await createServer({
        configFile: false,
        css: { postcss: mountedAppPostcss() },
        root: resolve("apps/web"),
        cacheDir: cache,
        logLevel: "error",
        resolve: {
          dedupe: ["react", "react-dom"],
          alias: [
            { find: /^react$/, replacement: resolve("node_modules/react/index.js") },
            {
              find: /^react\/jsx-runtime$/,
              replacement: resolve("node_modules/react/jsx-runtime.js"),
            },
            {
              find: /^react\/jsx-dev-runtime$/,
              replacement: resolve("node_modules/react/jsx-dev-runtime.js"),
            },
          ],
        },
        optimizeDeps: {
          entries: [
            resolve("apps/web/src/ExecutionSidebar.tsx"),
            resolve("apps/web/src/features/execution/ExecutionJobCard.tsx"),
          ],
          include: [
            "react",
            "react-dom",
            "react-dom/client",
            "react/jsx-runtime",
            "react/jsx-dev-runtime",
            "lucide-react",
          ],
        },
        plugins: [
          {
            name: "execution-target-fixture",
            resolveId(id) {
              if (id === "/__exec-target.tsx") return "\0" + id;
            },
            load(id) {
              if (id === "\0/__exec-target.tsx") {
                return transformWithOxc(
                  `
                  import React, { useState } from "react";
                  import { createRoot } from "react-dom/client";
                  import { ExecutionSidebar } from "/src/ExecutionSidebar.tsx";
                  import { ExecutionJobCard } from "/src/features/execution/ExecutionJobCard.tsx";
                  import { executionSnapshotJobPresentation } from "/src/execution-presentation.ts";
                  ${currentAppCSSImports()}
                  const workspace = {
                    centerId: "c1",
                    principalId: "p1",
                    actantId: "a1",
                    projects: [{ id: "proj-1", title: "日常对话", kind: "dialogue", ownerPrincipalId: "p1", status: "active", createdAt: "2026-12-10T00:00:00Z" }],
                    conversations: [{ id: "conv-1", projectId: "proj-1", title: "磁盘检查", createdAt: "2026-12-10T00:00:00Z", updatedAt: "2026-12-10T00:00:00Z" }],
                    inputs: [],
                    artifacts: [],
                    applications: [],
                    applicationInstances: [],
                  };
                  const threads = [
                    {
                      id: "thread-mac-b",
                      kind: "execution",
                      projectId: "proj-1",
                      conversationId: "conv-1",
                      inputId: null,
                      rootId: "root-1",
                      sessionId: "sess-1",
                      contextId: "ctx-1",
                      title: "查看磁盘占用",
                      summary: "检查节点磁盘用量",
                      annotationProtocol: "on",
                      executionModel: {
                        model_attempt_id: "att-1",
                        activation_id: "act-1",
                        model: "deepseek-flash",
                        requested_alias: "default",
                        reasoning_effort: null,
                        observed_at: "2026-12-10T02:27:00Z",
                      },
                      executionTarget: {
                        id: "edge-mac-b",
                        kind: "edge_node",
                        name: "mini-m4.local",
                        workspace_root: "/Users/shafreeck",
                      },
                      phase: "running",
                      lifecycle: "open",
                      controlState: "active",
                      revision: 1,
                      updatedAt: "2026-12-10T02:27:00Z",
                    },
                    {
                      id: "thread-cloud",
                      kind: "execution",
                      projectId: "proj-1",
                      conversationId: "conv-1",
                      inputId: null,
                      rootId: "root-2",
                      sessionId: "sess-1",
                      contextId: "ctx-1",
                      title: "云端脚本分析",
                      annotationProtocol: "on",
                      executionModel: {
                        model_attempt_id: "att-2",
                        activation_id: "act-2",
                        model: "deepseek-flash",
                        requested_alias: "default",
                        reasoning_effort: "medium",
                        observed_at: "2026-12-10T02:20:00Z",
                      },
                      executionTarget: {
                        id: "sandbox-1",
                        kind: "managed_cloud_worker",
                        name: "Cloud Sandbox",
                        workspace_root: "/workspace",
                      },
                      phase: "ended",
                      lifecycle: "completed",
                      controlState: "active",
                      revision: 1,
                      updatedAt: "2026-12-10T02:20:00Z",
                    },
                  ];
                  const boot = {
                    csrfToken: "csrf-1",
                    workspace,
                    outputs: [],
                    scriptOutputs: [],
                    capabilities: { teamAuthentication: false },
                    runtime: {
                      connected: true,
                      configured: true,
                      deliveries: [],
                      activity: { available: true, threads, toolCalls: [] },
                      attention: { available: true, approvals: [] },
                    },
                  };
                  const client = {
                    boot,
                    online: true,
                    contentCatalog: [],
                    on() { return () => {}; },
                    approvalSubmitted() { return false; },
                    async refreshView() {},
                    async controlExecution() {},
                    async executionSnapshot() {
                      return {
                        jobs: [bgWithAnnotation, bgNoAnnotation, sshExec],
                        approvals: [],
                        limit: 100,
                      };
                    },
                  };
                  const bgWithAnnotation = {
                    id: "job-bg-ann",
                    revision: 1,
                    session_id: "sess-1",
                    context_id: "ctx-1",
                    thread_id: "thread-mac-b",
                    target_id: "edge-mac-b",
                    execution_target: { id: "edge-mac-b", kind: "edge_node", name: "mini-m4.local", workspace_root: "/Users/shafreeck" },
                    tool_name: "exec/background",
                    status: "running",
                    request_loaded: false,
                    command_preview: "mo analyze --json /Users/shafreeck",
                    annotation: { intent: "用户要求用 mo 看当前磁盘占用，取占用大户清单" },
                    created_at: "2026-12-10T02:35:02Z",
                    updated_at: "2026-12-10T02:35:02Z",
                  };
                  const bgNoAnnotation = {
                    id: "job-bg-plain",
                    revision: 1,
                    session_id: "sess-1",
                    context_id: "ctx-1",
                    thread_id: "thread-mac-b",
                    target_id: "edge-mac-a",
                    execution_target: { id: "edge-mac-a", kind: "edge_node", name: "mbp-m4pro.local" },
                    tool_name: "exec/background",
                    status: "succeeded",
                    request_loaded: false,
                    command_preview: "du -sh ~/Library/Caches/*",
                    created_at: "2026-12-10T02:34:00Z",
                    updated_at: "2026-12-10T02:34:00Z",
                  };
                  const sshExec = {
                    id: "job-ssh",
                    revision: 1,
                    session_id: "sess-1",
                    context_id: "ctx-1",
                    thread_id: "thread-mac-b",
                    target_id: "ssh-vultr",
                    execution_target: { id: "ssh-vultr", kind: "managed_ssh", name: "vultr", workspace_root: "/srv" },
                    tool_name: "exec",
                    status: "succeeded",
                    request_loaded: false,
                    command_preview: "systemctl status xray",
                    created_at: "2026-12-10T02:33:00Z",
                    updated_at: "2026-12-10T02:33:00Z",
                  };
                  function Fixture() {
                    const [theme, setTheme] = useState("dark");
                    const [scope, setScope] = useState({ projectId: "proj-1", conversationId: "conv-1", artifactId: null });
                    return (
                      <div
                        data-testid="fixture-app"
                        className="app workspace"
                        data-appearance={theme}
                        data-color-theme="aurora"
                        style={{ minHeight: "100vh", padding: 24, display: "grid", gap: 16 }}
                      >
                        <div style={{ display: "flex", gap: 8 }}>
                          <button type="button" onClick={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}>
                            切主题
                          </button>
                          <button type="button" onClick={() => setScope({ projectId: "proj-1", conversationId: "conv-1", artifactId: null, threadId: "thread-mac-b" })}>
                            详情态
                          </button>
                          <button type="button" onClick={() => setScope({ projectId: "proj-1", conversationId: "conv-1", artifactId: null })}>
                            列表态
                          </button>
                        </div>
                        <div style={{ display: "grid", gridTemplateColumns: "360px 420px", gap: 20, alignItems: "start" }}>
                          <div style={{ border: "1px solid var(--line)", borderRadius: 12, overflow: "hidden", minHeight: 420 }}>
                            <ExecutionSidebar
                              client={client}
                              scope={scope}
                              layout={{ width: 360, collapsed: false }}
                              embedded
                              onResize={() => {}}
                              onClose={() => {}}
                              onSelect={setScope}
                              onOpen={() => {}}
                            />
                          </div>
                          <div className="execution-details" style={{ display: "grid", gap: 12 }}>
                            <ExecutionJobCard
                              job={bgWithAnnotation}
                              presentation={executionSnapshotJobPresentation(bgWithAnnotation, workspace)}
                              busy={false}
                              stopDisabled={false}
                              readOnly
                              resultAvailable={false}
                              onReadResult={() => {}}
                              onStop={() => {}}
                            />
                            <ExecutionJobCard
                              job={bgNoAnnotation}
                              presentation={executionSnapshotJobPresentation(bgNoAnnotation, workspace)}
                              busy={false}
                              stopDisabled={false}
                              readOnly
                              resultAvailable={false}
                              onReadResult={() => {}}
                              onStop={() => {}}
                            />
                            <ExecutionJobCard
                              job={sshExec}
                              presentation={executionSnapshotJobPresentation(sshExec, workspace)}
                              busy={false}
                              stopDisabled={false}
                              readOnly
                              resultAvailable={false}
                              onReadResult={() => {}}
                              onStop={() => {}}
                            />
                          </div>
                        </div>
                      </div>
                    );
                  }
                  createRoot(document.getElementById("root")).render(<Fixture />);
                  `,
                  id.slice(1),
                );
              }
            },
            configureServer(vite) {
              vite.middlewares.use(async (req, res, next) => {
                if (req.url?.split("?")[0] !== "/__exec-target") return next();
                res.setHeader("Content-Type", "text/html");
                res.end(
                  await vite.transformIndexHtml(
                    req.url!,
                    '<!doctype html><html><head><base href="/"></head><body><div id="root"></div><script type="module" src="/__exec-target.tsx"></script></body></html>',
                  ),
                );
              });
            },
          },
          react(),
        ],
        server: { host: "127.0.0.1", port: 0, hmr: false, fs: { allow: [resolve("..")] } },
      });

      await server.listen();
      const address = server.httpServer!.address();
      assert.ok(address && typeof address !== "string");
      browser = await chromium.launch({
        headless: true,
        executablePath: executable || undefined,
      });
      const page = await browser.newPage({ viewport: { width: 1020, height: 820 } });
      const pageErrors: string[] = [];
      page.on("pageerror", (err) => pageErrors.push(err.message));

      await page.goto(`http://127.0.0.1:${address.port}/__exec-target`);

      // Verify history rows show model on same line as time AND node target on its own dedicated row
      const firstRow = page.locator('[data-thread-id="thread-mac-b"]');
      await expect(firstRow.locator(".execution-model-meta")).toHaveText("deepseek-flash · default");
      await expect(firstRow.locator(".execution-target-meta")).toHaveText("mini-m4.local");
      const [timeBox, modelBox, targetBox] = await Promise.all([
        firstRow.locator(".execution-activity-meta time").boundingBox(),
        firstRow.locator(".execution-model-meta").boundingBox(),
        firstRow.locator(".execution-target-meta").boundingBox(),
      ]);
      assert.ok(timeBox && modelBox && targetBox);
      assert.ok(Math.abs(timeBox.y - modelBox.y) < 1, "model meta stays aligned with time");
      assert.ok(
        targetBox.y > modelBox.y + modelBox.height * 0.5,
        "execution target sits on its own dedicated row below time and model",
      );
      const targetTruncated = await firstRow
        .locator(".execution-target-meta")
        .evaluate((el) => el.scrollWidth > el.clientWidth + 1);
      assert.equal(targetTruncated, false, "execution target text is not truncated");

      const secondRow = page.locator('[data-thread-id="thread-cloud"]');
      await expect(secondRow.locator(".execution-target-meta")).toHaveText("云端沙盒");

      // Verify job cards: annotated exec/background, unannotated exec/background -> "后台执行命令", SSH node, and command previews visible immediately
      const cardAnn = page.locator('[data-job-id="job-bg-ann"]');
      await expect(cardAnn.locator("header strong")).toHaveText("用户要求用 mo 看当前磁盘占用，取占用大户清单");
      await expect(cardAnn.locator(".execution-command code")).toContainText("mo analyze --json /Users/shafreeck");
      await expect(cardAnn.locator(".execution-job-target")).toHaveText("mini-m4.local");

      const cardPlain = page.locator('[data-job-id="job-bg-plain"]');
      await expect(cardPlain.locator("header strong")).toHaveText("后台执行命令");
      await expect(cardPlain.locator(".execution-command code")).toContainText("du -sh ~/Library/Caches/*");
      await expect(cardPlain.locator(".execution-job-target")).toHaveText("mbp-m4pro.local");

      const cardSsh = page.locator('[data-job-id="job-ssh"]');
      await expect(cardSsh.locator(".execution-job-target")).toHaveText("vultr");
      await expect(cardSsh.locator(".execution-command code")).toContainText("systemctl status xray");

      await page.screenshot({ path: join(SCRATCH_SHOT_DIR, "execution-target-list-dark.png") });

      // Switch to detail view and check detail header .execution-model + .execution-target
      await page.getByRole("button", { name: "详情态" }).click();
      await expect(page.locator(".execution-origin > .execution-model")).toHaveText("deepseek-flash · default");
      await expect(page.locator(".execution-origin > .execution-target")).toHaveText("mini-m4.local");
      await page.screenshot({ path: join(SCRATCH_SHOT_DIR, "execution-target-detail-dark.png") });

      await page.getByRole("button", { name: "切主题" }).click();
      await expect(page.getByTestId("fixture-app")).toHaveAttribute("data-appearance", "light");
      await page.screenshot({ path: join(SCRATCH_SHOT_DIR, "execution-target-detail-light.png") });

      assert.deepEqual(pageErrors, []);
    } finally {
      await browser?.close();
      await server?.close();
      rmSync(cache, { recursive: true, force: true });
    }
  },
);
