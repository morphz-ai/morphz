import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const require = createRequire(import.meta.url);
const { CloudSessionManager } = require("../apps/desktop/cloud-session.cjs");
const {
  LocalAgentUploadManager,
  preflightLocalAgentData,
  resolveLocalAgentPaths,
  stageAndPackLocalAgentBundle,
  stripLocalPathsFromMorphzToml,
  uploadMultipartBundle,
} = require("../apps/desktop/local-agent-uploader.cjs");

function createFakeSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (text: string) =>
      Buffer.from("enc:" + Buffer.from(text, "utf8").toString("base64"), "utf8"),
    decryptString: (buf: Buffer) => {
      const raw = buf.toString("utf8");
      assert.ok(raw.startsWith("enc:"));
      return Buffer.from(raw.slice(4), "base64").toString("utf8");
    },
  };
}

function createLocalAgentFixture(root: string) {
  const dataDir = join(root, "MorphzWork-development");
  const runtimeDir = join(dataDir, "runtime");
  const centerDir = join(dataDir, "center");
  mkdirSync(runtimeDir, { recursive: true });
  mkdirSync(centerDir, { recursive: true });

  writeFileSync(
    join(centerDir, "runtime.json"),
    JSON.stringify({
      namespace: "EB708435-905F-41DE-AD82-8AAF9D785C46",
      identityMode: "trusted_gateway",
    }),
  );
  writeFileSync(
    join(centerDir, "application-instances.json"),
    JSON.stringify({ version: 1, phase: "ready", tenantId: "local", objects: {} }),
  );
  writeFileSync(
    join(runtimeDir, "morphz.toml"),
    [
      "[background_task]",
      'artifact_dir = "/Users/tester/Library/Application Support/MorphzWork-development/runtime/artifacts"',
      "",
      "[orchestrator]",
      'response_annotations = "on"',
      "",
      "[permissions]",
      'workspace_root = "/Users/tester/workspace"',
      "",
    ].join("\n"),
  );
  writeFileSync(join(runtimeDir, "models.toml"), 'default_provider = "openai"\n');
  writeFileSync(join(runtimeDir, "managed-secrets.json"), JSON.stringify({ openai: { key: "k" } }));

  // Blacklisted items that must NEVER enter bundle
  writeFileSync(join(runtimeDir, "morphz.key"), "secret-master-key");
  writeFileSync(join(centerDir, "host-tools-desktop.json"), JSON.stringify({ port: 9999 }));
  mkdirSync(join(runtimeDir, "backups"), { recursive: true });
  writeFileSync(join(runtimeDir, "backups", "old.bin"), "backup-bytes");
  mkdirSync(join(runtimeDir, "workspace"), { recursive: true });
  writeFileSync(join(runtimeDir, "workspace", "scratch.txt"), "workspace-scratch");

  // Artifact & channel subdirs
  mkdirSync(join(centerDir, "message-attachments", "a1"), { recursive: true });
  writeFileSync(join(centerDir, "message-attachments", "a1", "photo.png"), Buffer.alloc(16 * 1024, 0xab));
  mkdirSync(join(centerDir, "reader-originals"), { recursive: true });
  writeFileSync(join(centerDir, "reader-originals", "doc.pdf"), Buffer.from("%PDF-1.4\n"));
  mkdirSync(join(centerDir, "morphlink", "wechat"), { recursive: true });
  writeFileSync(join(centerDir, "morphlink", "wechat", "session.json"), JSON.stringify({ bot: "ok" }));

  // Create runtime.sqlite in WAL mode with real writer-guard trigger
  const rtDb = new DatabaseSync(join(runtimeDir, "runtime.sqlite"));
  rtDb.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE schema_migrations (version TEXT PRIMARY KEY);
    INSERT INTO schema_migrations (version) VALUES ('20261207_02_contextdb_canonical_tables');
    CREATE TABLE morphz_session_io_guard (singleton INTEGER PRIMARY KEY CHECK(singleton=1), min_writer_version INTEGER NOT NULL, manifest TEXT NOT NULL);
    INSERT INTO morphz_session_io_guard VALUES (1, 2, '["execution_nodes","execution_targets"]');
    CREATE TABLE execution_nodes (id TEXT PRIMARY KEY, status TEXT NOT NULL);
    CREATE TRIGGER guard_execution_nodes BEFORE UPDATE ON execution_nodes
    BEGIN
      SELECT CASE WHEN morphz_session_io_writer_version() < 2 THEN RAISE(ABORT, 'stale writer') END;
    END;
    CREATE TABLE execution_targets (id TEXT PRIMARY KEY, kind TEXT NOT NULL, status TEXT NOT NULL);
    INSERT INTO execution_targets VALUES
      ('target-default', 'in_process_local', 'online'),
      ('target-ssh', 'managed_ssh', 'online'),
      ('target-edge', 'edge_node', 'online');
  `);
  rtDb.function("morphz_session_io_writer_version", () => 2);
  rtDb.exec(`
    INSERT INTO execution_nodes VALUES ('node-1', 'online'), ('node-2', 'offline');
  `);
  rtDb.close();

  // Create platform.sqlite in WAL mode + extra db
  const pfDb = new DatabaseSync(join(centerDir, "platform.sqlite"));
  pfDb.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA user_version = 9;
    CREATE TABLE principal_identities (
      identity_id TEXT PRIMARY KEY,
      subject_kind TEXT NOT NULL,
      provider_kind TEXT NOT NULL,
      runtime_principal_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      revoked_at TEXT
    );
    INSERT INTO principal_identities VALUES
      ('id-owner', 'owner', 'local', 'morphz:owner:7e23385b347b7e40', '2026-01-01T00:00:00Z', NULL);
    CREATE TABLE channel_accounts (
      tenant_id TEXT NOT NULL,
      account_id TEXT NOT NULL,
      channel TEXT NOT NULL,
      status TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      revision INTEGER NOT NULL,
      deleted_at TEXT,
      PRIMARY KEY (tenant_id, account_id)
    );
    INSERT INTO channel_accounts VALUES
      ('t1', 'ch-1', 'wechat', 'online', '2026-01-01T00:00:00Z', 1, NULL),
      ('t1', 'ch-2', 'telegram', 'connecting', '2026-01-01T00:00:00Z', 3, NULL);
  `);
  pfDb.close();

  const wsDb = new DatabaseSync(join(centerDir, "workspace.sqlite"));
  wsDb.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE items (id TEXT PRIMARY KEY);
    INSERT INTO items VALUES ('w1');
    CREATE TABLE runtime_state (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL);
    INSERT INTO runtime_state VALUES (1, '{"identityMode":"trusted_gateway","endpoint":"http://127.0.0.1:18089","connected":true}');
    CREATE TABLE runtime_sessions (key TEXT PRIMARY KEY, body TEXT NOT NULL);
    INSERT INTO runtime_sessions VALUES ('s1', '{"id":"s1","runtimePrincipalId":"morphz:service:7e23385b347b7e40"}');
  `);
  wsDb.close();

  return { dataDir, runtimeDir, centerDir };
}

function listFilesRecursive(dir: string, prefix = ""): string[] {
  const entries = readdirSync(dir, { withFileTypes: true });
  const out: string[] = [];
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...listFilesRecursive(join(dir, entry.name), rel));
    } else {
      out.push(rel);
    }
  }
  return out.sort();
}

test("stripLocalPathsFromMorphzToml 仅剔除本机路径键与空节并保留跨环境配置", () => {
  const stripped = stripLocalPathsFromMorphzToml(
    [
      "[background_task]",
      'artifact_dir = "/Users/foo/artifacts"',
      "",
      "[orchestrator]",
      'response_annotations = "on"',
      "max_steps = 20",
      "",
      "[permissions]",
      'workspace_root = "/Users/foo/ws"',
      'custom_win = "C:\\\\Users\\\\foo"',
    ].join("\n"),
  );
  assert.ok(!stripped.includes("[background_task]"));
  assert.ok(!stripped.includes("artifact_dir"));
  assert.ok(!stripped.includes("[permissions]"));
  assert.ok(!stripped.includes("workspace_root"));
  assert.ok(!stripped.includes("/Users/foo"));
  assert.ok(stripped.includes("[orchestrator]"));
  assert.ok(stripped.includes('response_annotations = "on"'));
  assert.ok(stripped.includes("max_steps = 20"));
});

test("preflightLocalAgentData 只读汇总大小、Schema 与渠道且不修改源文件", () => {
  const root = mkdtempSync(join(tmpdir(), "morphz-preflight-"));
  try {
    const { dataDir, runtimeDir, centerDir } = createLocalAgentFixture(root);
    const rtMtimeBefore = statSync(join(runtimeDir, "runtime.sqlite")).mtimeMs;
    const pfMtimeBefore = statSync(join(centerDir, "platform.sqlite")).mtimeMs;

    const report = preflightLocalAgentData(dataDir);
    assert.equal(report.available, true);
    assert.deepEqual(resolveLocalAgentPaths(join(dataDir, "desktop")), {
      rootDir: dataDir,
      centerDir,
      runtimeDir,
    });
    assert.equal(report.unavailableReason, null);
    assert.equal(report.hasModelConfig, true);
    assert.equal(report.hasChannels, true);
    assert.equal(report.activeChannelCount, 2);
    assert.deepEqual([...report.activeChannels].sort(), ["telegram", "wechat"]);
    assert.equal(report.schemaInfo.namespace, "eb708435-905f-41de-ad82-8aaf9d785c46");
    assert.equal(report.schemaInfo.ownerPrincipalId, "morphz:owner:7e23385b347b7e40");
    assert.equal(report.schemaInfo.runtimeMaxMigration, "20261207_02_contextdb_canonical_tables");
    assert.equal(report.schemaInfo.platformSchemaVersion, 9);
    assert.ok(report.breakdown.conversationsAndMemoryBytes > 0);
    assert.ok(report.breakdown.documentsAndWorkspaceBytes > 0);
    assert.ok(report.breakdown.attachmentsBytes >= 16 * 1024);
    assert.ok(report.breakdown.modelConfigBytes > 0);
    assert.ok(report.breakdown.channelsBytes > 0);
    assert.equal(statSync(join(runtimeDir, "runtime.sqlite")).mtimeMs, rtMtimeBefore);
    assert.equal(statSync(join(centerDir, "platform.sqlite")).mtimeMs, pfMtimeBefore);

    const missing = preflightLocalAgentData(join(root, "does-not-exist"));
    assert.equal(missing.available, false);
    assert.ok(missing.unavailableReason);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("stageAndPackLocalAgentBundle 清洗副本且源库/黑名单零污染并支持模型/渠道可选项", async () => {
  const root = mkdtempSync(join(tmpdir(), "morphz-pack-"));
  try {
    const { dataDir, runtimeDir, centerDir } = createLocalAgentFixture(root);

    const packedDefault = await stageAndPackLocalAgentBundle({
      dataDir,
      includeModelConfig: true,
      includeChannels: false,
    });
    try {
      const extractDir = join(root, "extract-default");
      mkdirSync(extractDir, { recursive: true });
      execFileSync("tar", ["-xzf", packedDefault.bundlePath, "-C", extractDir]);

      const relFiles = listFilesRecursive(extractDir);
      assert.ok(!relFiles.some((f) => f.split("/").some((seg) => seg.startsWith("._"))));
      assert.ok(!relFiles.some((f) => f.includes("backups/")));
      assert.ok(!relFiles.some((f) => f.includes("workspace/")));
      assert.ok(!relFiles.some((f) => f.endsWith("morphz.key")));
      assert.ok(!relFiles.some((f) => f.endsWith("host-tools-desktop.json")));
      assert.ok(!relFiles.some((f) => f.includes("morphlink/")));
      assert.ok(relFiles.includes("import-meta.json"));
      assert.ok(relFiles.includes("runtime/runtime.sqlite"));
      assert.ok(relFiles.includes("runtime/models.toml"));
      assert.ok(relFiles.includes("runtime/managed-secrets.json"));
      assert.ok(relFiles.includes("runtime/morphz.toml"));
      assert.ok(relFiles.includes("app/platform.sqlite"));
      assert.ok(relFiles.includes("app/workspace.sqlite"));
      assert.ok(relFiles.includes("app/message-attachments/a1/photo.png"));
      assert.ok(relFiles.includes("app/reader-originals/doc.pdf"));

      const stagedRt = new DatabaseSync(join(extractDir, "runtime/runtime.sqlite"), { readOnly: true });
      const nodeStatuses = stagedRt.prepare("SELECT status FROM execution_nodes ORDER BY id").all();
      assert.deepEqual(
        nodeStatuses.map((r: any) => r.status),
        ["revoked", "revoked"],
      );
      const targetRows = stagedRt.prepare("SELECT id, status FROM execution_targets ORDER BY id").all();
      assert.deepEqual(
        targetRows.map((r: any) => `${r.id}:${r.status}`),
        ["target-default:offline", "target-edge:online", "target-ssh:offline"],
      );
      stagedRt.close();

      const stagedPf = new DatabaseSync(join(extractDir, "app/platform.sqlite"), { readOnly: true });
      const chRows = stagedPf.prepare("SELECT account_id, status, revision FROM channel_accounts ORDER BY account_id").all();
      assert.deepEqual(
        chRows.map((r: any) => `${r.account_id}:${r.status}:${r.revision}`),
        ["ch-1:paused:2", "ch-2:paused:4"],
      );
      stagedPf.close();

      const toml = readFileSync(join(extractDir, "runtime/morphz.toml"), "utf8");
      assert.ok(!toml.includes("/Users/tester"));
      assert.ok(toml.includes('response_annotations = "on"'));

      const meta = JSON.parse(readFileSync(join(extractDir, "import-meta.json"), "utf8"));
      assert.equal(meta.namespace, "eb708435-905f-41de-ad82-8aaf9d785c46");
      assert.equal(meta.ownerPrincipalId, "morphz:owner:7e23385b347b7e40");
      assert.equal(meta.includeChannels, false);
      assert.equal(meta.includeModelConfig, true);

      const stagedWs = new DatabaseSync(join(extractDir, "app/workspace.sqlite"), { readOnly: true });
      const wsState = JSON.parse(
        (stagedWs.prepare("SELECT body FROM runtime_state WHERE id = 1").get() as any).body,
      );
      assert.equal(wsState.endpoint, "http://127.0.0.1:18804");
      assert.equal(wsState.identityMode, undefined);
      const wsSess = JSON.parse(
        (stagedWs.prepare("SELECT body FROM runtime_sessions WHERE key = 's1'").get() as any).body,
      );
      assert.equal(wsSess.runtimePrincipalId, "morphz:owner:7e23385b347b7e40");
      stagedWs.close();
    } finally {
      await packedDefault.cleanup();
      assert.equal(existsSync(packedDefault.workDir), false);
    }

    // Verify source databases were NEVER altered
    const srcRt = new DatabaseSync(join(runtimeDir, "runtime.sqlite"), { readOnly: true });
    assert.equal(
      (srcRt.prepare("SELECT status FROM execution_nodes WHERE id = 'node-1'").get() as any).status,
      "online",
    );
    srcRt.close();
    const srcWs = new DatabaseSync(join(centerDir, "workspace.sqlite"), { readOnly: true });
    const srcWsState = JSON.parse(
      (srcWs.prepare("SELECT body FROM runtime_state WHERE id = 1").get() as any).body,
    );
    assert.equal(srcWsState.endpoint, "http://127.0.0.1:18089");
    assert.equal(srcWsState.identityMode, "trusted_gateway");
    srcWs.close();
    const srcPf = new DatabaseSync(join(centerDir, "platform.sqlite"), { readOnly: true });
    assert.equal(
      (srcPf.prepare("SELECT status FROM channel_accounts WHERE account_id = 'ch-1'").get() as any).status,
      "online",
    );
    srcPf.close();

    // Verify includeModelConfig=false & includeChannels=true
    const packedChannels = await stageAndPackLocalAgentBundle({
      dataDir,
      includeModelConfig: false,
      includeChannels: true,
    });
    try {
      const extractDir = join(root, "extract-channels");
      mkdirSync(extractDir, { recursive: true });
      execFileSync("tar", ["-xzf", packedChannels.bundlePath, "-C", extractDir]);
      const relFiles = listFilesRecursive(extractDir);
      assert.ok(!relFiles.includes("runtime/models.toml"));
      assert.ok(!relFiles.includes("runtime/managed-secrets.json"));
      assert.ok(relFiles.includes("app/morphlink/wechat/session.json"));

      const stagedPf = new DatabaseSync(join(extractDir, "app/platform.sqlite"), { readOnly: true });
      const chRows = stagedPf.prepare("SELECT account_id, status FROM channel_accounts ORDER BY account_id").all();
      assert.deepEqual(
        chRows.map((r: any) => `${r.account_id}:${r.status}`),
        ["ch-1:online", "ch-2:connecting"],
      );
      stagedPf.close();
    } finally {
      await packedChannels.cleanup();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("uploadMultipartBundle 与 LocalAgentUploadManager 支持分片重试、SHA256 校验与进度轮询", async () => {
  const root = mkdtempSync(join(tmpdir(), "morphz-upload-"));
  const receivedParts = new Map<number, Buffer>();
  let part2Attempts = 0;
  let commitPayload: any = null;
  let pollHits = 0;
  let abortedImportId: string | null = null;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const rawBody = Buffer.concat(chunks);

    if (req.method === "PUT" && url.pathname.startsWith("/parts/")) {
      const partNumber = Number(url.pathname.slice("/parts/".length));
      if (partNumber === 2 && part2Attempts === 0) {
        part2Attempts += 1;
        res.statusCode = 500;
        res.end("transient oss error");
        return;
      }
      receivedParts.set(partNumber, rawBody);
      res.statusCode = 200;
      res.setHeader("etag", `"etag-${partNumber}"`);
      res.end();
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/cloud/agents/import/prepare") {
      const prep = JSON.parse(rawBody.toString("utf8"));
      const partSizeBytes = 64 * 1024;
      const partCount = Math.max(1, Math.ceil(prep.expectedBundleSizeBytes / partSizeBytes));
      const presignedParts = Array.from({ length: partCount }, (_, idx) => ({
        partNumber: idx + 1,
        url: `${baseUrl}/parts/${idx + 1}`,
      }));
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          importId: "imp_test_1",
          agentId: "ag_imported_1",
          partSizeBytes,
          presignedParts,
        }),
      );
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/cloud/agents/import/imp_test_1/commit") {
      commitPayload = JSON.parse(rawBody.toString("utf8"));
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/cloud/agents/import/imp_test_1") {
      pollHits += 1;
      res.setHeader("content-type", "application/json");
      if (pollHits === 1) {
        res.end(JSON.stringify({ stage: "restoring", progressPct: 50 }));
        return;
      }
      res.end(
        JSON.stringify({
          stage: "ready",
          progressPct: 100,
          agent: { agentId: "ag_imported_1", title: "测试迁移" },
          rolledBack: false,
        }),
      );
      return;
    }

    if (req.method === "POST" && url.pathname.endsWith("/abort")) {
      abortedImportId = url.pathname.split("/").slice(-2, -1)[0] ?? null;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    res.statusCode = 404;
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as any;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Direct uploadMultipartBundle retry + multi-part test (150 KiB across 3 parts)
    const bigBuf = Buffer.alloc(150 * 1024, 0x5a);
    const bigFile = join(root, "big.tar.gz");
    writeFileSync(bigFile, bigBuf);
    const uploaded = await uploadMultipartBundle({
      bundlePath: bigFile,
      bundleSizeBytes: bigBuf.length,
      partSizeBytes: 64 * 1024,
      presignedParts: [
        { partNumber: 1, url: `${baseUrl}/parts/1` },
        { partNumber: 2, url: `${baseUrl}/parts/2` },
        { partNumber: 3, url: `${baseUrl}/parts/3` },
      ],
      fetchImpl: fetch,
      concurrency: 2,
    });
    assert.equal(uploaded.length, 3);
    assert.equal(part2Attempts, 1);
    const reassembled = Buffer.concat([
      receivedParts.get(1)!,
      receivedParts.get(2)!,
      receivedParts.get(3)!,
    ]);
    assert.equal(
      createHash("sha256").update(reassembled).digest("hex"),
      createHash("sha256").update(bigBuf).digest("hex"),
    );

    // 2. Full LocalAgentUploadManager end-to-end orchestration
    receivedParts.clear();
    const { dataDir } = createLocalAgentFixture(root);
    const cloudSession = new CloudSessionManager({
      userDataDir: join(root, "userData"),
      safeStorage: createFakeSafeStorage(),
      workspaceOrigin: baseUrl,
      fetch,
    });
    cloudSession._upsertLoggedInAccount({
      token: "tok-upload",
      expiresAt: "2028-01-01T00:00:00Z",
      account: {
        githubLogin: "tester",
        githubId: 418483,
        inviteRequired: false,
        workspaceAgentId: "u-418483",
      },
    });
    cloudSession.persisted.activeAccountId = "u-418483";

    const uploader = new LocalAgentUploadManager({
      dataDir,
      cloudSession,
      fetchImpl: fetch,
      directFetch: fetch,
      pollIntervalMs: 10,
    });
    const stages: string[] = [];
    const off = uploader.subscribe((s: any) => stages.push(s.stage));
    const finalState = await uploader.startUpload({
      mode: "create",
      title: "测试迁移",
      includeModelConfig: true,
      includeChannels: false,
    });
    off();
    assert.equal(finalState.stage, "ready");
    assert.equal(finalState.uploading, false);
    assert.equal(finalState.progressPct, 100);
    assert.equal(finalState.agent.agentId, "ag_imported_1");
    assert.ok(stages.includes("snapshotting"));
    assert.ok(stages.includes("compressing"));
    assert.ok(stages.includes("uploading_parts"));
    assert.ok(stages.includes("restoring"));
    assert.ok(commitPayload.bundleSha256);
    assert.equal(commitPayload.parts.length >= 1, true);
    assert.equal(abortedImportId, null);
  } finally {
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
});
