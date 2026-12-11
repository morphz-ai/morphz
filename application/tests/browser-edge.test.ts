import assert from "node:assert/strict";
import test from "node:test";
import { browserCsvStats } from "../packages/browser-edge/src/csv.js";
import {
  readBrowserText,
  workspaceParts,
} from "../packages/browser-edge/src/workspace.js";
import { browserEdgeProxyPath } from "../apps/service/src/browser-edge.js";
import { workInputRequest } from "../packages/application/src/session-io.js";
import type { Workspace } from "../packages/core/src/model.js";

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

test("Browser CSV statistics handle Chinese, embedded newlines and escaped quotes", async () => {
  const csv = new Blob([
    '客户,金额\r\n"沈""甲",150\r\n"张\n乙",2.5\r\n丙,缺失',
  ]);
  assert.deepEqual(await browserCsvStats(csv, "金额"), {
    rows: 3,
    columns: 2,
    sum_column: "金额",
    sum: 152.5,
    numeric_values: 2,
  });
  await assert.rejects(browserCsvStats(new Blob(['a\n"unclosed']), undefined));
  await assert.rejects(browserCsvStats(new Blob(["a,b\n1"]), undefined));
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
