import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { createAppServer } from "../apps/service/src/http.js";
import { openApplicationDomainsHost } from "../packages/application/src/application-domains-host.js";
import { RuntimeProfileClient } from "../packages/application/src/runtime-profile-client.js";
import { WorkspaceStore } from "../packages/application/src/store.js";
import { HttpApplicationClient } from "../packages/core/src/http-application-client.js";
import { localAccess } from "../packages/core/src/model.js";

async function reservePort(): Promise<number> {
  const probe = createNetServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

test("ImageService 与 ProfileAvatarService If-None-Match 304 短路跳过 store.readRange", async () => {
  const directory = mkdtempSync(join(tmpdir(), "morphz-batch2-etag-"));
  const workspace = new WorkspaceStore(join(directory, "workspace.sqlite"));
  let domains: Awaited<ReturnType<typeof openApplicationDomainsHost>> | undefined;
  let server: ReturnType<typeof createAppServer> | undefined;
  try {
    domains = await openApplicationDomainsHost(directory, workspace);
    await domains.content.authority.withSession(localAccess, () => {}, (actor) =>
      domains!.content.platform.createProject(actor, {
        commandId: randomUUID(),
        projectId: "etag-project",
        title: "ETag Short-Circuit",
      }),
    );

    const port = await reservePort();
    server = createAppServer(workspace, {
      port,
      webRoot: "/nonexistent",
      platformWork: domains.work,
      platformDocuments: domains.content,
      images: domains.images,
      profiles: domains.profiles,
    });
    await new Promise<void>((resolve) => server!.listen(port, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${port}`;
    const client = new HttpApplicationClient(origin);
    const boot = (await client.call("platform.bootstrap")) as { csrfToken: string };
    const options = { identityGeneration: boot.csrfToken };

    const png = await sharp({
      create: {
        width: 64,
        height: 64,
        channels: 4,
        background: { r: 24, g: 140, b: 160, alpha: 1 },
      },
    })
      .png()
      .toBuffer();
    const assetId = createHash("sha256").update(png).digest("hex");
    await client.call("asset.add", png, options);
    await client.call(
      "images.create",
      {
        commandId: randomUUID(),
        objectId: "etag-image-obj",
        projectId: "etag-project",
        title: "ETag 图片",
        assetId,
        alt: "short-circuit",
      },
      options,
    );

    const imageStore = (
      domains.images.service as unknown as {
        store: { readRange: (...args: unknown[]) => Promise<unknown> };
      }
    ).store;
    let imageReads = 0;
    const origImageReadRange = imageStore.readRange.bind(imageStore);
    imageStore.readRange = (...args: unknown[]) => {
      imageReads += 1;
      return origImageReadRange(...args);
    };

    const res200 = await fetch(`${origin}/api/assets/${assetId}`);
    assert.equal(res200.status, 200);
    const imageEtag = res200.headers.get("etag");
    assert.equal(imageEtag, `"${assetId}"`);
    assert.equal(imageReads, 1);

    const res304 = await fetch(`${origin}/api/assets/${assetId}`, {
      headers: { "If-None-Match": imageEtag! },
    });
    assert.equal(res304.status, 304);
    assert.equal(imageReads, 1, "ETag 命中 304 时绝不能触发 store.readRange");

    const avatarSet = (await client.call(
      "profile.avatar.set",
      {
        commandId: randomUUID(),
        subject: "human",
        expectedRevision: 0,
        data: png,
      },
      options,
    )) as { revision: number };

    const avatarStore = (
      domains.profiles.service.avatars as unknown as {
        store: { readRange: (...args: unknown[]) => Promise<unknown> };
      }
    ).store;
    let avatarReads = 0;
    const origAvatarReadRange = avatarStore.readRange.bind(avatarStore);
    avatarStore.readRange = (...args: unknown[]) => {
      avatarReads += 1;
      return origAvatarReadRange(...args);
    };

    const avatar200 = await fetch(
      `${origin}/api/profile/avatar?subject=human&revision=${avatarSet.revision}&variant=poster`,
    );
    assert.equal(avatar200.status, 200);
    const avatarEtag = avatar200.headers.get("etag");
    assert.ok(avatarEtag);
    assert.equal(avatarReads, 1);

    const avatar304 = await fetch(
      `${origin}/api/profile/avatar?subject=human&revision=${avatarSet.revision}&variant=poster`,
      { headers: { "If-None-Match": avatarEtag! } },
    );
    assert.equal(avatar304.status, 304);
    assert.equal(avatarReads, 1, "头像 ETag 命中 304 时绝不能触发 store.readRange");
  } finally {
    server?.closeAllConnections();
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    await domains?.close();
    workspace.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("RuntimeProfileClient.identity 在 30s TTL 内合并并发与连续查询并保留 expectedAgentId 校验", async () => {
  let statusHits = 0;
  let selfHits = 0;
  const server = createHttpServer((req, res) => {
    const url = new URL(req.url!, "http://fixture");
    res.setHeader("Content-Type", "application/json");
    if (url.pathname === "/api/admin/status") {
      statusHits += 1;
      res.end(
        JSON.stringify({ agent_id: "agent-1", principal_id: "legacy-p1" }),
      );
      return;
    }
    if (url.pathname === "/api/principal/self") {
      selfHits += 1;
      res.end(
        JSON.stringify({ principal_id: req.headers["x-morphz-principal"] }),
      );
      return;
    }
    res.writeHead(404);
    res.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const port = (server.address() as { port: number }).port;
    const client = new RuntimeProfileClient(() => ({
      url: `http://127.0.0.1:${port}`,
      token: "gw-token",
      operatorToken: "op-token",
      namespace: "ns-batch2",
      identityMode: "trusted_gateway",
    }));

    const concurrent = await Promise.all(
      Array.from({ length: 5 }, () => client.identity(localAccess)),
    );
    assert.equal(statusHits, 1, "并发 identity 应合并为 1 次 /api/admin/status");
    assert.equal(selfHits, 1, "并发 identity 应合并为 1 次 /api/principal/self");
    for (const item of concurrent) {
      assert.equal(item.agentId, "agent-1");
    }

    const cached = await client.identity(localAccess);
    assert.equal(cached.agentId, "agent-1");
    assert.equal(statusHits, 1, "TTL 内无 expectedAgentId 的连续调用应命中缓存");
    assert.equal(selfHits, 1);

    const verified = await client.identity(localAccess, () => {}, "agent-1");
    assert.equal(verified.agentId, "agent-1");
    assert.equal(statusHits, 2, "带 expectedAgentId 的 Host 核验必须实时复查 /api/admin/status");
    assert.equal(selfHits, 2);

    await assert.rejects(
      () => client.identity(localAccess, () => {}, "wrong-agent"),
      /不是当前个人智能体/,
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("PlatformStore.ensurePersonalSpaces 读优先快路径无写锁，getProjectOverview 与 contentGraph 并发完整", async () => {
  const directory = mkdtempSync(join(tmpdir(), "morphz-batch2-store-"));
  const workspace = new WorkspaceStore(join(directory, "workspace.sqlite"));
  let domains: Awaited<ReturnType<typeof openApplicationDomainsHost>> | undefined;
  try {
    domains = await openApplicationDomainsHost(directory, workspace);
    const platform = domains.content.platform;

    const first = await domains.content.authority.withSession(
      localAccess,
      () => {},
      (actor) => platform.ensurePersonalSpaces(actor),
    );

    const modes: string[] = [];
    const origTx = (
      platform as unknown as {
        transaction: (
          fn: (q: unknown) => Promise<unknown>,
          mode?: "read" | "write",
        ) => Promise<unknown>;
      }
    ).transaction.bind(platform);
    (
      platform as unknown as {
        transaction: (
          fn: (q: unknown) => Promise<unknown>,
          mode?: "read" | "write",
        ) => Promise<unknown>;
      }
    ).transaction = (fn, mode = "write") => {
      modes.push(mode);
      return origTx(fn, mode);
    };

    const second = await domains.content.authority.withSession(
      localAccess,
      () => {},
      (actor) => platform.ensurePersonalSpaces(actor),
    );
    assert.deepEqual(second, first);
    assert.ok(modes.length >= 1 && modes.every((mode) => mode === "read"), "已存在个人空间时只能走 read 事务快路径，零写锁");

    const projectId = randomUUID();
    await domains.content.authority.withSession(
      localAccess,
      () => {},
      (actor) =>
        platform.createProject(actor, {
          commandId: randomUUID(),
          projectId,
          title: "Overview Concurrency Test",
        }),
    );

    const overview = await domains.content.authority.withSession(
      localAccess,
      () => {},
      (actor) => platform.getProjectOverview(actor, projectId),
    );
    assert.equal(overview.project.project_id, projectId);
    assert.equal(overview.taskCounts.total, 0);
    assert.equal(overview.contentTotal, 0);

    const graph = await domains.content.authority.withSession(
      localAccess,
      () => {},
      (actor) => platform.contentGraph(actor, { projectId, includeIsolated: true }),
    );
    assert.deepEqual(graph.edges, []);
  } finally {
    await domains?.close();
    workspace.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
