import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Pool } from "pg";
import {
  PlatformStore,
  PlatformStorageError,
  type PlatformActor,
  type PlatformAuthorityVerifier,
} from "../packages/platform/src/store.js";
import { platformSchemaSql } from "../packages/platform/src/schema.js";
import { schemaHash, type SqlQuery } from "../packages/storage/src/sql.js";
import { morphzAgentAccess } from "../packages/core/src/model.js";
import { platformV13Hash, platformV13Sql } from "./fixtures/platform-schema-history.js";

const alice: PlatformActor = { credential: "human:tenant-a:alice" };
const bob: PlatformActor = { credential: "human:tenant-a:bob" };

function makeVerifier(): PlatformAuthorityVerifier {
  return {
    async resolveActor({ credential }) {
      const match = /^(human|agent):([^:]+):(.+)$/.exec(credential);
      if (!match) return null;
      return {
        tenantId: match[2]!,
        principalId: match[3]!,
        actantId: `${match[3]!}-actant`,
        kind: match[1] as "human" | "agent",
        runtimeInputId: null,
      };
    },
    async resolveActant({ actantId }) {
      if (actantId === morphzAgentAccess.actantId) {
        return { principalId: morphzAgentAccess.principalId, kind: "agent" };
      }
      if (actantId.endsWith("-actant")) {
        return {
          principalId: actantId.slice(0, -"-actant".length),
          kind: "human",
        };
      }
      return null;
    },
    async resolveProjectAgent() {
      return {
        principalId: morphzAgentAccess.principalId,
        actantId: morphzAgentAccess.actantId,
      };
    },
    async verifyApplicationObject() {
      return false;
    },
  };
}

type PostgresPlanNode = {
  "Node Type": string;
  "Relation Name"?: string;
  "Index Name"?: string;
  Plans?: PostgresPlanNode[];
};

function collectPgPlanNodes(
  node: PostgresPlanNode,
  out: Array<{ nodeType: string; relation?: string; index?: string }> = [],
) {
  out.push({
    nodeType: node["Node Type"],
    relation: node["Relation Name"],
    index: node["Index Name"],
  });
  for (const child of node.Plans ?? []) {
    collectPgPlanNodes(child, out);
  }
  return out;
}

async function openIsolatedBackend(backend: "sqlite" | "postgres") {
  const dir = mkdtempSync(join(tmpdir(), "morphz-channel-plat-"));
  const schema = `morphz_test_ch_${randomUUID().replaceAll("-", "")}`;
  const pgUrl = process.env.MORPHZ_TEST_POSTGRES_URL;
  const pool =
    backend === "postgres" && pgUrl ? new Pool({ connectionString: pgUrl }) : null;
  if (pool) {
    await pool.query(`CREATE SCHEMA "${schema}"`);
  }
  const openStore = async () => {
    const store =
      backend === "postgres"
        ? await PlatformStore.postgres(
            { connectionString: pgUrl!, schema },
            makeVerifier(),
          )
        : await PlatformStore.sqlite(
            join(dir, "platform.sqlite"),
            makeVerifier(),
          );
    return store;
  };
  const close = async () => {
    if (pool) {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
      await pool.end().catch(() => {});
    }
    rmSync(dir, { recursive: true, force: true });
  };
  return { dir, schema, pool, openStore, close };
}

test("v13 迁移至当前版本保留既有个人空间并建立通道四表与 channels_revision", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-ch-v13-mig-"));
  const dbPath = join(dir, "platform.sqlite");
  try {
    assert.equal(schemaHash(platformV13Sql), platformV13Hash);
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(platformV13Sql);
      db.exec(
        "CREATE TABLE platform_schema_version (version BIGINT PRIMARY KEY CHECK(version > 0),schema_sha256 TEXT NOT NULL)",
      );
      db.prepare("INSERT INTO platform_schema_version VALUES(13,?)").run(
        platformV13Hash,
      );
      const now = "2026-10-01T00:00:00.000Z";
      db.prepare("INSERT INTO tenants VALUES('tenant-a',?)").run(now);
      db.prepare("INSERT INTO navigation_heads(tenant_id,revision) VALUES('tenant-a',2)").run();
    } finally {
      db.close();
    }

    const store = await PlatformStore.sqlite(dbPath, makeVerifier());
    try {
      const spaces = await store.ensurePersonalSpaces(alice);
      const nav = await store.conversationNavigation(alice);
      assert.equal(nav.revisions.channels, 0);
      assert.ok(spaces.dialogueId);
    } finally {
      await store.close();
    }

    const upgraded = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = upgraded
        .prepare("SELECT version,schema_sha256 FROM platform_schema_version")
        .get() as { version: number; schema_sha256: string };
      assert.equal(row.version, 33);
      assert.equal(row.schema_sha256, schemaHash(platformSchemaSql));
    } finally {
      upgraded.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const backend of ["sqlite", "postgres"] as const) {
  const skipPg = backend === "postgres" && !process.env.MORPHZ_TEST_POSTGRES_URL;

  test(
    `${backend}: 通道绑定、dialogue 隔离、6位认领码、CAS 与软删除生命周期`,
    { skip: skipPg },
    async () => {
      const fx = await openIsolatedBackend(backend);
      const store = await fx.openStore();
      try {
        await store.provisionTenant("tenant-a");
        const spaces = await store.ensurePersonalSpaces(alice);
        await store.ensurePersonalSpaces(bob);

        const navBefore = await store.conversationNavigation(alice);
        assert.equal(navBefore.revisions.channels, 0);

        await store.ensureOwnerBootstrapIdentity(alice, {
          runtimePrincipalId: "mw-alice",
          providerKind: "local",
          displayName: "Alice",
        });

        // 1. Auto-claimed channel (Feishu/WeChat style with ownerPeerId)
        const feishu = await store.ensureChannelAccount(alice, {
          channel: "feishu",
          externalAccountId: "cli_feishu_01",
          displayName: "飞书助手",
          credentialRef: "feishu/cli_feishu_01.json",
          runtimePrincipalId: "mw-alice",
          ownerPeerId: "ou_alice_1",
        });
        assert.equal(feishu.projectId, spaces.dialogueId);
        assert.notEqual(feishu.conversationId, spaces.dialogueId);
        assert.equal(feishu.ownerPeerId, "ou_alice_1");
        assert.equal(feishu.ownerClaimPending, false);
        assert.equal(feishu.revision, 1);

        // Re-running ensureChannelAccount on same external ID updates idempotently in place
        const feishuUpdated = await store.ensureChannelAccount(alice, {
          channel: "feishu",
          externalAccountId: "cli_feishu_01",
          displayName: "飞书主力",
          credentialRef: "feishu/cli_feishu_01.json",
          runtimePrincipalId: "mw-alice",
          ownerPeerId: "ou_alice_1",
        });
        assert.equal(feishuUpdated.accountId, feishu.accountId);
        assert.equal(feishuUpdated.conversationId, feishu.conversationId);
        assert.equal(feishuUpdated.revision, 2);
        // The gateway can only address a (channel, external account) pair.
        await assert.rejects(
          store.ensureChannelAccount(bob, {
            channel: "feishu",
            externalAccountId: "cli_feishu_01",
            displayName: "Bob",
            credentialRef: "feishu/cli_feishu_01.json",
            runtimePrincipalId: "mw-bob",
            ownerPeerId: "ou_bob",
          }),
          (err: unknown) =>
            err instanceof PlatformStorageError && err.code === "conflict",
        );

        // ensurePersonalSpaces stays completely healthy alongside named channel conversations!
        const spacesAfter = await store.ensurePersonalSpaces(alice);
        assert.deepEqual(spacesAfter, spaces);

        // Named channel conversations must stay sharedDefault=false / personalDefault=false
        const msgRoute = await store.authorizeMessageRoute(alice, {
          projectId: spaces.dialogueId,
          conversationId: feishu.conversationId,
          targetActantId: morphzAgentAccess.actantId,
        });
        assert.equal(msgRoute.sharedDefault, false);

        const readGrant = await store.authorizeConversationRead(alice, {
          projectId: spaces.dialogueId,
          conversationId: feishu.conversationId,
        });
        assert.equal(readGrant.personalDefault, false);
        assert.deepEqual(readGrant.projectIds, [spaces.dialogueId]);

        // Cross-user read & send must be rejected
        await assert.rejects(
          store.authorizeConversationRead(bob, {
            projectId: spaces.dialogueId,
            conversationId: feishu.conversationId,
          }),
          (err: unknown) =>
            err instanceof PlatformStorageError && err.code === "forbidden",
        );
        await assert.rejects(
          store.getChannelAccount(bob, { accountId: feishu.accountId }),
          (err: unknown) =>
            err instanceof PlatformStorageError && err.code === "forbidden",
        );

        // 2. Unclaimed channel with 6-digit claim code (Telegram style)
        const expiresFuture = "2099-01-01T00:00:00.000Z";
        const tg = await store.ensureChannelAccount(alice, {
          channel: "telegram",
          externalAccountId: "bot_tg_99",
          displayName: "TG Bot",
          credentialRef: "telegram/bot_tg_99.json",
          runtimePrincipalId: "mw-alice",
          claimCode: "482916",
          claimExpiresAt: expiresFuture,
        });
        assert.equal(tg.ownerPeerId, null);
        assert.equal(tg.ownerClaimPending, true);

        // Expired claim rejected
        const expiredTry = await store.claimChannelAccountOwner("tenant-a", {
          accountId: tg.accountId,
          peerId: "90001",
          runtimePrincipalId: "mw-alice",
          verifiedBy: "claim_code",
          claimCode: "482916",
          now: "2099-01-02T00:00:00.000Z",
        });
        assert.deepEqual(expiredTry, { claimed: false, reason: "expired" });

        // Wrong code rejected
        const wrongTry = await store.claimChannelAccountOwner("tenant-a", {
          accountId: tg.accountId,
          peerId: "90001",
          runtimePrincipalId: "mw-alice",
          verifiedBy: "claim_code",
          claimCode: "000000",
          now: "2026-10-02T00:00:00.000Z",
        });
        assert.deepEqual(wrongTry, { claimed: false, reason: "code_mismatch" });

        // Correct code succeeds atomically
        const claimed = await store.claimChannelAccountOwner("tenant-a", {
          accountId: tg.accountId,
          peerId: "90001",
          peerName: "Alice TG",
          runtimePrincipalId: "mw-alice",
          verifiedBy: "claim_code",
          claimCode: "482916",
          now: "2026-10-02T00:00:00.000Z",
        });
        assert.equal(claimed.claimed, true);
        if (claimed.claimed) {
          assert.equal(claimed.account.ownerPeerId, "90001");
          assert.equal(claimed.account.ownerClaimPending, false);
        }

        // Stranger claim rejected after owner locked
        const secondPeer = await store.claimChannelAccountOwner("tenant-a", {
          accountId: tg.accountId,
          peerId: "99999",
          runtimePrincipalId: "mw-alice",
          verifiedBy: "claim_code",
          claimCode: "482916",
        });
        assert.deepEqual(secondPeer, {
          claimed: false,
          reason: "already_claimed",
        });

        // 3. Settings CAS update + delete revokes identities and archives conversation
        const updated = await store.updateChannelAccountSettings(alice, {
          commandId: "cmd-upd-1",
          accountId: tg.accountId,
          expectedRevision: 2,
          autoReply: false,
          syncUiReplies: false,
          paused: true,
        });
        assert.equal(updated.autoReply, false);
        assert.equal(updated.syncUiReplies, false);
        assert.equal(updated.status, "paused");
        assert.equal(updated.revision, 3);

        // Stale CAS fails
        await assert.rejects(
          store.updateChannelAccountSettings(alice, {
            commandId: "cmd-upd-stale",
            accountId: tg.accountId,
            expectedRevision: 2,
            autoReply: true,
          }),
          (err: unknown) =>
            err instanceof PlatformStorageError && err.code === "conflict",
        );

        const deleted = await store.deleteChannelAccount(alice, {
          commandId: "cmd-del-1",
          accountId: tg.accountId,
          expectedRevision: 3,
        });
        assert.equal(deleted.deleted, true);
        assert.equal(
          await store.getChannelAccount(alice, { accountId: tg.accountId }),
          null,
        );

        const idPage = await store.listPrincipalIdentities(alice, { limit: 50 });
        assert.ok(
          !idPage.identities.some(
            (i) => i.providerKind === "telegram" && i.externalSubjectId === "90001",
          ),
          "软删通道账号必须同步吊销对应的通道主体身份映射",
        );

        const navAfter = await store.conversationNavigation(alice);
        assert.ok(navAfter.revisions.channels! > navBefore.revisions.channels!);
        const concurrent = await Promise.allSettled(
          [true, false].map((syncUiReplies) =>
            store.updateChannelAccountSettings(alice, {
              commandId: randomUUID(),
              accountId: feishu.accountId,
              expectedRevision: feishuUpdated.revision,
              syncUiReplies,
            }),
          ),
        );
        assert.equal(
          concurrent.filter((item) => item.status === "fulfilled").length,
          1,
        );
        assert.equal(
          concurrent.filter(
            (item) =>
              item.status === "rejected" &&
              item.reason instanceof PlatformStorageError &&
              item.reason.code === "conflict",
          ).length,
          1,
        );
      } finally {
        await store.close();
        await fx.close();
      }
    },
  );

  test(
    `${backend}: 入站/出站严格幂等去重、大历史键集分页与真实索引查询计划（EXPLAIN 无全表扫描与 TEMP B-TREE）`,
    { skip: skipPg },
    async () => {
      const fx = await openIsolatedBackend(backend);
      const store = await fx.openStore();
      try {
        await store.provisionTenant("tenant-a");
        await store.ensurePersonalSpaces(alice);

        const primary = await store.ensureChannelAccount(alice, {
          channel: "feishu",
          externalAccountId: "cli_primary",
          displayName: "主力飞书",
          credentialRef: "feishu/cli_primary.json",
          runtimePrincipalId: "mw-alice",
          ownerPeerId: "ou_primary",
          now: "2026-11-01T00:00:00.000Z",
        });

        // Inbound dedup
        const in1 = await store.recordInboundChannelDelivery("tenant-a", {
          accountId: primary.accountId,
          conversationId: primary.conversationId,
          peerId: "ou_primary",
          externalMessageId: "om_dup_1",
          now: "2026-11-01T00:01:00.000Z",
        });
        const inDup = await store.recordInboundChannelDelivery("tenant-a", {
          accountId: primary.accountId,
          conversationId: primary.conversationId,
          peerId: "ou_primary",
          externalMessageId: "om_dup_1",
          now: "2026-11-01T00:01:05.000Z",
        });
        assert.equal(in1.inserted, true);
        assert.equal(inDup.inserted, false);
        assert.equal(inDup.deliveryId, in1.deliveryId);

        // Whitespace-padded externalMessageId deduplicates against trimmed id; blank normalizes to null.
        const inTrim1 = await store.recordInboundChannelDelivery("tenant-a", {
          accountId: primary.accountId,
          conversationId: primary.conversationId,
          peerId: "ou_primary",
          externalMessageId: "  om_trim_1  ",
          now: "2026-11-01T00:01:06.000Z",
        });
        const inTrim2 = await store.recordInboundChannelDelivery("tenant-a", {
          accountId: primary.accountId,
          conversationId: primary.conversationId,
          peerId: "ou_primary",
          externalMessageId: "om_trim_1",
          now: "2026-11-01T00:01:07.000Z",
        });
        const inBlank1 = await store.recordInboundChannelDelivery("tenant-a", {
          accountId: primary.accountId,
          conversationId: primary.conversationId,
          peerId: "ou_primary",
          externalMessageId: "   ",
          now: "2026-11-01T00:01:08.000Z",
        });
        const inBlank2 = await store.recordInboundChannelDelivery("tenant-a", {
          accountId: primary.accountId,
          conversationId: primary.conversationId,
          peerId: "ou_primary",
          externalMessageId: "   ",
          now: "2026-11-01T00:01:09.000Z",
        });
        assert.equal(inTrim1.inserted, true);
        assert.equal(inTrim2.inserted, false);
        assert.equal(inTrim2.deliveryId, inTrim1.deliveryId);
        assert.equal(inBlank1.inserted, true);
        assert.equal(inBlank2.inserted, true);

        // Outbound sequence dedup
        const out1 = await store.beginOutboundChannelDelivery("tenant-a", {
          accountId: primary.accountId,
          runtimeSessionId: "mw-sess-1",
          runtimeInputId: "in-1",
          runtimeEventSeq: 12,
          origin: "im",
          peerId: "ou_primary",
          deliveryMode: "final_reply",
          replyToMessageId: "om_dup_1",
        });
        const outDup = await store.beginOutboundChannelDelivery("tenant-a", {
          accountId: primary.accountId,
          runtimeSessionId: "mw-sess-1",
          runtimeInputId: "in-1",
          runtimeEventSeq: 12,
          origin: "im",
          peerId: "ou_primary",
          deliveryMode: "final_reply",
          replyToMessageId: "om_dup_1",
        });
        assert.equal(out1.inserted, true);
        assert.equal(outDup.inserted, false);
        assert.equal(outDup.deliveryId, out1.deliveryId);
        const dispatch = () => store.claimChannelDispatchInternal(
          "tenant-a",out1.deliveryId,primary.accountId,0,
        );
        assert.equal((await Promise.all([dispatch(),dispatch()])).filter(Boolean).length,1);

        const settle = (state: "delivered" | "failed" | "pending") =>
          store.updateChannelDeliveryStateInternal(
            "tenant-a",
            out1.deliveryId,
            {
              state,
              incrementAttempt: state === "failed",
            },
          );
        assert.equal(
          await store.updateChannelDeliveryStateInternal(
            "tenant-a",
            out1.deliveryId,
            {
              state: "delivered",
              gateway: { channel: "feishu", externalAccountId: "other" },
            },
          ),
          null,
        );
        await settle("failed");
        assert.equal(await settle("failed"), null);
        const failed = (await store.findChannelDeliveryInternal(
          "tenant-a",
          out1.deliveryId,
        ))!;
        assert.equal(failed.attemptCount, 1);
        const claims = await Promise.all([
          store.claimChannelRetryInternal("tenant-a", failed),
          store.claimChannelRetryInternal("tenant-a", failed, {
            actor: alice,
            commandId: randomUUID(),
          }),
        ]);
        assert.equal(claims.filter(Boolean).length, 1);
        assert.equal(await store.updateChannelDeliveryStateInternal(
          "tenant-a", out1.deliveryId,
          { state:"failed", expectedAttempt:0, incrementAttempt:true },
        ),null,"late failure must not settle a retry");
        assert.equal((await settle("failed"))?.attemptCount, 2);
        const manual = { actor: alice, commandId: randomUUID() };
        const retryManual = async () =>
          store.claimChannelRetryInternal(
            "tenant-a",
            (await store.findChannelDeliveryInternal(
              "tenant-a",
              out1.deliveryId,
            ))!,
            manual,
          );
        assert.equal(await retryManual(), true);
        await settle("failed");
        assert.equal(await retryManual(), false);
        assert.equal((await settle("delivered"))?.state, "delivered");
        assert.equal(await settle("failed"), null);
        assert.equal(await settle("pending"), null);
        assert.equal(
          (await store.findChannelDeliveryInternal("tenant-a", out1.deliveryId))
            ?.state,
          "delivered",
        );
        assert.equal(
          await store.updateChannelDeliveryStateInternal(
            "tenant-a",
            in1.deliveryId,
            {
              state: "failed",
            },
          ),
          null,
        );

        // Seed multi-tenant noise (1024 rows) + tenant-a history for adversarial query plan verification
        const originalTx = Reflect.get(store, "transaction") as Function;
        await originalTx.call(store, async (q: SqlQuery) => {
          const noiseTs = "2026-09-01T00:00:00.000Z";
          const series = `WITH RECURSIVE s(i) AS (
            SELECT 1 UNION ALL SELECT i+1 FROM s WHERE i < 1024
          )`;
          await q.change(
            "INSERT INTO tenants(tenant_id,created_at) VALUES('tenant-noise',?)",
            [noiseTs],
          );
          await q.change(
            "INSERT INTO projects(tenant_id,project_id,kind,owner_principal_id,title,revision,created_at,updated_at) VALUES('tenant-noise','noise_proj','dialogue','noise-user','Noise Dialogue',1,?,?)",
            [noiseTs, noiseTs],
          );
          await q.change(
            `${series}
             INSERT INTO conversations(tenant_id,conversation_id,project_id,kind,title,revision,created_at,updated_at)
             SELECT 'tenant-noise','noise_conv_' || i,'noise_proj','named','Noise ' || i,1,?,? FROM s`,
            [noiseTs, noiseTs],
          );
          await q.change(
            `${series}
             INSERT INTO channel_accounts(tenant_id,account_id,owner_principal_id,channel,external_account_id,display_name,credential_ref,owner_peer_id,status,auto_reply,sync_ui_replies,allow_external_peers,allow_groups,conversation_id,revision,created_at,updated_at)
             SELECT 'tenant-noise','noise_acc_' || i,'noise-user','telegram','noise_bot_' || i,'Noise Bot ' || i,'tg/noise_' || i || '.json','noise_peer_' || i,CASE WHEN i % 2 = 0 THEN 'paused' ELSE 'online' END,1,1,0,0,'noise_conv_' || i,1,?,? FROM s`,
            [noiseTs, noiseTs],
          );
          await q.change(
            `${series}
             INSERT INTO principal_identities(tenant_id,identity_id,platform_principal_id,runtime_principal_id,subject_kind,provider_kind,provider_account_id,external_subject_id,verified_by,created_at,updated_at)
             SELECT 'tenant-noise','noise_id_' || i,'noise-user','mw-noise','owner','telegram','noise_bot_' || i,'noise_peer_' || i,'claim_code',?,? FROM s`,
            [noiseTs, noiseTs],
          );
          await q.change(
            `${series}
             INSERT INTO channel_deliveries(tenant_id,delivery_id,account_id,direction,external_message_id,runtime_session_id,runtime_input_id,runtime_event_seq,origin,state,peer_id,delivery_mode,attempt_count,created_at,updated_at)
             SELECT 'tenant-noise','noise_del_' || i,'noise_acc_1','outbound',NULL,'mw-noise-1','noise-in-' || i,i,'im','delivered','noise_peer_1','final_reply',1,?,? FROM s`,
            [noiseTs, noiseTs],
          );

          const projRows = await q.all<{ project_id: string }>(
            "SELECT project_id FROM projects WHERE tenant_id='tenant-a' AND owner_principal_id='alice' AND kind='dialogue'",
          );
          const projId = projRows[0]!.project_id;
          const baseMs = Date.parse("2026-10-01T00:00:00.000Z");
          for (let i = 0; i < 60; i++) {
            const ts = new Date(baseMs + i * 1000).toISOString();
            const convId = `seedconv_${String(i).padStart(4, "0")}`;
            const accId = `seedacc_${String(i).padStart(4, "0")}`;
            await q.change(
              "INSERT INTO conversations(tenant_id,conversation_id,project_id,kind,title,revision,created_at,updated_at) VALUES('tenant-a',?,?,'named',?,1,?,?)",
              [convId, projId, `Seed ${i}`, ts, ts],
            );
            await q.change(
              "INSERT INTO channel_accounts(tenant_id,account_id,owner_principal_id,channel,external_account_id,display_name,credential_ref,owner_peer_id,status,auto_reply,sync_ui_replies,allow_external_peers,allow_groups,conversation_id,revision,created_at,updated_at) VALUES('tenant-a',?,'alice','telegram',?,?,?,'peer',?,1,1,0,0,?,1,?,?)",
              [
                accId,
                `bot_${i}`,
                `Bot ${i}`,
                `tg/bot_${i}.json`,
                i % 5 === 0 ? "paused" : "online",
                convId,
                ts,
                ts,
              ],
            );
            await q.change(
              "INSERT INTO principal_identities(tenant_id,identity_id,platform_principal_id,runtime_principal_id,subject_kind,provider_kind,provider_account_id,external_subject_id,verified_by,created_at,updated_at) VALUES('tenant-a',?,'alice','mw-alice','owner','telegram',?,?,'claim_code',?,?)",
              [
                `seedid_${String(i).padStart(4, "0")}`,
                `bot_${i}`,
                `peer_${i}`,
                ts,
                ts,
              ],
            );
            await q.change(
              "INSERT INTO channel_deliveries(tenant_id,delivery_id,account_id,direction,external_message_id,runtime_session_id,runtime_input_id,runtime_event_seq,origin,state,peer_id,delivery_mode,attempt_count,created_at,updated_at) VALUES('tenant-a',?,?,'outbound',NULL,'mw-sess-1',?,?,?,'pending','ou_primary','final_reply',0,?,?)",
              [
                `seeddel_${String(i).padStart(4, "0")}`,
                primary.accountId,
                i % 2 === 0 ? "in-target" : `in-other-${i}`,
                1000 + i,
                i % 3 === 0 ? "im" : "morphz_ui",
                ts,
                ts,
              ],
            );
          }
          await q.change(
            `WITH RECURSIVE h(i) AS (
              SELECT 1 UNION ALL SELECT i+1 FROM h WHERE i < 500
            )
            INSERT INTO channel_deliveries(tenant_id,delivery_id,account_id,direction,external_message_id,runtime_session_id,runtime_input_id,runtime_event_seq,origin,state,peer_id,delivery_mode,attempt_count,created_at,updated_at)
            SELECT 'tenant-a','histdel_' || i,?,'outbound',NULL,'mw-sess-hist','in-hist-' || i,5000 + i,'im','delivered','ou_primary','final_reply',1,?,? FROM h`,
            [primary.accountId, noiseTs, noiseTs],
          );
          if (backend === "postgres") {
            await q.exec("ANALYZE channel_accounts");
            await q.exec("ANALYZE channel_deliveries");
            await q.exec("ANALYZE principal_identities");
            await q.exec("ANALYZE conversations");
          }
        });

        // Verify keyset pagination without overlap or gaps
        const accPage1 = await store.listChannelAccounts(alice, { limit: 25 });
        assert.equal(accPage1.accounts.length, 25);
        assert.equal(accPage1.hasMore, true);
        const accPage2 = await store.listChannelAccounts(alice, {
          limit: 25,
          after: accPage1.nextCursor!,
        });
        assert.equal(accPage2.accounts.length, 25);
        const accIds1 = new Set(accPage1.accounts.map((a) => a.accountId));
        for (const a of accPage2.accounts) {
          assert.ok(!accIds1.has(a.accountId), "通道列表页 2 不得与页 1 重复");
        }

        // Capture EXPLAIN QUERY PLAN / EXPLAIN ANALYZE on every production query
        const plans: Array<{ sql: string; detail: string; pgNodes?: ReturnType<typeof collectPgPlanNodes> }> = [];
        Reflect.set(store, "transaction", function (
          this: PlatformStore,
          work: (q: SqlQuery) => Promise<unknown>,
          mode?: "read" | "write",
        ) {
          return originalTx.call(
            this,
            (q: SqlQuery) =>
              work({
                ...q,
                async all<T extends Record<string, unknown>>(
                  sql: string,
                  values?: Parameters<SqlQuery["all"]>[1],
                ) {
                  if (
                    /channel_accounts|channel_deliveries|principal_identities/.test(sql) &&
                    /^\s*SELECT\b/i.test(sql) &&
                    !/EXPLAIN/i.test(sql)
                  ) {
                    if (backend === "sqlite") {
                      const planRows = await q.all<{ detail: string }>(
                        `EXPLAIN QUERY PLAN ${sql}`,
                        values,
                      );
                      plans.push({
                        sql,
                        detail: planRows.map((r) => r.detail).join(" | "),
                      });
                    } else {
                      const planRows = await q.all<{
                        "QUERY PLAN": { Plan: PostgresPlanNode }[];
                      }>(`EXPLAIN (ANALYZE,COSTS OFF,FORMAT JSON) ${sql}`, values);
                      const nodes = collectPgPlanNodes(
                        planRows[0]!["QUERY PLAN"][0]!.Plan,
                      );
                      plans.push({
                        sql,
                        detail: JSON.stringify(nodes),
                        pgNodes: nodes,
                      });
                    }
                  }
                  return q.all<T>(sql, values);
                },
              }),
            mode,
          );
        });

        try {
          await store.listChannelAccounts(alice, {
            limit: 20,
            after: accPage1.nextCursor!,
          });
          await store.listChannelDeliveries(alice, {
            accountId: primary.accountId,
            limit: 20,
          });
          await store.listChannelDeliveries(alice, {
            accountId: primary.accountId,
            runtimeInputId: "in-target",
            limit: 20,
          });
          await store.listPrincipalIdentities(alice, { limit: 20 });
          await store.hasActiveChannelAccounts("tenant-a");
          await store.listRunnableChannelAccounts("tenant-a", { limit: 50 });
          await store.findActiveChannelAccountByExternal(
            "tenant-a",
            "feishu",
            "cli_primary",
          );
          await store.findActiveChannelAccountByConversationInternal(
            "tenant-a",
            primary.conversationId,
          );
          await store.getChannelAccountInternal("tenant-a", primary.accountId);
          await store.findInboundDeliveryByInputInternal(
            "tenant-a",
            primary.accountId,
            "in-1",
          );
          await store.getLatestOutboundSequenceInternal(
            "tenant-a",
            primary.accountId,
            "mw-sess-1",
          );
          const pendingPage = await store.listPendingChannelDeliveries(
            "tenant-a",
            { limit: 50 },
          );
          assert.ok(pendingPage.nextCursor);
          const next = await store.listPendingChannelDeliveries("tenant-a", {
            limit: 50,
            after: pendingPage.nextCursor,
            through: "2099-01-01T00:00:00.000Z",
          });
          const prior = new Set(
            pendingPage.deliveries.map((d) => d.deliveryId),
          );
          assert.ok(next.deliveries.length > 0);
          assert.ok(next.deliveries.every((d) => !prior.has(d.deliveryId)));
          const synced = await store.syncOwnerRuntimePrincipalInternal(
            "tenant-a",
            "alice",
            "morphz:owner:0123456789abcdef",
          );
          assert.ok(synced.identitiesUpdated >= 1);
          // Second pass verifies steady state updates 0 rows.
          const steady = await store.syncOwnerRuntimePrincipalInternal(
            "tenant-a",
            "alice",
            "morphz:owner:0123456789abcdef",
          );
          assert.equal(steady.identitiesUpdated, 0);
          assert.equal(steady.bindingsUpdated, 0);
          await store.workspaceChangeVersion(alice, { cachedAgentId: null });
        } finally {
          Reflect.set(store, "transaction", originalTx);
        }

        assert.ok(plans.length >= 12, `预期至少记录 12 条查询计划，实际 ${plans.length}`);
        for (const p of plans) {
          if (backend === "sqlite") {
            assert.ok(
              !/\bSCAN (?!CONSTANT ROW|\(subquery)\b/.test(p.detail),
              `SQLite 发现全表扫描:\nSQL: ${p.sql}\nPLAN: ${p.detail}`,
            );
            assert.ok(
              !/TEMP B-TREE/.test(p.detail),
              `SQLite 发现 TEMP B-TREE 排序:\nSQL: ${p.sql}\nPLAN: ${p.detail}`,
            );
          } else {
            const seqScans = (p.pgNodes ?? []).filter(
              (n) =>
                n.nodeType === "Seq Scan" &&
                n.relation &&
                /channel_accounts|channel_deliveries|principal_identities/.test(
                  n.relation,
                ),
            );
            assert.equal(
              seqScans.length,
              0,
              `PostgreSQL 发现 Seq Scan:\nSQL: ${p.sql}\nPLAN: ${p.detail}`,
            );
          }
        }
      } finally {
        await store.close();
        await fx.close();
      }
    },
  );
}
