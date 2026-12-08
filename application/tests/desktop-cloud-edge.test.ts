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
      cloudApiOrigin: "https://cloud.morphz.ai",
      workspaceOrigin: "https://my.morphz.ai",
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
        server_url: "https://cloud.morphz.ai/edge",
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
        if (url === "https://my.morphz.ai/api/cloud/edge/nodes") {
          return Response.json({
            agentId: "u-42",
            serverUrl: "https://cloud.morphz.ai/edge",
            nodes: [{ id: "node-existing-1", status: "offline", revoked_at: null }],
          });
        }
        if (url === "https://my.morphz.ai/api/cloud/edge-pairing") {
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
              server_url: "https://cloud.morphz.ai/edge",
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
        server_url: "https://cloud.morphz.ai/edge",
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
        if (url === "https://my.morphz.ai/api/cloud/edge/nodes") {
          return Response.json({
            agentId: "u-42",
            serverUrl: "https://cloud.morphz.ai/edge",
            nodes: [{ id: "node-shared-1", status: "online", revoked_at: null }],
          });
        }
        if (url === "https://my.morphz.ai/api/cloud/edge-pairing") {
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
                  server_url: "https://cloud.morphz.ai/edge",
                  running: true,
                  holder: {
                    schema_version: 1,
                    pid: 77889,
                    owner: "cli",
                    node_id: "node-shared-1",
                    target_id: "target-node-shared-1-workspace",
                    server_url: "https://cloud.morphz.ai/edge",
                    workspace_root: "/Users/test/cli-work",
                    credential_path: credPath,
                    started_at: "2026-12-08T00:00:00Z",
                  },
                }
              : {
                  paired: true,
                  node_id: "node-shared-1",
                  server_url: "https://cloud.morphz.ai/edge",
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
        if (url === "https://my.morphz.ai/api/cloud/edge/nodes") {
          return Response.json({
            agentId: "u-42",
            serverUrl: "https://cloud.morphz.ai/edge",
            nodes: [],
          });
        }
        if (url === "https://my.morphz.ai/api/cloud/edge-pairing") {
          pairingCalls++;
          return Response.json({
            code: "pair_once_xyz",
            serverUrl: "https://cloud.morphz.ai/edge",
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
              server_url: "https://cloud.morphz.ai/edge",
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
              server_url: "https://cloud.morphz.ai/edge",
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
        server_url: "https://cloud.morphz.ai/edge",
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
        if (url === "https://my.morphz.ai/api/cloud/edge/nodes") {
          return Response.json({
            agentId: "u-42",
            serverUrl: "https://cloud.morphz.ai/edge",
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
              server_url: "https://cloud.morphz.ai/edge",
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
