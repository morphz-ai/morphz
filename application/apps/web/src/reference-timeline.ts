import {
  compareReferences,
  type ScheduleReference,
  type ObjectReference,
  type ReferencePage,
} from "../../../packages/core/src/object-reference.js";
import type { ArtifactOutput } from "../../../packages/core/src/conversation.js";
import { t } from "./i18n/index.js";

export function isInternalContinuationSchedule(
  row: Partial<
    Pick<
      ScheduleReference,
      "internalContinuation"
    > & {
      sourceTurnId?: string;
      rootId?: string;
      sourceRootId?: string;
    }
  >,
): boolean {
  if (row.internalContinuation === true) return true;
  return Boolean(
    row.sourceTurnId &&
      row.rootId &&
      row.sourceRootId &&
      row.sourceTurnId === row.rootId &&
      row.sourceTurnId !== row.sourceRootId,
  );
}

export type ResultGroup = ReferencePage & {
  inputId: string;
  timerUnavailable?: boolean;
};
export function groupReferences(
  inputIds: ReadonlySet<string>,
  pages: Record<string, ReferencePage> | undefined,
  outputs: ArtifactOutput[],
  schedules: ScheduleReference[],
  titleFor: (id: string, version: number) => string | undefined | null,
  latest: (id: string) => number | undefined,
  missingTimers?: ReadonlySet<string>,
) {
  const groups = new Map<string, ResultGroup>();
  const seen = new Set<string>();
  const group = (inputId: string) => {
    let value = groups.get(inputId);
    if (!value) {
      value = { inputId, items: [], next: null };
      groups.set(inputId, value);
    }
    return value;
  };
  const add = (ref: ObjectReference) => {
    if (!inputIds.has(ref.inputId)) return;
    const key =
      ref.inputId +
      "|" +
      ref.kind +
      "|" +
      (ref.kind === "unavailable" ? ref.commandId : ref.id);
    if (!seen.has(key)) {
      group(ref.inputId).items.push(ref);
      seen.add(key);
    }
  };
  for (const inputId of inputIds) {
    const page = pages?.[inputId];
    if (!page) continue;
    for (const row of page.items) if (row.inputId === inputId) add(row);
    if (page.next) group(inputId).next = page.next;
  }
  // A series of saves of one document within one turn has one delivered
  // version. Keep the final committed receipt for that input, not a later edit.
  const documents = new Map<string, ArtifactOutput>();
  for (const item of outputs) {
    const key = item.inputId + "|" + item.artifactId;
    const old = documents.get(key);
    if (!old || old.revision < item.revision) documents.set(key, item);
  }
  for (const item of documents.values()) {
    const base = {
      inputId: item.inputId,
      commandId: item.commandId,
      committedAt: item.createdAt,
    };
    if (item.availability === "deleted") {
      add({ ...base, kind: "unavailable" });
      continue;
    }
    add({
      ...base,
      kind: "content",
      id: item.artifactId,
      revision: item.revision,
      latestRevision: latest(item.artifactId),
      title:
        titleFor(item.artifactId, item.revision) ??
        t("conversation.timeline.deliveredContentFallback"),
    });
  }
  for (const row of schedules) {
    // Immediate internal workers and self-rescheduled background continuations
    // are not user-facing calendar entries.
    if (
      (!row.notBefore && !row.intervalSeconds) ||
      isInternalContinuationSchedule(row)
    )
      continue;
    add({
      kind: "schedule",
      id: row.scheduleId,
      title: row.intent,
      revision: row.revision,
      inputId: row.inputId,
      committedAt: row.createdAt ?? row.updatedAt,
      commandId: row.scheduleId,
      schedule: row,
    });
  }
  for (const inputId of missingTimers ?? []) {
    if (inputIds.has(inputId)) group(inputId).timerUnavailable = true;
  }
  for (const page of groups.values()) page.items.sort(compareReferences);
  return groups;
}

// Preserve the order of all actual messages, even across parallel turns.
// A missing or failed public reply still leaves the receipt at its own input.
export function attachReferences<
  T extends {
    id: string;
    createdAt: string;
    input: { id: string } | null;
    reply: { inputId?: string | null; kind: string } | null;
  },
>(rows: T[], groups: Map<string, ResultGroup>) {
  const anchor = new Map<string, string>();
  for (const row of rows) {
    if (row.input && !anchor.has(row.input.id))
      anchor.set(row.input.id, row.id);
    const reply = row.reply;
    if (reply?.inputId && (reply.kind === "reply" || reply.kind === "error"))
      anchor.set(reply.inputId, row.id);
  }
  const result: Array<
    | (T & { references?: undefined })
    | {
        id: string;
        createdAt: string;
        input: null;
        reply: null;
        scriptOutput: null;
        references: ResultGroup;
      }
  > = [];
  for (const item of rows) {
    result.push(item);
    const id = item.input?.id ?? item.reply?.inputId;
    if (!id || anchor.get(id) !== item.id) continue;
    const references = groups.get(id);
    if (references)
      result.push({
        id: "results:" + id,
        createdAt: item.createdAt,
        input: null,
        reply: null,
        scriptOutput: null,
        references,
      });
  }
  return result;
}
