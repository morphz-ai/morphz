import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import test from "node:test";
import { WebSocketServer } from "ws";
import { platformRuntimeHostFixture } from "./platform-runtime-host-fixture.js";
import {
  cognitionFrameRequestSchema,
  cognitionMutateRequestSchema,
  cognitionReadRequestSchema,
  cognitionSearchRequestSchema,
  parseCognitionFrameBody,
  type CognitionFrameDetail,
  type CognitionGraphSnapshot,
  type CognitionMutateReceipt,
  type CognitionSearchPage,
} from "../packages/core/src/cognition.js";
import { cognitionApplication } from "../packages/core/src/applications.js";
import {
  buildForceGraphData,
  computeNeighborhood,
  nodeVisualRadius,
  relationMeta,
} from "../apps/web/src/features/cognition/cognition-graph-engine.js";
import { inputApplicationReference } from "../apps/web/src/host/input-application-reference.js";
import { localAccess } from "../packages/core/src/model.js";

async function startCognitionMockRuntime(namespace: string) {
  const gatewayToken = "gw-" + randomUUID();
  const operatorToken = "op-" + randomUUID();
  const requests: Array<{ path: string; query: string; method: string; body?: unknown }> = [];
  const lifecycleMutations: Array<{ frameId: string; body: unknown }> = [];
  const defaultCtx = `mw-context-${namespace}`;
  let currentVersion = 1042;
  let forceConflictNextMutate = false;
  let forceEmptySession = false;

  const activeFrames = Array.from({ length: 30 }, (_, idx) => ({
    id: `frame_active_${idx + 1}`,
    body:
      idx === 0
        ? `(context-body (project morphz) (title "参与极客部落签约仪式") (state confirmed) (summary "确认下周三下午三点签约 \\"智能协作\\" 项目"))`
        : `(context-body (topic cluster_${idx % 3}) (title "认知节点 ${idx + 1}") (detail "活跃演进节点详情 ${idx + 1}"))`,
    sources: ["msg_1", "msg_2"],
    provenance: {
      formed_principal_id: "principal-1",
      formed_session_id: "sess_main",
      source_principal_ids: ["principal-1"],
      source_session_ids: ["sess_main"],
      state: "active",
    },
    revision: idx + 1,
    created_version: 900 + idx,
    updated_version: 1000 + idx * 3,
  }));

  const retiredFrames = Array.from({ length: 12 }, (_, idx) => ({
    id: `frame_retired_${idx + 1}`,
    body: `(context-body (project morphz) (title "已退役的历史协议 ${idx + 1}") (summary "历史草案 ${idx + 1}"))`,
    sources: ["msg_0"],
    provenance: {
      formed_principal_id: "principal-1",
      formed_session_id: "sess_main",
      source_principal_ids: ["principal-1"],
      source_session_ids: ["sess_main"],
      state: "active",
    },
    revision: 1,
    created_version: 500 + idx,
    updated_version: 600 + idx,
  }));

  const protectedIds = new Set<string>(["frame_active_1", "frame_active_2"]);
  const retiredIds = [
    ...retiredFrames.map((f) => f.id),
    ...Array.from({ length: 3200 }, (_, i) => `obs_retired_${i + 1}`),
  ];
  const relations = [
    { subject: "frame_active_1", relation: "informs", object: "frame_active_2" },
    { subject: "frame_active_3", relation: "supersedes", object: "frame_active_1" },
    { subject: "frame_active_2", relation: "qualifies", object: "frame_active_4" },
    { subject: "frame_retired_1", relation: "supersedes", object: "frame_active_1" },
  ];

  // 故意构造大体积 checkpoints 以验证 Host 侧剥离过滤
  const heavyCheckpoints = Array.from({ length: 8 }, (_, idx) => ({
    id: `cp_${idx}`,
    created_version: 800 + idx * 10,
    frames: activeFrames.map((f) => ({ ...f, body: f.body.repeat(25) })),
    relations,
    retired: retiredIds.slice(0, 500),
    retiring: {},
    protected: ["frame_active_1"],
  }));

  const server = createServer(async (req, res) => {
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = parsed.pathname;
    const method = req.method ?? "GET";
    let parsedBody: unknown;
    if (method === "POST" || method === "PATCH") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (raw) {
        try {
          parsedBody = JSON.parse(raw);
        } catch {
          parsedBody = raw;
        }
      }
    }
    requests.push({
      path,
      query: parsed.search,
      method,
      ...(parsedBody !== undefined ? { body: parsedBody } : {}),
    });

    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };

    if (
      path.startsWith("/api/admin/") ||
      path === "/api/sessions/sess_main/context"
    ) {
      if (req.headers.authorization !== `Bearer ${operatorToken}`) {
        return reply(401, { error: "unauthorized" });
      }
    }

    if (path === `/api/admin/contexts/${defaultCtx}/working-set`) {
      return reply(200, {
        context_id: defaultCtx,
        active_session_id: forceEmptySession ? null : "sess_main",
        context_version: currentVersion,
        pressure: {
          estimated_tokens: 18500,
          level: "normal",
          active_frames: activeFrames.length,
          active_observations: 6,
        },
        working_set: {
          full_session_ids: forceEmptySession ? [] : ["sess_main"],
          metadata_only_session_ids: [],
          excluded: {
            archived: 0,
            isolated: 0,
            outside_window: 0,
            over_count: 0,
            retired: retiredIds.length,
            token_budget: 0,
          },
        },
        session_directory: forceEmptySession
          ? []
          : [
              {
                session: {
                  id: "sess_main",
                  title: "主对话",
                  status: "active",
                },
                projection: "full",
                principal_ids: ["principal-1"],
              },
            ],
      });
    }

    if (path === `/api/admin/contexts/${defaultCtx}/token-budget`) {
      return reply(200, {
        soft_token_limit: 40000,
        effective_hard_token_limit: 80000,
      });
    }

    if (path === "/api/sessions/sess_main/context") {
      return reply(200, {
        context_id: defaultCtx,
        active_session_id: "sess_main",
        cognitive_clock: { tick: 77 },
        state: {
          version: currentVersion,
          frames: [...activeFrames, ...retiredFrames],
          relations,
          retired: retiredIds,
          retiring: {
            frame_active_4: {
              frame_id: "frame_active_4",
              requested_at_tick: 70,
              eligible_at_tick: 90,
              reason: "长期未再提及",
            },
          },
          protected: [...protectedIds],
          checkpoints: heavyCheckpoints,
        },
        observations: [
          {
            id: "msg_1",
            reference: "@e1",
            session_id: "sess_main",
            sequence: 101,
            caused_by: null,
            kind: "message",
            topic: "chat/user_message",
            actor: "human",
            timestamp: "2026-12-12T07:50:00Z",
            preview: "确认下周三极客部落签约仪式",
            protected: false,
            tool_name: null,
            usage: { referenced_by_active_frames: 1 },
          },
          {
            id: "obs_tool_1",
            reference: "@e2",
            session_id: "sess_main",
            sequence: 102,
            caused_by: "msg_1",
            kind: "tool_result",
            topic: "runtime/tool_result",
            actor: "agent",
            timestamp: "2026-12-12T07:51:00Z",
            preview: "已核对签约日程表",
            protected: true,
            tool_name: "calendar_lookup",
            usage: { referenced_by_active_frames: 0 },
          },
        ],
      });
    }

    const recallMatch = new RegExp(
      `^/api/admin/contexts/${defaultCtx}/frames/([^/]+)/recall$`,
    ).exec(path);
    if (recallMatch) {
      const frameId = decodeURIComponent(recallMatch[1]!);
      if (frameId === "missing_frame") {
        return reply(404, { error: "not_found" });
      }
      const isRetired = frameId.startsWith("frame_retired_");
      return reply(200, {
        root_frame_id: frameId,
        mind_version: currentVersion,
        truncated: false,
        next_cursor: null,
        nodes: [
          {
            kind: "frame",
            id: frameId,
            revision: 3,
            lifecycle: isRetired
              ? "retired"
              : protectedIds.has(frameId)
                ? "protected"
                : "active",
            depth: 0,
            sources: ["msg_1"],
            provenance: {
              formed_session_id: "sess_main",
              source_session_ids: ["sess_main"],
            },
            body: isRetired
              ? `(context-body (project morphz) (title "已退役的历史协议") (summary "早先协商的历史草案"))`
              : activeFrames[0]!.body,
          },
          {
            kind: "frame",
            id: "frame_active_2",
            revision: 2,
            lifecycle: "protected",
            depth: 1,
            sources: ["msg_2"],
            provenance: {
              formed_session_id: "sess_main",
              source_session_ids: ["sess_main"],
            },
            body: `(context-body (title "合作日程跟进") (summary "关联下游待办事项"))`,
          },
          {
            kind: "frame",
            id: "frame_retired_9",
            revision: 1,
            lifecycle: "retired",
            depth: 1,
            sources: ["msg_0"],
            provenance: {
              formed_session_id: "sess_main",
              source_session_ids: ["sess_main"],
            },
            body: `(context-body (title "前期备忘录") (summary "退役的前序讨论"))`,
          },
        ],
        edges: [
          { subject: "frame_retired_9", relation: "supersedes", object: frameId },
          { subject: frameId, relation: "informs", object: "frame_active_2" },
        ],
      });
    }

    if (path === `/api/admin/contexts/${defaultCtx}/recall/search`) {
      const cursor = parsed.searchParams.get("cursor");
      if (cursor === "page2") {
        return reply(200, {
          context_id: defaultCtx,
          query: parsed.searchParams.get("query") ?? "",
          matches: [
            {
              document_kind: "frame",
              document_id: "frame_retired_88",
              revision: 1,
              retired: true,
              score: 6.2,
              preview: `(context-body (title "第二页退役条目") (detail "历史归档记录"))`,
              updated_sequence: 810,
            },
          ],
          next_cursor: null,
        });
      }
      return reply(200, {
        context_id: defaultCtx,
        query: parsed.searchParams.get("query") ?? "",
        matches: [
          {
            document_kind: "event",
            document_id: "ev_ignore_me",
            revision: 1,
            retired: false,
            score: 12.0,
            preview: "非 frame 文档应被过滤",
            updated_sequence: 900,
          },
          {
            document_kind: "frame",
            document_id: "frame_active_1",
            revision: 1,
            retired: false,
            score: 9.8,
            preview: activeFrames[0]!.body,
            updated_sequence: 1000,
          },
          {
            document_kind: "frame",
            document_id: "frame_retired_9",
            revision: 1,
            retired: true,
            score: 8.5,
            preview: `(context-body (title "前期备忘录") (summary "已退役历史讨论"))`,
            updated_sequence: 720,
          },
        ],
        next_cursor: "page2",
      });
    }

    const mutateMatch = new RegExp(
      `^/api/admin/contexts/${defaultCtx}/frames/([^/]+)/lifecycle$`,
    ).exec(path);
    if (mutateMatch && method === "POST") {
      const frameId = decodeURIComponent(mutateMatch[1]!);
      if (forceConflictNextMutate) {
        forceConflictNextMutate = false;
        return reply(409, { error: "stale version" });
      }
      const body = parsedBody as {
        session_id: string;
        expected_version: number;
        action: string;
      };
      lifecycleMutations.push({ frameId, body });
      if (body.action === "protect") protectedIds.add(frameId);
      if (body.action === "unprotect") protectedIds.delete(frameId);
      currentVersion += 1;
      return reply(200, {
        transaction_id: `tx_${currentVersion}`,
        before_version: currentVersion - 1,
        after_version: currentVersion,
      });
    }

    if (path === "/health") return reply(200, { ok: true });
    return reply(404, { error: `unexpected path: ${path}` });
  });

  const wss = new WebSocketServer({ server, path: "/ws" });
  const wsClients = new Set<import("ws").WebSocket>();
  wss.on("connection", (ws) => {
    wsClients.add(ws);
    ws.on("close", () => wsClients.delete(ws));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");

  return {
    url: `http://127.0.0.1:${addr.port}`,
    gatewayToken,
    operatorToken,
    requests,
    lifecycleMutations,
    setConflictNextMutate: (flag: boolean) => {
      forceConflictNextMutate = flag;
    },
    setEmptySession: (flag: boolean) => {
      forceEmptySession = flag;
    },
    broadcastWs: (msg: Record<string, unknown>) => {
      const text = JSON.stringify(msg);
      for (const client of wsClients) {
        if (client.readyState === client.OPEN) client.send(text);
      }
    },
    close: async () => {
      for (const client of wsClients) client.terminate();
      wss.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test("parseCognitionFrameBody 安全解析 S-expr、引号转义与异常回退", () => {
  const parsed = parseCognitionFrameBody(
    `(context-body (project morphz) (title "签约 \\"极客部落\\" 合作") (state active) (summary "确认时间与议程\n细节"))`,
    "frame_1",
  );
  assert.equal(parsed.title, '签约 "极客部落" 合作');
  assert.equal(parsed.clusterKey, "morphz");
  assert.match(parsed.preview, /确认时间与议程 细节/);
  assert.equal(parsed.fields.length, 4);
  assert.equal(parsed.fields[0]!.label, "所属范围");

  const empty = parseCognitionFrameBody("", "frame_fallback");
  assert.equal(empty.title, "frame_fallback");
  assert.equal(empty.fields.length, 0);

  const deepUnclosed = parseCognitionFrameBody("(".repeat(50) + "atom_text", "f_deep");
  assert.ok(deepUnclosed.title.length > 0);
});

test("cognition-graph-engine 构建 force-graph 数据、虚星召回与邻域关系", () => {
  const nodes = [
    {
      id: "n1",
      nodeKind: "frame" as const,
      title: "核心节点",
      preview: "核心预览",
      status: "active" as const,
      activity: "active" as const,
      protected: true,
      retiringReason: null,
      revision: 1,
      createdVersion: 1,
      updatedVersion: 10,
      formedSessionId: "s1",
      formedSessionTitle: "主对话",
      degree: 2,
      clusterKey: "morphz",
    },
    {
      id: "n2",
      nodeKind: "frame" as const,
      title: "演化节点",
      preview: "演化预览",
      status: "active" as const,
      activity: "active" as const,
      protected: false,
      retiringReason: null,
      revision: 1,
      createdVersion: 2,
      updatedVersion: 11,
      formedSessionId: "s1",
      formedSessionTitle: "主对话",
      degree: 1,
      clusterKey: "morphz",
    },
    {
      id: "n3",
      nodeKind: "frame" as const,
      title: "孤立节点",
      preview: "孤立预览",
      status: "retiring" as const,
      activity: "retiring" as const,
      protected: false,
      retiringReason: "自然冷却",
      revision: 1,
      createdVersion: 3,
      updatedVersion: 5,
      formedSessionId: null,
      formedSessionTitle: null,
      degree: 0,
      clusterKey: "other",
    },
  ];
  const edges = [
    { id: "n1|informs|n2", subject: "n1", relation: "informs", object: "n2" },
  ];

  const prev = new Map([["n1", { x: 12, y: -24 }]]);
  const graphData = buildForceGraphData(nodes, edges, {
    previousPositions: prev,
    recalledGhost: {
      id: "ghost_1",
      title: "已退役历史节点",
      preview: "历史",
      neighborIds: ["n1"],
    },
  });
  assert.equal(graphData.nodes.length, 4);
  assert.equal(graphData.links.length, 2);
  const n1 = graphData.nodes.find((n) => n.id === "n1")!;
  assert.equal(n1.x, 12);
  assert.equal(n1.y, -24);
  assert.equal(
    graphData.nodes.find((n) => n.id === "ghost_1")?.recalled,
    true,
  );
  assert.equal(
    graphData.links.some((l) => l.dashed === true && l.subject === "ghost_1"),
    true,
  );
  for (const node of graphData.nodes) {
    assert.ok(Number.isFinite(node.x) && Number.isFinite(node.y));
  }

  const nb = computeNeighborhood("n1", edges);
  assert.equal(nb.neighborIds.has("n2"), true);
  assert.equal(nb.neighborIds.has("n3"), false);
  assert.equal(nb.edgeIds.has("n1|informs|n2"), true);

  assert.ok(nodeVisualRadius(nodes[0]!) > nodeVisualRadius(nodes[2]!));
  assert.equal(relationMeta("supersedes").label, "替代");
  assert.equal(relationMeta("informs").label, "支撑");
  assert.equal(relationMeta("derived").label, "形成认知");
  assert.equal(relationMeta("caused").label, "触发");
});

test("RuntimeBridge 认知图谱有界投影、版本缓存、按需召回搜索、CAS 变更与权限守卫", async () => {
  const namespace = randomUUID();
  const defaultCtx = `mw-context-${namespace}`;
  const mock = await startCognitionMockRuntime(namespace);
  const f = await platformRuntimeHostFixture({
    url: mock.url,
    token: mock.gatewayToken,
    operatorToken: mock.operatorToken,
    identityMode: "trusted_gateway",
    namespace,
  });
  try {

    // 1. Zod 请求 Schema 边界校验
    assert.throws(() => cognitionReadRequestSchema.parse({ limit: 5000 }));
    assert.throws(() => cognitionReadRequestSchema.parse({ limit: 5 }));
    assert.throws(() => cognitionFrameRequestSchema.parse({ frameId: "../bad" }));
    assert.throws(() => cognitionSearchRequestSchema.parse({ query: "   " }));
    assert.throws(() =>
      cognitionMutateRequestSchema.parse({
        frameId: "f1",
        action: "retire",
        expectedVersion: 1,
      }),
    );

    // 1.5 空缓存冷启动直调 cognitionFrame：不额外请求 /working-set，且透传 frames_only=true
    const coldDetail = (await f.session().cognitionFrame({
      frameId: "frame_active_1",
      depth: 2,
      maxNodes: 48,
    })) as CognitionFrameDetail;
    assert.equal(coldDetail.frame.id, "frame_active_1");
    assert.equal(coldDetail.activeSessionId, "sess_main");
    assert.equal(
      mock.requests.filter((r) => r.path.endsWith("/working-set")).length,
      0,
    );
    const coldRecallReqs = mock.requests.filter((r) =>
      r.path.endsWith("/frames/frame_active_1/recall"),
    );
    assert.equal(coldRecallReqs.length, 1);
    assert.match(coldRecallReqs[0]!.query, /frames_only=true/);

    // 2. 首次读取：返回有界图谱（limit=20），剥离 checkpoints/retired[]/full body，保留准确总数与 truncated
    const graph1 = (await f.session().cognitionRead({ limit: 20 })) as CognitionGraphSnapshot;
    assert.equal(graph1.mindVersion, 1042);
    assert.equal(graph1.stats.activeFrames, 30);
    assert.equal(graph1.stats.protectedFrames, 2);
    assert.equal(graph1.stats.retiringFrames, 1);
    assert.equal("coolingFrames" in graph1.stats, false);
    assert.equal(graph1.stats.retiredFrames, 12);
    assert.equal(graph1.stats.messageObservations, 1);
    assert.equal(graph1.stats.otherObservations, 1);
    assert.equal(graph1.stats.totalRelations, 3);
    assert.equal(graph1.nodes.some((n) => n.id.startsWith("frame_retired_")), false);
    assert.equal(
      graph1.nodes.every((n) => n.activity === "active" || n.activity === "retiring"),
      true,
    );
    assert.equal(graph1.stats.displayedNodes, 20);
    assert.equal(graph1.stats.truncated, true);
    assert.equal("checkpoints" in graph1, false);
    assert.equal("retired" in graph1, false);
    assert.equal(graph1.nodes[0]!.protected, true);
    assert.equal(graph1.nodes[1]!.protected, true);
    assert.equal(
      graph1.nodes.some((n) => n.id === "msg_1" && n.nodeKind === "message"),
      true,
    );
    assert.equal(
      graph1.nodes.some(
        (n) => n.id === "obs_tool_1" && n.nodeKind === "observation",
      ),
      true,
    );
    assert.equal(
      graph1.edges.some(
        (e) =>
          e.relation === "derived" &&
          e.subject === "msg_1" &&
          e.object === "frame_active_1",
      ),
      true,
    );
    assert.equal(
      graph1.edges.some(
        (e) =>
          e.relation === "caused" &&
          e.subject === "msg_1" &&
          e.object === "obs_tool_1",
      ),
      true,
    );
    assert.equal(
      graph1.nodes.some(
        (n) => n.id === "frame_active_1" && n.title === "参与极客部落签约仪式",
      ),
      true,
    );

    const contextFetchesAfterFirst = mock.requests.filter(
      (r) => r.path === "/api/sessions/sess_main/context",
    ).length;
    assert.equal(contextFetchesAfterFirst, 1);

    // 3. 相同版本二次读取（仅调整 limit=50）：命中 Host 缓存，0 次重复拉取大体积 /context
    const graph2 = (await f.session().cognitionRead({ limit: 50 })) as CognitionGraphSnapshot;
    assert.equal(graph2.stats.displayedNodes, 30);
    assert.equal(graph2.stats.truncated, false);
    assert.equal(
      mock.requests.filter((r) => r.path === "/api/sessions/sess_main/context")
        .length,
      1,
    );

    // 4. 按需单节点 2-hop 认知解剖（含已退役前序来源 + 活跃后续演化）
    const detail = (await f.session().cognitionFrame({
      frameId: "frame_active_1",
      depth: 2,
      maxNodes: 48,
    })) as CognitionFrameDetail;
    assert.equal(detail.frame.id, "frame_active_1");
    assert.equal(detail.frame.protected, true);
    assert.ok(detail.frame.fields.length >= 3);
    assert.ok(detail.frame.body.includes("(context-body"));
    assert.equal(detail.neighbors.length, 2);
    const incoming = detail.neighbors.find((n) => n.direction === "incoming")!;
    assert.equal(incoming.id, "frame_retired_9");
    assert.equal(incoming.status, "retired");
    assert.equal(incoming.relation, "supersedes");

    // 5. 退役检索分页与 document_kind=event 过滤
    const page1 = (await f.session().cognitionSearch({
      query: "备忘录",
      status: "retired",
      limit: 10,
    })) as CognitionSearchPage;
    assert.equal(page1.hits.length, 1);
    assert.equal(page1.hits[0]!.frameId, "frame_retired_9");
    assert.equal(page1.hits[0]!.retired, true);
    assert.equal(page1.hasMore, true);
    assert.equal(page1.nextCursor, "page2");

    const page2 = (await f.session().cognitionSearch({
      query: "备忘录",
      status: "retired",
      cursor: page1.nextCursor!,
    })) as CognitionSearchPage;
    assert.equal(page2.hits[0]!.frameId, "frame_retired_88");
    assert.equal(page2.hasMore, false);

    // 6. CAS 变更：protect -> 清缓存并推进版本号；模拟 409 冲突错误映射
    const receipt = (await f.session().cognitionMutate({
      frameId: "frame_active_3",
      action: "protect",
      expectedVersion: graph2.mindVersion,
    })) as CognitionMutateReceipt;
    assert.equal(receipt.ok, true);
    assert.equal(receipt.mindVersion, 1043);
    assert.equal(mock.lifecycleMutations.length, 1);

    // 缓存已被清除且版本变更，再次 read 应重新拉取并看到 3 个核心锚定节点
    const graph3 = (await f.session().cognitionRead({ limit: 50 })) as CognitionGraphSnapshot;
    assert.equal(graph3.mindVersion, 1043);
    assert.equal(graph3.stats.protectedFrames, 3);
    assert.equal(
      mock.requests.filter((r) => r.path === "/api/sessions/sess_main/context")
        .length,
      2,
    );

    mock.setConflictNextMutate(true);
    await assert.rejects(
      () =>
        f.session().cognitionMutate({
          frameId: "frame_active_3",
          action: "unprotect",
          expectedVersion: 999,
        }),
      (err: { code?: string }) => err.code === "conflict",
    );

    // 7. 无会话空状态优雅返回
    mock.setEmptySession(true);
    const emptyGraph = (await f.session().cognitionRead({})) as CognitionGraphSnapshot;
    assert.equal(emptyGraph.nodes.length, 0);
    assert.equal(emptyGraph.stats.activeFrames, 0);
    mock.setEmptySession(false);

    // 8. chat/context_tx_committed 通过 observeMonitorEvents 零轮询推送，dispose 关闭连接
    const events: string[] = [];
    const ac = new AbortController();
    const dispose = f.session().observeMonitorEvents(
      { kind: "monitor" },
      (ev) => {
        if (ev.type === "lifecycle") events.push(ev.topic);
      },
      () => {},
      ac.signal,
    );
    await new Promise((r) => setTimeout(r, 80));
    mock.broadcastWs({
      topic: "chat/context_tx_committed",
      payload: { context_id: defaultCtx, mind_version: 1044 },
      timestamp: new Date().toISOString(),
    });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(events.includes("chat/context_tx_committed"), true);
    dispose();

    // 9. 非所有者/管理员越权访问拦截
    const member = f.application.session({
      ...localAccess,
      principalId: "guest-member",
    });
    await assert.rejects(
      () => member.cognitionRead({}),
      (err: { code?: string }) => err.code === "forbidden",
    );
    await assert.rejects(
      () =>
        member.cognitionMutate({
          frameId: "frame_active_1",
          action: "protect",
          expectedVersion: 1,
        }),
      (err: { code?: string }) => err.code === "forbidden",
    );

    // 10. 纯观测应用不附带发送上下文 & 后端兼容重试
    assert.equal(
      inputApplicationReference(
        {
          applicationId: cognitionApplication.id,
          applicationVersion: cognitionApplication.version,
        },
        false,
      ),
      undefined,
    );
    const retryReceipt = await f.session().platformMessage({
      commandId: randomUUID(),
      operation: {
        type: "record-input",
        projectId: f.projectId,
        artifactId: null,
        artifactRevision: null,
        selection: "",
        body: "打开认知图谱期间发送消息测试",
        targetActantId: "morphz-agent",
        application: {
          id: cognitionApplication.id,
          version: cognitionApplication.version,
        },
      },
    });
    assert.ok(retryReceipt.entityId);
  } finally {
    await mock.close();
    await f.close();
  }
});
