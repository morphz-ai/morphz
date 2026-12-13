import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { localAccess } from "../packages/core/src/model.js";
import { profileActualTransportFixture } from "./profile-actual-transport-fixture.js";

test(
  "Desktop submits two Runtime roots, Reader uses the live Job, removing one root preserves the other",
  {
    timeout: 120000,
    skip:
      process.env.MORPHZ_READER_IMPORT_RUNTIME_E2E !== "1" ||
      process.platform === "win32",
  },
  async () => {
    const f = await profileActualTransportFixture({
      desktopDirectories: true,
      responseAnnotations: "off",
      loseRestrictionReceipt: true,
    });
    const temp = mkdtempSync(join(tmpdir(), "morphz-directory-leases-"));
    try {
      const { client, options } = await f.embeddedClient();
      const projectId = "desktop_" + randomUUID().replaceAll("-", "");
      await client.call(
        "projects.create",
        { commandId: randomUUID(), projectId, title: "TEST 本机多目录" },
        options,
      );
      const selected = ["资料", "工作 2"].map((name) => join(temp, name));
      for (const dir of selected) mkdirSync(dir);
      const directories = f.localFiles!.selectDirectories(
        selected,
        projectId,
        projectId,
        localAccess,
      );
      const first = directories[0]!,
        second = directories[1]!;
      const source = "# TEST 原件\\n只从这次授权读取。";
      writeFileSync(join(first.path, "book.md"), source);
      const marker = "TEST_MULTI_ROOT_" + randomUUID();
      const commandId = randomUUID();
      const message = {
        commandId,
        operation: {
          type: "record-input",
          projectId,
          artifactId: null,
          artifactRevision: null,
          selection: "",
          body: marker,
          targetActantId: "morphz-agent",
          directories,
        },
      };
      const remove = (grantId: string) =>
        client.call(
          "directories.revoke",
          { projectId, conversationId: projectId, grantId },
          options,
        );
      const lease = () =>
        f.sql<{ requested_json: string; revision: number; status: string }>(
          "SELECT requested_json,revision,status FROM capability_leases WHERE id LIKE 'lease_write_%' LIMIT 2",
        );
      f.hold(marker);
      const receipt = await client.call("platform.message", message, options);
      await f.waitRequest(marker);
      assert.equal(lease().length, 1);
      assert.deepEqual(JSON.parse(lease()[0]!.requested_json).write_roots, [
        first.path,
        second.path,
      ]);
      const run = async (name: string, args: unknown) => {
        const since = f.requests.length;
        f.hold(marker);
        f.releaseWithTool(marker, name, args);
        await f.waitRequest(marker, since);
        const row = f.sql<{ payload: string }>(
          "SELECT payload FROM events WHERE topic='chat/tool_output' ORDER BY rowid DESC LIMIT 1",
        )[0];
        assert.ok(row, name);
        return JSON.parse(row.payload).text as string;
      };
      const write = (dir: string) =>
        run("write", {
          mode: "create",
          path: join(dir, "proof.txt"),
          content: "TEST_NATIVE_WRITE",
        });
      await write(first.path);
      assert.equal(
        readFileSync(join(first.path, "proof.txt"), "utf8"),
        "TEST_NATIVE_WRITE",
      );
      assert.match(
        await run("read", { path: join(first.path, "proof.txt") }),
        /TEST_NATIVE_WRITE/,
      );
      const book = () =>
        run("host_morphz", {
          action: "operations",
          operations: {
            action: "invoke",
            operationId: "reader.import",
            parameters: {
              source: {
                kind: "directory",
                grantId: first.grantId,
                path: "book.md",
              },
            },
          },
        });
      const imported = JSON.parse(await book());
      assert.equal(imported.ok, true, JSON.stringify(imported));
      assert.ok(imported.entityId);
      await remove(first.grantId);
      assert.equal(lease()[0]!.revision, 2);
      assert.deepEqual(JSON.parse(lease()[0]!.requested_json).write_roots, [
        second.path,
      ]);
      await write(second.path);
      assert.equal(
        readFileSync(join(second.path, "proof.txt"), "utf8"),
        "TEST_NATIVE_WRITE",
      );
      assert.doesNotMatch(await book(), /"ok":true/);
      assert.deepEqual(
        f.workspaceReadFailures.map(({ status }) => status),
        [403],
      );
      await remove(second.grantId);
      assert.equal(lease()[0]!.status, "revoked");
      assert.equal(lease()[0]!.revision, 3);
      assert.deepEqual(
        await client.call("platform.message", message, options),
        receipt,
      );
      assert.equal(lease().length, 1);
      assert.equal(lease()[0]!.status, "revoked");
      assert.equal(existsSync(join(f.runtimeRoot, "proof.txt")), false);
      f.releaseWithText(marker, "TEST_OK");
    } finally {
      await f.close();
      rmSync(temp, { recursive: true, force: true });
    }
  },
);
