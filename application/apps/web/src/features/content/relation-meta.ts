import type { WorkRelationKind } from "../../../../../packages/core/src/work-relations.js";
import { t } from "../../i18n/index.js";

export type RelationMeta = {
  kind: WorkRelationKind;
  label: string;
  outgoingVerb: string;
  incomingVerb: string;
  cssColorVar: string;
  fallbackRgb: { r: number; g: number; b: number };
  priority: number;
};

type RelationMetaBase = Omit<RelationMeta, "label" | "outgoingVerb" | "incomingVerb">;

const RELATION_META_BASE: Record<WorkRelationKind, RelationMetaBase> = {
  contradicts: {
    kind: "contradicts",
    cssColorVar: "--monitor-rose",
    fallbackRgb: { r: 235, g: 112, b: 122 },
    priority: 7,
  },
  derives_from: {
    kind: "derives_from",
    cssColorVar: "--monitor-amber",
    fallbackRgb: { r: 220, g: 162, b: 74 },
    priority: 6,
  },
  extends: {
    kind: "extends",
    cssColorVar: "--monitor-cyan",
    fallbackRgb: { r: 68, g: 192, b: 204 },
    priority: 5,
  },
  supports: {
    kind: "supports",
    cssColorVar: "--monitor-emerald",
    fallbackRgb: { r: 74, g: 196, b: 140 },
    priority: 4,
  },
  references: {
    kind: "references",
    cssColorVar: "--studio-accent",
    fallbackRgb: { r: 108, g: 142, b: 236 },
    priority: 3,
  },
  produces: {
    kind: "produces",
    cssColorVar: "--monitor-sky",
    fallbackRgb: { r: 102, g: 164, b: 238 },
    priority: 2,
  },
  uses: {
    kind: "uses",
    cssColorVar: "--studio-muted",
    fallbackRgb: { r: 138, g: 148, b: 168 },
    priority: 1,
  },
};

function buildRelationMeta(kind: WorkRelationKind): RelationMeta {
  const base = RELATION_META_BASE[kind] ?? RELATION_META_BASE.references;
  switch (base.kind) {
    case "contradicts":
      return {
        ...base,
        label: t("library.relation.contradicts.label"),
        outgoingVerb: t("library.relation.contradicts.outgoing"),
        incomingVerb: t("library.relation.contradicts.incoming"),
      };
    case "derives_from":
      return {
        ...base,
        label: t("library.relation.derives_from.label"),
        outgoingVerb: t("library.relation.derives_from.outgoing"),
        incomingVerb: t("library.relation.derives_from.incoming"),
      };
    case "extends":
      return {
        ...base,
        label: t("library.relation.extends.label"),
        outgoingVerb: t("library.relation.extends.outgoing"),
        incomingVerb: t("library.relation.extends.incoming"),
      };
    case "supports":
      return {
        ...base,
        label: t("library.relation.supports.label"),
        outgoingVerb: t("library.relation.supports.outgoing"),
        incomingVerb: t("library.relation.supports.incoming"),
      };
    case "produces":
      return {
        ...base,
        label: t("library.relation.produces.label"),
        outgoingVerb: t("library.relation.produces.outgoing"),
        incomingVerb: t("library.relation.produces.incoming"),
      };
    case "uses":
      return {
        ...base,
        label: t("library.relation.uses.label"),
        outgoingVerb: t("library.relation.uses.outgoing"),
        incomingVerb: t("library.relation.uses.incoming"),
      };
    case "references":
    default:
      return {
        ...base,
        label: t("library.relation.references.label"),
        outgoingVerb: t("library.relation.references.outgoing"),
        incomingVerb: t("library.relation.references.incoming"),
      };
  }
}

export const RELATION_META_MAP: Record<WorkRelationKind, RelationMeta> = {
  get contradicts() {
    return buildRelationMeta("contradicts");
  },
  get derives_from() {
    return buildRelationMeta("derives_from");
  },
  get extends() {
    return buildRelationMeta("extends");
  },
  get supports() {
    return buildRelationMeta("supports");
  },
  get references() {
    return buildRelationMeta("references");
  },
  get produces() {
    return buildRelationMeta("produces");
  },
  get uses() {
    return buildRelationMeta("uses");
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
  return buildRelationMeta(kind);
}

export function relationDirectionLabel(
  kind: WorkRelationKind,
  outgoing: boolean,
): string {
  const meta = relationMeta(kind);
  return outgoing ? meta.outgoingVerb : meta.incomingVerb;
}
