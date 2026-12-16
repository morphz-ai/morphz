import assert from "node:assert/strict";
import test from "node:test";
import { localAccess, type TaskContent } from "../packages/core/src/model.js";
import {
  defaultTaskList,
  isTaskNeedsDecision,
  taskGroups,
  taskListOptions,
  taskOverviewModel,
  taskStatusLabel,
  type TaskArtifact,
  type TaskFocus,
} from "../apps/web/src/task-list.js";
import { viewModelFixture } from "./view-model-fixture.js";

const today = "2026-12-16";
const now = `${today}T00:00:00.000Z`;
const principal = localAccess.principalId;

function setup() {
  const fixture = viewModelFixture();
  const { state } = fixture;
  const add = (title: string, assigneeId: string, extra: Partial<TaskContent> = {}) =>
    fixture.seedArtifact({
      projectId: "first-project",
      title,
      content: {
        kind: "task", description: "测试", assigneeId: assigneeId || null, model: null,
        priority: "normal", dueDate: null, assignment: "proposed",
        execution: "planned", delivery: "none", resultIds: [],
        runRequested: 0, dependsOnIds: [], watchSourceIds: [],
        notBefore: null, everySeconds: null, ...extra,
      },
    }) as TaskArtifact;
  const overview = (focus: TaskFocus) => taskOverviewModel(
    state, principal, { ...defaultTaskList, focus }, today, now, {},
  );
  return { state, add, overview };
}

test("未指派即使逾期、阻塞其他事项也只进独立分组，不进入个人决策或智能体列表", () => {
  const { state, add, overview } = setup();
  add("本人处理", localAccess.actantId);
  add("助手处理", "morphz-agent");
  const idea = add("待定", "", { dueDate: "2026-10-01", downstreamBlockingCount: 1 });
  const actors = new Map(state.actants.map((a) => [a.id, a]));
  assert.equal(isTaskNeedsDecision(idea, principal, actors), false);
  assert.equal(taskStatusLabel(idea.content, false), "未指派");
  const all = overview("overview");
  assert.equal(all.counts.totalActive, 3);
  assert.equal(all.counts.mine, 1);
  assert.equal(all.counts.agent, 1);
  assert.equal(all.counts.decision, 0);
  for (const focus of ["overview", "unassigned", "mine", "agent"] as const) {
    const sections = overview(focus).activeSections;
    assert.deepEqual(sections.filter((s) => s.tasks.some((a) => a.id === idea.id)).map((s) => s.id),
      focus === "overview" || focus === "unassigned" ? ["unassigned"] : []);
  }
});

test("未指派筛选保留项目、搜索、状态与后续分页；缺少成员信息不等于未指派", () => {
  const { state, add, overview } = setup();
  add("新想法", localAccess.actantId);
  add("新想法", "unknown-member");
  const options = taskListOptions({ focus: "unassigned", owner: "unassigned", query: "新 想法", projectId: "first-project" });
  assert.equal(options.focus, "unassigned");
  assert.equal(options.owner, "unassigned");
  const results = () => taskGroups(state, principal, options, today).flatMap((g) => g.tasks.map((t) => t.id));
  assert.deepEqual(results(), []);
  const later = add("新想法待定", "");
  add("别的需求", "");
  const cancelled = add("新想法取消", "", { execution: "cancelled" });
  assert.deepEqual(results(), [later.id]);
  assert.deepEqual(overview("mine").cancelledTasks, []);
  assert.deepEqual(overview("agent").cancelledTasks, []);
  assert.deepEqual(overview("unassigned").cancelledTasks.map((a) => a.id), [cancelled.id]);
  assert.equal(taskStatusLabel(cancelled.content, false), "已取消");
  assert.deepEqual(taskOverviewModel(state, principal, { ...options, status: "cancelled" }, today, now)
    .activeSections.flatMap((s) => s.tasks.map((t) => t.id)), [cancelled.id]);
  assert.deepEqual(taskGroups(state, principal, { ...options, projectId: "local-inbox" }, today), []);
});
