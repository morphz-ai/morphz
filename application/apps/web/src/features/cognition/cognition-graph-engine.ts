import type { LinkObject, NodeObject } from "force-graph";
import type {
  CognitionGraphEdge,
  CognitionGraphNode,
} from "../../../../../packages/core/src/cognition.js";

import { t, type MessageKey } from "../../i18n/index.js";

export type RelationCategory =
  | "evolution"
  | "support"
  | "qualify"
  | "observation"
  | "message"
  | "neutral";

export type RelationMeta = {
  label: string;
  category: RelationCategory;
};

const RELATION_META_CONFIG: Record<
  string,
  { labelKey: MessageKey; category: RelationCategory }
> = {
  supersedes: { labelKey: "cognition.relation.supersedes", category: "evolution" },
  updates: { labelKey: "cognition.relation.updates", category: "evolution" },
  corrects: { labelKey: "cognition.relation.corrects", category: "evolution" },
  informs: { labelKey: "cognition.relation.informs", category: "support" },
  continues: { labelKey: "cognition.relation.continues", category: "support" },
  follows: { labelKey: "cognition.relation.follows", category: "support" },
  qualifies: { labelKey: "cognition.relation.qualifies", category: "qualify" },
  extends: { labelKey: "cognition.relation.extends", category: "qualify" },
  derived: { labelKey: "cognition.relation.derived", category: "observation" },
  caused: { labelKey: "cognition.relation.caused", category: "message" },
};

export function relationMeta(relation: string): RelationMeta {
  const key = relation.trim().toLowerCase();
  const entry = RELATION_META_CONFIG[key];
  if (entry) {
    return {
      label: t(entry.labelKey),
      category: entry.category,
    };
  }
  return {
    label: relation || t("cognition.relation.default"),
    category: "neutral",
  };
}

export function nodeVisualRadius(
  node: Pick<
    CognitionGraphNode,
    "protected" | "degree" | "status" | "nodeKind" | "activity"
  >,
  recalled = false,
): number {
  if (recalled) return 5.8;
  if (node.nodeKind === "message" || node.nodeKind === "observation") {
    return Math.round((3.0 + Math.min(1.6, node.degree * 0.45)) * 10) / 10;
  }
  const base = node.protected
    ? 5.8
    : node.activity === "active"
      ? 3.4
      : 2.7;
  const degreeBoost = Math.min(2.6, Math.sqrt(Math.max(0, node.degree)) * 0.9);
  return Math.round((base + degreeBoost) * 10) / 10;
}

export type CogForceNode = NodeObject &
  CognitionGraphNode & {
    id: string;
    radius: number;
    toneIndex: number;
    recalled?: boolean;
  };

export type CogForceLink = LinkObject<CogForceNode> & {
  id: string;
  subject: string;
  object: string;
  relation: string;
  dashed?: boolean;
};

export type CogForceGraphData = {
  nodes: CogForceNode[];
  links: CogForceLink[];
};

export type BuildForceGraphOptions = {
  previousPositions?: ReadonlyMap<
    string,
    { x?: number; y?: number; vx?: number; vy?: number }
  >;
  recalledGhost?: {
    id: string;
    title: string;
    preview: string;
    neighborIds: readonly string[];
  } | null;
};

function hashNumber(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function hashAngle(input: string): number {
  return ((hashNumber(input) % 3600) / 3600) * Math.PI * 2;
}

export function buildForceGraphData(
  inputNodes: readonly CognitionGraphNode[],
  inputEdges: readonly CognitionGraphEdge[],
  options: BuildForceGraphOptions = {},
): CogForceGraphData {
  const nodes: CogForceNode[] = [];
  const byId = new Map<string, CogForceNode>();
  const count = Math.max(1, inputNodes.length);

  for (let i = 0; i < inputNodes.length; i++) {
    const raw = inputNodes[i]!;
    const prev = options.previousPositions?.get(raw.id);
    const clusterSeed = raw.clusterKey || raw.formedSessionId || raw.id;
    const angle = hashAngle(clusterSeed) + i * 0.03;
    const initR = raw.protected
      ? 32 + (i % 7) * 12
      : raw.degree > 0
        ? 78 + Math.sqrt(count) * 7
        : 128 + Math.sqrt(count) * 11;

    const node: CogForceNode = {
      ...raw,
      radius: nodeVisualRadius(raw),
      toneIndex: hashNumber(clusterSeed) % 4,
      x:
        prev?.x !== undefined && Number.isFinite(prev.x)
          ? prev.x
          : Math.cos(angle) * initR,
      y:
        prev?.y !== undefined && Number.isFinite(prev.y)
          ? prev.y
          : Math.sin(angle) * initR,
      ...(prev?.vx !== undefined ? { vx: prev.vx } : {}),
      ...(prev?.vy !== undefined ? { vy: prev.vy } : {}),
    };
    nodes.push(node);
    byId.set(node.id, node);
  }

  const links: CogForceLink[] = [];
  for (const edge of inputEdges) {
    if (
      byId.has(edge.subject) &&
      byId.has(edge.object) &&
      edge.subject !== edge.object
    ) {
      links.push({
        id: edge.id,
        source: edge.subject,
        target: edge.object,
        subject: edge.subject,
        object: edge.object,
        relation: edge.relation,
      });
    }
  }

  if (options.recalledGhost && !byId.has(options.recalledGhost.id)) {
    const ghost = options.recalledGhost;
    const prev = options.previousPositions?.get(ghost.id);
    const linked = ghost.neighborIds
      .map((id) => byId.get(id))
      .filter((n): n is CogForceNode => !!n);
    const gx =
      prev?.x !== undefined && Number.isFinite(prev.x)
        ? prev.x
        : linked.length > 0
          ? linked.reduce((s, n) => s + (n.x ?? 0), 0) / linked.length + 52
          : 90;
    const gy =
      prev?.y !== undefined && Number.isFinite(prev.y)
        ? prev.y
        : linked.length > 0
          ? linked.reduce((s, n) => s + (n.y ?? 0), 0) / linked.length - 52
          : -90;

    const ghostNode: CogForceNode = {
      id: ghost.id,
      nodeKind: "frame",
      activity: "retiring",
      title: ghost.title,
      preview: ghost.preview,
      status: "retiring",
      protected: false,
      retiringReason: null,
      revision: 1,
      createdVersion: 0,
      updatedVersion: 0,
      formedSessionId: null,
      formedSessionTitle: null,
      degree: ghost.neighborIds.length,
      clusterKey: "recalled",
      radius: 5.8,
      toneIndex: 0,
      recalled: true,
      x: gx,
      y: gy,
    };
    nodes.push(ghostNode);
    byId.set(ghostNode.id, ghostNode);

    for (const targetId of ghost.neighborIds) {
      if (!byId.has(targetId)) continue;
      links.push({
        id: `recalled:${ghost.id}|relates|${targetId}`,
        source: ghost.id,
        target: targetId,
        subject: ghost.id,
        object: targetId,
        relation: "informs",
        dashed: true,
      });
    }
  }

  return { nodes, links };
}

export function computeNeighborhood(
  focusId: string | null | undefined,
  edges: readonly Pick<CognitionGraphEdge, "id" | "subject" | "object">[],
): { neighborIds: Set<string>; edgeIds: Set<string> } {
  const neighborIds = new Set<string>();
  const edgeIds = new Set<string>();
  if (!focusId) return { neighborIds, edgeIds };
  neighborIds.add(focusId);
  for (const edge of edges) {
    if (edge.subject === focusId) {
      neighborIds.add(edge.object);
      edgeIds.add(edge.id);
    } else if (edge.object === focusId) {
      neighborIds.add(edge.subject);
      edgeIds.add(edge.id);
    }
  }
  return { neighborIds, edgeIds };
}
