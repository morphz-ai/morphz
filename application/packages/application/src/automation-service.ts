import { z } from "zod";
import { DomainError, type AccessContext } from "../../core/src/model.js";
import {
  automationCallSchema,
  automationItemSchema,
  type AutomationItem,
  type AutomationSpec,
} from "../../core/src/automation.js";
import {
  projectTaskRunTraceEvents,
  type TaskRunTraceStep,
} from "../../core/src/task-run-trace.js";
import type { PlatformActor, PlatformStore } from "../../platform/src/store.js";
import type { AutomationRecord } from "../../platform/src/automation-store.js";

type Session = { sessionId: string; contextId: string };
type Owner = AccessContext & { tenantId: string };
export type AutomationRuntime = {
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
type Binding = NonNullable<AutomationRecord["binding"]>;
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
const traceEvent = z.object({
  id: z.string(),
  sequence: z.number(),
  timestamp: z.string(),
  topic: z.string(),
  actor: z.string().optional(),
  payload: z.record(z.string(), z.unknown()),
});
const tracePage = z.object({
  events: z.array(traceEvent).max(32),
  next_before_sequence: z.number().nullish(),
});

/** One private execution Session per rule. Runtime owns the clock, the
 * dispatcher and the occurrence threads. There is no renderer timer. */
export class AutomationService {
  constructor(
    private store: PlatformStore,
    private runtime: AutomationRuntime,
  ) {}
  private async inspect(s: Session, access: AccessContext, binding: Binding) {
    return verified(
      await this.runtime.request(path(s, binding.scheduleId), access),
      binding.scheduleId,
      binding.threadId,
    );
  }
  private async item(
    row: AutomationRecord,
    owner: Owner,
  ): Promise<AutomationItem> {
    let status: AutomationItem["status"] = row.pending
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
    return automationItemSchema.parse({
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
    spec?: AutomationSpec,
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
  private async apply(row: AutomationRecord, owner: Owner): Promise<Binding> {
    const pending = row.pending!;
    const request = pending.command;
    const s = await this.runtime.session(row.id, row.projectId, owner, true);
    const launch = async (spec: AutomationSpec) => {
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
    const { request, projectId, commandId } = automationCallSchema.parse(raw);
    const lookup = (id: string) =>
      this.store.withAutomations(actor, "read", async (repo, owner) => ({
        row: await repo.get(id),
        owner,
      }));
    if (request.action === "list") {
      const read = () =>
        this.store.withAutomations(actor, "read", async (repo, owner) => ({
          ...(await repo.list(request.after, request.limit)),
          owner,
        }));
      const page = await read();
      const items: AutomationItem[] = [];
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
      const owner = await this.store.withAutomations(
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
    const { row, apply, owner } = await this.store.withAutomations(
      actor,
      "write",
      async (repo, owner) => ({
        ...(await repo.prepare(request, commandId, projectId)),
        owner,
      }),
    );
    let saved = row;
    if (apply) {
      const binding = await this.apply(row, owner);
      const s = await this.runtime.session(row.id, row.projectId, owner, false);
      saved = await this.store.withAutomations(actor, "write", (repo) =>
        repo.finish(row, binding, s.sessionId, owner.actantId),
      );
    }
    const item = await this.item(saved, owner);
    if ((await lookup(saved.id)).row.revision !== saved.revision)
      throw new DomainError("conflict", "日常安排已更新，请刷新。");
    return { action: request.action, confirmed: !saved.pending, item };
  }
  private async history(row: AutomationRecord, owner: Owner, before?: number) {
    const s = await this.runtime.session(row.id, row.projectId, owner, false);
    const query = new URLSearchParams({ limit: "32" });
    if (before) query.set("before_sequence", String(before));
    const page = tracePage.parse(
      await this.runtime.request(base(s) + "/events?" + query, owner),
    );
    // Only the public delivery is a result. Assistant calls and thread
    // results can precede it on other pages, or be folded into one reply.
    // Deduplicating their text would also lose distinct, identical runs.
    const visible = page.events.filter(
      (e) =>
        [
          "chat/schedule_due",
          "chat/reply",
          "chat/runtime_error",
          "runtime/response_protocol_fused",
          "chat/no_reply",
        ].includes(e.topic) && e.payload.model_output_visibility !== "internal",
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
    return { steps, next: page.next_before_sequence ?? null };
  }
}
