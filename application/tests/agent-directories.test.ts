import { DirectoryLeases } from "../packages/application/src/directory-leases.js";
import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  symlinkSync,
  renameSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { LocalFiles } from "../packages/application/src/local-files.js";
import { WorkspaceStore } from "../packages/application/src/store.js";
import { localAccess } from "../packages/core/src/model.js";
import { workInputRequest } from "../packages/application/src/session-io.js";
import {
  assertNoLocalBusinessData,
  localInputFixture,
} from "./platform-local-input-fixture.js";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "morphz-directory-test-"));
  const root = join(dir, "repo");
  mkdirSync(root);
  writeFileSync(join(root, "main.ts"), "export const value = 1;\n");
  const store = new WorkspaceStore(join(dir, "transport.sqlite"), {
    mode: "transport",
  });
  const config = join(dir, "grants.json");
  const files = new LocalFiles(config, store.identity());
  const ref = files.authorizeDirectory(
    root,
    "first-project",
    "first-project",
    localAccess,
  );
  return { dir, root, store, config, files, ref };
}

test("目录权限独立于附件/打开文件，按身份、工作空间和对话授权；旧只读授权不升级", () => {
  const f = fixture();
  try {
    assert.equal(
      f.files.directories("first-project", "other-conversation", localAccess)
        .length,
      0,
    );
    assert.throws(
      () =>
        f.files.validateDirectory(
          f.ref,
          "first-project",
          "other-conversation",
          localAccess,
        ),
      /对话/,
    );
    assert.throws(() =>
      f.files.validateDirectory(f.ref, "first-project", "first-project", {
        principalId: "other",
        actantId: "owner",
      }),
    );
    assert.throws(() =>
      f.files.validateDirectory(
        { ...f.ref, path: "/tmp/other" },
        "first-project",
        "first-project",
        localAccess,
      ),
    );
    const old = f.files.select(f.root, "first-project", localAccess);
    assert.notEqual(old.reference.grantId, f.ref.grantId);
    assert.throws(() =>
      f.files.validateDirectory(
        { ...f.ref, grantId: old.reference.grantId },
        "first-project",
        "first-project",
        localAccess,
      ),
    );
    assertNoLocalBusinessData(f.dir);
    assert.deepEqual(
      (f.store.runtimeState() as { deliveries?: unknown[] } | null)
        ?.deliveries ?? [],
      [],
    );
    assert.doesNotMatch(readFileSync(f.config, "utf8"), /export const/);
    assert.deepEqual(
      new LocalFiles(f.config, f.store.identity()).directories(
        "first-project",
        "first-project",
        localAccess,
      ),
      [f.ref],
    );
  } finally {
    f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("多选一次落盘，不扫描内容、不扩大只读授权，选择失败不保留部分目录", () => {
  const f = fixture();
  try {
    const second = join(f.dir, "second");
    const link = join(f.dir, "link");
    mkdirSync(second);
    symlinkSync(second, link);
    const choose = (paths: string[]) =>
      f.files.selectDirectories(
        paths,
        "first-project",
        "first-project",
        localAccess,
      );
    assert.throws(() => choose([second, link]));
    const list = (files = f.files) =>
      files.directories("first-project", "first-project", localAccess);
    assert.deepEqual(list(), [f.ref]);
    assert.deepEqual(list(new LocalFiles(f.config, f.store.identity())), [
      f.ref,
    ]);
    assert.throws(() => choose(Array(9).fill(second)));
    const selections = choose([second, f.root, second]);
    assert.equal(selections.length, 2);
    assert.equal(list().length, 2);
    assert.throws(() =>
      f.files.read(f.ref.grantId, "main.ts", "first-project", localAccess),
    );
    assert.throws(() =>
      f.files.revoke(f.ref.grantId, "first-project", localAccess),
    );
    renameSync(second, second + "-old");
    mkdirSync(second);
    assert.throws(
      () =>
        f.files.validateDirectory(
          selections[0]!,
          "first-project",
          "first-project",
          localAccess,
        ),
      /替换/,
    );
  } finally {
    f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("持久输入固定目录授权，Agent 不可利用另一会话或旧输入获取新增权限", async () => {
  const f = fixture();
  let inputFixture: Awaited<ReturnType<typeof localInputFixture>> | undefined;
  try {
    inputFixture = await localInputFixture(f.dir, f.store, f.files);
    const app = inputFixture.app;
    const operation = {
      type: "record-input" as const,
      projectId: "first-project",
      conversationId: "first-project",
      artifactId: null,
      artifactRevision: null,
      selection: "",
      body: "修改目录内的代码",
      targetActantId: "morphz-agent",
      directories: [f.ref],
    };
    const command = { commandId: randomUUID(), operation };
    const receipt = await inputFixture.send(command);
    const input = inputFixture.input(receipt.entityId);
    assert.equal(workInputRequest(input).message.format.version, "3");
    let activeInput = input.id;
    const agent = inputFixture.tools(() => activeInput);
    const envelope = {
      protocol: 1,
      tool: "host_morphz",
      invocation: {
        job_id: "job",
        tool_call_id: "call",
        session_id: "session",
        context_id: "context",
        principal_id: "principal",
        agent_id: "agent",
        thread_id: "thread",
        target_id: "target",
      },
      arguments: { grantId: f.ref.grantId, entry: "main.ts" },
    };
    const activation = workInputRequest(input).activation;
    assert.ok("write_roots" in activation);
    assert.deepEqual(activation.write_roots, [f.ref.path]);
    assert.deepEqual(inputFixture.deliveredRoots(input.id), [f.ref.path]);
    await assert.rejects(agent.call(envelope), /范围/);
    await assert.rejects(
      app.platformMessage({
        commandId: randomUUID(),
        operation: { ...operation, executionTargetId: "remote-machine" },
      }),
      /本机执行节点/,
    );
    await assert.rejects(
      app.platformMessage({
        commandId: randomUUID(),
        operation: { ...operation, directories: [{ ...f.ref, path: f.dir }] },
      }),
      /授权/,
    );
    const noDirectories = await inputFixture.send({
      commandId: randomUUID(),
      operation: { ...operation, directories: undefined },
    });
    activeInput = noDirectories.entityId;
    assert.equal(inputFixture.deliveredRoots(activeInput), undefined);
    await assert.rejects(
      Promise.resolve().then(() => agent.call(envelope)),
      /范围/,
    );
    await assert.rejects(
      app.platformMessage({
        commandId: randomUUID(),
        operation: { ...operation, conversationId: "other" },
      }),
      /对话/,
    );
    activeInput = input.id;
    await app.directories(
      {
        projectId: "first-project",
        conversationId: "first-project",
        grantId: f.ref.grantId,
      },
      true,
    );
    await assert.rejects(
      Promise.resolve().then(() => agent.call(envelope)),
      /范围/,
    );
    assert.equal(inputFixture.revocations.length, 1);
    assert.deepEqual(await app.platformMessage(command), receipt);
    await assert.rejects(
      app.platformMessage({
        ...command,
        operation: { ...operation, body: "another request" },
      }),
      /操作标识已用于另一条输入/,
    );
    await assert.rejects(
      app.platformMessage({
        commandId: randomUUID(),
        operation,
      }),
      /未获授权/,
    );
    renameSync(f.root, f.root + "-moved");
    assert.equal(
      f.files.directories("first-project", "first-project", localAccess).length,
      0,
    );
  } finally {
    await inputFixture?.close();
    f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("撤销等待在途接收，并在重开后按原消息核对丢失的回执，不重发或遍历历史", async () => {
  const f = fixture();
  try {
    const make = (key: string) => ({
      inputId: key,
      sessionId: "session",
      rootId: null,
      runtimePostAttempted: true,
      request: { activation: { write_roots: [f.ref.path] } },
      platformSource: { author: localAccess, directories: [f.ref] },
    });
    const recovered = make("lost");
    const leases = new DirectoryLeases<ReturnType<typeof make>>();
    leases.index(structuredClone(recovered));
    const issued = (digit: string) => ({
      id: "lease_write_" + digit.repeat(64),
      revision: 1,
      expires_at: "2099-12-01T00:00:00Z",
    });
    const active = make("in-flight");
    const order: string[] = [];
    const posting = leases.exclusive(async () => {
      await Promise.resolve();
      leases.accepted(active, issued("a"));
      order.push("received");
    });
    const saved: string[] = [];
    const removal = leases.exclusive(() =>
      leases.remove(
        f.ref.grantId,
        localAccess,
        async (path, method, body, author) => {
          assert.deepEqual(author, localAccess);
          order.push(method);
          if (method === "GET") {
            assert.equal(
              path,
              "/api/sessions/session/messages/by-client-id/lost?include_write_lease=true",
            );
            return {
              event: {
                id: "accepted",
                payload: { session_id: "session", client_message_id: "lost" },
              },
              write_lease: {
                ...issued("b"),
                status: "active",
                requested: { write_roots: [f.ref.path] },
              },
            };
          }
          assert.equal(method, "DELETE");
          assert.deepEqual(body, { expected_revision: 1 });
          return {
            ...issued(path.endsWith("a") ? "a" : "b"),
            revision: 2,
            status: "revoked",
            requested: { write_roots: [f.ref.path] },
          };
        },
        (item) => saved.push(item.inputId),
      ),
    );
    await Promise.all([posting, removal]);
    assert.deepEqual(order, ["received", "GET", "DELETE", "DELETE"]);
    assert.deepEqual(saved, ["lost", "in-flight"]);
    await leases.remove(
      f.ref.grantId,
      localAccess,
      async () => assert.fail("already revoked"),
      () => assert.fail(),
    );
  } finally {
    f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});
