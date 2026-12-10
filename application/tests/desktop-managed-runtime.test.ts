import assert from "node:assert/strict";
import { createRequire } from "node:module";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const require = createRequire(import.meta.url);
const { ManagedRuntimeManager, resolveRuntimeBinary } = require(
  resolve("apps/desktop/managed-runtime.cjs"),
);

const RELEASE_RUNTIME_BIN = resolve("../target/release/morphz");

test("ManagedRuntimeManager resolves explicit/bundled binary and skips cleanly when disabled or missing", () => {
  assert.equal(
    resolveRuntimeBinary({
      env: { MORPHZ_APP_DISABLE_MANAGED_RUNTIME: "1", MORPHZ_APP_RUNTIME_BINARY: RELEASE_RUNTIME_BIN },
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

test(
  "ManagedRuntimeManager boots bundled morphz cold, reuses port/token across restarts, preserves external runtime.json, and stops cleanly",
  { timeout: 60_000 },
  async () => {
    assert.ok(
      existsSync(RELEASE_RUNTIME_BIN),
      `Expected built release binary at ${RELEASE_RUNTIME_BIN}`,
    );

    const root = mkdtempSync(join(tmpdir(), "morphz-managed-rt-"));
    const dataDir = join(root, "application-data");
    const manager = new ManagedRuntimeManager({
      env: {
        ...process.env,
        MORPHZ_APP_RUNTIME_BINARY: RELEASE_RUNTIME_BIN,
      },
    });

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
      assert.equal(runtimeCfg.namespace, prepared.namespace);
      assert.equal(managedMeta.managed, true);
      assert.equal(managedMeta.token, runtimeCfg.token);

      const toml = readFileSync(
        join(dataDir, "managed-runtime", "morphz.toml"),
        "utf8",
      );
      assert.match(toml, /\[orchestrator\][\s\S]*response_annotations\s*=\s*"on"/);

      const startResult = await manager.startPrepared(prepared);
      assert.equal(startResult.started, true);
      const ready = await manager.whenReady({ timeoutMs: 12_000 });
      assert.equal(ready, true, "bundled morphz must respond 200 on /api/admin/status");

      const statusRes = await fetch(`${prepared.url}/api/admin/status`, {
        headers: { Authorization: `Bearer ${prepared.token}` },
      });
      assert.equal(statusRes.status, 200);
      const status = (await statusRes.json()) as {
        started: boolean;
        tool_count: number;
      };
      assert.equal(status.started, true);
      assert.ok(status.tool_count >= 30);

      // Restarting manager with existing dataDir must preserve exact url/port/token.
      await manager.stop();
      await assert.rejects(
        fetch(`${prepared.url}/api/admin/status`, {
          headers: { Authorization: `Bearer ${prepared.token}` },
          signal: AbortSignal.timeout(400),
        }),
      );

      const manager2 = new ManagedRuntimeManager({
        env: {
          ...process.env,
          MORPHZ_APP_RUNTIME_BINARY: RELEASE_RUNTIME_BIN,
        },
      });
      const prepared2 = await manager2.prepare(dataDir);
      assert.equal(prepared2.managed, true);
      assert.equal(prepared2.url, prepared.url);
      assert.equal(prepared2.token, prepared.token);
      assert.equal(prepared2.namespace, prepared.namespace);
      await manager2.startPrepared(prepared2);
      assert.equal(await manager2.whenReady({ timeoutMs: 12_000 }), true);
      await manager2.stop();

      // External manual runtime.json must never be overwritten or spawned.
      const externalDir = join(root, "external-data");
      const externalCfg = {
        url: "http://127.0.0.1:18089",
        token: "external-user-token-0123456789abcdef",
        namespace: "11111111-1111-4111-8111-111111111111",
      };
      const manager3 = new ManagedRuntimeManager({
        env: {
          ...process.env,
          MORPHZ_APP_RUNTIME_BINARY: RELEASE_RUNTIME_BIN,
        },
      });
      await manager3.prepare(externalDir);
      await manager3.stop();
      // Now replace runtime.json with an unmanaged external one & drop managed-runtime.json marker check.
      writeFileSync(join(externalDir, "runtime.json"), JSON.stringify(externalCfg), {
        mode: 0o600,
      });
      const preparedExternal = await manager3.prepare(externalDir);
      assert.equal(preparedExternal.managed, false);
      assert.deepEqual(
        JSON.parse(readFileSync(join(externalDir, "runtime.json"), "utf8")),
        externalCfg,
      );
    } finally {
      await manager.shutdown().catch(() => {});
      rmSync(root, { recursive: true, force: true });
    }
  },
);
