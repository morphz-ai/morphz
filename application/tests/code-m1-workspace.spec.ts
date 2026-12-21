import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applicationFailure,
  invokeApplication,
} from "../packages/application/src/application.js";
import type {
  ApplicationInvocation,
  ApplicationReply,
} from "../packages/core/src/application-api.js";
import type { LiveMessage } from "../packages/core/src/live-conversation.js";
import { localAccess, morphzAgentAccess } from "../packages/core/src/model.js";
import { expect, test } from "./project-conversation-fixture.js";
import { enableExperimentalApps } from "./interaction-helpers.js";

test.use({ localFiles: true });
if (process.env.MORPHZ_TEST_BROWSER_EXECUTABLE)
  test.use({
    launchOptions: {
      executablePath: process.env.MORPHZ_TEST_BROWSER_EXECUTABLE,
    },
  });

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Morphz Test",
      GIT_AUTHOR_EMAIL: "test@morphz.local",
      GIT_COMMITTER_NAME: "Morphz Test",
      GIT_COMMITTER_EMAIL: "test@morphz.local",
    },
  });
}

const ARTIFACT_SCREENSHOTS_DIR =
  "/Users/shafreeck/.gemini/antigravity/brain/4f420df9-3f7c-4819-bafd-9791c980bba6/screenshots";

test("Code M1 左栏目录、右栏工作区单槽、分屏 Diff/轻编辑与隐藏零 I/O 全链路验收", async ({
  page,
  messageHost,
}) => {
  const rootTmp = realpathSync(mkdtempSync(join(tmpdir(), "morphz-code-m1-e2e-")));
  const repoDir = join(rootTmp, "demo-repo");
  mkdirSync(join(repoDir, "src"), { recursive: true });
  writeFileSync(join(repoDir, "README.md"), "# Demo Repo\nHello\n");
  writeFileSync(
    join(repoDir, "src", "app.ts"),
    "export function greet(name: string) {\n  return `hello ${name}`;\n}\n",
  );
  git(repoDir, "init", "-b", "main");
  git(repoDir, "add", ".");
  git(repoDir, "commit", "-m", "init");

  // Uncommitted edits + extra files for tree & thread filtering
  writeFileSync(
    join(repoDir, "src", "app.ts"),
    "export function greet(name: string) {\n  return `hi, ${name}!`;\n}\n",
  );
  writeFileSync(join(repoDir, "src", "helper.ts"), "export const flag = true;\n");

  const identityGen = "TEST-code-m1-gen";
  const spaces = (await invokeApplication(
    messageHost.session(),
    "spaces.ensure",
    {},
    identityGen,
    new AbortController().signal,
  )) as { deskId: string; dialogueId: string };
  await messageHost.session().directoryScope({
    projectId: spaces.deskId,
    conversationId: spaces.dialogueId,
  });
  messageHost.localFiles!.authorizeDirectory(
    repoDir,
    spaces.deskId,
    spaces.dialogueId,
    localAccess,
  );

  const time = "2026-12-16T04:00:00Z";
  const inputProjectId = spaces.dialogueId;
  const inputConversationId = spaces.dialogueId;
  const m1Input = {
    id: "m1-input-1",
    projectId: inputProjectId,
    conversationId: inputConversationId,
    author: {
      principalId: localAccess.principalId,
      actantId: localAccess.actantId,
    },
    targetActantId: morphzAgentAccess.actantId,
    body: "修改问候语并核对目录",
    createdAt: time,
  };

  const threadM1 = {
    projectId: inputProjectId,
    conversationId: inputConversationId,
    id: "thread-m1",
    inputId: m1Input.id,
    rootId: "root-m1",
    sessionId: "sess-m1",
    contextId: "ctx-m1",
    kind: "execution",
    title: "修改问候语",
    phase: "running",
    lifecycle: "open",
    revision: 1,
    updatedAt: time,
  };
  const toolEditMessage: LiveMessage = {
    id: "tool-edit-m1",
    projectId: inputProjectId,
    conversationId: inputConversationId,
    inputId: m1Input.id,
    threadId: "thread-m1",
    rootId: "root-m1",
    artifactId: null,
    kind: "tool",
    createdAt: time,
    text: "",
    tool: {
      name: "edit",
      arguments: JSON.stringify({
        path: `${repoDir}/src/app.ts`,
        edits: [
          {
            old_text: "return `hello ${name}`;",
            new_text: "return `hi, ${name}!`;",
          },
        ],
      }),
      status: "success",
      result: "已修改 src/app.ts",
    },
  };

  const rpcCalls: string[] = [];

  const decorateRuntime = (runtime: Record<string, unknown>) => {
    const existingHarnesses = Array.isArray(runtime.harnesses)
      ? (runtime.harnesses as Array<{ id: string; version: string }>)
      : [];
    const existingActivity =
      runtime.activity && typeof runtime.activity === "object"
        ? (runtime.activity as {
            objectives?: unknown[];
            threads?: unknown[];
          })
        : {};
    return {
      ...runtime,
      configured: true,
      connected: true,
      harnesses: [
        ...existingHarnesses.filter((h) => h.id !== "morphz.coding"),
        { id: "morphz.coding", version: "1.1.0" },
      ],
      activity: {
        available: true,
        truncated: false,
        openWorkComplete: true,
        objectives: existingActivity.objectives ?? [],
        threads: [threadM1, ...(existingActivity.threads ?? [])],
      },
    };
  };

  const decorateHistory = (history: Record<string, unknown>) => {
    const existingInputs = Array.isArray(history.inputs)
      ? (history.inputs as Array<{ id?: string }>)
      : [];
    const withInput = existingInputs.some((i) => i.id === m1Input.id)
      ? existingInputs
      : [m1Input, ...existingInputs];
    return {
      ...history,
      inputs: withInput,
      ...(history.runtime && typeof history.runtime === "object"
        ? { runtime: decorateRuntime(history.runtime as Record<string, unknown>) }
        : {}),
    };
  };

  await page.exposeBinding(
    "__codeM1HostInvoke",
    async (
      _source,
      request: ApplicationInvocation,
    ): Promise<ApplicationReply> => {
      rpcCalls.push(request.method);
      if (request.method === "models") {
        return {
          ok: true,
          value: {
            current: "isolated-project-conversation-model",
            options: [
              {
                id: "isolated-project-conversation-model",
                label: "TEST Code M1 模型",
                supported_reasoning_efforts: ["low", "medium", "high"],
              },
            ],
            reasoning: { current: "medium", levels: ["low", "medium", "high"] },
          },
        };
      }
      try {
        let value = await invokeApplication(
          messageHost.session(),
          request.method,
          request.params,
          request.identityGeneration || identityGen,
          new AbortController().signal,
        );
        if (request.method === "platform.bootstrap" && value && typeof value === "object") {
          const boot = value as Record<string, unknown>;
          const startup =
            boot.startup && typeof boot.startup === "object"
              ? (boot.startup as Record<string, unknown>)
              : undefined;
          value = {
            ...boot,
            ...(boot.runtime && typeof boot.runtime === "object"
              ? { runtime: decorateRuntime(boot.runtime as Record<string, unknown>) }
              : {}),
            ...(startup?.history && typeof startup.history === "object"
              ? {
                  startup: {
                    ...startup,
                    history: decorateHistory(startup.history as Record<string, unknown>),
                  },
                }
              : {}),
          };
        } else if (request.method === "runtime.snapshot" && value && typeof value === "object") {
          value = decorateRuntime(value as Record<string, unknown>);
        } else if (request.method === "runtime.navigation" && value && typeof value === "object") {
          const nav = value as Record<string, unknown>;
          if (nav.runtime && typeof nav.runtime === "object") {
            value = {
              ...nav,
              runtime: decorateRuntime(nav.runtime as Record<string, unknown>),
            };
          }
        } else if (request.method === "conversations.history" && value && typeof value === "object") {
          value = decorateHistory(value as Record<string, unknown>);
        }
        return { ok: true, value };
      } catch (error) {
        return { ok: false, error: applicationFailure(error) };
      }
    },
  );

  await page.addInitScript((initialMessage: LiveMessage) => {
    const streamListeners = new Set<(event: unknown) => void>();
    const activePlatformIds = new Set<string>();
    const bridge = window as unknown as {
      __codeM1HostInvoke: (req: ApplicationInvocation) => Promise<ApplicationReply>;
    };
    Object.defineProperty(window, "morphzDesktop", {
      configurable: true,
      value: {
        directories: {
          choose: async () => [],
        },
        application: {
          invoke: (req: ApplicationInvocation) => bridge.__codeM1HostInvoke(req),
          cancel() {},
          onStream(cb: (event: unknown) => void) {
            streamListeners.add(cb);
            return () => {
              streamListeners.delete(cb);
            };
          },
          async subscribe(id: string, scope?: { kind?: string }) {
            if (scope?.kind === "platform") {
              activePlatformIds.add(id);
              queueMicrotask(() => {
                if (!activePlatformIds.has(id)) return;
                for (const cb of streamListeners) {
                  cb({
                    id,
                    value: {
                      connected: true,
                      messages: [initialMessage],
                    },
                  });
                }
              });
            }
          },
          unsubscribe(id: string) {
            activePlatformIds.delete(id);
          },
        },
      },
    });
  }, toolEditMessage);

  try {
    await page.goto("/");
    await page
      .getByRole("navigation", { name: "主导航" })
      .getByRole("button", { name: "对话", exact: true })
      .click();
    await enableExperimentalApps(page);
    await page.getByRole("button", { name: "全部应用", exact: true }).click();
    await page.getByRole("button", { name: "打开Code", exact: true }).click();

    const codeView = page.locator(".code-view");
    await expect(codeView).toBeVisible();

    // Topbar shows 编码模式 badge & 审阅 button
    await expect(page.getByText("编码模式")).toBeVisible();
    await page.getByRole("button", { name: /审阅/ }).first().click();

    // Right inspector shows Code 单槽 ("工作区") with 变更 and 文件 tabs
    const inspector = page.locator(".code-inspector");
    await expect(inspector).toBeVisible();
    await expect(inspector.getByText("demo-repo · main")).toBeVisible();

    // Filter changes to 当前线程 (should isolate src/app.ts, hide untracked src/helper.ts)
    await inspector.getByRole("button", { name: "当前线程" }).click();
    await expect(inspector.getByRole("button", { name: /src\/app\.ts/ })).toBeVisible();
    await expect(inspector.getByRole("button", { name: /src\/helper\.ts/ })).toHaveCount(0);

    // Toggle back to 全部变更 & mark src/app.ts reviewed
    await inspector.getByRole("button", { name: "全部变更" }).click();
    await expect(inspector.getByRole("button", { name: /src\/helper\.ts/ })).toBeVisible();
    await inspector.getByRole("checkbox", { name: "标记已审阅 src/app.ts" }).check();
    await expect(inspector.getByText("已审阅 1/2")).toBeVisible();

    // Left sidebar expandable Code subtree shows workspace directory + branch
    const expandCode = page.getByRole("button", { name: "展开Code" });
    if ((await expandCode.count()) > 0) {
      await expandCode.click();
    }
    const codeSidebarTree = page.getByRole("region", { name: "Code 工作区" });
    await expect(codeSidebarTree).toBeVisible();
    await expect(codeSidebarTree.getByText("demo-repo")).toBeVisible();

    // Main canvas split Diff pane -> toggle Unified/Split & cite a line to Composer
    const pane = codeView.locator(".code-workspace-pane");
    await expect(pane).toBeVisible();
    await pane.getByRole("button", { name: "切换分栏 Diff" }).click();
    await expect(pane.locator(".code-diff-split-row").first()).toBeVisible();
    await pane.getByRole("button", { name: "切换统一 Diff" }).click();

    const addedLine = pane.locator(".code-diff-line.is-added").first();
    await expect(pane.getByRole("button", { name: "加入批注" })).toHaveCount(0);
    await expect(pane.getByRole("region", { name: "待发送批注" })).toHaveCount(0);
    await addedLine.locator(".code-diff-ln").last().click();
    const selectionToolbar = page.getByRole("toolbar", { name: "选文操作" });
    await expect(selectionToolbar).toBeVisible();
    await selectionToolbar.getByRole("button", { name: "加入对话" }).click();
    await expect(page.getByRole("dialog", { name: "引用 1 的评论" })).toBeVisible();
    await page.getByLabel("引用 1 的评论（可选）").fill("请核对此处问候语改动");
    await page.getByLabel("引用 1 的评论（可选）").press("Escape");
    const openComposerBtn = page.getByRole("button", { name: /向 Morphz 输入/ });
    if ((await openComposerBtn.count()) > 0) {
      await openComposerBtn.click();
    }
    const quoteDrafts = page.getByRole("group", { name: "选文与评论" });
    await expect(quoteDrafts).toContainText("请核对此处问候语改动");
    await expect(
      quoteDrafts.getByRole("button", { name: "编辑引用 1 的评论", exact: true }),
    ).toHaveAttribute("title", /hi, \$\{name\}/);

    mkdirSync(ARTIFACT_SCREENSHOTS_DIR, { recursive: true });
    await page.screenshot({
      path: join(ARTIFACT_SCREENSHOTS_DIR, "code-m1-wide-light.png"),
    });
    const collapseComposerBtn = page.getByRole("button", { name: "收起 AI 输入框" });
    if ((await collapseComposerBtn.count()) > 0) {
      await collapseComposerBtn.click();
    }

    // Switch to 文件 tab, expand src/, open README.md, perform light edit
    await inspector.getByRole("tab", { name: "文件" }).click();
    await inspector.getByRole("button", { name: "src", exact: true }).click();
    await expect(inspector.getByRole("button", { name: /app\.ts/ })).toBeVisible();
    await inspector.getByRole("button", { name: /README\.md/ }).click();

    await pane.getByRole("button", { name: "编辑", exact: true }).click();
    const editor = pane.getByRole("textbox", { name: "编辑 README.md" });
    await editor.fill("# Demo Repo\nUpdated from Code M1\n");
    await pane.getByRole("button", { name: "保存", exact: true }).click();
    await expect(pane.getByText("Updated from Code M1")).toBeVisible();

    // Test narrow viewport responsive collapse (< 860px)
    await page.setViewportSize({ width: 780, height: 820 });
    await expect(pane.getByRole("button", { name: "返回执行流" })).toBeVisible();
    await page.screenshot({
      path: join(ARTIFACT_SCREENSHOTS_DIR, "code-m1-narrow-light.png"),
    });

    // Test wide dark mode screenshot (show Split Diff view for updated README.md)
    await page.setViewportSize({ width: 1440, height: 960 });
    await pane.getByRole("button", { name: "Diff", exact: true }).click();
    await expect(pane.locator(".code-diff-line.is-added").first()).toBeVisible();
    await pane.getByRole("button", { name: "切换分栏 Diff" }).click();
    await expect(pane.locator(".code-diff-split-row").first()).toBeVisible();
    await page.emulateMedia({ colorScheme: "dark" });
    await page.getByRole("button", { name: "外观设置" }).click();
    await page
      .getByRole("group", { name: "外观模式" })
      .getByRole("button", { name: "暗色", exact: true })
      .click();
    await page.keyboard.press("Escape");
    await expect(page.locator(".app")).toHaveAttribute("data-appearance", "dark");
    await page.screenshot({
      path: join(ARTIFACT_SCREENSHOTS_DIR, "code-m1-wide-dark.png"),
    });

    // Leaving Code stops workspace-code.* RPC calls (hidden zero I/O)
    const callsBeforeLeave = rpcCalls.filter((c) => c.startsWith("workspace-code.")).length;
    await page
      .getByRole("navigation", { name: "主导航" })
      .getByRole("button", { name: "对话", exact: true })
      .click();
    await page.waitForTimeout(300);
    const callsAfterLeave = rpcCalls.filter((c) => c.startsWith("workspace-code.")).length;
    expect(callsAfterLeave).toBe(callsBeforeLeave);
  } finally {
    rmSync(rootTmp, { recursive: true, force: true });
  }
});
