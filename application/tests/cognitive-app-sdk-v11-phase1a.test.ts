import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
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
  buildCognitiveAssetCsp,
  cognitiveDocumentMultiAssetWrapperPolicy,
} from "../packages/application/src/cognitive-document-bootstrap.js";
import {
  cognitiveAppAssetsPrefix,
} from "../packages/application/src/cognitive-app-asset-broker.js";
import {
  readResource,
  type NativeRead,
} from "../packages/application/src/native-resource-read.js";
import { WorkspaceStore } from "../packages/application/src/store.js";
import {
  parseViewNavigationState,
  parseBrowserRequest,
  parseBrowserContext,
} from "../packages/cognitive-app-sdk/src/browser-wire.js";
import {
  canonicalInvokeIdentityBytes,
  domainObjectContentBytes,
  parseInvokeResponse,
  parseObjectReadResponse,
} from "../packages/cognitive-app-sdk/src/domain-wire.js";
import {
  parseCognitiveAppManifestV1,
  type CognitiveAppManifestV1,
} from "../packages/cognitive-app-sdk/src/protocol.js";
import {
  defineCognitiveApp,
  withProjectedObjects,
} from "../packages/cognitive-app-sdk/src/server.js";
import { parseCognitiveAppCatalog } from "../packages/core/src/cognitive-app-api.js";
import {
  cognitiveAppDocumentResourcePath,
} from "../packages/core/src/cognitive-app-document-resource.js";
import { parseCognitiveAppViewResponse } from "../packages/core/src/cognitive-app-view-api.js";
import { HttpApplicationClient } from "../packages/core/src/http-application-client.js";
import { platformSchemaSql } from "../packages/platform/src/schema.js";
import { PlatformStore } from "../packages/platform/src/store.js";
import { schemaHash } from "../packages/storage/src/sql.js";
import { createCognitiveBrowserRouter } from "../apps/web/src/host/cognitive-browser-router.js";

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

function baseManifest(overrides: Partial<CognitiveAppManifestV1> = {}): CognitiveAppManifestV1 {
  return parseCognitiveAppManifestV1({
    format: "morphz-cognitive-app/v1.1",
    protocol: "morphz-domain/v1",
    id: "example.phase1a-multi",
    version: "1.0.0",
    title: "Phase 1A Multi-Asset App",
    description: "Tests multi-asset serving, v1.1 schemas, and chunked reads.",
    icon: "layers",
    harness: null,
    capabilities: [],
    runtimeMode: "sandbox-only",
    trustTier: "air-gapped",
    ui: {
      packageVersion: "1.0.0",
      sha256: "a".repeat(64),
      entry: "ui/index.html",
      mode: "multi-asset",
      sandboxCapabilities: ["wasm", "worker"],
    },
    operations: [],
    ...overrides,
  });
}

async function startAuthenticatedHost(dir: string) {
  const token = "c".repeat(64);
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
  return {
    origin,
    cookie,
    client,
    opts,
    domains,
    async close() {
      await new Promise<void>((r) => server.close(() => r()));
      await domains.close();
      workspace.close();
    },
  };
}

test("Phase 1A (1): multi-asset package persists real ManagedArtifactStore rows and serves opaque-origin assets without cookies", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-phase1a-multi-"));
  const host = await startAuthenticatedHost(dir);
  try {
    const wasmBytes = Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
    const entryHtml = `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="./style.css"></head><body><script src="./app.js"></script></body></html>`;
    const appJs = `console.log("multi-asset-ready");`;
    const styleCss = `body { color: inherit; }`;
    const workerJs = `self.onmessage = (e) => self.postMessage(e.data);`;
    const manifest = baseManifest();

    const installed = (await host.client.call(
      "cognitive-app-sdk.package.install",
      {
        format: "morphz-cognitive-app-package/v1",
        appId: manifest.id,
        version: manifest.version,
        manifest,
        assets: [
          assetEntry("ui/index.html", "text/html; charset=utf-8", entryHtml),
          assetEntry("ui/app.js", "application/javascript; charset=utf-8", appJs),
          assetEntry("ui/style.css", "text/css; charset=utf-8", styleCss),
          assetEntry("ui/engine.wasm", "application/wasm", wasmBytes),
          assetEntry("ui/worker.js", "application/javascript; charset=utf-8", workerJs),
        ],
      },
      host.opts,
    )) as { appId: string; registeredInCatalog: boolean; assetCount: number };
    assert.equal(installed.registeredInCatalog, true);
    assert.equal(installed.assetCount, 5);

    // Verify real ManagedArtifactStore rows (no fake "package-bundle")
    const db = new DatabaseSync(join(dir, "platform.sqlite"));
    const rows = db
      .prepare(
        "SELECT asset_path, store_id, artifact_id, byte_length FROM app_ui_package_assets WHERE app_id = ? AND package_version = ? ORDER BY asset_path",
      )
      .all(manifest.id, manifest.version) as Array<{
      asset_path: string;
      store_id: string;
      artifact_id: string;
      byte_length: number;
    }>;
    db.close();
    assert.equal(rows.length, 5);
    for (const row of rows) {
      assert.notEqual(row.store_id, "package-bundle");
      assert.ok(row.store_id.startsWith("store_ui_"));
      assert.ok(row.artifact_id.startsWith("ua_"));
      assert.ok(row.byte_length > 0);
    }

    const catalog = parseCognitiveAppCatalog(
      await host.client.call("cognitive-apps.list", { limit: 10 }, host.opts),
    );
    const version = catalog.versions.find((v) => v.appId === manifest.id)!;
    const conn = catalog.connections.find((c) => c.appId === manifest.id)!;
    const spaces = (await host.client.call("spaces.ensure", undefined, host.opts)) as {
      deskId: string;
    };
    const launched = parseCognitiveAppViewResponse(
      "launch",
      await host.client.call(
        "cognitive-app-views.launch",
        {
          projectId: spaces.deskId,
          appId: version.appId,
          version: version.version,
          connectionId: conn.connectionId,
          expectedDefinitionHash: version.definitionHash,
          expectedGrantRevision: version.grant!.revision,
          expectedConnectionRevision: conn.revision,
          commandId: "cmd_phase1a_launch",
          expectedViewRevision: 0,
          expectedBindingRevision: 0,
        },
        host.opts,
      ),
    );

    // Fetch outer document wrapper WITH auth cookie
    const docProof = "proof_phase1a_01234567890123456789";
    const docPath = cognitiveAppDocumentResourcePath({
      viewId: launched.receipt.viewId,
      expectedViewRevision: launched.receipt.viewRevision,
      expectedBindingRevision: launched.receipt.bindingRevision,
      documentProof: docProof,
    });
    const docRes = await fetch(`${host.origin}${docPath}`, {
      headers: { cookie: host.cookie },
    });
    assert.equal(docRes.status, 200);
    assert.equal(
      docRes.headers.get("content-security-policy"),
      cognitiveDocumentMultiAssetWrapperPolicy,
    );
    const docHtml = await docRes.text();
    const tokenMatch = /\/api\/cognitive-app-assets\/([a-f0-9]{64})\/ui\/index\.html/.exec(
      docHtml,
    );
    assert.ok(tokenMatch, "wrapper must reference tokenized asset entry path");
    const assetToken = tokenMatch[1]!;
    const assetBaseUrl = `${host.origin}${cognitiveAppAssetsPrefix}${assetToken}/`;

    // Fetch entry HTML, JS, CSS, WASM, Worker WITHOUT session cookie, simulating opaque-origin iframe
    const opaqueHeaders = {
      Origin: "null",
      "Sec-Fetch-Site": "cross-site",
    };
    const entryRes = await fetch(`${assetBaseUrl}ui/index.html`, {
      headers: opaqueHeaders,
    });
    assert.equal(entryRes.status, 200);
    assert.equal(entryRes.headers.get("access-control-allow-origin"), "null");
    assert.equal(
      entryRes.headers.get("content-security-policy"),
      buildCognitiveAssetCsp({
        assetBaseUrl,
        sandboxCapabilities: ["wasm", "worker"],
      }),
    );
    assert.match(entryRes.headers.get("content-security-policy")!, /'wasm-unsafe-eval'/);
    assert.match(
      entryRes.headers.get("content-security-policy")!,
      new RegExp(`worker-src ${assetBaseUrl.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} blob:`),
    );
    const servedEntryHtml = await entryRes.text();
    assert.ok(servedEntryHtml.includes("__morphzCognitiveDocument"));
    assert.ok(servedEntryHtml.includes("./app.js"));

    const jsRes = await fetch(`${assetBaseUrl}ui/app.js`, { headers: opaqueHeaders });
    assert.equal(jsRes.status, 200);
    assert.equal(jsRes.headers.get("content-security-policy"), null);
    assert.equal(await jsRes.text(), appJs);

    const wasmRes = await fetch(`${assetBaseUrl}ui/engine.wasm`, { headers: opaqueHeaders });
    assert.equal(wasmRes.status, 200);
    assert.equal(wasmRes.headers.get("content-type"), "application/wasm");
    assert.deepEqual(new Uint8Array(await wasmRes.arrayBuffer()), wasmBytes);

    // Security rejections
    const evilOriginRes = await fetch(`${assetBaseUrl}ui/app.js`, {
      headers: { Origin: "https://evil.example" },
    });
    assert.equal(evilOriginRes.status, 403);

    const rawStatus = (assetPath: string) =>
      new Promise<number>((resolve, reject) => {
        const target = new URL(host.origin);
        const req = httpRequest(
          {
            hostname: target.hostname,
            port: target.port,
            path: `${cognitiveAppAssetsPrefix}${assetToken}/${assetPath}`,
            method: "GET",
            headers: opaqueHeaders,
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on("error", reject);
        req.end();
      });
    assert.equal(await rawStatus("ui/%2e%2e/secret.txt"), 404);
    assert.equal(await rawStatus("ui/a//b"), 400);
    assert.equal(await rawStatus("ui/a%5cb"), 400);

    const bogusTokenRes = await fetch(
      `${host.origin}${cognitiveAppAssetsPrefix}${"0".repeat(64)}/ui/index.html`,
      { headers: opaqueHeaders },
    );
    assert.equal(bogusTokenRes.status, 404);

    // Closing the view revokes its asset token immediately
    await host.client.call(
      "cognitive-app-views.close",
      {
        viewId: launched.receipt.viewId,
        expectedViewRevision: launched.receipt.viewRevision,
        expectedBindingRevision: launched.receipt.bindingRevision,
        commandId: "cmd_phase1a_close",
      },
      host.opts,
    );
    const revokedRes = await fetch(`${assetBaseUrl}ui/index.html`, {
      headers: opaqueHeaders,
    });
    assert.equal(revokedRes.status, 404);
  } finally {
    await host.close();
  }
});

test("Phase 1A (2): single-file inline HTML accepts 1.5 MB and rejects >4 MB", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-phase1a-inline-"));
  const host = await startAuthenticatedHost(dir);
  try {
    const manifest = baseManifest({
      id: "example.phase1a-large-inline",
      ui: {
        packageVersion: "1.0.0",
        sha256: "a".repeat(64),
        entry: "ui/index.html",
        mode: "inline",
      },
    });
    const bigHtml = `<!doctype html><html><body>${"a".repeat(1_500_000)}</body></html>`;
    const installed = (await host.client.call(
      "cognitive-app-sdk.package.install",
      {
        format: "morphz-cognitive-app-package/v1",
        appId: manifest.id,
        version: manifest.version,
        manifest,
        assets: [assetEntry("ui/index.html", "text/html; charset=utf-8", bigHtml)],
      },
      host.opts,
    )) as { registeredInCatalog: boolean };
    assert.equal(installed.registeredInCatalog, true);

    const overHtml = `<!doctype html><html><body>${"a".repeat(4_000_001)}</body></html>`;
    await assert.rejects(
      host.client.call(
        "cognitive-app-sdk.package.install",
        {
          format: "morphz-cognitive-app-package/v1",
          appId: "example.phase1a-too-big",
          version: "1.0.0",
          manifest: baseManifest({
            id: "example.phase1a-too-big",
            ui: {
              packageVersion: "1.0.0",
              sha256: "a".repeat(64),
              entry: "ui/index.html",
              mode: "inline",
            },
          }),
          assets: [assetEntry("ui/index.html", "text/html; charset=utf-8", overHtml)],
        },
        host.opts,
      ),
    );
  } finally {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Phase 1A (3 & 5): v1.1 oneOf/$ref + workspace scope + withProjectedObjects wire receipt", async () => {
  const manifest = baseManifest({
    id: "example.phase1a-ops",
    ui: null,
    runtimeMode: "remote-https",
    operations: [
      {
        id: "items.update",
        title: "Update Item",
        description: "Updates an item with oneOf/$ref schema at workspace scope.",
        effect: "write",
        scope: "workspace",
        inputSchema: {
          $defs: {
            textPatch: {
              type: "object",
              properties: {
                kind: { type: "string", enum: ["text"] },
                value: { type: "string" },
              },
              required: ["kind", "value"],
              additionalProperties: false,
            },
          },
          oneOf: [
            { $ref: "#/$defs/textPatch" },
            {
              type: "object",
              properties: {
                kind: { type: "string", enum: ["flag"] },
                enabled: { type: "boolean" },
              },
              required: ["kind", "enabled"],
              additionalProperties: false,
            },
          ],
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
        handler: async () =>
          withProjectedObjects({ ok: true }, [
            {
              objectId: "doc-1",
              versionRef: "v1",
              kind: "document",
              title: "Projected Doc",
            },
          ]),
      },
    ],
  });

  const authority = {
    appId: manifest.id,
    version: manifest.version,
    definitionHash: app.definitionHash,
    instanceId: "inst-1",
    serviceId: manifest.id,
    dataAuthorityId: manifest.id,
  };
  const baseInvocation = {
    protocol: "morphz-domain/v1" as const,
    delegation: {
      issuer: "morphz-host",
      expiresAt: "2030-01-01T00:00:00.000Z",
      purpose: "invoke" as const,
      authority,
      actor: {
        kind: "human" as const,
        tenantId: "tenant-1",
        principalId: "alice",
        actantId: "alice-human",
        source: { kind: "human" as const },
      },
      projectId: "proj-1",
      operationId: "items.update",
      resources: [],
      command: {
        commandId: "cmd_proj_1",
        requestHash: "0".repeat(64),
      },
    },
    parameters: { kind: "text", value: "hello" },
  };
  const reqHash = sha256(
    canonicalInvokeIdentityBytes(baseInvocation, "write", "workspace"),
  );
  const reply = await app.handleRequest("invoke", {
    ...baseInvocation,
    delegation: {
      ...baseInvocation.delegation,
      command: {
        commandId: "cmd_proj_1",
        requestHash: reqHash,
      },
    },
  });
  assert.equal(reply.status, 200);
  const parsed = parseInvokeResponse(reply.body, "write", {
    authority,
    actor: baseInvocation.delegation.actor,
    projectId: "proj-1",
    commandId: "cmd_proj_1",
    operationId: "items.update",
    requestHash: reqHash,
  });
  assert.ok("status" in parsed && parsed.status === "committed");
  assert.deepEqual(parsed.objects, [
    {
      objectId: "doc-1",
      versionRef: "v1",
      kind: "document",
      title: "Projected Doc",
    },
  ]);
});

test("Phase 1A (4): v1.1 extended saveState allows <=4 KiB nested JSON and rejects forbidden top keys & >4 KiB; v1 stays strict", () => {
  const validExtended = {
    object: { objectId: "book-1", versionRef: "v3" },
    view: "chapter",
    panel: { scrollTop: 420, tabs: ["toc", "notes"] },
  };
  assert.deepEqual(parseViewNavigationState(validExtended, true), validExtended);

  // Over 4 KiB rejected
  assert.throws(() =>
    parseViewNavigationState({ padding: "x".repeat(4100) }, true),
  );
  // Forbidden top-level keys rejected
  for (const key of ["body", "draft", "content", "raw", "secret"]) {
    assert.throws(() => parseViewNavigationState({ [key]: "leak" }, true));
  }
  // v1 remains strict { object?, view? }
  assert.throws(() => parseViewNavigationState({ panel: { a: 1 } }, false));
});

test("Phase 1A (6): chunked objects/read (entries + text slice) and native-resource-read host:morphz-apps forwarding", async () => {
  const authority = {
    appId: "example.phase1a-reader",
    version: "1.0.0",
    definitionHash: "b".repeat(64),
    instanceId: "inst-1",
    serviceId: "example.phase1a-reader",
    dataAuthorityId: "example.phase1a-reader",
  };
  const entriesResponse = parseObjectReadResponse({
    protocol: "morphz-domain/v1",
    authority,
    object: { objectId: "book-1", versionRef: "v1" },
    kind: "book",
    title: "Demo Book",
    content: {
      format: "entries",
      entries: [
        { id: "ch1", title: "Chapter 1" },
        { id: "ch2", title: "Chapter 2" },
      ],
      offset: 0,
      hasMore: true,
      totalEntries: 294,
    },
  });
  assert.equal(entriesResponse.content.format, "entries");
  assert.ok(domainObjectContentBytes(entriesResponse.content) > 0);

  const textResponse = parseObjectReadResponse({
    protocol: "morphz-domain/v1",
    authority,
    object: { objectId: "book-1", versionRef: "v1" },
    kind: "book",
    title: "Demo Book",
    content: {
      format: "text",
      text: "Hello chunk",
      offset: 10,
      end: 21,
      totalCharacters: 1000,
      hasMore: true,
    },
  });
  assert.equal(textResponse.content.format, "text");

  const capturedInputs: Array<Record<string, unknown>> = [];
  const fakeDomain = {
    authority: {
      withInvocation: async (
        _route: unknown,
        fn: (
          actor: unknown,
          source: unknown,
          identity: unknown,
          authorizeAction: undefined,
        ) => Promise<unknown>,
      ) =>
        fn(
          { credential: "c" },
          { projectId: "proj-1", kind: "input", inputId: "inp-1" },
          {},
          undefined,
        ),
    },
    cognitiveApps: {
      readObject: async (_actor: unknown, input: Record<string, unknown>) => {
        capturedInputs.push(input);
        return input.view === "entries" ? entriesResponse : textResponse;
      },
    },
  } as unknown as Parameters<typeof readResource>[0];

  const locatorId = JSON.stringify({
    appId: authority.appId,
    version: authority.version,
    connectionId: "conn-1",
    object: { objectId: "book-1", versionRef: "v1" },
  });
  const baseRoute = {
    tenantId: "t1",
    principalId: "alice",
    actantId: "alice-human",
    projectId: "proj-1",
  } as unknown as Parameters<typeof readResource>[1];
  const baseScope = {
    platform: true,
    projectId: "proj-1",
    platformSource: "input",
    inputId: "inp-1",
  } as unknown as Parameters<typeof readResource>[2];

  const entriesReq: NativeRead = {
    protocol: 1,
    ref: { source: "host:morphz-apps", id: locatorId },
    view: "entries",
    select: { limit: 2 },
    cursor: null,
  };
  await readResource(fakeDomain, baseRoute, baseScope, entriesReq);
  assert.equal(capturedInputs[0]?.view, "entries");
  assert.equal(capturedInputs[0]?.limit, 2);

  const textReq: NativeRead = {
    protocol: 1,
    ref: { source: "host:morphz-apps", id: locatorId },
    view: "text",
    select: { entry: "ch1", offset: 10, limit: 11 },
    cursor: null,
  };
  await readResource(fakeDomain, baseRoute, baseScope, textReq);
  assert.equal(capturedInputs[1]?.view, "text");
  assert.equal(capturedInputs[1]?.entry, "ch1");
  assert.equal(capturedInputs[1]?.offset, 10);
  assert.equal(capturedInputs[1]?.limit, 11);
});

test("Phase 1A (7): cognitive-browser-router forwards compose.quotes, openObject.locator and readObject chunk params", async () => {
  const manifest = baseManifest({
    id: "example.phase1a-router",
    version: "1.0.0",
    ui: {
      packageVersion: "1.0.0",
      sha256: "a".repeat(64),
      entry: "ui/index.html",
      mode: "inline",
    },
  });
  const hash = "d".repeat(64);
  const authority = {
    appId: manifest.id,
    version: manifest.version,
    definitionHash: hash,
    instanceId: "inst-1",
    serviceId: manifest.id,
    dataAuthorityId: manifest.id,
  };
  const uiSource = parseCognitiveAppViewResponse("readUi", {
    view: {
      id: "view-1",
      workspaceId: "proj-1",
      applicationId: manifest.id,
      applicationVersion: manifest.version,
      revision: 1,
      state: {},
      status: "open",
      createdAt: "2026-10-05T00:00:00.000Z",
      updatedAt: "2026-10-05T00:00:00.000Z",
    },
    binding: {
      appId: manifest.id,
      version: manifest.version,
      instanceId: "inst-1",
      serviceId: manifest.id,
      dataAuthorityId: manifest.id,
      viewId: "view-1",
      projectId: "proj-1",
      connectionId: "conn-1",
      revision: 1,
      viewRevision: 1,
      createdAt: "2026-10-05T00:00:00.000Z",
      updatedAt: "2026-10-05T00:00:00.000Z",
    },
    manifest: {
      format: "morphz-app/v1",
      id: manifest.id,
      version: manifest.version,
      title: manifest.title,
      description: manifest.description,
      icon: manifest.icon,
      harness: null,
      permissions: ["input.compose"],
      ui: { type: "sandbox", html: "<html></html>" },
    },
    definition: manifest,
    authority,
    grantRevision: 1,
    connectionRevision: 1,
  });

  const forwardedCalls: Array<{ method: string; params: unknown }> = [];
  let openedPayload: unknown;
  let composedPayload: unknown;

  const router = createCognitiveBrowserRouter(uiSource, {
    call: async (method, params) => {
      forwardedCalls.push({ method, params });
      if (method === "cognitive-app-views.read-ui") return uiSource;
      if (method === "cognitive-apps.read-object") {
        return {
          protocol: "morphz-domain/v1",
          authority,
          object: { objectId: "obj-1", versionRef: "v1" },
          kind: "book",
          title: "Router Book",
          content: {
            format: "text",
            text: "Chunk body",
            offset: 120,
            end: 130,
            totalCharacters: 1000,
            hasMore: true,
          },
        };
      }
      return { ok: true };
    },
    openObject: async (payload) => {
      openedPayload = payload;
      return { opened: true, object: payload.object };
    },
    compose: async (payload) => {
      composedPayload = payload;
      return { prepared: true };
    },
  });

  const ctx = parseBrowserContext(
    router.context({
      active: true,
      theme: { appearance: "dark", accent: "cyan" },
      presentation: { mode: "workspace", returnControl: null },
    }),
  );
  const signal = new AbortController().signal;

  await router.request(
    parseBrowserRequest(
      {
        method: "readObject",
        object: { objectId: "obj-1", versionRef: "v1" },
        maxBytes: 65536,
        view: "text",
        entry: "ch-2",
        offset: 120,
        limit: 500,
      },
      ctx,
    ),
    ctx,
    signal,
  );
  const readCall = forwardedCalls.find((c) => c.method === "cognitive-apps.read-object");
  assert.ok(readCall);
  assert.equal((readCall.params as Record<string, unknown>).view, "text");
  assert.equal((readCall.params as Record<string, unknown>).entry, "ch-2");
  assert.equal((readCall.params as Record<string, unknown>).offset, 120);
  assert.equal((readCall.params as Record<string, unknown>).limit, 500);

  await router.request(
    parseBrowserRequest(
      {
        method: "openObject",
        object: { objectId: "obj-1", versionRef: "v1" },
        locator: { chapter: "ch-2", offset: 42 },
      },
      ctx,
    ),
    ctx,
    signal,
  );
  assert.deepEqual((openedPayload as { locator: unknown }).locator, {
    chapter: "ch-2",
    offset: 42,
  });

  await router.request(
    parseBrowserRequest(
      {
        method: "compose",
        text: "Explain this passage",
        quotes: [
          {
            id: "q1",
            text: "初，命晋大夫魏斯、赵籍、韩虔为诸侯。",
            label: "卷一",
            object: { objectId: "obj-1", versionRef: "v1" },
            locator: { chapter: "ch-1", offset: 0 },
          },
        ],
      },
      ctx,
    ),
    ctx,
    signal,
  );
  assert.equal((composedPayload as { quotes: Array<{ label: string }> }).quotes[0]!.label, "卷一");
});

test("Phase 1A (8): Platform SQLite v31 -> v32 migration preserves existing rows and permits 1.5 MB app_ui_packages", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-phase1a-mig-"));
  const dbPath = join(dir, "platform.sqlite");
  try {
    const v31Sql = platformSchemaSql
      .split("\n\n-- BEGIN cognitive-app-blobs-v33")[0]!
      .replace(
        "byte_length BIGINT NOT NULL CHECK (byte_length BETWEEN 1 AND 4000000)",
        "byte_length BIGINT NOT NULL CHECK (byte_length BETWEEN 1 AND 1000000)",
      );
    const v31Hash = schemaHash(v31Sql);
    assert.equal(
      v31Hash,
      "2388fc825aa8d9740a0bb3c89a64699239b001c2a97fb1e7a09b576d39c6bb36",
    );
    const raw = new DatabaseSync(dbPath);
    raw.exec(
      "CREATE TABLE platform_schema_version (version BIGINT PRIMARY KEY CHECK(version > 0), schema_sha256 TEXT NOT NULL)",
    );
    raw.exec(v31Sql);
    raw
      .prepare(
        "INSERT INTO platform_schema_version(version, schema_sha256) VALUES(31, ?)",
      )
      .run(v31Hash);
    const now = "2026-10-05T00:00:00.000Z";
    raw
      .prepare("INSERT INTO tenants(tenant_id, created_at) VALUES('t1', ?)")
      .run(now);
    raw
      .prepare(
        "INSERT INTO app_installations(tenant_id, app_id, installation_id, state, installed_at) VALUES('t1', 'example.old', 'inst_1', 'active', ?)",
      )
      .run(now);
    raw
      .prepare(
        "INSERT INTO app_ui_packages(tenant_id, app_id, package_version, installed_by_principal_id, manifest_header, store_id, artifact_id, artifact_revision, sha256, byte_length, installed_at) VALUES('t1', 'example.old', '1.0.0', 'alice', '{}', 'store_1', 'art_1', 1, ?, 1000, ?)",
      )
      .run("a".repeat(64), now);
    assert.throws(() =>
      raw
        .prepare(
          "INSERT INTO app_ui_packages(tenant_id, app_id, package_version, installed_by_principal_id, manifest_header, store_id, artifact_id, artifact_revision, sha256, byte_length, installed_at) VALUES('t1', 'example.old', '1.1.0', 'alice', '{}', 'store_1', 'art_2', 1, ?, 1500000, ?)",
        )
        .run("b".repeat(64), now),
    );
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
    const oldRow = after
      .prepare(
        "SELECT byte_length FROM app_ui_packages WHERE app_id = 'example.old' AND package_version = '1.0.0'",
      )
      .get() as { byte_length: number };
    assert.equal(oldRow.byte_length, 1000);
    after
      .prepare(
        "INSERT INTO app_ui_packages(tenant_id, app_id, package_version, installed_by_principal_id, manifest_header, store_id, artifact_id, artifact_revision, sha256, byte_length, installed_at) VALUES('t1', 'example.old', '1.1.0', 'alice', '{}', 'store_1', 'art_2', 1, ?, 1500000, ?)",
      )
      .run("b".repeat(64), now);
    after.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
