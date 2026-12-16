import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAppServer } from "../apps/service/src/http.js";
import { openApplicationDomainsHost } from "../packages/application/src/application-domains-host.js";
import { WorkspaceStore } from "../packages/application/src/store.js";
import { HttpApplicationClient } from "../packages/core/src/http-application-client.js";
import { ApplicationRequestError } from "../packages/core/src/application-api.js";
import { parseCognitiveAppDefinition } from "../packages/cognitive-app-sdk/src/protocol.js";
import { parseCognitiveAppUninstalled } from "../packages/core/src/cognitive-app-api.js";
import { withViewTransport } from "./fixtures/cognitive-app-view-transport-fixture.js";

test("apps.uninstall removes ui-only package, closes open views, blocks core/cognitive apps, and supports exact reinstall", async () => {
  const directory = mkdtempSync(join(tmpdir(), "morphz-ui-uninstall-"));
  const workspace = new WorkspaceStore(join(directory, "workspace.sqlite"));
  let domains:
    | Awaited<ReturnType<typeof openApplicationDomainsHost>>
    | undefined;
  let server: ReturnType<typeof createAppServer> | undefined;
  try {
    domains = await openApplicationDomainsHost(directory, workspace);
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const port = (probe.address() as { port: number }).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    server = createAppServer(workspace, {
      port,
      webRoot: "/nonexistent",
      platformWork: domains.work,
      platformDocuments: domains.content,
      uiPackages: domains.uiPackages,
      cognitiveApps: domains.cognitiveApps,
    });
    await new Promise<void>((resolve) =>
      server!.listen(port, "127.0.0.1", resolve),
    );
    const origin = `http://127.0.0.1:${port}`;
    const client = new HttpApplicationClient(origin);
    const boot = (await client.call("platform.bootstrap")) as {
      csrfToken: string;
    };
    const callOptions = { identityGeneration: boot.csrfToken };
    const spaces = (await client.call(
      "spaces.ensure",
      undefined,
      callOptions,
    )) as { deskId: string };
    const manifest = JSON.parse(
      readFileSync("examples/applications/scratchpad.json", "utf8"),
    );

    // Install legacy ui-only package and open a view in desk.
    await client.call(
      "apps.install",
      { commandId: randomUUID(), manifest },
      callOptions,
    );
    const listedBefore = (await client.call(
      "apps.list",
      undefined,
      callOptions,
    )) as Array<{ header: { id: string; version: string } }>;
    assert.equal(
      listedBefore.some((e) => e.header.id === manifest.id),
      true,
    );

    const view = (await client.call(
      "app-views.launch",
      {
        commandId: randomUUID(),
        projectId: spaces.deskId,
        appId: manifest.id,
        packageVersion: manifest.version,
        state: {},
      },
      callOptions,
    )) as { id: string };
    const viewsBefore = (await client.call(
      "app-views.list",
      undefined,
      callOptions,
    )) as Array<{ id: string }>;
    assert.equal(viewsBefore.some((v) => v.id === view.id), true);

    // Reject morphz.* built-ins.
    await assert.rejects(
      client.call(
        "apps.uninstall",
        {
          commandId: randomUUID(),
          appId: "morphz.dialogue",
          version: "1.0.0",
        },
        callOptions,
      ),
      (err: unknown) =>
        err instanceof ApplicationRequestError && err.status === 403,
    );

    // Uninstall ui-only package and verify replay idempotency.
    const uninstallCommandId = randomUUID();
    const uninstalled = await client.call(
      "apps.uninstall",
      {
        commandId: uninstallCommandId,
        appId: manifest.id,
        version: manifest.version,
      },
      callOptions,
    );
    assert.equal(uninstalled, `${manifest.id}@${manifest.version}`);
    const replayed = await client.call(
      "apps.uninstall",
      {
        commandId: uninstallCommandId,
        appId: manifest.id,
        version: manifest.version,
      },
      callOptions,
    );
    assert.equal(replayed, uninstalled);

    const listedAfter = (await client.call(
      "apps.list",
      undefined,
      callOptions,
    )) as Array<{ header: { id: string } }>;
    assert.equal(
      listedAfter.some((e) => e.header.id === manifest.id),
      false,
    );
    const viewsAfter = (await client.call(
      "app-views.list",
      undefined,
      callOptions,
    )) as Array<{ id: string }>;
    assert.equal(viewsAfter.some((v) => v.id === view.id), false);

    // Re-installing identical bytes succeeds, whereas altered HTML for the same version is rejected.
    const altered = structuredClone(manifest);
    altered.ui.html = "<!doctype html><h1>Modified</h1>";
    await assert.rejects(
      client.call(
        "apps.install",
        { commandId: randomUUID(), manifest: altered },
        callOptions,
      ),
    );
    await client.call(
      "apps.install",
      { commandId: randomUUID(), manifest },
      callOptions,
    );
    const listedReinstalled = (await client.call(
      "apps.list",
      undefined,
      callOptions,
    )) as Array<{ header: { id: string } }>;
    assert.equal(
      listedReinstalled.some((e) => e.header.id === manifest.id),
      true,
    );
  } finally {
    await new Promise<void>((resolve) =>
      server ? server.close(() => resolve()) : resolve(),
    );
    await domains?.close();
    workspace.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("cognitive-apps.uninstall removes registration, disables active grant/connection, closes bound views, preserves immutable audit rows, and supports reinstall", async () => {
  await withViewTransport("sqlite", async (f) => {
    const callOptions = { identityGeneration: f.httpCsrf };

    // Launch cognitive UI view first so we verify view closure.
    const launched = (await f.client.call(
      "cognitive-app-views.launch",
      f.launch,
      callOptions,
    )) as { receipt: { viewId: string } };
    assert.ok(launched.receipt.viewId);

    // Uninstall UI cognitive app via HTTP and check Remote replay idempotency.
    const uninstallId = randomUUID();
    const res = parseCognitiveAppUninstalled(
      await f.client.call(
        "cognitive-apps.uninstall",
        {
          commandId: uninstallId,
          appId: f.input.definition.id,
          version: f.input.definition.version,
          expectedDefinitionHash: f.installed.definitionHash,
        },
        callOptions,
      ),
    );
    assert.equal(res.uninstalled, true);
    assert.equal(res.appId, f.input.definition.id);

    const replay = parseCognitiveAppUninstalled(
      await f.remote.call(
        "cognitive-apps.uninstall",
        {
          commandId: uninstallId,
          appId: f.input.definition.id,
          version: f.input.definition.version,
          expectedDefinitionHash: f.installed.definitionHash,
        },
        { identityGeneration: f.remoteCsrf },
      ),
    );
    assert.deepEqual(replay, res);

    // Removed from human's catalog; grant and orphaned connection are disabled; immutable version retained.
    const catalogAfter = (await f.client.call(
      "cognitive-apps.list",
      { appId: f.input.definition.id, limit: 100 },
      callOptions,
    )) as {
      versions: unknown[];
      connections: Array<{ connectionId: string; state: string }>;
    };
    assert.equal(catalogAfter.versions.length, 0);
    assert.equal(catalogAfter.connections[0]?.state, "disabled");

    const grants = await f.q.all<{ state: string }>(
      "SELECT state FROM cognitive_app_grants WHERE app_id=? AND version=?",
      [f.input.definition.id, f.input.definition.version],
    );
    assert.equal(grants[0]?.state, "disabled");

    const viewRows = await f.q.all<{ status: string }>(
      "SELECT status FROM app_view_instances WHERE view_id=?",
      [launched.receipt.viewId],
    );
    assert.equal(viewRows[0]?.status, "closed");

    const versions = await f.q.all(
      "SELECT * FROM cognitive_app_versions WHERE app_id=? AND version=?",
      [f.input.definition.id, f.input.definition.version],
    );
    assert.equal(versions.length, 1);

    // Uninstalled cognitive app must not leak into ui-only list (listUiPackages marks it cognitive).
    const uiList = await f.platform.listUiPackages({ credential: "setup-bob" });
    const pkg = uiList.find((e) => e.appId === f.input.definition.id);
    if (pkg) assert.ok(pkg.cognitive);

    // Re-registering the version originally installed by Alice restores registration for Bob.
    await f.client.call(
      "cognitive-apps.install",
      {
        mode: "register-installed",
        commandId: randomUUID(),
        appId: f.input.definition.id,
        version: f.input.definition.version,
        definitionHash: f.installed.definitionHash,
      },
      callOptions,
    );
    const catalogRestored = (await f.client.call(
      "cognitive-apps.list",
      { appId: f.input.definition.id, limit: 100 },
      callOptions,
    )) as { versions: Array<{ appId: string; version: string }> };
    assert.equal(catalogRestored.versions.length, 1);

    // Self-installed UI cognitive app can be uninstalled and reinstalled from the exact same files.
    const selfManifest = {
      ...f.input.manifest,
      id: "example.self-notes",
      title: "个人便笺",
    };
    const selfDefinition = parseCognitiveAppDefinition({
      ...f.input.definition,
      id: selfManifest.id,
      title: selfManifest.title,
    });
    const selfInstalled = (await f.client.call(
      "cognitive-apps.install",
      {
        commandId: randomUUID(),
        definition: selfDefinition,
        manifest: selfManifest,
      },
      callOptions,
    )) as { appId: string; version: string; definitionHash: string };
    await f.client.call(
      "cognitive-apps.uninstall",
      {
        commandId: randomUUID(),
        appId: selfInstalled.appId,
        version: selfInstalled.version,
        expectedDefinitionHash: selfInstalled.definitionHash,
      },
      callOptions,
    );
    await f.client.call(
      "cognitive-apps.install",
      {
        commandId: randomUUID(),
        definition: selfDefinition,
        manifest: selfManifest,
      },
      callOptions,
    );
    const selfRestored = (await f.client.call(
      "cognitive-apps.list",
      { appId: selfManifest.id, limit: 100 },
      callOptions,
    )) as { versions: Array<{ appId: string; version: string }> };
    assert.equal(selfRestored.versions.length, 1);

    // Headless cognitive app install & uninstall also works cleanly.
    const headlessDef = parseCognitiveAppDefinition({
      ...f.input.definition,
      id: "example.headless-notes",
      version: "1.0.0",
      title: "无界面认知应用",
      ui: null,
    });
    const headlessInstalled = (await f.client.call(
      "cognitive-apps.install",
      { definition: headlessDef },
      callOptions,
    )) as { appId: string; version: string; definitionHash: string };
    const headlessUninstalled = parseCognitiveAppUninstalled(
      await f.client.call(
        "cognitive-apps.uninstall",
        {
          commandId: randomUUID(),
          appId: headlessInstalled.appId,
          version: headlessInstalled.version,
          expectedDefinitionHash: headlessInstalled.definitionHash,
        },
        callOptions,
      ),
    );
    assert.equal(headlessUninstalled.uninstalled, true);
    const catalogHeadlessAfter = (await f.client.call(
      "cognitive-apps.list",
      { appId: headlessDef.id, limit: 100 },
      callOptions,
    )) as { versions: unknown[] };
    assert.equal(catalogHeadlessAfter.versions.length, 0);
  });
});
