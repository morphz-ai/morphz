import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const { runtimeBinaryPath } = require("../scripts/runtime-path.mjs");
const { resolveRuntimeBinary } = require("../apps/desktop/managed-runtime.cjs");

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
