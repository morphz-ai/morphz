import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const { CloudSessionManager } = require("../apps/desktop/cloud-session.cjs");
const { CloudEdgeManager } = require("../apps/desktop/cloud-edge-manager.cjs");

function createFakeSafeStorage() {
  return {
    isEncryptionAvailable: () => false,
  };
}

function createFakeChild(pid: number) {
  const child = new EventEmitter() as EventEmitter & {
    pid: number;
    stdout: EventEmitter;
    stderr: EventEmitter;
    killedWith: string[];
    kill: (signal?: string) => boolean;
  };
  child.pid = pid;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killedWith = [];
  child.kill = (signal = "SIGTERM") => {
    child.killedWith.push(signal);
    queueMicrotask(() => child.emit("exit", 0, signal));
    return true;
  };
  return child;
}

function setupSignedInSession(root: string) {
  const userDataDir = join(root, "userData");
  const homeDir = join(root, "home");
  mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
  mkdirSync(join(homeDir, ".morphz", "edge"), { recursive: true, mode: 0o700 });
  writeFileSync(
    join(userDataDir, "desktop-cloud.json"),
    JSON.stringify({
      schemaVersion: 1,
      mode: "cloud",
      cloudApiOrigin: "https://morphz.cloud",
      workspaceOrigin: "https://morphz.ai",
      tokenStorage: "plain",
      encryptedToken: "tok-edge-1",
      account: {
        githubLogin: "octocat",
        githubId: 42,
        inviteRequired: false,
        workspaceAgentId: "u-42",
      },
      edge: {
        enabled: true,
        workspaceDir: join(homeDir, ".morphz", "workspace"),
        lockWorkspace: false,
        credentialPath: null,
      },
    }),
    { mode: 0o600 },
  );
  const edgeBin = join(root, "bin", "morphz-edge");
  mkdirSync(join(root, "bin"), { recursive: true });
  writeFileSync(edgeBin, "#!/bin/sh\n", { mode: 0o755 });
  const session = new CloudSessionManager({
    userDataDir,
    homeDir,
    safeStorage: createFakeSafeStorage(),
  });
  return { homeDir, userDataDir, edgeBin, session };
}

test("CloudEdgeManager 复用已有有效凭据（零重复配对）并托管启动", async () => {
  const root = mkdtempSync(join(tmpdir(), "morphz-cloud-edge-reuse-"));
  try {
    const { homeDir, edgeBin, session } = setupSignedInSession(root);
    const existingCred = join(homeDir, ".morphz", "edge", "microduck-mini-m4.json");
    writeFileSync(
      existingCred,
      JSON.stringify({
        node_id: "node-existing-1",
        server_url: "https://morphz.cloud/edge",
        device_private_key_pkcs8: "dummy-pkcs8",
      }),
      { mode: 0o600 },
    );

    let pairingCalls = 0;
    const spawned: Array<{ bin: string; args: string[]; child: ReturnType<typeof createFakeChild> }> = [];
    const manager = new CloudEdgeManager({
      session,
      homeDir,
      binaryCandidates: [edgeBin],
      fetch: async (url: string) => {
        if (url.split("?")[0] === "https://morphz.ai/api/cloud/edge/nodes") {
          return Response.json({
            agentId: "u-42",
            serverUrl: "https://morphz.cloud/edge",
            nodes: [{ id: "node-existing-1", status: "offline", revoked_at: null }],
          });
        }
        if (url === "https://morphz.ai/api/cloud/edge-pairing") {
          pairingCalls++;
          return Response.json({ code: "should-not-happen" });
        }
        return Response.json({});
      },
      execFileAsync: async (_bin: string, args: string[]) => {
        if (args.includes("lock-status")) {
          return {
            stdout: JSON.stringify({
              paired: true,
              node_id: "node-existing-1",
              server_url: "https://morphz.cloud/edge",
              running: false,
              holder: null,
            }),
            stderr: "",
          };
        }
        throw new Error(`unexpected execFile: ${args.join(" ")}`);
      },
      spawn: (bin: string, args: string[]) => {
        const child = createFakeChild(51001);
        spawned.push({ bin, args, child });
        queueMicrotask(() => {
          child.stdout.emit(
            "data",
            "Morphz Edge node-existing-1 is online; target=target-node-existing-1-workspace (Ctrl+C to stop)\n",
          );
        });
        return child;
      },
    });

    const state = await manager.reconcile();
    assert.equal(pairingCalls, 0);
    assert.equal(state.state, "managed_online");
    assert.equal(state.nodeId, "node-existing-1");
    assert.equal(state.targetId, "target-node-existing-1-workspace");
    assert.equal(state.credentialPath, existingCred);
    assert.equal(manager.isConnectedLocal(), true);
    assert.equal(spawned.length, 1);
    assert.ok(spawned[0]!.args.includes("--credential-file"));
    assert.ok(spawned[0]!.args.includes(existingCred));
    assert.ok(spawned[0]!.args.includes("--owner"));
    assert.ok(spawned[0]!.args.includes("desktop"));
    const targetNameIdx = spawned[0]!.args.indexOf("--target-name");
    assert.ok(targetNameIdx >= 0);
    const targetNameArg = spawned[0]!.args[targetNameIdx + 1] ?? "";
    assert.ok(targetNameArg.length > 0);
    assert.equal(targetNameArg.includes("本机"), false);

    await manager.shutdown();
    assert.deepEqual(spawned[0]!.child.killedWith, ["SIGTERM"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CloudEdgeManager 检测到外部 CLI 锁时只读接入，退出不误杀 CLI，且支持显式接管", async () => {
  const root = mkdtempSync(join(tmpdir(), "morphz-cloud-edge-attach-"));
  try {
    const { homeDir, edgeBin, session } = setupSignedInSession(root);
    const credPath = join(homeDir, ".morphz", "edge", "credentials.json");
    writeFileSync(
      credPath,
      JSON.stringify({
        node_id: "node-shared-1",
        server_url: "https://morphz.cloud/edge",
        device_private_key_pkcs8: "dummy-pkcs8",
      }),
      { mode: 0o600 },
    );

    let externalAlive = true;
    const signalsSent: Array<{ pid: number; signal: string }> = [];
    const spawned: Array<{ args: string[]; child: ReturnType<typeof createFakeChild> }> = [];
    let pairingCalls = 0;

    const manager = new CloudEdgeManager({
      session,
      homeDir,
      binaryCandidates: [edgeBin],
      delay: async () => {},
      killProcess: (pid: number, signal: string) => {
        signalsSent.push({ pid, signal });
        if (pid === 77889 && signal === "SIGTERM") {
          externalAlive = false;
        }
      },
      fetch: async (url: string) => {
        if (url.split("?")[0] === "https://morphz.ai/api/cloud/edge/nodes") {
          return Response.json({
            agentId: "u-42",
            serverUrl: "https://morphz.cloud/edge",
            nodes: [{ id: "node-shared-1", status: "online", revoked_at: null }],
          });
        }
        if (url === "https://morphz.ai/api/cloud/edge-pairing") {
          pairingCalls++;
          return Response.json({});
        }
        return Response.json({});
      },
      execFileAsync: async (_bin: string, args: string[]) => {
        assert.ok(args.includes("lock-status"));
        return {
          stdout: JSON.stringify(
            externalAlive
              ? {
                  paired: true,
                  node_id: "node-shared-1",
                  server_url: "https://morphz.cloud/edge",
                  running: true,
                  holder: {
                    schema_version: 1,
                    pid: 77889,
                    owner: "cli",
                    node_id: "node-shared-1",
                    target_id: "target-node-shared-1-workspace",
                    server_url: "https://morphz.cloud/edge",
                    workspace_root: "/Users/test/cli-work",
                    credential_path: credPath,
                    started_at: "2026-12-08T00:00:00Z",
                  },
                }
              : {
                  paired: true,
                  node_id: "node-shared-1",
                  server_url: "https://morphz.cloud/edge",
                  running: false,
                  holder: null,
                },
          ),
          stderr: "",
        };
      },
      spawn: (_bin: string, args: string[]) => {
        const child = createFakeChild(88001);
        spawned.push({ args, child });
        queueMicrotask(() => {
          child.stdout.emit(
            "data",
            "Morphz Edge node-shared-1 is online; target=target-node-shared-1-workspace (Ctrl+C to stop)\n",
          );
        });
        return child;
      },
    });

    const attached = await manager.reconcile();
    assert.equal(pairingCalls, 0);
    assert.equal(spawned.length, 0);
    assert.equal(attached.state, "attached_external");
    assert.equal(attached.holderOwner, "cli");
    assert.equal(attached.holderPid, 77889);
    assert.equal(attached.holderWorkspace, "/Users/test/cli-work");
    assert.equal(manager.isConnectedLocal(), true);

    // Desktop shutdown MUST NOT send any signal to external CLI!
    await manager.shutdown();
    assert.deepEqual(signalsSent, []);
    assert.equal(externalAlive, true);

    // Explicit user takeover sends SIGTERM and reuses the exact same credential file.
    const takenOver = await manager.takeOverFromExternal();
    assert.deepEqual(signalsSent, [{ pid: 77889, signal: "SIGTERM" }]);
    assert.equal(pairingCalls, 0);
    assert.equal(takenOver.state, "managed_online");
    assert.equal(takenOver.credentialPath, credPath);
    assert.equal(spawned.length, 1);

    await manager.shutdown();
    assert.deepEqual(spawned[0]!.child.killedWith, ["SIGTERM"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CloudEdgeManager 默认凭据被其他服务器占用时使用账号作用域文件配对，不覆盖原 CLI 凭据", async () => {
  const root = mkdtempSync(join(tmpdir(), "morphz-cloud-edge-isolated-"));
  try {
    const { homeDir, edgeBin, session } = setupSignedInSession(root);
    const otherCliCred = join(homeDir, ".morphz", "edge", "credentials.json");
    writeFileSync(
      otherCliCred,
      JSON.stringify({
        node_id: "node-other-server",
        server_url: "https://self-hosted.example/edge",
        device_private_key_pkcs8: "other-key",
      }),
      { mode: 0o600 },
    );

    let pairingCalls = 0;
    let pairedDestPath = "";
    const manager = new CloudEdgeManager({
      session,
      homeDir,
      binaryCandidates: [edgeBin],
      fetch: async (url: string) => {
        if (url.split("?")[0] === "https://morphz.ai/api/cloud/edge/nodes") {
          return Response.json({
            agentId: "u-42",
            serverUrl: "https://morphz.cloud/edge",
            nodes: [],
          });
        }
        if (url === "https://morphz.ai/api/cloud/edge-pairing") {
          pairingCalls++;
          return Response.json({
            code: "pair_once_xyz",
            serverUrl: "https://morphz.cloud/edge",
            agentId: "u-42",
          });
        }
        return Response.json({});
      },
      execFileAsync: async (_bin: string, args: string[]) => {
        if (args.includes("pair")) {
          const idx = args.indexOf("--credential-file");
          pairedDestPath = args[idx + 1]!;
          writeFileSync(
            pairedDestPath,
            JSON.stringify({
              node_id: "node-new-desktop",
              server_url: "https://morphz.cloud/edge",
              device_private_key_pkcs8: "new-desktop-key",
            }),
            { mode: 0o600 },
          );
          return { stdout: "", stderr: "" };
        }
        if (args.includes("lock-status")) {
          return {
            stdout: JSON.stringify({
              paired: true,
              node_id: "node-new-desktop",
              server_url: "https://morphz.cloud/edge",
              running: false,
              holder: null,
            }),
            stderr: "",
          };
        }
        return { stdout: "[]", stderr: "" };
      },
      spawn: () => {
        const child = createFakeChild(66001);
        queueMicrotask(() => {
          child.stdout.emit(
            "data",
            "Morphz Edge node-new-desktop is online; target=target-node-new-desktop-workspace (Ctrl+C to stop)\n",
          );
        });
        return child;
      },
    });

    const state = await manager.reconcile();
    assert.equal(pairingCalls, 1);
    assert.notEqual(pairedDestPath, otherCliCred);
    assert.match(pairedDestPath, /desktop-[a-f0-9]{12}\.json$/);
    assert.equal(existsSync(otherCliCred), true);
    assert.equal(
      JSON.parse(readFileSync(otherCliCred, "utf8")).node_id,
      "node-other-server",
    );
    assert.equal(state.state, "managed_online");
    assert.equal(state.nodeId, "node-new-desktop");

    await manager.shutdown();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CloudEdgeManager 跳过不支持 lock-status 的旧版二进制并选用下一个有效候选", async () => {
  const root = mkdtempSync(join(tmpdir(), "morphz-cloud-edge-stale-bin-"));
  try {
    const { homeDir, session } = setupSignedInSession(root);
    const staleBin = join(root, "bin", "morphz-edge-stale");
    const freshBin = join(root, "bin", "morphz-edge-fresh");
    writeFileSync(staleBin, "#!/bin/sh\n", { mode: 0o755 });
    writeFileSync(freshBin, "#!/bin/sh\n", { mode: 0o755 });

    const credPath = join(homeDir, ".morphz", "edge", "credentials.json");
    writeFileSync(
      credPath,
      JSON.stringify({
        node_id: "node-fresh-1",
        server_url: "https://morphz.cloud/edge",
        device_private_key_pkcs8: "fresh-key",
      }),
      { mode: 0o600 },
    );

    const spawnedBins: string[] = [];
    const manager = new CloudEdgeManager({
      session,
      homeDir,
      binaryCandidates: [staleBin, freshBin],
      fetch: async (url: string) => {
        if (url.split("?")[0] === "https://morphz.ai/api/cloud/edge/nodes") {
          return Response.json({
            agentId: "u-42",
            serverUrl: "https://morphz.cloud/edge",
            nodes: [{ id: "node-fresh-1", status: "offline", revoked_at: null }],
          });
        }
        return Response.json({});
      },
      execFileAsync: async (bin: string, args: string[]) => {
        if (bin === staleBin && args.includes("lock-status")) {
          const err = new Error(
            "error: unrecognized subcommand 'lock-status'",
          );
          throw err;
        }
        if (bin === freshBin && args.includes("lock-status") && args.includes("--help")) {
          return { stdout: "Inspect lock", stderr: "" };
        }
        if (bin === freshBin && args.includes("lock-status")) {
          return {
            stdout: JSON.stringify({
              paired: true,
              node_id: "node-fresh-1",
              server_url: "https://morphz.cloud/edge",
              running: false,
              holder: null,
            }),
            stderr: "",
          };
        }
        throw new Error(`unexpected ${bin} ${args.join(" ")}`);
      },
      spawn: (bin: string) => {
        spawnedBins.push(bin);
        const child = createFakeChild(66009);
        queueMicrotask(() => {
          child.stdout.emit(
            "data",
            "Morphz Edge node-fresh-1 is online; target=target-node-fresh-1-workspace (Ctrl+C to stop)\n",
          );
        });
        return child;
      },
    });

    const state = await manager.reconcile();
    assert.equal(state.state, "managed_online");
    assert.equal(state.binaryPath, freshBin);
    assert.deepEqual(spawnedBins, [freshBin]);

    await manager.shutdown();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CloudEdgeManager 在 Edge 网关域名迁移后复用同 node_id 的本地凭据并原地更新 server_url（零重复配对）", async () => {
  const root = mkdtempSync(join(tmpdir(), "morphz-cloud-edge-migrate-"));
  try {
    const { homeDir, edgeBin, session } = setupSignedInSession(root);
    const legacyCred = join(homeDir, ".morphz", "edge", "credentials.json");
    writeFileSync(
      legacyCred,
      JSON.stringify({
        node_id: "node-migrated-1",
        server_url: "https://cloud.morphz.ai/edge",
        device_private_key_pkcs8: "dummy-pkcs8",
      }),
      { mode: 0o600 },
    );

    let pairingCalls = 0;
    const manager = new CloudEdgeManager({
      session,
      homeDir,
      binaryCandidates: [edgeBin],
      fetch: async (url: string) => {
        if (url.split("?")[0] === "https://morphz.ai/api/cloud/edge/nodes") {
          return Response.json({
            agentId: "u-42",
            serverUrl: "https://morphz.cloud/edge",
            sandboxNodeId: "node-sandbox-1",
            nodes: [
              { id: "node-migrated-1", status: "offline", revoked_at: null },
              { id: "node-sandbox-1", status: "online", revoked_at: null },
            ],
          });
        }
        if (url === "https://morphz.ai/api/cloud/edge-pairing") {
          pairingCalls++;
          return Response.json({ code: "should-not-happen" });
        }
        return Response.json({});
      },
      execFileAsync: async (_bin: string, args: string[]) => {
        if (args.includes("lock-status")) {
          return {
            stdout: JSON.stringify({
              paired: true,
              node_id: "node-migrated-1",
              server_url: "https://cloud.morphz.ai/edge",
              running: false,
              holder: null,
            }),
            stderr: "",
          };
        }
        throw new Error(`unexpected execFile: ${args.join(" ")}`);
      },
      spawn: () => {
        const child = createFakeChild(51009);
        queueMicrotask(() => {
          child.stdout.emit(
            "data",
            "Morphz Edge node-migrated-1 is online; target=target-node-migrated-1-workspace (Ctrl+C to stop)\n",
          );
        });
        return child;
      },
    });

    const state = await manager.reconcile();
    assert.equal(pairingCalls, 0);
    assert.equal(state.state, "managed_online");
    assert.equal(state.nodeId, "node-migrated-1");
    assert.equal(state.credentialPath, legacyCred);
    const updatedCred = JSON.parse(readFileSync(legacyCred, "utf8"));
    assert.equal(updatedCred.server_url, "https://morphz.cloud/edge");

    const page = await manager.listCloudEdgeNodes();
    assert.equal(page.sandboxNodeId, "node-sandbox-1");
    assert.equal(page.nodes.length, 2);

    await manager.shutdown();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CloudEdgeManager.revokeEdgeNode 移除其他离线冗余节点时透传 expected_revision、清理旧凭据且不中断当前在线节点", async () => {
  const root = mkdtempSync(join(tmpdir(), "morphz-cloud-edge-revoke-other-"));
  try {
    const { homeDir, edgeBin, session } = setupSignedInSession(root);
    const currentCred = join(homeDir, ".morphz", "edge", "desktop-active.json");
    const staleCred = join(homeDir, ".morphz", "edge", "credentials.json");
    writeFileSync(
      currentCred,
      JSON.stringify({
        node_id: "node-live-1",
        server_url: "https://morphz.cloud/edge",
        device_private_key_pkcs8: "live-pkcs8",
      }),
      { mode: 0o600 },
    );
    writeFileSync(
      staleCred,
      JSON.stringify({
        node_id: "node-offline-dup",
        server_url: "https://cloud.morphz.ai/edge",
        device_private_key_pkcs8: "dup-pkcs8",
      }),
      { mode: 0o600 },
    );
    session.updateEdgeConfig({ enabled: true, credentialPath: currentCred });

    const deleteRequests: Array<{ url: string; method?: string; body?: string }> = [];
    const manager = new CloudEdgeManager({
      session,
      homeDir,
      binaryCandidates: [edgeBin],
      fetch: async (url: string, init?: RequestInit) => {
        if (url.split("?")[0] === "https://morphz.ai/api/cloud/edge/nodes") {
          return Response.json({
            agentId: "u-42",
            serverUrl: "https://morphz.cloud/edge",
            nodes: [
              { id: "node-live-1", status: "online", revision: 2, revoked_at: null },
              { id: "node-offline-dup", status: "offline", revision: 5, revoked_at: null },
            ],
          });
        }
        if (url.startsWith("https://morphz.ai/api/cloud/edge/nodes/") && init?.method === "DELETE") {
          deleteRequests.push({
            url,
            method: init.method,
            body: typeof init.body === "string" ? init.body : undefined,
          });
          return Response.json({ revoked: true, node_id: "node-offline-dup" });
        }
        return Response.json({});
      },
      execFileAsync: async (_bin: string, args: string[]) => {
        if (args.includes("lock-status")) {
          const credIdx = args.indexOf("--credential-file");
          const file = credIdx >= 0 ? args[credIdx + 1] : "";
          const isLive = file === currentCred;
          return {
            stdout: JSON.stringify({
              paired: true,
              node_id: isLive ? "node-live-1" : "node-offline-dup",
              running: false,
              holder: null,
            }),
            stderr: "",
          };
        }
        throw new Error(`unexpected execFile: ${args.join(" ")}`);
      },
      spawn: () => {
        const child = createFakeChild(51010);
        queueMicrotask(() => {
          child.stdout.emit(
            "data",
            "Morphz Edge node-live-1 is online; target=target-node-live-1-workspace (Ctrl+C to stop)\n",
          );
        });
        return child;
      },
    });

    const onlineState = await manager.reconcile();
    assert.equal(onlineState.state, "managed_online");
    assert.equal(onlineState.nodeId, "node-live-1");

    const afterState = await manager.revokeEdgeNode("node-offline-dup", 5);
    assert.equal(afterState.state, "managed_online");
    assert.equal(afterState.nodeId, "node-live-1");
    assert.equal(deleteRequests.length, 1);
    assert.equal(
      deleteRequests[0]!.url,
      "https://morphz.ai/api/cloud/edge/nodes/node-offline-dup",
    );
    assert.deepEqual(JSON.parse(deleteRequests[0]!.body ?? "{}"), {
      expected_revision: 5,
    });
    assert.equal(existsSync(staleCred), false);
    assert.equal(existsSync(currentCred), true);

    await manager.shutdown();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CloudEdgeManager 代理个人云端沙盒、配对命令生成与节点重命名", async () => {
  const root = mkdtempSync(join(tmpdir(), "morphz-cloud-edge-ipc-"));
  try {
    const { homeDir, edgeBin, session } = setupSignedInSession(root);
    const seenRequests: Array<{ url: string; method?: string; body?: string }> = [];
    const manager = new CloudEdgeManager({
      session,
      homeDir,
      binaryCandidates: [edgeBin],
      fetch: async (url: string, init?: RequestInit) => {
        seenRequests.push({
          url,
          method: init?.method,
          body: typeof init?.body === "string" ? init.body : undefined,
        });
        if (url === "https://morphz.ai/api/cloud/sandbox") {
          return Response.json({ available: true, enabled: false, running: false, nodeId: null });
        }
        if (url === "https://morphz.ai/api/cloud/sandbox/enable") {
          return Response.json({ available: true, enabled: true, running: true, nodeId: "node-sb-1" });
        }
        if (url === "https://morphz.ai/api/cloud/edge-pairing") {
          return Response.json({
            code: "pair-code-1",
            expiresAt: "2026-12-09T13:00:00.000Z",
            serverUrl: "https://morphz.cloud/edge",
            agentId: "u-42",
            installCommand: "curl -fsSL https://morphz.cloud/edge/install | sh -s -- --code 'pair-code-1'",
          });
        }
        if (url === "https://morphz.ai/api/cloud/edge/nodes/node-1") {
          return Response.json({ nodeId: "node-1", name: "Office Mac" });
        }
        return Response.json({});
      },
    });

    const sb = await manager.getCloudSandboxStatus();
    assert.equal(sb.enabled, false);
    const enabled = await manager.runCloudSandboxAction("enable", { instance_type: "basic" });
    assert.equal(enabled.enabled, true);
    assert.equal(enabled.nodeId, "node-sb-1");
    const pairing = await manager.createCloudEdgePairing({ expires_in_seconds: 600, node_name: "Home" });
    assert.equal(pairing.code, "pair-code-1");
    const renamed = await manager.renameCloudEdgeNode("node-1", "Office Mac");
    assert.equal(renamed.name, "Office Mac");

    await assert.rejects(() => manager.runCloudSandboxAction("destroy", {}), /不支持/);
    await assert.rejects(() => manager.renameCloudEdgeNode("../bad", "x"), /无效/);

    assert.equal(seenRequests.length, 4);
    assert.equal(seenRequests[3]!.method, "PATCH");
    assert.deepEqual(JSON.parse(seenRequests[3]!.body ?? "{}"), { name: "Office Mac" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CloudEdgeManager 解析状态跃迁、处理 MORPHZ_EDGE_REVOKED 清理凭据且不自启，并支持有界退避重启与休眠恢复", async () => {
  const root = mkdtempSync(join(tmpdir(), "morphz-cloud-edge-lifecycle-"));
  try {
    const { homeDir, edgeBin, session } = setupSignedInSession(root);
    const credPath = join(homeDir, ".morphz", "edge", "desktop-edge.json");
    writeFileSync(
      credPath,
      JSON.stringify({
        node_id: "node-life-1",
        server_url: "https://morphz.cloud/edge",
        device_private_key_pkcs8: "dummy-pkcs8-key",
      }),
      { mode: 0o600 },
    );

    const children: Array<ReturnType<typeof createFakeChild>> = [];
    const manager = new CloudEdgeManager({
      session,
      homeDir,
      binaryCandidates: [edgeBin],
      restartBackoffBaseMs: 10,
      fetch: async (url: string) => {
        if (url.startsWith("https://morphz.ai/api/cloud/edge/nodes")) {
          return Response.json({
            serverUrl: "https://morphz.cloud/edge",
            nodes: [{ id: "node-life-1", status: "online" }],
          });
        }
        return Response.json({});
      },
      execFileAsync: async (_file: string, args: string[]) => {
        if (args.includes("lock-status")) {
          return { stdout: JSON.stringify({ running: false }), stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
      spawn: () => {
        const child = createFakeChild(7000 + children.length);
        children.push(child);
        queueMicrotask(() => {
          child.stdout.emit(
            "data",
            "Morphz Edge node-life-1 is online; target=target-node-life-1-workspace\n",
          );
        });
        return child;
      },
    });

    const online = await manager.reconcile();
    assert.equal(online.state, "managed_online");
    assert.equal(children.length, 1);

    // Flood >8KB noise before sleeping/online state transitions to test rolling stderr + state transitions
    children[0]!.stderr.emit("data", "x".repeat(9000) + "\nMORPHZ_EDGE_STATE=sleeping\n");
    assert.equal(manager.getEdgeState().state, "managed_online");
    assert.equal(manager.getEdgeState().error, null);

    children[0]!.stderr.emit("data", "MORPHZ_EDGE_STATE=online\n");
    assert.equal(manager.getEdgeState().state, "managed_online");

    // handleSystemResume leaves healthy alive child untouched
    await manager.handleSystemResume();
    assert.equal(children.length, 1);

    // Unexpected crash schedules bounded restart (attempt 1)
    children[0]!.emit("exit", 1, null);
    assert.equal(manager.getEdgeState().state, "error");
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(children.length, 2);
    assert.equal(manager.getEdgeState().state, "managed_online");

    // Subsequent MORPHZ_EDGE_REVOKED (without trailing newline before exit) deletes credential, disables edge, and does NOT restart
    children[1]!.stderr.emit("data", "MORPHZ_EDGE_REVOKED:node_id=node-life-1 Edge node revoked");
    children[1]!.emit("exit", 0, null);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(children.length, 2);
    assert.equal(existsSync(credPath), false);
    assert.equal(manager.getEdgeState().enabled, false);
    assert.equal(session.getEdgeConfig().enabled, false);
    assert.equal(manager.getEdgeState().state, "error");
    assert.match(manager.getEdgeState().error ?? "", /已在云端移除/);

    // Subsequent resume stays idle while disabled after revocation
    await manager.handleSystemResume();
    assert.equal(children.length, 2);

    await manager.shutdown();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CloudEdgeManager 有界重启上限为 5 次，且凭证查找在 active_only=true 下最多翻 5 页并支持休眠唤醒恢复", async () => {
  const root = mkdtempSync(join(tmpdir(), "morphz-cloud-edge-bounded-"));
  try {
    const { homeDir, edgeBin, session } = setupSignedInSession(root);
    const credPath = join(homeDir, ".morphz", "edge", "page3-cred.json");
    writeFileSync(
      credPath,
      JSON.stringify({
        node_id: "node-page-3",
        server_url: "https://morphz.cloud/edge",
        device_private_key_pkcs8: "dummy-pkcs8-key",
      }),
      { mode: 0o600 },
    );

    const requestedUrls: string[] = [];
    let spawnCount = 0;
    const manager = new CloudEdgeManager({
      session,
      homeDir,
      binaryCandidates: [edgeBin],
      restartBackoffBaseMs: 5,
      fetch: async (url: string) => {
        requestedUrls.push(url);
        if (url === "https://morphz.ai/api/cloud/edge/nodes?limit=50&active_only=true") {
          return Response.json({
            serverUrl: "https://morphz.cloud/edge",
            nextCursor: "cur-2",
            nodes: [{ id: "other-1", status: "offline" }],
          });
        }
        if (url.includes("cursor=cur-2")) {
          return Response.json({
            serverUrl: "https://morphz.cloud/edge",
            nextCursor: "cur-3",
            nodes: [{ id: "node-page-3", status: "online" }],
          });
        }
        throw new Error(`Unexpected extra page fetch: ${url}`);
      },
      execFileAsync: async (_file: string, args: string[]) => {
        if (args.includes("lock-status")) {
          return { stdout: JSON.stringify({ running: false }), stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
      spawn: () => {
        spawnCount += 1;
        const child = createFakeChild(8000 + spawnCount);
        queueMicrotask(() => {
          child.stderr.emit("data", "transient failure\n");
          child.emit("exit", 1, null);
        });
        return child;
      },
    });

    await manager.reconcile();
    // Wait long enough for all 5 backoff retries (5 + 10 + 20 + 40 + 80 = 155ms)
    await new Promise((resolve) => setTimeout(resolve, 350));
    // Stopped cleanly on page 2 as soon as node-page-3 matched; cap enforced across crashes
    assert.equal(requestedUrls.filter((u) => u.includes("active_only=true")).length >= 2, true);
    assert.equal(requestedUrls.some((u) => u.includes("cursor=cur-3")), false);
    // Initial spawn (1) + 5 retries = 6
    assert.equal(spawnCount, 6);
    assert.match(manager.getEdgeState().error ?? "", /已达到自动重连上限/);

    // handleSystemResume resets backoff counter and attempts recovery once more
    await manager.handleSystemResume();
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(spawnCount, 12);

    await manager.shutdown();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CloudEdgeManager 在 5 页查询截断后若仍有 nextCursor 拒绝静默重复配对", async () => {
  const root = mkdtempSync(join(tmpdir(), "morphz-cloud-edge-truncate-"));
  try {
    const { homeDir, edgeBin, session } = setupSignedInSession(root);
    const credPath = join(homeDir, ".morphz", "edge", "page6-cred.json");
    writeFileSync(
      credPath,
      JSON.stringify({
        node_id: "node-page-6",
        server_url: "https://morphz.cloud/edge",
        device_private_key_pkcs8: "dummy-pkcs8-key",
      }),
      { mode: 0o600 },
    );

    let pairingCalls = 0;
    let pageCalls = 0;
    const manager = new CloudEdgeManager({
      session,
      homeDir,
      binaryCandidates: [edgeBin],
      fetch: async (url: string) => {
        if (url.split("?")[0] === "https://morphz.ai/api/cloud/edge/nodes") {
          pageCalls += 1;
          return Response.json({
            serverUrl: "https://morphz.cloud/edge",
            nextCursor: `cur-${pageCalls + 1}`,
            nodes: [{ id: `other-${pageCalls}`, status: "online" }],
          });
        }
        if (url === "https://morphz.ai/api/cloud/edge-pairing") {
          pairingCalls += 1;
        }
        return Response.json({});
      },
      execFileAsync: async () => ({ stdout: JSON.stringify({ running: false }), stderr: "" }),
    });

    const state = await manager.reconcile();
    assert.equal(pageCalls, 5);
    assert.equal(pairingCalls, 0);
    assert.equal(state.state, "error");
    assert.match(state.error ?? "", /分页查询上限/);
    await manager.shutdown();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CloudEdgeManager 在多账号切换时通过 stopForAccountSwitch 清理运行态身份且非活跃账号配置修改不干扰活跃进程", async () => {
  const root = mkdtempSync(join(tmpdir(), "morphz-cloud-edge-multi-"));
  try {
    const userDataDir = join(root, "userData");
    const homeDir = join(root, "home");
    mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
    mkdirSync(join(homeDir, ".morphz", "edge"), { recursive: true, mode: 0o700 });
    const edgeBin = join(homeDir, ".local", "bin", process.platform === "win32" ? "morphz-edge.exe" : "morphz-edge");
    mkdirSync(join(homeDir, ".local", "bin"), { recursive: true, mode: 0o755 });
    writeFileSync(edgeBin, "#!/bin/sh\necho ok\n", { mode: 0o755 });

    writeFileSync(
      join(userDataDir, "desktop-cloud.json"),
      JSON.stringify({
        schemaVersion: 2,
        mode: "cloud",
        cloudApiOrigin: "https://morphz.cloud",
        workspaceOrigin: "https://morphz.ai",
        activeAccountId: "u-101",
        accounts: [
          {
            id: "u-101",
            tokenStorage: "plain",
            encryptedToken: "tok-101",
            account: { githubLogin: "alpha", githubId: 101, inviteRequired: false, workspaceAgentId: "u-101" },
            edge: { enabled: true, workspaceDir: join(root, "ws-101"), lockWorkspace: false, credentialPath: join(homeDir, ".morphz", "edge", "cred-101.json") },
          },
          {
            id: "u-202",
            tokenStorage: "plain",
            encryptedToken: "tok-202",
            account: { githubLogin: "beta", githubId: 202, inviteRequired: false, workspaceAgentId: "u-202" },
            edge: { enabled: true, workspaceDir: join(root, "ws-202"), lockWorkspace: false, credentialPath: join(homeDir, ".morphz", "edge", "cred-202.json") },
          },
        ],
      }),
      { mode: 0o600 },
    );

    writeFileSync(
      join(homeDir, ".morphz", "edge", "cred-101.json"),
      JSON.stringify({ node_id: "node-101", server_url: "https://morphz.cloud/edge", device_private_key_pkcs8: "k1" }),
      { mode: 0o600 },
    );

    const session = new CloudSessionManager({
      userDataDir,
      homeDir,
      safeStorage: createFakeSafeStorage(),
    });

    const seenNodeTokens: string[] = [];
    const child = createFakeChild(5101);
    let spawns = 0;

    const manager = new CloudEdgeManager({
      session,
      homeDir,
      binaryCandidates: [edgeBin],
      fetch: async (url: string, init?: RequestInit) => {
        const auth = new Headers(init?.headers).get("authorization") ?? "";
        seenNodeTokens.push(auth);
        if (url.split("?")[0] === "https://morphz.ai/api/cloud/edge/nodes") {
          if (auth === "Bearer tok-202") {
            return Response.json({
              serverUrl: "https://morphz.cloud/edge",
              nodes: [{ id: "node-202", name: "Beta Node", status: "online" }],
            });
          }
          return Response.json({
            serverUrl: "https://morphz.cloud/edge",
            nodes: [{ id: "node-101", name: "Alpha Node", status: "online" }],
          });
        }
        return Response.json({});
      },
      execFileAsync: async (_bin: string, args: string[]) => {
        if (args.includes("lock-status")) {
          return { stdout: JSON.stringify({ running: false }), stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
      spawn: () => {
        spawns += 1;
        queueMicrotask(() => {
          child.stdout.emit("data", "Morphz Edge node-101 is online; target=target-node-101-workspace\n");
        });
        return child;
      },
    });

    const online = await manager.reconcile();
    assert.equal(online.state, "managed_online");
    assert.equal(online.nodeId, "node-101");
    assert.equal(spawns, 1);

    // Modifying non-active account u-202 must persist u-202 config without stopping/restarting u-101
    await manager.setEnabled(false, "u-202");
    await manager.setLockWorkspace(true, "u-202");
    assert.equal(session.getEdgeConfig("u-202").enabled, false);
    assert.equal(session.getEdgeConfig("u-202").lockWorkspace, true);
    assert.equal(manager.getEdgeState().state, "managed_online");
    assert.equal(spawns, 1);

    // Listing u-202 nodes uses u-202 Bearer token without affecting active account
    const betaNodes = await manager.listCloudEdgeNodes({ accountId: "u-202" });
    assert.equal(betaNodes.nodes[0]?.id, "node-202");
    assert.equal(seenNodeTokens.at(-1), "Bearer tok-202");

    // stopForAccountSwitch clears running identity cleanly before mode/account switch
    const cleared = await manager.stopForAccountSwitch();
    assert.equal(cleared.state, "off");
    assert.equal(cleared.nodeId, null);
    assert.equal(cleared.targetId, null);
    assert.equal(cleared.holderPid, null);

    await manager.shutdown();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CloudEdgeManager 在包内仅存在单二进制 morphz 时自动使用 edge 子命令完成全部操作", async () => {
  const root = mkdtempSync(join(tmpdir(), "morphz-cloud-edge-unified-bin-"));
  try {
    const userDataDir = join(root, "userData");
    const homeDir = join(root, "home");
    const resourcesPath = join(root, "resources");
    const binDir = join(resourcesPath, "bin");
    mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
    mkdirSync(join(homeDir, ".morphz", "edge"), { recursive: true, mode: 0o700 });
    mkdirSync(binDir, { recursive: true });

    const singleBin = join(
      binDir,
      process.platform === "win32" ? "morphz.exe" : "morphz",
    );
    writeFileSync(singleBin, "#!/bin/sh\n", { mode: 0o755 });

    writeFileSync(
      join(userDataDir, "desktop-cloud.json"),
      JSON.stringify({
        schemaVersion: 1,
        mode: "cloud",
        cloudApiOrigin: "https://morphz.cloud",
        workspaceOrigin: "https://morphz.ai",
        tokenStorage: "plain",
        encryptedToken: "tok-single-1",
        account: {
          githubLogin: "octocat",
          githubId: 77,
          inviteRequired: false,
          workspaceAgentId: "u-77",
        },
        edge: {
          enabled: true,
          workspaceDir: join(root, "ws-single"),
          lockWorkspace: false,
          credentialPath: null,
        },
      }),
      { mode: 0o600 },
    );

    const session = new CloudSessionManager({
      userDataDir,
      homeDir,
      safeStorage: createFakeSafeStorage(),
    });

    const execCalls: Array<{ bin: string; args: string[] }> = [];
    const spawnCalls: Array<{ bin: string; args: string[] }> = [];
    let pairedCredPath = "";

    const manager = new CloudEdgeManager({
      session,
      homeDir,
      resourcesPath,
      env: {},
      fetch: async (url: string) => {
        if (url.split("?")[0] === "https://morphz.ai/api/cloud/edge/nodes") {
          return Response.json({
            agentId: "u-77",
            serverUrl: "https://morphz.cloud/edge",
            nodes: [],
          });
        }
        if (url === "https://morphz.ai/api/cloud/edge-pairing") {
          return Response.json({
            code: "pair_unified_1",
            serverUrl: "https://morphz.cloud/edge",
          });
        }
        return Response.json({});
      },
      execFileAsync: async (bin: string, args: string[]) => {
        execCalls.push({ bin, args });
        if (args[0] === "edge" && args[1] === "lock-status" && args[2] === "--help") {
          return { stdout: "Inspect lock", stderr: "" };
        }
        if (args[0] === "edge" && args.includes("pair")) {
          const credIdx = args.indexOf("--credential-file");
          pairedCredPath = credIdx >= 0 ? args[credIdx + 1]! : "";
          writeFileSync(
            pairedCredPath,
            JSON.stringify({
              node_id: "node-single-1",
              server_url: "https://morphz.cloud/edge",
              device_private_key_pkcs8: "single-pkcs8",
            }),
            { mode: 0o600 },
          );
          return { stdout: "Paired", stderr: "" };
        }
        if (args[0] === "edge" && args.includes("lock-status")) {
          return {
            stdout: JSON.stringify({
              paired: true,
              node_id: "node-single-1",
              server_url: "https://morphz.cloud/edge",
              running: false,
              holder: null,
            }),
            stderr: "",
          };
        }
        if (args[0] === "edge" && args.includes("local-leases")) {
          return { stdout: "[]", stderr: "" };
        }
        if (args[0] === "edge" && args.includes("revoke-local-lease")) {
          return { stdout: "Revoked", stderr: "" };
        }
        throw new Error(`unexpected execFile call: ${bin} ${args.join(" ")}`);
      },
      spawn: (bin: string, args: string[]) => {
        spawnCalls.push({ bin, args });
        const child = createFakeChild(66777);
        queueMicrotask(() => {
          child.stdout.emit(
            "data",
            "Morphz Edge node-single-1 is online; target=target-node-single-1-workspace (Ctrl+C to stop)\n",
          );
        });
        return child;
      },
    });

    const state = await manager.reconcile();
    assert.equal(state.state, "managed_online");
    assert.equal(state.binaryPath, singleBin);
    assert.equal(state.nodeId, "node-single-1");

    await manager.listLocalLeases();
    await manager.revokeLocalLease("lease_abc_1");

    assert.equal(execCalls[0]?.bin, singleBin);
    assert.deepEqual(execCalls[0]?.args, ["edge", "lock-status", "--help"]);
    assert.equal(execCalls.some((c) => c.args[0] === "edge" && c.args[1] === "--credential-file" && c.args.includes("pair")), true);
    assert.equal(execCalls.some((c) => c.args[0] === "edge" && c.args.includes("lock-status") && c.args.includes("--json")), true);
    assert.equal(execCalls.some((c) => c.args[0] === "edge" && c.args.includes("local-leases") && c.args.includes("--json")), true);
    assert.equal(execCalls.some((c) => c.args[0] === "edge" && c.args.includes("revoke-local-lease") && c.args.includes("lease_abc_1")), true);
    assert.equal(spawnCalls.length, 1);
    assert.equal(spawnCalls[0]?.bin, singleBin);
    assert.equal(spawnCalls[0]?.args[0], "edge");
    assert.equal(spawnCalls[0]?.args.includes("run"), true);

    await manager.shutdown();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
