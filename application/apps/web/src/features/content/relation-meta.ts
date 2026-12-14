import type { WorkRelationKind } from "../../../../../packages/core/src/work-relations.js";

export type RelationMeta = {
  kind: WorkRelationKind;
  label: string;
  outgoingVerb: string;
  incomingVerb: string;
  cssColorVar: string;
  fallbackRgb: { r: number; g: number; b: number };
  priority: number;
};

export const RELATION_META_MAP: Record<WorkRelationKind, RelationMeta> = {
  contradicts: {
    kind: "contradicts",
    label: "冲突",
    outgoingVerb: "冲突于",
    incomingVerb: "冲突于",
    cssColorVar: "--monitor-rose",
    fallbackRgb: { r: 235, g: 112, b: 122 },
    priority: 7,
  },
  derives_from: {
    kind: "derives_from",
    label: "派生",
    outgoingVerb: "派生自",
    incomingVerb: "衍生了",
    cssColorVar: "--monitor-amber",
    fallbackRgb: { r: 220, g: 162, b: 74 },
    priority: 6,
  },
  extends: {
    kind: "extends",
    label: "延续",
    outgoingVerb: "延续自",
    incomingVerb: "延展出",
    cssColorVar: "--monitor-cyan",
    fallbackRgb: { r: 68, g: 192, b: 204 },
    priority: 5,
  },
  supports: {
    kind: "supports",
    label: "支撑",
    outgoingVerb: "支撑了",
    incomingVerb: "被支撑于",
    cssColorVar: "--monitor-emerald",
    fallbackRgb: { r: 74, g: 196, b: 140 },
    priority: 4,
  },
  references: {
    kind: "references",
    label: "引用",
    outgoingVerb: "引用了",
    incomingVerb: "被引用自",
    cssColorVar: "--studio-accent",
    fallbackRgb: { r: 108, g: 142, b: 236 },
    priority: 3,
  },
  produces: {
    kind: "produces",
    label: "产出",
    outgoingVerb: "产出了",
    incomingVerb: "产出源自",
    cssColorVar: "--monitor-sky",
    fallbackRgb: { r: 102, g: 164, b: 238 },
    priority: 2,
  },
  uses: {
    kind: "uses",
    label: "使用",
    outgoingVerb: "使用了",
    incomingVerb: "被用于",
    cssColorVar: "--studio-muted",
    fallbackRgb: { r: 138, g: 148, b: 168 },
    priority: 1,
  },
};

export const KNOWLEDGE_RELATION_KINDS: readonly WorkRelationKind[] = [
  "references",
  "supports",
  "contradicts",
  "extends",
  "derives_from",
];

export const ALL_RELATION_KINDS: readonly WorkRelationKind[] = [
  "references",
  "supports",
  "contradicts",
  "extends",
  "derives_from",
  "uses",
  "produces",
];

export function relationMeta(kind: WorkRelationKind): RelationMeta {
  return RELATION_META_MAP[kind] ?? RELATION_META_MAP.references;
}

export function relationDirectionLabel(
  kind: WorkRelationKind,
  outgoing: boolean,
): string {
  const meta = relationMeta(kind);
  return outgoing ? meta.outgoingVerb : meta.incomingVerb;
}
