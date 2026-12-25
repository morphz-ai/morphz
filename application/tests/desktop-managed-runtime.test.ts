import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const require = createRequire(import.meta.url);
const { runtimeBinaryPath } = require("../scripts/runtime-path.mjs");
const {
  installDesktopRuntime,
} = require("../scripts/install-desktop-runtime-mac.mjs");
const {
  ManagedRuntimeManager,
  resolveRuntimeBinary,
  devRuntimeBinaryCandidates,
  safeEnv,
} = require("../apps/desktop/managed-runtime.cjs");

test("ManagedRuntimeManager resolves explicit/bundled binary and skips cleanly when disabled or missing", () => {
  assert.equal(
    resolveRuntimeBinary({
      env: { MORPHZ_APP_DISABLE_MANAGED_RUNTIME: "1", MORPHZ_APP_RUNTIME_BINARY: runtimeBinaryPath() },
    }),
    null,
  );
  assert.equal(
    resolveRuntimeBinary({
      env: {},
      resourcesPath: "/tmp/no-such-resources",
      existsSync: () => false,
    }),
    null,
  );
  assert.equal(
    resolveRuntimeBinary({
      env: {},
      resourcesPath: "/tmp/mock-resources",
      platform: "darwin",
      existsSync: (p: string) => p === "/tmp/mock-resources/bin/morphz",
    }),
    "/tmp/mock-resources/bin/morphz",
  );
});

test("ManagedRuntimeManager generates v2 dual-token trusted_gateway config and spawns with gateway env", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-managed-v2-"));
  const fakeBin = join(dir, "fake-morphz");
  const workspaceDir = join(dir, "app-data");
  writeFileSync(fakeBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  chmodSync(fakeBin, 0o755);
  let spawnedEnv: Record<string, string | undefined> | undefined;
  const manager = new ManagedRuntimeManager({
    env: { ...process.env, MORPHZ_APP_RUNTIME_BINARY: fakeBin },
    platform: process.platform,
    fetch: async (url: string, init?: RequestInit) => {
      if (url.endsWith("/api/admin/status")) {
        const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
        if (prepared?.operatorToken && auth === `Bearer ${prepared.operatorToken}`) {
          return Response.json({ started: true, identity_mode: "trusted_gateway" });
        }
        return new Response(null, { status: 401 });
      }
      return new Response(null, { status: 404 });
    },
    spawn: (_bin: string, _args: string[], opts: { env: Record<string, string | undefined> }) => {
      spawnedEnv = opts.env;
      const child = new EventEmitter() as EventEmitter & {
        exitCode: number | null;
        signalCode: string | null;
        stdout: { resume(): void };
        stderr: { resume(): void };
        kill(): void;
      };
      child.exitCode = null;
      child.signalCode = null;
      child.stdout = { resume() {} };
      child.stderr = { resume() {} };
      child.kill = () => {
        child.exitCode = 0;
        child.emit("exit", 0, null);
      };
      return child;
    },
  });
  let prepared: Awaited<ReturnType<typeof manager.prepare>>;
  try {
    prepared = await manager.prepare(workspaceDir);
    assert.equal(prepared.managed, true);
    assert.ok(prepared.token);
    assert.ok(prepared.operatorToken);
    assert.notEqual(prepared.token, prepared.operatorToken);

    const runtimeJson = JSON.parse(
      readFileSync(join(workspaceDir, "runtime.json"), "utf8"),
    );
    const metaJson = JSON.parse(
      readFileSync(join(workspaceDir, "managed-runtime.json"), "utf8"),
    );
    assert.equal(runtimeJson.identityMode, "trusted_gateway");
    assert.equal(runtimeJson.token, prepared.token);
    assert.equal(runtimeJson.operatorToken, prepared.operatorToken);
    assert.equal(metaJson.version, 2);
    assert.equal(statSync(join(workspaceDir, "runtime.json")).mode & 0o077, 0);

    // Re-running prepare() reuses the same v2 config.
    const second = await manager.prepare(workspaceDir);
    assert.equal(second.token, prepared.token);
    assert.equal(second.operatorToken, prepared.operatorToken);
    assert.equal(second.namespace, prepared.namespace);

    assert.equal(await manager._probeStatus(prepared.url, prepared.operatorToken), true);

    // Real morphz serializes ServerIdentityMode as kebab-case "trusted-gateway".
    const realKebabManager = new ManagedRuntimeManager({
      fetch: async () =>
        Response.json({ started: true, identity_mode: "trusted-gateway" }),
    });
    assert.equal(await realKebabManager._probeStatus("http://127.0.0.1:1", "tok"), true);

    // startPrepared probes with operatorToken and passes trusted-gateway env.
    await manager.prepare(workspaceDir);
    const nonTrusted = new ManagedRuntimeManager({
      fetch: async () =>
        Response.json({ started: true, identity_mode: "default" }),
    });
    assert.equal(await nonTrusted._probeStatus("http://127.0.0.1:1", "tok"), false);

    // Test fresh startPrepared env with a non-running probe first.
    const freshManager = new ManagedRuntimeManager({
      env: { ...process.env, MORPHZ_APP_RUNTIME_BINARY: fakeBin },
      platform: process.platform,
      fetch: async () => Response.json({ started: false }),
      spawn: (_bin: string, _args: string[], opts: { env: Record<string, string | undefined> }) => {
        spawnedEnv = opts.env;
        const child = new EventEmitter() as EventEmitter & {
          exitCode: number | null;
          signalCode: string | null;
          stdout: { resume(): void };
          stderr: { resume(): void };
          kill(): void;
        };
        child.exitCode = null;
        child.signalCode = null;
        child.stdout = { resume() {} };
        child.stderr = { resume() {} };
        child.kill = () => {
          child.exitCode = 0;
          child.emit("exit", 0, null);
        };
        return child;
      },
    });
    try {
      const freshPrepared = await freshManager.prepare(workspaceDir);
      await freshManager.startPrepared(freshPrepared, freshPrepared.namespace);
      assert.equal(spawnedEnv?.MORPHZ_PERSONAL_WORKSPACE_NAMESPACE, freshPrepared.namespace);
      assert.equal(safeEnv({ MORPHZ_PERSONAL_WORKSPACE_NAMESPACE: "spoof" }, {}).MORPHZ_PERSONAL_WORKSPACE_NAMESPACE, undefined);
      assert.equal(spawnedEnv?.MORPHZ_DASHBOARD_TOKEN, freshPrepared.operatorToken);
      assert.equal(spawnedEnv?.MORPHZ_API_TOKEN, freshPrepared.token);
      assert.equal(spawnedEnv?.MORPHZ_SERVER_IDENTITY_MODE, "trusted-gateway");
      assert.equal(spawnedEnv?.MORPHZ_SERVER_IDENTITY_PROVIDER_ID, "morphz-host");
      assert.equal(spawnedEnv?.MORPHZ_SERVER_IDENTITY_SERVICE_TOKEN_ENV, "MORPHZ_API_TOKEN");
    } finally {
      await freshManager.stop();
    }
  } finally {
    await manager.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ManagedRuntimeManager upgrades v1 single-token config in place to v2 trusted_gateway", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-managed-v1-"));
  const fakeBin = join(dir, "fake-morphz");
  const workspaceDir = join(dir, "app-data");
  writeFileSync(fakeBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  chmodSync(fakeBin, 0o755);

  const namespace = randomUUID();
  const v1Url = "http://127.0.0.1:28991";
  const v1Token = "legacy-single-operator-token";
  const runtimeHome = join(workspaceDir, "managed-runtime");
  const ownedWorkspace = join(workspaceDir, "workspace");

  // Seed v1 layout using ManagedRuntimeManager's own directory expectations.
  mkdtempSync(join(dir, "seed-"));
  const { mkdirSync } = await import("node:fs");
  mkdirSync(workspaceDir, { recursive: true, mode: 0o700 });
  mkdirSync(runtimeHome, { recursive: true, mode: 0o700 });
  mkdirSync(ownedWorkspace, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(workspaceDir, "runtime.json"),
    JSON.stringify({ url: v1Url, token: v1Token, namespace }),
    { mode: 0o600 },
  );
  writeFileSync(
    join(workspaceDir, "managed-runtime.json"),
    JSON.stringify({
      version: 1,
      managed: true,
      namespace,
      token: v1Token,
      runtimeHome,
      workspace: ownedWorkspace,
      lastUrl: v1Url,
    }),
    { mode: 0o600 },
  );

  const manager = new ManagedRuntimeManager({
    env: { ...process.env, MORPHZ_APP_RUNTIME_BINARY: fakeBin },
    platform: process.platform,
    fetch: async () => Response.json({ started: false }),
  });
  try {
    const prepared = await manager.prepare(workspaceDir);
    assert.equal(prepared.managed, true);
    assert.equal(prepared.url, v1Url);
    assert.equal(prepared.namespace, namespace);
    assert.equal(prepared.operatorToken, v1Token);
    assert.notEqual(prepared.token, v1Token);

    const runtimeJson = JSON.parse(
      readFileSync(join(workspaceDir, "runtime.json"), "utf8"),
    );
    const metaJson = JSON.parse(
      readFileSync(join(workspaceDir, "managed-runtime.json"), "utf8"),
    );
    assert.equal(runtimeJson.url, v1Url);
    assert.equal(runtimeJson.namespace, namespace);
    assert.equal(runtimeJson.operatorToken, v1Token);
    assert.equal(runtimeJson.token, prepared.token);
    assert.equal(runtimeJson.identityMode, "trusted_gateway");
    assert.equal(metaJson.version, 2);
    assert.equal(metaJson.operatorToken, v1Token);
    assert.equal(metaJson.token, prepared.token);
  } finally {
    await manager.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Mac development installs a verified copy which survives Cargo rebuilds and failed updates", (t) => {
  const root = mkdtempSync(join(tmpdir(), "morphz-mac-install-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const release = join(root, "target", "release");
  const source = join(release, "morphz");
  const helper = join(root, "Applications", "Morphz Computer Use.app");
  const installed = join(root, ".morphz", "desktop-runtime", "morphz");
  mkdirSync(release, { recursive: true });
  writeFileSync(source, "cargo", { mode: 0o755 });
  const config = { identity: "A".repeat(40), source: "local-pin" };
  const verify = (file: string, role: string, pin = config.identity) => {
    assert.equal(pin, config.identity);
    if (file === helper) {
      assert.equal(role, "ai.morphz.computer-use");
      return;
    }
    assert.equal(role, "ai.morphz.runtime");
    if (readFileSync(file, "utf8") !== "signed") throw new Error("wrong leaf");
  };
  const sign = (file: string) => {
    assert.notEqual(file, source);
    assert.notEqual(file, installed);
    writeFileSync(file, "signed");
  };
  const options = { root, home: root, config, verify, sign };
  assert.equal(installDesktopRuntime(options), installed);
  assert.equal(readFileSync(source, "utf8"), "cargo");
  writeFileSync(source, "newer ad hoc build");
  assert.deepEqual(devRuntimeBinaryCandidates(root, "darwin", verify), [installed]);
  assert.deepEqual(devRuntimeBinaryCandidates(root, "linux", verify), [source]);
  assert.equal(
    resolveRuntimeBinary({
      env: { MORPHZ_APP_RUNTIME_BINARY: source },
      binaryCandidates: devRuntimeBinaryCandidates(root, "darwin", verify),
    }),
    source,
  );

  assert.throws(
    () => installDesktopRuntime({ ...options, config: { source: "default" } }),
    /pinned/,
  );
  assert.throws(
    () =>
      installDesktopRuntime({
        ...options,
        verify: () => {
          throw new Error("wrong helper");
        },
      }),
    /wrong helper/,
  );
  assert.throws(
    () => installDesktopRuntime({ ...options, sign: () => {} }),
    /wrong leaf/,
  );
  assert.equal(readFileSync(installed, "utf8"), "signed");
  writeFileSync(source, "signed");
  installDesktopRuntime({ ...options, sign: () => assert.fail("already signed") });
  writeFileSync(installed, "untrusted");
  const warning = t.mock.method(console, "warn", () => {});
  assert.deepEqual(devRuntimeBinaryCandidates(root, "darwin", verify), []);
  assert.equal(warning.mock.callCount(), 1);
});

test("devRuntimeBinaryCandidates prefers newest executable between release and debug with tie-break to release", () => {
  const repo = mkdtempSync(join(tmpdir(), "morphz-dev-bins-"));
  try {
    const releaseDir = join(repo, "target", "release");
    const debugDir = join(repo, "target", "debug");
    mkdirSync(releaseDir, { recursive: true });
    mkdirSync(debugDir, { recursive: true });

    const releaseBin = join(releaseDir, "morphz");
    const debugBin = join(debugDir, "morphz");
    writeFileSync(releaseBin, "#!/bin/sh\n", { mode: 0o755 });
    writeFileSync(debugBin, "#!/bin/sh\n", { mode: 0o755 });
    chmodSync(releaseBin, 0o755);
    chmodSync(debugBin, 0o755);

    const t1 = new Date("2026-01-01T00:00:00Z");
    const t2 = new Date("2026-01-02T00:00:00Z");

    // Equal timestamps -> release first
    utimesSync(releaseBin, t1, t1);
    utimesSync(debugBin, t1, t1);
    assert.deepEqual(devRuntimeBinaryCandidates(repo, "darwin"), [releaseBin, debugBin]);

    // Debug newer -> debug first
    utimesSync(debugBin, t2, t2);
    assert.deepEqual(devRuntimeBinaryCandidates(repo, "darwin"), [debugBin, releaseBin]);
    assert.equal(
      resolveRuntimeBinary({
        env: {},
        platform: "darwin",
        resourcesPath: "/tmp/nonexistent-resources",
        binaryCandidates: devRuntimeBinaryCandidates(repo, "darwin"),
      }),
      debugBin,
    );

    // Explicit env override and bundled resources/bin/morphz still beat binaryCandidates
    assert.equal(
      resolveRuntimeBinary({
        env: {},
        platform: "darwin",
        resourcesPath: "/tmp/mock-resources",
        existsSync: (p: string) =>
          p === "/tmp/mock-resources/bin/morphz" || p === debugBin,
        binaryCandidates: [debugBin],
      }),
      "/tmp/mock-resources/bin/morphz",
    );
    assert.equal(
      resolveRuntimeBinary({
        env: { MORPHZ_APP_RUNTIME_BINARY: releaseBin },
        platform: "darwin",
        resourcesPath: "/tmp/mock-resources",
        existsSync: (p: string) =>
          p === "/tmp/mock-resources/bin/morphz" || p === releaseBin || p === debugBin,
        binaryCandidates: [debugBin],
      }),
      releaseBin,
    );

    // Symlink or non-executable binaryCandidates are ignored
    rmSync(debugBin);
    symlinkSync(releaseBin, debugBin);
    assert.deepEqual(devRuntimeBinaryCandidates(repo, "darwin"), [releaseBin]);
    chmodSync(releaseBin, 0o644);
    assert.deepEqual(devRuntimeBinaryCandidates(repo, "darwin"), []);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("ManagedRuntimeManager upgrades sibling center/runtime/workspace layout in place and rejects arbitrary paths", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-sibling-center-"));
  const fakeBin = join(dir, "fake-morphz");
  writeFileSync(fakeBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  chmodSync(fakeBin, 0o755);

  const profileRoot = join(dir, "MorphzWork-development");
  const centerDir = join(profileRoot, "center");
  const siblingRuntime = join(profileRoot, "runtime");
  const siblingWorkspace = join(profileRoot, "workspace");
  mkdirSync(centerDir, { recursive: true, mode: 0o700 });
  mkdirSync(siblingRuntime, { recursive: true, mode: 0o700 });
  mkdirSync(siblingWorkspace, { recursive: true, mode: 0o700 });

  const namespace = randomUUID();
  const v1Url = "http://127.0.0.1:18089";
  const v1Token = "sibling-v1-operator-token";
  writeFileSync(
    join(centerDir, "runtime.json"),
    JSON.stringify({ url: v1Url, token: v1Token, namespace }),
    { mode: 0o600 },
  );
  writeFileSync(
    join(centerDir, "managed-runtime.json"),
    JSON.stringify({
      version: 1,
      managed: true,
      namespace,
      token: v1Token,
      runtimeHome: siblingRuntime,
      workspace: siblingWorkspace,
      lastUrl: v1Url,
    }),
    { mode: 0o600 },
  );

  let spawnedArgs: string[] = [];
  let spawnedEnv: Record<string, string | undefined> | undefined;
  const manager = new ManagedRuntimeManager({
    env: { ...process.env, MORPHZ_APP_RUNTIME_BINARY: fakeBin },
    platform: process.platform,
    fetch: async () => Response.json({ started: false }),
    spawn: (_bin: string, args: string[], opts: { env: Record<string, string | undefined> }) => {
      spawnedArgs = args;
      spawnedEnv = opts.env;
      const child = new EventEmitter() as EventEmitter & {
        exitCode: number | null;
        signalCode: string | null;
        stdout: { resume(): void };
        stderr: { resume(): void };
        kill(): void;
      };
      child.exitCode = null;
      child.signalCode = null;
      child.stdout = { resume() {} };
      child.stderr = { resume() {} };
      child.kill = () => {
        child.exitCode = 0;
        child.emit("exit", 0, null);
      };
      return child;
    },
  });

  try {
    const prepared = await manager.prepare(centerDir);
    assert.equal(prepared.managed, true);
    assert.equal(prepared.url, v1Url);
    assert.equal(prepared.namespace, namespace);
    assert.equal(prepared.runtimeHome, siblingRuntime);
    assert.equal(prepared.workspace, siblingWorkspace);
    assert.equal(prepared.operatorToken, v1Token);
    assert.notEqual(prepared.token, v1Token);

    await manager.startPrepared(prepared);
    assert.ok(spawnedArgs.includes(siblingWorkspace));
    assert.ok(spawnedArgs.includes(join(siblingRuntime, "morphz.toml")));
    assert.equal(spawnedEnv?.MORPHZ_HOME, siblingRuntime);
    assert.equal(
      spawnedEnv?.MORPHZ_STORAGE_SQLITE_PATH,
      join(siblingRuntime, "runtime.sqlite"),
    );

    // Re-running prepare() reuses the upgraded v2 sibling layout.
    const second = await manager.prepare(centerDir);
    assert.equal(second.managed, true);
    assert.equal(second.runtimeHome, siblingRuntime);
    assert.equal(second.workspace, siblingWorkspace);
    assert.equal(second.token, prepared.token);
    await manager.stop();

    // Arbitrary paths outside owned / sibling center layout must still be rejected.
    const sneakyDir = join(dir, "sneaky");
    mkdirSync(sneakyDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(sneakyDir, "runtime.json"),
      JSON.stringify({ url: v1Url, token: v1Token, namespace }),
      { mode: 0o600 },
    );
    writeFileSync(
      join(sneakyDir, "managed-runtime.json"),
      JSON.stringify({
        version: 1,
        managed: true,
        namespace,
        token: v1Token,
        runtimeHome: "/tmp/arbitrary-home",
        workspace: "/tmp/arbitrary-ws",
        lastUrl: v1Url,
      }),
      { mode: 0o600 },
    );
    assert.equal((await manager.prepare(sneakyDir)).managed, false);
  } finally {
    await manager.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("safeEnv forwards proxy and TLS cert env vars without leaking unrelated vars", () => {
  const result = safeEnv(
    {
      PATH: "/usr/bin",
      HTTPS_PROXY: "http://127.0.0.1:2080",
      NO_PROXY: "127.0.0.1,localhost",
      MORPHZ_HTTP_PROXY_MODE: "system",
      MORPHZ_WEB_READ_PROXY_MODE: "direct",
      MORPHZ_PROVIDER_PROXY_MODE: "system",
      MORPHZ_OAUTH_PROXY_MODE: "system",
      MORPHZ_COORDINATION_PROXY_MODE: "direct",
      SSL_CERT_FILE: "/etc/ssl/cert.pem",
      UNRELATED_SECRET: "should-not-leak",
    },
    { MORPHZ_HOME: "/tmp/home" },
  );
  assert.equal(result.PATH, "/usr/bin");
  assert.equal(result.HTTPS_PROXY, "http://127.0.0.1:2080");
  assert.equal(result.NO_PROXY, "127.0.0.1,localhost");
  assert.equal(result.MORPHZ_HTTP_PROXY_MODE, "system");
  assert.equal(result.MORPHZ_WEB_READ_PROXY_MODE, "direct");
  assert.equal(result.MORPHZ_PROVIDER_PROXY_MODE, "system");
  assert.equal(result.MORPHZ_OAUTH_PROXY_MODE, "system");
  assert.equal(result.MORPHZ_COORDINATION_PROXY_MODE, "direct");
  assert.equal(result.SSL_CERT_FILE, "/etc/ssl/cert.pem");
  assert.equal(result.MORPHZ_HOME, "/tmp/home");
  assert.equal(result.UNRELATED_SECRET, undefined);
});

test("ManagedRuntimeManager re-probes stale alreadyRunning status and waits readiness after startPrepared", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-managed-stale-ready-"));
  const fakeBin = join(dir, "fake-morphz");
  const workspaceDir = join(dir, "app-data");
  writeFileSync(fakeBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  chmodSync(fakeBin, 0o755);

  let statusChecks = 0;
  let spawnedCount = 0;
  const manager = new ManagedRuntimeManager({
    env: { ...process.env, MORPHZ_APP_RUNTIME_BINARY: fakeBin },
    platform: process.platform,
    fetch: async () => {
      statusChecks += 1;
      // 1st probe (in prepare): previous morphz still winding down -> true
      if (statusChecks === 1) {
        return Response.json({ started: true, identity_mode: "trusted-gateway" });
      }
      // 2nd probe (re-verify in startPrepared) + first readiness poll: not up yet -> false
      if (statusChecks <= 3) {
        return new Response(null, { status: 503 });
      }
      // Subsequent readiness poll: newly spawned child is healthy -> true
      return Response.json({ started: true, identity_mode: "trusted-gateway" });
    },
    spawn: () => {
      spawnedCount += 1;
      const child = new EventEmitter() as EventEmitter & {
        exitCode: number | null;
        signalCode: string | null;
        stdout: { resume(): void };
        stderr: EventEmitter & { resume(): void };
        kill(): void;
      };
      child.exitCode = null;
      child.signalCode = null;
      child.stdout = { resume() {} };
      const stderr = new EventEmitter() as EventEmitter & { resume(): void };
      stderr.resume = () => {};
      child.stderr = stderr;
      child.kill = () => {
        child.exitCode = 0;
        child.emit("exit", 0, null);
      };
      return child;
    },
  });

  try {
    const prepared = await manager.prepare(workspaceDir);
    assert.equal(prepared.managed, true);
    assert.equal(prepared.alreadyRunning, true);

    const started = await manager.startPrepared(prepared);
    assert.deepEqual(started, { started: true, alreadyRunning: false });
    assert.equal(spawnedCount, 1);

    const ready = await manager.whenReady({ timeoutMs: 2000 });
    assert.equal(ready, true);
  } finally {
    await manager.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
