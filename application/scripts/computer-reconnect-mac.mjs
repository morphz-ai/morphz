// Opt-in local integration. Only an isolated Runtime, a disposable Edge
// identity and the harmless status command. No browser, screenshot or input.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { openTestAssignment } from "./browser-test-mac.mjs";
import {
  profileActualTransportFixture,
  profileFixtureObservationResult,
} from "../tests/profile-actual-transport-fixture.ts";

const binary = process.env.MORPHZ_APP_EDGE_BINARY;
assert.ok(
  binary?.endsWith("/morphz-edge"),
  "Provide a signed MORPHZ_APP_EDGE_BINARY",
);
assert.ok(process.env.MORPHZ_APP_RUNTIME_BINARY?.endsWith("/morphz"));
const root = mkdtempSync(join(tmpdir(), "morphz-computer-reconnect-"));
const workspace = join(root, "workspace");
const target = "edge-computer-reconnect";
const options = {
  cwd: workspace,
  env: {
    HOME: process.env.HOME,
    PATH: process.env.PATH,
    TMPDIR: process.env.TMPDIR,
    MORPHZ_HOME: join(root, "edge"),
    MORPHZ_BROWSER_HOME: join(root, "browser"),
  },
};
const args = [
  "--workspace",
  workspace,
  "--credential-file",
  join(root, "identity.json"),
  "--no-auto-update",
];
let fixture, edge;
async function stopEdge() {
  if (edge?.exitCode === null && edge.signalCode === null) {
    const exited = once(edge, "exit");
    edge.kill("SIGTERM");
    await exited;
  }
}

async function check(id, index) {
  const { marker } = await openTestAssignment(
    fixture,
    id,
    index,
    "computer_use",
  );
  const before = fixture.requests.length;
  fixture.hold(marker);
  fixture.releaseWithTool(marker, "computer_use", { action: "status" });
  const req = await fixture.waitRequest(marker, before, 20000);
  const [job] = fixture.sql(
    "SELECT status,substr(error,1,180) AS error FROM execution_jobs WHERE target_id=? AND tool_name='computer_use' ORDER BY created_at DESC,id DESC LIMIT 1",
    id,
  );
  assert.equal(job?.status, "succeeded", job?.error);
  const result = profileFixtureObservationResult(req, "computer_use");
  assert.ok(
    result.verified_peer && result.local_control && result.protocol === 3,
  );
  assert.ok(!fixture.sql("SELECT 1 FROM approval_requests LIMIT 1").length);
  console.log(
    "PASS",
    id,
    "authenticated status",
    index,
    "screen permission",
    result.screen_capture,
    "accessibility",
    result.accessibility,
  );
  fixture.release(marker);
}
try {
  mkdirSync(workspace);
  fixture = await profileActualTransportFixture({
    deterministicTool: () => ({ text: "MZ_STATUS_DONE" }),
  });
  await check("target-default", 1);
  const { server, code } = await fixture.createTemporaryEdgePairing();
  assert.equal(new URL(server).hostname, "127.0.0.1");
  execFileSync(
    binary,
    [
      "pair",
      ...args,
      "--server-url",
      server,
      "--pairing-code",
      code,
      "--node-name",
      "Mac fixture",
    ],
    { ...options, stdio: "ignore" },
  );
  for (const turn of [2, 3]) {
    const previous = fixture.sql(
      "SELECT last_seen_at FROM execution_targets WHERE id=? LIMIT 1",
      target,
    )[0]?.last_seen_at;
    edge = spawn(
      binary,
      [
        "run",
        ...args,
        "--workers",
        "1",
        "--target-name",
        "Mac fixture",
        "--target-id",
        target,
      ],
      { ...options, stdio: "ignore" },
    );
    await expect
      .poll(
        () => {
          const row = fixture.sql(
            "SELECT capabilities_json,last_seen_at FROM execution_targets WHERE id=? LIMIT 1",
            target,
          )[0];
          return (
            !!row &&
            row.last_seen_at !== previous &&
            JSON.parse(row.capabilities_json).includes("computer_use")
          );
        },
        { timeout: 12000 },
      )
      .toBeTruthy();
    await check(target, turn);
    await stopEdge();
  }
  console.log(
    "PASS one pairing, two Edge processes, no on-device connection prompt",
  );
} finally {
  await stopEdge();
  await fixture?.close();
  rmSync(root, { recursive: true, force: true });
}
