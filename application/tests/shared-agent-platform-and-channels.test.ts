import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Application } from "../packages/application/src/application.js";
import { openApplicationDomainsHost } from "../packages/application/src/application-domains-host.js";
import type { RuntimeBridge } from "../packages/application/src/runtime.js";
import { WorkspaceStore } from "../packages/application/src/store.js";
import { DomainError, localAccess, morphzAgentAccess } from "../packages/core/src/model.js";
import { extractSharedInviteCode } from "../packages/core/src/sharing.js";
import { deriveSharedPrincipalId } from "../packages/application/src/runtime-principal.js";
import { platformSchemaSql } from "../packages/platform/src/schema.js";
import { PlatformStore, PlatformStorageError } from "../packages/platform/src/store.js";
import { schemaHash } from "../packages/storage/src/sql.js";
import {
  platformV28Hash,
  platformV28Sql,
  platformV30Hash,
  platformV30Sql,
} from "./fixtures/platform-schema-history.js";

const require = createRequire(import.meta.url);
const { sanitizeStagedWorkspaceSqlite } = require("../apps/desktop/local-agent-uploader.cjs") as {
  sanitizeStagedWorkspaceSqlite: (path: string, ownerPrincipalId: string) => void;
};

function makeStoreOptions(tenantId: string) {
  return {
    resolveActor: async () => ({
      tenantId,
      principalId: localAccess.principalId,
      actantId: localAccess.actantId,
      kind: "human" as const,
      runtimeInputId: null,
    }),
    resolveActant: async () => ({
      principalId: localAccess.principalId,
      kind: "human" as const,
    }),
    resolveProjectAgent: async () => morphzAgentAccess,
    verifyApplicationObject: async () => true,
  };
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("Platform SQLite 从 v28 迁移到 v29 保留现有通道并创建共享智能体表", async () => {
  const dir = makeTempDir("morphz-v29-mig-");
  const dbPath = join(dir, "platform.sqlite");
  try {
    const raw = new DatabaseSync(dbPath);
    raw.exec("PRAGMA foreign_keys = ON;");
    raw.exec(
      "CREATE TABLE platform_schema_version (version INTEGER PRIMARY KEY, schema_sha256 TEXT NOT NULL)",
    );
    raw.exec(platformV28Sql);
    raw
      .prepare("INSERT INTO platform_schema_version(version, schema_sha256) VALUES(28, ?)")
      .run(platformV28Hash);
    raw.prepare("INSERT INTO tenants(tenant_id, created_at) VALUES('t1', '2026-12-01T00:00:00.000Z')").run();
    raw.close();

    const store = await PlatformStore.sqlite(dbPath, makeStoreOptions("t1"));
    await store.close();

    const check = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const ver = check
        .prepare("SELECT version, schema_sha256 FROM platform_schema_version")
        .get() as { version: number; schema_sha256: string };
      assert.equal(ver.version, 33);
      assert.equal(ver.schema_sha256, schemaHash(platformSchemaSql));

      const tables = check
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('shared_members','shared_invitations','shared_quota_usage') ORDER BY name",
        )
        .all() as Array<{ name: string }>;
      assert.deepEqual(
        tables.map((t) => t.name),
        ["shared_invitations", "shared_members", "shared_quota_usage"],
      );

      const channelCols = (
        check.prepare("PRAGMA table_info(channel_accounts)").all() as Array<{ name: string }>
      ).map((c) => c.name);
      assert.ok(channelCols.includes("account_role"));
      assert.ok(channelCols.includes("bound_member_id"));
    } finally {
      check.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("共享成员拥有独立对称隐私 dialogue 空间，Owner 不在成员列表中且通道不串号", async () => {
  const dir = makeTempDir("morphz-shared-privacy-");
  const dbPath = join(dir, "platform.sqlite");
  const ns = "11111111-2222-3333-4444-555555555555";
  const tenantId = "tenant-test";
  try {
    const store = await PlatformStore.sqlite(dbPath, makeStoreOptions(tenantId));
    await store.provisionTenant(tenantId);
    const ownerActor = { credential: "owner" };
    await store.ensurePersonalSpaces(ownerActor);

    // Owner binds their own WeChat account.
    await store.ensureOwnerBootstrapIdentity(ownerActor, {
      runtimePrincipalId: `morphz:owner:0123456789abcdef`,
      providerKind: "local",
    });
    const ownerWechat = await store.ensureChannelAccount(ownerActor, {
      channel: "wechat",
      externalAccountId: "wx_owner_001",
      displayName: "我的微信",
      credentialRef: "cred_owner.json",
      runtimePrincipalId: "morphz:owner:0123456789abcdef",
      ownerPeerId: "wx_owner_001",
    });
    const ownerBot = await store.ensureChannelAccount(ownerActor, {
      channel: "feishu",
      externalAccountId: "fs_bot_001",
      displayName: "飞书机器人",
      credentialRef: "cred_bot.json",
      runtimePrincipalId: "morphz:owner:0123456789abcdef",
      ownerPeerId: "fs_owner_peer",
    });

    // Create shared member with default unlimited quota.
    const member = await store.createSharedMember(ownerActor, {
      displayName: "林悦",
      relationshipLabel: "家人",
      deriveRuntimePrincipalId: (id) => deriveSharedPrincipalId(ns, id),
    });
    assert.equal(member.status, "active");
    assert.equal(member.quota, null);
    assert.equal(member.usage.dailyLimit, null);
    assert.equal(member.usage.monthlyLimit, null);

    // Verify symmetric privacy in SQLite: Owner is NOT in member's dialogue project_members.
    const internalMember = await store.getSharedMemberInternal(tenantId, member.memberId);
    assert.ok(internalMember);
    const check = new DatabaseSync(dbPath, { readOnly: true });
    const members = check
      .prepare("SELECT principal_id FROM project_members WHERE tenant_id=? AND project_id=? ORDER BY principal_id")
      .all(tenantId, internalMember.dialogueProjectId) as Array<{ principal_id: string }>;
    check.close();
    assert.deepEqual(
      members.map((m) => m.principal_id).sort(),
      [internalMember.memberPrincipalId, morphzAgentAccess.principalId].sort(),
    );

    // Owner cannot hijack their own WeChat as an invitee account.
    await assert.rejects(
      () =>
        store.bindSharedInviteeWechatAccountInternal({
          tenantId,
          ownerPrincipalId: localAccess.principalId,
          memberId: member.memberId,
          externalAccountId: "wx_owner_001",
          peerId: "wx_owner_001",
          credentialRef: "cred_clash.json",
        }),
      (err: unknown) => err instanceof PlatformStorageError && err.code === "conflict",
    );

    // Bind dedicated invitee WeChat account; owner's listChannelAccounts (default role=owner) excludes it.
    const bound = await store.bindSharedInviteeWechatAccountInternal({
      tenantId,
      ownerPrincipalId: localAccess.principalId,
      memberId: member.memberId,
      externalAccountId: "wx_invitee_001",
      peerId: "wx_invitee_001",
      peerName: "林悦微信",
      credentialRef: "cred_invitee.json",
    });
    assert.equal(bound.account.accountRole, "shared_invitee");
    assert.equal(bound.account.boundMemberId, member.memberId);
    const ownerAccounts = await store.listChannelAccounts(ownerActor, { limit: 20 });
    assert.deepEqual(
      ownerAccounts.accounts.map((a) => a.accountId).sort(),
      [ownerBot.accountId, ownerWechat.accountId].sort(),
    );

    // Rebinding a new WeChat for the same member stops & replaces the previous one cleanly.
    const rebound = await store.bindSharedInviteeWechatAccountInternal({
      tenantId,
      ownerPrincipalId: localAccess.principalId,
      memberId: member.memberId,
      externalAccountId: "wx_invitee_002",
      peerId: "wx_invitee_002",
      peerName: "林悦新微信",
      credentialRef: "cred_invitee_2.json",
    });
    assert.equal(rebound.stoppedAccounts.length, 1);
    assert.equal(rebound.stoppedAccounts[0]!.externalAccountId, "wx_invitee_001");

    // 6-digit Bot invite code creation, extraction, claim, and one-time replay rejection.
    const createdInv = await store.createSharedInvitation(ownerActor, {
      memberId: member.memberId,
      channel: "feishu",
      accountId: ownerBot.accountId,
    });
    assert.match(createdInv.claimCode, /^\d{6}$/);
    assert.equal(extractSharedInviteCode(createdInv.claimCode), createdInv.claimCode);
    assert.equal(extractSharedInviteCode(`绑定 ${createdInv.claimCode}`), createdInv.claimCode);
    assert.equal(extractSharedInviteCode("普通消息 123456"), null);

    const claimed = await store.claimSharedInvitationByCodeInternal({
      tenantId,
      accountId: ownerBot.accountId,
      channel: "feishu",
      externalAccountId: ownerBot.externalAccountId,
      peerId: "fs_invitee_peer",
      peerName: "林悦飞书",
      claimCode: createdInv.claimCode,
    });
    assert.ok(claimed);
    assert.equal(claimed.member.memberId, member.memberId);

    const replay = await store.claimSharedInvitationByCodeInternal({
      tenantId,
      accountId: ownerBot.accountId,
      channel: "feishu",
      externalAccountId: ownerBot.externalAccountId,
      peerId: "fs_other_peer",
      claimCode: createdInv.claimCode,
    });
    assert.equal(replay, null);

    // Optional quota enforcement: unlimited by default, then enforce dailyMessages = 1.
    const unlimited1 = await store.checkAndConsumeSharedQuotaInternal({
      tenantId,
      memberId: member.memberId,
      now: "2026-12-19T10:00:00.000Z",
    });
    assert.equal(unlimited1.allowed, true);
    assert.equal(unlimited1.dailyMessages, 1);

    await store.updateSharedMember(ownerActor, {
      memberId: member.memberId,
      quota: { dailyMessages: 2 },
    });
    const allowed2 = await store.checkAndConsumeSharedQuotaInternal({
      tenantId,
      memberId: member.memberId,
      now: "2026-12-19T10:05:00.000Z",
    });
    assert.equal(allowed2.allowed, true);
    const blocked3 = await store.checkAndConsumeSharedQuotaInternal({
      tenantId,
      memberId: member.memberId,
      now: "2026-12-19T10:06:00.000Z",
    });
    assert.equal(blocked3.allowed, false);
    assert.equal(blocked3.reason, "daily_limit");

    // Pause blocks immediately; resume restores; revoke blocks all bindings and stops invitee WeChat without touching owner channels.
    await store.setSharedMemberStatus(ownerActor, { memberId: member.memberId, status: "paused" });
    const pausedCheck = await store.checkAndConsumeSharedQuotaInternal({
      tenantId,
      memberId: member.memberId,
      consume: false,
    });
    assert.equal(pausedCheck.allowed, false);
    assert.equal(pausedCheck.reason, "member_paused");

    const revoked = await store.setSharedMemberStatus(ownerActor, {
      memberId: member.memberId,
      status: "revoked",
    });
    assert.equal(revoked.member.status, "revoked");
    assert.equal(revoked.stoppedAccounts.length, 1);
    assert.equal(revoked.stoppedAccounts[0]!.externalAccountId, "wx_invitee_002");

    // Owner channels remain completely active and intact.
    const remainingOwner = await store.listChannelAccounts(ownerActor, { limit: 20 });
    assert.equal(remainingOwner.accounts.length, 2);

    // Invitee Bot binding is blocked.
    const peerBinding = await store.findChannelPeerBindingInternal(
      tenantId,
      ownerBot.accountId,
      "fs_invitee_peer",
    );
    assert.equal(peerBinding?.state, "blocked");

    // Cannot resume a revoked member.
    await assert.rejects(
      () =>
        store.setSharedMemberStatus(ownerActor, {
          memberId: member.memberId,
          status: "active",
        }),
      (err: unknown) => err instanceof PlatformStorageError && err.code === "conflict",
    );

    await store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("app_private_store 支持 expectedRevision CAS 并拒绝访问 __host_ 保留命名空间", async () => {
  const dir = makeTempDir("morphz-priv-store-cas-");
  const dbPath = join(dir, "platform.sqlite");
  const tenantId = "tenant-cas";
  try {
    const store = await PlatformStore.sqlite(dbPath, makeStoreOptions(tenantId));
    await store.provisionTenant(tenantId);
    const actor = { credential: "owner" };

    const first = await store.setAppPrivateStoreEntry(actor, {
      appId: "io.example.app",
      scopeKey: "prefs",
      storeKey: "theme",
      valueJson: JSON.stringify({ compact: true }),
      expectedRevision: 0,
    });
    assert.equal(first.revision, 1);

    await assert.rejects(
      () =>
        store.setAppPrivateStoreEntry(actor, {
          appId: "io.example.app",
          scopeKey: "prefs",
          storeKey: "theme",
          valueJson: JSON.stringify({ compact: false }),
          expectedRevision: 0,
        }),
      (err: unknown) => err instanceof PlatformStorageError && err.code === "conflict",
    );

    const second = await store.setAppPrivateStoreEntry(actor, {
      appId: "io.example.app",
      scopeKey: "prefs",
      storeKey: "theme",
      valueJson: JSON.stringify({ compact: false }),
      expectedRevision: 1,
    });
    assert.equal(second.revision, 2);

    await assert.rejects(
      () =>
        store.getAppPrivateStoreEntry(actor, {
          appId: "io.example.app",
          scopeKey: "__host_package__",
          storeKey: "installed",
        }),
      (err: unknown) => err instanceof PlatformStorageError && err.code === "forbidden",
    );

    const allowedHost = await store.setAppPrivateStoreEntry(actor, {
      appId: "io.example.app",
      scopeKey: "__host_package__",
      storeKey: "installed",
      valueJson: JSON.stringify({ ok: true }),
      allowHostReserved: true,
    });
    assert.equal(allowedHost.revision, 1);
    await store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("local-agent-uploader 迁移至云端时保留非 Owner runtimePrincipalId", () => {
  const dir = makeTempDir("morphz-uploader-principal-");
  const sqlitePath = join(dir, "workspace.sqlite");
  try {
    const db = new DatabaseSync(sqlitePath);
    db.exec(`
      CREATE TABLE runtime_state (id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE runtime_sessions (id TEXT PRIMARY KEY, body TEXT NOT NULL);
    `);
    db.prepare("INSERT INTO runtime_state(id, body) VALUES('main', ?)").run(
      JSON.stringify({ identityMode: "trusted-gateway", endpoint: "http://127.0.0.1:18089" }),
    );
    db.prepare("INSERT INTO runtime_sessions(id, body) VALUES('s_owner', ?)").run(
      JSON.stringify({ runtimePrincipalId: "morphz:owner:0123456789abcdef" }),
    );
    db.prepare("INSERT INTO runtime_sessions(id, body) VALUES('s_shared', ?)").run(
      JSON.stringify({ runtimePrincipalId: "morphz:shared:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }),
    );
    db.prepare("INSERT INTO runtime_sessions(id, body) VALUES('s_empty', ?)").run(
      JSON.stringify({}),
    );
    db.close();

    sanitizeStagedWorkspaceSqlite(sqlitePath, "cloud-owner-principal");

    const verify = new DatabaseSync(sqlitePath, { readOnly: true });
    const owner = JSON.parse(
      (verify.prepare("SELECT body FROM runtime_sessions WHERE id='s_owner'").get() as { body: string }).body,
    );
    const shared = JSON.parse(
      (verify.prepare("SELECT body FROM runtime_sessions WHERE id='s_shared'").get() as { body: string }).body,
    );
    const empty = JSON.parse(
      (verify.prepare("SELECT body FROM runtime_sessions WHERE id='s_empty'").get() as { body: string }).body,
    );
    verify.close();

    assert.equal(owner.runtimePrincipalId, "cloud-owner-principal");
    assert.equal(shared.runtimePrincipalId, "morphz:shared:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    assert.equal(empty.runtimePrincipalId, "cloud-owner-principal");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Platform SQLite 从 v30 无损迁移到 v31 并转换旧 family_member / family_dm / family_group", async () => {
  const dir = makeTempDir("morphz-platform-v30-v31-");
  const dbPath = join(dir, "platform.sqlite");
  const tenantId = "tenant_v30_v31";
  const now = "2026-12-20T04:00:00.000Z";
  try {
    assert.equal(schemaHash(platformV30Sql), platformV30Hash);
    const db = new DatabaseSync(dbPath);
    db.exec("PRAGMA foreign_keys=ON;");
    db.exec(platformV30Sql);
    db.exec(
      "CREATE TABLE platform_schema_version (version BIGINT PRIMARY KEY CHECK(version > 0), schema_sha256 TEXT NOT NULL)",
    );
    db.prepare(
      "INSERT INTO platform_schema_version(version, schema_sha256) VALUES(30, ?)",
    ).run(platformV30Hash);
    db.prepare("INSERT INTO tenants(tenant_id, created_at) VALUES(?, ?)").run(
      tenantId,
      now,
    );
    db.prepare(
      "INSERT INTO navigation_heads(tenant_id, revision) VALUES(?, 0)",
    ).run(tenantId);
    db.prepare(
      `INSERT INTO projects(tenant_id, project_id, kind, owner_principal_id, title, context_mode, revision, created_at, updated_at)
       VALUES(?, 'proj_1', 'dialogue', 'shmem_1', '对话', 'shared', 1, ?, ?)`,
    ).run(tenantId, now, now);
    db.prepare(
      `INSERT INTO conversations(tenant_id, conversation_id, project_id, kind, title, revision, created_at, updated_at)
       VALUES(?, 'proj_1', 'proj_1', 'default', '对话', 1, ?, ?)`,
    ).run(tenantId, now, now);
    db.prepare(
      `INSERT INTO principal_identities(tenant_id, identity_id, platform_principal_id, runtime_principal_id, subject_kind, provider_kind, provider_account_id, external_subject_id, display_name, verified_by, created_at, updated_at)
       VALUES(?, 'id_legacy_1', 'shmem_1', 'morphz:shared:0123456789abcdef0123456789abcdef', 'family_member', 'feishu', 'bot_1', 'peer_1', '旧成员', 'claim_code', ?, ?)`,
    ).run(tenantId, now, now);
    db.prepare(
      `INSERT INTO channel_accounts(tenant_id, account_id, owner_principal_id, channel, external_account_id, display_name, credential_ref, owner_identity_id, owner_peer_id, account_role, status, conversation_id, revision, created_at, updated_at)
       VALUES(?, 'acc_1', ?, 'feishu', 'bot_1', '飞书助手', 'cred_1', 'id_legacy_1', 'peer_1', 'owner', 'online', 'proj_1', 1, ?, ?)`,
    ).run(tenantId, localAccess.principalId, now, now);
    db.prepare(
      `INSERT INTO channel_peer_bindings(tenant_id, binding_id, account_id, scope, peer_id, peer_name, identity_id, runtime_principal_id, conversation_id, project_id, state, created_at, updated_at)
       VALUES(?, 'bind_dm', 'acc_1', 'family_dm', 'peer_1', '旧成员', 'id_legacy_1', 'morphz:shared:0123456789abcdef0123456789abcdef', 'proj_1', 'proj_1', 'active', ?, ?)`,
    ).run(tenantId, now, now);
    db.prepare(
      `INSERT INTO channel_peer_bindings(tenant_id, binding_id, account_id, scope, peer_id, peer_name, identity_id, runtime_principal_id, conversation_id, project_id, state, created_at, updated_at)
       VALUES(?, 'bind_grp', 'acc_1', 'family_group', 'grp_1', '旧群', 'id_legacy_1', 'morphz:shared:0123456789abcdef0123456789abcdef', 'proj_1', 'proj_1', 'active', ?, ?)`,
    ).run(tenantId, now, now);
    db.close();

    const store = await PlatformStore.sqlite(dbPath, makeStoreOptions(tenantId));
    await store.close();

    const verify = new DatabaseSync(dbPath, { readOnly: true });
    const ver = verify
      .prepare("SELECT version, schema_sha256 FROM platform_schema_version")
      .get() as { version: number; schema_sha256: string };
    assert.equal(ver.version, 33);
    assert.equal(ver.schema_sha256, schemaHash(platformSchemaSql));

    const ident = verify
      .prepare("SELECT subject_kind FROM principal_identities WHERE identity_id = 'id_legacy_1'")
      .get() as { subject_kind: string };
    assert.equal(ident.subject_kind, "shared_member");

    const scopes = verify
      .prepare("SELECT binding_id, scope FROM channel_peer_bindings ORDER BY binding_id")
      .all() as Array<{ binding_id: string; scope: string }>;
    assert.deepEqual(
      scopes.map((r) => ({ binding_id: r.binding_id, scope: r.scope })),
      [
        { binding_id: "bind_dm", scope: "shared_dm" },
        { binding_id: "bind_grp", scope: "group" },
      ],
    );
    assert.deepEqual(verify.prepare("PRAGMA foreign_key_check").all(), []);
    verify.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("shared invitation claim verifies channel_accounts owner and uses atomic pending CAS before mutating bindings", async () => {
  const { claimSharedInvitationByCodeTx, revokeSharedInvitationTx } = await import(
    "../packages/platform/src/shared-agent-store.js"
  );
  const dir = makeTempDir("morphz-shared-claim-cas-");
  const dbPath = join(dir, "platform.sqlite");
  const tenantId = "tenant-cas";
  try {
    const baseOpts = makeStoreOptions(tenantId);
    const store = await PlatformStore.sqlite(dbPath, {
      ...baseOpts,
      async resolveActor(actor) {
        if (actor.credential === "owner-b") {
          return {
            tenantId,
            principalId: "owner-b-principal",
            actantId: "owner-b-actant",
            kind: "human" as const,
            runtimeInputId: null,
          };
        }
        return baseOpts.resolveActor();
      },
      async resolveActant(args) {
        if (args.tenantId === tenantId && args.actantId === "owner-b-actant") {
          return { principalId: "owner-b-principal", kind: "human" as const };
        }
        return baseOpts.resolveActant();
      },
    });
    try {
      await store.provisionTenant(tenantId);
      const ownerA = { credential: "owner" };
      const ownerB = { credential: "owner-b" };
      await store.ensurePersonalSpaces(ownerA);
      await store.ensurePersonalSpaces(ownerB);
      const botB = await store.ensureChannelAccount(ownerB, {
        channel: "feishu",
        externalAccountId: "fs_owner_b_bot",
        displayName: "Owner B Bot",
        credentialRef: "cred_b.json",
        runtimePrincipalId: "morphz:owner:bbbbbbbbbbbbbbbb",
        ownerPeerId: "fs_owner_b_peer",
      });
      const memberA = await store.createSharedMember(ownerA, {
        displayName: "A的家人",
        relationshipLabel: "家人",
        deriveRuntimePrincipalId: (id) =>
          deriveSharedPrincipalId("11111111-2222-3333-4444-555555555555", id),
      });
      const invA = await store.createSharedInvitation(ownerA, {
        memberId: memberA.memberId,
        channel: "any",
      });
      // Claim via Owner B's channel account must be rejected!
      const crossOwnerClaim = await store.claimSharedInvitationByCodeInternal({
        tenantId,
        accountId: botB.accountId,
        channel: "feishu",
        externalAccountId: botB.externalAccountId,
        peerId: "attacker_peer",
        peerName: "Attacker",
        claimCode: invA.claimCode,
      });
      assert.equal(crossOwnerClaim, null);
    } finally {
      await store.close();
    }

    // Atomic CAS guard: if UPDATE shared_invitations ... AND status='pending' returns 0,
    // upsertIdentity and channel_peer_bindings must NEVER run.
    let identityUpserts = 0;
    let bindingWrites = 0;
    const lostCasQuery = {
      async all<T>(sql: string) {
        if (sql.includes("FROM shared_invitations")) {
          return [
            {
              invitation_id: "shinv_1",
              owner_principal_id: "owner-a",
              member_id: "smem_1",
              channel: "feishu",
              account_id: "acc_1",
              expires_at: "2099-01-01T00:00:00.000Z",
            },
          ] as T[];
        }
        if (sql.includes("FROM channel_accounts")) {
          return [{ account_id: "acc_1" }] as T[];
        }
        if (sql.includes("FROM shared_members")) {
          return [
            {
              member_id: "smem_1",
              owner_principal_id: "owner-a",
              member_principal_id: "mp_1",
              member_actant_id: "ma_1",
              runtime_principal_id: "rp_1",
              dialogue_project_id: "dp_1",
              dialogue_conversation_id: "dc_1",
              display_name: "家人",
              relationship_label: "家人",
              persona_notes: null,
              status: "active",
              permissions_json: "{}",
              quota_json: null,
              revision: 1,
              created_at: "2026-12-19T00:00:00.000Z",
              updated_at: "2026-12-19T00:00:00.000Z",
              revoked_at: null,
            },
          ] as T[];
        }
        return [] as T[];
      },
      async exec() {},
      async change(sql: string) {
        if (sql.includes("channel_peer_bindings")) bindingWrites += 1;
        if (sql.includes("UPDATE shared_invitations") && sql.includes("status = 'pending'")) {
          return 0;
        }
        return 1;
      },
    };
    const lostResult = await claimSharedInvitationByCodeTx(lostCasQuery, {
      tenantId,
      accountId: "acc_1",
      channel: "feishu",
      externalAccountId: "ext_1",
      peerId: "peer_1",
      claimCode: "123456",
      now: "2026-12-20T00:00:00.000Z",
      upsertIdentity: async () => {
        identityUpserts += 1;
        return "id_1";
      },
    });
    assert.equal(lostResult, null);
    assert.equal(identityUpserts, 0);
    assert.equal(bindingWrites, 0);

    // revokeSharedInvitationTx losing CAS to concurrent claim returns refreshed 'claimed' status
    let selectCount = 0;
    const revokeLostCasQuery = {
      async all<T>() {
        selectCount += 1;
        return [
          {
            invitation_id: "shinv_1",
            member_id: "smem_1",
            channel: "feishu",
            account_id: "acc_1",
            code_hint: "••••56",
            status: selectCount === 1 ? "pending" : "claimed",
            expires_at: "2099-01-01T00:00:00.000Z",
            claimed_at: selectCount === 1 ? null : "2026-12-20T00:00:00.000Z",
            created_at: "2026-12-19T00:00:00.000Z",
            updated_at: "2026-12-20T00:00:00.000Z",
          },
        ] as T[];
      },
      async exec() {},
      async change() {
        return 0;
      },
    };
    const revoked = await revokeSharedInvitationTx(revokeLostCasQuery, {
      tenantId,
      ownerPrincipalId: "owner-a",
      invitationId: "shinv_1",
      now: "2026-12-20T00:00:01.000Z",
    });
    assert.equal(revoked.status, "claimed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("生产装配链路：domains.channels 真实贯通共享微信扫码 starting→SSE→qr_ready、catch-up、verify_code、解绑停机与越权隔离", async () => {
  const dir = makeTempDir("morphz-sharing-wx-live-");
  const socketPath = join(dir, "morphlink.sock");
  const token = "mock-ml-token-123456";
  let loginSeq = 1;
  const logins = new Map<string, Record<string, unknown>>();
  const sseClients = new Set<http.ServerResponse>();
  const startedAccounts: Array<{ channel: string; externalAccountId: string }> = [];
  const stoppedAccounts: Array<{ channel: string; externalAccountId: string }> = [];
  let getLoginCalls = 0;
  let verifyCodeCalls: Array<{ loginId: string; code: string }> = [];

  const pushSse = (eventName: string, payload: Record<string, unknown>) => {
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) res.write(frame);
  };

  const mockGateway = http.createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const method = req.method ?? "GET";
    const path = url.pathname;
    const readJson = async () => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      return chunks.length ? (JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>) : {};
    };

    if (method === "GET" && path === "/v1/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, version: "test", supported_channels: ["wechat"], active_accounts: 0 }));
      return;
    }
    if (method === "GET" && path === "/v1/channels") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ channels: [] }));
      return;
    }
    if (method === "GET" && path === "/v1/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.flushHeaders();
      sseClients.add(res);
      req.on("close", () => sseClients.delete(res));
      return;
    }
    if (method === "POST" && path === "/v1/logins") {
      const body = await readJson();
      const loginId = `login-wx-${loginSeq++}`;
      const snap: Record<string, unknown> = {
        login_id: loginId,
        channel: String(body.channel),
        mode: String(body.mode),
        status: "starting",
      };
      logins.set(loginId, snap);
      res.writeHead(202, { "Content-Type": "application/json" });
      res.end(JSON.stringify(snap));
      return;
    }
    const verifyMatch = /^\/v1\/logins\/([^/]+)\/verify-code$/.exec(path);
    if (method === "POST" && verifyMatch) {
      const loginId = decodeURIComponent(verifyMatch[1]!);
      const body = await readJson();
      const code = String(body.code ?? "");
      verifyCodeCalls.push({ loginId, code });
      const prev = logins.get(loginId);
      if (!prev) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      const confirmed = {
        ...prev,
        status: "confirmed",
        external_account_id: "wx_invitee_ext_1",
        display_name: "测试微信好友",
        owner_peer_id: "wx_invitee_peer_1",
        credential_file: "wechat/wx_invitee_ext_1.json",
      };
      logins.set(loginId, confirmed);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(confirmed));
      return;
    }
    const loginMatch = /^\/v1\/logins\/([^/]+)$/.exec(path);
    if (loginMatch) {
      const loginId = decodeURIComponent(loginMatch[1]!);
      const snap = logins.get(loginId);
      if (!snap) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      if (method === "DELETE") {
        const cancelled = { ...snap, status: "cancelled" };
        logins.set(loginId, cancelled);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(cancelled));
        return;
      }
      getLoginCalls += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(snap));
      return;
    }
    const accMatch = /^\/v1\/accounts\/([^/]+)\/([^/]+)\/(start|stop)$/.exec(path);
    if (method === "POST" && accMatch) {
      const channel = decodeURIComponent(accMatch[1]!);
      const externalAccountId = decodeURIComponent(accMatch[2]!);
      const op = accMatch[3]!;
      if (op === "start") {
        startedAccounts.push({ channel, externalAccountId });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ started: true }));
      } else {
        stoppedAccounts.push({ channel, externalAccountId });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ stopped: true }));
      }
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });

  await new Promise<void>((resolve) => mockGateway.listen(socketPath, resolve));
  const workspace = new WorkspaceStore(join(dir, "workspace.sqlite"));
  const domains = await openApplicationDomainsHost(dir, workspace, undefined, {
    channels: {
      externalEndpoint: { transport: "unix", socketPath, token },
    },
  });

  const noop = () => {};
  const stubRuntime = {
    usesTrustedGateway: false,
    isTeamWorkspace: false,
    principalId: (p: string) => p,
    inputEvidenceReader: () => ({ read: async () => null }),
    channelSessionId: (_projectId: string, conversationId: string) =>
      `sess_${conversationId.replace(/[^A-Za-z0-9_-]/g, "_")}`,
    observeChannelSession: async () => noop,
    bindMessageAttachments: noop,
    syncProjectContextModes: noop,
    setProjectContextMode: noop,
    bindSessionTitleResolver: noop,
    setSharedMemberResolver: noop,
    setCollaboratorResolver: noop,
    bindPlatformInputAuthority: noop,
    bindPlatformReadAuthority: noop,
    bindPlatformSessionCandidates: noop,
    bindPlatformAgentScope: noop,
    taskRunStatusReader: () => ({ inspect: async () => null }),
    subscribeChannelEvents: () => noop,
    observeSessionEvents: () => noop,
    subscribeEvents: () => noop,
    syncPrincipalPolicy: async () => {},
  } as unknown as RuntimeBridge;

  let bound: ReturnType<typeof domains.bindRuntime> | undefined;
  try {
    bound = domains.bindRuntime(stubRuntime);
    const app = new Application(workspace, {
      runtime: stubRuntime,
      channels: domains.channels,
      platformWork: domains.work,
      platformDocuments: domains.content,
      platformScripts: domains.content,
      platformReader: domains.reader,
      profiles: domains.profiles,
      workspaceChanges: domains.workspaceChanges,
      notifications: domains.notifications,
      cognitiveApps: domains.cognitiveApps,
    }).session(localAccess);

    const member = await app.sharingMembersCreate({
      displayName: "测试好友",
      relationshipLabel: "朋友",
    });

    // 1. Start shared invitee WeChat QR login -> MorphLink returns "starting" (no qrUrl yet).
    const started = await app.sharingChannelsWechatStart({
      memberId: member.memberId,
    });
    assert.equal(started.status, "starting");
    assert.equal(started.qrUrl, null);
    assert.equal(started.memberId, member.memberId);

    // Subscribe to channel login events and push async SSE login_update -> qr_ready.
    const receivedEvents: Array<{ type: string; status?: string }> = [];
    const disposeEvents = await app.observeChannelEvents(
      { kind: "channels", loginId: started.loginId },
      (ev) => {
        receivedEvents.push(
          ev.type === "login_update"
            ? { type: ev.type, status: ev.snapshot.status }
            : { type: ev.type },
        );
      },
      noop,
    );
    const qrPayload = "https://liteapp.weixin.qq.com/q/test-sharing-qr-1";
    const qrSnap = {
      login_id: started.loginId,
      channel: "wechat",
      mode: "qr",
      status: "qr_ready",
      qr_url: qrPayload,
      expires_in_secs: 300,
    };
    logins.set(started.loginId, qrSnap);
    pushSse("login_update", { type: "login_update", ...qrSnap });

    const deadline = Date.now() + 3000;
    while (
      !receivedEvents.some((e) => e.type === "login_update" && e.status === "qr_ready") &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    disposeEvents();
    assert.ok(
      receivedEvents.some((e) => e.type === "login_update" && e.status === "qr_ready"),
      "observeChannelEvents must deliver qr_ready login_update",
    );

    const gotQr = await app.sharingChannelsWechatGet({ loginId: started.loginId });
    assert.equal(gotQr.status, "qr_ready");
    assert.equal(gotQr.qrUrl, qrPayload);
    assert.ok(gotQr.qrSvgDataUrl?.startsWith("data:image/svg+xml;base64,"));

    // 2. Catch-up without SSE: update mock gateway directly to verify_code_required, then call Get.
    const verifySnap = {
      login_id: started.loginId,
      channel: "wechat",
      mode: "qr",
      status: "verify_code_required",
      retry: false,
    };
    logins.set(started.loginId, verifySnap);
    const callsBefore = getLoginCalls;
    const gotVerify = await app.sharingChannelsWechatGet({ loginId: started.loginId });
    assert.equal(gotVerify.status, "verify_code_required");
    assert.equal(gotVerify.retry, false);
    assert.ok(getLoginCalls > callsBefore, "getSharedInviteeWechatLogin must poll gateway on catch-up");

    // 3. Submit PIN via sharingChannelsWechatVerify -> confirmed + bound + startAccount.
    const verified = await app.sharingChannelsWechatVerify({
      loginId: started.loginId,
      code: "654321",
    });
    assert.equal(verified.status, "confirmed");
    assert.deepEqual(verifyCodeCalls, [{ loginId: started.loginId, code: "654321" }]);
    assert.deepEqual(startedAccounts, [
      { channel: "wechat", externalAccountId: "wx_invitee_ext_1" },
    ]);

    // 4. Negative isolation: sharing cancel/verify cannot touch an owner login session.
    const ownerLogin = await app.startChannelLogin({
      channel: "wechat",
      mode: "qr",
    });
    await assert.rejects(
      () => app.sharingChannelsWechatCancel({ loginId: ownerLogin.loginId }),
      (err: unknown) => err instanceof DomainError && err.code === "not_found",
    );
    await assert.rejects(
      () =>
        app.sharingChannelsWechatVerify({
          loginId: ownerLogin.loginId,
          code: "000000",
        }),
      (err: unknown) => err instanceof DomainError && err.code === "not_found",
    );

    // 5. Revoke member -> domains.channels.stopSharedAccounts stops the invitee account on MorphLink.
    await app.sharingMembersRevoke({ memberId: member.memberId });
    assert.deepEqual(stoppedAccounts, [
      { channel: "wechat", externalAccountId: "wx_invitee_ext_1" },
    ]);

    // 6. Seed invitation + quota usage for the revoked member, then permanently delete it.
    await app.sharingMembersDelete({ memberId: member.memberId });
    const afterDelete = await app.sharingMembersList({ limit: 50 });
    assert.equal(afterDelete.members.some((m) => m.memberId === member.memberId), false);
    // Duplicate delete returns not_found.
    await assert.rejects(
      () => app.sharingMembersDelete({ memberId: member.memberId }),
      (err: unknown) => err instanceof PlatformStorageError && err.code === "not_found",
    );

    // 7. Deleting an active member with a bound WeChat account stops MorphLink, revokes identity, and cleans DB rows cleanly.
    const member2 = await app.sharingMembersCreate({
      displayName: "测试好友二",
      relationshipLabel: "同事",
    });
    await app.sharingInvitationsCreate({
      memberId: member2.memberId,
      channel: "wechat",
    });
    const started2 = await app.sharingChannelsWechatStart({
      memberId: member2.memberId,
    });
    const verifySnap2 = {
      login_id: started2.loginId,
      channel: "wechat",
      mode: "qr",
      status: "verify_code_required",
      retry: false,
    };
    logins.set(started2.loginId, verifySnap2);
    await app.sharingChannelsWechatGet({ loginId: started2.loginId });
    await app.sharingChannelsWechatVerify({
      loginId: started2.loginId,
      code: "112233",
    });
    const stoppedBeforeDelete = stoppedAccounts.length;
    const checkDbBefore = new DatabaseSync(join(dir, "platform.sqlite"));
    let member2ProjectId = "";
    try {
      const row = checkDbBefore
        .prepare("SELECT dialogue_project_id FROM shared_members WHERE member_id = ?")
        .get(member2.memberId) as { dialogue_project_id: string };
      member2ProjectId = row.dialogue_project_id;
      checkDbBefore
        .prepare("INSERT INTO shared_quota_usage(tenant_id, member_id, period_key, message_count, input_tokens, output_tokens, updated_at) SELECT tenant_id, member_id, '2026-12-21', 3, 10, 20, updated_at FROM shared_members WHERE member_id = ?")
        .run(member2.memberId);
    } finally {
      checkDbBefore.close();
    }
    const deleted2 = await app.sharingMembersDelete({ memberId: member2.memberId });
    assert.deepEqual(deleted2, { deleted: true, memberId: member2.memberId });
    assert.equal(stoppedAccounts.length, stoppedBeforeDelete + 1);
    assert.deepEqual(stoppedAccounts[stoppedAccounts.length - 1], {
      channel: "wechat",
      externalAccountId: "wx_invitee_ext_1",
    });

    const checkDbAfter = new DatabaseSync(join(dir, "platform.sqlite"), { readOnly: true });
    try {
      assert.equal(
        (checkDbAfter.prepare("SELECT COUNT(*) AS c FROM shared_members WHERE member_id IN (?, ?)").get(member.memberId, member2.memberId) as { c: number }).c,
        0,
      );
      assert.equal(
        (checkDbAfter.prepare("SELECT COUNT(*) AS c FROM shared_invitations WHERE member_id = ?").get(member2.memberId) as { c: number }).c,
        0,
      );
      assert.equal(
        (checkDbAfter.prepare("SELECT COUNT(*) AS c FROM shared_quota_usage WHERE member_id = ?").get(member2.memberId) as { c: number }).c,
        0,
      );
      const proj = checkDbAfter
        .prepare("SELECT deleted_at FROM projects WHERE project_id = ?")
        .get(member2ProjectId) as { deleted_at: string | null };
      assert.ok(proj.deleted_at, "dialogue project must be soft-deleted");
      assert.equal(
        (checkDbAfter.prepare("SELECT COUNT(*) AS c FROM project_members WHERE project_id = ? AND principal_id LIKE 'shmem_%'").get(member2ProjectId) as { c: number }).c,
        0,
      );
      assert.deepEqual(checkDbAfter.prepare("PRAGMA foreign_key_check").all(), []);
    } finally {
      checkDbAfter.close();
    }
  } finally {
    if (bound) await domains.unbindRuntime(bound.authority);
    await domains.close();
    workspace.close();
    for (const res of sseClients) res.destroy();
    sseClients.clear();
    mockGateway.closeAllConnections?.();
    await new Promise<void>((resolve) => mockGateway.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});
