import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import {
  ChannelRouter,
  computeChannelApprovalFingerprint,
  formatWeChatApprovalPrompt,
  isComputerUseAppInteractionApproval,
  parseWeChatApprovalCommand,
  parseWeChatOwnerPolicyCommand,
} from "../packages/application/src/channel-router.js";
import {
  ExecutionControls,
  approvalFingerprint,
} from "../packages/application/src/execution.js";
import {
  Application,
  invokeApplication,
} from "../packages/application/src/application.js";
import {
  LocalFiles,
  PRINCIPAL_DIRECTORY_PROJECT_ID,
} from "../packages/application/src/local-files.js";
import { workInputRequest } from "../packages/application/src/session-io.js";
import type { ChannelSessionApprovalView } from "../packages/application/src/runtime.js";
import {
  WorkspaceStore,
  updateOwnerComposerApprovalPreference,
} from "../packages/application/src/store.js";
import {
  executionControlSchema,
  reusableApprovalScopes,
} from "../packages/core/src/execution.js";
import { localAccess, morphzAgentAccess } from "../packages/core/src/model.js";

function withTempDir(fn: (dir: string) => void | Promise<void>) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "morphz-parity-")));
  return Promise.resolve(fn(dir)).finally(() => {
    rmSync(dir, { recursive: true, force: true });
  });
}

test("Principal directories persist across projects/conversations, merge with dedup, and isolate other principals", async () => {
  await withTempDir((dir) => {
    const centerId = randomUUID();
    const dPrincipal = join(dir, "principal-work");
    const dProject = join(dir, "project-work");
    const dConv = join(dir, "conv-work");
    for (const p of [dPrincipal, dProject, dConv]) mkdirSync(p, { recursive: true });

    const files = new LocalFiles(join(dir, "local-files.json"), centerId);
    const added = files.selectPrincipalDirectories([dPrincipal], localAccess);
    assert.equal(added.length, 1);
    assert.equal(added[0]!.scope, "principal");

    files.selectDirectories([dProject, dPrincipal], "proj-1", undefined, localAccess);
    files.selectDirectories([dConv], "proj-1", "conv-1", localAccess);

    // Merged order: principal -> project -> conversation, deduped by path
    const merged = files.directories("proj-1", "conv-1", localAccess);
    assert.deepEqual(
      merged.map((g) => [g.scope ?? "conversation", g.path]),
      [
        ["principal", dPrincipal],
        ["project", dProject],
        ["conversation", dConv],
      ],
    );

    // Cross-project/conversation validation passes for owner's principal grant
    const validated = files.validateDirectory(added[0]!, "other-proj", "other-conv", localAccess);
    assert.equal(validated.projectId, PRINCIPAL_DIRECTORY_PROJECT_ID);
    assert.equal(validated.principalScope, true);

    // Another principal cannot see or validate or revoke owner's principal grant
    const other = { principalId: "other-human", actantId: "other-actant" };
    assert.deepEqual(files.principalDirectories(other), []);
    assert.throws(() => files.validateDirectory(added[0]!, "proj-1", "conv-1", other));
    assert.throws(() => files.revokePrincipalDirectory(added[0]!.grantId, other));

    // Reload from disk preserves principalScope
    const reloaded = new LocalFiles(join(dir, "local-files.json"), centerId);
    assert.equal(reloaded.principalDirectories(localAccess).length, 1);
    assert.equal(reloaded.principalDirectories(localAccess)[0]!.scope, "principal");

    // Owner revoke removes grant
    reloaded.revokePrincipalDirectory(added[0]!.grantId, localAccess);
    assert.deepEqual(reloaded.principalDirectories(localAccess), []);
  });
});

test("workInputRequest preserves channelInputFormat v17 with principal directories and avoids forcing work posture", () => {
  const principalDir = {
    grantId: randomUUID(),
    name: "notes",
    path: "/Users/eric/notes",
    access: "read-write" as const,
    scope: "principal" as const,
  };
  const wechatInput = {
    id: "chin_1",
    projectId: "proj-1",
    conversationId: "conv-wechat",
    artifactId: null,
    artifactRevision: null,
    selection: "",
    body: "你好",
    author: localAccess,
    targetActantId: morphzAgentAccess.actantId,
    status: "recorded" as const,
    directories: [principalDir],
    channelOrigin: {
      channel: "wechat" as const,
      accountId: "acc-1",
      peerName: "Eric",
    },
    createdAt: "2026-12-20T10:00:00Z",
  };
  const req = workInputRequest(wechatInput, null, undefined, undefined, {
    channelFormat: true,
    supportsInitialPosture: true,
  });
  assert.equal(req.message.format.version, "17");
  assert.deepEqual(req.message.content.value.channel_origin, {
    channel: "wechat",
    account_id: "acc-1",
    peer_name: "Eric",
  });
  assert.equal("directories" in req.message.content.value, false);
  assert.deepEqual(
    (req.activation as { write_roots?: string[] }).write_roots,
    ["/Users/eric/notes"],
  );
  assert.equal("initial_posture" in req.activation, false);

  // Explicit conversation directory still forces work posture and v3 for non-channel input
  const convInput = {
    ...wechatInput,
    channelOrigin: undefined,
    directories: [{ ...principalDir, scope: "conversation" as const }],
  };
  const convReq = workInputRequest(convInput, null, undefined, undefined, {
    channelFormat: true,
    supportsInitialPosture: true,
  });
  assert.equal(convReq.message.format.version, "3");
  assert.equal(
    (convReq.activation as { initial_posture?: string }).initial_posture,
    "work",
  );
  assert.deepEqual(
    (convReq.activation as { write_roots?: string[] }).write_roots,
    ["/Users/eric/notes"],
  );
});

test("WeChat approval and policy command parsers handle global approval and strict commands", () => {
  assert.deepEqual(parseWeChatApprovalCommand("全局同意 1234"), {
    decision: "allow_principal",
    code: "1234",
  });
  assert.deepEqual(parseWeChatApprovalCommand("总是允许　５６７８"), {
    decision: "allow_principal",
    code: "5678",
  });
  assert.deepEqual(parseWeChatApprovalCommand("同意 4321"), {
    decision: "allow_once",
    code: "4321",
  });
  assert.equal(parseWeChatApprovalCommand("全局同意 12"), null);

  assert.equal(parseWeChatOwnerPolicyCommand("/权限"), "status");
  assert.equal(parseWeChatOwnerPolicyCommand("查看权限"), "status");
  assert.equal(parseWeChatOwnerPolicyCommand("开启完全访问"), "full_access");
  assert.equal(parseWeChatOwnerPolicyCommand("关闭完全访问"), "request_approval");
  assert.equal(parseWeChatOwnerPolicyCommand("撤销全部权限"), "revoke_all");
  assert.equal(parseWeChatOwnerPolicyCommand("请帮我查看权限配置怎么写"), null);

  const appClick: ChannelSessionApprovalView = {
    id: "appr_cu_1",
    revision: 1,
    status: "pending_human",
    action: {
      kind: "tool_operation",
      tool: "computer_use",
      operation: "click:53-400-123-456",
    },
    requested: {},
    justification: "Click button",
    thread_id: "thr_1",
    target_id: "target-default",
    objective_id: null,
    requested_scope: "thread",
    available_scopes: ["once", "thread", "principal"],
    lease_duration_secs: 3600,
  };
  assert.equal(isComputerUseAppInteractionApproval(appClick), true);
  assert.equal(
    isComputerUseAppInteractionApproval({
      ...appClick,
      action: { kind: "tool_operation", tool: "computer_use", operation: "observe:53-400-123-456" },
    }),
    false,
  );
  assert.equal(
    isComputerUseAppInteractionApproval({
      ...appClick,
      requested: { network: true },
    }),
    false,
  );

  const prompt = formatWeChatApprovalPrompt(
    [{ summary: "操作电脑（click）", canAllowPrincipal: true }],
    "8899",
  );
  assert.match(prompt, /全局同意 8899/);
  assert.match(prompt, /本人持久允许/);
});

test("reusableApprovalScopes and ExecutionControls support allow-principal for computer_use", async () => {
  const approval = {
    status: "pending_human" as const,
    requested_at: "2026-12-20T08:00:00Z",
    request: {
      approval_id: "appr_cu_9",
      session_id: "sess_1",
      context_id: "ctx_1",
      root_turn_id: "root_1",
      thread_id: "thr_1",
      justification: "Click in Finder · Finder — user asked to click",
      action: {
        kind: "tool_operation" as const,
        tool: "computer_use",
        operation: "focus:52-400-123-456",
      },
      requested: {},
      lease_offer: {
        principal_id: localAccess.principalId,
        agent_id: "agent-1",
        session_id: "sess_1",
        thread_id: "thr_1",
        scope: "thread" as const,
        scope_id: "thr_1",
        target_id: "target-default",
        capability: "computer_use:focus:52-400-123-456",
        capabilities: ["computer_use:app_interaction:400-123-456"],
        requested: {},
        policy_digest: "d",
        duration_secs: 3600,
      },
    },
  };
  assert.deepEqual(reusableApprovalScopes(approval, []), ["thread", "principal"]);
  const fp = approvalFingerprint(approval);
  const scope = { projectId: "proj_1", conversationId: "conv_1", artifactId: null };
  const parsed = executionControlSchema.parse({
    scope,
    action: {
      type: "allow-principal",
      approvalId: "appr_cu_9",
      fingerprint: fp,
      appInteraction: true,
    },
  });
  assert.equal(parsed.action.type, "allow-principal");

  const calls: { url: string; body: unknown }[] = [];
  const controls = new ExecutionControls(
    async (path, method = "GET", body) => {
      if (method === "GET" && path.startsWith("/api/admin/approvals/")) {
        return approval;
      }
      if (method === "POST") {
        calls.push({ url: path, body });
        return { accepted: true, approval_id: "appr_cu_9", scope: "principal" };
      }
      throw new Error(`unexpected ${method} ${path}`);
    },
    () => ({
      sessionId: "sess_1",
      contextId: "ctx_1",
      principalId: localAccess.principalId,
    }),
  );
  await controls.control(parsed);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]!.body, {
    decision: "allow_principal",
    app_interaction: true,
    rationale: "用户通过 Morphz 明确决定此次操作",
  });
});

test("ChannelRouter ownerDM auto-attaches principal directories, handles allow_principal and policy commands, and isolates shared invitees", async () => {
  await withTempDir(async (dir) => {
    const store = new WorkspaceStore(join(dir, "workspace.sqlite"));
    const ownerDir = {
      grantId: randomUUID(),
      name: "shared-docs",
      path: join(dir, "docs"),
      access: "read-write" as const,
      scope: "principal" as const,
    };
    const outbound: { peer_id: string; text?: string }[] = [];
    const enqueued: { author: { principalId: string }; body: string; directories?: unknown[] }[] = [];
    const decided: { decision: string; appInteraction?: boolean }[] = [];
    let revokedCount = 0;
    let notified = 0;

    const ownerAccount = {
      accountId: "acc-owner",
      tenantId: "t1",
      channel: "wechat" as const,
      externalAccountId: "ext-owner",
      projectId: "proj-1",
      conversationId: "conv-owner",
      ownerPrincipalId: localAccess.principalId,
      ownerPeerId: "wx-owner",
      accountRole: "owner" as const,
      status: "active" as const,
      autoReply: false,
      displayName: "Eric",
      createdAt: "2026-12-20T00:00:00Z",
      updatedAt: "2026-12-20T00:00:00Z",
    };
    const sharedAccount = {
      ...ownerAccount,
      accountId: "acc-shared",
      conversationId: "conv-shared",
      ownerPeerId: "wx-guest",
      accountRole: "shared_invitee" as const,
      boundMemberId: "member-1",
    };
    const liveApproval: ChannelSessionApprovalView = {
      id: "appr_wx_1",
      revision: 1,
      status: "pending_human",
      action: {
        kind: "tool_operation",
        tool: "computer_use",
        operation: "click:53-400-123-456",
      },
      requested: {},
      justification: "Click",
      thread_id: "thr_1",
      target_id: "target-default",
      objective_id: null,
      requested_scope: "thread",
      available_scopes: ["once", "thread", "principal"],
      lease_duration_secs: 3600,
    };

    const router = new ChannelRouter({
      platform: {
        findActiveChannelAccountByExternal: async (_t: string, _c: string, ext: string) =>
          ext === "ext-owner" ? ownerAccount : sharedAccount,
        findActiveChannelAccountByConversationInternal: async (_t: string, conv: string) =>
          conv === "conv-owner" ? ownerAccount : sharedAccount,
        recordInboundChannelDelivery: async () => ({ inserted: true, deliveryId: randomUUID() }),
        attachInboundDeliveryInputId: async () => {},
        getLatestOutboundSequenceInternal: async () => 0,
        getSharedMemberInternal: async () => ({
          memberId: "member-1",
          principalId: "guest-p",
          actantId: "guest-a",
          conversationId: "conv-shared",
          projectId: "proj-1",
          status: "active",
          displayName: "Guest",
        }),
        checkAndConsumeSharedQuotaInternal: async () => ({ allowed: true }),
      } as never,
      tenantId: "t1",
      human: { withSession: async (_a: unknown, _b: unknown, fn: (x: unknown) => unknown) => fn({}) } as never,
      messageAttachments: {} as never,
      runtime: {
        canAuthorizeRequestApproval: true,
        teamIdentity: false,
        channelSessionId: (p: string, c: string) => `s:${p}:${c}`,
        canAttachLocalDirectories: (author: { principalId: string }) =>
          author.principalId === localAccess.principalId,
        as: async (_a: unknown, fn: () => unknown) => fn(),
        enqueuePlatformInput: async (rec: {
          author: { principalId: string };
          body: string;
          directories?: unknown[];
        }) => {
          enqueued.push(rec);
        },
        observeChannelSession: async () => () => {},
        readChannelSessionApproval: async () => liveApproval,
        decideChannelSessionApproval: async (
          _s: string,
          _id: string,
          _rev: number,
          decision: string,
          _a: unknown,
          appInteraction?: boolean,
        ) => {
          decided.push({ decision, appInteraction });
          return { ...liveApproval, status: "allowed", revision: 2 };
        },
        readPrincipalPolicy: async () => ({
          agent_id: "a",
          principal_id: localAccess.principalId,
          permission_mode: "full_access",
          sandbox_mode: null,
          effective_permission_mode: "full_access",
          effective_sandbox_mode: "danger-full-access",
          effective_reviewer: "auto_review",
          revision: 1,
          updated_at: null,
        }),
        listPrincipalCapabilityLeases: async () => ({
          supported: true,
          leases: [],
          hasMore: false,
          nextCursor: null,
        }),
        revokePrincipalCapabilityLeases: async () => {
          revokedCount += 2;
          return { supported: true, revokedCount: 2, hasMore: false };
        },
      } as never,
      supervisor: {
        dataDir: dir,
        deliverOutbound: async (req: { peer_id: string; text?: string }) => {
          outbound.push(req);
        },
      } as never,
      approvalChallenges: store,
      ownerApproval: async () =>
        (store.serviceState(`composer-preferences:${localAccess.principalId}`) as {
          values?: { approval?: string };
        } | null)?.values?.approval,
      ownerDirectories: (access) =>
        access.principalId === localAccess.principalId ? [ownerDir] : [],
      updateOwnerApproval: async (access, preset) => {
        const res = await updateOwnerComposerApprovalPreference({
          store,
          principalId: access.principalId,
          approval: preset,
          notify: () => {
            notified += 1;
          },
        });
        return { revision: res.revision, approval: res.approval };
      },
      resolveOwnerAccess: (p) => (p === localAccess.principalId ? localAccess : null),
      humanIsCurrent: () => true,
    });

    const send = (ext: string, peer: string, text: string) =>
      (
        router as unknown as {
          handleInboundMessage: (msg: Record<string, unknown>) => Promise<void>;
        }
      ).handleInboundMessage({
        channel: "wechat",
        external_account_id: ext,
        peer_id: peer,
        chat_kind: "dm",
        text,
        attachments: [],
        external_message_id: randomUUID(),
      });

    // 1. Owner DM normal message attaches principal directory
    await send("ext-owner", "wx-owner", "帮我看看文档");
    assert.equal(enqueued.length, 1);
    assert.deepEqual(enqueued[0]!.directories, [ownerDir]);

    // 2. Owner DM global approval short code passes allow_principal + appInteraction: true
    store.createChannelApprovalChallenge({
      accountId: "acc-owner",
      ownerPeerId: "wx-owner",
      principalId: localAccess.principalId,
      sessionId: "s:proj-1:conv-owner",
      code: "7788",
      items: [
        {
          approvalId: "appr_wx_1",
          expectedRevision: 1,
          fingerprint: computeChannelApprovalFingerprint(liveApproval),
          summary: "操作电脑（click）",
          canAllowPrincipal: true,
          isAppInteraction: true,
        },
      ],
      ttlMs: 60_000,
    });
    await send("ext-owner", "wx-owner", "全局同意 7788");
    assert.deepEqual(decided, [{ decision: "allow_principal", appInteraction: true }]);
    assert.match(outbound.at(-1)?.text ?? "", /已为你的身份全局允许/);

    // 3. Owner DM policy commands sync preferences & revoke leases
    await send("ext-owner", "wx-owner", "开启完全访问");
    assert.equal(notified, 1);
    assert.match(outbound.at(-1)?.text ?? "", /已开启「完全访问」/);
    await send("ext-owner", "wx-owner", "/权限");
    assert.match(outbound.at(-1)?.text ?? "", /当前身份权限：完全访问/);
    assert.match(outbound.at(-1)?.text ?? "", /身份全局目录：1 个/);
    await send("ext-owner", "wx-owner", "撤销全部权限");
    assert.equal(revokedCount, 2);
    assert.match(outbound.at(-1)?.text ?? "", /已撤销 2 条/);

    // 4. Shared invitee does NOT get owner directories and cannot run policy commands
    await send("ext-shared", "wx-guest", "开启完全访问");
    assert.equal(enqueued.length, 2);
    assert.equal(enqueued[1]!.directories, undefined);
    assert.equal(enqueued[1]!.body, "开启完全访问");
    assert.equal(notified, 1);
    store.close();
  });
});

test("principal-authority.* RPCs manage policy, leases, directories, and reject collaborators", async () => {
  await withTempDir(async (dir) => {
    const store = new WorkspaceStore(join(dir, "workspace.sqlite"));
    const dPrincipal = join(dir, "global-dir");
    mkdirSync(dPrincipal, { recursive: true });
    const files = new LocalFiles(join(dir, "local-files.json"), store.identity());
    const added = files.selectPrincipalDirectories([dPrincipal], localAccess);

    let syncedMode: string | null = null;
    let revokedLeases: string[] = [];
    let removedDirGrants: string[] = [];
    const runtimeStub = {
      canAuthorizeRequestApproval: true,
      canAttachLocalDirectories: () => true,
      readPrincipalPolicy: async () => ({
        agent_id: "agent-1",
        principal_id: localAccess.principalId,
        permission_mode: syncedMode,
        sandbox_mode: null,
        effective_permission_mode: syncedMode ?? "request_approval",
        effective_sandbox_mode:
          syncedMode === "full_access" ? "danger-full-access" : "workspace-write",
        effective_reviewer: syncedMode === "full_access" ? "auto_review" : "user",
        revision: 1,
        updated_at: null,
      }),
      syncPrincipalPolicy: async (_a: unknown, mode: string | null) => {
        syncedMode = mode;
        return { supported: true, revision: 2 };
      },
      listPrincipalCapabilityLeases: async () => ({
        supported: true,
        leases: [
          {
            id: "pl-1",
            revision: 1,
            agentId: "agent-1",
            scope: "principal",
            scopeId: "agent-1",
            targetId: "target-default",
            capabilities: ["filesystem.read"],
            requested: {},
            status: "active",
            issuedAt: "2026-12-20T00:00:00Z",
            expiresAt: "2026-12-21T00:00:00Z",
          },
        ],
        hasMore: true,
        nextCursor: "cur-1",
      }),
      revokePrincipalCapabilityLease: async (leaseId: string, expectedRevision: number) => {
        revokedLeases.push(`${leaseId}@${expectedRevision}`);
        return { id: leaseId, revision: expectedRevision + 1, status: "revoked" };
      },
      revokePrincipalCapabilityLeases: async () => ({
        supported: true,
        revokedCount: 1,
        hasMore: false,
      }),
      removeDirectorySelection: async (
        grantId: string,
        _access: unknown,
        forget: () => void,
      ) => {
        removedDirGrants.push(grantId);
        forget();
      },
    };

    const app = new Application(store, {
      localFiles: files,
      runtime: runtimeStub as never,
    });
    const session = app.session(localAccess);
    const ac = new AbortController();

    const initial = (await invokeApplication(
      session,
      "principal-authority.read",
      undefined,
      "gen-1",
      ac.signal,
    )) as {
      canManage: boolean;
      directories: { grantId: string }[];
      activeLeasesPreview: { id: string }[];
      hasMoreLeases: boolean;
    };
    assert.equal(initial.canManage, true);
    assert.equal(initial.directories.length, 1);
    assert.equal(initial.activeLeasesPreview[0]?.id, "pl-1");
    assert.equal(initial.hasMoreLeases, true);

    const updated = (await invokeApplication(
      session,
      "principal-authority.update-policy",
      { mode: "full_access", expectedRevision: 0 },
      "gen-1",
      ac.signal,
    )) as { approvalMode: string; preferencesRevision: number };
    assert.equal(updated.approvalMode, "full_access");
    assert.equal(updated.preferencesRevision, 1);
    assert.equal(syncedMode, "full_access");

    const leasePage = (await invokeApplication(
      session,
      "principal-authority.leases.list",
      { activeOnly: true, cursor: "cur-1", limit: 10 },
      "gen-1",
      ac.signal,
    )) as { leases: { id: string }[] };
    assert.equal(leasePage.leases.length, 1);

    await invokeApplication(
      session,
      "principal-authority.leases.revoke",
      { leaseId: "pl-1", expectedRevision: 1 },
      "gen-1",
      ac.signal,
    );
    assert.deepEqual(revokedLeases, ["pl-1@1"]);

    const revokeAll = (await invokeApplication(
      session,
      "principal-authority.leases.revoke-all",
      {},
      "gen-1",
      ac.signal,
    )) as { revokedCount: number };
    assert.equal(revokeAll.revokedCount, 1);

    const remainingDirs = (await invokeApplication(
      session,
      "principal-authority.directories.revoke",
      { grantId: added[0]!.grantId },
      "gen-1",
      ac.signal,
    )) as unknown[];
    assert.deepEqual(removedDirGrants, [added[0]!.grantId]);
    assert.deepEqual(remainingDirs, []);

    // Collaborator / bearer session must be rejected on mutating RPCs
    const collabSession = app.session(
      { principalId: "collab-p", actantId: "collab-a" },
      () => {},
      {
        authMode: "bearer",
        scopes: ["chat:write"],
        collaborator: { id: "c1", name: "Codex" },
      } as never,
    );
    for (const [method, params] of [
      ["principal-authority.update-policy", { mode: "full_access" }],
      ["principal-authority.leases.revoke", { leaseId: "pl-1", expectedRevision: 1 }],
      ["principal-authority.leases.revoke-all", {}],
      ["principal-authority.directories.revoke", { grantId: added[0]!.grantId }],
    ] as const) {
      await assert.rejects(
        async () => invokeApplication(collabSession, method, params, "gen-2", ac.signal),
        (err: { code?: string }) => err?.code === "forbidden",
      );
    }

    store.close();
  });
});
