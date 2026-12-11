import assert from "node:assert/strict";
import test from "node:test";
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
  readBrowserText,
  workspaceParts,
} from "../packages/browser-edge/src/workspace.js";
import { browserEdgeProxyPath } from "../apps/service/src/browser-edge.js";
import { workInputRequest } from "../packages/application/src/session-io.js";
import type { Workspace } from "../packages/core/src/model.js";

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
