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
import { createServer } from "node:http";
import { LocalFiles } from "../packages/application/src/local-files.js";
import { Application } from "../packages/application/src/application.js";
import { openApplicationDomainsHost } from "../packages/application/src/application-domains-host.js";
import { RuntimeBridge } from "../packages/application/src/runtime.js";
import { WorkspaceStore } from "../packages/application/src/store.js";
import { localAccess, type RecordedInput, type Receipt } from "../packages/core/src/model.js";
import {
  directoryInputFormat,
  workInputData,
  workInputRequest,
} from "../packages/application/src/session-io.js";
import type { DirectoryGrant } from "../packages/core/src/local-files.js";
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

test("项目级默认读写目录由项目内所有对话自动继承，撤销后立即失效", async () => {
  const f = fixture();
  let inputFixture: Awaited<ReturnType<typeof localInputFixture>> | null = null;
  try {
    const projectGrant = f.files.authorizeProjectDirectory(
      f.root,
      "first-project",
      localAccess,
    );
    assert.equal(projectGrant.scope, "project");
    assert.equal(
      f.files.directories("first-project", undefined, localAccess).length,
      1,
    );
    const convA = f.files.directories("first-project", "conv-a", localAccess);
    const convB = f.files.directories("first-project", "conv-b", localAccess);
    assert.ok(convA.some((g) => g.grantId === projectGrant.grantId && g.scope === "project"));
    assert.ok(convB.some((g) => g.grantId === projectGrant.grantId && g.scope === "project"));
    // Conversation grant stays isolated to its conversation, while project grant spans all.
    const validatedA = f.files.validateDirectory(
      projectGrant,
      "first-project",
      "conv-a",
      localAccess,
    );
    assert.equal(validatedA.id, projectGrant.grantId);
    assert.equal(
      f.files.validateDirectory(
        projectGrant,
        "first-project",
        "conv-a",
        localAccess,
      ).root,
      projectGrant.path,
    );
    inputFixture = await localInputFixture(f.dir, f.store, f.files);
    const listProj = await inputFixture.app.directories({
      projectId: "first-project",
    });
    assert.equal(listProj.length, 1);
    assert.equal(listProj[0]?.grantId, projectGrant.grantId);
    await assert.rejects(
      inputFixture.app.directories(
        {
          projectId: "first-project",
          conversationId: "first-project",
          grantId: projectGrant.grantId,
        },
        true,
      ),
      /项目默认目录/,
    );
    await inputFixture.app.directories(
      { projectId: "first-project", grantId: projectGrant.grantId },
      true,
    );
    assert.equal(
      f.files.directories("first-project", "conv-b", localAccess).some((g) => g.grantId === projectGrant.grantId),
      false,
    );
    assert.throws(
      () =>
        f.files.validateDirectory(
          projectGrant,
          "first-project",
          "conv-b",
          localAccess,
        ),
      /未获授权/,
    );
  } finally {
    await inputFixture?.close();
    f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("项目级默认读写目录线缆序列化仅保留 Session IO v3 允许字段，不含 scope", () => {
  const f = fixture();
  try {
    const projectGrant = f.files.authorizeProjectDirectory(
      f.root,
      "first-project",
      localAccess,
    );
    assert.equal(projectGrant.scope, "project");
    const input: RecordedInput = {
      id: randomUUID(),
      projectId: "first-project",
      conversationId: "conv-a",
      artifactId: null,
      artifactRevision: null,
      selection: "",
      author: localAccess,
      targetActantId: "morphz-agent",
      body: "查看项目目录",
      directories: [projectGrant],
      status: "recorded",
      createdAt: "2026-12-13T02:00:00.000Z",
    };
    const data = workInputData(input) as {
      directories?: Array<Record<string, unknown>>;
    };
    const request = workInputRequest(input);
    assert.equal(request.message.format.version, "3");
    const allowedKeys = Object.keys(
      directoryInputFormat.schema.properties.directories.items.properties,
    ).sort();
    assert.deepEqual(allowedKeys, ["access", "grantId", "name", "path"]);
    assert.equal(data.directories?.length, 1);
    assert.deepEqual(Object.keys(data.directories![0]!).sort(), allowedKeys);
    assert.equal("scope" in data.directories![0]!, false);
    const wire = data.directories![0]! as DirectoryGrant;
    assert.equal(
      f.files.validateDirectory(wire, "first-project", "conv-a", localAccess).id,
      projectGrant.grantId,
    );
    assert.equal(
      f.files.validateDirectory(wire, "first-project", "conv-b", localAccess).id,
      projectGrant.grantId,
    );
  } finally {
    f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("项目目录发送不被 Runtime Session IO 严格校验拒绝，且旧带 scope 的失败投递在重试时自动清理并送达", async () => {
  const f = fixture();
  const projectGrant = f.files.authorizeProjectDirectory(
    f.root,
    "first-project",
    localAccess,
  );
  const allowedKeys = Object.keys(
    directoryInputFormat.schema.properties.directories.items.properties,
  ).sort();
  const sessions = new Map<
    string,
    {
      id: string;
      context_id: string;
      permission_mode?: string;
      sandbox_mode?: string | null;
    }
  >();
  const accepted = new Map<string, { sessionId: string; body: Record<string, any> }>();
  const rejectedStatuses: number[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = chunks.length
      ? JSON.parse(Buffer.concat(chunks).toString())
      : null;
    const path = new URL(request.url!, "http://localhost").pathname;
    const sessionId = path.split("/")[3]!;
    response.setHeader("Content-Type", "application/json");
    const send = (value: unknown) => response.end(JSON.stringify(value));
    if (path === "/api/admin/status") return send({ model: "fixture" });
    if (path === "/api/session-io/capabilities")
      return send({ enabled: true, client_metadata: true, formats: [] });
    if (path === "/api/admin/approvals") return send({ approvals: [] });
    if (path === "/api/sessions" && request.method === "POST") {
      sessions.set(body.id, { id: body.id, context_id: body.mount.context_id });
      return send(sessions.get(body.id));
    }
    if (path.endsWith("/principal"))
      return send({
        ...sessions.get(sessionId),
        session_id: sessionId,
        principal_id: "fixture-human",
        capabilities: [],
      });
    if (path.endsWith("/events")) return send({ events: [] });
    if (path.endsWith("/io/messages")) {
      const dirs = body?.message?.content?.value?.directories;
      if (Array.isArray(dirs)) {
        for (const item of dirs) {
          const extra = Object.keys(item ?? {}).filter(
            (key) => !allowedKeys.includes(key),
          );
          if (extra.length > 0) {
            rejectedStatuses.push(422);
            response.statusCode = 422;
            return send({
              error: {
                code: "schema_validation_failed",
                message: `Additional properties are not allowed (${extra.join(", ")})`,
              },
            });
          }
        }
      }
      assert.deepEqual(body.activation.write_roots, [projectGrant.path]);
      accepted.set(body.client_message_id, { sessionId, body });
      return send({
        accepted: true,
        write_lease: {
          id: "lease_write_" + "3".repeat(64),
          revision: 1,
          expires_at: "2099-12-01T00:00:00Z",
        },
        event_id: `root-${body.client_message_id}`,
      });
    }
    if (request.method === "PATCH") {
      const session = sessions.get(sessionId);
      if (session && body && typeof body === "object") {
        if (typeof body.permission_mode === "string") {
          session.permission_mode = body.permission_mode;
          session.sandbox_mode = null;
        }
      }
    }
    response.statusCode = sessions.has(sessionId) ? 200 : 404;
    return send(sessions.get(sessionId) ?? {});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const namespace = randomUUID();
  const runtimeConfig = {
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    token: "unit-fixture",
    namespace,
  };
  let domains: Awaited<ReturnType<typeof openApplicationDomainsHost>> | undefined;
  let runtime: RuntimeBridge | undefined;
  let binding: ReturnType<
    Awaited<ReturnType<typeof openApplicationDomainsHost>>["bindRuntime"]
  > | undefined;
  try {
    domains = await openApplicationDomainsHost(f.dir, f.store);
    runtime = new RuntimeBridge(f.store, runtimeConfig);
    binding = domains.bindRuntime(runtime, f.files);
    const app = new Application(f.store, {
      runtime,
      localFiles: f.files,
      platformWork: domains.work,
      platformDocuments: domains.content,
    }).session(localAccess);
    await app.createPlatformProject({
      commandId: randomUUID(),
      projectId: "first-project",
      title: "项目目录测试",
    });

    const conversationId = randomUUID();
    const freshReceipt = (await app.platformMessage({
      commandId: randomUUID(),
      operation: {
        type: "record-input",
        projectId: "first-project",
        conversationId,
        newConversation: { title: "对话 1" },
        artifactId: null,
        artifactRevision: null,
        selection: "",
        body: "测试项目级目录",
        targetActantId: "morphz-agent",
        directories: [projectGrant],
      },
    })) as Receipt;
    const deliveryOf = (id: string) => {
      const state = f.store.runtimeState() as {
        deliveries: Array<{
          inputId: string;
          rootId: string | null;
          state: string;
          error: string | null;
          runtimePostAttempted: boolean;
          request: {
            message: {
              content: {
                value: {
                  directories?: Array<Record<string, unknown>>;
                };
              };
            };
          };
        }>;
      };
      const found = state.deliveries.find((d) => d.inputId === id);
      assert.ok(found);
      return found;
    };
    const deadline1 = Date.now() + 5000;
    while (!deliveryOf(freshReceipt.entityId).rootId && Date.now() < deadline1) {
      await runtime.tick();
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(
      deliveryOf(freshReceipt.entityId).rootId,
      JSON.stringify(deliveryOf(freshReceipt.entityId)),
    );
    assert.equal(rejectedStatuses.length, 0);
    assert.equal(
      "scope" in
        accepted.get(freshReceipt.entityId)!.body.message.content.value
          .directories[0],
      false,
    );

    const legacyReceipt = (await app.platformMessage({
      commandId: randomUUID(),
      operation: {
        type: "record-input",
        projectId: "first-project",
        conversationId,
        artifactId: null,
        artifactRevision: null,
        selection: "",
        body: "历史 422 消息重试",
        targetActantId: "morphz-agent",
        directories: [projectGrant],
      },
    })) as Receipt;
    await runtime.stop();
    await domains.unbindRuntime(binding.authority);
    binding = undefined;

    const corrupted = f.store.runtimeState() as {
      deliveries: Array<Record<string, any>>;
    };
    const legacyDelivery = corrupted.deliveries.find(
      (d) => d.inputId === legacyReceipt.entityId,
    )!;
    legacyDelivery.state = "failed";
    legacyDelivery.rootId = null;
    delete legacyDelivery.acceptedEventId;
    delete legacyDelivery.rejection;
    legacyDelivery.runtimePostAttempted = true;
    legacyDelivery.error = "Morphz 请求失败（HTTP 422），可重试发送。";
    legacyDelivery.request.message.content.value.directories[0].scope = "project";
    f.store.saveRuntimeState(corrupted);

    runtime = new RuntimeBridge(f.store, runtimeConfig);
    binding = domains.bindRuntime(runtime, f.files);
    const reopenedApp = new Application(f.store, {
      runtime,
      localFiles: f.files,
      platformWork: domains.work,
      platformDocuments: domains.content,
    }).session(localAccess);

    await reopenedApp.sendInput(legacyReceipt.entityId);
    const deadline2 = Date.now() + 5000;
    while (!deliveryOf(legacyReceipt.entityId).rootId && Date.now() < deadline2) {
      await runtime.tick();
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(deliveryOf(legacyReceipt.entityId).rootId);
    assert.equal(rejectedStatuses.length, 0);
    const retriedDirs =
      accepted.get(legacyReceipt.entityId)!.body.message.content.value
        .directories;
    assert.deepEqual(Object.keys(retriedDirs[0]).sort(), allowedKeys);
    assert.equal("scope" in retriedDirs[0], false);
  } finally {
    if (runtime) await runtime.stop();
    if (domains && binding) await domains.unbindRuntime(binding.authority);
    if (domains) await domains.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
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
