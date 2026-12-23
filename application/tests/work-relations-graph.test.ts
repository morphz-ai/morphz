import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  PlatformStore,
  PlatformStorageError,
  type PlatformActor,
  type PlatformAuthorityVerifier,
} from "../packages/platform/src/store.js";
import {
  AgentTools,
  type HostInvocation,
} from "../packages/application/src/agent-tools.js";
import { PlatformAgentTools } from "../packages/application/src/platform-agent-tools.js";
import { platformSchemaSql } from "../packages/platform/src/schema.js";
import { schemaHash } from "../packages/storage/src/sql.js";
import {
  platformV21Hash,
  platformV21Sql,
} from "./fixtures/platform-schema-history.js";
import { agentDomainFixture } from "./agent-domain-fixture.js";
import { platformContentGraphSchema } from "../apps/web/src/platform-client.js";

function createTestVerifier(options: {
  taskRunByCredential?: Map<
    string,
    { sessionId: string; scheduleId: string; eventId: string }
  >;
} = {}): PlatformAuthorityVerifier {
  return {
    resolveActor: async ({ credential }) => {
      if (credential.startsWith("human:")) {
        const [, tenantId, name] = credential.split(":");
        return {
          tenantId: tenantId!,
          principalId: name!,
          actantId: name!,
          kind: "human",
          runtimeInputId: null,
        };
      }
      if (credential.startsWith("agent-input:")) {
        const [, tenantId, projectId] = credential.split(":");
        return {
          tenantId: tenantId!,
          principalId: "alice",
          actantId: "morphz-agent",
          kind: "agent",
          runtimeInputId: "fg-input-1",
          initiatingHumanActantId: "alice",
          scopeProjectId: projectId!,
        };
      }
      if (credential.startsWith("agent-taskrun:")) {
        const [, tenantId, projectId] = credential.split(":");
        const admission = options.taskRunByCredential?.get(credential);
        if (!admission) return null;
        return {
          tenantId: tenantId!,
          principalId: "alice",
          actantId: "morphz-agent",
          kind: "agent",
          runtimeInputId: "fg-input-1",
          initiatingHumanActantId: "alice",
          scopeProjectId: projectId!,
          runtimeTaskRun: admission,
        };
      }
      return null;
    },
    resolveActant: async ({ actantId }) =>
      actantId === "morphz-agent"
        ? { principalId: "morphz-agent", kind: "agent" }
        : { principalId: actantId, kind: "human" },
    resolveProjectAgent: async () => ({
      principalId: "morphz-agent",
      actantId: "morphz-agent",
    }),
    verifyApplicationObject: async () => true,
  };
}

async function seedTwoProjectsAndDocs(store: PlatformStore) {
  const alice: PlatformActor = { credential: "human:t1:alice" };
  const bob: PlatformActor = { credential: "human:t1:bob" };

  await store.provisionTenant("t1");
  await store.reconcileOperatorMembers("t1", [
    { principalId: "alice", actantId: "alice", projectIds: [], enabled: true },
  ]);
  await store.createProject(alice, {
    commandId: randomUUID(),
    projectId: "p1",
    title: "项目一",
  });
  await store.createProject(alice, {
    commandId: randomUUID(),
    projectId: "p2",
    title: "项目二",
  });
  await store.reconcileOperatorMembers("t1", [
    { principalId: "alice", actantId: "alice", projectIds: [], enabled: true },
    { principalId: "bob", actantId: "bob", projectIds: ["p1"], enabled: true },
  ]);
  await store.registerApplication("t1", {
    appId: "morphz.objects",
    installationId: "install-obj",
    instanceId: "inst-1",
    routeKind: "service",
    routeRef: "test:objects",
  });

  const docs = [
    { id: "doc-1", projectId: "p1", kind: "document", title: "实验设计笔记" },
    { id: "doc-2", projectId: "p1", kind: "document", title: "压测基准报告" },
    { id: "doc-3", projectId: "p2", kind: "document", title: "跨项目参考资料" },
    { id: "doc-4", projectId: "p1", kind: "publication", title: "孤立无关联读物" },
  ];
  for (const d of docs) {
    const receiptId = `rcpt-${d.id}`;
    await store.recordContent(
      alice,
      {
        instanceId: "inst-1",
        proof: `committed:t1:inst-1:obj-${d.id}:1:${receiptId}:${d.title}`,
      },
      {
        commandId: randomUUID(),
        appReceiptId: receiptId,
        contentId: d.id,
        objectId: `obj-${d.id}`,
        projectId: d.projectId,
        kind: d.kind,
        title: d.title,
        previewExcerpt: `${d.title} 摘要`,
        observedVersionRef: "1",
      },
    );
  }
  return { alice, bob };
}

test("SQLite v21→v22 迁移保留已有 work_relations，升级字段与图谱索引", async () => {
  assert.equal(schemaHash(platformV21Sql), platformV21Hash);
  const dir = mkdtempSync(join(tmpdir(), "morphz-rel-v21-v22-"));
  const dbPath = join(dir, "platform.sqlite");
  try {
    const raw = new DatabaseSync(dbPath);
    raw.exec("PRAGMA foreign_keys = ON;");
    raw.exec(platformV21Sql);
    raw.exec(
      "CREATE TABLE platform_schema_version (version BIGINT PRIMARY KEY CHECK (version > 0), schema_sha256 TEXT NOT NULL);",
    );
    raw
      .prepare(
        "INSERT INTO platform_schema_version(version,schema_sha256) VALUES(21,?)",
      )
      .run(platformV21Hash);
    const now = "2026-10-14T00:00:00.000Z";
    raw.prepare("INSERT INTO tenants(tenant_id,created_at) VALUES('t1',?)").run(now);
    raw
      .prepare(
        "INSERT INTO navigation_heads(tenant_id,revision,projects_revision,conversations_revision,tasks_revision,access_revision,channels_revision,content_revision) VALUES('t1',1,1,0,0,1,0,1)",
      )
      .run();
    raw
      .prepare(
        "INSERT INTO projects(tenant_id,project_id,kind,owner_principal_id,title,revision,created_at,updated_at) VALUES('t1','p1','project','alice','项目一',1,?,?)",
      )
      .run(now, now);
    raw
      .prepare(
        "INSERT INTO project_members(tenant_id,project_id,principal_id,joined_at) VALUES('t1','p1','alice',?)",
      )
      .run(now);
    raw
      .prepare(
        "INSERT INTO app_installations(tenant_id,app_id,installation_id,state,installed_at) VALUES('t1','morphz.objects','install-obj','active',?)",
      )
      .run(now);
    raw
      .prepare(
        "INSERT INTO app_instances(tenant_id,app_id,instance_id,route_kind,node_id,route_ref,revision,state,created_at) VALUES('t1','morphz.objects','inst-obj','service',NULL,'objects',1,'active',?)",
      )
      .run(now);
    raw
      .prepare(
        "INSERT INTO content_entries(tenant_id,content_id,app_id,instance_id,app_object_id,project_id,kind,title,observed_version_ref,availability,revision,created_at,updated_at) VALUES('t1','c1','morphz.objects','inst-obj','o1','p1','document','文档1','1','available',1,?,?),('t1','c2','morphz.objects','inst-obj','o2','p1','document','文档2','1','available',1,?,?)",
      )
      .run(now, now, now, now);
    raw
      .prepare(
        "INSERT INTO work_relations(tenant_id,relation_id,source_content_id,target_content_id,kind,created_by_principal_id,created_by_actant_id,created_at) VALUES('t1','rel-legacy','c1','c2','references','alice','alice',?)",
      )
      .run(now);
    raw.close();

    const store = await PlatformStore.sqlite(dbPath, createTestVerifier());
    try {
      const relations = await store.listWorkRelations(
        { credential: "human:t1:alice" },
        "c1",
      );
      assert.equal(relations.length, 1);
      assert.deepEqual(relations[0], {
        id: "rel-legacy",
        fromId: "c1",
        toId: "c2",
        type: "references",
      });

      const verDb = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const verRow = verDb
          .prepare("SELECT version, schema_sha256 FROM platform_schema_version")
          .get() as { version: number; schema_sha256: string };
        assert.equal(verRow.version, 31);
        assert.equal(verRow.schema_sha256, schemaHash(platformSchemaSql));

        const idxRows = verDb
          .prepare(
            "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='work_relations'",
          )
          .all() as Array<{ name: string }>;
        assert.ok(
          idxRows.some((r) => r.name === "relations_content_edges_by_updated"),
        );
        assert.ok(idxRows.some((r) => r.name === "relations_content_pair"));
      } finally {
        verDb.close();
      }
    } finally {
      await store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("多原因关联存储、无原因补全、幂等、双向8条上限与 updateWorkRelation 权威边界", async () => {
  const taskRunMap = new Map<
    string,
    { sessionId: string; scheduleId: string; eventId: string }
  >();
  const store = await PlatformStore.sqlite(
    ":memory:",
    createTestVerifier({ taskRunByCredential: taskRunMap }),
  );
  try {
    const { alice } = await seedTwoProjectsAndDocs(store);
    const agentInput: PlatformActor = { credential: "agent-input:t1:p1" };

    // 1. 先建一条不带原因的 references 边，再次带原因 link 时就地补全而非新增重复行
    const r0 = await store.linkWork(alice, {
      commandId: randomUUID(),
      fromId: "doc-1",
      toId: "doc-2",
      kind: "references",
    });
    const r0Enriched = await store.linkWork(alice, {
      commandId: randomUUID(),
      fromId: "doc-1",
      toId: "doc-2",
      kind: "references",
      reason: "背景名词定义引用自此报告",
    });
    assert.equal(r0Enriched, r0);

    // 2. 同对资料可新增不同类型及同类型不同原因，且完全相同 (from, to, kind, reason) 幂等返回原 ID
    const r1 = await store.linkWork(alice, {
      commandId: randomUUID(),
      fromId: "doc-1",
      toId: "doc-2",
      kind: "supports",
      reason: "原因A：压测数据支撑设计前提",
    });
    assert.notEqual(r1, r0);
    const r1Dup = await store.linkWork(alice, {
      commandId: randomUUID(),
      fromId: "doc-1",
      toId: "doc-2",
      kind: "supports",
      reason: "原因A：压测数据支撑设计前提",
    });
    assert.equal(r1Dup, r1);

    const r2 = await store.linkWork(alice, {
      commandId: randomUUID(),
      fromId: "doc-2",
      toId: "doc-1",
      kind: "contradicts",
      reason: "原因B：并发上限指标冲突",
    });
    assert.notEqual(r2, r1);

    const listed = await store.listWorkRelations(alice, "doc-1");
    assert.equal(listed.length, 3);
    assert.equal(
      listed.find((r) => r.id === r0)?.reason,
      "背景名词定义引用自此报告",
    );

    // 3. updateWorkRelation 可修改类型/原因（前台 input 身份允许），同向重复时返回 conflict
    const updated = await store.updateWorkRelation(agentInput, {
      commandId: randomUUID(),
      relationId: r1,
      kind: "extends",
      reason: "更新后：方案延续了该指标口径",
    });
    assert.equal(updated.type, "extends");
    assert.equal(updated.reason, "更新后：方案延续了该指标口径");

    const rSameDir = await store.linkWork(alice, {
      commandId: randomUUID(),
      fromId: "doc-1",
      toId: "doc-2",
      kind: "supports",
      reason: "待冲突测试原因",
    });
    await assert.rejects(
      store.updateWorkRelation(alice, {
        commandId: randomUUID(),
        relationId: rSameDir,
        kind: "extends",
        reason: "更新后：方案延续了该指标口径",
      }),
      (err: unknown) =>
        err instanceof PlatformStorageError && err.code === "conflict",
    );
    await store.unlinkWork(alice, {
      commandId: randomUUID(),
      relationId: rSameDir,
    });

    // 4. 构造真实持久化 task-run 准入并验证后台自主任务修改关联被拒绝
    const now = "2026-12-14T12:00:00.000Z";
    await store.createTask(alice, {
      commandId: randomUUID(),
      taskId: "task-rel-1",
      projectId: "p1",
      title: "验证后台权威",
      assigneeId: "morphz-agent",
      now,
    });
    const admitted = await store.requestTaskRun(agentInput, {
      commandId: randomUUID(),
      taskId: "task-rel-1",
      expectedRevision: 1,
      sessionId: "sess-rel-1",
      intent: "自主执行测试",
      notBefore: now,
      now,
    });
    taskRunMap.set("agent-taskrun:t1:p1", {
      sessionId: admitted.sessionId,
      scheduleId: admitted.request.id,
      eventId: admitted.eventId,
    });
    const agentTaskRun: PlatformActor = { credential: "agent-taskrun:t1:p1" };
    await assert.rejects(
      store.updateWorkRelation(agentTaskRun, {
        commandId: randomUUID(),
        relationId: r1,
        reason: "禁止自主修改",
      }),
      (err: unknown) =>
        err instanceof PlatformStorageError && err.code === "forbidden",
    );

    // 5. 双向合计 8 条上限：当前 doc-1 <-> doc-2 共有 3 条，再补 5 条后第 9 条应失败
    for (let i = 3; i < 8; i++) {
      await store.linkWork(alice, {
        commandId: randomUUID(),
        fromId: i % 2 === 0 ? "doc-1" : "doc-2",
        toId: i % 2 === 0 ? "doc-2" : "doc-1",
        kind: "derives_from",
        reason: `双向原因#${i}`,
      });
    }
    await assert.rejects(
      store.linkWork(alice, {
        commandId: randomUUID(),
        fromId: "doc-1",
        toId: "doc-2",
        kind: "supports",
        reason: "第9条超限",
      }),
      (err: unknown) =>
        err instanceof PlatformStorageError && err.code === "conflict",
    );
  } finally {
    await store.close();
  }
});

test("contentGraph 跨项目图谱、桥接节点、筛选、截断统计、成员隔离与 SQLite 查询计划命中索引", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morphz-graph-plan-"));
  const dbPath = join(dir, "platform.sqlite");
  const store = await PlatformStore.sqlite(dbPath, createTestVerifier());
  try {
    const { alice, bob } = await seedTwoProjectsAndDocs(store);

    await store.linkWork(alice, {
      commandId: randomUUID(),
      fromId: "doc-1",
      toId: "doc-2",
      kind: "supports",
      reason: "同项目支撑",
      now: "2026-12-14T10:00:00.000Z",
    });
    await store.linkWork(alice, {
      commandId: randomUUID(),
      fromId: "doc-1",
      toId: "doc-3",
      kind: "contradicts",
      reason: "跨项目结论冲突",
      now: "2026-12-14T11:00:00.000Z",
    });

    // 全库跨项目图谱（含孤立点，验证 publication 类型也能通过客户端 Schema 校验）
    const full = platformContentGraphSchema.parse(
      await store.contentGraph(alice, { includeIsolated: true }),
    );
    assert.equal(full.nodes.find((n) => n.id === "doc-4")?.kind, "publication");
    assert.equal(full.stats.displayedNodes, 4);
    assert.equal(full.stats.displayedEdges, 2);
    assert.equal(full.stats.displayedPairs, 2);
    assert.equal(full.stats.truncated, false);
    assert.equal(full.stats.scopeProjectId, null);

    // 按 p1 过滤（含跨项目桥接 doc-3 且标记 inScope: false，不含孤立节点时共3个节点）
    const p1Only = await store.contentGraph(alice, {
      projectId: "p1",
      includeIsolated: false,
    });
    assert.equal(p1Only.stats.scopeProjectId, "p1");
    assert.equal(p1Only.nodes.length, 3);
    assert.equal(p1Only.nodes.find((n) => n.id === "doc-3")?.inScope, false);
    assert.equal(p1Only.nodes.find((n) => n.id === "doc-1")?.inScope, true);
    assert.equal(p1Only.nodes.find((n) => n.id === "doc-4"), undefined);

    // 按类型过滤
    const onlyContradicts = await store.contentGraph(alice, {
      kinds: ["contradicts"],
      includeIsolated: false,
    });
    assert.equal(onlyContradicts.edges.length, 1);
    assert.equal(onlyContradicts.edges[0]?.type, "contradicts");

    // 按 focusContentId 聚焦邻域
    const focused = await store.contentGraph(alice, {
      focusContentId: "doc-2",
      includeIsolated: false,
    });
    assert.equal(focused.edges.length, 1);
    assert.equal(focused.edges[0]?.toId, "doc-2");

    // 截断 boundary 检查
    const bounded = await store.contentGraph(alice, {
      includeIsolated: true,
      limit: 2,
    });
    assert.equal(bounded.nodes.length, 2);
    assert.equal(bounded.stats.truncated, true);

    // Bob 仅能看 p1，完全看不到跨到 p2 的 doc-3 及其边
    const bobGraph = await store.contentGraph(bob, { includeIsolated: true });
    assert.ok(!bobGraph.nodes.some((n) => n.id === "doc-3"));
    assert.equal(bobGraph.edges.length, 1);

    // 验证 SQLite Query Plan 命中 work_relations 局部索引（不走全表扫）
    const inspectDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const planAll = inspectDb
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT r.relation_id FROM work_relations r
           WHERE r.tenant_id=? AND r.source_content_id IS NOT NULL AND r.target_content_id IS NOT NULL
           ORDER BY r.updated_at DESC, r.relation_id DESC LIMIT 100`,
        )
        .all("t1") as Array<{ detail: string }>;
      assert.ok(
        planAll.some((r) =>
          r.detail.includes("relations_content_edges_by_updated"),
        ),
        `预期命中 relations_content_edges_by_updated，实际：${JSON.stringify(planAll)}`,
      );

      const planFocus = inspectDb
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT r.relation_id FROM work_relations r
           WHERE r.tenant_id=? AND r.source_content_id=? AND r.target_content_id IS NOT NULL
           ORDER BY r.relation_id DESC LIMIT 100`,
        )
        .all("t1", "doc-1") as Array<{ detail: string }>;
      assert.ok(
        planFocus.some(
          (r) =>
            r.detail.includes("USING INDEX relations_by_source_content") ||
            r.detail.includes("USING INDEX relations_content_pair"),
        ),
        `预期命中 source/pair 索引，实际：${JSON.stringify(planFocus)}`,
      );
      assert.ok(!planFocus.some((r) => /\bSCAN r\b/.test(r.detail)));

      const planPair = inspectDb
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT r.relation_id FROM work_relations r
           WHERE r.tenant_id=? AND r.source_content_id=? AND r.target_content_id=?
           LIMIT 20`,
        )
        .all("t1", "doc-1", "doc-2") as Array<{ detail: string }>;
      assert.ok(
        planPair.some((r) =>
          r.detail.includes("relations_content_pair"),
        ),
        `预期命中 relations_content_pair，实际：${JSON.stringify(planPair)}`,
      );
    } finally {
      inspectDb.close();
    }
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Agent 工具 content.link / content.update-relation / content.graph 与 task-run 拒绝规则", async () => {
  const fixture = await agentDomainFixture();
  try {
    const a = await fixture.call<{ contentId: string }>({
      action: "create-document",
      title: "TEST Agent图谱文档甲",
      markdown: "论证材料甲",
    });
    const b = await fixture.call<{ contentId: string }>({
      action: "create-document",
      title: "TEST Agent图谱文档乙",
      markdown: "反例材料乙",
    });

    const listedForeground = await fixture.call<{
      operations: Array<{ id: string }>;
    }>({
      action: "operations",
      operations: { action: "list", domain: "content", limit: 50 },
    });
    assert.ok(
      listedForeground.operations.some((op) => op.id === "content.graph"),
    );
    assert.ok(
      listedForeground.operations.some(
        (op) => op.id === "content.update-relation",
      ),
    );

    const linked = await fixture.call<{
      ok: boolean;
      relationId: string;
      relation: string;
      reason?: string;
    }>({
      action: "operations",
      operations: {
        action: "invoke",
        operationId: "content.link",
        parameters: {
          artifactId: a.contentId,
          toId: b.contentId,
          relation: "supports",
          reason: "Agent 总结出甲为乙提供直接证据",
        },
      },
    });
    assert.equal(linked.ok, true);
    assert.equal(linked.relation, "supports");
    assert.equal(linked.reason, "Agent 总结出甲为乙提供直接证据");

    const updated = await fixture.call<{
      ok: boolean;
      relation: { id: string; type: string; reason?: string };
    }>({
      action: "operations",
      operations: {
        action: "invoke",
        operationId: "content.update-relation",
        parameters: {
          relationId: linked.relationId,
          relation: "contradicts",
          reason: "复核后发现与乙结论相反",
        },
      },
    });
    assert.equal(updated.ok, true);
    assert.equal(updated.relation.type, "contradicts");
    assert.equal(updated.relation.reason, "复核后发现与乙结论相反");

    const graphed = await fixture.call<{
      ok: boolean;
      nodes: Array<{ id: string }>;
      edges: Array<{ id: string; type: string; reason?: string }>;
      stats: { displayedEdges: number; displayedPairs: number };
    }>({
      action: "operations",
      operations: {
        action: "invoke",
        operationId: "content.graph",
        parameters: { includeIsolated: false },
      },
    });
    assert.equal(graphed.ok, true);
    assert.equal(graphed.edges.length, 1);
    assert.equal(graphed.edges[0]?.id, linked.relationId);
    assert.equal(graphed.edges[0]?.type, "contradicts");
    assert.equal(graphed.edges[0]?.reason, "复核后发现与乙结论相反");
    assert.equal(graphed.stats.displayedPairs, 1);

    // 验证在 task-run 上下文中：content.update-relation 对 Agent 既不可见也禁止直接 invoke，而只读 content.graph 仍可用
    const taskRunRoute: HostInvocation = {
      ...fixture.route,
      thread_id: "thread-task-run-check",
    };
    const taskRunTools = new AgentTools({
      token: "test-host-token",
      resolveScope: async () => ({
        platform: true,
        platformSource: "task-run",
        projectId: fixture.projectId,
        access: fixture.agentAccess,
      }),
      platformAgent: {
        supportsConversationSearch: false,
        supportsRunStatus: false,
        supportsReader: false,
        supportsReaderOcr: false,
        supportsProfile: false,
        supportsCognitiveApps: false,
      } as unknown as PlatformAgentTools,
    });

    const taskRunList = (await taskRunTools.call(
      fixture.envelope(
        {
          action: "operations",
          operations: { action: "list", domain: "content", limit: 50 },
        },
        taskRunRoute,
      ),
    )) as { operations: Array<{ id: string }> };
    assert.ok(taskRunList.operations.some((op) => op.id === "content.graph"));
    assert.ok(
      !taskRunList.operations.some((op) => op.id === "content.update-relation"),
    );

    await assert.rejects(
      async () =>
        taskRunTools.call(
          fixture.envelope(
            {
              action: "operations",
              operations: {
                action: "invoke",
                operationId: "content.update-relation",
                parameters: {
                  relationId: linked.relationId,
                  reason: "后台尝试篡改",
                },
              },
            },
            taskRunRoute,
          ),
        ),
      /不可使用|不能修改|forbidden/i,
    );
  } finally {
    await fixture.close();
  }
});
