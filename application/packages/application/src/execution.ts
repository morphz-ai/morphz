import { boundedSourcePage } from "./bounded-source-page.js";
import { createHash } from "node:crypto";
import { z } from "zod";
import { DomainError } from "../../../packages/core/src/model.js";
import {
  approvalSchema,
  humanApprovalRows,
  jobSchema,
  executionControlSchema,
  isBatchableFileApproval,
  isExecutionThreadControl,
  reusableApprovalScopes,
  computerApproval,
  type ExecutionApprovalStatus,
  type ExecutionScope,
  type ExecutionReadScope,
  type ExecutionSnapshot,
} from "../../../packages/core/src/execution.js";
import { jobsWithRuntimeAnnotations } from "./response-annotations.js";
import {
  readExecutionRecords,
  type RuntimeExecutionRecords,
} from "./execution-thread-tree.js";
import { executionThreadsWithWait } from "./execution-wait-projection.js";

export type RuntimeRequest = (
  path: string,
  method?: string,
  body?: unknown,
) => Promise<unknown>;
type Binding = {
  sessionId: string;
  contextId: string;
  legacySessionIds?: string[];
  rootId?: string;
  threadId?: string;
  rootsBySession?: Record<string, string[]>;
  additionalRoot?: (rootId: string, threadId: string) => Promise<boolean>;
  threadIds?: () => Promise<string[]>;
  records?: RuntimeExecutionRecords;
  recordsMetadataOnly?: boolean;
  principalId?: string;
} | null;
const sessionIds = (binding: NonNullable<Binding>) => [
  ...new Set([binding.sessionId, ...(binding.legacySessionIds ?? [])]),
];
// The Job API supplies physical facts. Display annotations are only accepted
// from the separately verified exact-Thread Runtime projection below.
const runtimeJobSchema = jobSchema.omit({ annotation: true });
export const approvalFingerprint = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** The admin point read also serves automatic reviewers. A matching, active
 * automatic review has no human decision; never surface it as a read error. */
export function exactHumanApproval(raw: unknown, approvalId: string) {
  const automatic = z.object({
    status: z.literal("pending_auto"),
    request: z.object({ approval_id: z.literal(approvalId) }),
  });
  if (automatic.safeParse(raw).success) return null;
  const parsed = approvalSchema.safeParse(raw);
  if (!parsed.success || parsed.data.request.approval_id !== approvalId)
    throw new DomainError("conflict", "审批已结束或内容已变化，请重新查看。");
  return parsed.data;
}
/** Uses only scoped Runtime reads and control APIs, never its database. */
export class ExecutionControls {
  constructor(
    private request: RuntimeRequest,
    private binding: (scope: ExecutionReadScope) => Binding,
  ) {}
  private async approvals(binding: NonNullable<Binding>, cursor?: string) {
    const query = new URLSearchParams({
      context_id: binding.contextId,
      session_id: binding.sessionId,
      limit: "50",
      human_only: "true",
    });
    if (cursor) query.set("cursor", cursor);
    if (binding.threadId && !binding.additionalRoot)
      query.set("thread_id", binding.threadId);
    const roots = binding.additionalRoot
      ? undefined
      : binding.rootId
        ? [binding.rootId]
        : binding.rootsBySession?.[binding.sessionId];
    if (roots?.length) {
      if (roots.length > 32)
        throw new Error("Approval scope requires a source page");
      query.set("root_ids", JSON.stringify(roots));
    }
    const data = z
      .object({
        approvals: humanApprovalRows(50),
        has_more: z.boolean().optional(),
        next_cursor: z.string().nullish(),
      })
      .parse(await this.request(`/api/admin/approvals?${query}`));
    const candidates = data.approvals
      .filter(
        (a) =>
          sessionIds(binding).includes(a.request.session_id) &&
          a.request.context_id === binding.contextId,
      )
      .filter(
        (a) =>
          !binding.rootsBySession?.[a.request.session_id] ||
          (!!a.request.root_turn_id &&
            binding.rootsBySession[a.request.session_id]!.includes(
              a.request.root_turn_id,
            )),
      );
    const matches: boolean[] = [];
    for (let offset = 0; offset < candidates.length; offset += 4)
      matches.push(
        ...(await Promise.all(
          candidates.slice(offset, offset + 4).map(async (a) => {
            const original =
              (!binding.rootId || a.request.root_turn_id === binding.rootId) &&
              (!binding.threadId || a.request.thread_id === binding.threadId);
            return (
              original ||
              (!!binding.additionalRoot &&
                !!a.request.root_turn_id &&
                !!a.request.thread_id &&
                (await binding.additionalRoot(
                  a.request.root_turn_id,
                  a.request.thread_id,
                )))
            );
          }),
        )),
      );
    return {
      records: candidates
        .filter((_, i) => matches[i])
        .map((a) => ({ ...a, fingerprint: approvalFingerprint(a) })),
      has_more: data.has_more ?? false,
      next_cursor: data.next_cursor ?? null,
    };
  }
  /** The task list needs a scoped count, not every execution job and result.
   * Reuse the same exact Session/Context/root/Thread checks as the inspector. */
  async pendingApprovalCount(scope: ExecutionScope) {
    const binding = this.binding(scope);
    if (!binding) return 0;
    if (binding.legacySessionIds?.length) return undefined;
    const roots = binding.additionalRoot
      ? undefined
      : binding.rootId
        ? [binding.rootId]
        : binding.rootsBySession?.[binding.sessionId];
    if (roots && roots.length > 32) return undefined;
    const page = await this.approvals(binding);
    return page.has_more ? undefined : page.records.length;
  }
  private async job(binding: NonNullable<Binding>, jobId: string) {
    const job = runtimeJobSchema.parse(
      await this.request(`/api/execution-jobs/${encodeURIComponent(jobId)}`),
    );
    if (
      job.context_id !== binding.contextId ||
      !sessionIds(binding).includes(job.session_id)
    )
      throw new DomainError("forbidden", "执行不属于当前工作对话。");
    if (!(await this.belongsToRoot(binding, job)))
      throw new DomainError("forbidden", "执行不属于选中的工作。");
    return job;
  }
  private async belongsToRoot(
    binding: NonNullable<Binding>,
    job: z.infer<typeof jobSchema>,
  ) {
    if (
      binding.threadId &&
      binding.threadId !== job.thread_id &&
      !binding.additionalRoot
    )
      return false;
    const roots = binding.rootsBySession?.[job.session_id];
    if (!binding.rootId && !roots) return true;
    // Exact immutable provenance only. Never download full Thread history to
    // authorize a single result/control operation.
    const data = z
      .object({
        snapshot: z.object({
          thread: z.object({
            id: z.literal(job.thread_id),
            session_id: z.literal(job.session_id),
            context_id: z.literal(binding.contextId),
            root_turn_id: z.string(),
          }),
        }),
      })
      .parse(
        await this.request(
          `/api/sessions/${encodeURIComponent(job.session_id)}/threads/${encodeURIComponent(job.thread_id)}?metadata_only=true`,
        ),
      );
    const rootId = data.snapshot.thread.root_turn_id;
    return (
      ((!binding.threadId || binding.threadId === job.thread_id) &&
        (binding.rootId
          ? rootId === binding.rootId
          : !roots || roots.includes(rootId))) ||
      !!(
        binding.additionalRoot &&
        (await binding.additionalRoot(rootId, job.thread_id))
      )
    );
  }
  async snapshot(
    scope: ExecutionReadScope,
    includeApprovals = true,
    page?: {
      sessionId: string;
      roots?: readonly string[];
      cursor?: string;
      approvalOnly?: boolean;
    },
  ): Promise<ExecutionSnapshot> {
    const binding = this.binding(scope);
    if (!binding) return { jobs: [], approvals: [], limit: 100 };
    const requestedIds = binding.threadIds
      ? [...new Set(await binding.threadIds())]
      : undefined;
    if (requestedIds?.length === 0) {
      if (!includeApprovals) return { jobs: [], approvals: [], limit: 100 };
      const paged = await boundedSourcePage({
        owner: [
          binding.contextId,
          binding.sessionId,
          binding.threadId,
          binding.rootId,
          requestedIds,
          binding.rootsBySession,
        ],
        sources: sessionIds(binding).map((sessionId) => ({
          key: sessionId,
          sessionId,
          contextId: binding.contextId,
          roots: binding.additionalRoot
            ? []
            : binding.rootId
              ? [binding.rootId]
              : (binding.rootsBySession?.[sessionId] ?? []),
        })),
        cursor: scope.approvalCursor,
        parse: (value) =>
          value as {
            approvalPage: Awaited<ReturnType<ExecutionControls["approvals"]>>;
            has_more: boolean;
            next_cursor?: string | null;
          },
        read: async (source, roots, cursor) => {
          const ap = await this.approvals(
            {
              ...binding,
              sessionId: source.sessionId,
              legacySessionIds: [],
              ...(!binding.additionalRoot && roots.length
                ? { rootsBySession: { [source.sessionId]: [...roots] } }
                : {}),
            },
            cursor ?? undefined,
          );
          return {
            approvalPage: ap,
            has_more: ap.has_more,
            next_cursor: ap.next_cursor,
          };
        },
      });
      return {
        jobs: [],
        approvals: paged.page?.approvalPage.records ?? [],
        ...(paged.next_cursor ? { nextApprovalCursor: paged.next_cursor } : {}),
        limit: 100,
      };
    }
    let nextJobCursor: string | null = null;
    let nextApprovalCursor: string | null = null;
    const approvalOnly = !!scope.approvalCursor || !!page?.approvalOnly;
    let approvalPage:
      Awaited<ReturnType<ExecutionControls["approvals"]>> | undefined;
    let approvalContinuationFor:
      | ((page: {
          has_more: boolean;
          next_cursor?: string | null;
        }) => string | null)
      | undefined;
    let physicalSession = binding.sessionId;
    let selectedRoots: readonly string[] | undefined;
    let pages: RuntimeExecutionRecords[];
    const read = (
      sessionId: string,
      roots?: readonly string[],
      cursor?: string,
    ) =>
      readExecutionRecords(this.request, {
        sessionId,
        contextId: binding.contextId,
        cursor,
        ...(requestedIds
          ? { threadIds: requestedIds }
          : binding.threadId
            ? { threadId: binding.threadId }
            : {}),
        ...(!binding.additionalRoot
          ? {
              rootIds: roots
                ? [...roots]
                : binding.rootId
                  ? [binding.rootId]
                  : binding.rootsBySession?.[sessionId],
            }
          : {}),
      });
    if (approvalOnly && page) {
      physicalSession = page.sessionId;
      pages = [];
      approvalPage = await this.approvals(
        {
          ...binding,
          sessionId: physicalSession,
          legacySessionIds: [],
          ...(!binding.additionalRoot && page.roots?.length
            ? { rootsBySession: { [physicalSession]: [...page.roots] } }
            : {}),
        },
        page.cursor,
      );
      nextApprovalCursor = approvalPage.next_cursor;
    } else if (
      binding.records &&
      sessionIds(binding).length === 1 &&
      !binding.recordsMetadataOnly &&
      !page &&
      !scope.jobCursor
    ) {
      pages = [binding.records];
      nextJobCursor = binding.records.next_job_cursor ?? null;
    } else if (page) {
      physicalSession = page.sessionId;
      pages = [await read(page.sessionId, page.roots, page.cursor)];
      nextJobCursor = pages[0]!.next_job_cursor ?? null;
    } else {
      const result = await boundedSourcePage({
        owner: [
          binding.contextId,
          binding.sessionId,
          binding.threadId,
          binding.rootId,
          requestedIds,
          binding.rootsBySession,
        ],
        sources: sessionIds(binding).map((sessionId) => ({
          key: sessionId,
          sessionId,
          contextId: binding.contextId,
          roots: binding.additionalRoot
            ? []
            : binding.rootId
              ? [binding.rootId]
              : (binding.rootsBySession?.[sessionId] ?? []),
        })),
        cursor: approvalOnly ? scope.approvalCursor : scope.jobCursor,
        parse: (value) =>
          value as {
            records?: RuntimeExecutionRecords;
            approvalPage?: Awaited<ReturnType<ExecutionControls["approvals"]>>;
            has_more: boolean;
            next_cursor?: string | null;
          },
        read: async (source, roots, cursor) => {
          physicalSession = source.sessionId;
          if (approvalOnly) {
            const approvalPage = await this.approvals(
              {
                ...binding,
                sessionId: source.sessionId,
                legacySessionIds: [],
                ...(!binding.additionalRoot && roots.length
                  ? { rootsBySession: { [source.sessionId]: [...roots] } }
                  : {}),
              },
              cursor ?? undefined,
            );
            return {
              approvalPage,
              has_more: approvalPage.has_more,
              next_cursor: approvalPage.next_cursor,
            };
          }
          const records = await read(
            source.sessionId,
            roots.length ? roots : undefined,
            cursor ?? undefined,
          );
          selectedRoots = roots.length ? roots : undefined;
          return {
            records,
            has_more: records.has_more_jobs,
            next_cursor: records.next_job_cursor,
          };
        },
      });
      pages = result.page?.records ? [result.page.records] : [];
      if (approvalOnly) {
        approvalPage = result.page?.approvalPage;
        nextApprovalCursor = result.next_cursor;
      } else {
        nextJobCursor = result.next_cursor;
        approvalContinuationFor = result.continuationFor;
      }
    }
    if (includeApprovals && !approvalPage && !scope.jobCursor) {
      const explicitRoots = page?.roots?.length
        ? [...page.roots]
        : selectedRoots?.length
          ? [...selectedRoots]
          : undefined;
      const rawRoots = binding.additionalRoot
        ? undefined
        : binding.rootId
          ? [binding.rootId]
          : explicitRoots ?? binding.rootsBySession?.[physicalSession];
      if (!page && !approvalContinuationFor && rawRoots && rawRoots.length > 32) {
        const coordinate = await boundedSourcePage({
          owner: [
            binding.contextId,
            binding.sessionId,
            binding.threadId,
            binding.rootId,
            requestedIds,
            binding.rootsBySession,
          ],
          sources: sessionIds(binding).map((sessionId) => ({
            key: sessionId,
            sessionId,
            contextId: binding.contextId,
            roots: binding.rootId
              ? [binding.rootId]
              : (binding.rootsBySession?.[sessionId] ?? []),
          })),
          parse: (value) =>
            value as {
              approvalPage: Awaited<ReturnType<ExecutionControls["approvals"]>>;
              has_more: boolean;
              next_cursor?: string | null;
            },
          read: async (source, roots, cursor) => {
            const ap = await this.approvals(
              {
                ...binding,
                sessionId: source.sessionId,
                legacySessionIds: [],
                ...(!binding.additionalRoot && roots.length
                  ? { rootsBySession: { [source.sessionId]: [...roots] } }
                  : {}),
              },
              cursor ?? undefined,
            );
            return {
              approvalPage: ap,
              has_more: ap.has_more,
              next_cursor: ap.next_cursor,
            };
          },
        });
        approvalPage = coordinate.page?.approvalPage;
        nextApprovalCursor = coordinate.next_cursor;
      } else {
        approvalPage = await this.approvals({
          ...binding,
          sessionId: physicalSession,
          legacySessionIds: [],
          ...(!binding.additionalRoot && explicitRoots
            ? { rootsBySession: { [physicalSession]: explicitRoots } }
            : {}),
        });
        if (!page && !approvalContinuationFor && approvalPage.has_more) {
          const coordinate = await boundedSourcePage({
            owner: [
              binding.contextId,
              binding.sessionId,
              binding.threadId,
              binding.rootId,
              requestedIds,
              binding.rootsBySession,
            ],
            sources: [
              {
                key: binding.sessionId,
                sessionId: binding.sessionId,
                contextId: binding.contextId,
                roots: binding.rootId
                  ? [binding.rootId]
                  : (binding.rootsBySession?.[binding.sessionId] ?? []),
              },
            ],
            parse: (value) =>
              value as typeof approvalPage & { has_more: boolean },
            read: async () => approvalPage!,
          });
          nextApprovalCursor = coordinate.next_cursor;
        } else
          nextApprovalCursor =
            approvalContinuationFor?.(approvalPage) ?? approvalPage.next_cursor;
      }
    }
    const approvals = approvalPage?.records ?? [];
    const jobs = pages
      .flatMap((page) => page.jobs)
      .sort(
        (a, b) =>
          b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id),
      )
      .slice(0, 100);
    const returned = [];
    for (const page of pages)
      for (const thread of page.threads) {
        const group = jobs.filter(
          (job) =>
            job.session_id === page.session_id && job.thread_id === thread.id,
        );
        const original =
          (!binding.threadId || binding.threadId === thread.id) &&
          (binding.rootId
            ? thread.root_turn_id === binding.rootId
            : !binding.rootsBySession?.[page.session_id] ||
              binding.rootsBySession[page.session_id]!.includes(
                thread.root_turn_id,
              ));
        if (
          !original &&
          !(
            binding.additionalRoot &&
            (await binding.additionalRoot(thread.root_turn_id, thread.id))
          )
        )
          continue;
        returned.push(
          ...jobsWithRuntimeAnnotations(group, thread.response_annotations, {
            sessionId: page.session_id,
            contextId: binding.contextId,
            threadId: thread.id,
            generation: thread.generation,
          }),
        );
      }
    return {
      jobs: returned.sort(
        (a, b) =>
          b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id),
      ),
      approvals,
      limit: 100,
      nextJobCursor,
      ...(nextApprovalCursor ? { nextApprovalCursor } : {}),
      ...(pages[0]
        ? {
            threads: await executionThreadsWithWait(this.request, pages[0]),
            threadsTruncated: pages[0].threads_truncated,
          }
        : {}),
    };
  }
  async requestDetail(scope: ExecutionReadScope, jobId: string) {
    const binding = this.binding(scope);
    if (!binding) throw new DomainError("not_found", "工作对话不存在。");
    const job = await this.job(binding, jobId);
    if (job.request_loaded === false || job.request === undefined)
      throw new DomainError("invalid", "工具参数尚未读取。");
    return { ...job, request_loaded: true };
  }
  async verifyApproval(
    scope: ExecutionReadScope,
    approvalId: string,
    exact: z.infer<typeof approvalSchema>,
  ) {
    const binding = this.binding(scope);
    if (!binding) throw new DomainError("not_found", "工作对话不存在。");
    const request = exact.request;
    const roots = binding.rootsBySession?.[request.session_id];
    const original =
      (!binding.rootId || request.root_turn_id === binding.rootId) &&
      (!binding.threadId || request.thread_id === binding.threadId);
    const derived =
      !original &&
      !!binding.additionalRoot &&
      !!request.root_turn_id &&
      !!request.thread_id &&
      (await binding.additionalRoot(request.root_turn_id, request.thread_id));
    if (
      request.approval_id !== approvalId ||
      request.context_id !== binding.contextId ||
      !sessionIds(binding).includes(request.session_id) ||
      (roots &&
        (!request.root_turn_id || !roots.includes(request.root_turn_id))) ||
      (!original && !derived)
    )
      throw new DomainError("forbidden", "审批不属于选中的执行。");
    if (binding.threadId && request.thread_id !== binding.threadId)
      throw new DomainError("forbidden", "审批目标与选中的执行不一致。");
    return { ...exact, fingerprint: approvalFingerprint(exact) };
  }
  async approval(
    scope: ExecutionReadScope,
    approvalId: string,
  ): Promise<ExecutionApprovalStatus> {
    const binding = this.binding(scope);
    if (!binding) throw new DomainError("not_found", "工作对话不存在。");
    let raw: unknown;
    try {
      raw = await this.request(
        `/api/admin/approvals/${encodeURIComponent(approvalId)}`,
      );
    } catch (error) {
      const isNotFound =
        (error instanceof DomainError && error.code === "not_found") ||
        (typeof error === "object" &&
          error !== null &&
          "status" in error &&
          (error as { status?: unknown }).status === 404);
      if (isNotFound) return { status: "resolved", approval: null };
      throw error;
    }
    const exact = exactHumanApproval(raw, approvalId);
    if (!exact) return { status: "resolved", approval: null };
    const approval = await this.verifyApproval(scope, approvalId, exact);
    return { status: "pending", approval };
  }
  async result(scope: ExecutionReadScope, jobId: string) {
    const binding = this.binding(scope);
    if (!binding) throw new DomainError("not_found", "工作对话不存在。");
    const job = await this.job(binding, jobId);
    const data = z
      .object({
        job_id: z.literal(jobId),
        event: z
          .object({
            id: z.string(),
            payload: z.object({
              session_id: z.literal(job.session_id),
              context_id: z.literal(binding.contextId),
              text: z.string().optional(),
            }),
          })
          .nullable(),
      })
      .parse(
        await this.request(
          `/api/execution-jobs/${encodeURIComponent(jobId)}/result`,
        ),
      );
    if (data.event && data.event.id !== job.result_event_id)
      throw new DomainError("conflict", "执行结果已变化，请刷新后查看。");
    const text = data.event?.payload.text ?? "";
    return {
      text: text.slice(0, 64000),
      truncated: text.length > 64000,
      available: !!data.event,
    };
  }
  async control(raw: unknown) {
    const { scope, action } = executionControlSchema.parse(raw);
    if (action.type === "cancel-delegation")
      throw new DomainError(
        "forbidden",
        "子智能体须通过已核验的原始委派控制。",
      );
    const binding = this.binding(scope);
    if (!binding) throw new DomainError("not_found", "工作对话不存在。");
    if (isExecutionThreadControl(action)) {
      if (scope.threadId !== action.threadId)
        throw new DomainError("forbidden", "控制目标与查看的执行不一致。");
      const path = `/api/admin/contexts/${encodeURIComponent(binding.contextId)}/threads/${encodeURIComponent(action.threadId)}`;
      const thread =
        action.type !== "cancel-thread"
          ? (
              await readExecutionRecords(this.request, {
                sessionId: binding.sessionId,
                contextId: binding.contextId,
                threadId: action.threadId,
                metadataOnly: true,
              })
            ).threads[0]!
          : z
              .object({
                snapshot: z.object({
                  thread: z.object({
                    id: z.literal(action.threadId),
                    session_id: z.string(),
                    context_id: z.literal(binding.contextId),
                    root_turn_id: z.string(),
                    revision: z.number(),
                    lifecycle: z.string().optional(),
                    control_state: z.string().optional(),
                    generation: z.number().int().nonnegative().optional(),
                  }),
                }),
              })
              .parse(
                await this.request(
                  `/api/sessions/${encodeURIComponent(binding.sessionId)}/threads/${encodeURIComponent(action.threadId)}`,
                ),
              ).snapshot.thread;
      if (
        !sessionIds(binding).includes(thread.session_id) ||
        thread.root_turn_id !== binding.rootId
      )
        throw new DomainError("forbidden", "执行不属于选中的工作。");
      if (thread.revision !== action.revision)
        throw new DomainError("conflict", "执行状态已变化，请刷新后重新决定。");
      if (
        action.type !== "cancel-thread" &&
        (thread.lifecycle !== "open" ||
          !["active", "paused"].includes(thread.control_state ?? ""))
      )
        throw new DomainError(
          "conflict",
          "执行已结束或控制状态不可用，请重新查看。",
        );
      if (action.type === "supersede-thread" && thread.generation === undefined)
        throw new DomainError("conflict", "执行代次不可用，未提交修改。");
      const operation = {
        "cancel-thread": "cancel",
        "pause-thread": "pause",
        "resume-thread": "resume",
        "supersede-thread": "supersede",
      }[action.type];
      const result = z
        .object({
          updated: z.literal(true),
          thread: z.object({
            id: z.literal(action.threadId),
            lifecycle: z.string(),
            control_state: z.string().optional(),
            generation: z.number().int().nonnegative().optional(),
            revision: z.number().int().positive().optional(),
            session_id: z.string().optional(),
            context_id: z.string().optional(),
            root_turn_id: z.string().optional(),
          }),
        })
        .parse(
          await this.request(
            action.type === "supersede-thread" ? `${path}/supersede` : path,
            "POST",
            {
              ...(action.type === "supersede-thread"
                ? { intent: action.intent }
                : { action: operation }),
              expected_revision: action.revision,
              reason: {
                cancel: "用户在 Morphz 停止此执行分支",
                pause: "用户在 Morphz 暂停此执行分支",
                resume: "用户在 Morphz 恢复此执行分支",
                supersede: "用户在 Morphz 纠正并继续此执行分支",
              }[operation],
            },
          ),
        );
      if (action.type === "cancel-thread")
        return { accepted: true, status: result.thread.lifecycle };
      const expectedState =
        action.type === "pause-thread" ? "paused" : "active";
      if (
        result.thread.lifecycle !== "open" ||
        !(result.thread.revision! > thread.revision) ||
        result.thread.session_id !== thread.session_id ||
        result.thread.context_id !== binding.contextId ||
        result.thread.root_turn_id !== thread.root_turn_id ||
        result.thread.control_state !== expectedState ||
        (action.type === "supersede-thread" &&
          result.thread.generation !== thread.generation! + 1)
      )
        throw new DomainError(
          "conflict",
          "Runtime 控制回执不匹配，请核对最新状态。",
        );
      return { accepted: true, status: result.thread.control_state };
    }
    if (action.type === "cancel-job") {
      const job = await this.job(binding, action.jobId);
      // Descendant aggregation is read-only. A mutation must explicitly select
      // that exact Thread and pass its fresh input/parent provenance again.
      if (binding.threadId && job.thread_id !== binding.threadId)
        throw new DomainError("forbidden", "停止目标与选中的执行不一致。");
      if (job.revision !== action.revision)
        throw new DomainError("conflict", "执行状态已变化，请刷新后重新决定。");
      const updated = jobSchema.parse(
        await this.request(
          `/api/execution-jobs/${encodeURIComponent(job.id)}/cancel`,
          "POST",
          {
            expected_revision: action.revision,
            reason: "用户在 Morphz 请求停止本项执行",
          },
        ),
      );
      return {
        accepted: true,
        status: updated.status,
        cancelRequested: !!updated.cancel_requested_at,
      };
    }
    if ("items" in action) {
      const verifiedItems: Array<{
        approvalId: string;
        fingerprint: string;
        sessionId: string;
      }> = [];
      let expectedSessionId: string | null = null;
      for (const item of action.items) {
        const loaded = exactHumanApproval(
          await this.request(
            `/api/admin/approvals/${encodeURIComponent(item.approvalId)}`,
          ),
          item.approvalId,
        );
        if (!loaded) {
          throw new DomainError(
            "conflict",
            "部分审批已结束或内容已变化，请刷新后重新核对。",
          );
        }
        const verified = await this.verifyApproval(
          scope,
          item.approvalId,
          loaded,
        );
        if (!verified || verified.fingerprint !== item.fingerprint) {
          throw new DomainError(
            "conflict",
            "部分审批已结束或内容已变化，请刷新后重新核对。",
          );
        }
        if (!isBatchableFileApproval(verified)) {
          throw new DomainError(
            "forbidden",
            "仅支持对文件读写类审批进行批量一次性处理。",
          );
        }
        if (expectedSessionId === null) {
          expectedSessionId = verified.request.session_id;
        } else if (verified.request.session_id !== expectedSessionId) {
          throw new DomainError(
            "forbidden",
            "批量审批只能包含同一对话会话的请求。",
          );
        }
        verifiedItems.push({
          approvalId: item.approvalId,
          fingerprint: item.fingerprint,
          sessionId: verified.request.session_id,
        });
      }
      const decision =
        action.type === "batch-allow-once" ? "allow_once" : "deny";
      const rationale = "用户通过 Morphz 批量明确决定此次文件操作";
      const results: Array<{
        approvalId: string;
        accepted: boolean;
        error?: string;
      }> = [];
      let decidedCount = 0;
      let failedCount = 0;
      for (const item of verifiedItems) {
        try {
          z.object({ accepted: z.literal(true) })
            .passthrough()
            .parse(
              await this.request(
                `/api/admin/approvals/${encodeURIComponent(item.approvalId)}`,
                "POST",
                { decision, rationale },
              ),
            );
          decidedCount += 1;
          results.push({ approvalId: item.approvalId, accepted: true });
        } catch (error) {
          failedCount += 1;
          results.push({
            approvalId: item.approvalId,
            accepted: false,
            error: error instanceof Error ? error.message : "提交失败",
          });
        }
      }
      return {
        accepted: failedCount === 0,
        decidedCount,
        failedCount,
        results,
      };
    }
    const loaded = exactHumanApproval(
      await this.request(
        `/api/admin/approvals/${encodeURIComponent(action.approvalId)}`,
      ),
      action.approvalId,
    );
    if (!loaded)
      throw new DomainError("conflict", "审批已结束或内容已变化，请重新查看。");
    const approval = await this.verifyApproval(scope, action.approvalId, loaded);
    if (!approval || approval.fingerprint !== action.fingerprint)
      throw new DomainError("conflict", "审批已结束或内容已变化，请重新查看。");
    const desired = (
      {
        "allow-thread": "thread",
        "allow-objective": "objective",
        "allow-session": "session",
        "allow-principal": "principal",
        "allow-once": null,
        deny: null,
      } as const
    )[action.type];
    if (desired) {
      const offer = approval.request.lease_offer;
      if (!binding.principalId || offer?.principal_id !== binding.principalId)
        throw new DomainError(
          "forbidden",
          "持续授权只能由原始请求的用户确认。",
        );
      // Re-read one bounded exact-Thread page for causal Job evidence. Never
      // mistake the model attempt ID or a nearby goal for the approved Job.
      const records =
        action.type === "allow-objective" &&
        offer.scope !== "objective" &&
        !offer.objective_id
          ? await readExecutionRecords(this.request, {
              sessionId: approval.request.session_id,
              contextId: binding.contextId,
              threadId: approval.request.thread_id,
            })
          : undefined;
      if (!reusableApprovalScopes(approval, records?.jobs).includes(desired))
        throw new DomainError("conflict", "持续授权范围不可用，请重新查看。");
      if (
        (action.type === "allow-thread" ||
          (action.type === "allow-principal" &&
            action.appInteraction !== undefined)) &&
        action.appInteraction !==
          (computerApproval(approval) === "app_interaction")
      )
        throw new DomainError(
          "conflict",
          "电脑操作授权范围不一致，请重新查看。",
        );
    }
    const receipt = z
      .object({ accepted: z.literal(true) })
      .passthrough()
      .parse(
        await this.request(
          `/api/admin/approvals/${encodeURIComponent(action.approvalId)}`,
          "POST",
          {
            decision: {
              "allow-once": "allow_once",
              deny: "deny",
              "allow-thread": "allow_thread",
              "allow-objective": "allow_objective",
              "allow-session": "allow_session",
              "allow-principal": "allow_principal",
            }[action.type],
            ...((action.type === "allow-thread" ||
              action.type === "allow-principal") &&
            action.appInteraction
              ? { app_interaction: true }
              : {}),
            rationale: "用户通过 Morphz 明确决定此次操作",
          },
        ),
      );
    if (
      desired &&
      !z
        .object({
          approval_id: z.literal(action.approvalId),
          scope: z.literal(desired),
        })
        .safeParse(receipt).success
    )
      throw new DomainError(
        "conflict",
        "持续授权回执未确认，请核对状态，不要重复批准。",
      );
    return receipt;
  }
}
