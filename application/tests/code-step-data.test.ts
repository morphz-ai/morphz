import assert from "node:assert/strict";
import test from "node:test";
import { jobSchema } from "../packages/core/src/execution.js";
import { mergeCodeSteps } from "../apps/web/src/features/code/code-step-data.js";
const job = jobSchema.parse({
  id: "job-a",
  thread_id: "thread-a",
  session_id: "session",
  context_id: "context",
  tool_call_id: "call-a",
  target_id: "local",
  tool_name: "read",
  status: "succeeded",
  created_at: "2026-12-15T00:00:01Z",
  updated_at: "2026-12-15T00:00:02Z",
  revision: 1,
  request_loaded: false,
});
const live = {
  id: "tool:call-a",
  at: job.created_at,
  threadId: "thread-a",
  tool: {
    name: "read",
    arguments: '{"path":"src/index.ts"}',
    result: "preview",
    status: "running",
  },
};
test("Code 中途加入：保存的早期步骤、重合调用和新调用保持顺序且不重复", () => {
  const older = {
    ...job,
    id: "job-z",
    tool_call_id: "call-z",
    created_at: "2026-12-15T00:00:00Z",
  };
  const next = { ...live, id: "tool:call-b", at: "2026-12-15T00:00:03Z" };
  const steps = mergeCodeSteps([older, job], [live, next], {
    id: job.id,
    text: "full",
    available: true,
    truncated: false,
  });
  assert.deepEqual(
    steps.map((s) => s.id),
    ["job:job-z", live.id, next.id],
  );
  assert.equal(steps[1]?.tool.status, "succeeded");
  assert.equal(steps[1]?.tool.arguments, live.tool.arguments);
  assert.equal(steps[1]?.tool.result, "full");
  assert.equal(steps[0]?.tool.result, undefined);
});
test("Code 不把另一个线程、工具不符或标识有歧义的调用嫁接到历史记录上", () => {
  for (const other of [
    { ...live, threadId: "thread-b" },
    { ...live, threadId: undefined },
    { ...live, tool: { ...live.tool, name: "edit" } },
  ]) {
    const steps = mergeCodeSteps([job], [other], null);
    assert.equal(steps.length, 2);
    assert.equal(steps[0]?.tool.arguments, "");
  }
  const repeats = mergeCodeSteps([job, { ...job, id: "job-b" }], [live], null);
  assert.equal(repeats.length, 3);
  assert.ok(repeats.filter((s) => s.job).every((s) => !s.tool.arguments));
});
