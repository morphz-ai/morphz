import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import {
  executionFilesSchema,
  isMachineDirectory,
} from "../packages/core/src/execution-files.js";
import {
  browserDisplayName,
  browserTargetPresentation,
  detectBrowser,
} from "../packages/browser-edge/src/presentation.js";
import { browserProgram } from "../packages/browser-edge/src/program-contract.js";
import {
  packProgramResult,
  programResultFile,
  programResultHeader,
} from "../packages/browser-edge/src/program-result.js";
import {
  BrowserWorkspace,
  readBrowserText,
  workspaceParts,
} from "../packages/browser-edge/src/workspace.js";
import {
  resourceReadArgs,
  readBrowserResource,
} from "../packages/browser-edge/src/resource-read.js";
import { browserEdgeProxyPath } from "../apps/service/src/browser-edge.js";
import { workInputRequest } from "../packages/application/src/session-io.js";
import type { Workspace } from "../packages/core/src/model.js";

test("read enumerates Browser Workspace recursively with selection-bound continuations", async () => {
  const file = { kind: "file" };
  const directory = (items: Record<string, unknown>) => ({
    kind: "directory",
    async *entries() {
      yield* Object.entries(items);
    },
    async isSameEntry(other: unknown) {
      return this === other;
    },
  });
  const root = directory({
    "one.rs": file,
    src: directory({ "two.rs": file, ".skip.rs": file, "other.ts": file }),
    imports: directory({ "secret.rs": file }),
    ".private": directory({ "another.rs": file }),
  });
  const workspace = new BrowserWorkspace(
    root as unknown as FileSystemDirectoryHandle,
    async (id) =>
      id === "demo"
        ? (directory({
            "mounted.txt": file,
          }) as unknown as FileSystemDirectoryHandle)
        : undefined,
  );
  const read = async (args: unknown) =>
    JSON.parse(
      await readBrowserResource(
        workspace,
        resourceReadArgs.parse(args),
        "node",
        new AbortController().signal,
      ),
    );
  const mounted = await read({ path: "/workspace/local/demo" });
  assert.equal(
    mounted.content.entries[0].ref.id,
    "/workspace/local/demo/mounted.txt",
  );
  await assert.rejects(read({ path: "/workspace/local/missing" }), /重新选择/);
  const first = await read({
    path: ".",
    view: "entries",
    select: { glob: "**/*.rs", recursive: true, limit: 1 },
  });
  assert.equal(first.content.entries[0].ref.id, "/workspace/one.rs");
  await assert.rejects(
    read({
      ...first.next,
      select: { ...first.next.select, include_hidden: true },
    }),
    /READ_STALE_CURSOR/,
  );
  const second = await read(first.next);
  assert.equal(second.content.entries[0].ref.id, "/workspace/src/two.rs");
  assert.equal(second.content.entries[0].path, "src/two.rs");
  await assert.rejects(read(first.next), /READ_STALE_CURSOR/);
  const last = await read(second.next);
  assert.deepEqual(last.content.entries, []);
  assert.equal(last.complete, true);
  const dirs = await read({
    path: "/workspace",
    view: "entries",
    select: {
      recursive: true,
      include_hidden: true,
      include_directories: true,
    },
  });
  assert.ok(
    dirs.content.entries.some(
      (item: { path: string }) => item.path === ".private",
    ),
  );
  assert.ok(!JSON.stringify(dirs).includes("secret.rs"));
});

test("Browser names prefer declared brands and do not confuse iPad and Mac", () => {
  const desktop =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36";
  assert.deepEqual(
    detectBrowser({
      userAgent: `${desktop} Chrome/150.0.0.0 Safari/537.36`,
      maxTouchPoints: 0,
      userAgentData: {
        brands: [{ brand: "Chromium" }, { brand: "Microsoft Edge" }],
        platform: "macOS",
      },
    }),
    { brand: "Edge", name: "Edge · Mac" },
  );
  assert.deepEqual(
    detectBrowser({
      userAgent: `${desktop} Version/18.0 Safari/605.1.15`,
      maxTouchPoints: 5,
    }),
    { brand: "Safari", name: "Safari · iPad" },
  );
  assert.deepEqual(
    detectBrowser({
      userAgent: "Mozilla/5.0 (iPhone) CriOS/150.0 Mobile/15E148 Safari/604.1",
      maxTouchPoints: 5,
    }),
    { brand: "Chrome", name: "Chrome · iPhone" },
  );
  assert.deepEqual(
    detectBrowser({
      userAgent: `${desktop} Chrome/150.0.0.0 Safari/537.36`,
      maxTouchPoints: 0,
      userAgentData: { brands: [{ brand: "Chromium" }] },
    }),
    { brand: undefined, name: "浏览器 · Mac" },
  );
  assert.deepEqual(
    browserTargetPresentation(browserDisplayName("Edge · Mac", "书房 — Mac")),
    {
      brand: "Edge",
      name: "Edge · Mac",
      nickname: "书房 — Mac",
    },
  );
});

test("Browser Edge preserves text and sends a bounded typed file reference", () => {
  const targetId = "browser-edge-" + "e".repeat(64);
  const file = {
    id: "1470d271-538c-482d-902d-6d0bb0f9b665",
    kind: "browser" as const,
    name: "sales.csv",
    size: 400,
    mime: "text/csv",
    targetId,
  };
  const input = {
    id: "input",
    projectId: "project",
    author: { actantId: "actor", principalId: "human" },
    body: "汇总销售额",
    executionFiles: [file],
    artifactId: null,
    artifactRevision: null,
    selection: "",
  } as Workspace["inputs"][number];
  const request = workInputRequest(input);
  assert.equal(request.message.format.version, "16");
  assert.equal(request.message.content.value.text, input.body);
  assert.deepEqual(request.message.content.value.executionFiles, [
    {
      kind: "browser",
      target_id: targetId,
      path: "/workspace/imports/" + file.id + "/source",
      name: file.name,
    },
  ]);
});

test("A Desktop folder is one node reference, with no upload ticket or implicit attachment", async () => {
  const { createComposerFileSelections } = createRequire(import.meta.url)(
    "../apps/desktop/composer-files.cjs",
  );
  const base = realpathSync(mkdtempSync(join(tmpdir(), "morphz-local-drop-")));
  try {
    const profile = join(base, "profile");
    const selections = createComposerFileSelections(
      profile,
      8,
      () => undefined,
    );
    const scope = ["center", "principal", "project", "conversation"];
    const targetId = "this-machine";
    const entry = { path: join(base, "资料 1"), name: "资料 1", mime: "" };
    mkdirSync(entry.path);
    const [folder] = await selections.stage(scope, targetId, [entry]);
    assert.deepEqual(folder, {
      kind: "machine",
      name: entry.name,
      path: entry.path + sep,
      targetId,
    });
    assert.equal(existsSync(profile), false);
    await assert.rejects(selections.read(scope, undefined));
    const path = join(entry.path, "a.txt");
    writeFileSync(path, "test");
    const [dir, file] = await selections.stage(scope, targetId, [
      entry,
      { name: "a.txt", path, mime: "text/plain" },
    ]);
    const { source, ...reference } = file;
    assert.equal(typeof source, "string");
    const executionFiles = executionFilesSchema.parse([dir, reference]);
    assert.deepEqual(executionFiles.map(isMachineDirectory), [true, false]);
    const local = executionFiles[0];
    assert.ok(local?.kind === "machine");
    const input = {
      id: "input",
      projectId: "project",
      author: { actantId: "actor", principalId: "human" },
      body: "查看目录",
      executionFiles,
    } as Workspace["inputs"][number];
    const request = workInputRequest(input);
    assert.equal(request.message.content.value.text, input.body);
    assert.deepEqual(request.message.content.value.executionFiles, [
      {
        kind: "machine",
        path: entry.path + sep,
        name: entry.name,
        target_id: targetId,
      },
      { kind: "machine", path, name: "a.txt", target_id: targetId },
    ]);
    assert.equal(
      isMachineDirectory({ ...local, path: "C:\\Users\\Test\\" }),
      true,
    );
    assert.equal(
      isMachineDirectory({ ...local, path: "/tmp/ordinary\\" }),
      false,
    );

    const staged = await selections.stageDraft(scope, targetId, {
      key: "draft:owner:create-document:proj-1",
      name: "我的方案",
      content: "<!-- title: 我的方案 -->\n正文内容",
    });
    assert.equal(staged.kind, "machine");
    assert.equal(staged.targetId, targetId);
    assert.equal(staged.name, "我的方案.md");
    assert.equal(existsSync(staged.path), true);
    const readBack = await selections.readDraft(
      scope,
      "draft:owner:create-document:proj-1",
    );
    assert.equal(readBack?.content, "<!-- title: 我的方案 -->\n正文内容");
    await selections.clearDraft(scope, "draft:owner:create-document:proj-1");
    assert.equal(existsSync(staged.path), false);
    assert.equal(
      await selections.readDraft(scope, "draft:owner:create-document:proj-1"),
      null,
    );
    await assert.rejects(
      selections.stageDraft(scope, targetId, {
        key: "draft:owner:create-document:too-big",
        name: "过大草稿",
        content: "x".repeat(2 * 1024 * 1024 + 10),
      }),
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("Browser workspace guards paths and pages UTF-8 by character", async () => {
  for (const path of [
    "/etc/passwd",
    "/workspace/../outside",
    "/workspace//data",
    "/workspace/a\\b",
  ]) {
    assert.throws(() => workspaceParts(path));
  }
  assert.deepEqual(workspaceParts("/workspace/资料/报告.md"), [
    "资料",
    "报告.md",
  ]);
  assert.deepEqual(
    executionFilesSchema.parse([
      {
        kind: "browser-workspace",
        targetId: "browser-edge-" + "a".repeat(64),
        path: "/workspace/drafts/project-1.md",
        name: "草稿.md",
      },
    ]),
    [
      {
        kind: "browser-workspace",
        targetId: "browser-edge-" + "a".repeat(64),
        path: "/workspace/drafts/project-1.md",
        name: "草稿.md",
      },
    ],
  );
  assert.throws(() =>
    executionFilesSchema.parse([
      {
        kind: "browser-workspace",
        targetId: "browser-edge-" + "a".repeat(64),
        path: "/workspace/drafts/../secret.md",
        name: "secret.md",
      },
    ]),
  );
  const text = new Blob(["早🌤\n春天来了"]);
  assert.deepEqual(await readBrowserText(text, { offset: 1, limit: 2 }), {
    content: "🌤\n",
    offset: 1,
    shown_chars: 2,
    next_offset: 3,
    complete: false,
  });
  assert.deepEqual(
    await readBrowserText(text, { start_line: 2, end_line: 2 }),
    {
      content: "春天来了",
      offset: 0,
      shown_chars: 4,
      next_offset: null,
      complete: true,
    },
  );
});

test("Browser programs validate declarations and publish exact output file ranges", async () => {
  const program = { language: "javascript", source: "1 + 1" };
  assert.deepEqual(browserProgram.parse(program), {
    ...program,
    inputs: [],
    outputs: [],
  });
  assert.throws(() =>
    browserProgram.parse({ ...program, module_path: "/workspace/other.wasm" }),
  );
  assert.throws(() =>
    browserProgram.parse({ ...program, outputs: ["data", "data/file.txt"] }),
  );
  assert.throws(() =>
    browserProgram.parse({ ...program, outputs: ["../file.txt"] }),
  );
  const encoder = new TextEncoder();
  const summary = "\0".repeat(16_384);
  const packed = packProgramResult({
    summary,
    files: [
      { name: "index.html", bytes: encoder.encode("<h1>你好</h1>").buffer },
      { name: "data/blank.txt", bytes: new ArrayBuffer(0) },
      { name: "data/notes.txt", bytes: encoder.encode("ghi").buffer },
    ],
  });
  assert.equal((await programResultHeader(packed)).header.summary, summary);
  const bundle = new File([packed], "run");
  assert.equal(
    (await programResultFile(bundle, "index.html")).type,
    "text/html; charset=utf-8",
  );
  assert.equal(
    await (await programResultFile(bundle, "index.html")).text(),
    "<h1>你好</h1>",
  );
  assert.equal((await programResultFile(bundle, "data/blank.txt")).size, 0);
  assert.equal(
    await (await programResultFile(bundle, "data/notes.txt")).text(),
    "ghi",
  );
  await assert.rejects(programResultFile(bundle, "notes.txt"), {
    name: "NotFoundError",
  });
  await assert.rejects(programResultHeader(packed.slice(0, packed.size - 1)));
});

test("Web worker proxy only admits its closed Browser Edge protocol", () => {
  const base =
    "https://center.test/api/platform/browser-edge/nodes/browser-edge-" +
    "d".repeat(64);
  assert.match(
    browserEdgeProxyPath(new URL(base + "/jobs/wakeups"), "GET")!,
    /\/jobs\/wakeups$/u,
  );
  assert.match(
    browserEdgeProxyPath(new URL(base + "/jobs/claim?wait_seconds=0"), "POST")!,
    /wait_seconds=0$/u,
  );
  assert.throws(() =>
    browserEdgeProxyPath(new URL(base + "/jobs/claim?wait_seconds=5"), "POST"),
  );
  assert.throws(() =>
    browserEdgeProxyPath(new URL(base + "/jobs/job-1/secrets"), "POST"),
  );
  assert.throws(() =>
    browserEdgeProxyPath(
      new URL(base + "/jobs/job-1/artifact/upload"),
      "DELETE",
    ),
  );
});
