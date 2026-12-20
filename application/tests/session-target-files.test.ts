import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAppServer } from "../apps/service/src/http.js";
import { RuntimeBridge } from "../packages/application/src/runtime.js";
import { WorkspaceStore } from "../packages/application/src/store.js";
import { HttpApplicationClient } from "../packages/core/src/http-application-client.js";
import type { SessionTargetFileResult } from "../packages/core/src/session-target-files.js";

const require = createRequire(import.meta.url);
const { createRemoteFileOpener } =
  require("../apps/desktop/local-file-links.cjs") as {
    createRemoteFileOpener: (deps: {
      requireMain: (event: unknown) => void;
      shell: {
        openPath: (path: string) => Promise<string>;
        showItemInFolder: (path: string) => void;
      };
      tempDir: string;
    }) => (
      event: unknown,
      payload: {
        name: string;
        sha256: string;
        mediaType: string;
        bytes: Uint8Array;
      },
    ) => Promise<{ action: "opened" | "revealed" | "preview" }>;
  };

test("createRemoteFileOpener routes scripts to preview, installers to reveal, documents to openPath, and enforces validation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-remote-opener-"));
  const opened: string[] = [];
  const revealed: string[] = [];
  const opener = createRemoteFileOpener({
    requireMain: () => {},
    shell: {
      openPath: async (p) => {
        opened.push(p);
        return "";
      },
      showItemInFolder: (p) => {
        revealed.push(p);
      },
    },
    tempDir: dir,
  });

  try {
    const pyBytes = new Uint8Array(Buffer.from("print('hello')\n"));
    const pyHash = createHash("sha256").update(pyBytes).digest("hex");
    assert.deepEqual(
      await opener(
        {},
        {
          name: "analyze.py",
          sha256: pyHash,
          mediaType: "text/plain",
          bytes: pyBytes,
        },
      ),
      { action: "preview" },
    );
    assert.equal(opened.length, 0);
    assert.equal(revealed.length, 0);
    assert.deepEqual(
      await opener(
        {},
        {
          name: "report.unknown",
          sha256: pyHash,
          mediaType: "application/octet-stream",
          bytes: pyBytes,
        },
      ),
      { action: "preview" },
    );

    const dmgBytes = new Uint8Array(Buffer.from("DMG_PAYLOAD"));
    const dmgHash = createHash("sha256").update(dmgBytes).digest("hex");
    assert.deepEqual(
      await opener(
        {},
        {
          name: "../MorphzInstaller.dmg",
          sha256: dmgHash,
          mediaType: "application/octet-stream",
          bytes: dmgBytes,
        },
      ),
      { action: "revealed" },
    );
    assert.equal(revealed.length, 1);
    assert.equal(revealed[0]!.endsWith("/MorphzInstaller.dmg"), true);
    assert.equal(statSync(revealed[0]!).mode & 0o777, 0o600);
    assert.equal(readFileSync(revealed[0]!).toString(), "DMG_PAYLOAD");

    const pdfBytes = new Uint8Array(Buffer.from("%PDF-1.4\n"));
    const pdfHash = createHash("sha256").update(pdfBytes).digest("hex");
    assert.deepEqual(
      await opener(
        {},
        {
          name: "季度报告.pdf",
          sha256: pdfHash,
          mediaType: "application/pdf",
          bytes: pdfBytes,
        },
      ),
      { action: "opened" },
    );
    assert.equal(opened.length, 1);
    assert.equal(opened[0]!.endsWith("/季度报告.pdf"), true);

    await assert.rejects(
      () =>
        opener(
          {},
          {
            name: "bad.pdf",
            sha256: "not-a-sha256",
            mediaType: "application/pdf",
            bytes: pdfBytes,
          },
        ),
      /校验摘要无效/,
    );
    await assert.rejects(
      () =>
        opener(
          {},
          {
            name: "mismatch.pdf",
            sha256: pyHash,
            mediaType: "application/pdf",
            bytes: pdfBytes,
          },
        ),
      /与校验摘要不一致/,
    );
    assert.equal(opened.length, 1);
    await assert.rejects(
      () =>
        opener(
          {},
          {
            name: "huge.bin",
            sha256: pdfHash,
            mediaType: "application/octet-stream",
            bytes: new Uint8Array(32 * 1024 * 1024 + 1),
          },
        ),
      /上限/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("POST /api/session-files/read streams raw binary with X-Morphz-File-* headers decoded by HttpApplicationClient", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-session-file-http-"));
  const workspace = new WorkspaceStore(join(dir, "workspace.sqlite"));
  const payload = Buffer.from("# 中文报告\nhello", "utf8");
  const expectedSha = createHash("sha256").update(payload).digest("hex");
  let server: ReturnType<typeof createAppServer> | undefined;

  try {
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const port = (probe.address() as { port: number }).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    server = createAppServer(workspace, { port, webRoot: "/nonexistent" });
    await new Promise<void>((resolve) =>
      server!.listen(port, "127.0.0.1", resolve),
    );

    const origin = `http://127.0.0.1:${port}`;
    const client = new HttpApplicationClient(origin);
    const boot = (await client.call("platform.bootstrap")) as {
      csrfToken: string;
    };
    const options = { identityGeneration: boot.csrfToken };

    const missingSession = await fetch(`${origin}/api/session-files/read`, {
      method: "POST",
      headers: {
        Origin: origin,
        "Content-Type": "application/json",
        "X-Morphz-Token": boot.csrfToken,
      },
      body: JSON.stringify({
        projectId: "proj-1",
        conversationId: "conv-1",
        path: "report.md",
      }),
    });
    assert.ok(
      missingSession.status === 404 ||
        missingSession.status === 403 ||
        missingSession.status === 503,
      `unexpected status ${missingSession.status}`,
    );

    // Verify HttpApplicationClient binary decoding against a conforming /api/session-files/read endpoint.
    const { createServer: createHttpServer } = await import("node:http");
    let declaredSize = payload.byteLength;
    let nativeBody = "";
    const mockServer = createHttpServer((req, res) => {
      if (req.method === "POST" && req.url === "/api/session-files/read") {
        if (req.headers["x-morphz-local-open-target"]) {
          req.setEncoding("utf8");
          req.on("data", (chunk) => (nativeBody += chunk));
          req.on("end", () => {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                kind: "edge-path",
                targetId: "target-mini-m4",
                resolvedPath: "工作报告.md",
              }),
            );
          });
          return;
        }
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Disposition": `attachment; filename="report.md"; filename*=UTF-8''${encodeURIComponent("工作报告.md")}`,
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "default-src 'none'",
          "Cache-Control": "private, no-store",
          "Access-Control-Expose-Headers":
            "X-Morphz-File-Name, X-Morphz-File-Path, X-Morphz-File-Target-Id, X-Morphz-File-Target-Name, X-Morphz-File-Sha256, X-Morphz-File-Size, X-Morphz-File-Media-Type, Content-Disposition",
          "X-Morphz-File-Name": encodeURIComponent("工作报告.md"),
          "X-Morphz-File-Path": encodeURIComponent(
            "/Users/test/workspace/工作报告.md",
          ),
          "X-Morphz-File-Target-Id": encodeURIComponent("target-mini-m4"),
          "X-Morphz-File-Target-Name": encodeURIComponent("mini-m4"),
          "X-Morphz-File-Sha256": expectedSha,
          "X-Morphz-File-Size": String(declaredSize),
          "X-Morphz-File-Media-Type": encodeURIComponent(
            "text/markdown; charset=utf-8",
          ),
        });
        res.end(payload);
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) =>
      mockServer.listen(0, "127.0.0.1", resolve),
    );
    const mockPort = (mockServer.address() as { port: number }).port;
    try {
      const mockClient = new HttpApplicationClient(
        `http://127.0.0.1:${mockPort}`,
      );
      const file = (await mockClient.call(
        "session-files.read",
        {
          projectId: "proj-1",
          conversationId: "conv-1",
          path: "工作报告.md",
        },
        options,
      )) as SessionTargetFileResult;
      assert.equal(file.name, "工作报告.md");
      assert.equal(file.resolvedPath, "/Users/test/workspace/工作报告.md");
      assert.equal(file.targetId, "target-mini-m4");
      assert.equal(file.targetName, "mini-m4");
      assert.equal(file.sha256, expectedSha);
      assert.equal(file.sizeBytes, payload.byteLength);
      assert.equal(file.mediaType, "text/markdown; charset=utf-8");
      assert.deepEqual(Buffer.from(file.bytes), payload);
      const scope = {
        projectId: "proj-1",
        conversationId: "conv-1",
        threadId: "t1",
        path: "工作报告.md",
      };
      assert.deepEqual(
        await mockClient.call(
          "session-files.read",
          { ...scope, localOpenTargetId: "target-mini-m4" },
          options,
        ),
        {
          kind: "edge-path",
          targetId: "target-mini-m4",
          resolvedPath: scope.path,
        },
      );
      assert.deepEqual(JSON.parse(nativeBody), scope);
      await assert.rejects(
        mockClient.call(
          "session-files.read",
          { ...scope, localOpenTargetId: "different-device" },
          options,
        ),
        /不一致/,
      );
      for (const limit of [
        payload.byteLength - 1,
        payload.byteLength + 1,
        32 * 1024 * 1024 + 1,
      ]) {
        declaredSize = limit;
        await assert.rejects(
          () =>
            mockClient.call(
              "session-files.read",
              {
                projectId: "proj-1",
                conversationId: "conv-1",
                path: "工作报告.md",
              },
              options,
            ),
          /文件传输与读取回执不一致/,
        );
      }
    } finally {
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    }
  } finally {
    server?.closeStreams();
    await new Promise<void>((resolve) =>
      server ? server.close(() => resolve()) : resolve(),
    );
    workspace.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("RuntimeBridge requests metadata without overriding the message origin and checks access again", async () => {
  const receipt = {
    kind: "local-path",
    targetId: "target-default",
    resolvedPath: "/workspace/视频.mp4",
    sizeBytes: "110358389",
    modifiedNs: "1700000000000000000",
    unixIdentity: "1:2:3",
  };
  const requests: RequestInit[] = [];
  let accessible = true;
  let accessChecks = 0;
  const bridge = {
    teamIdentity: true,
    state: { sessions: {} },
    config: { url: "http://localhost", token: "test" },
    principalHeaders: () => ({}),
    permissionScope: async () => {
      accessChecks++;
      return { id: accessible ? "s1" : "s2", shared: false };
    },
    runtimeFetch: async (_: string, init: RequestInit) => {
      requests.push(init);
      if (requests.length === 2) accessible = false;
      return Response.json(receipt);
    },
  };
  const read = () =>
    RuntimeBridge.prototype.readSessionTargetFile.call(
      bridge as unknown as RuntimeBridge,
      {
        projectId: "p",
        conversationId: "c",
        threadId: "t1",
        rootTurnId: "r1",
        path: "视频.mp4",
        localOpenTargetId: "target-default",
      },
      { principalId: "test" } as Parameters<
        RuntimeBridge["readSessionTargetFile"]
      >[1],
    );
  assert.deepEqual(await read(), receipt);
  assert.equal(requests.length, 1);
  assert.equal(accessChecks, 2);
  assert.equal(
    new Headers(requests[0]!.headers).get("X-Morphz-Local-Open-Target"),
    "target-default",
  );
  assert.deepEqual(JSON.parse(String(requests[0]!.body)), {
    path: "视频.mp4",
    thread_id: "t1",
    root_turn_id: "r1",
  });
  await assert.rejects(read(), /权限范围已变化/);
});

test("ExecutionNodesSettings distinguishes active managed sandbox from removable legacy Cloud Sandbox entries", () => {
  const source = readFileSync(
    join(
      import.meta.dirname,
      "../apps/web/src/features/settings/ExecutionNodesSettings.tsx",
    ),
    "utf8",
  );
  assert.match(
    source,
    /const isManagedSandbox =\s*sandboxNodeId !== null && sandboxNodeId === node\.id;/,
  );
  assert.match(
    source,
    /const isLegacySandbox =\s*!isManagedSandbox && node\.name === "Cloud Sandbox";/,
  );
  assert.match(
    source,
    /settings\.cloud\.nodes\.legacyCloudSandbox|settings\.cloud\.legacySandboxBadge|旧云端沙盒/,
  );
});
