import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createAppServer } from "../apps/service/src/http.js";
import { IdentityCenter } from "../apps/service/src/identity.js";
import { openApplicationDomainsHost } from "../packages/application/src/application-domains-host.js";
import { WorkspaceStore } from "../packages/application/src/store.js";
import {
  parseCognitiveAppCatalog,
  parseCognitiveAppUninstalled,
} from "../packages/core/src/cognitive-app-api.js";
import { parseCognitiveAppViewResponse } from "../packages/core/src/cognitive-app-view-api.js";
import { HttpApplicationClient } from "../packages/core/src/http-application-client.js";
import { packCognitiveAppDir } from "../apps/cli/src/app-commands.js";

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>((r) => probe.close(() => r()));
  return port;
}

async function startHost(
  dir: string,
  options: {
    bundledCognitiveApps?: "default" | false;
    identityMembers?: Array<{ principalId: string; actantId: string; token: string }>;
  } = {},
) {
  const workspace = new WorkspaceStore(join(dir, "workspace.sqlite"), {
    mode: "transport",
  });
  const identity = options.identityMembers
    ? new IdentityCenter(
        workspace,
        {
          version: 1,
          members: options.identityMembers.map((m) => ({
            principalId: m.principalId,
            actantId: m.actantId,
            enabled: true,
            loginTokenHash: createHash("sha256").update(m.token).digest("hex"),
          })),
        },
        Date.now,
        options.identityMembers.map((m, idx) => ({
          principalId: m.principalId,
          actantId: m.actantId,
          name: `成员${idx + 1}`,
          projectIds: [],
          enabled: true,
        })),
      )
    : undefined;
  const domains = await openApplicationDomainsHost(dir, workspace, identity, {
    ...(options.bundledCognitiveApps !== undefined
      ? { bundledCognitiveApps: options.bundledCognitiveApps }
      : {}),
  });
  const port = await freePort();
  const server = createAppServer(workspace, {
    port,
    webRoot: "/nonexistent",
    identity,
    uiPackages: domains.uiPackages,
    cognitiveApps: domains.cognitiveApps,
    platformWork: domains.work,
    platformDocuments: domains.content,
    workspaceChanges: domains.workspaceChanges,
  });
  await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${port}`;
  return {
    workspace,
    domains,
    server,
    identity,
    origin,
    async close() {
      await new Promise<void>((r) => server.close(() => r()));
      await domains.close();
      workspace.close();
    },
  };
}

async function loginCookie(origin: string, token: string): Promise<string> {
  const res = await fetch(`${origin}/api/identity/login`, {
    method: "POST",
    headers: { Origin: origin, "content-type": "application/json" },
    body: JSON.stringify({ token }),
  });
  assert.equal(res.status, 200);
  const rawCookie = res.headers.get("set-cookie");
  assert.ok(rawCookie, "expected login set-cookie");
  return rawCookie.split(";")[0]!;
}

test("bundled io.morphz.sharing: 默认自动预置、幂等重启、卸载不复活、停用不重开、重新导入可恢复", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-bundled-sharing-"));
  let host: Awaited<ReturnType<typeof startHost>> | undefined;
  try {
    // 1. First boot with bundledCognitiveApps: "default"
    host = await startHost(dir, { bundledCognitiveApps: "default" });
    const client1 = new HttpApplicationClient(host.origin);
    const boot1 = (await client1.call("platform.bootstrap")) as {
      csrfToken: string;
    };
    const opts1 = { identityGeneration: boot1.csrfToken };

    const catalog1 = parseCognitiveAppCatalog(
      await client1.call("cognitive-apps.list", { limit: 20 }, opts1),
    );
    const sharing1 = catalog1.versions.find(
      (v) => v.appId === "io.morphz.sharing",
    );
    assert.ok(sharing1, "io.morphz.sharing must be auto-provisioned");
    assert.equal(sharing1.version, "1.0.7");
    assert.equal(sharing1.format, "morphz-cognitive-app/v1.1");
    assert.equal(sharing1.runtimeMode, "sandbox-only");
    assert.equal(sharing1.trustTier, "air-gapped");
    assert.ok(
      sharing1.iconImage?.startsWith("data:image/png;base64,"),
      "bundled sharing app must include PNG iconImage",
    );
    assert.equal(sharing1.grant?.state, "active");
    assert.equal(sharing1.grant?.revision, 1);

    const conn1 = catalog1.connections.find(
      (c) => c.appId === "io.morphz.sharing" && c.serviceId === "morphz-sandbox",
    );
    assert.ok(conn1);
    assert.equal(conn1.state, "active");
    assert.equal(conn1.revision, 1);

    const policy = (await client1.call(
      "cognitive-app-sdk.trust-policy.get",
      { appId: "io.morphz.sharing" },
      opts1,
    )) as { trustTier: string; conversationReadTier: string; allowMemoryRead: boolean };
    assert.equal(policy.trustTier, "air-gapped");
    assert.equal(policy.conversationReadTier, "none");
    assert.equal(policy.allowMemoryRead, false);

    // Launch and readUi work out of the box without manual upload.
    const spaces = (await client1.call("spaces.ensure", undefined, opts1)) as {
      deskId: string;
    };
    const launched = parseCognitiveAppViewResponse(
      "launch",
      await client1.call(
        "cognitive-app-views.launch",
        {
          projectId: spaces.deskId,
          appId: sharing1.appId,
          version: sharing1.version,
          connectionId: conn1.connectionId,
          expectedDefinitionHash: sharing1.definitionHash,
          expectedGrantRevision: sharing1.grant!.revision,
          expectedConnectionRevision: conn1.revision,
          commandId: "cmd_bundled_launch_1",
          expectedViewRevision: 0,
          expectedBindingRevision: 0,
        },
        opts1,
      ),
    );
    const ui = parseCognitiveAppViewResponse(
      "readUi",
      await client1.call(
        "cognitive-app-views.read-ui",
        {
          viewId: launched.receipt.viewId,
          expectedViewRevision: launched.receipt.viewRevision,
          expectedBindingRevision: launched.receipt.bindingRevision,
        },
        opts1,
      ),
    );
    assert.equal(ui.definition.id, "io.morphz.sharing");
    assert.equal(ui.manifest.ui.type, "sandbox");
    assert.ok(ui.manifest.ui.html.includes('<style data-inlined-from="ui/app.css">'));
    assert.ok(ui.manifest.ui.html.includes('<script data-inlined-from="ui/app.js">'));

    await host.close();

    // 2. Restart idempotency: same definitionHash, grant revision 1, connection revision 1
    host = await startHost(dir, { bundledCognitiveApps: "default" });
    const client2 = new HttpApplicationClient(host.origin);
    const boot2 = (await client2.call("platform.bootstrap")) as {
      csrfToken: string;
    };
    const opts2 = { identityGeneration: boot2.csrfToken };
    const catalog2 = parseCognitiveAppCatalog(
      await client2.call("cognitive-apps.list", { limit: 20 }, opts2),
    );
    assert.deepEqual(catalog2, catalog1);

    // 3. Disable grant -> restart keeps grant disabled
    await client2.call(
      "cognitive-apps.grant",
      {
        appId: sharing1.appId,
        version: sharing1.version,
        expectedRevision: 1,
        state: "disabled",
      },
      opts2,
    );
    await host.close();

    host = await startHost(dir, { bundledCognitiveApps: "default" });
    const client3 = new HttpApplicationClient(host.origin);
    const boot3 = (await client3.call("platform.bootstrap")) as {
      csrfToken: string;
    };
    const opts3 = { identityGeneration: boot3.csrfToken };
    const catalog3 = parseCognitiveAppCatalog(
      await client3.call("cognitive-apps.list", { limit: 20 }, opts3),
    );
    const sharing3 = catalog3.versions.find(
      (v) => v.appId === "io.morphz.sharing",
    );
    assert.ok(sharing3);
    assert.equal(sharing3.grant?.state, "disabled");
    assert.equal(sharing3.grant?.revision, 2);

    // 4. Uninstall -> restart does NOT resurrect
    const uninstalled = parseCognitiveAppUninstalled(
      await client3.call(
        "cognitive-apps.uninstall",
        {
          commandId: randomUUID(),
          appId: sharing3.appId,
          version: sharing3.version,
          expectedDefinitionHash: sharing3.definitionHash,
        },
        opts3,
      ),
    );
    assert.equal(uninstalled.uninstalled, true);
    await host.close();

    host = await startHost(dir, { bundledCognitiveApps: "default" });
    const client4 = new HttpApplicationClient(host.origin);
    const boot4 = (await client4.call("platform.bootstrap")) as {
      csrfToken: string;
    };
    const opts4 = { identityGeneration: boot4.csrfToken };
    const catalog4 = parseCognitiveAppCatalog(
      await client4.call("cognitive-apps.list", { limit: 20 }, opts4),
    );
    assert.equal(
      catalog4.versions.some((v) => v.appId === "io.morphz.sharing"),
      false,
      "uninstalled bundled app must not resurrect on restart",
    );

    // 5. Explicit package reinstall restores io.morphz.sharing
    const bundlePath = join(dir, "reinstall-sharing.morphzapp.json");
    packCognitiveAppDir(resolve(process.cwd(), "apps/sharing-sdk-app"), {
      outPath: bundlePath,
    });
    const bundle = JSON.parse(readFileSync(bundlePath, "utf8"));
    const reinstalled = (await client4.call(
      "cognitive-app-sdk.package.install",
      bundle,
      opts4,
    )) as { appId: string; registeredInCatalog: boolean };
    assert.equal(reinstalled.appId, "io.morphz.sharing");
    assert.equal(reinstalled.registeredInCatalog, true);
    const catalog5 = parseCognitiveAppCatalog(
      await client4.call("cognitive-apps.list", { limit: 20 }, opts4),
    );
    const sharing5 = catalog5.versions.find(
      (v) => v.appId === "io.morphz.sharing",
    );
    assert.ok(sharing5);
    assert.equal(sharing5.grant?.state, "active");
    await host.close();
    host = undefined;
  } finally {
    await host?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bundled io.morphz.sharing: 多用户团队工作区通过 spaces.ensure 各自预置且卸载相互隔离", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-bundled-team-"));
  const tokenA = "a".repeat(64);
  const tokenB = "b".repeat(64);
  try {
    const host = await startHost(dir, {
      bundledCognitiveApps: "default",
      identityMembers: [
        { principalId: "alice", actantId: "alice-human", token: tokenA },
        { principalId: "bob", actantId: "bob-human", token: tokenB },
      ],
    });
    try {
      const cookieA = await loginCookie(host.origin, tokenA);
      const cookieB = await loginCookie(host.origin, tokenB);
      const clientForCookie = (cookie: string) =>
        new HttpApplicationClient(host.origin, (input, init) => {
          const headers = new Headers(init?.headers);
          headers.set("cookie", cookie);
          return fetch(input, { ...init, headers });
        });
      const clientA = clientForCookie(cookieA);
      const clientB = clientForCookie(cookieB);

      const bootA = (await clientA.call("platform.bootstrap")) as { csrfToken: string };
      const bootB = (await clientB.call("platform.bootstrap")) as { csrfToken: string };
      const optsA = { identityGeneration: bootA.csrfToken };
      const optsB = { identityGeneration: bootB.csrfToken };

      const spacesA = (await clientA.call("spaces.ensure", undefined, optsA)) as {
        deskId: string;
      };
      const spacesB = (await clientB.call("spaces.ensure", undefined, optsB)) as {
        deskId: string;
      };

      const catalogA = parseCognitiveAppCatalog(
        await clientA.call("cognitive-apps.list", { limit: 20 }, optsA),
      );
      const catalogB = parseCognitiveAppCatalog(
        await clientB.call("cognitive-apps.list", { limit: 20 }, optsB),
      );

      const sharingA = catalogA.versions.find((v) => v.appId === "io.morphz.sharing")!;
      const sharingB = catalogB.versions.find((v) => v.appId === "io.morphz.sharing")!;
      assert.ok(sharingA && sharingB);
      assert.equal(sharingA.definitionHash, sharingB.definitionHash);
      assert.equal(sharingA.grant?.state, "active");
      assert.equal(sharingB.grant?.state, "active");

      const connA = catalogA.connections.find(
        (c) => c.appId === "io.morphz.sharing" && c.state === "active",
      )!;
      const connB = catalogB.connections.find(
        (c) => c.appId === "io.morphz.sharing" && c.state === "active",
      )!;
      assert.ok(connA && connB);
      assert.notEqual(connA.connectionId, connB.connectionId);

      // Both members can launch and readUi cleanly.
      for (const [client, opts, spaces, entry, conn, cmd] of [
        [clientA, optsA, spacesA, sharingA, connA, "cmd_team_launch_a"],
        [clientB, optsB, spacesB, sharingB, connB, "cmd_team_launch_b"],
      ] as const) {
        const launched = parseCognitiveAppViewResponse(
          "launch",
          await client.call(
            "cognitive-app-views.launch",
            {
              projectId: spaces.deskId,
              appId: entry.appId,
              version: entry.version,
              connectionId: conn.connectionId,
              expectedDefinitionHash: entry.definitionHash,
              expectedGrantRevision: entry.grant!.revision,
              expectedConnectionRevision: conn.revision,
              commandId: cmd,
              expectedViewRevision: 0,
              expectedBindingRevision: 0,
            },
            opts,
          ),
        );
        const ui = parseCognitiveAppViewResponse(
          "readUi",
          await client.call(
            "cognitive-app-views.read-ui",
            {
              viewId: launched.receipt.viewId,
              expectedViewRevision: launched.receipt.viewRevision,
              expectedBindingRevision: launched.receipt.bindingRevision,
            },
            opts,
          ),
        );
        assert.equal(ui.definition.id, "io.morphz.sharing");
      }

      // Alice uninstalling does not affect Bob.
      await clientA.call(
        "cognitive-apps.uninstall",
        {
          commandId: randomUUID(),
          appId: sharingA.appId,
          version: sharingA.version,
          expectedDefinitionHash: sharingA.definitionHash,
        },
        optsA,
      );
      const catalogAAfter = parseCognitiveAppCatalog(
        await clientA.call("cognitive-apps.list", { limit: 20 }, optsA),
      );
      const catalogBAfter = parseCognitiveAppCatalog(
        await clientB.call("cognitive-apps.list", { limit: 20 }, optsB),
      );
      assert.equal(
        catalogAAfter.versions.some((v) => v.appId === "io.morphz.sharing"),
        false,
      );
      assert.equal(
        catalogBAfter.versions.some((v) => v.appId === "io.morphz.sharing"),
        true,
      );
    } finally {
      await host.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("openApplicationDomainsHost 默认不启用 bundledCognitiveApps 时保持空目录", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-no-bundled-"));
  try {
    const host = await startHost(dir);
    try {
      const client = new HttpApplicationClient(host.origin);
      const boot = (await client.call("platform.bootstrap")) as { csrfToken: string };
      const catalog = parseCognitiveAppCatalog(
        await client.call(
          "cognitive-apps.list",
          { limit: 20 },
          { identityGeneration: boot.csrfToken },
        ),
      );
      assert.equal(catalog.versions.length, 0);
    } finally {
      await host.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bundled io.morphz.sharing: 从旧版 1.0.0 平滑升级到 1.0.7、保留私有数据并尊重停用/卸载状态", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-bundled-upgrade-"));
  let host: Awaited<ReturnType<typeof startHost>> | undefined;
  try {
    const bundle101 = JSON.parse(
      readFileSync(
        resolve(
          process.cwd(),
          "dist/bundled-apps/io.morphz.sharing.morphzapp.json",
        ),
        "utf8",
      ),
    ) as {
      appId: string;
      version: string;
      manifest: Record<string, unknown> & {
        version: string;
        ui?: Record<string, unknown>;
      };
      assets: unknown[];
    };
    const makeOldBundle = () => ({
      ...bundle101,
      version: "1.0.0",
      manifest: {
        ...bundle101.manifest,
        version: "1.0.0",
        ...(bundle101.manifest.ui
          ? { ui: { ...bundle101.manifest.ui, packageVersion: "1.0.0" } }
          : {}),
      },
    });

    // Case A: active 1.0.0 + private store data -> auto-upgrades to single active 1.0.7 keeping private store
    host = await startHost(dir, { bundledCognitiveApps: false });
    let client = new HttpApplicationClient(host.origin);
    let boot = (await client.call("platform.bootstrap")) as { csrfToken: string };
    let opts = { identityGeneration: boot.csrfToken };
    await client.call("cognitive-app-sdk.package.install", makeOldBundle(), opts);
    await host.close();

    const dbPath = join(dir, "platform.sqlite");
    const dbWrite = new DatabaseSync(dbPath);
    const seedRow = dbWrite
      .prepare(
        "SELECT tenant_id, principal_id FROM app_private_store WHERE app_id = ? LIMIT 1",
      )
      .get("io.morphz.sharing") as { tenant_id: string; principal_id: string };
    assert.ok(seedRow);
    dbWrite
      .prepare(
        "INSERT INTO app_private_store (tenant_id, app_id, principal_id, scope_key, store_key, value_json, revision, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        seedRow.tenant_id,
        "io.morphz.sharing",
        seedRow.principal_id,
        "members",
        "sample",
        JSON.stringify({ kept: true }),
        1,
        new Date().toISOString(),
      );
    dbWrite.close();

    host = await startHost(dir, { bundledCognitiveApps: "default" });
    client = new HttpApplicationClient(host.origin);
    boot = (await client.call("platform.bootstrap")) as { csrfToken: string };
    opts = { identityGeneration: boot.csrfToken };
    let catalog = parseCognitiveAppCatalog(
      await client.call("cognitive-apps.list", { limit: 20 }, opts),
    );
    let sharingVersions = catalog.versions.filter(
      (v) => v.appId === "io.morphz.sharing",
    );
    assert.equal(sharingVersions.length, 1);
    assert.equal(sharingVersions[0]!.version, "1.0.7");
    assert.equal(sharingVersions[0]!.grant?.state, "active");
    await host.close();
    host = undefined;

    const dbRead = new DatabaseSync(dbPath);
    const keptRow = dbRead
      .prepare(
        "SELECT value_json FROM app_private_store WHERE tenant_id = ? AND app_id = ? AND principal_id = ? AND scope_key = ? AND store_key = ?",
      )
      .get(
        seedRow.tenant_id,
        "io.morphz.sharing",
        seedRow.principal_id,
        "members",
        "sample",
      ) as { value_json: string } | undefined;
    dbRead.close();
    assert.ok(keptRow);
    assert.deepEqual(JSON.parse(keptRow.value_json), { kept: true });
  } finally {
    await host?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bundled io.morphz.sharing: 旧版已停用升级后保持停用、旧版已卸载升级后不复活", async () => {
  const dirDisabled = mkdtempSync(join(tmpdir(), "morphz-bundled-up-dis-"));
  const dirUninstalled = mkdtempSync(join(tmpdir(), "morphz-bundled-up-un-"));
  const bundle101 = JSON.parse(
    readFileSync(
      resolve(
        process.cwd(),
        "dist/bundled-apps/io.morphz.sharing.morphzapp.json",
      ),
      "utf8",
    ),
  ) as {
    appId: string;
    version: string;
    manifest: Record<string, unknown> & {
      version: string;
      ui?: Record<string, unknown>;
    };
    assets: unknown[];
  };
  const oldBundle = {
    ...bundle101,
    version: "1.0.0",
    manifest: {
      ...bundle101.manifest,
      version: "1.0.0",
      ...(bundle101.manifest.ui
        ? { ui: { ...bundle101.manifest.ui, packageVersion: "1.0.0" } }
        : {}),
    },
  };
  let host: Awaited<ReturnType<typeof startHost>> | undefined;
  try {
    // Disabled 1.0.0 -> 1.0.7 stays disabled
    host = await startHost(dirDisabled, { bundledCognitiveApps: false });
    let client = new HttpApplicationClient(host.origin);
    let boot = (await client.call("platform.bootstrap")) as { csrfToken: string };
    let opts = { identityGeneration: boot.csrfToken };
    await client.call("cognitive-app-sdk.package.install", oldBundle, opts);
    await client.call(
      "cognitive-apps.grant",
      { appId: "io.morphz.sharing", version: "1.0.0", expectedRevision: 1, state: "disabled" },
      opts,
    );
    await host.close();

    host = await startHost(dirDisabled, { bundledCognitiveApps: "default" });
    client = new HttpApplicationClient(host.origin);
    boot = (await client.call("platform.bootstrap")) as { csrfToken: string };
    opts = { identityGeneration: boot.csrfToken };
    let catalog = parseCognitiveAppCatalog(
      await client.call("cognitive-apps.list", { limit: 20 }, opts),
    );
    let sharingVersions = catalog.versions.filter((v) => v.appId === "io.morphz.sharing");
    assert.equal(sharingVersions.length, 1);
    assert.equal(sharingVersions[0]!.version, "1.0.7");
    assert.equal(sharingVersions[0]!.grant?.state, "disabled");
    await host.close();
    host = undefined;

    // Uninstalled 1.0.0 -> 1.0.7 does NOT resurrect
    host = await startHost(dirUninstalled, { bundledCognitiveApps: false });
    client = new HttpApplicationClient(host.origin);
    boot = (await client.call("platform.bootstrap")) as { csrfToken: string };
    opts = { identityGeneration: boot.csrfToken };
    await client.call("cognitive-app-sdk.package.install", oldBundle, opts);
    catalog = parseCognitiveAppCatalog(
      await client.call("cognitive-apps.list", { limit: 20 }, opts),
    );
    const oldEntry = catalog.versions.find((v) => v.appId === "io.morphz.sharing")!;
    await client.call(
      "cognitive-apps.uninstall",
      {
        commandId: randomUUID(),
        appId: oldEntry.appId,
        version: oldEntry.version,
        expectedDefinitionHash: oldEntry.definitionHash,
      },
      opts,
    );
    await host.close();

    host = await startHost(dirUninstalled, { bundledCognitiveApps: "default" });
    client = new HttpApplicationClient(host.origin);
    boot = (await client.call("platform.bootstrap")) as { csrfToken: string };
    opts = { identityGeneration: boot.csrfToken };
    catalog = parseCognitiveAppCatalog(
      await client.call("cognitive-apps.list", { limit: 20 }, opts),
    );
    assert.equal(
      catalog.versions.some((v) => v.appId === "io.morphz.sharing"),
      false,
    );
    await host.close();
    host = undefined;
  } finally {
    await host?.close();
    rmSync(dirDisabled, { recursive: true, force: true });
    rmSync(dirUninstalled, { recursive: true, force: true });
  }
});
