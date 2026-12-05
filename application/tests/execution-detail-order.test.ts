import test from "node:test";
import assert from "node:assert/strict";
import { jobSchema } from "../packages/core/src/execution.js";
import { ExecutionControls } from "../packages/application/src/execution.js";
import { executionJobsInReadingOrder } from "../apps/web/src/execution-presentation.js";

function job(id: string, createdAt: string, updatedAt = createdAt) {
  return jobSchema.parse({
    id,
    revision: 2,
    session_id: "TEST-session",
    context_id: "TEST-context",
    tool_name: "read",
    target_id: "local",
    thread_id: "TEST-thread",
    status: "succeeded",
    created_at: createdAt,
    updated_at: updatedAt,
    request: { path: "TEST-readme.md" },
  });
}

test("最新创建的工具步骤排在最前，后完成或重试的早期步骤不跳到顶部", () => {
  const first = job(
    "TEST-first",
    "2026-10-02T12:00:01Z",
    "2026-10-02T12:59:00Z",
  );
  const second = job("TEST-second", "2026-10-02T12:00:02Z");
  const third = job("TEST-third", "2026-10-02T12:00:03Z");
  const source = [third, first, second];
  assert.deepEqual(
    executionJobsInReadingOrder(source).map(({ id }) => id),
    [third.id, second.id, first.id],
  );
  assert.deepEqual(source, [third, first, second]);
  assert.equal(executionJobsInReadingOrder(source)[0], third);
});

test("时区不同的时间字符串按真实时刻比较，不能靠字符串字典序", () => {
  const first = job("TEST-first", "2026-10-02T20:00:01+08:00");
  const later = job("TEST-later", "2026-10-02T13:00:00Z");
  assert.deepEqual(
    executionJobsInReadingOrder([later, first]).map(({ id }) => id),
    [later.id, first.id],
  );
});

test("同一毫秒内也按 Runtime 的纳秒创建时间倒序展示", () => {
  const first = job("TEST-z-first", "2026-10-02T12:00:00.123456001Z");
  const next = job("TEST-a-next", "2026-10-02T20:00:00.123456002+08:00");
  assert.equal(Date.parse(first.created_at), Date.parse(next.created_at));
  assert.deepEqual(
    executionJobsInReadingOrder([next, first]).map(({ id }) => id),
    [next.id, first.id],
  );
});

test("完全同刻的并行步骤按不可变Job ID稳定，不因刷新返回数组换序", () => {
  const a = job("TEST-a", "2026-10-02T12:00:00.123456000Z");
  const b = job("TEST-b", "2026-10-02T20:00:00.123456+08:00");
  const expected = [b.id, a.id];
  for (const source of [
    [b, a],
    [a, b],
  ])
    assert.deepEqual(
      executionJobsInReadingOrder(source).map(({ id }) => id),
      expected,
    );
});

test("未知创建时间不伪造时刻，留在已知步骤后并保持确定顺序", () => {
  const actual = job("TEST-known", "2026-10-02T12:00:00Z");
  const a = job("TEST-a-unknown", "unknown");
  const b = job("TEST-b-unknown", "");
  assert.deepEqual(
    executionJobsInReadingOrder([b, actual, a]).map(({ id }) => id),
    [actual.id, b.id, a.id],
  );
});

test("Platform 只读取最近一页，展示最新步骤在前", async () => {
  const recent = Array.from({ length: 103 }, (_, index) =>
    job(
      `TEST-${String(index).padStart(3, "0")}`,
      new Date(Date.UTC(2026, 9, 2, 12, 0, index)).toISOString(),
    ),
  ).reverse();
  let reads = 0;
  const controls = new ExecutionControls(
    async (path) => {
      if (path.split("?")[0] === "/api/admin/approvals") return { approvals: [] };
      const url = new URL(path, "http://TEST-runtime");
      assert.equal(
        url.pathname,
        "/api/sessions/TEST-session/execution-records",
      );
      const query = url.searchParams;
      assert.equal(query.get("limit"), "100");
      reads++;
      return {
        session_id: "TEST-session",
        context_id: "TEST-context",
        selected_thread_id: null,
        source_root_id: null,
        limit: 100,
        has_more_jobs: true,
        next_job_cursor: "TEST-next-native-page",
        threads_truncated: false,
        jobs: recent.slice(0, 100),
        threads: [
          {
            id: "TEST-thread",
            session_id: "TEST-session",
            context_id: "TEST-context",
            root_turn_id: "TEST-root",
            parent_thread_id: null,
            generation: 0,
            revision: 1,
            lifecycle: "completed",
            control_state: "running",
            phase: "completed",
            created_at: recent.at(-1)!.created_at,
            updated_at: recent[0]!.created_at,
            intent: "TEST bounded original execution",
          },
        ],
      };
    },
    () => ({ sessionId: "TEST-session", contextId: "TEST-context" }),
  );
  const snapshot = await controls.snapshot({
    projectId: "TEST-project",
    artifactId: null,
  });
  assert.equal(reads, 1);
  assert.equal(snapshot.limit, 100);
  assert.equal(snapshot.jobs.length, 100);
  assert.equal(snapshot.jobs[0]!.id, "TEST-102");
  const ordered = executionJobsInReadingOrder(snapshot.jobs);
  assert.equal(ordered[0]!.id, "TEST-102");
  assert.equal(ordered.at(-1)!.id, "TEST-003");
  assert.equal(
    ordered.some(({ id }) => id === "TEST-000"),
    false,
  );
});
