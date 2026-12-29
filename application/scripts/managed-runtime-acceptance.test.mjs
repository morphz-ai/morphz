import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import {
  accessSync,
  constants,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runtimeBinaryPath } from "./runtime-path.mjs";

const require = createRequire(import.meta.url);
const { ManagedRuntimeManager } = require("../apps/desktop/managed-runtime.cjs");

test(
  "ManagedRuntimeManager boots bundled morphz cold, reuses port/token across restarts, preserves external runtime.json, and stops cleanly",
  { timeout: 60_000 },
  async () => {
    const binary = runtimeBinaryPath();
    accessSync(binary, process.platform === "win32" ? constants.F_OK : constants.X_OK);

    const root = mkdtempSync(join(tmpdir(), "morphz-managed-rt-"));
    const dataDir = join(root, "application-data");
    const managers = [];
    const createManager = () => {
      const manager = new ManagedRuntimeManager({
        env: { ...process.env, MORPHZ_APP_RUNTIME_BINARY: binary },
      });
      managers.push(manager);
      return manager;
    };
    const manager = createManager();

    try {
      const prepared = await manager.prepare(dataDir);
      assert.equal(prepared.managed, true);
      assert.equal(prepared.alreadyRunning, false);

      const runtimeCfg = JSON.parse(
        readFileSync(join(dataDir, "runtime.json"), "utf8"),
      );
      const managedMeta = JSON.parse(
        readFileSync(join(dataDir, "managed-runtime.json"), "utf8"),
      );
      assert.equal(runtimeCfg.url, prepared.url);
      assert.equal(runtimeCfg.token, prepared.token);
      assert.equal(runtimeCfg.operatorToken, prepared.operatorToken);
      assert.notEqual(runtimeCfg.token, runtimeCfg.operatorToken);
      assert.equal(runtimeCfg.identityMode, "trusted_gateway");
      assert.equal(runtimeCfg.namespace, prepared.namespace);
      assert.equal(managedMeta.managed, true);
      assert.equal(managedMeta.version, 2);
      assert.equal(managedMeta.token, runtimeCfg.token);
      assert.equal(managedMeta.operatorToken, runtimeCfg.operatorToken);

      const toml = readFileSync(
        join(dataDir, "managed-runtime", "morphz.toml"),
        "utf8",
      );
      assert.match(toml, /\[orchestrator\][\s\S]*response_annotations\s*=\s*"on"/);

      const startResult = await manager.startPrepared(prepared);
      assert.equal(startResult.started, true);
      const child = manager.child;
      assert.ok(child);
      assert.equal((await manager.startPrepared(prepared)).alreadyRunning, true);
      assert.equal(manager.child, child, "a concurrent start must retain the one owned process");
      // Do not race the manager's own bounded cold-start probe (15 seconds
      // plus its final HTTP request) with a shorter acceptance deadline.
      const ready = await manager.whenReady({ timeoutMs: 16_000 });
      assert.equal(ready, true, "bundled morphz must respond 200 on /api/admin/status");

      const statusRes = await fetch(`${prepared.url}/api/admin/status`, {
        headers: { Authorization: `Bearer ${prepared.operatorToken}` },
      });
      assert.equal(statusRes.status, 200);
      const status = await statusRes.json();
      assert.equal(status.started, true);
      assert.equal(status.identity_mode, "trusted-gateway");
      // Without a Host manifest, serve selects Core (Mini + concurrency)
      // plus the Runtime-owned Session IO delivery tool.
      assert.equal(status.tool_count, 8 + 3 + 1);

      // Gateway service token must NOT authorize operator-only admin routes.
      const nonOperatorStatusRes = await fetch(`${prepared.url}/api/admin/status`, {
        headers: { Authorization: `Bearer ${prepared.token}` },
      });
      assert.equal(nonOperatorStatusRes.status, 401);

      // Restarting manager with existing dataDir must preserve exact url/port/token.
      await manager.stop();
      await assert.rejects(
        fetch(`${prepared.url}/api/admin/status`, {
          headers: { Authorization: `Bearer ${prepared.operatorToken}` },
          signal: AbortSignal.timeout(400),
        }),
      );

      const manager2 = createManager();
      const prepared2 = await manager2.prepare(dataDir);
      assert.equal(prepared2.managed, true);
      assert.equal(prepared2.url, prepared.url);
      assert.equal(prepared2.token, prepared.token);
      assert.equal(prepared2.operatorToken, prepared.operatorToken);
      assert.equal(prepared2.namespace, prepared.namespace);
      // Desktop installs a private Host manifest before launching the full
      // catalog. This check only exercises registration, never calls the tool.
      const registration = {
        ...(process.platform === "win32"
          ? { endpoint: "http://127.0.0.1:65420/api/host-tools/call" }
          : { ipc_path: join(realpathSync(root), "app.sock") }),
        token: randomBytes(32).toString("hex"),
        context_ids: [`mw-context-${prepared2.namespace}`],
        definition: {
          name: "host_managed_probe",
          description: "Managed startup registration probe",
          parameters: { type: "object" },
        },
      };
      writeFileSync(
        prepared2.hostToolsPath,
        JSON.stringify({ protocol: 1, tools: [registration] }),
        { mode: 0o600, flag: "wx" },
      );
      await manager2.startPrepared(prepared2);
      assert.equal(await manager2.whenReady({ timeoutMs: 16_000 }), true);
      const hosted = await fetch(`${prepared2.url}/api/admin/status`, {
        headers: { Authorization: `Bearer ${prepared2.operatorToken}` },
      });
      assert.equal(hosted.status, 200);
      const hostedStatus = await hosted.json();
      assert.equal(hostedStatus.started, true);
      assert.equal(hostedStatus.identity_mode, "trusted-gateway");
      assert.ok(hostedStatus.tool_count >= 30, `Host tools: ${hostedStatus.tool_count}`);
      await manager2.stop();

      // External manual runtime.json must never be overwritten or spawned.
      const externalDir = join(root, "external-data");
      const externalCfg = {
        url: "http://127.0.0.1:18089",
        token: "external-user-token-0123456789abcdef",
        namespace: "11111111-1111-4111-8111-111111111111",
      };
      const reads = [];
      const manager3 = new ManagedRuntimeManager({
        env: { MORPHZ_APP_RUNTIME_BINARY: binary },
        async fetch(input) { reads.push(String(input)); throw new Error("Unexpected probe"); },
        spawn() { throw new Error("An unmanaged Runtime must not spawn"); },
      });
      managers.push(manager3);
      mkdirSync(externalDir, { mode: 0o700 });
      // A pre-existing user attachment has no ownership marker.
      writeFileSync(join(externalDir, "runtime.json"), JSON.stringify(externalCfg), {
        mode: 0o600,
      });
      const preparedExternal = await manager3.prepare(externalDir);
      assert.equal(preparedExternal.managed, false);
      assert.deepEqual(
        JSON.parse(readFileSync(join(externalDir, "runtime.json"), "utf8")),
        externalCfg,
      );
      // Even stale marker metadata cannot make a later external attachment
      // eligible for a privileged managed probe or default config write.
      writeFileSync(join(externalDir, "managed-runtime.json"), JSON.stringify({
        ...managedMeta,
        token: externalCfg.token,
        namespace: externalCfg.namespace,
        runtimeHome: join(externalDir, "managed-runtime"),
        workspace: join(externalDir, "workspace"),
      }), { mode: 0o600 });
      assert.equal((await manager3.prepare(externalDir)).managed, false);
      assert.deepEqual(reads, []);
    } finally {
      await Promise.allSettled(managers.map((candidate) => candidate.shutdown()));
      rmSync(root, { recursive: true, force: true });
    }
  },
);
