import { z } from "zod";
import { DomainError, type AccessContext } from "../../core/src/model.js";
import {
  routineCallSchema,
  routineItemSchema,
  type RoutineFeedEntry,
  type RoutineItem,
  type RoutineMindUpdate,
  type RoutineRun,
  type RoutineSpec,
} from "../../core/src/routine.js";
import {
  projectTaskRunTraceEvents,
  type TaskRunTraceStep,
} from "../../core/src/task-run-trace.js";
import type { PlatformActor, PlatformStore } from "../../platform/src/store.js";
import type { RoutineRecord } from "../../platform/src/routine-store.js";

type Session = { sessionId: string; contextId: string };
type Owner = AccessContext & { tenantId: string };
export type RoutineRuntime = {
  session: (
    id: string,
    projectId: string,
    owner: Owner,
    prepare: boolean,
  ) => Promise<Session>;
  request: (
    path: string,
    access: AccessContext,
    body?: unknown,
  ) => Promise<unknown>;
  checkModel: (access: AccessContext, model: string) => Promise<void>;
};
const schedule = z.object({
  id: z.string(),
  thread_id: z.string(),
  source_turn_id: z.string(),
  revision: z.number().int().positive(),
  status: z.enum(["queued", "paused", "dispatched", "completed", "cancelled"]),
  not_before: z.string().nullable(),
  interval_seconds: z.number().nullable(),
});
type Schedule = z.infer<typeof schedule>;
type Binding = NonNullable<RoutineRecord["binding"]>;
const mismatch = (): never => {
  throw new DomainError("conflict", "这项日常与运行记录不匹配。");
};
const base = (s: Session) => "/api/sessions/" + encodeURIComponent(s.sessionId);
const path = (s: Session, id: string) =>
  base(s) + "/schedules/" + encodeURIComponent(id);
function verified(raw: unknown, id: string, threadId?: string) {
  const result = schedule.parse(raw);
  if (
    result.id !== id ||
    result.source_turn_id !== "client-schedule-" + id ||
    (threadId && result.thread_id !== threadId)
  )
    mismatch();
  return result;
}
const HISTORY_EVENT_PAGE_LIMIT = 100;
const HISTORY_MAX_PAGES = 4;
const FEED_MAX_PAGES_PER_ROUTINE = 2;
const FEED_RUNS_PER_ROUTINE = 2;

const traceEvent = z.object({
  id: z.string(),
  sequence: z.number(),
  timestamp: z.string(),
  topic: z.string(),
  actor: z.string().optional(),
  payload: z.record(z.string(), z.unknown()),
});
type TraceEvent = z.infer<typeof traceEvent>;
const tracePage = z.object({
  events: z.array(traceEvent).max(200),
  next_before_sequence: z.number().nullish(),
});

const PUBLIC_STEP_TOPICS = new Set([
  "chat/schedule_due",
  "chat/reply",
  "chat/runtime_error",
  "runtime/response_protocol_fused",
  "chat/no_reply",
]);
const RUN_AGGREGATION_TOPICS = new Set([
  ...PUBLIC_STEP_TOPICS,
  "session/io_output",
  "chat/context_tx_committed",
  "runtime/thread_result",
  "runtime/thread_terminal",
  "chat/assistant_call",
  "runtime/model_reasoning_summary",
  "runtime/model_public_output",
  "chat/progress",
]);
const PROCESS_TRACE_TOPICS = new Set([
  "session/io_output",
  "chat/assistant_call",
  "runtime/model_reasoning_summary",
  "runtime/model_public_output",
  "chat/progress",
]);

function nonEmptyStr(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
function nonNegIntOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0
    ? value
    : null;
}
function extractTargetLabel(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    return (
      nonEmptyStr(obj.name) ??
      nonEmptyStr(obj.label) ??
      nonEmptyStr(obj.title) ??
      nonEmptyStr(obj.kind) ??
      nonEmptyStr(obj.id)
    );
  }
  return undefined;
}
function parseMindUpdate(event: TraceEvent): RoutineMindUpdate {
  const ops = new Set<string>();
  const targets = new Set<string>();
  const changes = Array.isArray(event.payload.changes)
    ? event.payload.changes
    : [];
  for (const entry of changes) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const op = nonEmptyStr(rec.operation);
    if (op && ops.size < 16) ops.add(op);
    const target = extractTargetLabel(rec.target);
    if (target && targets.size < 16) targets.add(target);
  }
  return {
    id: event.id,
    sequence: Math.max(0, Math.trunc(event.sequence)),
    createdAt: event.timestamp,
    beforeVersion: nonNegIntOrNull(event.payload.before_version),
    afterVersion: nonNegIntOrNull(event.payload.after_version),
    operations: [...ops],
    targets: [...targets],
  };
}
function isAnnotationsIoOutput(event: TraceEvent): boolean {
  if (event.topic !== "session/io_output") return false;
  const ioMessage = event.payload.io_message;
  if (!ioMessage || typeof ioMessage !== "object") return false;
  const format = (ioMessage as Record<string, unknown>).format;
  if (!format || typeof format !== "object") return false;
  return (format as Record<string, unknown>).id === "morphz.response.annotations";
}
function extractTriggerSummary(event: TraceEvent): string | null {
  const raw =
    nonEmptyStr(event.payload.intent) ?? nonEmptyStr(event.payload.text);
  if (!raw) return null;
  const cleaned = raw.replace(/^SCHEDULE_DUE:\s*[^\n]+\n?/u, "").trim();
  if (!cleaned) return null;
  return cleaned.length > 160 ? cleaned.slice(0, 159) + "…" : cleaned;
}

type RunBucket = {
  id: string;
  hasTrigger: boolean;
  events: TraceEvent[];
  maxSequence: number;
};

function assembleRoutineRuns(rawEvents: readonly TraceEvent[]): {
  runs: RoutineRun[];
  oldestHasTrigger: boolean;
} {
  const ordered = [...rawEvents]
    .filter(
      (e) =>
        RUN_AGGREGATION_TOPICS.has(e.topic) &&
        e.payload.model_output_visibility !== "internal" &&
        (e.topic !== "session/io_output" || isAnnotationsIoOutput(e)),
    )
    .sort((a, b) => a.sequence - b.sequence);

  const buckets: RunBucket[] = [];
  const byEventId = new Map<string, RunBucket>();
  const byRootTurnId = new Map<string, RunBucket>();
  const byThreadId = new Map<string, RunBucket>();
  const byActivationId = new Map<string, RunBucket>();

  const register = (event: TraceEvent, bucket: RunBucket) => {
    byEventId.set(event.id, bucket);
    const rootTurnId = nonEmptyStr(event.payload.root_turn_id);
    if (rootTurnId && !rootTurnId.startsWith("delivery_reply_")) {
      byRootTurnId.set(rootTurnId, bucket);
    }
    const threadId =
      nonEmptyStr(event.payload.scheduled_thread_id) ??
      nonEmptyStr(event.payload.thread_id);
    if (threadId) byThreadId.set(threadId, bucket);
    const activationId = nonEmptyStr(event.payload.activation_id);
    if (activationId) byActivationId.set(activationId, bucket);
  };

  const createBucket = (event: TraceEvent, hasTrigger: boolean): RunBucket => {
    const bucket: RunBucket = {
      id:
        nonEmptyStr(event.payload.root_turn_id)?.startsWith("delivery_reply_")
          ? event.id
          : (nonEmptyStr(event.payload.root_turn_id) ?? event.id),
      hasTrigger,
      events: [],
      maxSequence: event.sequence,
    };
    buckets.push(bucket);
    return bucket;
  };

  for (const event of ordered) {
    // Only assistant_call is needed as label helper when no run exists yet.
    const isAuxOnly =
      event.topic === "chat/assistant_call" && !nonEmptyStr(event.payload.text);
    const rootTurnId = nonEmptyStr(event.payload.root_turn_id);
    const threadId =
      nonEmptyStr(event.payload.scheduled_thread_id) ??
      nonEmptyStr(event.payload.thread_id);
    const activationId = nonEmptyStr(event.payload.activation_id);

    let bucket: RunBucket | undefined;
    if (event.topic === "chat/schedule_due") {
      if (rootTurnId && !rootTurnId.startsWith("delivery_reply_")) {
        bucket = byRootTurnId.get(rootTurnId);
      }
      if (!bucket && threadId) bucket = byThreadId.get(threadId);
      if (!bucket) bucket = createBucket(event, true);
      else bucket.hasTrigger = true;
    } else {
      if (event.topic === "chat/reply" && Array.isArray(event.payload.result_event_ids)) {
        for (const refId of event.payload.result_event_ids) {
          if (typeof refId === "string" && byEventId.has(refId)) {
            bucket = byEventId.get(refId);
            break;
          }
        }
      }
      if (!bucket && rootTurnId && !rootTurnId.startsWith("delivery_reply_")) {
        bucket = byRootTurnId.get(rootTurnId);
      }
      if (!bucket && threadId) bucket = byThreadId.get(threadId);
      if (!bucket && activationId) bucket = byActivationId.get(activationId);
      if (!bucket && buckets.length > 0) bucket = buckets[buckets.length - 1];
      if (!bucket) {
        if (isAuxOnly) continue;
        bucket = createBucket(event, false);
      }
    }

    bucket.events.push(event);
    if (event.sequence > bucket.maxSequence) bucket.maxSequence = event.sequence;
    register(event, bucket);
  }

  const meaningfulBuckets = buckets.filter((bucket) =>
    bucket.events.some(
      (e) =>
        e.topic !== "chat/assistant_call" ||
        Boolean(nonEmptyStr(e.payload.text)),
    ),
  );

  const runs: RoutineRun[] = meaningfulBuckets.map((bucket) => {
    const firstEvent = bucket.events[0]!;
    const triggerEvent = bucket.events.find((e) => e.topic === "chat/schedule_due");
    let replyText: string | null = null;
    let threadResultText: string | null = null;
    let errorText: string | null = null;
    let sawNoReply = false;
    let terminalKind: string | null = null;
    let endedAt: string | null = null;
    const mindUpdates: RoutineMindUpdate[] = [];

    for (const e of bucket.events) {
      if (e.topic === "chat/reply") {
        if (typeof e.payload.text === "string" && e.payload.text.trim()) {
          replyText = e.payload.text;
        }
        endedAt = e.timestamp;
      } else if (e.topic === "runtime/thread_result") {
        if (typeof e.payload.text === "string" && e.payload.text.trim()) {
          threadResultText = e.payload.text;
        }
      } else if (e.topic === "chat/no_reply") {
        sawNoReply = true;
        endedAt = e.timestamp;
      } else if (e.topic === "runtime/thread_terminal") {
        terminalKind = nonEmptyStr(e.payload.terminal_kind) ?? terminalKind;
        endedAt = e.timestamp;
      } else if (
        e.topic === "chat/runtime_error" ||
        e.topic === "runtime/response_protocol_fused"
      ) {
        const msg =
          nonEmptyStr(e.payload.error) ??
          nonEmptyStr(e.payload.message) ??
          nonEmptyStr(e.payload.text);
        if (msg) errorText = msg;
        endedAt = e.timestamp;
      } else if (e.topic === "chat/context_tx_committed") {
        mindUpdates.push(parseMindUpdate(e));
      }
    }

    const finalReply =
      replyText ??
      (!sawNoReply && terminalKind === "completed" ? threadResultText : null);

    let outcome: RoutineRun["outcome"];
    if (errorText || terminalKind === "failed") outcome = "failed";
    else if (finalReply) outcome = "replied";
    else if (sawNoReply || terminalKind === "completed" || terminalKind === "cancelled")
      outcome = "silent";
    else outcome = "running";

    const processEvents = bucket.events.filter((e) =>
      PROCESS_TRACE_TOPICS.has(e.topic),
    );
    const traceSteps = projectTaskRunTraceEvents(processEvents).steps.filter(
      (step) => step.kind !== "trigger" && step.kind !== "silent_end",
    );

    return {
      id: bucket.id,
      sequence: Math.max(0, Math.trunc(bucket.maxSequence)),
      startedAt: triggerEvent?.timestamp ?? firstEvent.timestamp,
      endedAt: outcome === "running" ? null : (endedAt ?? bucket.events.at(-1)!.timestamp),
      outcome,
      replyText: finalReply,
      errorText,
      triggerSummary: triggerEvent ? extractTriggerSummary(triggerEvent) : null,
      mindUpdates,
      traceSteps,
    };
  });

  const oldestHasTrigger =
    meaningfulBuckets.length > 0 && meaningfulBuckets[0]!.hasTrigger;
  return {
    runs: runs.sort((a, b) => b.sequence - a.sequence),
    oldestHasTrigger,
  };
}

/** One private execution Session per rule. Runtime owns the clock, the
 * dispatcher and the occurrence threads. There is no renderer timer. */
export class RoutineService {
  constructor(
    private store: PlatformStore,
    private runtime: RoutineRuntime,
  ) {}
  private async inspect(s: Session, access: AccessContext, binding: Binding) {
    return verified(
      await this.runtime.request(path(s, binding.scheduleId), access),
      binding.scheduleId,
      binding.threadId,
    );
  }
  private async item(
    row: RoutineRecord,
    owner: Owner,
  ): Promise<RoutineItem> {
    let status: RoutineItem["status"] = row.pending
      ? "pending"
      : "unavailable";
    let nextAt: string | null = null;
    if (row.binding && !row.pending) {
      try {
        const s = await this.runtime.session(
          row.id,
          row.projectId,
          owner,
          false,
        );
        const current = await this.inspect(s, owner, row.binding);
        status = current.status;
        if (status === "queued") nextAt = current.not_before;
        if (
          !current.interval_seconds &&
          (status === "completed" || status === "dispatched")
        ) {
          const t = await this.thread(s, owner, current);
          status = t.lifecycle === "open" ? "dispatched" : t.lifecycle;
        }
      } catch {
        status = "unavailable";
      }
    }
    return routineItemSchema.parse({
      ...row.spec,
      id: row.id,
      projectId: row.projectId,
      createdAt: row.createdAt,
      inputId: row.inputId,
      revision: row.revision,
      status,
      nextAt,
    });
  }
  private async thread(s: Session, a: AccessContext, r: Schedule) {
    return z
      .object({
        thread_id: z.literal(r.thread_id),
        session_id: z.literal(s.sessionId),
        root_turn_id: z.literal(r.source_turn_id),
        revision: z.number().int(),
        lifecycle: z.enum(["open", "completed", "failed", "cancelled"]),
      })
      .parse(
        await this.runtime.request(
          base(s) +
            "/turns/" +
            encodeURIComponent(r.source_turn_id) +
            "/thread",
          a,
        ),
      );
  }
  private async control(
    s: Session,
    a: AccessContext,
    r: Schedule,
    action: "pause" | "resume" | "cancel" | "reschedule",
    spec?: RoutineSpec,
  ) {
    const raw = await this.runtime.request(path(s, r.id), a, {
      action,
      expected_revision: r.revision,
      ...(spec
        ? { not_before: spec.notBefore, interval_seconds: spec.intervalSeconds }
        : {}),
    });
    const result = verified(raw, r.id, r.thread_id);
    const desired =
      action === "pause"
        ? "paused"
        : action === "resume"
          ? "queued"
          : action === "cancel"
            ? "cancelled"
            : r.status;
    if (
      result.status !== desired ||
      result.revision <= r.revision ||
      (spec &&
        (Date.parse(result.not_before ?? "") !== Date.parse(spec.notBefore) ||
          result.interval_seconds !== spec.intervalSeconds))
    )
      mismatch();
    return result;
  }
  private async close(s: Session, a: AccessContext, current: Schedule) {
    let r = current;
    if (r.status === "queued" || r.status === "paused")
      r = await this.control(s, a, r, "cancel");
    if (r.status !== "cancelled") {
      if (r.interval_seconds !== null) mismatch();
      // The one-off already fired. Never kill an in-flight delivery.
      return;
    }
    const thread = await this.thread(s, a, r);
    if (thread.lifecycle === "open") {
      await this.runtime.request(
        "/api/admin/contexts/" +
          encodeURIComponent(s.contextId) +
          "/threads/" +
          encodeURIComponent(r.thread_id),
        a,
        {
          action: "cancel",
          expected_revision: thread.revision,
          reason: "用户取消了这项日常的后续安排",
        },
      );
      if ((await this.thread(s, a, r)).lifecycle === "open") mismatch();
    }
  }
  private async apply(
    actor: PlatformActor,
    row: RoutineRecord,
    owner: Owner,
  ): Promise<Binding> {
    const pending = row.pending!;
    const request = pending.command;
    const s = await this.runtime.session(row.id, row.projectId, owner, true);
    const launch = async (spec: RoutineSpec) => {
      await this.store.withRoutines(actor, "write", (repo) =>
        repo.admitSchedule(row, s.sessionId, owner.actantId, spec),
      );
      const raw = await this.runtime.request(base(s) + "/schedules", owner, {
        id: pending.scheduleId,
        intent: spec.intent,
        not_before: spec.notBefore,
        interval_seconds: spec.intervalSeconds,
        ...(spec.model ? { model_alias: spec.model } : {}),
        dependency_thread_ids: [],
      });
      const r = verified(raw, pending.scheduleId);
      return { scheduleId: r.id, threadId: r.thread_id };
    };
    if (request.action === "create") return launch(row.spec);
    const binding = row.binding;
    if (!binding) return mismatch();
    if (request.action === "run") {
      return launch({
        ...row.spec,
        notBefore: pending.at,
        intervalSeconds: null,
      });
    }
    const current = await this.inspect(s, owner, binding);
    if (request.action === "cancel") await this.close(s, owner, current);
    else if (request.action === "update") {
      if (
        request.intent === row.spec.intent &&
        request.model === row.spec.model &&
        ["paused", "queued"].includes(current.status)
      ) {
        if (
          Date.parse(current.not_before ?? "") !==
            Date.parse(request.notBefore) ||
          current.interval_seconds !== request.intervalSeconds
        )
          await this.control(s, owner, current, "reschedule", request);
      } else {
        await this.close(s, owner, current);
        return launch(request);
      }
    } else if (request.action === "pause" || request.action === "resume") {
      if (current.status === (request.action === "pause" ? "queued" : "paused"))
        await this.control(s, owner, current, request.action);
      // A one-off may have fired between the control and receipt recovery.
      // Keep its real terminal state instead of rearming it on retry.
      else if (
        current.status !== (request.action === "pause" ? "paused" : "queued") &&
        current.interval_seconds !== null
      )
        mismatch();
    } else mismatch();
    return binding;
  }
  async call(actor: PlatformActor, raw: unknown) {
    const { request, projectId, commandId } = routineCallSchema.parse(raw);
    const lookup = (id: string) =>
      this.store.withRoutines(actor, "read", async (repo, owner) => ({
        row: await repo.get(id),
        owner,
      }));
    if (request.action === "list") {
      const read = () =>
        this.store.withRoutines(actor, "read", async (repo, owner) => ({
          ...(await repo.list(request.after, request.limit)),
          owner,
        }));
      const page = await read();
      const items: RoutineItem[] = [];
      for (let i = 0; i < page.items.length; i += 4)
        items.push(
          ...(await Promise.all(
            page.items.slice(i, i + 4).map((r) => this.item(r, page.owner)),
          )),
        );
      const verifiedPage = await read();
      if (
        verifiedPage.items.length !== items.length ||
        items.some(
          (item, i) =>
            verifiedPage.items[i]?.id !== item.id ||
            verifiedPage.items[i]?.revision !== item.revision,
        )
      )
        throw new DomainError("conflict", "日常安排已更新，请刷新。");
      return { items, next: page.next };
    }
    if (request.action === "feed") {
      const read = () =>
        this.store.withRoutines(actor, "read", async (repo, owner) => ({
          ...(await repo.list(undefined, request.limit)),
          owner,
        }));
      const page = await read();
      const collected: RoutineFeedEntry[] = [];
      for (let i = 0; i < page.items.length; i += 4) {
        const chunk = page.items.slice(i, i + 4);
        const results = await Promise.all(
          chunk.map(async (row) => {
            if (!row.binding || row.pending) return [];
            try {
              const [item, hist] = await Promise.all([
                this.item(row, page.owner),
                this.history(row, page.owner, undefined, {
                  maxPages: FEED_MAX_PAGES_PER_ROUTINE,
                }),
              ]);
              return (hist.runs ?? [])
                .slice(0, FEED_RUNS_PER_ROUTINE)
                .map(
                  (run): RoutineFeedEntry => ({
                    routineId: item.id,
                    routineTitle: item.title,
                    routineStatus: item.status,
                    intervalSeconds: item.intervalSeconds,
                    nextAt: item.nextAt,
                    run,
                  }),
                );
            } catch {
              return [];
            }
          }),
        );
        for (const list of results) collected.push(...list);
      }
      collected.sort((a, b) => {
        const ta = Date.parse(a.run.endedAt ?? a.run.startedAt) || 0;
        const tb = Date.parse(b.run.endedAt ?? b.run.startedAt) || 0;
        if (tb !== ta) return tb - ta;
        return b.run.sequence - a.run.sequence;
      });
      const entries = collected.slice(0, request.limit);
      return {
        entries,
        truncated: Boolean(page.next) || collected.length > request.limit,
      };
    }
    if (request.action === "get" || request.action === "history") {
      const { row, owner } = await lookup(request.id);
      const result =
        request.action === "get"
          ? await this.item(row, owner)
          : await this.history(row, owner, request.before);
      if ((await lookup(row.id)).row.revision !== row.revision)
        throw new DomainError("conflict", "日常安排已更新，请重新查看。");
      return result;
    }
    if (!commandId) throw new DomainError("invalid", "缺少操作标识。");
    if (
      (request.action === "create" || request.action === "update") &&
      request.model
    ) {
      const owner = await this.store.withRoutines(
        actor,
        "read",
        async (_, owner) => owner,
      );
      await this.runtime.checkModel(owner, request.model);
    }
    if (request.action === "pause" || request.action === "resume") {
      // Reject an obsolete control before reserving a durable command. A
      // replay of an older revision is still reconciled by the repository.
      const { row, owner } = await lookup(request.id);
      if (!row.pending && row.revision === request.revision) {
        const current = await this.item(row, owner);
        if (current.status !== "queued" && current.status !== "paused")
          throw new DomainError(
            "conflict",
            "当前安排不能暂停或恢复，请重新查看。",
          );
      }
    }
    const { row, apply, owner } = await this.store.withRoutines(
      actor,
      "write",
      async (repo, owner) => ({
        ...(await repo.prepare(request, commandId, projectId)),
        owner,
      }),
    );
    let saved = row;
    if (apply) {
      const binding = await this.apply(actor, row, owner);
      const s = await this.runtime.session(row.id, row.projectId, owner, false);
      saved = await this.store.withRoutines(actor, "write", (repo) =>
        repo.finish(row, binding, s.sessionId, owner.actantId),
      );
    }
    const item = await this.item(saved, owner);
    if ((await lookup(saved.id)).row.revision !== saved.revision)
      throw new DomainError("conflict", "日常安排已更新，请刷新。");
    return { action: request.action, confirmed: !saved.pending, item };
  }
  private async history(
    row: RoutineRecord,
    owner: Owner,
    before?: number,
    options?: { maxPages?: number },
  ) {
    const s = await this.runtime.session(row.id, row.projectId, owner, false);
    const maxPages = Math.max(
      1,
      Math.min(HISTORY_MAX_PAGES, options?.maxPages ?? HISTORY_MAX_PAGES),
    );
    const byKey = new Map<string, TraceEvent>();
    let cursor = before;
    let nextCursor: number | null = null;
    let truncated = false;
    let runs: RoutineRun[] = [];

    for (let pageIdx = 0; pageIdx < maxPages; pageIdx++) {
      const query = new URLSearchParams({
        limit: String(HISTORY_EVENT_PAGE_LIMIT),
      });
      if (cursor) query.set("before_sequence", String(cursor));
      const page = tracePage.parse(
        await this.runtime.request(base(s) + "/events?" + query, owner),
      );
      for (const e of page.events) byKey.set(e.id, e);
      nextCursor = page.next_before_sequence ?? null;
      const assembled = assembleRoutineRuns([...byKey.values()]);
      runs = assembled.runs;

      if (nextCursor == null || nextCursor === cursor) {
        nextCursor = null;
        break;
      }
      if (
        runs.length > 0 &&
        (page.events.length < HISTORY_EVENT_PAGE_LIMIT ||
          assembled.oldestHasTrigger)
      ) {
        break;
      }
      if (pageIdx === maxPages - 1) {
        truncated = true;
        break;
      }
      cursor = nextCursor;
    }

    const collected = [...byKey.values()].sort((a, b) => a.sequence - b.sequence);
    // Only the public delivery is a result. Assistant calls and thread
    // results can precede it on other pages, or be folded into one reply.
    // Deduplicating their text would also lose distinct, identical runs.
    const visible = collected.filter(
      (e) =>
        PUBLIC_STEP_TOPICS.has(e.topic) &&
        e.payload.model_output_visibility !== "internal",
    );
    const delivered = new Map(visible.map((e) => [e.id, e]));
    const steps = projectTaskRunTraceEvents(visible)
      .steps.map((step): TaskRunTraceStep => {
        if (step.kind === "trigger") return { ...step, label: "开始运行" };
        if (step.kind === "silent_end")
          return { ...step, title: "运行结束", text: "本次没有生成回复。" };
        if (step.kind === "result") {
          const text = delivered.get(step.id)?.payload.text;
          return {
            ...step,
            title: "运行结果",
            text: typeof text === "string" ? text : step.text,
          };
        }
        return step;
      })
      .reverse();
    return {
      steps,
      runs,
      next: nextCursor,
      ...(truncated ? { truncated: true } : {}),
    };
  }
}
