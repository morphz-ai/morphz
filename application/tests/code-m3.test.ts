import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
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
import { CodeCheckpointStore } from "../packages/application/src/code-checkpoint-store.js";
import {
  SHADOW_REF_PREFIX,
  WorkspaceCodeService,
} from "../packages/application/src/workspace-code-service.js";
import type { WorkspaceDirectoryGrant } from "../packages/application/src/local-files.js";
import { DomainError } from "../packages/core/src/model.js";
import {
  extractPreviewUrls,
  isCodingWorkItem,
} from "../apps/web/src/features/code/code-work.js";
import { deriveWorkSurface } from "../apps/web/src/host/work-surface.js";
import type { Workspace } from "../packages/core/src/model.js";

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

function makeGrant(root: string, id = "11111111-1111-4111-8111-111111111111"): WorkspaceDirectoryGrant {
  return {
    grantId: id,
    root,
    name: "repo",
    scope: "project",
    projectId: "proj-m3",
  };
}

test("Code M3 revertFile, revertHunk, detectVerifyCommands, runVerifyCommand, and cleanupCheckpoints", async (t) => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "morphz-code-m3-")));
  const repoDir = join(tmp, "repo");
  const plainDir = join(tmp, "plain");
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(plainDir, { recursive: true });

  t.after(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  git(repoDir, "init", "-b", "main");
  const multiLines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
  writeFileSync(join(repoDir, "app.ts"), multiLines);
  writeFileSync(
    join(repoDir, "package.json"),
    JSON.stringify({
      name: "demo-m3",
      scripts: {
        typecheck: "tsc --noEmit",
        test: "node -e \"console.log('ok')\"",
        build: "vite build",
      },
    }),
  );
  writeFileSync(join(repoDir, "Cargo.toml"), "[package]\nname = \"demo\"\nversion = \"0.1.0\"\n");
  git(repoDir, "add", ".");
  git(repoDir, "commit", "-m", "initial commit");

  const service = new WorkspaceCodeService();
  const repoGrant = makeGrant(repoDir);
  const plainGrant = makeGrant(plainDir, "22222222-2222-4222-8222-222222222222");

  // 1. revertFile on tracked & untracked files, plus non-Git rejection
  writeFileSync(join(repoDir, "app.ts"), "modified completely\n");
  const trackedRes = await service.revertFile(repoGrant, {
    relativePath: "app.ts",
    commandId: "aaaaaaaa-1111-4111-8111-111111111111",
  });
  assert.equal(trackedRes.reverted, true);
  assert.ok(trackedRes.backupId.startsWith("file_"));
  assert.equal(readFileSync(join(repoDir, "app.ts"), "utf8"), multiLines);

  writeFileSync(join(repoDir, "temp-untracked.txt"), "scratch\n");
  const untrackedRes = await service.revertFile(repoGrant, {
    relativePath: "temp-untracked.txt",
    commandId: "aaaaaaaa-2222-4222-8222-222222222222",
  });
  assert.equal(untrackedRes.reverted, true);
  assert.equal(existsSync(join(repoDir, "temp-untracked.txt")), false);

  writeFileSync(join(plainDir, "note.txt"), "hello\n");
  await assert.rejects(
    service.revertFile(plainGrant, {
      relativePath: "note.txt",
      commandId: "aaaaaaaa-3333-4333-8333-333333333333",
    }),
    (err: unknown) => err instanceof DomainError && err.code === "invalid",
  );

  // 2. revertHunk: modify line 2 (hunk 0) and line 28 (hunk 1), revert ONLY hunk 0
  const editedLines = multiLines.split("\n");
  editedLines[1] = "line 2 MODIFIED_HUNK_0";
  editedLines[27] = "line 28 MODIFIED_HUNK_1";
  const twoHunkContent = editedLines.join("\n");
  writeFileSync(join(repoDir, "app.ts"), twoHunkContent);
  const wrongSha = "0".repeat(64);
  await assert.rejects(
    service.revertHunk(repoGrant, {
      relativePath: "app.ts",
      hunkIndex: 0,
      expectedSha256: wrongSha,
    }),
    (err: unknown) => err instanceof DomainError && err.code === "conflict",
  );

  const actualSha = createHash("sha256").update(twoHunkContent).digest("hex");
  const hunkRes = await service.revertHunk(repoGrant, {
    relativePath: "app.ts",
    hunkIndex: 0,
    expectedSha256: actualSha,
  });
  assert.equal(hunkRes.reverted, true);
  assert.ok(hunkRes.afterSha256.length === 64);
  const afterContent = readFileSync(join(repoDir, "app.ts"), "utf8");
  assert.match(afterContent, /^line 2$/m);
  assert.match(afterContent, /^line 28 MODIFIED_HUNK_1$/m);

  // 3. detectVerifyCommands
  const detected = await service.detectVerifyCommands(repoGrant);
  assert.ok(detected.some((c) => c.command === "npm run typecheck" && c.source === "package.json"));
  assert.ok(detected.some((c) => c.command === "npm run test"));
  assert.ok(detected.some((c) => c.command === "cargo test" && c.source === "Cargo.toml"));

  // 4. runVerifyCommand allowlist + shell-injection rejection
  const runOk = await service.runVerifyCommand(repoGrant, {
    command: `node -e "console.log('verify-m3-ok')"`,
  });
  assert.equal(runOk.ok, true);
  assert.equal(runOk.exitCode, 0);
  assert.match(runOk.outputTail, /verify-m3-ok/);

  await assert.rejects(
    service.runVerifyCommand(repoGrant, { command: "npm run test && rm -rf /" }),
    (err: unknown) => err instanceof DomainError && err.code === "invalid",
  );
  await assert.rejects(
    service.runVerifyCommand(repoGrant, { command: "sh -c whoami" }),
    (err: unknown) => err instanceof DomainError && err.code === "forbidden",
  );

  // 5. cleanupCheckpoints + Git ref pruning + EXPLAIN QUERY PLAN check
  const cpDbPath = join(tmp, "checkpoints.sqlite");
  const store = new CodeCheckpointStore(cpDbPath);
  try {
    for (let i = 1; i <= 5; i++) {
      const preRef = `${SHADOW_REF_PREFIX}pre-${i}`;
      const postRef = `${SHADOW_REF_PREFIX}post-${i}`;
      await service.captureShadowSnapshot(repoDir, preRef);
      await service.captureShadowSnapshot(repoDir, postRef);
      const ts = `2026-12-0${i}T00:00:00.000Z`;
      store.recordPreTurn({
        checkpointId: `cp-${i}`,
        projectId: "proj-m3",
        conversationId: "proj-m3",
        sessionId: "sess-1",
        contextId: "ctx-1",
        inputId: `inp-${i}`,
        rootId: `root-${i}`,
        grantId: repoGrant.grantId,
        grantRoot: repoDir,
        isGitRepo: true,
        preRef,
        preTreeOid: "a".repeat(40),
        createdAt: ts,
      });
      store.recordPostTurn({
        inputId: `inp-${i}`,
        grantId: repoGrant.grantId,
        postRef,
        postTreeOid: "b".repeat(40),
        filesChanged: 1,
        addedLines: 1,
        removedLines: 0,
        updatedAt: ts,
      });
    }

    const plan = store.explainScopeQuery("proj-m3", "proj-m3");
    assert.match(plan, /idx_code_cp_scope/);

    const cleanupRes = await service.cleanupCheckpoints(store, {
      grantRoot: repoDir,
      maxKeepRefs: 2,
      maxAgeDays: 365,
    });
    assert.equal(cleanupRes.prunedRows, 3);
    assert.equal(cleanupRes.prunedRefs, 6);

    const remaining = store.listByScope({
      projectId: "proj-m3",
      conversationId: "proj-m3",
      limit: 10,
    });
    assert.deepEqual(
      remaining.items.map((c) => c.checkpointId),
      ["cp-5", "cp-4"],
    );
  } finally {
    store.close();
  }
});

test("Code M3 frontend pure helpers: isCodingWorkItem & extractPreviewUrls", () => {
  const plainChat = {
    input: {
      id: "in-1",
      body: "你好，今天天气怎么样？",
      createdAt: "2026-12-17T00:00:00.000Z",
      projectId: "proj-1",
    },
    replies: [
      {
        id: "r-1",
        kind: "text",
        text: "你好！",
        createdAt: "2026-12-17T00:00:01.000Z",
      },
    ],
    status: undefined,
  } as unknown as Parameters<typeof isCodingWorkItem>[0];

  assert.equal(isCodingWorkItem(plainChat), false);

  const codingTurn = {
    ...plainChat,
    replies: [
      {
        id: "r-2",
        kind: "tool",
        tool: { name: "edit", arguments: "{}", status: "completed" },
        createdAt: "2026-12-17T00:00:02.000Z",
      },
    ],
  } as unknown as Parameters<typeof isCodingWorkItem>[0];
  assert.equal(isCodingWorkItem(codingTurn), true);
  for (const name of ["git_read", "git_status", "git_diff", "git_log"]) {
    const gitReply = {
      ...codingTurn.replies[0]!,
      tool: { ...codingTurn.replies[0]!.tool!, name },
    };
    assert.equal(isCodingWorkItem({ ...plainChat, replies: [gitReply] }), true, name);
  }

  const urls = extractPreviewUrls(
    "Local: http://localhost:5173/code and http://127.0.0.1:4173, ignore https://evil.example/ and duplicate http://localhost:5173/code.",
  );
  assert.deepEqual(urls, [
    "http://localhost:5173/code",
    "http://127.0.0.1:4173",
  ]);
});

test("deriveWorkSurface resolves default conversation, named session, and unsent draft inside Code", () => {
  const codeInstance = {
    id: "inst_code",
    workspaceId: "proj_desk",
    applicationId: "morphz.code",
    applicationVersion: "1.0.0",
    revision: 1,
    state: {},
    status: "open" as const,
    createdAt: "2026-12-17T00:00:00.000Z",
    updatedAt: "2026-12-17T00:00:00.000Z",
  };
  const state = {
    projects: [
      {
        id: "proj_desk",
        kind: "desk",
        ownerPrincipalId: "human_1",
        title: "工作台",
        contextMode: "shared",
        revision: 1,
        createdAt: "2026-12-17T00:00:00.000Z",
        updatedAt: "2026-12-17T00:00:00.000Z",
      },
      {
        id: "proj_dialogue",
        kind: "dialogue",
        ownerPrincipalId: "human_1",
        title: "默认对话",
        contextMode: "shared",
        revision: 1,
        createdAt: "2026-12-17T00:00:00.000Z",
        updatedAt: "2026-12-17T00:00:00.000Z",
      },
      {
        id: "proj_code_a",
        kind: "project",
        ownerPrincipalId: "human_1",
        title: "Morphz",
        contextMode: "shared",
        revision: 1,
        createdAt: "2026-12-17T00:00:00.000Z",
        updatedAt: "2026-12-17T00:00:00.000Z",
      },
    ],
    conversations: [
      {
        id: "proj_dialogue",
        projectId: "proj_dialogue",
        title: "主对话",
        revision: 1,
        createdAt: "2026-12-17T00:00:00.000Z",
        updatedAt: "2026-12-17T00:00:00.000Z",
      },
      {
        id: "conv_named_1",
        projectId: "proj_code_a",
        title: "对话 1",
        revision: 1,
        createdAt: "2026-12-17T00:00:00.000Z",
        updatedAt: "2026-12-17T00:00:00.000Z",
      },
    ],
    artifacts: [],
    inputs: [],
    applications: [],
    applicationInstances: [codeInstance],
  } as unknown as Workspace;

  const baseInput = {
    state,
    principalId: "human_1",
    teamAuthentication: false,
    scriptLibrary: [],
    contentScope: "proj_desk",
    restoredPlace: null,
    activeCodeProjectId: "proj_code_a",
  };

  // 1. Project default shared conversation
  const defaultSurface = deriveWorkSurface({
    ...baseInput,
    prefs: {
      view: "desk",
      projectId: "proj_desk",
      projectOpen: false,
      artifactId: null,
      applications: { proj_desk: "inst_code" },
      selectedConversations: { proj_code_a: "proj_dialogue" },
    },
    conversationDrafts: {},
  });
  assert.equal(defaultSurface.codeProject?.id, "proj_code_a");
  assert.equal(defaultSurface.conversationId, "proj_dialogue");
  assert.equal(defaultSurface.selectedDraft, undefined);

  // 2. Named session inside Code project
  const namedSurface = deriveWorkSurface({
    ...baseInput,
    prefs: {
      view: "desk",
      projectId: "proj_desk",
      projectOpen: false,
      artifactId: null,
      applications: { proj_desk: "inst_code" },
      selectedConversations: { proj_code_a: "conv_named_1" },
    },
    conversationDrafts: {},
  });
  assert.equal(namedSurface.codeProject?.id, "proj_code_a");
  assert.equal(namedSurface.conversationId, "conv_named_1");
  assert.equal(namedSurface.selectedDraft, undefined);

  // 3. Newly created unsent draft session inside Code project
  const draftSurface = deriveWorkSurface({
    ...baseInput,
    prefs: {
      view: "desk",
      projectId: "proj_desk",
      projectOpen: false,
      artifactId: null,
      applications: { proj_desk: "inst_code" },
      selectedConversations: { proj_code_a: "conv_draft_2" },
    },
    conversationDrafts: {
      proj_code_a: {
        id: "conv_draft_2",
        projectId: "proj_code_a",
      },
    },
  });
  assert.equal(draftSurface.codeProject?.id, "proj_code_a");
  assert.equal(draftSurface.conversationId, "conv_draft_2");
  assert.equal(draftSurface.selectedDraft?.id, "conv_draft_2");
});
