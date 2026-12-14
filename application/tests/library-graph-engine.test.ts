import test from "node:test";
import assert from "node:assert/strict";
import {
  platformContentGraphSchema,
  type PlatformContentGraph,
} from "../apps/web/src/platform-client.js";
import {
  buildLibraryGraphData,
  computeLibraryNeighborhood,
  matchLibraryGraphQuery,
  unorderedPairKey,
} from "../apps/web/src/features/content/library-graph-engine.js";

function sampleGraph(): PlatformContentGraph {
  return {
    nodes: [
      {
        id: "doc-b",
        projectId: "proj-1",
        kind: "document",
        appId: "morphz.objects",
        title: "设计方案初稿",
        previewExcerpt: "阐述单边聚合方案",
        revision: 2,
        updatedAt: "2026-12-14T08:00:00.000Z",
        archived: false,
        starred: true,
        pinned: false,
        inScope: true,
        degree: 2,
      },
      {
        id: "doc-a",
        projectId: "proj-2",
        kind: "document",
        appId: "morphz.objects",
        title: "性能基线测评",
        previewExcerpt: "记录首屏请求数与延迟",
        revision: 4,
        updatedAt: "2026-12-14T09:00:00.000Z",
        archived: false,
        starred: false,
        pinned: true,
        inScope: false,
        degree: 3,
      },
      {
        id: "doc-c",
        projectId: "proj-1",
        kind: "publication",
        appId: "morphz.reader",
        title: "参考书籍章节",
        revision: 1,
        updatedAt: "2026-12-14T07:00:00.000Z",
        archived: false,
        starred: false,
        pinned: false,
        inScope: true,
        degree: 0,
      },
    ],
    edges: [
      {
        id: "rel-1",
        fromId: "doc-a",
        toId: "doc-b",
        type: "supports",
        reason: "首屏延迟下降 40% 支撑该架构决策",
        createdByActantId: "human-1",
        createdAt: "2026-12-14T08:10:00.000Z",
        updatedAt: "2026-12-14T08:10:00.000Z",
      },
      {
        id: "rel-2",
        fromId: "doc-b",
        toId: "doc-a",
        type: "contradicts",
        reason: "内存占用指标与初稿预期存在冲突",
        createdByActantId: "agent-1",
        createdAt: "2026-12-14T09:10:00.000Z",
        updatedAt: "2026-12-14T09:10:00.000Z",
      },
      {
        id: "rel-3",
        fromId: "doc-a",
        toId: "doc-b",
        type: "references",
        reason: null,
        createdByActantId: "human-1",
        createdAt: "2026-12-14T07:00:00.000Z",
        updatedAt: "2026-12-14T07:00:00.000Z",
      },
    ],
    stats: {
      displayedNodes: 3,
      displayedEdges: 3,
      displayedPairs: 1,
      truncated: false,
      scopeProjectId: "proj-1",
    },
  };
}

test("library-graph-engine 将同对多条原因聚合成单条连线并计算主导语义与双向/跨项目状态", () => {
  const parsed = platformContentGraphSchema.parse(sampleGraph());
  const result = buildLibraryGraphData(parsed);
  assert.equal(result.nodes.length, 3);
  assert.equal(result.links.length, 1);

  const link = result.links[0]!;
  assert.equal(link.pairKey, unorderedPairKey("doc-a", "doc-b"));
  assert.equal(link.fromId, "doc-a");
  assert.equal(link.toId, "doc-b");
  assert.equal(link.count, 3);
  // relations 按 updatedAt 降序排列
  assert.deepEqual(
    link.relations.map((r) => r.id),
    ["rel-2", "rel-1", "rel-3"],
  );
  // contradicts 优先级最高（7 > supports 4 > references 3）
  assert.equal(link.dominantKind, "contradicts");
  assert.equal(link.primaryReason, "内存占用指标与初稿预期存在冲突");
  assert.equal(link.isBidirectional, true);
  assert.equal(link.isCrossProject, true);

  // 节点半径与度正相关且封顶，projectColorIndex 按项目分配
  const nodeA = result.nodes.find((n) => n.id === "doc-a")!;
  const nodeC = result.nodes.find((n) => n.id === "doc-c")!;
  assert.ok(nodeA.radius > nodeC.radius);
  assert.notEqual(nodeA.projectColorIndex, nodeC.projectColorIndex);
});

test("library-graph-engine 保留 previousPositions 坐标且支持确定性初始化坐标", () => {
  const first = buildLibraryGraphData(sampleGraph());
  const firstAgain = buildLibraryGraphData(sampleGraph());
  assert.deepEqual(
    first.nodes.map((n) => ({ id: n.id, x: n.x, y: n.y })),
    firstAgain.nodes.map((n) => ({ id: n.id, x: n.x, y: n.y })),
  );

  const prev = new Map<string, { x: number; y: number; vx?: number; vy?: number }>([
    ["doc-a", { x: 42, y: -18, vx: 0.5, vy: -0.25 }],
  ]);
  const preserved = buildLibraryGraphData(sampleGraph(), {
    previousPositions: prev,
  });
  const nodeA = preserved.nodes.find((n) => n.id === "doc-a")!;
  assert.equal(nodeA.x, 42);
  assert.equal(nodeA.y, -18);
  assert.equal(nodeA.vx, 0.5);
  assert.equal(nodeA.vy, -0.25);
});

test("computeLibraryNeighborhood 与 matchLibraryGraphQuery 准确匹配邻域、标题与原因正文", () => {
  const { nodes, links } = buildLibraryGraphData(sampleGraph());
  const nh = computeLibraryNeighborhood("doc-a", links);
  assert.deepEqual([...nh.neighborIds], ["doc-b"]);
  assert.deepEqual([...nh.pairKeys], [unorderedPairKey("doc-a", "doc-b")]);

  const byReason = matchLibraryGraphQuery(nodes, links, "延迟下降");
  assert.equal(byReason.pairKeys.has(unorderedPairKey("doc-a", "doc-b")), true);
  assert.equal(byReason.nodeIds.has("doc-a"), true);
  assert.equal(byReason.nodeIds.has("doc-b"), true);
  assert.equal(byReason.nodeIds.has("doc-c"), false);

  const byProject = matchLibraryGraphQuery(
    nodes,
    links,
    "参考书",
    new Map([
      ["proj-1", "研发主项目"],
      ["proj-2", "外围调研"],
    ]),
  );
  assert.equal(byProject.nodeIds.has("doc-c"), true);
  assert.equal(byProject.nodeIds.has("doc-a"), false);
});
