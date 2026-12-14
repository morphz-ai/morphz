import type { LinkObject, NodeObject } from "force-graph";
import type { WorkRelationKind } from "../../../../../packages/core/src/work-relations.js";
import type {
  PlatformContentGraph,
  PlatformContentGraphEdge,
  PlatformContentGraphNode,
} from "../../platform-client.js";
import { relationMeta } from "./relation-meta.js";

export type LibraryForceNode = NodeObject &
  PlatformContentGraphNode & {
    radius: number;
    projectColorIndex: number;
    baseX: number;
    baseY: number;
  };

export type LibraryForceLink = LinkObject<LibraryForceNode> & {
  pairKey: string;
  fromId: string;
  toId: string;
  relations: PlatformContentGraphEdge[];
  count: number;
  dominantKind: WorkRelationKind;
  primaryReason: string | null;
  isBidirectional: boolean;
  isCrossProject: boolean;
  updatedAt: string;
};

function fnv1a(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export function unorderedPairKey(a: string, b: string): string {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

export function buildLibraryGraphData(
  graph: PlatformContentGraph,
  options: {
    previousPositions?: ReadonlyMap<
      string,
      { x: number; y: number; vx?: number; vy?: number }
    >;
  } = {},
): { nodes: LibraryForceNode[]; links: LibraryForceLink[] } {
  const projectIds = [...new Set(graph.nodes.map((n) => n.projectId))].sort();
  const projectIndex = new Map<string, number>();
  projectIds.forEach((pid, idx) => projectIndex.set(pid, idx));

  const clusterCount = projectIds.length;
  const nodesById = new Map<string, PlatformContentGraphNode>();
  for (const node of graph.nodes) nodesById.set(node.id, node);

  const nodes: LibraryForceNode[] = graph.nodes.map((node) => {
    const pIdx = projectIndex.get(node.projectId) ?? 0;
    const clusterAngle = pIdx * 2.399963229728653;
    const clusterRadius = clusterCount > 1 ? 135 + (pIdx % 3) * 32 : 0;
    const cx = Math.cos(clusterAngle) * clusterRadius;
    const cy = Math.sin(clusterAngle) * clusterRadius;

    const h1 = fnv1a(node.id);
    const h2 = fnv1a(`${node.id}:r`);
    const localAngle = ((h1 % 6283) / 1000);
    const localRadius =
      node.degree > 0 ? 24 + (h2 % 88) : 115 + (h2 % 90);
    const baseX = cx + Math.cos(localAngle) * localRadius;
    const baseY = cy + Math.sin(localAngle) * localRadius;

    const prev = options.previousPositions?.get(node.id);
    return {
      ...node,
      radius: Math.min(10.5, 4.4 + Math.log2(1 + node.degree) * 1.85),
      projectColorIndex: pIdx,
      baseX,
      baseY,
      x: prev ? prev.x : baseX,
      y: prev ? prev.y : baseY,
      ...(prev?.vx !== undefined ? { vx: prev.vx } : {}),
      ...(prev?.vy !== undefined ? { vy: prev.vy } : {}),
    };
  });

  const groupedEdges = new Map<
    string,
    { a: string; b: string; edges: PlatformContentGraphEdge[] }
  >();
  for (const edge of graph.edges) {
    if (!nodesById.has(edge.fromId) || !nodesById.has(edge.toId)) continue;
    const [a, b] =
      edge.fromId < edge.toId
        ? [edge.fromId, edge.toId]
        : [edge.toId, edge.fromId];
    const key = `${a}|${b}`;
    const existing = groupedEdges.get(key);
    if (existing) existing.edges.push(edge);
    else groupedEdges.set(key, { a, b, edges: [edge] });
  }

  const links: LibraryForceLink[] = [];
  for (const [pairKey, group] of groupedEdges) {
    const relations = [...group.edges].sort(
      (x, y) =>
        y.updatedAt.localeCompare(x.updatedAt) ||
        relationMeta(y.type).priority - relationMeta(x.type).priority ||
        y.id.localeCompare(x.id),
    );
    let dominant = relations[0]!;
    for (const rel of relations) {
      const rp = relationMeta(rel.type).priority;
      const dp = relationMeta(dominant.type).priority;
      if (
        rp > dp ||
        (rp === dp && rel.updatedAt.localeCompare(dominant.updatedAt) > 0)
      ) {
        dominant = rel;
      }
    }
    const primaryReason =
      relations.find((r) => Boolean(r.reason && r.reason.trim()))?.reason ??
      null;
    const senders = new Set(relations.map((r) => r.fromId));
    const nodeA = nodesById.get(group.a);
    const nodeB = nodesById.get(group.b);
    links.push({
      pairKey,
      source: group.a,
      target: group.b,
      fromId: group.a,
      toId: group.b,
      relations,
      count: relations.length,
      dominantKind: dominant.type,
      primaryReason,
      isBidirectional: senders.size > 1,
      isCrossProject: Boolean(
        nodeA && nodeB && nodeA.projectId !== nodeB.projectId,
      ),
      updatedAt: relations[0]!.updatedAt,
    });
  }

  return { nodes, links };
}

export function computeLibraryNeighborhood(
  focusId: string | null,
  links: readonly LibraryForceLink[],
): { neighborIds: Set<string>; pairKeys: Set<string> } {
  const neighborIds = new Set<string>();
  const pairKeys = new Set<string>();
  if (!focusId) return { neighborIds, pairKeys };
  for (const link of links) {
    if (link.fromId === focusId) {
      neighborIds.add(link.toId);
      pairKeys.add(link.pairKey);
    } else if (link.toId === focusId) {
      neighborIds.add(link.fromId);
      pairKeys.add(link.pairKey);
    }
  }
  return { neighborIds, pairKeys };
}

export function matchLibraryGraphQuery(
  nodes: readonly LibraryForceNode[],
  links: readonly LibraryForceLink[],
  query: string,
  projectTitles?: ReadonlyMap<string, string>,
): { nodeIds: Set<string>; pairKeys: Set<string> } {
  const nodeIds = new Set<string>();
  const pairKeys = new Set<string>();
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return { nodeIds, pairKeys };

  for (const node of nodes) {
    const projectName = (projectTitles?.get(node.projectId) ?? "").toLocaleLowerCase();
    if (
      node.title.toLocaleLowerCase().includes(needle) ||
      (node.previewExcerpt ?? "").toLocaleLowerCase().includes(needle) ||
      projectName.includes(needle)
    ) {
      nodeIds.add(node.id);
    }
  }
  for (const link of links) {
    const edgeMatch = link.relations.some(
      (r) =>
        (r.reason ?? "").toLocaleLowerCase().includes(needle) ||
        relationMeta(r.type).label.toLocaleLowerCase().includes(needle),
    );
    if (
      edgeMatch ||
      nodeIds.has(link.fromId) ||
      nodeIds.has(link.toId)
    ) {
      pairKeys.add(link.pairKey);
      if (edgeMatch) {
        nodeIds.add(link.fromId);
        nodeIds.add(link.toId);
      }
    }
  }
  return { nodeIds, pairKeys };
}
