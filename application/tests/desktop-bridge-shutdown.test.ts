import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { openEmbeddedApplication } from "../apps/desktop/application-host.js";
import { localAccess } from "../packages/core/src/model.js";

test("Desktop closes its local API without waiting for an idle bridge poll to expire", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "morphz-desktop-drain-"));
  const profile = join(directory, "profile");
  mkdirSync(profile);
  let host: Awaited<ReturnType<typeof openEmbeddedApplication>> | undefined;
  t.after(async () => {
    try {
      await host?.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
  host = await openEmbeddedApplication(directory, profile);
  const owner = host.connection.application.session(localAccess, () => {});
  const { collaborator, plaintext } = await owner.createCollaborator({
    name: "Test bridge",
    kind: "agent",
    outboundDriver: "agy",
  });
  const poll = fetch(
    `${host.localApiUrl()}/api/platform/collaborators/bridge/poll?driver=agy&waitSeconds=5`,
    { headers: { Authorization: `Bearer ${plaintext}` } },
  );
  // Wait for a real authenticated poll before starting shutdown.
  const deadline = performance.now() + 3000;
  while (!(await owner.getCollaboratorBridgeStatus(collaborator.id)).connected) {
    assert.ok(performance.now() < deadline, "bridge did not connect");
    await delay(10);
  }
  const start = performance.now();
  const [response] = await Promise.all([poll, host.close(), host.close()]);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { invocations: [] });
  assert.ok(
    performance.now() - start < 2500,
    "shutdown waited for the poll timeout",
  );
  assert.equal(existsSync(join(directory, "local-api.json")), false);
});
