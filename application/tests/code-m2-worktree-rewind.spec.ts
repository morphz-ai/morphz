import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { Locator } from "@playwright/test";
import { enableExperimentalApps } from "./interaction-helpers.js";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  applicationFailure,
  invokeApplication,
} from "../packages/application/src/application.js";
import { CodeCheckpointStore } from "../packages/application/src/code-checkpoint-store.js";
import {
  SHADOW_REF_PREFIX,
  WorkspaceCodeService,
} from "../packages/application/src/workspace-code-service.js";
import type {
  ApplicationInvocation,
  ApplicationReply,
} from "../packages/core/src/application-api.js";
import type { LiveMessage } from "../packages/core/src/live-conversation.js";
import { localAccess, morphzAgentAccess } from "../packages/core/src/model.js";
import { expect, test } from "./project-conversation-fixture.js";

test.use({ localFiles: true });
if (process.env.MORPHZ_TEST_BROWSER_EXECUTABLE) {
  test.use({
    launchOptions: {
      executablePath: process.env.MORPHZ_TEST_BROWSER_EXECUTABLE,
    },
  });
}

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
  process.env.MORPHZ_TEST_SCREENSHOTS ||
  join(tmpdir(), "morphz-test-screenshots");

test("Code M2 跨项目树、Worktree 创建/强删、Turn Diff、快照回滚/撤销与并发冲突分叉 E2E 验收", async ({
  page,
  messageHost,
}) => {
  const rootTmp = realpathSync(mkdtempSync(join(tmpdir(), "morphz-code-m2-e2e-")));
  const worktreesBase = join(rootTmp, "worktrees-home");
  const repoDir = join(rootTmp, "m2-repo");
  const apiDir = join(rootTmp, "svc-api");
  const webDir = join(rootTmp, "svc-web");
  const refDir1 = join(rootTmp, "ref-one");
  const refDir2 = join(rootTmp, "ref-two");
  const unaddedDir = join(rootTmp, "unadded-dir");
  mkdirSync(join(repoDir, "src"), { recursive: true });
  mkdirSync(join(repoDir, "dist"), { recursive: true });
  mkdirSync(apiDir, { recursive: true });
  mkdirSync(webDir, { recursive: true });
  mkdirSync(refDir1, { recursive: true });
  mkdirSync(refDir2, { recursive: true });
  mkdirSync(unaddedDir, { recursive: true });
  writeFileSync(join(apiDir, "package.json"), '{"name":"svc-api"}\n');
  writeFileSync(join(webDir, "package.json"), '{"name":"svc-web"}\n');
  writeFileSync(join(refDir1, "README.md"), "# Ref One\n");
  writeFileSync(join(refDir2, "README.md"), "# Ref Two\n");
  writeFileSync(join(unaddedDir, "README.md"), "# Unadded Dir\n");

  const pendingPickSelections = new Map<string, Map<string, string>>();
  const pickQueue: string[][] = [[apiDir, webDir]];
  const chooseQueue: string[][] = [[refDir1], [refDir2]];
  let pickCallCount = 0;
  let chooseCallCount = 0;

  const prevWorktreesDir = process.env.MORPHZ_WORKTREES_DIR;
  process.env.MORPHZ_WORKTREES_DIR = worktreesBase;

  git(repoDir, "init", "-b", "main");
  writeFileSync(join(repoDir, ".gitignore"), "dist/\nignored.log\n");
  writeFileSync(join(repoDir, "src", "counter.ts"), "export const count = 1;\n");
  writeFileSync(join(repoDir, "dist", "build.js"), "ignored build artifact\n");
  writeFileSync(join(repoDir, "ignored.log"), "keep-me\n");
  git(repoDir, "add", ".gitignore", "src/counter.ts");
  git(repoDir, "commit", "-m", "initial commit");

  const identityGen = "TEST-code-m2-gen";
  const spaces = (await invokeApplication(
    messageHost.session(),
    "spaces.ensure",
    {},
    identityGen,
    new AbortController().signal,
  )) as { deskId: string; dialogueId: string };

  // Authorize as a Quick Folder in personal dialogue initially
  await messageHost.session().directoryScope({
    projectId: spaces.deskId,
    conversationId: spaces.dialogueId,
  });
  const quickGrant = messageHost.localFiles!.authorizeDirectory(
    repoDir,
    spaces.deskId,
    spaces.dialogueId,
    localAccess,
  );

  // Also pre-create a separate active project (0 dirs) and an unadded project (with 1 dir)
  // to verify: 1) unadded projects with directories never auto-pollute Code sidebar;
  // 2) existing project picker shows directory badges without treating them as "已在 Code".
  await invokeApplication(
    messageHost.session(),
    "projects.create",
    {
      commandId: randomUUID(),
      projectId: "proj-existing-m2",
      title: "Existing Reference Project",
      contextMode: "isolated",
    },
    identityGen,
    new AbortController().signal,
  );
  await invokeApplication(
    messageHost.session(),
    "projects.create",
    {
      commandId: randomUUID(),
      projectId: "proj-unadded-m2",
      title: "Unadded Dir Project",
      contextMode: "shared",
    },
    identityGen,
    new AbortController().signal,
  );
  await messageHost.session().directoryScope({
    projectId: "proj-unadded-m2",
  });
  messageHost.localFiles!.authorizeProjectDirectory(
    unaddedDir,
    "proj-unadded-m2",
    localAccess,
  );

  const svc = new WorkspaceCodeService();
  const cpStore = new CodeCheckpointStore(
    join(messageHost.directory, "code-checkpoints.sqlite"),
  );

  // Dynamic active project/turn tracking after promote
  let promotedProjectId: string | null = null;
  let promotedGrantId = quickGrant.grantId;

  const t1PreRef = `${SHADOW_REF_PREFIX}in-m2-1/${quickGrant.grantId}/pre`;
  const t1Pre = await svc.captureShadowSnapshot(repoDir, t1PreRef);
  expect(t1Pre.isGitRepo).toBe(true);

  writeFileSync(join(repoDir, "src", "counter.ts"), "export const count = 2;\n");
  const t1PostRef = `${SHADOW_REF_PREFIX}in-m2-1/${quickGrant.grantId}/post`;
  const t1Post = await svc.captureShadowSnapshot(repoDir, t1PostRef);
  expect(t1Post.isGitRepo).toBe(true);

  const t1Time = "2026-12-16T05:00:00Z";
  const buildDynamicInput = (projId: string, convId: string, body: string, id: string) => ({
    id,
    projectId: projId,
    conversationId: convId,
    author: {
      principalId: localAccess.principalId,
      actantId: localAccess.actantId,
    },
    targetActantId: morphzAgentAccess.actantId,
    body,
    createdAt: t1Time,
  });

  const buildDynamicThread = (projId: string, convId: string) => ({
    projectId: projId,
    conversationId: convId,
    id: "thread-m2-1",
    inputId: "in-m2-1",
    rootId: "root-m2-1",
    sessionId: "sess-m2-1",
    contextId: "ctx-m2-1",
    kind: "execution",
    title: "更新计数器初始值",
    phase: "idle",
    lifecycle: "completed",
    revision: 1,
    updatedAt: t1Time,
  });

  const buildDynamicMsg = (projId: string, convId: string): LiveMessage => ({
    id: "msg-m2-tool-1",
    projectId: projId,
    conversationId: convId,
    inputId: "in-m2-1",
    threadId: "thread-m2-1",
    rootId: "root-m2-1",
    artifactId: null,
    kind: "tool",
    createdAt: t1Time,
    text: "",
    tool: {
      name: "edit",
      arguments: JSON.stringify({
        path: `${repoDir}/src/counter.ts`,
        edits: [
          { old_text: "export const count = 1;", new_text: "export const count = 2;" },
        ],
      }),
      status: "success",
      result: "已更新 src/counter.ts",
    },
  });

  const rpcCalls: string[] = [];

  const decorateRuntime = (runtime: Record<string, unknown>) => {
    const activeProj = promotedProjectId ?? spaces.dialogueId;
    const activeConv = promotedProjectId ?? spaces.dialogueId;
    const existingHarnesses = Array.isArray(runtime.harnesses)
      ? (runtime.harnesses as Array<{ id: string; version: string }>)
      : [];
    const existingActivity =
      runtime.activity && typeof runtime.activity === "object"
        ? (runtime.activity as { objectives?: unknown[]; threads?: unknown[] })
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
        threads: [
          buildDynamicThread(activeProj, activeConv),
          ...(existingActivity.threads ?? []),
        ],
      },
    };
  };

  const decorateHistory = (history: Record<string, unknown>) => {
    const activeProj = promotedProjectId ?? spaces.dialogueId;
    const activeConv = promotedProjectId ?? spaces.dialogueId;
    const existingInputs = Array.isArray(history.inputs)
      ? (history.inputs as Array<{ id?: string }>)
      : [];
    const m2Input = buildDynamicInput(
      activeProj,
      activeConv,
      "把 counter 改为 2",
      "in-m2-1",
    );
    const withInput = existingInputs.some((i) => i.id === m2Input.id)
      ? existingInputs
      : [m2Input, ...existingInputs];
    return {
      ...history,
      inputs: withInput,
      ...(history.runtime && typeof history.runtime === "object"
        ? { runtime: decorateRuntime(history.runtime as Record<string, unknown>) }
        : {}),
    };
  };

  await page.exposeBinding(
    "__codeM2HostInvoke",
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
                label: "TEST Code M2 模型",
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
        if (request.method === "workspace-code.promote-to-project" && value && typeof value === "object") {
          const promoted = value as { projectId: string; grantId: string };
          promotedProjectId = promoted.projectId;
          promotedGrantId = promoted.grantId;
          // Record Turn 1 checkpoint directly under the promoted isolated Project
          cpStore.recordPreTurn({
            checkpointId: "cp-m2-1",
            projectId: promoted.projectId,
            conversationId: promoted.projectId,
            sessionId: "sess-m2-1",
            contextId: "ctx-m2-1",
            inputId: "in-m2-1",
            rootId: "root-m2-1",
            grantId: promoted.grantId,
            grantRoot: repoDir,
            isGitRepo: true,
            preRef: t1PreRef,
            preTreeOid: t1Pre.isGitRepo ? t1Pre.treeOid : null,
            createdAt: t1Time,
          });
          cpStore.recordPostTurn({
            inputId: "in-m2-1",
            grantId: promoted.grantId,
            postRef: t1PostRef,
            postTreeOid: t1Post.isGitRepo ? t1Post.treeOid : null,
            filesChanged: 1,
            addedLines: 1,
            removedLines: 1,
            updatedAt: "2026-12-16T05:00:30Z",
          });
        }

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

  await page.exposeBinding("__codeM2InitialMessage", () => {
    const activeProj = promotedProjectId ?? spaces.dialogueId;
    const activeConv = promotedProjectId ?? spaces.dialogueId;
    return buildDynamicMsg(activeProj, activeConv);
  });

  await page.exposeBinding("__codeM2PickDirectories", () => {
    pickCallCount += 1;
    const paths = pickQueue.shift();
    if (!paths || paths.length === 0) return null;
    const selectionId = randomUUID();
    const itemMap = new Map<string, string>();
    const items = paths.map((p) => {
      const id = randomUUID();
      itemMap.set(id, p);
      return { id, name: basename(p) || p, path: p };
    });
    pendingPickSelections.set(selectionId, itemMap);
    return { selectionId, items };
  });

  await page.exposeBinding(
    "__codeM2CommitSelection",
    (
      _src,
      selections: { selectionId: string; itemIds: string[] }[],
      projectId: string,
      conversationId?: string | null,
    ) => {
      const resolved: string[] = [];
      for (const batch of selections) {
        const map = pendingPickSelections.get(batch.selectionId);
        if (!map) continue;
        for (const id of batch.itemIds) {
          const p = map.get(id);
          if (p) resolved.push(p);
        }
        pendingPickSelections.delete(batch.selectionId);
      }
      if (resolved.length === 0) return [];
      return messageHost.localFiles!.selectDirectories(
        resolved,
        projectId,
        conversationId ?? undefined,
        localAccess,
      );
    },
  );

  await page.exposeBinding("__codeM2DiscardSelection", (_src, ids: string[]) => {
    for (const id of ids) pendingPickSelections.delete(id);
  });

  await page.exposeBinding(
    "__codeM2ChooseDirectories",
    (_src, projectId: string, conversationId?: string | null) => {
      chooseCallCount += 1;
      const paths = chooseQueue.shift();
      if (!paths || paths.length === 0) return null;
      return messageHost.localFiles!.selectDirectories(
        paths,
        projectId,
        conversationId ?? undefined,
        localAccess,
      );
    },
  );

  await page.addInitScript(() => {
    const streamListeners = new Set<(event: unknown) => void>();
    const activePlatformIds = new Set<string>();
    const bridge = window as unknown as {
      __codeM2HostInvoke: (req: ApplicationInvocation) => Promise<ApplicationReply>;
      __codeM2InitialMessage: () => Promise<LiveMessage>;
      __codeM2PickDirectories: () => Promise<unknown>;
      __codeM2CommitSelection: (
        selections: { selectionId: string; itemIds: string[] }[],
        projectId: string,
        conversationId?: string | null,
      ) => Promise<unknown[]>;
      __codeM2DiscardSelection: (ids: string[]) => Promise<void>;
      __codeM2ChooseDirectories: (
        projectId: string,
        conversationId?: string | null,
      ) => Promise<unknown[] | null>;
    };
    Object.defineProperty(window, "morphzDesktop", {
      configurable: true,
      value: {
        directories: {
          pick: () => bridge.__codeM2PickDirectories(),
          commitSelection: (
            selections: { selectionId: string; itemIds: string[] }[],
            projectId: string,
            conversationId?: string | null,
          ) => bridge.__codeM2CommitSelection(selections, projectId, conversationId),
          discardSelection: (ids: string[]) => bridge.__codeM2DiscardSelection(ids),
          choose: (projectId: string, conversationId?: string | null) =>
            bridge.__codeM2ChooseDirectories(projectId, conversationId),
        },
        application: {
          invoke: (req: ApplicationInvocation) => bridge.__codeM2HostInvoke(req),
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
              const msg = await bridge.__codeM2InitialMessage();
              if (!activePlatformIds.has(id)) return;
              for (const cb of streamListeners) {
                cb({
                  id,
                  value: {
                    connected: true,
                    messages: [msg],
                  },
                });
              }
            }
          },
          unsubscribe(id: string) {
            activePlatformIds.delete(id);
          },
        },
      },
    });
  });

  try {
    await page.setViewportSize({ width: 1440, height: 960 });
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

    // Expand Code left sidebar two-level tree
    const expandCode = page.getByRole("button", { name: "展开Code" });
    if ((await expandCode.count()) > 0) {
      await expandCode.click();
    }
    const codeSidebar = page.getByRole("region", { name: "Code 工作区" });
    await expect(codeSidebar).toBeVisible();
    await expect(codeSidebar.getByText("m2-repo")).toBeVisible();
    // Pre-existing project that already has a directory grant MUST NOT auto-appear in Code
    await expect(codeSidebar.getByText("Unadded Dir Project")).toHaveCount(0);

    // 1. Quick Folder -> 关联到项目 (default shared inside 高级选项; expand to test isolated)
    await codeSidebar.getByRole("button", { name: "关联" }).click();
    const promoteDialog = page.getByRole("dialog", { name: "关联目录到项目" });
    await expect(promoteDialog).toBeVisible();
    await promoteDialog.getByPlaceholder("输入项目名称").fill("M2 Code Project");
    await promoteDialog.getByText("高级选项").click();
    const promoteIsoCheckbox = promoteDialog.getByRole("checkbox", {
      name: /使用独立上下文/,
    });
    await expect(promoteIsoCheckbox).not.toBeChecked();
    await promoteIsoCheckbox.check();
    await promoteDialog.getByRole("button", { name: "确认关联" }).click();
    await expect(promoteDialog).toHaveCount(0);
    await expect(
      codeSidebar.getByRole("button", { name: "M2 Code Project", exact: true }),
    ).toBeVisible();

    // 2. Turn Checkpoint bar -> open 本轮变更 Turn Diff
    const cpBar = codeView.getByRole("region", { name: "轮次检查点" });
    await expect(cpBar).toBeVisible();
    await expect(cpBar.getByText("修改 1 文件")).toBeVisible();
    await cpBar.getByRole("button", { name: /修改 1 文件/ }).click();

    const inspector = page.locator(".code-inspector");
    await expect(inspector).toBeVisible();
    await expect(inspector.getByRole("button", { name: "本轮变更" })).toBeVisible();
    const pane = codeView.locator(".code-workspace-pane");
    await expect(pane).toBeVisible();
    const addedLine = pane.locator(".code-diff-line.is-added", {
      hasText: "export const count = 2;",
    });
    await expect(addedLine).toBeVisible();
    await expect(
      addedLine.locator('.code-diff-sign[data-sign="+"]'),
    ).toBeAttached();

    // 3. Code sidebar mirrors Projects session UX: create a new session while staying inside Code, no Worktree buttons exposed
    await expect(codeSidebar.getByRole("button", { name: "新建 Worktree" })).toHaveCount(0);
    await codeSidebar
      .getByRole("button", { name: "M2 Code Project", exact: true })
      .hover();
    await codeSidebar.getByRole("button", { name: /新建项目对话：M2 Code Project/ }).click();
    await expect(codeView).toBeVisible();
    await expect(
      codeSidebar.getByRole("button", { name: "M2 Code Project", exact: true }),
    ).toBeVisible();

    // 4. Switch back to the original project session owning the turn checkpoint,
    // close the diff pane if open, then open Rewind dialog -> execute files-only rewind -> Undo.
    await codeSidebar
      .getByRole("button", { name: "M2 Code Project", exact: true })
      .click();
    const backToStream = codeView.getByRole("button", { name: "返回执行流" });
    if ((await backToStream.count()) > 0 && (await backToStream.isVisible())) {
      await backToStream.click();
    }
    await cpBar.getByRole("button", { name: "回滚到此步前" }).click();
    const rewindDialog = page.getByRole("dialog", { name: /回滚|分叉/ });
    await expect(rewindDialog).toBeVisible();
    mkdirSync(ARTIFACT_SCREENSHOTS_DIR, { recursive: true });
    await page.screenshot({
      path: join(ARTIFACT_SCREENSHOTS_DIR, "code-m2-rewind-dialog.png"),
    });
    // Switch explicitly to 仅回滚文件 (since mock Runtime isn't serving cognitive-versions HTTP)
    const filesOnlyBtn = rewindDialog.getByRole("button", { name: "仅回滚文件" });
    if ((await filesOnlyBtn.count()) > 0 && (await filesOnlyBtn.isEnabled())) {
      await filesOnlyBtn.click();
    }
    await rewindDialog.getByRole("button", { name: "恢复工作区文件" }).click();
    await expect(rewindDialog).toHaveCount(0);

    expect(readFileSync(join(repoDir, "src", "counter.ts"), "utf8")).toBe(
      "export const count = 1;\n",
    );
    // .gitignored files MUST survive intact
    expect(readFileSync(join(repoDir, "ignored.log"), "utf8")).toBe("keep-me\n");
    expect(readFileSync(join(repoDir, "dist", "build.js"), "utf8")).toBe(
      "ignored build artifact\n",
    );

    // One-click Undo Rewind restores pre-rewind edit!
    const undoBtn = page.getByRole("button", { name: "撤销回滚" });
    await expect(undoBtn).toBeVisible();
    await undoBtn.click();
    await expect(page.getByRole("button", { name: /撤销回滚|撤销中/ })).toHaveCount(0);
    expect(readFileSync(join(repoDir, "src", "counter.ts"), "utf8")).toBe(
      "export const count = 2;\n",
    );

    // Light wide screenshot (before injecting conflict, showing clean state)
    await page.screenshot({
      path: join(ARTIFACT_SCREENSHOTS_DIR, "code-m2-wide-light.png"),
    });

    // Dark wide screenshot via real UI settings toggle
    await page.emulateMedia({ colorScheme: "dark" });
    await page.getByRole("button", { name: "外观设置" }).click();
    await page
      .getByRole("group", { name: "外观模式" })
      .getByRole("button", { name: "暗色", exact: true })
      .click();
    await page.keyboard.press("Escape");
    await expect(page.locator(".app")).toHaveAttribute("data-appearance", "dark");
    await page.screenshot({
      path: join(ARTIFACT_SCREENSHOTS_DIR, "code-m2-wide-dark.png"),
    });

    // 5. Concurrent-writer conflict: record later change in CodeCheckpointStore -> blocks in-place overwrite & forks
    cpStore.recordPreTurn({
      checkpointId: "cp-m2-2",
      projectId: promotedProjectId!,
      conversationId: promotedProjectId!,
      sessionId: "sess-m2-1",
      contextId: "ctx-m2-1",
      inputId: "in-m2-later",
      rootId: "root-m2-later",
      grantId: promotedGrantId,
      grantRoot: repoDir,
      isGitRepo: true,
      preRef: t1PostRef,
      preTreeOid: t1Post.isGitRepo ? t1Post.treeOid : null,
      createdAt: "2026-12-16T05:05:00Z",
    });
    cpStore.recordPostTurn({
      inputId: "in-m2-later",
      grantId: promotedGrantId,
      postRef: t1PostRef,
      postTreeOid: "b".repeat(40),
      filesChanged: 1,
      addedLines: 2,
      removedLines: 0,
      updatedAt: "2026-12-16T05:05:30Z",
    });
    // Trigger workspace refresh and open Rewind on cp-m2-1 -> conflict dialog must block in-place & show 从此步分叉
    await inspector.getByRole("button", { name: "刷新工作区状态" }).click();
    await codeSidebar.getByRole("button", { name: /^M2 Code Project\b/ }).click();
    await page.waitForTimeout(200);
    await cpBar.getByRole("button", { name: "回滚到此步前" }).click();
    const conflictDialog = page.getByRole("dialog", { name: /从此步分叉/ });
    await expect(conflictDialog).toBeVisible();
    await expect(conflictDialog.getByText(/检测到并发或后续改动/)).toBeVisible();
    await conflictDialog.getByRole("button", { name: "创建分叉 Worktree" }).click();
    await expect(conflictDialog).toHaveCount(0);
    // Forked file preserves pre-Turn1 state ('1') while original repoDir stays '2'
    expect(readFileSync(join(repoDir, "src", "counter.ts"), "utf8")).toBe(
      "export const count = 2;\n",
    );
    await expect(
      codeSidebar.getByRole("button", { name: "fork-in-m2-1", exact: true }),
    ).toBeVisible();

    // 5b. Unified 「+ 添加项目」: default shared context under 高级选项 + create multi-directory project
    await codeSidebar.getByRole("button", { name: "添加项目", exact: true }).click();
    const addProjectDialog = page.getByRole("dialog", { name: "添加项目到 Code" });
    await expect(addProjectDialog).toBeVisible();
    // Isolated context is folded inside 高级选项 and unchecked by default
    const advSummary = addProjectDialog.getByText("高级选项");
    await expect(advSummary).toBeVisible();
    await addProjectDialog.getByRole("button", { name: "选择目录…" }).click();
    const pickedList = addProjectDialog.getByRole("list", { name: "已选工作目录" });
    await expect(pickedList.getByText("svc-api", { exact: true })).toBeVisible();
    await expect(pickedList.getByText("svc-web", { exact: true })).toBeVisible();
    const nameInput = addProjectDialog.getByPlaceholder("输入项目名称，选目录后自动填充");
    await expect(nameInput).toHaveValue("svc-api");
    await nameInput.fill("Multi Dir Workspace");
    await page.screenshot({
      path: join(ARTIFACT_SCREENSHOTS_DIR, "code-m2-add-project-dialog.png"),
    });
    await addProjectDialog.getByRole("button", { name: "创建并打开" }).click();
    await expect(addProjectDialog).toHaveCount(0);
    await expect(
      codeSidebar.getByRole("button", { name: "Multi Dir Workspace", exact: true }),
    ).toBeVisible();
    // Commit d31a75b8b keeps the Code sidebar focused on project sessions;
    // multi-directory switching lives in the inspector select ("切换授权工作区").
    await page
      .getByRole("button", { name: "Multi Dir Workspace · svc-api" })
      .click();
    const grantSelect = inspector.getByRole("combobox", { name: "切换授权工作区" });
    await expect(grantSelect).toBeVisible();
    await grantSelect.selectOption({ label: "svc-web" });
    await expect(
      page.getByRole("button", { name: "Multi Dir Workspace · svc-web" }),
    ).toBeVisible();

    // Bind an existing project ("Existing Reference Project") using Morphz searchable picker WITHOUT forced directory chooser
    await codeSidebar.getByRole("button", { name: "添加项目", exact: true }).click();
    await expect(addProjectDialog).toBeVisible();
    await addProjectDialog.getByRole("button", { name: "已有项目" }).click();
    await expect(
      addProjectDialog.getByRole("button", { name: "选择目录…" }),
    ).toHaveCount(0);
    const projectListbox = addProjectDialog.getByRole("listbox", {
      name: "选择已有项目",
    });
    await expect(projectListbox).toBeVisible();
    // Unadded Dir Project shows its 1 dir badge, is NOT tagged as 已在 Code, and primary action stays 添加到 Code
    const unaddedOption = projectListbox.getByRole("option", {
      name: /Unadded Dir Project/,
    });
    await expect(unaddedOption).toContainText("已挂 1 目录");
    await expect(unaddedOption).not.toContainText("已在 Code");
    await unaddedOption.click();
    await expect(addProjectDialog.getByRole("button", { name: "添加项目到 Code" })).toBeVisible();

    const refOption = projectListbox.getByRole("option", {
      name: /Existing Reference Project/,
    });
    await refOption.click();
    await expect(refOption).toHaveAttribute("aria-selected", "true");
    await page.screenshot({
      path: join(
        ARTIFACT_SCREENSHOTS_DIR,
        "code-m2-add-existing-project-dialog.png",
      ),
    });
    await addProjectDialog.getByRole("button", { name: "添加项目到 Code" }).click();
    await expect(addProjectDialog).toHaveCount(0);
    expect(pickCallCount).toBe(1);
    expect(chooseCallCount).toBe(0);
    await expect(
      codeSidebar.getByRole("button", { name: "Existing Reference Project", exact: true }),
    ).toBeVisible();
    await expect(
      codeSidebar.getByRole("button", { name: "Multi Dir Workspace", exact: true }),
    ).toBeVisible();

    // 5c. Drag Code from Running area -> Pinned area -> click/switch -> drag back to Running area:
    // added projects (both directory-backed & 0-directory pinned) MUST remain and Code MUST NOT kick back to desk.
    const dragBetween = async (from: Locator, to: { x: number; y: number }) => {
      const box = (await from.boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(to.x, to.y, { steps: 12 });
      await page.mouse.up();
    };
    const mainNav = page.getByRole("navigation", { name: "主导航", exact: true });
    const runningList = page.getByRole("region", { name: "运行中的应用", exact: true });
    const codeRunningTrigger = runningList.locator(
      '[data-sidebar-running-key="morphz.code@1.0.0"] .sidebar-running-trigger',
    );
    await expect(codeRunningTrigger).toBeVisible();
    const pinnedLast = mainNav.locator("[data-sidebar-key]").last();
    const pinnedLastBox = (await pinnedLast.boundingBox())!;
    await dragBetween(codeRunningTrigger, {
      x: pinnedLastBox.x + pinnedLastBox.width / 2,
      y: pinnedLastBox.y + pinnedLastBox.height - 2,
    });

    const codePinnedTrigger = mainNav.locator('[data-sidebar-key="morphz.code@1.0.0"]');
    await expect(codePinnedTrigger).toBeVisible();
    await expect(
      runningList.locator('[data-sidebar-running-key="morphz.code@1.0.0"]'),
    ).toHaveCount(0);
    await expect(
      codeSidebar.getByRole("button", { name: "Multi Dir Workspace", exact: true }),
    ).toBeVisible();
    await expect(
      codeSidebar.getByRole("button", { name: "Existing Reference Project", exact: true }),
    ).toBeVisible();

    // Clicking pinned Code or returning from 对话 keeps the active project instead of kicking back to desk
    await codePinnedTrigger.click();
    await expect(codeView).toBeVisible();
    await expect(codeView.getByRole("button", { name: "添加项目" })).toHaveCount(0);
    await mainNav.getByRole("button", { name: "对话", exact: true }).click();
    await codePinnedTrigger.click();
    await expect(codeView).toBeVisible();
    await expect(
      codeSidebar.getByRole("button", { name: "Multi Dir Workspace", exact: true }),
    ).toBeVisible();
    await expect(
      codeSidebar.getByRole("button", { name: "Existing Reference Project", exact: true }),
    ).toBeVisible();

    // Drag pinned Code back out below mainNav (unpin back to Running)
    const navBox = (await mainNav.boundingBox())!;
    await dragBetween(codePinnedTrigger, {
      x: navBox.x + navBox.width / 2,
      y: navBox.y + navBox.height + 48,
    });
    await expect(codePinnedTrigger).toHaveCount(0);
    await expect(codeRunningTrigger).toBeVisible();
    await expect(
      codeSidebar.getByRole("button", { name: "Multi Dir Workspace", exact: true }),
    ).toBeVisible();
    await expect(
      codeSidebar.getByRole("button", { name: "Existing Reference Project", exact: true }),
    ).toBeVisible();

    await mainNav.getByRole("button", { name: "对话", exact: true }).click();
    await codeRunningTrigger.click();
    await expect(codeView).toBeVisible();
    await expect(
      codeSidebar.getByRole("button", { name: "Existing Reference Project", exact: true }),
    ).toBeVisible();

    // Append 2 directories to Existing Reference Project via project menu extraMenuOptions,
    // then re-open via 已有项目 with 0 extra pickers
    const refGroup = codeSidebar.getByRole("group", {
      name: "Existing Reference Project的会话",
    });
    const openRefMenu = async () => {
      await refGroup
        .getByRole("button", { name: "Existing Reference Project", exact: true })
        .hover();
      await refGroup
        .getByRole("button", { name: "项目操作：Existing Reference Project" })
        .click();
    };
    await openRefMenu();
    await page
      .getByRole("button", { name: "为 Existing Reference Project 添加目录" })
      .click();
    await openRefMenu();
    await page
      .getByRole("button", { name: "为 Existing Reference Project 添加目录" })
      .click();
    expect(chooseCallCount).toBe(2);
    await page.getByRole("button", { name: /^Existing Reference Project · / }).click();
    const refGrantSelect = inspector.getByRole("combobox", {
      name: "切换授权工作区",
    });
    await expect(refGrantSelect.locator("option")).toHaveCount(2);
    await expect(refGrantSelect).toContainText("ref-one");
    await expect(refGrantSelect).toContainText("ref-two");

    await codeSidebar.getByRole("button", { name: "添加项目", exact: true }).click();
    await expect(addProjectDialog).toBeVisible();
    await addProjectDialog.getByRole("button", { name: "已有项目" }).click();
    const reopenedRefOption = addProjectDialog
      .getByRole("listbox", { name: "选择已有项目" })
      .getByRole("option", { name: /Existing Reference Project/ });
    await expect(reopenedRefOption).toContainText("目录：ref-one、ref-two");
    await reopenedRefOption.click();
    await addProjectDialog.getByRole("button", { name: "在 Code 中打开" }).click();
    await expect(addProjectDialog).toHaveCount(0);
    expect(chooseCallCount).toBe(2);

    // 5d. Strict Project <-> Code isolation: clicking a project under 左侧栏「项目」opens ProjectHub, NEVER Code!
    const projectSidebarList = page.locator(".sidebar .sidebar-project-list");
    await projectSidebarList.getByRole("button", { name: "M2 Code Project", exact: true }).click();
    await expect(codeView).toHaveCount(0);
    await expect(page.locator(".topbar .toolbar-title")).toHaveText("M2 Code Project");
    // Returning to Code restores the Code workspace & active project intact
    await codeRunningTrigger.click();
    await expect(codeView).toBeVisible();
    await expect(
      codeSidebar.getByRole("button", { name: "Existing Reference Project", exact: true }),
    ).toBeVisible();

    // Remove Existing Reference Project from Code sidebar (original project under 项目 stays intact)
    await openRefMenu();
    await page
      .getByRole("button", { name: "从 Code 移除 Existing Reference Project", exact: true })
      .click();
    await expect(
      codeSidebar.getByRole("button", { name: "Existing Reference Project", exact: true }),
    ).toHaveCount(0);
    await expect(
      projectSidebarList.getByRole("button", { name: "Existing Reference Project", exact: true }),
    ).toBeVisible();
    await page.waitForTimeout(400);

    // 6. Healthy idle zero polling & Hidden Code zero I/O
    const callsIdleStart = rpcCalls.filter((c) => c.startsWith("workspace-code.")).length;
    await page.waitForTimeout(1200);
    const callsIdleEnd = rpcCalls.filter((c) => c.startsWith("workspace-code.")).length;
    expect(callsIdleEnd).toBe(callsIdleStart);

    // Leave Code & collapse sidebar subtree
    const collapseCode = page.getByRole("button", { name: "收起Code" });
    if ((await collapseCode.count()) > 0) {
      await collapseCode.click();
    }
    await page
      .getByRole("navigation", { name: "主导航" })
      .getByRole("button", { name: "对话", exact: true })
      .click();
    const callsBeforeHidden = rpcCalls.filter((c) => c.startsWith("workspace-code.")).length;
    await page.waitForTimeout(500);
    const callsAfterHidden = rpcCalls.filter((c) => c.startsWith("workspace-code.")).length;
    expect(callsAfterHidden).toBe(callsBeforeHidden);
  } finally {
    cpStore.close();
    if (prevWorktreesDir === undefined) delete process.env.MORPHZ_WORKTREES_DIR;
    else process.env.MORPHZ_WORKTREES_DIR = prevWorktreesDir;
    rmSync(rootTmp, { recursive: true, force: true });
  }
});
