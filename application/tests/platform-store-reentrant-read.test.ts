import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Application } from "../packages/application/src/application.js";
import { openApplicationDomainsHost } from "../packages/application/src/application-domains-host.js";
import { WorkspaceStore } from "../packages/application/src/store.js";
import { localAccess } from "../packages/core/src/model.js";
import { defaultCollaboratorScopes } from "../packages/core/src/collaborators.js";

test("PlatformStore SQLite re-entrant read transactions inside collaborator task flows do not deadlock gate", async () => {
  const directory = mkdtempSync(join(tmpdir(), "morphz-reentrant-read-"));
  const workspace = new WorkspaceStore(join(directory, "workspace.sqlite"));
  let domains:
    | Awaited<ReturnType<typeof openApplicationDomainsHost>>
    | undefined;
  let app: Application | undefined;
  try {
    domains = await openApplicationDomainsHost(directory, workspace);
    app = new Application(workspace, {
      platformWork: domains.work,
      platformDocuments: domains.content,
      platformScripts: domains.content,
      platformReader: domains.reader,
      uiPackages: domains.uiPackages,
      cognitiveApps: domains.cognitiveApps,
    });
    const owner = app.session(localAccess);
    const spaces = await owner.ensurePlatformSpaces();
    const collab = await owner.createCollaborator({
      name: "Codex Reentry Test",
      kind: "agent",
      role: "developer",
      scopes: [...defaultCollaboratorScopes],
      unfiledTaskAccess: "assigned",
      unfiledDocAccess: "read",
    });

    const taskId = await owner.createPlatformTask({
      commandId: randomUUID(),
      taskId: `task_${randomUUID().replace(/-/g, "")}`,
      projectId: spaces.inboxId,
      title: "验证协作者事项更新与评论重入读不死锁",
      assigneeId: collab.collaborator.actantId,
    });

    // 1. updateTask on a task currently assigned to act_collab_* triggers
    // resolveActant -> getActiveCollaboratorByActant inside write transaction (store.ts:14562).
    const rev2 = await owner.revisePlatformTask({
      commandId: randomUUID(),
      taskId,
      expectedRevision: 1,
      title: "验证协作者事项更新后继续可读",
    });
    assert.ok(rev2);

    // 2. commentTask triggers resolveActant -> getActiveCollaboratorByActant inside write transaction (store.ts:15572).
    const commentReply = await owner.commentPlatformTask({
      commandId: randomUUID(),
      taskId,
      body: "确认评论触发协作者解析后事务正常提交",
    });
    assert.ok(commentReply);

    // 3. updateTask setting execution = "cancelled" triggers resolveActant inside pre-check read transaction (store.ts:14407)
    // AND inside write transaction (store.ts:14562).
    const cancelReply = await owner.revisePlatformTask({
      commandId: randomUUID(),
      taskId,
      expectedRevision: 2,
      execution: "cancelled",
    });
    assert.ok(cancelReply);

    // 4. Subsequent reads through LocalApplicationConnection / PlatformStore gate must resolve immediately.
    const [spacesAfter, appViewsAfter] = await Promise.all([
      owner.ensurePlatformSpaces(),
      owner.listPlatformAppViews(),
    ]);
    assert.equal(spacesAfter.inboxId, spaces.inboxId);
    assert.ok(Array.isArray(appViewsAfter));
  } finally {
    await domains?.close().catch(() => {});
    workspace.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
