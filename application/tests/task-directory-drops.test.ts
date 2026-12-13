import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import test from "node:test";
import { LocalFiles } from "../packages/application/src/local-files.js";
import { WorkspaceStore } from "../packages/application/src/store.js";
import {
  DirectoryLeases,
  selectedRoots,
} from "../packages/application/src/directory-leases.js";
import {
  executionFilesSchema,
  machineKey,
  taskDirectoryProofsFor,
} from "../packages/core/src/execution-files.js";
import { localAccess } from "../packages/core/src/model.js";
import { localInputFixture } from "./platform-local-input-fixture.js";

const { createComposerFileSelections } = createRequire(import.meta.url)(
  "../apps/desktop/composer-files.cjs",
);
const projectId = "first-project";
const targetId = "target-default";
const message = {
  type: "record-input",
  projectId,
  conversationId: projectId,
  artifactId: null,
  artifactRevision: null,
  selection: "",
  body: "TEST 本次任务",
  targetActantId: "morphz-agent",
  executionTargetId: targetId,
};

async function setup() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "morphz-task-drop-")));
  const root = join(dir, "临时目录");
  mkdirSync(root);
  const store = new WorkspaceStore(join(dir, "transport.sqlite"), {
    mode: "transport",
  });
  const stage = createComposerFileSelections(dir, 8, () => undefined);
  const config = join(dir, "local-file-references.json");
  const files = new LocalFiles(
    config,
    store.identity(),
    stage.verifyTaskDirectory,
  );
  const scope = [
    store.identity(),
    localAccess.principalId,
    projectId,
    projectId,
  ];
  async function drop(path = root) {
    const [entry] = await stage.stage(scope, targetId, [
      { path, name: "资料", mime: "" },
    ]);
    const { source, ...reference } = entry;
    const executionFiles = executionFilesSchema.parse([reference]);
    assert.ok(executionFiles[0]?.kind === "machine");
    const sources = { [machineKey(executionFiles[0])]: source };
    const proofs = taskDirectoryProofsFor(executionFiles, sources);
    return { executionFiles, proofs, source: source as string };
  }
  return {
    root,
    dir,
    files,
    store,
    drop,
    stage,
    config,
    scope,
    close() {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("本机文件夹仅授权给发送它的任务，同一回执可重试，下一条消息和历史引用均不继承", async () => {
  const f = await setup();
  let bridge: Awaited<ReturnType<typeof localInputFixture>> | undefined;
  try {
    const { executionFiles, proofs, source } = await f.drop();
    assert.equal(existsSync(f.config), false);
    assert.deepEqual(proofs, [source]);
    await assert.rejects(f.stage.read(f.scope, source));
    assert.throws(() => taskDirectoryProofsFor(executionFiles, {}), /重新拖入/);
    assert.deepEqual(taskDirectoryProofsFor([], { stale: source }), []);
    bridge = await localInputFixture(f.dir, f.store, f.files);
    const command = {
      commandId: randomUUID(),
      operation: { ...message, executionFiles, taskDirectoryProofs: proofs },
    };
    const sent = await bridge.send(command);
    assert.deepEqual(bridge.deliveredRoots(sent.entityId), [f.root]);
    assert.equal(
      JSON.stringify(bridge.input(sent.entityId)).includes(source),
      false,
    );
    assert.equal(bridge.input(sent.entityId).directories, undefined);
    assert.deepEqual(await bridge.app.platformMessage(command), sent);
    await assert.rejects(
      bridge.app.platformMessage({ ...command, commandId: randomUUID() }),
      /重新拖入/,
    );
    const plain = await bridge.send({
      commandId: randomUUID(),
      operation: message,
    });
    const reference = await bridge.send({
      commandId: randomUUID(),
      operation: { ...message, executionFiles },
    });
    assert.equal(bridge.deliveredRoots(plain.entityId), undefined);
    assert.equal(bridge.deliveredRoots(reference.entityId), undefined);
    assert.deepEqual(
      f.files.directories(projectId, projectId, localAccess),
      [],
    );
    assert.equal(existsSync(f.config), false);

    const settings = join(f.dir, "持续目录");
    mkdirSync(settings);
    const directories = f.files.selectDirectories(
      [settings],
      projectId,
      projectId,
      localAccess,
    );
    const again = await f.drop();
    assert.notEqual(again.source, source);
    const combined = await bridge.send({
      commandId: randomUUID(),
      operation: {
        ...message,
        executionFiles,
        directories,
        taskDirectoryProofs: again.proofs,
      },
    });
    assert.deepEqual(bridge.deliveredRoots(combined.entityId), [
      settings,
      f.root,
    ]);
    const later = await bridge.send({
      commandId: randomUUID(),
      operation: { ...message, directories },
    });
    assert.deepEqual(bridge.deliveredRoots(later.entityId), [settings]);
    assert.deepEqual(
      f.files.directories(projectId, projectId, localAccess),
      directories,
    );
    assert.deepEqual(selectedRoots(directories, [settings]), [settings]);
    assert.throws(
      () =>
        selectedRoots(
          directories,
          Array.from({ length: 8 }, (_, i) => join(f.root, String(i))),
        ),
      /8 个/,
    );

    // Recovery rebuilds spent proofs from the private outbox, without putting
    // them in the Runtime request or making a network call to reauthorize.
    const rows = (
      f.store.runtimeState() as {
        deliveries: Array<{
          inputId: string;
          sessionId: string;
          rootId: string | null;
          request: Record<string, unknown>;
          taskDirectoryProofs?: string[];
        }>;
      }
    ).deliveries;
    const row = rows.find((item) => item.inputId === sent.entityId)!;
    assert.deepEqual(row.taskDirectoryProofs, proofs);
    assert.equal(JSON.stringify(row.request).includes(source), false);
    const recovered = new DirectoryLeases();
    for (const item of rows) recovered.claimDrops(item);
    assert.throws(
      () => recovered.claimDrops({ ...row, inputId: randomUUID() }),
      /重新拖入/,
    );
  } finally {
    await bridge?.close();
    f.close();
  }
});

test("本机拖入凭据绑定原目录、原身份和对话，替换、改路径、跨节点或丢失文件夹必须拒绝", async () => {
  const f = await setup();
  let bridge: Awaited<ReturnType<typeof localInputFixture>> | undefined;
  try {
    const { source, proofs, executionFiles } = await f.drop();
    const ordinary = join(f.root, "a.txt");
    writeFileSync(ordinary, "TEST");
    assert.deepEqual((await f.drop(ordinary)).proofs, []);
    const reloaded = new LocalFiles(
      f.config,
      f.store.identity(),
      createComposerFileSelections(f.dir, 8, () => undefined)
        .verifyTaskDirectory,
    );
    const check = (id = projectId) =>
      reloaded.validateTaskDirectory(
        f.root,
        source,
        projectId,
        id,
        localAccess,
      );
    check();
    assert.throws(() => check("other-conversation"));
    assert.throws(() =>
      reloaded.validateTaskDirectory(f.root, source, projectId, projectId, {
        ...localAccess,
        principalId: "other",
      }),
    );
    bridge = await localInputFixture(f.dir, f.store, f.files);
    const send = (extra: Record<string, unknown>) =>
      bridge!.app.platformMessage({
        commandId: randomUUID(),
        operation: {
          ...message,
          executionFiles,
          taskDirectoryProofs: proofs,
          ...extra,
        },
      });
    await assert.rejects(
      send({ executionFiles: undefined }),
      /文件夹与授权不一致/,
    );
    await assert.rejects(
      send({
        executionFiles: [{ ...executionFiles[0], path: f.dir + sep }],
      }),
      /重新拖入/,
    );
    await assert.rejects(
      send({
        executionTargetId: "edge-node",
        executionFiles: [{ ...executionFiles[0], targetId: "edge-node" }],
      }),
      /本机/,
    );
    renameSync(f.root, f.root + "-moved");
    mkdirSync(f.root);
    await assert.rejects(send({}), /重新拖入/);
    assert.throws(() => check());
  } finally {
    await bridge?.close();
    f.close();
  }
});
