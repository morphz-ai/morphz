import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import type { ChildProcess } from "node:child_process";
import { PlatformStore, type PlatformAuthorityVerifier } from "../packages/platform/src/store.js";
import { PlatformWorkService } from "../packages/application/src/platform-work-service.js";
import { ObjectsStore } from "../packages/objects/src/store.js";
import { LocalFiles } from "../packages/application/src/local-files.js";
import { CollaboratorInvoker } from "../packages/application/src/collaborator-invoker.js";
import {
  PlatformAgentTools,
  type PlatformAgentDomain,
} from "../packages/application/src/platform-agent-tools.js";
import type { HostInvocation, ToolScope } from "../packages/application/src/agent-tools.js";
import { DomainError, localAccess, morphzAgentAccess } from "../packages/core/src/model.js";
import type { SessionPermissionsSnapshot } from "../packages/core/src/session-permissions.js";

class QuickExitChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  killed = false;

  constructor(private readonly responseText: string) {
    super();
    this.stdin.resume();
    this.stdin.on("finish", () => {
      setTimeout(() => {
        this.stdout.write(
          `${JSON.stringify({ type: "thread.started", thread_id: "thr_agent_1" })}\n`,
        );
        this.stdout.write(
          `${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: this.responseText } })}\n`,
        );
        this.stdout.end();
        this.emit("close", 0);
      }, 15);
    });
  }

  kill() {
    this.killed = true;
    return true;
  }
}

test("Morphz built-in Agent (kind=agent) discovers collaborators, inherits/clamps permissions, checks cwd, enforces task-run/collab guards, and assigns tasks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-platform-agent-collab-"));
  const workspaceRoot = join(dir, "workspace");
  const ungrantedDir = join(dir, "ungranted");
  mkdirSync(workspaceRoot, { recursive: true });
  mkdirSync(ungrantedDir, { recursive: true });

  let inboxProjectId = "";
  const scheduledRun = { sessionId: "sess_1", scheduleId: "sched_1", eventId: "evt_1" };
  const collabByActant = new Map<string, { principalId: string; kind: "human" | "agent" }>();
  const authorityVerifier: PlatformAuthorityVerifier = {
    async resolveActor({ credential }) {
      if (credential === "owner") {
        return {
          tenantId: "tenant-a",
          principalId: localAccess.principalId,
          actantId: localAccess.actantId,
          kind: "human",
          runtimeInputId: null,
        };
      }
      if (credential === "agent-input") {
        return {
          tenantId: "tenant-a",
          principalId: localAccess.principalId,
          actantId: morphzAgentAccess.actantId,
          kind: "agent",
          runtimeInputId: "in_1",
          initiatingHumanActantId: localAccess.actantId,
          scopeProjectId: inboxProjectId,
        };
      }
      if (credential === "agent-task-run") {
        return {
          tenantId: "tenant-a",
          principalId: localAccess.principalId,
          actantId: morphzAgentAccess.actantId,
          kind: "agent",
          runtimeInputId: null,
          initiatingHumanActantId: localAccess.actantId,
          scopeProjectId: inboxProjectId,
          runtimeTaskRun: scheduledRun,
        };
      }
      if (credential === "collab-agent") {
        return {
          tenantId: "tenant-a",
          principalId: "collab_external_1",
          actantId: morphzAgentAccess.actantId,
          kind: "agent",
          runtimeInputId: "in_collab_1",
          initiatingHumanActantId: "act_collab_external_1",
          scopeProjectId: inboxProjectId,
        };
      }
      return null;
    },
    async resolveActant({ actantId }) {
      if (actantId === localAccess.actantId)
        return { principalId: localAccess.principalId, kind: "human" };
      if (actantId === morphzAgentAccess.actantId)
        return { principalId: morphzAgentAccess.principalId, kind: "agent" };
      return collabByActant.get(actantId) ?? null;
    },
    async resolveProjectAgent() {
      return morphzAgentAccess;
    },
    async verifyApplicationObject() {
      return true;
    },
  };

  const store = await PlatformStore.sqlite(
    join(dir, "platform.sqlite"),
    authorityVerifier,
  );
  const objects = await ObjectsStore.sqlite(join(dir, "objects.sqlite"));
  const localFiles = new LocalFiles(
    join(dir, "local-files.json"),
    "tenant-a",
  );
  const launchedPerms: string[] = [];
  const invoker = new CollaboratorInvoker({
    platform: store,
    binaryResolver: () => "/mock/bin/codex",
    spawnImpl: (_cmd, args) => {
      launchedPerms.push(args.join(" "));
      return new QuickExitChild("诊断已完成") as unknown as ChildProcess;
    },
    tempDir: dir,
  });

  try {
    await store.provisionTenant("tenant-a");
    const spaces = await store.ensurePersonalSpaces({ credential: "owner" });
    inboxProjectId = spaces.inboxId;
    const created = await store.createCollaborator(
      { credential: "owner" },
      {
        name: "Codex",
        kind: "agent",
        role: "开发",
        outboundDriver: "codex",
        outboundPermissionPolicy: "inherit",
        outboundAllowBackground: false,
      },
    );
    collabByActant.set(created.collaborator.actant_id, {
      principalId: created.collaborator.principal_id,
      kind: created.collaborator.kind,
    });

    const work = new PlatformWorkService(store, "single-host");
    let currentSandbox: SessionPermissionsSnapshot["sandboxMode"] =
      "workspace-write";
    let currentWorkspace: SessionPermissionsSnapshot["workspace"] = {
      targetId: "local",
      targetName: "本机",
      workspaceRoot,
      ready: true,
      reason: null,
    };
    let currentTargets: SessionPermissionsSnapshot["targets"] = [];

    const buildPlatformTools = (
      mode: "input" | "task-run" | "collab",
    ) => {
      const cred =
        mode === "input"
          ? "agent-input"
          : mode === "task-run"
            ? "agent-task-run"
            : "collab-agent";
      const domain: PlatformAgentDomain = {
        authority: {
          withInvocation: async (_route, fn) =>
            fn(
              { credential: cred },
              {
                kind: mode === "task-run" ? "task-run" : "input",
                projectId: spaces.inboxId,
                inputId: mode === "task-run" ? null : "in_1",
              },
              {
                tenantId: "tenant-a",
                principalId:
                  mode === "collab"
                    ? "collab_external_1"
                    : localAccess.principalId,
                humanActantId:
                  mode === "collab"
                    ? "act_collab_external_1"
                    : localAccess.actantId,
                agentActantId: morphzAgentAccess.actantId,
                ...(mode === "collab"
                  ? {
                      collaborator: {
                        collaboratorId: "col_ext",
                        tenantId: "tenant-a",
                        ownerPrincipalId: localAccess.principalId,
                        principalId: "collab_external_1",
                        actantId: "act_collab_external_1",
                        conversationId: "conv_ext",
                        name: "Ext",
                        kind: "agent",
                        role: null,
                        status: "active",
                        scopes: ["chat:send", "chat:read"],
                        projectAccess: "none",
                        projectIds: [],
                        unfiledTaskAccess: "none",
                        unfiledDocAccess: "none",
                        contextSharing: "shared",
                      },
                    }
                  : {}),
              },
            ),
        } as PlatformAgentDomain["authority"],
        work,
        localFiles,
        collaboratorInvoker: invoker,
        readSessionPermissions: async (
          _access,
          projectId,
          conversationId,
        ): Promise<SessionPermissionsSnapshot> => ({
          scope: { projectId, conversationId, kind: "conversation" },
          runtimeSessionId: "rt_1",
          permissionMode:
            currentSandbox === "danger-full-access"
              ? "full_access"
              : "request_approval",
          sandboxMode: currentSandbox,
          reviewer: "user",
          source: "runtime",
          canUpdate: true,
          readOnlyReason: null,
          fingerprint: null,
          workspace: currentWorkspace,
          targets: currentTargets,
        }),
        content: {
          platform: store,
          objects,
          provider: () => ({
            routeKind: "service" as const,
            routeRef: "local",
          }),
          instanceIds: { objects: "obj" },
        },
      };
      return new PlatformAgentTools(domain);
    };

    const route: HostInvocation = {
      job_id: "job-1",
      tool_call_id: "tc-1",
      session_id: "sess-1",
      context_id: "ctx-1",
      principal_id: localAccess.principalId,
      agent_id: morphzAgentAccess.actantId,
      thread_id: "th-1",
      target_id: "local",
    };
    const scope: ToolScope = {
      projectId: spaces.inboxId,
      platform: true,
      platformSource: "input",
      conversationId: spaces.dialogueId,
      inputId: "in_1",
      access: localAccess,
    };

    const ownerAgent = buildPlatformTools("input");

    // 1. Agent lists collaborators
    const listRes = (await ownerAgent.call(route, scope, {
      action: "collaborators",
      collaborators: { action: "list", status: "active", limit: 30 },
    })) as { ok: boolean; collaborators: Array<{ id: string; outboundAvailable: boolean }> };
    assert.equal(listRes.ok, true);
    assert.equal(listRes.collaborators[0]!.id, created.collaborator.collaborator_id);
    assert.equal(listRes.collaborators[0]!.outboundAvailable, true);

    // 2. Agent assigns task to collaborator via assigneeCollaboratorId
    const taskRes = (await ownerAgent.call(
      { ...route, tool_call_id: "tc-task-1" },
      scope,
      {
        action: "work-task",
        workTask: {
          action: "create",
          title: "由 Codex 排查索引",
          description: "检查 platform schema 索引",
          assigneeCollaboratorId: created.collaborator.collaborator_id,
        },
      },
    )) as { ok: boolean; task: { taskId: string; assigneeId: string } };
    assert.equal(taskRes.ok, true);
    assert.equal(taskRes.task.assigneeId, created.collaborator.actant_id);

    // 3. Ungranted workingDirectory is rejected
    await assert.rejects(
      ownerAgent.call({ ...route, tool_call_id: "tc-cwd-bad" }, scope, {
        action: "collaborators",
        collaborators: {
          action: "invoke",
          collaboratorName: "Codex",
          prompt: "读任意目录",
          workingDirectory: ungrantedDir,
          permissionMode: "inherit",
          waitSeconds: 5,
        },
      }),
      (err) => err instanceof DomainError && err.code === "forbidden",
    );

    // 4. Escalating permission above Morphz's current workspace-write fails
    await assert.rejects(
      ownerAgent.call({ ...route, tool_call_id: "tc-perm-bad" }, scope, {
        action: "collaborators",
        collaborators: {
          action: "invoke",
          collaboratorName: "Codex",
          prompt: "越权调用",
          permissionMode: "full-access",
          waitSeconds: 5,
        },
      }),
      (err) => err instanceof DomainError && err.code === "forbidden",
    );

    // 5. Inherit permissions succeeds with workspace-write & attaches taskId
    const invokeRes = (await ownerAgent.call(
      { ...route, tool_call_id: "tc-invoke-ok" },
      scope,
      {
        action: "collaborators",
        collaborators: {
          action: "invoke",
          collaboratorName: "Codex",
          prompt: "开始排查",
          permissionMode: "inherit",
          taskId: taskRes.task.taskId,
          waitSeconds: 5,
        },
      },
    )) as {
      ok: boolean;
      invocation: {
        status: string;
        permissionMode: string;
        externalSessionId: string;
        outputText: string;
        taskId: string;
      };
    };
    assert.equal(invokeRes.ok, true);
    assert.equal(invokeRes.invocation.status, "completed");
    assert.equal(invokeRes.invocation.permissionMode, "workspace-write");
    assert.equal(invokeRes.invocation.externalSessionId, "thr_agent_1");
    assert.equal(invokeRes.invocation.outputText, "诊断已完成");
    assert.equal(invokeRes.invocation.taskId, taskRes.task.taskId);
    assert.match(launchedPerms[0]!, /-s workspace-write/);

    // 6. Collaborator recursion must fail closed
    const collabAgent = buildPlatformTools("collab");
    await assert.rejects(
      collabAgent.call({ ...route, tool_call_id: "tc-collab-deny" }, scope, {
        action: "collaborators",
        collaborators: { action: "list", status: "active", limit: 10 },
      }),
      (err) => err instanceof DomainError && err.code === "forbidden",
    );

    // 7. Background task-run denied unless outboundAllowBackground is enabled
    await work.createTask(
      { credential: "owner" },
      {
        commandId: "cmd_bg_task",
        taskId: "task_bg_run_1",
        projectId: spaces.inboxId,
        title: "后台巡检",
        assigneeId: morphzAgentAccess.actantId,
      },
    );
    const admission = await work.requestTaskRun(
      { credential: "owner" },
      {
        commandId: "cmd_bg_start",
        taskId: "task_bg_run_1",
        expectedRevision: 1,
        sessionId: "sess_1",
        intent: "后台巡检",
        notBefore: new Date().toISOString(),
      },
    );
    scheduledRun.sessionId = "sess_1";
    scheduledRun.eventId = admission.eventId;
    scheduledRun.scheduleId = `task_${admission.eventId.slice("task_run_".length)}`;

    const bgAgent = buildPlatformTools("task-run");
    const bgScope: ToolScope = {
      projectId: spaces.inboxId,
      platform: true,
      platformSource: "task-run",
      access: localAccess,
    };
    await assert.rejects(
      bgAgent.call({ ...route, tool_call_id: "tc-bg-deny" }, bgScope, {
        action: "collaborators",
        collaborators: {
          action: "invoke",
          collaboratorId: created.collaborator.collaborator_id,
          prompt: "后台偷跑",
          permissionMode: "inherit",
          waitSeconds: 5,
        },
      }),
      (err) => err instanceof DomainError && err.code === "forbidden",
    );

    await store.updateCollaborator(
      { credential: "owner" },
      created.collaborator.collaborator_id,
      { outboundAllowBackground: true },
    );
    const bgAllowed = (await bgAgent.call(
      { ...route, tool_call_id: "tc-bg-ok" },
      bgScope,
      {
        action: "collaborators",
        collaborators: {
          action: "invoke",
          collaboratorId: created.collaborator.collaborator_id,
          prompt: "后台允许跑",
          permissionMode: "readonly",
          waitSeconds: 5,
        },
      },
    )) as { ok: boolean; invocation: { status: string; permissionMode: string } };
    assert.equal(bgAllowed.ok, true);
    assert.equal(bgAllowed.invocation.status, "completed");
    assert.equal(bgAllowed.invocation.permissionMode, "readonly");

    // 8. Full-access session + inherit collaborator policy allows any existing absolute directory
    currentSandbox = "danger-full-access";
    const fullAccessRes = (await ownerAgent.call(
      { ...route, tool_call_id: "tc-full-cwd-ok" },
      scope,
      {
        action: "collaborators",
        collaborators: {
          action: "invoke",
          collaboratorId: created.collaborator.collaborator_id,
          prompt: "全权限访问外部目录",
          workingDirectory: ungrantedDir,
          permissionMode: "inherit",
          waitSeconds: 5,
        },
      },
    )) as {
      ok: boolean;
      invocation: { status: string; permissionMode: string; cwd: string };
    };
    assert.equal(fullAccessRes.ok, true);
    assert.equal(fullAccessRes.invocation.status, "completed");
    assert.equal(fullAccessRes.invocation.permissionMode, "full-access");
    assert.equal(fullAccessRes.invocation.cwd, realpathSync(ungrantedDir));

    // Requesting a downgraded permissionMode still succeeds when effective ceiling is full-access
    const downgradedRes = (await ownerAgent.call(
      { ...route, tool_call_id: "tc-full-cwd-ro" },
      scope,
      {
        action: "collaborators",
        collaborators: {
          action: "invoke",
          collaboratorId: created.collaborator.collaborator_id,
          prompt: "全权限会话降权只读外部目录",
          workingDirectory: ungrantedDir,
          permissionMode: "readonly",
          waitSeconds: 5,
        },
      },
    )) as {
      ok: boolean;
      invocation: { status: string; permissionMode: string; cwd: string };
    };
    assert.equal(downgradedRes.ok, true);
    assert.equal(downgradedRes.invocation.status, "completed");
    assert.equal(downgradedRes.invocation.permissionMode, "readonly");
    assert.equal(downgradedRes.invocation.cwd, realpathSync(ungrantedDir));

    // Passing a regular file path instead of a directory is rejected as invalid
    const plainFile = join(ungrantedDir, "not-a-dir.txt");
    writeFileSync(plainFile, "hello");
    await assert.rejects(
      ownerAgent.call({ ...route, tool_call_id: "tc-full-cwd-file" }, scope, {
        action: "collaborators",
        collaborators: {
          action: "invoke",
          collaboratorId: created.collaborator.collaborator_id,
          prompt: "误传文件路径",
          workingDirectory: plainFile,
          permissionMode: "inherit",
          waitSeconds: 5,
        },
      }),
      (err) => err instanceof DomainError && err.code === "invalid",
    );

    // Tightening collaborator outbound policy back to workspace-write blocks ungranted cwd even on full-access session
    await store.updateCollaborator(
      { credential: "owner" },
      created.collaborator.collaborator_id,
      { outboundPermissionPolicy: "workspace-write" },
    );
    await assert.rejects(
      ownerAgent.call({ ...route, tool_call_id: "tc-full-capped-deny" }, scope, {
        action: "collaborators",
        collaborators: {
          action: "invoke",
          collaboratorId: created.collaborator.collaborator_id,
          prompt: "协作者上限收紧后拒绝外部目录",
          workingDirectory: ungrantedDir,
          permissionMode: "inherit",
          waitSeconds: 5,
        },
      }),
      (err) => err instanceof DomainError && err.code === "forbidden",
    );

    // 9. Offline/remote default target (e.g. iPhone) falls back to route target / online in_process_local host root
    currentSandbox = "danger-full-access";
    await store.updateCollaborator(
      { credential: "owner" },
      created.collaborator.collaborator_id,
      { outboundPermissionPolicy: "inherit" },
    );
    currentWorkspace = {
      targetId: "mobile-ios-1",
      targetName: "iPhone",
      workspaceRoot: "/workspace",
      ready: false,
      reason: "selected_target_offline",
    };
    currentTargets = [
      {
        id: "mobile-ios-1",
        name: "iPhone",
        kind: "edge_node",
        status: "offline",
        workspaceRoot: "/workspace",
      },
      {
        id: "target-default",
        name: "Default local execution environment",
        kind: "in_process_local",
        status: "online",
        workspaceRoot,
      },
    ];
    const offlineFallbackRes = (await ownerAgent.call(
      { ...route, tool_call_id: "tc-offline-fallback-1", target_id: "target-default" },
      scope,
      {
        action: "collaborators",
        collaborators: {
          action: "invoke",
          collaboratorId: created.collaborator.collaborator_id,
          prompt: "默认节点离线，但本轮在 target-default 执行",
          permissionMode: "inherit",
          waitSeconds: 5,
        },
      },
    )) as {
      ok: boolean;
      invocation: { status: string; cwd: string };
    };
    assert.equal(offlineFallbackRes.ok, true);
    assert.equal(offlineFallbackRes.invocation.status, "completed");
    assert.equal(offlineFallbackRes.invocation.cwd, realpathSync(workspaceRoot));

    // Even when mobile target is online with virtual "/workspace", skip non-local path and use in_process_local root
    currentTargets = [
      {
        id: "mobile-ios-1",
        name: "iPhone",
        kind: "edge_node",
        status: "online",
        workspaceRoot: "/workspace",
      },
      {
        id: "target-default",
        name: "Default local execution environment",
        kind: "in_process_local",
        status: "online",
        workspaceRoot,
      },
    ];
    const virtualPathFallbackRes = (await ownerAgent.call(
      { ...route, tool_call_id: "tc-offline-fallback-2", target_id: "mobile-ios-1" },
      scope,
      {
        action: "collaborators",
        collaborators: {
          action: "invoke",
          collaboratorId: created.collaborator.collaborator_id,
          prompt: "移动端虚拟路径回退到本机宿主目录",
          permissionMode: "inherit",
          waitSeconds: 5,
        },
      },
    )) as {
      ok: boolean;
      invocation: { status: string; cwd: string };
    };
    assert.equal(virtualPathFallbackRes.ok, true);
    assert.equal(virtualPathFallbackRes.invocation.status, "completed");
    assert.equal(virtualPathFallbackRes.invocation.cwd, realpathSync(workspaceRoot));
  } finally {
    await invoker.dispose();
    await objects.close();
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
