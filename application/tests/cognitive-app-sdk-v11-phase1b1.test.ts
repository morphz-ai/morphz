import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createAppServer } from "../apps/service/src/http.js";
import { IdentityCenter } from "../apps/service/src/identity.js";
import { Application } from "../packages/application/src/application.js";
import { openApplicationDomainsHost } from "../packages/application/src/application-domains-host.js";
import {
  CognitiveAppAssetBroker,
  cognitiveAppAssetsPrefix,
} from "../packages/application/src/cognitive-app-asset-broker.js";
import {
  cognitiveAppBlobsPrefix,
} from "../packages/application/src/cognitive-app-blob-service.js";
import {
  buildCognitiveAssetCsp,
} from "../packages/application/src/cognitive-document-bootstrap.js";
import { WorkspaceStore } from "../packages/application/src/store.js";
import { parseCognitiveAppCatalog } from "../packages/core/src/cognitive-app-api.js";
import {
  cognitiveAppDocumentResourcePath,
} from "../packages/core/src/cognitive-app-document-resource.js";
import { parseCognitiveAppViewResponse } from "../packages/core/src/cognitive-app-view-api.js";
import { HttpApplicationClient } from "../packages/core/src/http-application-client.js";
import {
  parseBrowserContext,
  parseBrowserRequest,
} from "../packages/cognitive-app-sdk/src/browser-wire.js";
import {
  canonicalJsonBytes,
} from "../packages/cognitive-app-sdk/src/domain-wire.js";
import {
  parseCognitiveAppManifestV1,
  type CognitiveAppManifestV1,
} from "../packages/cognitive-app-sdk/src/protocol.js";
import {
  defineCognitiveApp,
  withProjectedObjects,
} from "../packages/cognitive-app-sdk/src/server.js";
import { platformSchemaSql } from "../packages/platform/src/schema.js";
import { PlatformStore } from "../packages/platform/src/store.js";
import { schemaHash } from "../packages/storage/src/sql.js";
import { createCognitiveBrowserRouter } from "../apps/web/src/host/cognitive-browser-router.js";
import { platformV32Hash, platformV32Sql } from "./fixtures/platform-schema-history.js";

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>((r) => probe.close(() => r()));
  return port;
}

function sha256(buf: Uint8Array | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

function assetEntry(path: string, mimeType: string, data: Uint8Array | string) {
  const buf = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
  return {
    path,
    mimeType,
    byteLength: buf.byteLength,
    sha256: sha256(buf),
    contentBase64: buf.toString("base64"),
  };
}

async function startHost(dir: string) {
  const token = "d".repeat(64);
  const workspace = new WorkspaceStore(join(dir, "workspace.sqlite"), {
    mode: "transport",
  });
  const identity = new IdentityCenter(
    workspace,
    {
      version: 1,
      members: [
        {
          principalId: "alice",
          actantId: "alice-human",
          enabled: true,
          loginTokenHash: sha256(token),
        },
      ],
    },
    Date.now,
    [
      {
        principalId: "alice",
        actantId: "alice-human",
        name: "Alice",
        projectIds: [],
        enabled: true,
      },
    ],
  );
  const domains = await openApplicationDomainsHost(dir, workspace, identity, {
    bundledCognitiveApps: false,
  });
  const application = new Application(workspace, {
    identity,
    uiPackages: domains.uiPackages,
    cognitiveApps: domains.cognitiveApps,
    platformWork: domains.work,
    platformDocuments: domains.content,
    workspaceChanges: domains.workspaceChanges,
  });
  const port = await freePort();
  const server = createAppServer(workspace, {
    port,
    webRoot: "/nonexistent",
    application,
    identity,
    uiPackages: domains.uiPackages,
    cognitiveApps: domains.cognitiveApps,
    platformWork: domains.work,
    platformDocuments: domains.content,
    workspaceChanges: domains.workspaceChanges,
  });
  await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${port}`;
  const loginRes = await fetch(`${origin}/api/identity/login`, {
    method: "POST",
    headers: { Origin: origin, "content-type": "application/json" },
    body: JSON.stringify({ token }),
  });
  assert.equal(loginRes.status, 200);
  const cookie = loginRes.headers.get("set-cookie")!.split(";")[0]!;
  const client = new HttpApplicationClient(origin, (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set("cookie", cookie);
    return fetch(input, { ...init, headers });
  });
  const boot = (await client.call("platform.bootstrap")) as {
    csrfToken: string;
  };
  const opts = { identityGeneration: boot.csrfToken };
  const spaces = (await client.call("spaces.ensure", undefined, opts)) as {
    deskId: string;
  };
  const asAlice = <T>(
    work: (actor: { credential: string }) => Promise<T>,
  ) =>
    domains.cognitiveApps.authority.withSession(
      { principalId: "alice", actantId: "alice-human" },
      () => {},
      work,
    );
  return {
    origin,
    cookie,
    client,
    opts,
    deskId: spaces.deskId,
    domains,
    application,
    asAlice,
    async close() {
      await new Promise<void>((r) => server.close(() => r()));
      await domains.close();
      workspace.close();
    },
  };
}

test("Phase 1B-1 (1): Platform SQLite v32 -> v33 migration creates app_blobs and uses idx_app_blobs_cursor", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-phase1b1-mig-"));
  const dbPath = join(dir, "platform.sqlite");
  try {
    assert.equal(schemaHash(platformV32Sql), platformV32Hash);
    const raw = new DatabaseSync(dbPath);
    raw.exec(
      "CREATE TABLE platform_schema_version (version BIGINT PRIMARY KEY CHECK(version > 0), schema_sha256 TEXT NOT NULL)",
    );
    raw.exec(platformV32Sql);
    raw
      .prepare("INSERT INTO platform_schema_version(version, schema_sha256) VALUES(32, ?)")
      .run(platformV32Hash);
    raw
      .prepare("INSERT INTO tenants(tenant_id, created_at) VALUES('t1', '2026-10-05T00:00:00.000Z')")
      .run();
    raw.close();

    const store = await PlatformStore.sqlite(dbPath, {
      resolveActor: async () => null,
      resolveActant: async () => null,
      resolveProjectAgent: async () => null,
      verifyApplicationObject: async () => false,
    });
    await store.close();

    const after = new DatabaseSync(dbPath);
    const ver = after
      .prepare("SELECT version, schema_sha256 FROM platform_schema_version")
      .get() as { version: number; schema_sha256: string };
    assert.equal(ver.version, 33);
    assert.equal(ver.schema_sha256, schemaHash(platformSchemaSql));

    const plan = after
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT blob_id FROM app_blobs
         WHERE tenant_id = 't1' AND principal_id = 'alice' AND app_id = 'example.blobs' AND deleted_at IS NULL
         ORDER BY created_at DESC, blob_id DESC
         LIMIT 50`,
      )
      .all() as Array<{ detail: string }>;
    const detail = plan.map((p) => p.detail).join(" | ");
    assert.match(detail, /idx_app_blobs_cursor/);
    after.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Phase 1B-1 (2): binary blob streaming upload, HTTP Range 206 proxy, security guards, and CSP opt-in", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-phase1b1-blobs-"));
  const host = await startHost(dir);
  try {
    const blobAppManifest = parseCognitiveAppManifestV1({
      format: "morphz-cognitive-app/v1.1",
      protocol: "morphz-domain/v1",
      id: "example.blob-app",
      version: "1.0.0",
      title: "Blob App",
      description: "Declares storage:blobs.",
      icon: "book",
      harness: null,
      capabilities: ["storage:blobs"],
      runtimeMode: "sandbox-only",
      trustTier: "air-gapped",
      ui: {
        packageVersion: "1.0.0",
        sha256: "a".repeat(64),
        entry: "ui/index.html",
        mode: "multi-asset",
      },
      operations: [],
    });
    const noBlobManifest = parseCognitiveAppManifestV1({
      format: "morphz-cognitive-app/v1.1",
      protocol: "morphz-domain/v1",
      id: "example.no-blob",
      version: "1.0.0",
      title: "No Blob App",
      description: "Does not declare storage:blobs.",
      icon: "document",
      harness: null,
      capabilities: [],
      runtimeMode: "sandbox-only",
      trustTier: "air-gapped",
      ui: {
        packageVersion: "1.0.0",
        sha256: "a".repeat(64),
        entry: "ui/index.html",
        mode: "multi-asset",
      },
      operations: [],
    });
    const entryHtml = `<!doctype html><html><head><meta charset="utf-8"></head><body><script src="./app.js"></script></body></html>`;
    const appJs = `console.log("ok");`;
    for (const m of [blobAppManifest, noBlobManifest]) {
      await host.client.call(
        "cognitive-app-sdk.package.install",
        {
          format: "morphz-cognitive-app-package/v1",
          appId: m.id,
          version: m.version,
          manifest: m,
          assets: [
            assetEntry("ui/index.html", "text/html; charset=utf-8", entryHtml),
            assetEntry("ui/app.js", "application/javascript; charset=utf-8", appJs),
          ],
        },
        host.opts,
      );
    }

    // Verify CSP includes /api/cognitive-app-blobs/ ONLY when storage:blobs is declared
    const catalog = parseCognitiveAppCatalog(
      await host.client.call("cognitive-apps.list", { limit: 20 }, host.opts),
    );
    const launchAndGetEntryCsp = async (appId: string, cmd: string) => {
      const v = catalog.versions.find((x) => x.appId === appId)!;
      const c = catalog.connections.find((x) => x.appId === appId)!;
      const launched = parseCognitiveAppViewResponse(
        "launch",
        await host.client.call(
          "cognitive-app-views.launch",
          {
            projectId: host.deskId,
            appId: v.appId,
            version: v.version,
            connectionId: c.connectionId,
            expectedDefinitionHash: v.definitionHash,
            expectedGrantRevision: v.grant!.revision,
            expectedConnectionRevision: c.revision,
            commandId: cmd,
            expectedViewRevision: 0,
            expectedBindingRevision: 0,
          },
          host.opts,
        ),
      );
      const docPath = cognitiveAppDocumentResourcePath({
        viewId: launched.receipt.viewId,
        expectedViewRevision: launched.receipt.viewRevision,
        expectedBindingRevision: launched.receipt.bindingRevision,
        documentProof: `proof_${cmd}_01234567890123456789`,
      });
      const docRes = await fetch(`${host.origin}${docPath}`, {
        headers: { cookie: host.cookie },
      });
      const html = await docRes.text();
      const match = /\/api\/cognitive-app-assets\/([a-f0-9]{64})\/ui\/index\.html/.exec(html)!;
      const token = match[1]!;
      const assetBaseUrl = `${host.origin}${cognitiveAppAssetsPrefix}${token}/`;
      const entryRes = await fetch(`${assetBaseUrl}ui/index.html`, {
        headers: { Origin: "null", "Sec-Fetch-Site": "cross-site" },
      });
      return { assetBaseUrl, csp: entryRes.headers.get("content-security-policy")! };
    };

    const withBlobCsp = await launchAndGetEntryCsp(blobAppManifest.id, "cmd_csp_yes");
    assert.equal(
      withBlobCsp.csp,
      buildCognitiveAssetCsp({
        assetBaseUrl: withBlobCsp.assetBaseUrl,
        blobBaseUrl: `${host.origin}${cognitiveAppBlobsPrefix}`,
      }),
    );
    const desktopBroker = new CognitiveAppAssetBroker({
      readCognitiveAsset: async () => ({
        mime: "text/html; charset=utf-8",
        bytes: Buffer.from("<!doctype html><html><head></head><body></body></html>"),
      }),
    } as never);
    const desktopIssued = desktopBroker.issue({
      actor: { credential: "cred_desktop_test" } as never,
      viewCas: { viewId: "view_desktop", expectedViewRevision: 1, expectedBindingRevision: 1 },
      entryPath: "ui/index.html",
      proof: "proof_desktop_test_01234567890123456789",
      allowBlobs: true,
    });
    const desktopAssetBaseUrl = `morphz://app${desktopIssued.assetBasePath}`;
    const desktopEntry = await desktopBroker.readAssetByToken(
      desktopIssued.token,
      "ui/index.html",
      undefined,
      { assetBaseUrl: desktopAssetBaseUrl },
    );
    assert.equal(
      desktopEntry.headers["Content-Security-Policy"],
      buildCognitiveAssetCsp({
        assetBaseUrl: desktopAssetBaseUrl,
        blobBaseUrl: `morphz://app${cognitiveAppBlobsPrefix}`,
      }),
    );
    assert.doesNotMatch(desktopEntry.headers["Content-Security-Policy"]!, /null\/api\/cognitive-app-blobs/);
    const withoutBlobCsp = await launchAndGetEntryCsp(noBlobManifest.id, "cmd_csp_no");
    assert.doesNotMatch(withoutBlobCsp.csp, /cognitive-app-blobs/);

    // App without storage:blobs must be denied 403
    await assert.rejects(
      host.client.call(
        "cognitive-app-sdk.blobs.begin-upload",
        {
          appId: noBlobManifest.id,
          fileName: "denied.bin",
          mimeType: "application/octet-stream",
          byteLength: 10,
        },
        host.opts,
      ),
    );

    // Multi-chunk >2 MiB binary upload without session cookie (Origin: null)
    const payload = randomBytes(2 * 1024 * 1024 + 12345);
    const expectedSha = sha256(payload);
    const ticket = (await host.client.call(
      "cognitive-app-sdk.blobs.begin-upload",
      {
        appId: blobAppManifest.id,
        fileName: "sample.bin",
        mimeType: "application/octet-stream",
        byteLength: payload.byteLength,
        expectedSha256: expectedSha,
      },
      host.opts,
    )) as { blobId: string; uploadPath: string };

    // OPTIONS preflight
    const preflight = await fetch(`${host.origin}${ticket.uploadPath}`, {
      method: "OPTIONS",
      headers: { Origin: "null" },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), "null");

    // Evil origin rejected 403
    const evilRes = await fetch(`${host.origin}${ticket.uploadPath}`, {
      method: "PUT",
      headers: { Origin: "https://evil.example", "Content-Type": "application/octet-stream" },
      body: payload,
    });
    assert.equal(evilRes.status, 403);

    // Valid cookie-less opaque-origin PUT upload
    const putRes = await fetch(`${host.origin}${ticket.uploadPath}`, {
      method: "PUT",
      headers: {
        Origin: "null",
        "Sec-Fetch-Site": "cross-site",
        "Content-Type": "application/octet-stream",
      },
      body: payload,
    });
    assert.equal(putRes.status, 200);
    assert.equal(putRes.headers.get("access-control-allow-origin"), "null");
    const uploaded = (await putRes.json()) as {
      blobId: string;
      byteLength: number;
      sha256: string;
    };
    assert.equal(uploaded.blobId, ticket.blobId);
    assert.equal(uploaded.byteLength, payload.byteLength);
    assert.equal(uploaded.sha256, expectedSha);

    // Single-use upload token replay fails
    const replayRes = await fetch(`${host.origin}${ticket.uploadPath}`, {
      method: "PUT",
      headers: { Origin: "null", "Content-Type": "application/octet-stream" },
      body: payload,
    });
    assert.equal(replayRes.status, 404);

    // Oversized upload rejected mid-stream
    const overTicket = (await host.client.call(
      "cognitive-app-sdk.blobs.begin-upload",
      {
        appId: blobAppManifest.id,
        fileName: "small.bin",
        mimeType: "application/octet-stream",
        byteLength: 16,
      },
      host.opts,
    )) as { uploadPath: string };
    const overRes = await fetch(`${host.origin}${overTicket.uploadPath}`, {
      method: "PUT",
      headers: { Origin: "null", "Content-Type": "application/octet-stream" },
      body: Buffer.alloc(64, 0x41),
    });
    assert.equal(overRes.status, 400);

    // Open read URL & verify HTTP Range 206 across chunk boundaries
    const readTicket = (await host.client.call(
      "cognitive-app-sdk.blobs.open-read-url",
      { appId: blobAppManifest.id, blobId: ticket.blobId },
      host.opts,
    )) as { readPath: string };
    const readUrl = `${host.origin}${readTicket.readPath}`;

    const r1 = await fetch(readUrl, {
      headers: { Origin: "null", "Sec-Fetch-Site": "cross-site", Range: "bytes=0-65535" },
    });
    assert.equal(r1.status, 206);
    assert.equal(r1.headers.get("accept-ranges"), "bytes");
    assert.equal(r1.headers.get("access-control-allow-origin"), "null");
    assert.equal(r1.headers.get("content-range"), `bytes 0-65535/${payload.byteLength}`);
    assert.deepEqual(new Uint8Array(await r1.arrayBuffer()), new Uint8Array(payload.subarray(0, 65536)));

    const r2 = await fetch(readUrl, {
      headers: { Origin: "null", Range: "bytes=1048576-1114111" },
    });
    assert.equal(r2.status, 206);
    assert.equal(r2.headers.get("content-range"), `bytes 1048576-1114111/${payload.byteLength}`);
    assert.deepEqual(new Uint8Array(await r2.arrayBuffer()), new Uint8Array(payload.subarray(1048576, 1114112)));

    const r416 = await fetch(readUrl, {
      headers: { Origin: "null", Range: `bytes=${payload.byteLength}-` },
    });
    assert.equal(r416.status, 416);

    // List & stat work
    const listPage = (await host.client.call(
      "cognitive-app-sdk.blobs.list",
      { appId: blobAppManifest.id, limit: 10 },
      host.opts,
    )) as { blobs: Array<{ blobId: string }> };
    assert.equal(listPage.blobs.length, 1);
    assert.equal(listPage.blobs[0]!.blobId, ticket.blobId);

    // Delete revokes active read token and purges store bytes
    const del = (await host.client.call(
      "cognitive-app-sdk.blobs.delete",
      { appId: blobAppManifest.id, blobId: ticket.blobId },
      host.opts,
    )) as { deleted: boolean; freedBytes: number };
    assert.equal(del.deleted, true);
    assert.equal(del.freedBytes, payload.byteLength);

    const afterDel = await fetch(readUrl, { headers: { Origin: "null" } });
    assert.equal(afterDel.status, 404);
  } finally {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Phase 1B-1 (3, 4, 5): managed Mode B in-process bindings, asyncJobs, federated search, and lifecycle hooks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-phase1b1-modeb-"));
  const host = await startHost(dir);
  try {
    const lifecycleCalls: Array<{ hook: string; params: unknown }> = [];
    const manifest: CognitiveAppManifestV1 = parseCognitiveAppManifestV1({
      format: "morphz-cognitive-app/v1.1",
      protocol: "morphz-domain/v1",
      id: "example.modeb-app",
      version: "1.0.0",
      title: "Mode B App",
      description: "In-process managed app with async job, search and lifecycle hooks.",
      icon: "layers",
      harness: null,
      capabilities: ["storage:private"],
      runtimeMode: "local-ipc",
      trustTier: "air-gapped",
      searchOperationId: "items.search",
      lifecycleHooks: {
        onArchive: "items.on-archive",
        onUnarchive: "items.on-unarchive",
        onDelete: "items.on-delete",
      },
      ui: null,
      operations: [
        {
          id: "items.create",
          title: "Create",
          description: "Create projected item.",
          effect: "write",
          scope: "project",
          inputSchema: {
            type: "object",
            properties: {
              objectId: { type: "string" },
              title: { type: "string" },
            },
            required: ["objectId", "title"],
            additionalProperties: false,
          },
          outputSchema: {
            type: "object",
            properties: { created: { type: "boolean" } },
            required: ["created"],
            additionalProperties: false,
          },
        },
        {
          id: "items.start-job",
          title: "Start Job",
          description: "Starts an async job.",
          effect: "execute",
          scope: "project",
          async: true,
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
          outputSchema: {
            type: "object",
            properties: { jobId: { type: "string" } },
            required: ["jobId"],
            additionalProperties: false,
          },
        },
        {
          id: "items.search",
          title: "Search",
          description: "Federated search.",
          effect: "read",
          scope: "project",
          inputSchema: {
            type: "object",
            properties: {
              query: { type: "string" },
              limit: { type: "integer" },
              projectId: { type: "string" },
            },
            required: ["query", "limit"],
            additionalProperties: false,
          },
          outputSchema: {
            type: "object",
            properties: {
              hits: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    objectId: { type: "string" },
                    versionRef: { type: "string" },
                    snippet: { type: "string" },
                  },
                  required: ["objectId", "versionRef", "snippet"],
                  additionalProperties: false,
                },
              },
            },
            required: ["hits"],
            additionalProperties: false,
          },
        },
        {
          id: "items.on-archive",
          title: "On Archive",
          description: "Archive hook.",
          effect: "write",
          scope: "project",
          inputSchema: {
            type: "object",
            properties: {
              objectId: { type: "string" },
              versionRef: { type: "string" },
              archivedAt: { type: "string" },
            },
            required: ["objectId"],
            additionalProperties: false,
          },
          outputSchema: {
            type: "object",
            properties: { ok: { type: "boolean" } },
            required: ["ok"],
            additionalProperties: false,
          },
        },
        {
          id: "items.on-unarchive",
          title: "On Unarchive",
          description: "Unarchive hook.",
          effect: "write",
          scope: "project",
          inputSchema: {
            type: "object",
            properties: {
              objectId: { type: "string" },
              versionRef: { type: "string" },
              archivedAt: { type: "null" },
            },
            required: ["objectId"],
            additionalProperties: false,
          },
          outputSchema: {
            type: "object",
            properties: { ok: { type: "boolean" } },
            required: ["ok"],
            additionalProperties: false,
          },
        },
        {
          id: "items.on-delete",
          title: "On Delete",
          description: "Delete hook (simulates error to verify non-fatal behavior).",
          effect: "write",
          scope: "project",
          inputSchema: {
            type: "object",
            properties: {
              objectId: { type: "string" },
              versionRef: { type: "string" },
            },
            required: ["objectId"],
            additionalProperties: false,
          },
          outputSchema: {
            type: "object",
            properties: { ok: { type: "boolean" } },
            required: ["ok"],
            additionalProperties: false,
          },
        },
      ],
    });

    const app = await defineCognitiveApp({
      manifest,
      operations: [
        {
          definition: manifest.operations[0]!,
          handler: async (params) => {
            const p = params as { objectId: string; title: string };
            return withProjectedObjects({ created: true }, [
              {
                objectId: p.objectId,
                versionRef: "v1",
                kind: "document",
                title: p.title,
              },
            ]);
          },
        },
        {
          definition: manifest.operations[1]!,
          handler: async () => ({ jobId: "job_modeb_1" }),
        },
        {
          definition: manifest.operations[2]!,
          handler: async () => ({
            hits: [
              { objectId: "obj_valid_1", versionRef: "v1", snippet: "UniqueNeedle passage" },
              { objectId: "obj_spoofed", versionRef: "v1", snippet: "UniqueNeedle spoofed" },
            ],
          }),
        },
        {
          definition: manifest.operations[3]!,
          handler: async (params) => {
            lifecycleCalls.push({ hook: "onArchive", params });
            return { ok: true };
          },
        },
        {
          definition: manifest.operations[4]!,
          handler: async (params) => {
            lifecycleCalls.push({ hook: "onUnarchive", params });
            return { ok: true };
          },
        },
        {
          definition: manifest.operations[5]!,
          handler: async (params) => {
            lifecycleCalls.push({ hook: "onDelete", params });
            throw new Error("boom in delete hook");
          },
        },
      ],
    });

    const tenantId = host.domains.cognitiveApps.authority.tenantId;
    host.domains.cognitiveApps.managedBindings!.registerInProcess({
      tenantId,
      appId: manifest.id,
      serviceId: manifest.id,
      dataAuthorityId: manifest.id,
      handler: app,
    });

    const definitionHash = sha256(canonicalJsonBytes(manifest));
    await host.asAlice(async (actor) => {
      await host.domains.cognitiveApps.service.install(actor, {
        definition: manifest,
      });
      await host.domains.cognitiveApps.service.grant(actor, {
        appId: manifest.id,
        version: manifest.version,
        expectedRevision: 0,
        state: "active",
      });
      await host.domains.cognitiveApps.service.connect(actor, {
        appId: manifest.id,
        version: manifest.version,
        expectedDefinitionHash: definitionHash,
        expectedGrantRevision: 1,
        connectionId: "conn_mb_1",
        expectedRevision: 0,
        serviceId: manifest.id,
        dataAuthorityId: manifest.id,
      });

      // 1. Create projected item
      const created = await host.domains.cognitiveApps.service.invoke(actor, {
        projectId: host.deskId,
        appId: manifest.id,
        version: manifest.version,
        connectionId: "conn_mb_1",
        expectedDefinitionHash: definitionHash,
        expectedGrantRevision: 1,
        expectedConnectionRevision: 1,
        operationId: "items.create",
        commandId: "cmd_mb_create_1",
        parameters: { objectId: "obj_valid_1", title: "Federated Item" },
        resources: [],
      });
      assert.ok("contentIds" in created && created.contentIds?.length === 1);
      const contentId = created.contentIds![0]!;

      // 2. Async operation auto-creates cognitive_app_async_jobs row
      await host.domains.cognitiveApps.service.invoke(actor, {
        projectId: host.deskId,
        appId: manifest.id,
        version: manifest.version,
        connectionId: "conn_mb_1",
        expectedDefinitionHash: definitionHash,
        expectedGrantRevision: 1,
        expectedConnectionRevision: 1,
        operationId: "items.start-job",
        commandId: "cmd_mb_job_1",
        parameters: {},
        resources: [],
      });

      const jobsPage = (await host.client.call(
        "cognitive-app-sdk.async-jobs.list",
        { appId: manifest.id, limit: 10 },
        host.opts,
      )) as { jobs: Array<{ jobId: string; status: string }> };
      assert.equal(jobsPage.jobs.length, 1);
      assert.equal(jobsPage.jobs[0]!.jobId, "job_modeb_1");
      assert.equal(jobsPage.jobs[0]!.status, "queued");

      const gotJob = (await host.client.call(
        "cognitive-app-sdk.async-jobs.get",
        { jobId: "job_modeb_1" },
        host.opts,
      )) as { jobId: string; status: string };
      assert.equal(gotJob.jobId, "job_modeb_1");

      const cancelled = (await host.client.call(
        "cognitive-app-sdk.async-jobs.cancel",
        { jobId: "job_modeb_1" },
        host.opts,
      )) as { jobId: string; status: string; cancelRequested: boolean };
      assert.equal(cancelled.cancelRequested, true);
      assert.equal(cancelled.status, "cancelled");

      // 3. Federated search verifies authorized hit and drops spoofed hit
      const session = host.application.session({
        principalId: "alice",
        actantId: "alice-human",
      });
      const searchRes = await session.search({
        query: "UniqueNeedle",
        projectId: host.deskId,
        limit: 20,
      });
      assert.equal(searchRes.hits.length, 1);
      assert.equal(searchRes.hits[0]!.title, "Federated Item");
      assert.match(searchRes.hits[0]!.excerpt, /UniqueNeedle/);

      // 4. Lifecycle hooks invoked on archive / unarchive / purge; failing onDelete does not block purge
      await session.archivePlatformContent({
        commandId: `cmd_arch_${randomUUID().replaceAll("-", "").slice(0, 12)}`,
        contentId,
        expectedRevision: 1,
      });
      await session.unarchivePlatformContent({
        commandId: `cmd_unarch_${randomUUID().replaceAll("-", "").slice(0, 12)}`,
        contentId,
        expectedRevision: 2,
      });
      await session.archivePlatformContent({
        commandId: `cmd_arch2_${randomUUID().replaceAll("-", "").slice(0, 12)}`,
        contentId,
        expectedRevision: 3,
      });
      const purged = await session.purgePlatformContent({
        commandId: `cmd_purge_${randomUUID().replaceAll("-", "").slice(0, 12)}`,
        contentId,
        expectedRevision: 4,
      });
      assert.equal(purged.contentId, contentId);
      assert.deepEqual(
        lifecycleCalls.map((c) => c.hook),
        ["onArchive", "onUnarchive", "onArchive", "onDelete"],
      );
    });

    // 5. Verify cognitive-browser-router scopes asyncJobs to its own appId
    const uiSource = parseCognitiveAppViewResponse("readUi", {
      view: {
        id: "view-other",
        workspaceId: host.deskId,
        applicationId: "example.other-app",
        applicationVersion: "1.0.0",
        revision: 1,
        state: {},
        status: "open",
        createdAt: "2026-10-05T00:00:00.000Z",
        updatedAt: "2026-10-05T00:00:00.000Z",
      },
      binding: {
        appId: "example.other-app",
        version: "1.0.0",
        instanceId: "inst-other",
        serviceId: "example.other-app",
        dataAuthorityId: "example.other-app",
        viewId: "view-other",
        projectId: host.deskId,
        connectionId: "conn-other",
        revision: 1,
        viewRevision: 1,
        createdAt: "2026-10-05T00:00:00.000Z",
        updatedAt: "2026-10-05T00:00:00.000Z",
      },
      manifest: {
        format: "morphz-app/v1",
        id: "example.other-app",
        version: "1.0.0",
        title: "Other",
        description: "Other app",
        icon: "layers",
        harness: null,
        permissions: [],
        ui: { type: "sandbox", html: "<html></html>" },
      },
      definition: parseCognitiveAppManifestV1({
        format: "morphz-cognitive-app/v1.1",
        protocol: "morphz-domain/v1",
        id: "example.other-app",
        version: "1.0.0",
        title: "Other",
        description: "Other app",
        icon: "layers",
        harness: null,
        capabilities: [],
        runtimeMode: "sandbox-only",
        trustTier: "air-gapped",
        ui: { packageVersion: "1.0.0", sha256: "a".repeat(64) },
        operations: [],
      }),
      authority: {
        appId: "example.other-app",
        version: "1.0.0",
        definitionHash: "e".repeat(64),
        instanceId: "inst-other",
        serviceId: "example.other-app",
        dataAuthorityId: "example.other-app",
      },
      grantRevision: 1,
      connectionRevision: 1,
    });
    const router = createCognitiveBrowserRouter(uiSource, {
      call: async (method, params) => {
        if (method === "cognitive-app-views.read-ui") return uiSource;
        return host.client.call(method as never, params as never, host.opts);
      },
      openObject: async (p) => ({ opened: true, object: p.object }),
      compose: async () => ({ prepared: true }),
    });
    const ctx = parseBrowserContext(
      router.context({
        active: true,
        theme: { appearance: "dark", accent: "cyan" },
        presentation: { mode: "workspace", returnControl: null },
      }),
    );
    await assert.rejects(
      router.request(
        parseBrowserRequest({ method: "asyncJobs", action: "get", jobId: "job_modeb_1" }, ctx),
        ctx,
        new AbortController().signal,
      ),
    );
  } finally {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Phase 1B-1 router blobs: resolves uploadUrl/readUrl for http and morphz://app and denies apps without storage:blobs", async () => {
  const makeUi = (appId: string, capabilities: readonly string[]) =>
    parseCognitiveAppViewResponse("readUi", {
      view: {
        id: "view-blob-router",
        workspaceId: "proj-1",
        applicationId: appId,
        applicationVersion: "1.0.0",
        revision: 1,
        state: {},
        status: "open",
        createdAt: "2026-10-05T00:00:00.000Z",
        updatedAt: "2026-10-05T00:00:00.000Z",
      },
      binding: {
        appId,
        version: "1.0.0",
        instanceId: "inst-blob-router",
        serviceId: appId,
        dataAuthorityId: appId,
        viewId: "view-blob-router",
        projectId: "proj-1",
        connectionId: "conn-blob-router",
        revision: 1,
        viewRevision: 1,
        createdAt: "2026-10-05T00:00:00.000Z",
        updatedAt: "2026-10-05T00:00:00.000Z",
      },
      manifest: {
        format: "morphz-app/v1",
        id: appId,
        version: "1.0.0",
        title: "Blob Router App",
        description: "Tests router blob URL qualification",
        icon: "layers",
        harness: null,
        permissions: [],
        ui: { type: "sandbox", html: "<html></html>" },
      },
      definition: parseCognitiveAppManifestV1({
        format: "morphz-cognitive-app/v1.1",
        protocol: "morphz-domain/v1",
        id: appId,
        version: "1.0.0",
        title: "Blob Router App",
        description: "Tests router blob URL qualification",
        icon: "layers",
        harness: null,
        capabilities: [...capabilities],
        runtimeMode: "sandbox-only",
        trustTier: "air-gapped",
        ui: { packageVersion: "1.0.0", sha256: "a".repeat(64) },
        operations: [],
      }),
      authority: {
        appId,
        version: "1.0.0",
        definitionHash: "f".repeat(64),
        instanceId: "inst-blob-router",
        serviceId: appId,
        dataAuthorityId: appId,
      },
      grantRevision: 1,
      connectionRevision: 1,
    });

  const makeRouter = (source: ReturnType<typeof makeUi>, blobOrigin: string) =>
    createCognitiveBrowserRouter(source, {
      blobOrigin,
      call: async (method) => {
        if (method === "cognitive-app-views.read-ui") return source;
        if (method === "cognitive-app-sdk.blobs.begin-upload") {
          return {
            blobId: "blob_1",
            uploadToken: "u".repeat(64),
            uploadPath: `/api/cognitive-app-blobs/upload/${"u".repeat(64)}`,
            maxBytes: 536870912,
          };
        }
        if (method === "cognitive-app-sdk.blobs.open-read-url") {
          return {
            blobId: "blob_1",
            readToken: "r".repeat(64),
            readPath: `/api/cognitive-app-blobs/${"r".repeat(64)}`,
            fileName: "sample.bin",
            mimeType: "application/octet-stream",
            byteLength: 10,
            sha256: "b".repeat(64),
          };
        }
        throw new Error(`unexpected method ${method}`);
      },
      openObject: async (p) => ({ opened: true, object: p.object }),
      compose: async () => ({ prepared: true }),
    });

  const allowedUi = makeUi("example.blob-router", ["storage:blobs"]);
  const httpRouter = makeRouter(allowedUi, "http://127.0.0.1:41234");
  const httpCtx = parseBrowserContext(
    httpRouter.context({
      active: true,
      theme: { appearance: "dark", accent: "cyan" },
      presentation: { mode: "workspace", returnControl: null },
    }),
  );
  const uploadTicket = (await httpRouter.request(
    parseBrowserRequest(
      {
        method: "blobs",
        action: "beginUpload",
        fileName: "sample.bin",
        mimeType: "application/octet-stream",
        byteLength: 10,
      },
      httpCtx,
    ),
    httpCtx,
    new AbortController().signal,
  )) as { uploadUrl: string; uploadPath: string };
  assert.ok(uploadTicket.uploadUrl.startsWith("http://127.0.0.1:41234/api/cognitive-app-blobs/upload/"));
  const readTicket = (await httpRouter.request(
    parseBrowserRequest({ method: "blobs", action: "openReadUrl", blobId: "blob_1" }, httpCtx),
    httpCtx,
    new AbortController().signal,
  )) as { readUrl: string; readPath: string };
  assert.ok(readTicket.readUrl.startsWith("http://127.0.0.1:41234/api/cognitive-app-blobs/"));

  const desktopRouter = makeRouter(allowedUi, "morphz://app");
  const desktopCtx = parseBrowserContext(
    desktopRouter.context({
      active: true,
      theme: { appearance: "dark", accent: "cyan" },
      presentation: { mode: "workspace", returnControl: null },
    }),
  );
  const desktopUpload = (await desktopRouter.request(
    parseBrowserRequest(
      {
        method: "blobs",
        action: "beginUpload",
        fileName: "sample.bin",
        mimeType: "application/octet-stream",
        byteLength: 10,
      },
      desktopCtx,
    ),
    desktopCtx,
    new AbortController().signal,
  )) as { uploadUrl: string };
  assert.ok(desktopUpload.uploadUrl.startsWith("morphz://app/api/cognitive-app-blobs/upload/"));

  const deniedUi = makeUi("example.blob-denied", []);
  const deniedRouter = makeRouter(deniedUi, "http://127.0.0.1:41234");
  const deniedCtx = parseBrowserContext(
    deniedRouter.context({
      active: true,
      theme: { appearance: "dark", accent: "cyan" },
      presentation: { mode: "workspace", returnControl: null },
    }),
  );
  await assert.rejects(
    deniedRouter.request(
      parseBrowserRequest({ method: "blobs", action: "openReadUrl", blobId: "blob_1" }, deniedCtx),
      deniedCtx,
      new AbortController().signal,
    ),
    (err: { code?: string }) => err.code === "forbidden",
  );
});
