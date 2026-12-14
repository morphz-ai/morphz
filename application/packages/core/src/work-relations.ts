import { z } from "zod";

export const WORK_RELATION_KINDS = [
  "references",
  "supports",
  "contradicts",
  "extends",
  "derives_from",
  "uses",
  "produces",
] as const;

export type WorkRelationKind = (typeof WORK_RELATION_KINDS)[number];

export const workRelationKindSchema = z.enum(WORK_RELATION_KINDS);

export const WORK_RELATION_REASON_MAX = 500;
export const WORK_RELATION_PAIR_MAX_REASONS = 8;

/** Normalize an optional relation reason: trim whitespace and collapse blank strings to null. */
export function normalizeWorkRelationReason(
  raw: string | null | undefined,
): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  return trimmed.length ? trimmed : null;
}
