import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Application } from "../packages/application/src/application.js";
import { CodeCheckpointStore } from "../packages/application/src/code-checkpoint-store.js";
import { HumanPlatformAuthority } from "../packages/application/src/human-platform-authority.js";
import { LocalFiles } from "../packages/application/src/local-files.js";
import { PlatformWorkService } from "../packages/application/src/platform-work-service.js";
import {
  SHADOW_REF_PREFIX,
  WorkspaceCodeService,
} from "../packages/application/src/workspace-code-service.js";
import { WorkspaceStore } from "../packages/application/src/store.js";
import {
  DomainError,
  localAccess,
  morphzAgentAccess,
} from "../packages/core/src/model.js";
import { PlatformStore } from "../packages/platform/src/store.js";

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

async function createM2AppHarness(options: { rootTmp: string }) {
  const tenantId = `tenant-${randomUUID()}`;
  const authority = new HumanPlatformAuthority(
    tenantId,
    (access) =>
      access.principalId === localAccess.principalId &&
      access.actantId === localAccess.actantId,
  );
  const platform = await PlatformStore.sqlite(
    ":memory:",
    authority.verifier({
      async resolveActor() {
        return null;
      },
      async resolveActant({ tenantId: scope, actantId }) {
        if (scope !== tenantId) return null;
        if (actantId === localAccess.actantId) {
          return { principalId: localAccess.principalId, kind: "human" as const };
        }
        if (actantId === morphzAgentAccess.actantId) {
          return { principalId: morphzAgentAccess.principalId, kind: "agent" as const };
        }
        return null;
      },
      async resolveProjectAgent({ tenantId: scope }) {
        return scope === tenantId
          ? {
              principalId: morphzAgentAccess.principalId,
              actantId: morphzAgentAccess.actantId,
            }
          : null;
      },
      async verifyApplicationObject() {
        return false;
      },
    }),
  );
  await platform.provisionTenant(tenantId);

  const centerId = randomUUID();
  const localFiles = new LocalFiles(
    join(options.rootTmp, "local-files.json"),
    centerId,
  );
  const workspace = new WorkspaceStore(":memory:");
  const platformWork = {
    authority,
    service: new PlatformWorkService(platform, "single-host"),
  };

  let activeThreadsOnRoot: Set<string> = new Set();
  const laterConflictMap = new Map<string, boolean>();
  const adoptedRoutes: Array<Record<string, unknown>> = [];
  const restoredRoutes: Array<Record<string, unknown>> = [];
  let rewindCounter = 0;

  const mockRuntime = {
    isConnected: true,
    attachCodeCheckpoints() {},
    setProjectContextMode() {},
    syncProjectContextModes() {},
    notifyCodeWorkspaceChange() {},
    removeDirectorySelection: async (_id: string, _a: unknown, remove: () => void) => remove(),
    hasActiveThreadsOnRoot: (root: string) => activeThreadsOnRoot.has(root),
    resolveSessionRoute: () => ({
      sessionId: "sess-orig",
      contextId: "ctx-orig",
    }),
    listSessionCognitiveVersions: async () => ({
      items: [
        {
          event_id: "root-1",
          client_message_id: "input-1",
          created_at: "2026-12-16T04:00:00Z",
          mind_revision: 1,
          live_count: 1,
          available: true,
          unavailable_reason: null,
        },
        {
          event_id: "root-2",
          client_message_id: "input-2",
          created_at: "2026-12-16T04:05:00Z",
          mind_revision: 2,
          live_count: 2,
          available: true,
          unavailable_reason: null,
        },
      ],
      next_before_created: null,
      next_before_event_id: null,
      window_days: 30,
      window_points: 256,
    }),
    inspectSessionCognitiveVersion: async (_s: string, _a: unknown, cId: string, eId: string) => ({
      event_id: eId,
      client_message_id: cId,
      created_at: "2026-12-16T04:00:00Z",
      mind_revision: 1,
      live_count: 1,
      available: true,
      unavailable_reason: null,
    }),
    rewindSessionCognitiveVersion: async () => {
      rewindCounter += 1;
      return {
        session_id: `rewind_session_${rewindCounter}`,
        context_id: `rewind_ctx_${rewindCounter}`,
        input_event_id: "root-1",
        version_digest: `sha256:rewind-${rewindCounter}`,
        projected_hash: "h".repeat(64),
        observations: 2,
        duplicate: false,
      };
    },
    adoptRewoundSession: (params: Record<string, unknown>) => {
      adoptedRoutes.push(params);
    },
    restoreRewoundRoute: (params: Record<string, unknown>) => {
      restoredRoutes.push(params);
    },
    detectConcurrentWorkspaceWriters: (
      _root: string,
      target: { checkpointId: string; inputId: string },
    ) => {
      if (laterConflictMap.get(target.checkpointId)) {
        return [
          {
            inputId: "input-concurrent-2",
            threadId: "thread-2",
            title: "Concurrent write turn",
            status: "completed" as const,
          },
        ];
      }
      return [];
    },
  };

  const app = new Application(workspace, {
    runtime: mockRuntime as unknown as import("../packages/application/src/runtime.js").RuntimeBridge,
    platformWork,
    localFiles,
  });

  return {
    app,
    localFiles,
    platform,
    activeThreadsOnRoot,
    laterConflictMap,
    adoptedRoutes,
    restoredRoutes,
    session: app.session(localAccess, () => {}),
  };
}

test("WorkspaceCodeService shadow snapshots leave user git clean, preserve .gitignore, and support restore/undo", async (t) => {
  const rootTmp = realpathSync(mkdtempSync(join(tmpdir(), "morphz-shadow-")));
  const repoDir = join(rootTmp, "repo");
  const plainDir = join(rootTmp, "plain");
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(plainDir, { recursive: true });

  t.after(() => {
    rmSync(rootTmp, { recursive: true, force: true });
  });

  git(repoDir, "init", "-b", "main");
  writeFileSync(join(repoDir, ".gitignore"), "dist/\nignored.log\n");
  mkdirSync(join(repoDir, "src"), { recursive: true });
  mkdirSync(join(repoDir, "dist"), { recursive: true });
  writeFileSync(join(repoDir, "src", "main.ts"), "export const v = 1;\n");
  writeFileSync(join(repoDir, "dist", "bundle.js"), "ignored build output v1\n");
  writeFileSync(join(repoDir, "ignored.log"), "keep-me-always\n");
  git(repoDir, "add", ".gitignore", "src/main.ts");
  git(repoDir, "commit", "-m", "initial");

  // Pre-existing uncommitted edit + staged file
  writeFileSync(join(repoDir, "src", "main.ts"), "export const v = 2;\n");
  git(repoDir, "add", "src/main.ts");
  writeFileSync(join(repoDir, "src", "extra.ts"), "export const extra = 1;\n");

  const statusBefore = git(repoDir, "status", "--porcelain");
  const headBefore = git(repoDir, "rev-parse", "HEAD");
  const headsBefore = git(repoDir, "for-each-ref", "refs/heads/");
  const stashBefore = git(repoDir, "stash", "list");

  const service = new WorkspaceCodeService();
  const preRef = `${SHADOW_REF_PREFIX}t1/g1/pre`;
  const preSnap = await service.captureShadowSnapshot(repoDir, preRef);
  assert.equal(preSnap.isGitRepo, true);

  // User git state must be 100% untouched
  assert.equal(git(repoDir, "status", "--porcelain"), statusBefore);
  assert.equal(git(repoDir, "rev-parse", "HEAD"), headBefore);
  assert.equal(git(repoDir, "for-each-ref", "refs/heads/"), headsBefore);
  assert.equal(git(repoDir, "stash", "list"), stashBefore);

  // Simulate turn mutations: edit src/main.ts, add turn-new.ts, delete extra.ts
  writeFileSync(join(repoDir, "src", "main.ts"), "export const v = 999;\n");
  writeFileSync(join(repoDir, "src", "turn-new.ts"), "export const addedInTurn = true;\n");
  rmSync(join(repoDir, "src", "extra.ts"));
  writeFileSync(join(repoDir, "dist", "bundle.js"), "ignored build output updated\n");

  const postRef = `${SHADOW_REF_PREFIX}t1/g1/post`;
  const postSnap = await service.captureShadowSnapshot(repoDir, postRef);
  assert.equal(postSnap.isGitRepo, true);

  const stats = await service.diffSnapshotStats(repoDir, preRef, postRef);
  assert.equal(stats.filesChanged, 3);
  assert.ok(stats.addedLines >= 2);

  const grant = {
    grantId: randomUUID(),
    root: repoDir,
    name: "repo",
    scope: "project" as const,
    projectId: "p1",
  };
  const filesPage = await service.listSnapshotChangedFiles(grant, {
    checkpointId: "cp-1",
    preRef,
    postRef,
    limit: 2,
  });
  assert.equal(filesPage.entries.length, 2);
  assert.equal(filesPage.hasMore, true);

  const turnDiff = await service.diffSnapshots(grant, {
    checkpointId: "cp-1",
    preRef,
    postRef,
    relativePath: "src/main.ts",
  });
  assert.equal(turnDiff.mode, "turn");
  assert.match(turnDiff.patch, /\+export const v = 999;/);

  // Restore to preRef with safety backup
  const backupRef = "refs/morphz/rewind-backups/bkp-1";
  await service.restoreSnapshot(repoDir, preRef, backupRef);
  assert.equal(readFileSync(join(repoDir, "src", "main.ts"), "utf8"), "export const v = 2;\n");
  assert.equal(readFileSync(join(repoDir, "src", "extra.ts"), "utf8"), "export const extra = 1;\n");
  assert.equal(existsSync(join(repoDir, "src", "turn-new.ts")), false);
  // .gitignored files MUST be preserved!
  assert.equal(readFileSync(join(repoDir, "ignored.log"), "utf8"), "keep-me-always\n");
  assert.equal(
    readFileSync(join(repoDir, "dist", "bundle.js"), "utf8"),
    "ignored build output updated\n",
  );
  // User real index remains staged at v=2? Wait: real .git/index was never touched
  assert.equal(git(repoDir, "rev-parse", "HEAD"), headBefore);

  // Undo rewind via safety backup ref
  await service.restoreSnapshot(repoDir, backupRef, "refs/morphz/rewind-backups/bkp-undo");
  assert.equal(readFileSync(join(repoDir, "src", "main.ts"), "utf8"), "export const v = 999;\n");
  assert.equal(existsSync(join(repoDir, "src", "turn-new.ts")), true);
  assert.equal(existsSync(join(repoDir, "src", "extra.ts")), false);

  // Non-Git directory graceful degradation (NEVER runs git init)
  writeFileSync(join(plainDir, "note.txt"), "hello\n");
  const plainSnap = await service.captureShadowSnapshot(plainDir, `${SHADOW_REF_PREFIX}plain/pre`);
  assert.equal(plainSnap.isGitRepo, false);
  assert.equal(existsSync(join(plainDir, ".git")), false);
});

test("CodeCheckpointStore paginates with keyset cursor and uses index seek query plan", () => {
  const store = new CodeCheckpointStore(":memory:");
  try {
    for (let i = 0; i < 50; i++) {
      const ts = `2026-12-16T04:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z`;
      store.recordPreTurn({
        checkpointId: `cp-${String(i).padStart(3, "0")}`,
        projectId: "proj-keyset",
        conversationId: "conv-keyset",
        sessionId: "sess-1",
        contextId: "ctx-1",
        inputId: `in-${i}`,
        rootId: `root-${i}`,
        grantId: "g-1",
        grantRoot: "/tmp/repo",
        isGitRepo: true,
        preRef: `${SHADOW_REF_PREFIX}in-${i}/pre`,
        preTreeOid: "a".repeat(40),
        createdAt: ts,
      });
    }

    const collected: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = store.listByScope({
        projectId: "proj-keyset",
        conversationId: "conv-keyset",
        cursor,
        limit: 15,
      });
      pages += 1;
      for (const item of page.items) collected.push(item.checkpointId);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);

    assert.equal(pages, 4);
    assert.equal(new Set(collected).size, 50);

    const plan = store.explainScopeQuery("proj-keyset", "conv-keyset");
    assert.match(plan, /idx_code_cp_scope/);
    assert.doesNotMatch(plan, /SCAN/i);
    assert.doesNotMatch(plan, /TEMP B-TREE/i);
  } finally {
    store.close();
  }
});

test("M2 Worktree Scheme A lifecycle, concurrent conflict fork, quick->project promote, and foreground-only auth", async (t) => {
  const rootTmp = realpathSync(mkdtempSync(join(tmpdir(), "morphz-code-m2-")));
  const worktreesBase = join(rootTmp, "custom-wt-base");
  const repoDir = join(rootTmp, "alpha-repo");
  const plainDir = join(rootTmp, "plain-quick");
  mkdirSync(join(repoDir, "src"), { recursive: true });
  mkdirSync(plainDir, { recursive: true });

  const prevEnv = process.env.MORPHZ_WORKTREES_DIR;
  process.env.MORPHZ_WORKTREES_DIR = worktreesBase;

  t.after(() => {
    if (prevEnv === undefined) delete process.env.MORPHZ_WORKTREES_DIR;
    else process.env.MORPHZ_WORKTREES_DIR = prevEnv;
    rmSync(rootTmp, { recursive: true, force: true });
  });

  git(repoDir, "init", "-b", "main");
  writeFileSync(join(repoDir, "src", "index.ts"), "export const state = 'clean';\n");
  git(repoDir, "add", ".");
  git(repoDir, "commit", "-m", "init");

  writeFileSync(join(plainDir, "readme.txt"), "quick note\n");

  const harness = await createM2AppHarness({ rootTmp });
  const { app, localFiles, activeThreadsOnRoot, laterConflictMap, session } = harness;

  const spaces = (await session.ensurePlatformSpaces()) as {
    deskId: string;
    dialogueId: string;
  };
  const quickGitGrant = localFiles.authorizeDirectory(
    repoDir,
    spaces.deskId,
    spaces.dialogueId,
    localAccess,
  );
  const quickPlainGrant = localFiles.authorizeDirectory(
    plainDir,
    spaces.deskId,
    spaces.dialogueId,
    localAccess,
  );

  // 1. listWorkspaces shows both quick folders
  const wsList1 = await session.workspaceCodeListWorkspaces();
  assert.equal(wsList1.workspaces.length, 2);
  assert.ok(wsList1.workspaces.every((w) => w.kind === "quick"));

  // 2. Foreground-only authority: collaborator and bearer must fail closed on all 5 M2 mutations
  const bearerSession = app.session(localAccess, () => {}, { authMode: "bearer" });
  const collabSession = app.session(
    { principalId: "collab_1", actantId: "act_1" },
    () => {},
    {
      authMode: "session",
      collaborator: {
        collaboratorId: "c1",
        principalId: "collab_1",
        actantId: "act_1",
        name: "Codex",
        kind: "agent",
      } as never,
    },
  );
  for (const unauthorized of [bearerSession, collabSession]) {
    await assert.rejects(
      () =>
        unauthorized.workspaceCodePromoteToProject({
          projectId: spaces.deskId,
          conversationId: spaces.dialogueId,
          grantId: quickGitGrant.grantId,
          mode: "create",
          title: "Blocked",
        }),
      (err: unknown) => err instanceof DomainError && err.code === "forbidden",
    );
    await assert.rejects(
      () =>
        unauthorized.workspaceCodeCreateWorktree({
          projectId: spaces.deskId,
          conversationId: spaces.dialogueId,
          grantId: quickGitGrant.grantId,
          branch: "feat/blocked",
        }),
      (err: unknown) => err instanceof DomainError && err.code === "forbidden",
    );
    await assert.rejects(
      () =>
        unauthorized.workspaceCodeRemoveWorktree({
          projectId: spaces.deskId,
          conversationId: spaces.dialogueId,
          grantId: quickGitGrant.grantId,
          worktreeId: "wt-1",
        }),
      (err: unknown) => err instanceof DomainError && err.code === "forbidden",
    );
    await assert.rejects(
      () =>
        unauthorized.workspaceCodeRewindTurn({
          projectId: spaces.deskId,
          conversationId: spaces.dialogueId,
          grantId: quickGitGrant.grantId,
          checkpointId: "cp-1",
          mode: "files-only",
          commandId: randomUUID(),
        }),
      (err: unknown) => err instanceof DomainError && err.code === "forbidden",
    );
    await assert.rejects(
      () =>
        unauthorized.workspaceCodeUndoRewind({
          backupId: "bkp-1",
          commandId: randomUUID(),
        }),
      (err: unknown) => err instanceof DomainError && err.code === "forbidden",
    );
  }
  // Ensure agent-tools.ts contains zero M2 mutation tool names
  const agentToolsSrc = readFileSync(
    join(process.cwd(), "packages", "application", "src", "agent-tools.ts"),
    "utf8",
  );
  for (const forbiddenTool of [
    "promote-to-project",
    "create-worktree",
    "remove-worktree",
    "rewind-turn",
    "undo-rewind",
  ]) {
    assert.equal(agentToolsSrc.includes(forbiddenTool), false);
  }

  // 3. Promote quick git folder to a dedicated isolated Project
  const promoted = await session.workspaceCodePromoteToProject({
    projectId: spaces.deskId,
    conversationId: spaces.dialogueId,
    grantId: quickGitGrant.grantId,
    mode: "create",
    title: "Alpha Project",
    contextMode: "isolated",
  });
  assert.equal(promoted.contextMode, "isolated");
  assert.equal(promoted.projectTitle, "Alpha Project");

  // 4. Create Worktree under Scheme A MORPHZ_WORKTREES_DIR + custom destination
  const wtCreated = await session.workspaceCodeCreateWorktree({
    projectId: promoted.projectId,
    grantId: promoted.grantId,
    branch: "feat/m2-wt",
  });
  assert.equal(wtCreated.worktree.branch, "feat/m2-wt");
  assert.ok(wtCreated.worktree.path.startsWith(worktreesBase));

  const customWtPath = join(rootTmp, "explicit-wt");
  const wtCustom = await session.workspaceCodeCreateWorktree({
    projectId: promoted.projectId,
    grantId: promoted.grantId,
    branch: "feat/custom-path",
    destinationPath: customWtPath,
  });
  assert.equal(wtCustom.worktree.path, customWtPath);

  const wtList = await session.workspaceCodeListWorktrees({
    projectId: promoted.projectId,
    grantId: promoted.grantId,
  });
  assert.equal(wtList.worktrees.length, 3);
  const mainWt = wtList.worktrees.find((w) => w.isMain)!;

  // Reject deleting main worktree
  await assert.rejects(
    () =>
      session.workspaceCodeRemoveWorktree({
        projectId: promoted.projectId,
        grantId: promoted.grantId,
        worktreeId: mainWt.worktreeId,
      }),
    (err: unknown) => err instanceof DomainError && err.code === "invalid",
  );

  // Reject deleting when active thread exists
  activeThreadsOnRoot.add(wtCreated.worktree.path);
  await assert.rejects(
    () =>
      session.workspaceCodeRemoveWorktree({
        projectId: promoted.projectId,
        grantId: promoted.grantId,
        worktreeId: wtCreated.worktree.worktreeId,
      }),
    (err: unknown) => err instanceof DomainError && err.code === "conflict",
  );
  activeThreadsOnRoot.clear();

  // Dirty worktree requires force
  writeFileSync(join(wtCreated.worktree.path, "dirty.txt"), "dirty\n");
  await assert.rejects(
    () =>
      session.workspaceCodeRemoveWorktree({
        projectId: promoted.projectId,
        grantId: promoted.grantId,
        worktreeId: wtCreated.worktree.worktreeId,
      }),
    (err: unknown) =>
      err instanceof DomainError && err.code === "conflict" && err.message.includes("dirty_worktree"),
  );
  const removedWt = await session.workspaceCodeRemoveWorktree({
    projectId: promoted.projectId,
    grantId: promoted.grantId,
    worktreeId: wtCreated.worktree.worktreeId,
    force: true,
  });
  assert.equal(removedWt.removed, true);
  assert.equal(existsSync(wtCreated.worktree.path), false);

  // 5. Turn Checkpoints, dual rewind + undo, and concurrent-writer conflict -> fork
  const svc = app.workspaceCodeService;
  const preRef1 = `${SHADOW_REF_PREFIX}input-1/${promoted.grantId}/pre`;
  const pre1 = await svc.captureShadowSnapshot(repoDir, preRef1);
  assert.equal(pre1.isGitRepo, true);
  writeFileSync(join(repoDir, "src", "index.ts"), "export const state = 'turn-1';\n");
  const postRef1 = `${SHADOW_REF_PREFIX}input-1/${promoted.grantId}/post`;
  const post1 = await svc.captureShadowSnapshot(repoDir, postRef1);
  assert.equal(post1.isGitRepo, true);

  app.codeCheckpoints.recordPreTurn({
    checkpointId: "cp-turn-1",
    projectId: promoted.projectId,
    conversationId: promoted.conversationId,
    sessionId: "sess-orig",
    contextId: "ctx-orig",
    inputId: "input-1",
    rootId: "root-1",
    grantId: promoted.grantId,
    grantRoot: repoDir,
    isGitRepo: true,
    preRef: preRef1,
    preTreeOid: pre1.treeOid,
    createdAt: "2026-12-16T04:00:00Z",
  });
  app.codeCheckpoints.recordPostTurn({
    inputId: "input-1",
    grantId: promoted.grantId,
    postRef: postRef1,
    postTreeOid: post1.treeOid,
    filesChanged: 1,
    addedLines: 1,
    removedLines: 1,
    updatedAt: "2026-12-16T04:01:00Z",
  });

  // Normal dual rewind + undo
  const dualCmd = randomUUID();
  const dualRes = await session.workspaceCodeRewindTurn({
    projectId: promoted.projectId,
    grantId: promoted.grantId,
    checkpointId: "cp-turn-1",
    mode: "dual",
    commandId: dualCmd,
  });
  assert.equal(dualRes.ok, true);
  assert.equal(readFileSync(join(repoDir, "src", "index.ts"), "utf8"), "export const state = 'clean';\n");
  assert.equal(harness.adoptedRoutes.length, 1);

  const undoRes = await session.workspaceCodeUndoRewind({
    backupId: dualRes.backupId!,
    commandId: randomUUID(),
  });
  assert.equal(undoRes.restored, true);
  assert.equal(readFileSync(join(repoDir, "src", "index.ts"), "utf8"), "export const state = 'turn-1';\n");
  assert.equal(harness.restoredRoutes.length, 1);

  // Concurrent conflict blocks dual/files-only, but fork creates a fresh Worktree + Project cleanly!
  laterConflictMap.set("cp-turn-1", true);
  const blocked = await session.workspaceCodeRewindTurn({
    projectId: promoted.projectId,
    grantId: promoted.grantId,
    checkpointId: "cp-turn-1",
    mode: "dual",
    commandId: randomUUID(),
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.conflictForkRequired, true);
  assert.equal(blocked.conflictingThreads?.length, 1);
  // Original file untouched
  assert.equal(readFileSync(join(repoDir, "src", "index.ts"), "utf8"), "export const state = 'turn-1';\n");

  const forked = await session.workspaceCodeRewindTurn({
    projectId: promoted.projectId,
    grantId: promoted.grantId,
    checkpointId: "cp-turn-1",
    mode: "fork",
    commandId: randomUUID(),
    forkBranch: "fork/from-turn-1",
  });
  assert.equal(forked.ok, true);
  assert.ok(forked.newProjectId);
  assert.ok(forked.newGrantId);
  // Original repo remains untouched at turn-1, while forked worktree starts cleanly at preRef1 ('clean')
  assert.equal(readFileSync(join(repoDir, "src", "index.ts"), "utf8"), "export const state = 'turn-1';\n");
  const forkedGrant = harness.localFiles.resolveWorkspaceDirectoryGrant(
    forked.newGrantId!,
    forked.newProjectId!,
    undefined,
    localAccess,
  );
  assert.equal(
    readFileSync(join(forkedGrant.root, "src", "index.ts"), "utf8"),
    "export const state = 'clean';\n",
  );

  // Non-Git files-only fails cleanly with invalid DomainError
  app.codeCheckpoints.recordPreTurn({
    checkpointId: "cp-plain-1",
    projectId: spaces.deskId,
    conversationId: spaces.dialogueId,
    sessionId: "sess-orig",
    contextId: "ctx-orig",
    inputId: "input-plain-1",
    rootId: "root-1",
    grantId: quickPlainGrant.grantId,
    grantRoot: plainDir,
    isGitRepo: false,
    preRef: null,
    preTreeOid: null,
    createdAt: "2026-12-16T04:02:00Z",
  });
  await assert.rejects(
    () =>
      session.workspaceCodeRewindTurn({
        projectId: spaces.deskId,
        conversationId: spaces.dialogueId,
        grantId: quickPlainGrant.grantId,
        checkpointId: "cp-plain-1",
        mode: "files-only",
        commandId: randomUUID(),
      }),
    (err: unknown) => err instanceof DomainError && err.code === "invalid",
  );

  // 6. workspaceCodeUndoRewind must re-verify active workspace directory grant (revocation blocks restore)
  laterConflictMap.delete("cp-turn-1");
  const filesOnlyRes = await session.workspaceCodeRewindTurn({
    projectId: promoted.projectId,
    grantId: promoted.grantId,
    checkpointId: "cp-turn-1",
    mode: "files-only",
    commandId: randomUUID(),
  });
  assert.equal(filesOnlyRes.ok, true);
  assert.equal(
    readFileSync(join(repoDir, "src", "index.ts"), "utf8"),
    "export const state = 'clean';\n",
  );
  harness.localFiles.revoke(
    promoted.grantId,
    promoted.projectId,
    localAccess,
    true,
  );
  await assert.rejects(
    () =>
      session.workspaceCodeUndoRewind({
        backupId: filesOnlyRes.backupId!,
        commandId: randomUUID(),
      }),
    (err: unknown) => err instanceof DomainError && err.code === "forbidden",
  );
  assert.equal(
    readFileSync(join(repoDir, "src", "index.ts"), "utf8"),
    "export const state = 'clean';\n",
  );
});

test("RuntimeBridge.rewindSessionCognitiveVersion accepts exact Rust CognitiveRewindReceipt wire shape", async () => {
  const { RuntimeBridge } = await import("../packages/application/src/runtime.js");
  const rustReceipt = {
    context_id: "ctx_rewound_1",
    session_id: "sess_rewound_1",
    input_event_id: "evt_input_1",
    version_digest: "sha256:abc123",
    projected_hash: "h".repeat(64),
    observations: 4,
    duplicate: false,
  };
  const fakeBridge = {
    request: async () => rustReceipt,
  };
  const parsed = await RuntimeBridge.prototype.rewindSessionCognitiveVersion.call(
    fakeBridge as unknown as InstanceType<typeof RuntimeBridge>,
    "sess_orig",
    localAccess,
    {
      clientMessageId: "msg-1",
      eventId: "evt_input_1",
      commandId: "cmd-1",
    },
  );
  assert.equal(parsed.context_id, rustReceipt.context_id);
  assert.equal(parsed.session_id, rustReceipt.session_id);
  assert.equal(parsed.input_event_id, rustReceipt.input_event_id);
  assert.equal(parsed.version_digest, rustReceipt.version_digest);
  assert.equal(parsed.projected_hash, rustReceipt.projected_hash);
  assert.equal(parsed.observations, rustReceipt.observations);
  assert.equal(parsed.duplicate, false);
});
