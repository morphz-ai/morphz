import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import {
  PlatformStore,
  type PlatformAuthorityVerifier,
} from "../packages/platform/src/store.js";
import type {
  TaskRunAdmission,
  TaskRunRuntimeReceipt,
} from "../packages/platform/src/task-run-admission.js";
import { PlatformTaskRunDispatcher } from "../packages/application/src/platform-task-run-dispatcher.js";
import type { RuntimeBridge } from "../packages/application/src/runtime.js";

const tenantId = "task-collab-tenant";
const humanActor = { credential: "human-cred" };
const agentActor = { credential: "agent-cred" };

function setupFixture() {
  const directory = mkdtempSync(join(tmpdir(), "morphz-task-collab-"));
  const filename = join(directory, "platform.sqlite");
  let projectId = "";
  const verifier: PlatformAuthorityVerifier = {
    async resolveActor({ credential }) {
      if (credential === "human-cred") {
        return {
          tenantId,
          principalId: "alice",
          actantId: "alice",
          kind: "human" as const,
          runtimeInputId: null,
        };
      }
      if (credential === "agent-cred") {
        return {
          tenantId,
          principalId: "morphz-service",
          actantId: "agent-one",
          kind: "agent" as const,
          runtimeInputId: "input-1",
          scopeProjectId: projectId || undefined,
          initiatingPrincipalId: "alice",
          initiatingHumanActantId: "alice",
        };
      }
      return null;
    },
    async resolveActant({ actantId }) {
      if (actantId === "alice")
        return { principalId: "alice", kind: "human" as const };
      if (actantId === "agent-one")
        return { principalId: "morphz-service", kind: "agent" as const };
      return null;
    },
    async resolveProjectAgent() {
      return { principalId: "morphz-service", actantId: "agent-one" };
    },
    async verifyApplicationObject() {
      return false;
    },
  };

  return {
    directory,
    filename,
    verifier,
    setProjectId(id: string) {
      projectId = id;
    },
  };
}

test("task collaboration lifecycle: comment, deliver, review, respond and dispatcher wakeup", async () => {
  const { directory, filename, verifier, setProjectId } = setupFixture();
  let tick = 0;
  const nextNow = () =>
    new Date(Date.parse("2026-12-13T10:00:00.000Z") + tick++ * 1000).toISOString();
  const store = await PlatformStore.sqlite(filename, verifier);
  try {
    await store.provisionTenant(tenantId);
    const projectId = await store.createProject(humanActor, {
      commandId: randomUUID(),
      projectId: "proj_collab_1",
      title: "协作项目",
    });
    setProjectId(projectId);

    // 1. Human creates a delegated task, leaves comment, Agent delivers -> reviewReady & actionable
    const delegatedTaskId = "task_delegated_1";
    await store.createTask(humanActor, {
      commandId: randomUUID(),
      taskId: delegatedTaskId,
      projectId,
      title: "编写周报摘要",
      assigneeId: "agent-one",
      scheduledFor: "2026-12-13",
    });

    await store.commentTask(humanActor, {
      commandId: randomUUID(),
      taskId: delegatedTaskId,
      body: "请重点补充下周风险项",
    });
    await store.commentTask(agentActor, {
      commandId: randomUUID(),
      taskId: delegatedTaskId,
      body: "正在整理上周和本周的风险对照",
    });
    const responsesAfterAgentComment = await store.listTaskResponses(
      humanActor,
      delegatedTaskId,
    );
    assert.equal(responsesAfterAgentComment.at(-1)?.kind, "comment");
    const afterHumanComment = await store.taskHead(humanActor, delegatedTaskId);
    assert.equal(afterHumanComment.revision, 1);
    assert.equal(afterHumanComment.response_count, 2);
    assert.equal(afterHumanComment.execution, "planned");

    // Not ready yet: in delegated view, NOT in human's actionable view
    const actionableBeforeDeliver = await store.listAccessibleTasks(humanActor, {
      view: "actionable",
    });
    assert.equal(
      actionableBeforeDeliver.some((t) => t.task_id === delegatedTaskId),
      false,
    );
    const delegatedRows = await store.listAccessibleTasks(humanActor, {
      view: "delegated",
    });
    assert.equal(
      delegatedRows.some((t) => t.task_id === delegatedTaskId),
      true,
    );

    // Agent delivers work
    await store.deliverTask(agentActor, {
      commandId: randomUUID(),
      taskId: delegatedTaskId,
      expectedRevision: 1,
      summary: "已完成周报草稿与下周风险列表",
    });

    const deliveredHead = await store.taskHead(humanActor, delegatedTaskId);
    assert.equal(deliveredHead.revision, 2);
    assert.equal(deliveredHead.delivery, "ready");
    assert.equal(deliveredHead.response_count, 3);
    const responsesAfterDeliver = await store.listTaskResponses(
      humanActor,
      delegatedTaskId,
    );
    assert.equal(responsesAfterDeliver.at(-1)?.kind, "agent_update");

    const actionableAfterDeliver = await store.listAccessibleTasks(humanActor, {
      view: "actionable",
    });
    assert.equal(
      actionableAfterDeliver.some((t) => t.task_id === delegatedTaskId),
      true,
    );
    const countsAfterDeliver = await store.taskCounts(humanActor);
    assert.equal(countsAfterDeliver[0]?.reviewReady, 1);
    assert.equal(countsAfterDeliver[0]?.actionableOpen, 1);

    // Also verify Agent-self-created delivered task appears in human's actionable & reviewReady
    const agentSelfTaskId = "task_agent_self_1";
    await store.createTask(agentActor, {
      commandId: randomUUID(),
      taskId: agentSelfTaskId,
      projectId,
      title: "Agent 自建巡检结果",
      assigneeId: "agent-one",
    });
    await store.deliverTask(agentActor, {
      commandId: randomUUID(),
      taskId: agentSelfTaskId,
      expectedRevision: 1,
      summary: "巡检无异常，请查阅",
      now: nextNow(),
    });
    const countsWithAgentSelf = await store.taskCounts(humanActor);
    assert.equal(countsWithAgentSelf[0]?.reviewReady, 2);

    // Human rejects agentSelfTask -> resets delivery='none' & schedules rework run
    await store.reviewTask(humanActor, {
      commandId: randomUUID(),
      taskId: agentSelfTaskId,
      expectedRevision: 2,
      action: "request_changes",
      body: "请补充具体的磁盘指标数字",
      wakeupSessionId: "session_task_proj",
      now: nextNow(),
    });
    const rejectedHead = await store.taskHead(humanActor, agentSelfTaskId);
    assert.equal(rejectedHead.delivery, "none");
    assert.equal(rejectedHead.head_version.run_requested, 1);
    const rejectedResponses = await store.listTaskResponses(
      humanActor,
      agentSelfTaskId,
    );
    assert.equal(rejectedResponses.at(-1)?.kind, "review_reject");

    // Human accepts delegatedTask -> completed & delivery='accepted'
    await store.reviewTask(humanActor, {
      commandId: randomUUID(),
      taskId: delegatedTaskId,
      expectedRevision: 2,
      action: "accept",
      body: "验收通过",
    });
    const acceptedHead = await store.taskHead(humanActor, delegatedTaskId);
    assert.equal(acceptedHead.execution, "completed");
    assert.equal(acceptedHead.delivery, "accepted");
    const acceptedResponses = await store.listTaskResponses(
      humanActor,
      delegatedTaskId,
    );
    assert.equal(acceptedResponses.at(-1)?.kind, "review_accept");

    // 2. Feedback wakeup when no active downstream task is waiting
    const agentRequestedHumanTaskId = "task_human_followup_1";
    await store.createTask(agentActor, {
      commandId: randomUUID(),
      taskId: agentRequestedHumanTaskId,
      projectId,
      title: "人类确认发布窗口",
      assigneeId: "alice",
    });
    await store.commentTask(humanActor, {
      commandId: randomUUID(),
      taskId: agentRequestedHumanTaskId,
      body: "只是讨论留言，不是结果",
    });
    await store.respondTask(humanActor, {
      commandId: randomUUID(),
      taskId: agentRequestedHumanTaskId,
      expectedRevision: 1,
      body: "今晚 22:00 可以发布",
      mode: "complete",
      wakeupSessionId: "session_task_proj",
    });
    const pendingWakeups = await store.pendingTaskFeedbackWakeups(tenantId, 50);
    assert.equal(pendingWakeups.length, 1);
    assert.equal(pendingWakeups[0]?.taskId, agentRequestedHumanTaskId);

    // Dispatcher delivers pending wakeup via deliverTaskFeedbackWakeup without calling prepare() on wakeup
    const preparedEvents: string[] = [];
    const deliveredWakeups: string[] = [];
    const dispatcher = new PlatformTaskRunDispatcher(
      store,
      tenantId,
      {
        async deliverTaskRun() {
          throw new Error("should prefer deliverTaskFeedbackWakeup");
        },
        async deliverTaskFeedbackWakeup(admission: TaskRunAdmission) {
          deliveredWakeups.push(admission.eventId);
          return {
            schedule: {
              id: admission.request.id,
              thread_id: "thread_wakeup_1",
              revision: 1,
              status: "dispatched",
              not_before: null,
              interval_seconds: null,
            },
            thread: {
              thread_id: "thread_wakeup_1",
              session_id: admission.sessionId,
              root_turn_id: "turn_wakeup_1",
              lifecycle: "completed",
            },
          } satisfies TaskRunRuntimeReceipt;
        },
        async stopPlatformTaskRun() {
          throw new Error("not used");
        },
        async controlPlatformTaskRunSchedule() {
          throw new Error("not used");
        },
      } as unknown as Pick<
        RuntimeBridge,
        | "deliverTaskRun"
        | "deliverTaskFeedbackWakeup"
        | "stopPlatformTaskRun"
        | "controlPlatformTaskRunSchedule"
      >,
      async () => ({ principalId: "alice", actantId: "alice" }),
      async (admission) => {
        preparedEvents.push(admission.eventId);
        return null;
      },
      (err) => {
        throw err instanceof Error ? err : new Error(String(err));
      },
    );
    await dispatcher.drain();
    assert.deepEqual(deliveredWakeups, [pendingWakeups[0]!.eventId]);
    assert.equal(preparedEvents.includes(pendingWakeups[0]!.eventId), false);
    assert.equal((await store.pendingTaskFeedbackWakeups(tenantId, 50)).length, 0);

    // Comment non-pollution of loadTaskPrerequisites + wakeup suppression when an active downstream has run_requested > 0
    const upstreamSuppressedId = "task_upstream_suppressed_1";
    await store.createTask(agentActor, {
      commandId: randomUUID(),
      taskId: upstreamSuppressedId,
      projectId,
      title: "上游人工确认",
      assigneeId: "alice",
    });
    await store.commentTask(humanActor, {
      commandId: randomUUID(),
      taskId: upstreamSuppressedId,
      body: "上游留言不应冒充已提交结果",
    });
    const downstreamRunningId = "task_downstream_running_1";
    await store.createTask(humanActor, {
      commandId: randomUUID(),
      taskId: downstreamRunningId,
      projectId,
      title: "已在等待前置的下游任务",
      assigneeId: "agent-one",
      dependsOnIds: [upstreamSuppressedId],
    });
    // Check downstream_blocking_count attachment on upstream head
    const upstreamHead = await store.taskHead(humanActor, upstreamSuppressedId);
    assert.equal(upstreamHead.downstream_blocking_count, 1);

    await store.requestTaskRun(humanActor, {
      commandId: randomUUID(),
      taskId: downstreamRunningId,
      expectedRevision: 1,
      sessionId: "session_task_proj",
      intent: "等待确认后自动继续",
      notBefore: nextNow(),
    });
    const prereqsBeforeResult = await store.taskRunPrerequisites(
      humanActor,
      downstreamRunningId,
      1,
    );
    assert.equal(prereqsBeforeResult.prerequisites.length, 1);
    assert.equal(prereqsBeforeResult.prerequisites[0]?.response, null);

    await store.respondTask(humanActor, {
      commandId: randomUUID(),
      taskId: upstreamSuppressedId,
      expectedRevision: 1,
      body: "确认完毕",
      mode: "complete",
      wakeupSessionId: "session_task_proj",
    });
    assert.equal((await store.pendingTaskFeedbackWakeups(tenantId, 50)).length, 0);

    // 3. Human decline_redirect -> reassigns to agent & admits execution run
    const redirectTaskId = "task_redirect_1";
    await store.createTask(agentActor, {
      commandId: randomUUID(),
      taskId: redirectTaskId,
      projectId,
      title: "人工整理历史文档",
      assigneeId: "alice",
    });
    await store.respondTask(humanActor, {
      commandId: randomUUID(),
      taskId: redirectTaskId,
      expectedRevision: 1,
      body: "这部分请直接脚本自动化生成，不用我手工整理",
      mode: "decline_redirect",
      wakeupSessionId: "session_task_proj",
    });
    const redirectedHead = await store.taskHead(humanActor, redirectTaskId);
    assert.equal(redirectedHead.assignee_id, "agent-one");
    assert.equal(redirectedHead.execution, "waiting");
    assert.equal(redirectedHead.delivery, "none");
    assert.equal(redirectedHead.head_version.run_requested, 1);
    const redirectedResponses = await store.listTaskResponses(
      humanActor,
      redirectTaskId,
    );
    assert.equal(redirectedResponses.at(-1)?.kind, "decline_redirect");

    // 4. Human comment on an agent-assigned task with wakeupSessionId admits a run;
    // agent comments and comments on human-owned tasks never auto-trigger runs.
    const chatWakeId = "task_comment_wake_1";
    await store.createTask(humanActor, {
      commandId: randomUUID(),
      taskId: chatWakeId,
      projectId,
      title: "明天去赶集",
      assigneeId: "agent-one",
    });
    const outboxBeforeComment = await store.pendingTaskRuns(tenantId, 100);
    await store.commentTask(humanActor, {
      commandId: randomUUID(),
      taskId: chatWakeId,
      body: "我跟你开玩笑的，我不去赶集。",
      wakeupSessionId: "session_task_proj",
    });
    const headAfterHumanComment = await store.taskHead(humanActor, chatWakeId);
    assert.equal(headAfterHumanComment.head_version.run_requested, 1);
    assert.equal(headAfterHumanComment.execution, "waiting");
    const outboxAfterHumanComment = await store.pendingTaskRuns(tenantId, 100);
    assert.equal(outboxAfterHumanComment.length, outboxBeforeComment.length + 1);
    assert.equal(
      outboxAfterHumanComment.some((a) => a.taskId === chatWakeId && a.runNumber === 1),
      true,
    );
    const commentWakeResponses = await store.listTaskResponses(humanActor, chatWakeId);
    assert.equal(commentWakeResponses.at(-1)?.kind, "comment");

    // Agent comment with wakeupSessionId must NOT self-trigger another run
    await store.commentTask(agentActor, {
      commandId: randomUUID(),
      taskId: chatWakeId,
      body: "收到，已确认。",
      wakeupSessionId: "session_task_proj",
    });
    const headAfterAgentSelfComment = await store.taskHead(humanActor, chatWakeId);
    assert.equal(headAfterAgentSelfComment.head_version.run_requested, 1);

    // Human comment on a human-assigned task must NOT admit an agent run
    const humanOwnedCommentId = "task_human_comment_1";
    await store.createTask(humanActor, {
      commandId: randomUUID(),
      taskId: humanOwnedCommentId,
      projectId,
      title: "我自己记一下",
      assigneeId: "alice",
    });
    await store.commentTask(humanActor, {
      commandId: randomUUID(),
      taskId: humanOwnedCommentId,
      body: "纯个人备忘",
      wakeupSessionId: "session_task_proj",
    });
    const humanOwnedHead = await store.taskHead(humanActor, humanOwnedCommentId);
    assert.equal(humanOwnedHead.head_version.run_requested, 0);
  } finally {
    await store.close();
  }

  // 4. SQLite EXPLAIN QUERY PLAN verification for v16 queries & indexes
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    const planDetails = (sql: string, params: Array<string | number | null>) =>
      db
        .prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .all(...params)
        .map((row) => String((row as { detail: string }).detail));

    const actionablePlan = planDetails(
      `SELECT t.task_id FROM tasks t
       JOIN project_members m ON m.tenant_id=t.tenant_id AND m.project_id=t.project_id
       JOIN projects p ON p.tenant_id=t.tenant_id AND p.project_id=t.project_id
       WHERE t.tenant_id=? AND m.principal_id=? AND t.deleted_at IS NULL
         AND p.archived_at IS NULL AND p.deleted_at IS NULL
         AND t.execution NOT IN ('completed','cancelled')
         AND ((t.assignee_id=? AND (t.snooze_until IS NULL OR t.snooze_until<=?)) OR (t.delivery='ready' AND t.assignee_id<>? AND t.created_by_principal_id IN (?,?)))
       ORDER BY t.order_rank, t.task_id LIMIT 100`,
      [tenantId, "alice", "alice", "2026-12-13T00:00:00.000Z", "alice", "alice", "morphz-service"],
    );
    assert.equal(
      actionablePlan.some((d) => d.includes("USING") && d.includes("tasks")),
      true,
      `Expected indexed scan/search on tasks, got: ${actionablePlan.join(" | ")}`,
    );

    const delegatedPlan = planDetails(
      `SELECT t.task_id FROM tasks t
       JOIN project_members m ON m.tenant_id=t.tenant_id AND m.project_id=t.project_id
       JOIN projects p ON p.tenant_id=t.tenant_id AND p.project_id=t.project_id
       WHERE t.tenant_id=? AND m.principal_id=? AND t.deleted_at IS NULL
         AND p.archived_at IS NULL AND p.deleted_at IS NULL
         AND t.assignee_id<>? AND t.execution NOT IN ('completed','cancelled')
       ORDER BY t.order_rank, t.task_id LIMIT 100`,
      [tenantId, "alice", "alice"],
    );
    assert.equal(
      delegatedPlan.some((d) => d.includes("USING") && d.includes("tasks")),
      true,
      `Expected indexed access for delegated query, got: ${delegatedPlan.join(" | ")}`,
    );

    const downstreamPlan = planDetails(
      `SELECT r.ref_id AS task_id, COUNT(*) AS cnt
       FROM task_version_refs r
       JOIN tasks dep ON dep.tenant_id=r.tenant_id AND dep.task_id=r.task_id AND dep.revision=r.revision
       WHERE r.tenant_id=? AND r.ref_kind='dependency' AND r.ref_id=? AND dep.deleted_at IS NULL AND dep.execution NOT IN ('completed','cancelled')
       GROUP BY r.ref_id`,
      [tenantId, "task_upstream_suppressed_1"],
    );
    assert.equal(
      downstreamPlan.some((d) => d.includes("task_version_refs_by_target")),
      true,
      `Expected task_version_refs_by_target index usage, got: ${downstreamPlan.join(" | ")}`,
    );
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

const postgresUrl = process.env.MORPHZ_TEST_POSTGRES_URL;

test(
  "postgres: human commentTask with wakeupSessionId succeeds inside read-only pre-transaction",
  { skip: !postgresUrl && "MORPHZ_TEST_POSTGRES_URL not set" },
  async () => {
    const schema = `task_collab_pg_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const pgTenantId = `tenant-${schema}`;
    let projectId = "";
    const verifier: PlatformAuthorityVerifier = {
      async resolveActor({ credential }) {
        if (credential === "human-cred") {
          return {
            tenantId: pgTenantId,
            principalId: "alice",
            actantId: "alice",
            kind: "human" as const,
            runtimeInputId: null,
          };
        }
        return null;
      },
      async resolveActant({ tenantId: scope, actantId }) {
        if (scope !== pgTenantId) return null;
        if (actantId === "alice") return { principalId: "alice", kind: "human" as const };
        if (actantId === "agent-one") return { principalId: "morphz-service", kind: "agent" as const };
        return null;
      },
      async resolveProjectAgent({ tenantId: scope }) {
        if (scope !== pgTenantId) return null;
        return { principalId: "morphz-service", actantId: "agent-one" };
      },
      async verifyApplicationObject() {
        return true;
      },
    };
    const admin = new Pool({ connectionString: postgresUrl });
    await admin.query(`CREATE SCHEMA "${schema}"`);
    let store: PlatformStore | undefined;
    try {
      store = await PlatformStore.postgres(
        { connectionString: postgresUrl!, schema },
        verifier,
      );
      await store.provisionTenant(pgTenantId);
      const spaces = await store.ensurePersonalSpaces(humanActor);
      projectId = spaces.dialogueId;
      await store.createTask(humanActor, {
        commandId: randomUUID(),
        taskId: "pg_comment_wake_1",
        projectId,
        title: "PostgreSQL comment wakeup check",
        assigneeId: "agent-one",
      });
      await store.commentTask(humanActor, {
        commandId: randomUUID(),
        taskId: "pg_comment_wake_1",
        body: "Wake up on PostgreSQL",
        wakeupSessionId: "session_pg_proj",
      });
      const head = await store.taskHead(humanActor, "pg_comment_wake_1");
      assert.equal(head.head_version.run_requested, 1);
      assert.equal(head.execution, "waiting");
    } finally {
      await store?.close();
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.end();
    }
  },
);
