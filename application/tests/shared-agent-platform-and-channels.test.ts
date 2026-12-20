import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { localAccess, morphzAgentAccess } from "../packages/core/src/model.js";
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
      assert.equal(ver.version, 31);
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
    assert.equal(ver.version, 31);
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
