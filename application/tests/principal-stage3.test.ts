import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import {
  ChannelRouter,
  computeChannelApprovalFingerprint,
  formatChannelApprovalItemSummary,
  formatWeChatApprovalPrompt,
  parseWeChatApprovalCommand,
} from "../packages/application/src/channel-router.js";
import {
  ExecutionControls,
  approvalFingerprint,
} from "../packages/application/src/execution.js";
import type { ChannelSessionApprovalView } from "../packages/application/src/runtime.js";
import { WorkspaceStore } from "../packages/application/src/store.js";
import {
  executionControlSchema,
  groupBatchableApprovals,
  isBatchableFileApproval,
} from "../packages/core/src/execution.js";
import { localAccess } from "../packages/core/src/model.js";

function sampleApprovalView(
  overrides: Partial<ChannelSessionApprovalView> = {},
): ChannelSessionApprovalView {
  return {
    id: overrides.id ?? "appr_file_1",
    revision: overrides.revision ?? 1,
    status: overrides.status ?? "pending_human",
    action: overrides.action ?? {
      kind: "tool_operation",
      tool: "read_file",
      operation: "read_file",
      target: "/tmp/notes/a.md",
    },
    requested: overrides.requested ?? {
      read_roots: ["/tmp/notes/a.md"],
      write_roots: [],
      network: false,
      secret_env: [],
    },
    justification:
      overrides.justification ??
      "tool read_file requires read access to '/tmp/notes/a.md'",
    thread_id: overrides.thread_id ?? "thr_1",
    target_id: overrides.target_id ?? "local",
    objective_id: overrides.objective_id ?? null,
    requested_scope: overrides.requested_scope ?? "session",
    available_scopes: overrides.available_scopes ?? ["once", "session"],
    lease_duration_secs: overrides.lease_duration_secs ?? 3600,
  };
}

function sampleHostApproval(
  overrides: {
    approval_id?: string;
    session_id?: string;
    context_id?: string;
    thread_id?: string;
    root_turn_id?: string;
    tool?: string;
    kind?: string;
    read_roots?: string[];
    write_roots?: string[];
    network?: boolean;
    secret_env?: string[];
    status?: "pending_human";
  } = {},
) {
  const approval = {
    status: (overrides.status ?? "pending_human") as "pending_human",
    requested_at: "2026-12-20T08:00:00Z",
    request: {
      approval_id: overrides.approval_id ?? "appr_1",
      session_id: overrides.session_id ?? "sess_1",
      context_id: overrides.context_id ?? "ctx_1",
      root_turn_id: overrides.root_turn_id ?? "root_1",
      thread_id: overrides.thread_id ?? "thr_1",
      justification: "file access requested",
      action:
        overrides.kind === "shell"
          ? { kind: "shell", command: "rm -rf /tmp/x" }
          : {
              kind: overrides.kind ?? "tool_operation",
              tool: overrides.tool ?? "read_file",
              operation: overrides.tool ?? "read_file",
            },
      requested: {
        read_roots: overrides.read_roots ?? ["/workspace/a.ts"],
        write_roots: overrides.write_roots ?? [],
        network: overrides.network ?? false,
        secret_env: overrides.secret_env ?? [],
      },
    },
  };
  return { ...approval, fingerprint: approvalFingerprint(approval) };
}

test("Suite A: parseWeChatApprovalCommand parses strict short codes and ignores prose", () => {
  assert.deepEqual(parseWeChatApprovalCommand("同意 4821"), {
    decision: "allow_once",
    code: "4821",
  });
  assert.deepEqual(parseWeChatApprovalCommand("允许4821"), {
    decision: "allow_once",
    code: "4821",
  });
  assert.deepEqual(parseWeChatApprovalCommand("  批准\u3000４８２１ "), {
    decision: "allow_once",
    code: "4821",
  });
  assert.deepEqual(parseWeChatApprovalCommand("拒绝 0007"), {
    decision: "deny",
    code: "0007",
  });
  assert.deepEqual(parseWeChatApprovalCommand("不同意 9999"), {
    decision: "deny",
    code: "9999",
  });
  assert.deepEqual(parseWeChatApprovalCommand("取消 1234"), {
    decision: "deny",
    code: "1234",
  });

  // Never hijack normal chat prose or malformed codes
  assert.equal(parseWeChatApprovalCommand("我同意 4821 这个方案"), null);
  assert.equal(parseWeChatApprovalCommand("同意 4821 谢谢"), null);
  assert.equal(parseWeChatApprovalCommand("同意 123"), null);
  assert.equal(parseWeChatApprovalCommand("同意 12345"), null);
  assert.equal(parseWeChatApprovalCommand("4821"), null);
  assert.equal(parseWeChatApprovalCommand(""), null);

  const summary = formatChannelApprovalItemSummary(sampleApprovalView());
  assert.match(summary, /读取文件.*\/tmp\/notes\/a\.md/);
  const prompt = formatWeChatApprovalPrompt([{ summary }], "4821");
  assert.match(prompt, /同意 4821/);
  assert.match(prompt, /拒绝 4821/);
  assert.match(prompt, /仅本人私聊可用/);

  // Canonical key-order fingerprint stability
  const fpA = computeChannelApprovalFingerprint(
    sampleApprovalView({ action: { kind: "tool_operation", tool: "read_file" } }),
  );
  const fpB = computeChannelApprovalFingerprint(
    sampleApprovalView({ action: { tool: "read_file", kind: "tool_operation" } }),
  );
  assert.equal(fpA, fpB);
});

function createWeChatHarness(opts: {
  dir: string;
  coalesceMs?: number;
  ttlMs?: number;
  accountRole?: "owner" | "shared_invitee";
  teamIdentity?: unknown;
}) {
  const dbPath = join(opts.dir, "host.sqlite");
  let store = new WorkspaceStore(dbPath);
  const outbound: Array<{ peer_id: string; text: string; mode?: string }> = [];
  const runtimeDecisions: Array<{
    sessionId: string;
    approvalId: string;
    expectedRevision: number;
    decision: "allow_once" | "deny";
  }> = [];
  const runtimeApprovals = new Map<string, ChannelSessionApprovalView>();
  const inboundIds = new Set<string>();
  const forwardedToAgent: string[] = [];
  let capturedHandlers: {
    onApprovalRequired?: (approval: {
      sessionId: string;
      eventId: string;
      sequence: number;
      rootId: string;
      inputId: string | null;
      origin: "im" | "morphz_ui";
      approvalId: string | null;
    }) => void | Promise<void>;
  } = {};

  const ownerAccount = {
    accountId: "acc_wechat_1",
    channel: "wechat" as const,
    externalAccountId: "ext_wc_1",
    displayName: "My WeChat",
    projectId: "proj_1",
    conversationId: "conv_1",
    ownerPrincipalId: localAccess.principalId,
    ownerPeerId: "wx_owner_peer",
    accountRole: opts.accountRole ?? ("owner" as const),
    boundMemberId: opts.accountRole === "shared_invitee" ? "mem_1" : null,
    status: "connected" as const,
    paused: false,
    allowGroups: false,
    allowExternalPeers: false,
    autoReply: true,
    syncUiReplies: true,
    autoReplyEnabled: true,
    notifyProactiveEnabled: true,
    createdAt: "2026-12-20T00:00:00Z",
    updatedAt: "2026-12-20T00:00:00Z",
  };

  const makeRouter = (approvalStore: WorkspaceStore) =>
    new ChannelRouter({
      platform: {
        findActiveChannelAccountByExternal: async () => ownerAccount,
        findActiveChannelAccountByExternalInternal: async () => ownerAccount,
        findActiveChannelAccountByConversationInternal: async () => ownerAccount,
        getLatestOutboundSequenceInternal: async () => null,
        findChannelPeerBindingInternal: async () => null,
        findSharedMemberByConversationInternal: async () => null,
        getSharedMemberInternal: async () => null,
        recordInboundChannelDelivery: async (
          _tenantId: string,
          entry: { externalMessageId: string | null },
        ) => {
          const id = entry.externalMessageId;
          if (id && inboundIds.has(id)) return { inserted: false };
          if (id) inboundIds.add(id);
          return { inserted: true };
        },
        updateChannelAccountStatusInternal: async () => ownerAccount,
        listActiveChannelAccountsInternal: async () => [ownerAccount],
        attachInboundDeliveryInputId: async () => {},
      } as never,
      tenantId: randomUUID(),
      human: {
        withSession: async (_a: unknown, _assert: unknown, fn: (actor: unknown) => unknown) =>
          fn({}),
      } as never,
      messageAttachments: {} as never,
      runtime: {
        teamIdentity: opts.teamIdentity ?? null,
        channelSessionId: () => "sess_1",
        observeChannelSession: async (
          _scope: unknown,
          _access: unknown,
          handlers: typeof capturedHandlers,
        ) => {
          capturedHandlers = handlers;
          return () => {};
        },
        readChannelSessionApproval: async (_sessionId: string, approvalId: string) =>
          runtimeApprovals.get(approvalId) ?? null,
        decideChannelSessionApproval: async (
          sessionId: string,
          approvalId: string,
          expectedRevision: number,
          decision: "allow_once" | "deny",
        ) => {
          const live = runtimeApprovals.get(approvalId);
          if (!live || live.status !== "pending_human") {
            throw new Error("conflict");
          }
          if (live.revision !== expectedRevision) {
            throw new Error("revision mismatch");
          }
          runtimeDecisions.push({
            sessionId,
            approvalId,
            expectedRevision,
            decision,
          });
          const updated = {
            ...live,
            revision: live.revision + 1,
            status: decision === "allow_once" ? "allowed" : "denied",
          };
          runtimeApprovals.set(approvalId, updated);
          return updated;
        },
        as: async (_access: unknown, fn: () => unknown) => fn(),
        enqueuePlatformInput: async (input: { content?: string; text?: string }) => {
          forwardedToAgent.push(input.content ?? input.text ?? "");
          return { inputId: `inp_${randomUUID()}` };
        },
      } as never,
      supervisor: {
        dataDir: opts.dir,
        isRunning: () => true,
        stop: async () => {},
        deliverOutbound: async (payload: { peer_id: string; text: string; mode?: string }) => {
          outbound.push(payload);
          return { ok: true, delivery_id: "dlv_1" };
        },
        sendTyping: async () => {},
      } as never,
      approvalChallenges: approvalStore,
      approvalCoalesceMs: opts.coalesceMs ?? 20,
      approvalChallengeTtlMs: opts.ttlMs ?? 60_000,
      resolveOwnerAccess: (principalId: string) =>
        principalId === localAccess.principalId ? localAccess : null,
      humanIsCurrent: async () => true,
    });

  let router = makeRouter(store);

  const attachListener = async () => {
    await (
      router as unknown as {
        attachRuntimeOutboundListener(account: typeof ownerAccount): Promise<void>;
      }
    ).attachRuntimeOutboundListener(ownerAccount);
  };

  const sendInbound = async (msg: {
    text: string;
    peer_id?: string;
    chat_kind?: "dm" | "group";
    external_message_id?: string;
    attachments?: unknown[];
  }) => {
    await (
      router as unknown as {
        handleInboundMessage(payload: Record<string, unknown>): Promise<void>;
      }
    ).handleInboundMessage({
      channel: "wechat",
      external_account_id: ownerAccount.externalAccountId,
      peer_id: msg.peer_id ?? ownerAccount.ownerPeerId,
      chat_kind: msg.chat_kind ?? "dm",
      text: msg.text,
      attachments: msg.attachments ?? [],
      external_message_id: msg.external_message_id ?? `ext_${randomUUID()}`,
      reply_turn_id: "turn_1",
    });
  };

  const reopen = async () => {
    await router.stop();
    store.close();
    store = new WorkspaceStore(dbPath);
    router = makeRouter(store);
    return store;
  };

  return {
    dbPath,
    get store() {
      return store;
    },
    get router() {
      return router;
    },
    get capturedHandlers() {
      return capturedHandlers;
    },
    outbound,
    runtimeDecisions,
    runtimeApprovals,
    forwardedToAgent,
    attachListener,
    sendInbound,
    reopen,
  };
}

function extractCode(text: string): string {
  const match = /同意 ([0-9]{4})/.exec(text);
  assert.ok(match, `expected 4-digit code in prompt: ${text}`);
  return match[1]!;
}

test("Suite B: coalesced WeChat ownerDM short-code prompt, restart persistence, and no plaintext code on disk", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-stage3-wc-"));
  const harness = createWeChatHarness({ dir, coalesceMs: 30 });
  try {
    await harness.attachListener();
    const a1 = sampleApprovalView({
      id: "appr_1",
      requested: { read_roots: ["/docs/1.md"], write_roots: [], network: false, secret_env: [] },
    });
    const a2 = sampleApprovalView({
      id: "appr_2",
      requested: { read_roots: ["/docs/2.md"], write_roots: [], network: false, secret_env: [] },
    });
    const a3 = sampleApprovalView({
      id: "appr_3",
      action: { kind: "tool_operation", tool: "write_file", operation: "write_file" },
      requested: { read_roots: [], write_roots: ["/docs/3.md"], network: false, secret_env: [] },
    });
    harness.runtimeApprovals.set(a1.id, a1);
    harness.runtimeApprovals.set(a2.id, a2);
    harness.runtimeApprovals.set(a3.id, a3);

    // Burst 3 approvals within coalesce window -> ONE WeChat message & ONE code
    await harness.capturedHandlers.onApprovalRequired!({
      sessionId: "sess_1",
      eventId: "ev_1",
      sequence: 1,
      rootId: "root_1",
      inputId: null,
      origin: "im",
      approvalId: a1.id,
    });
    await harness.capturedHandlers.onApprovalRequired!({
      sessionId: "sess_1",
      eventId: "ev_2",
      sequence: 2,
      rootId: "root_1",
      inputId: null,
      origin: "im",
      approvalId: a2.id,
    });
    await harness.capturedHandlers.onApprovalRequired!({
      sessionId: "sess_1",
      eventId: "ev_3",
      sequence: 3,
      rootId: "root_1",
      inputId: null,
      origin: "im",
      approvalId: a3.id,
    });

    await new Promise((r) => setTimeout(r, 80));
    assert.equal(harness.outbound.length, 1);
    assert.match(harness.outbound[0]!.text, /3 项操作授权/);
    assert.match(harness.outbound[0]!.text, /\/docs\/1\.md/);
    assert.match(harness.outbound[0]!.text, /\/docs\/2\.md/);
    assert.match(harness.outbound[0]!.text, /\/docs\/3\.md/);
    const code = extractCode(harness.outbound[0]!.text);

    // Verify SQLite never stores plaintext 4-digit code
    const rawDb = new DatabaseSync(harness.dbPath, { readOnly: true });
    try {
      const rows = rawDb
        .prepare("SELECT code_hash, items_json FROM channel_approval_challenges")
        .all() as { code_hash: string; items_json: string }[];
      assert.equal(rows.length, 1);
      assert.equal(rows[0]!.code_hash.length, 64);
      assert.equal(rows[0]!.code_hash.includes(code), false);
      assert.equal(rows[0]!.items_json.includes(code), false);
    } finally {
      rawDb.close();
    }

    // Reopen WorkspaceStore (simulate Host restart) and approve with code
    await harness.reopen();
    await harness.sendInbound({
      text: `同意 ${code}`,
      external_message_id: "msg_approve_batch",
    });

    assert.equal(harness.runtimeDecisions.length, 3);
    assert.deepEqual(
      harness.runtimeDecisions.map((d) => [d.approvalId, d.decision]),
      [
        ["appr_1", "allow_once"],
        ["appr_2", "allow_once"],
        ["appr_3", "allow_once"],
      ],
    );
    // Never forwarded to Agent!
    assert.equal(harness.forwardedToAgent.length, 0);
    assert.match(harness.outbound[1]!.text, /已允许一次全部 3 项/);

    // End-to-end deny flow: "拒绝 <code>" denies via Runtime without forwarding to Agent
    const aDeny = sampleApprovalView({
      id: "appr_deny_1",
      requested: { read_roots: ["/docs/deny.md"], write_roots: [], network: false, secret_env: [] },
    });
    harness.runtimeApprovals.set(aDeny.id, aDeny);
    await harness.attachListener();
    await harness.capturedHandlers.onApprovalRequired!({
      sessionId: "sess_1",
      eventId: "ev_deny_1",
      sequence: 4,
      rootId: "root_1",
      inputId: null,
      origin: "im",
      approvalId: aDeny.id,
    });
    await new Promise((r) => setTimeout(r, 80));
    const denyCode = extractCode(harness.outbound.at(-1)!.text);
    await harness.sendInbound({
      text: `拒绝 ${denyCode}`,
      external_message_id: "msg_deny_1",
    });
    assert.deepEqual(harness.runtimeDecisions.at(-1), {
      sessionId: "sess_1",
      approvalId: "appr_deny_1",
      expectedRevision: 1,
      decision: "deny",
    });
    assert.equal(harness.forwardedToAgent.length, 0);
    assert.match(harness.outbound.at(-1)!.text, /已拒绝此次授权请求/);
  } finally {
    await harness.router.stop();
    harness.store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Suite C: adversarial WeChat security cases (replay, dedup, expiry, lockout, changed fingerprint, non-ownerDM)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-stage3-sec-"));
  const harness = createWeChatHarness({ dir, coalesceMs: 10, ttlMs: 500 });
  try {
    await harness.attachListener();
    const a1 = sampleApprovalView({ id: "appr_sec_1" });
    harness.runtimeApprovals.set(a1.id, a1);

    await harness.capturedHandlers.onApprovalRequired!({
      sessionId: "sess_1",
      eventId: "ev_sec_1",
      sequence: 10,
      rootId: "root_1",
      inputId: null,
      origin: "im",
      approvalId: a1.id,
    });
    await new Promise((r) => setTimeout(r, 40));
    const code = extractCode(harness.outbound[0]!.text);

    // 1. Group chat cannot approve
    await harness.sendInbound({
      text: `同意 ${code}`,
      chat_kind: "group",
      external_message_id: "msg_grp",
    });
    assert.equal(harness.runtimeDecisions.length, 0);

    // 2. Stranger peer cannot approve
    await harness.sendInbound({
      text: `同意 ${code}`,
      peer_id: "wx_stranger",
      external_message_id: "msg_stranger",
    });
    assert.equal(harness.runtimeDecisions.length, 0);

    // 3. Message with attachments is NOT intercepted as approval command
    await harness.sendInbound({
      text: `同意 ${code}`,
      attachments: [{ path: "/tmp/fake.png" }],
      external_message_id: "msg_att",
    });
    assert.equal(harness.runtimeDecisions.length, 0);

    // 4. First valid approve succeeds
    await harness.sendInbound({
      text: `同意 ${code}`,
      external_message_id: "msg_ok_1",
    });
    assert.equal(harness.runtimeDecisions.length, 1);

    // 5. Duplicate webhook retry (same external_message_id) deduplicated silently
    const outboundBefore = harness.outbound.length;
    await harness.sendInbound({
      text: `同意 ${code}`,
      external_message_id: "msg_ok_1",
    });
    assert.equal(harness.outbound.length, outboundBefore);
    assert.equal(harness.runtimeDecisions.length, 1);

    // 6. Replay with new message ID rejected as already used
    await harness.sendInbound({
      text: `同意 ${code}`,
      external_message_id: "msg_replay",
    });
    assert.equal(harness.runtimeDecisions.length, 1);
    assert.match(harness.outbound.at(-1)!.text, /已使用/);

    // 7. Lockout after 5 wrong guesses
    const wrongBase = code === "0001" ? "0002" : "0001";
    const a2 = sampleApprovalView({ id: "appr_sec_2" });
    harness.runtimeApprovals.set(a2.id, a2);
    await harness.capturedHandlers.onApprovalRequired!({
      sessionId: "sess_1",
      eventId: "ev_sec_2",
      sequence: 11,
      rootId: "root_1",
      inputId: null,
      origin: "im",
      approvalId: a2.id,
    });
    await new Promise((r) => setTimeout(r, 40));
    const code2 = extractCode(harness.outbound.at(-1)!.text);
    const guess = code2 === wrongBase ? "0003" : wrongBase;
    for (let i = 0; i < 5; i++) {
      await harness.sendInbound({
        text: `同意 ${guess}`,
        external_message_id: `msg_wrong_${i}`,
      });
    }
    assert.match(harness.outbound.at(-1)!.text, /已锁定/);
    // Even the real code now fails!
    await harness.sendInbound({
      text: `同意 ${code2}`,
      external_message_id: "msg_after_lock",
    });
    assert.equal(harness.runtimeDecisions.length, 1);
    assert.match(harness.outbound.at(-1)!.text, /已锁定/);

    // 8. Changed fingerprint / already resolved does NOT commit stale approval
    const a3 = sampleApprovalView({ id: "appr_sec_3", revision: 1 });
    harness.runtimeApprovals.set(a3.id, a3);
    await harness.capturedHandlers.onApprovalRequired!({
      sessionId: "sess_1",
      eventId: "ev_sec_3",
      sequence: 12,
      rootId: "root_1",
      inputId: null,
      origin: "im",
      approvalId: a3.id,
    });
    await new Promise((r) => setTimeout(r, 40));
    const code3 = extractCode(harness.outbound.at(-1)!.text);
    // Simulate changed request before owner replies
    harness.runtimeApprovals.set(a3.id, {
      ...a3,
      revision: 2,
      requested: { read_roots: ["/etc/passwd"], write_roots: [], network: false, secret_env: [] },
    });
    await harness.sendInbound({
      text: `同意 ${code3}`,
      external_message_id: "msg_changed",
    });
    assert.equal(harness.runtimeDecisions.length, 1);
    assert.match(harness.outbound.at(-1)!.text, /已变更未提交/);

    // 9. Expired code rejected
    const a4 = sampleApprovalView({ id: "appr_sec_4", revision: 1 });
    harness.runtimeApprovals.set(a4.id, a4);
    await harness.capturedHandlers.onApprovalRequired!({
      sessionId: "sess_1",
      eventId: "ev_sec_4",
      sequence: 13,
      rootId: "root_1",
      inputId: null,
      origin: "im",
      approvalId: a4.id,
    });
    await new Promise((r) => setTimeout(r, 40));
    const code4 = extractCode(harness.outbound.at(-1)!.text);
    await new Promise((r) => setTimeout(r, 550));
    await harness.sendInbound({
      text: `同意 ${code4}`,
      external_message_id: "msg_expired",
    });
    assert.equal(harness.runtimeDecisions.length, 1);
    assert.match(harness.outbound.at(-1)!.text, /已过期/);
  } finally {
    await harness.router.stop();
    harness.store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Suite C2: shared_invitee DM can never intercept or trigger owner approval codes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-stage3-shared-"));
  const harness = createWeChatHarness({
    dir,
    coalesceMs: 10,
    accountRole: "shared_invitee",
  });
  try {
    const a1 = sampleApprovalView({ id: "appr_shared_1" });
    harness.runtimeApprovals.set(a1.id, a1);
    // Seed a valid pending challenge directly on the store to simulate a leaked owner code
    harness.store.createChannelApprovalChallenge({
      accountId: "acc_wechat_1",
      ownerPeerId: "wx_owner_peer",
      principalId: localAccess.principalId,
      sessionId: "sess_1",
      code: "7777",
      items: [
        {
          approvalId: a1.id,
          expectedRevision: 1,
          fingerprint: computeChannelApprovalFingerprint(a1),
          summary: "读取文件：/tmp/notes/a.md",
        },
      ],
    });
    await harness.sendInbound({
      text: "同意 7777",
      external_message_id: "msg_shared_attempt",
    });
    assert.equal(harness.runtimeDecisions.length, 0);
  } finally {
    await harness.router.stop();
    harness.store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Suite D: isBatchableFileApproval, groupBatchableApprovals, and ExecutionControls batch actions", async () => {
  const f1 = sampleHostApproval({ approval_id: "a1", tool: "read_file", read_roots: ["/w/1.ts"] });
  const f2 = sampleHostApproval({ approval_id: "a2", tool: "write_file", read_roots: [], write_roots: ["/w/2.ts"] });
  const f3OtherConv = sampleHostApproval({ approval_id: "a3", session_id: "sess_2" });
  const execAppr = sampleHostApproval({ approval_id: "e1", kind: "shell" });
  const compAppr = sampleHostApproval({ approval_id: "c1", tool: "computer_use" });
  const browserAppr = sampleHostApproval({ approval_id: "b1", tool: "browser_use" });
  const netAppr = sampleHostApproval({ approval_id: "n1", network: true });
  const secretAppr = sampleHostApproval({ approval_id: "s1", secret_env: ["API_KEY"] });
  const emptyRoots = sampleHostApproval({ approval_id: "z1", read_roots: [], write_roots: [] });

  assert.equal(isBatchableFileApproval(f1), true);
  assert.equal(isBatchableFileApproval(f2), true);
  assert.equal(isBatchableFileApproval(execAppr), false);
  assert.equal(isBatchableFileApproval(compAppr), false);
  assert.equal(isBatchableFileApproval(browserAppr), false);
  assert.equal(isBatchableFileApproval(netAppr), false);
  assert.equal(isBatchableFileApproval(secretAppr), false);
  assert.equal(isBatchableFileApproval(emptyRoots), false);

  const scope1 = { projectId: "p1", artifactId: null, conversationId: "c1" };
  const scope2 = { projectId: "p1", artifactId: null, conversationId: "c2" };
  const grouped = groupBatchableApprovals([
    { scope: scope1, approval: f1 },
    { scope: scope1, approval: execAppr },
    { scope: scope1, approval: f2 },
    { scope: scope2, approval: f3OtherConv },
  ]);
  assert.equal(grouped.length, 3);
  assert.equal(grouped[0]!.kind, "batch");
  if (grouped[0]!.kind === "batch") {
    assert.deepEqual(
      grouped[0]!.entries.map((e) => e.approval.request.approval_id),
      ["a1", "a2"],
    );
  }
  assert.equal(grouped[1]!.kind, "single");
  assert.equal(grouped[2]!.kind, "single");

  // Schema rejects duplicate approvalIds
  assert.equal(
    executionControlSchema.safeParse({
      scope: scope1,
      action: {
        type: "batch-allow-once",
        items: [
          { approvalId: "a1", fingerprint: f1.fingerprint },
          { approvalId: "a1", fingerprint: f1.fingerprint },
        ],
      },
    }).success,
    false,
  );

  // ExecutionControls pre-flight + commit + partial failure
  const approvals = new Map<string, ReturnType<typeof sampleHostApproval>>([
    ["a1", f1],
    ["a2", f2],
    ["e1", execAppr],
  ]);
  const posted: Array<{ path: string; body: unknown }> = [];
  let failSecond = false;
  const controls = new ExecutionControls(
    async (path, method = "GET", body) => {
      if (method === "GET" && path.startsWith("/api/admin/approvals/")) {
        const id = decodeURIComponent(path.slice("/api/admin/approvals/".length));
        return approvals.get(id) ?? null;
      }
      if (method === "POST" && path.startsWith("/api/admin/approvals/")) {
        if (failSecond && path.endsWith("/a2")) {
          throw new Error("simulated conflict on a2");
        }
        posted.push({ path, body });
        return { accepted: true };
      }
      throw new Error(`unexpected ${method} ${path}`);
    },
    () => ({ sessionId: "sess_1", contextId: "ctx_1" }),
  );

  // Mixed-in shell approval must be rejected BEFORE deciding a1
  await assert.rejects(
    controls.control({
      scope: scope1,
      action: {
        type: "batch-allow-once",
        items: [
          { approvalId: "a1", fingerprint: f1.fingerprint },
          { approvalId: "e1", fingerprint: execAppr.fingerprint },
        ],
      },
    }),
    /文件读写类审批/,
  );
  assert.equal(posted.length, 0);

  // Fingerprint mismatch must reject BEFORE deciding a1
  await assert.rejects(
    controls.control({
      scope: scope1,
      action: {
        type: "batch-allow-once",
        items: [
          { approvalId: "a1", fingerprint: f1.fingerprint },
          { approvalId: "a2", fingerprint: "0".repeat(64) },
        ],
      },
    }),
    /已结束或内容已变化/,
  );
  assert.equal(posted.length, 0);

  // Happy path batch-allow-once
  const res = await controls.control({
    scope: scope1,
    action: {
      type: "batch-allow-once",
      items: [
        { approvalId: "a1", fingerprint: f1.fingerprint },
        { approvalId: "a2", fingerprint: f2.fingerprint },
      ],
    },
  });
  assert.deepEqual(
    { accepted: (res as { accepted: boolean }).accepted, decidedCount: (res as { decidedCount: number }).decidedCount, failedCount: (res as { failedCount: number }).failedCount },
    { accepted: true, decidedCount: 2, failedCount: 0 },
  );
  assert.equal(posted.length, 2);

  // Partial failure reported honestly
  posted.length = 0;
  failSecond = true;
  const partial = await controls.control({
    scope: scope1,
    action: {
      type: "batch-deny",
      items: [
        { approvalId: "a1", fingerprint: f1.fingerprint },
        { approvalId: "a2", fingerprint: f2.fingerprint },
      ],
    },
  });
  assert.equal((partial as { accepted: boolean }).accepted, false);
  assert.equal((partial as { decidedCount: number }).decidedCount, 1);
  assert.equal((partial as { failedCount: number }).failedCount, 1);
});
