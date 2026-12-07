import type {
  ApprovalRecord,
  ScheduleRecord,
  SchedulerDetailBounds,
  SchedulerJobSnapshot,
  SchedulerSnapshot,
  SchedulerThreadSnapshot,
} from './types'

/** A bounded terminal-history page must never replace the current open-work
 * inventory. Retain only terminal history; all current controls, summaries,
 * approvals and pending questions come from the independently read inventory. */
export function mergeSchedulerCurrentAndHistory(current: SchedulerSnapshot, history?: SchedulerSnapshot | null): SchedulerSnapshot {
  if (!history || history.context_id !== current.context_id) return current
  const terminal = new Set(['completed', 'failed', 'cancelled'])
  const threads = new Map(history.threads.filter(value => terminal.has(value.thread.lifecycle)).map(value => [value.thread.id, value]))
  for (const value of current.threads) threads.set(value.thread.id, value)
  const objectives = new Map(history.objectives.filter(value => terminal.has(value.objective.status)).map(value => [value.objective.id, value]))
  for (const value of current.objectives) objectives.set(value.objective.id, value)
  return { ...current, threads: [...threads.values()], objectives: [...objectives.values()],
    detail_bounds: { ...current.detail_bounds,
      has_more_threads: current.detail_bounds.has_more_threads || history.detail_bounds.has_more_threads,
      has_more_history: history.detail_bounds.has_more_history,
      next_history_cursor: history.detail_bounds.next_history_cursor,
      next_objective_history_cursor: history.detail_bounds.next_objective_cursor,
      has_more_objectives: current.detail_bounds.has_more_objectives || history.detail_bounds.has_more_objectives,
    },
  }
}

/** Append one explicitly requested cursor page, keeping newer terminal facts
 * when a record moved during reading. Current authority is merged separately. */
export function appendSchedulerHistoryPage(previous: SchedulerSnapshot, page: SchedulerSnapshot): SchedulerSnapshot {
  if (previous.context_id !== page.context_id) throw new Error('Scheduler history scope changed')
  const threads = new Map(previous.threads.map(row => [row.thread.id, row]))
  for (const row of page.threads) {
    const old = threads.get(row.thread.id)
    if (!old || row.thread.updated_at >= old.thread.updated_at) threads.set(row.thread.id, row)
  }
  const objectives = new Map(previous.objectives.map(row => [row.objective.id, row]))
  for (const row of page.objectives) {const old=objectives.get(row.objective.id);if(!old || row.objective.revision >= old.objective.revision) objectives.set(row.objective.id,row)}
  return {...page, threads: [...threads.values()], objectives: [...objectives.values()]}
}

/** One explicit directory continuation. Sibling cursors and current summary
 * stay with the accepted owner rather than being reset by a partial page. */
export function appendSchedulerCollectionPage(previous: SchedulerSnapshot, page: SchedulerSnapshot, collection: 'threads' | 'objectives' | 'schedules', history = false): SchedulerSnapshot {
  if (previous.context_id !== page.context_id) throw new Error('Scheduler page scope changed')
  const merged = appendSchedulerHistoryPage(previous, page)
  const schedules = new Map((previous.schedules ?? []).map(row => [row.id, row]))
  for (const row of page.schedules ?? []) {
    const old = schedules.get(row.id)
    if (!old || row.revision >= old.revision) schedules.set(row.id, row)
  }
  const cursor = history && collection === 'threads' ? 'next_history_cursor' : `next_${collection === 'objectives' ? 'objective' : collection === 'schedules' ? 'schedule' : 'thread'}_cursor` as const
  const flag = `has_more_${collection}` as const
  return {...previous, threads: merged.threads, objectives: merged.objectives, schedules: [...schedules.values()], detail_bounds: {...previous.detail_bounds, [cursor]: page.detail_bounds[cursor], [flag]: page.detail_bounds[flag], ...(history && collection === 'threads' ? {has_more_history: page.detail_bounds.has_more_history} : {})}}
}

export function schedulerDetailsTruncated(
  detailBounds: SchedulerDetailBounds | null | undefined,
): boolean {
  if (!detailBounds) return false
  return Object.entries(detailBounds).some(([key, value]) => key.startsWith('has_more_') && value === true)
}

export function schedulerJobs(snapshot: SchedulerSnapshot | null): SchedulerJobSnapshot[] {
  if (!snapshot) return []
  return [
    ...snapshot.threads.flatMap(thread => thread.activations.flatMap(activation => activation.jobs)),
    ...snapshot.orphan_activations.flatMap(activation => activation.jobs),
    ...snapshot.orphan_jobs,
  ]
}

export function schedulerApprovals(snapshot: SchedulerSnapshot | null): ApprovalRecord[] {
  if (!snapshot) return []
  return [
    ...schedulerJobs(snapshot).flatMap(job => job.approval ? [job.approval] : []),
    ...snapshot.orphan_approvals,
  ]
}

export function actionableSchedulerJobs(snapshot: SchedulerSnapshot | null): SchedulerJobSnapshot[] {
  if (!snapshot) return []
  return snapshot.threads
    .filter(thread => thread.thread.lifecycle === 'open')
    .flatMap(thread => thread.activations)
    .filter(activation => activation.activation.status === 'queued' || activation.activation.status === 'running')
    .flatMap(activation => activation.jobs)
}

export interface PendingHumanApprovalEntry {
  approval: ApprovalRecord
  sessionId: string
  threadId: string
  activationId: string
  targetId?: string
  toolName?: string
  initiatingPrincipalId?: string
  allowsReusableApproval: boolean
  hasObjectiveScope: boolean
}

export function pendingHumanApprovalEntries(snapshot: SchedulerSnapshot | null): PendingHumanApprovalEntry[] {
  if (!snapshot) return []
  const byId = new Map<string, PendingHumanApprovalEntry>()
  for (const item of snapshot.pending_approvals ?? []) {
    if (item.approval.status !== 'pending_human') continue
    byId.set(item.approval.id, {
      approval: item.approval,
      sessionId: item.session_id,
      threadId: item.thread_id,
      activationId: item.activation_id,
      targetId: item.target_id,
      toolName: item.tool_name,
      initiatingPrincipalId: item.initiating_principal_id,
      allowsReusableApproval: item.allows_reusable_approval,
      hasObjectiveScope: item.has_objective_scope,
    })
  }
  for (const row of actionableSchedulerJobs(snapshot)) {
    if (row.approval?.status !== 'pending_human') continue
    const req = row.job.request && typeof row.job.request === 'object' && !Array.isArray(row.job.request)
      ? (row.job.request as Record<string, unknown>)
      : undefined
    byId.set(row.approval.id, {
      approval: row.approval,
      sessionId: row.job.session_id,
      threadId: row.job.thread_id,
      activationId: row.job.activation_id,
      targetId: row.job.target_id,
      toolName: row.job.tool_name,
      initiatingPrincipalId: row.job.initiating_principal_id,
      allowsReusableApproval: req ? req.approval_scope !== 'once' : true,
      hasObjectiveScope: Boolean(req && typeof req._morphz_capability_lease_objective_id === 'string'),
    })
  }
  return Array.from(byId.values())
}

export function pendingHumanApprovals(snapshot: SchedulerSnapshot | null): ApprovalRecord[] {
  return pendingHumanApprovalEntries(snapshot).map(entry => entry.approval)
}

/// Non-terminal Jobs whose causal owner cannot receive a result, or whose
/// approval authority can no longer legally advance the Job. These are
/// repairable Runtime invariant violations, not actionable user approvals.
export function schedulerApprovalAnomalies(snapshot: SchedulerSnapshot | null): SchedulerJobSnapshot[] {
  if (!snapshot) return []
  const anomalies: SchedulerJobSnapshot[] = []
  for (const thread of snapshot.threads) {
    for (const activation of thread.activations) {
      for (const job of activation.jobs) {
        if (job.job.status !== 'waiting_approval') continue
        const ownerTerminal = thread.thread.lifecycle !== 'open'
          || !['queued', 'running'].includes(activation.activation.status)
        const authorityInvalid = !job.approval
          || job.approval.status === 'denied'
          || job.approval.status === 'cancelled'
        if (ownerTerminal || authorityInvalid) anomalies.push(job)
      }
    }
  }
  anomalies.push(...snapshot.orphan_jobs.filter(job => job.job.status === 'waiting_approval'))
  return anomalies
}

export function schedulerAttentionJobs(snapshot: SchedulerSnapshot | null): SchedulerJobSnapshot[] {
  if (!snapshot) return []
  // A failed tool call is part of the causal execution trace. The Agent can
  // normally correct its parameters, choose another capability, or retry it
  // without human help. Only a lost side-effect boundary is intrinsically
  // actionable because the external outcome is unknown and replay is unsafe.
  const jobs = snapshot.threads.flatMap(thread => thread.activations.flatMap(activation => (
    activation.jobs.filter(job => job.job.status === 'lost')
  )))
  jobs.push(...snapshot.orphan_jobs.filter(job => job.job.status === 'lost'))
  return jobs
}

export function schedulerSchedules(snapshot: SchedulerSnapshot | null): ScheduleRecord[] {
  if (!snapshot) return []
  return snapshot.threads.flatMap(thread => thread.schedules)
}

export function currentSchedulerSchedules(snapshot: SchedulerSnapshot | null): ScheduleRecord[] {
  if (!snapshot) return []
  return (snapshot.schedules ?? schedulerSchedules(snapshot))
    .filter(schedule => schedule.status === 'queued' || schedule.status === 'paused')
}

/**
 * The Schedule control surface is an operator inventory, not a projection of
 * the bounded Thread page. A Runtime may return terminal history when it was
 * requested so operators can explain prior wakeups without making those rows
 * actionable again.
 */
export function schedulerScheduleInventory(snapshot: SchedulerSnapshot | null): ScheduleRecord[] {
  if (!snapshot) return []
  return snapshot.schedules ?? schedulerSchedules(snapshot)
}

export function activeSchedulerThreads(snapshot: SchedulerSnapshot | null): SchedulerThreadSnapshot[] {
  if (!snapshot) return []
  return snapshot.threads.filter(thread => thread.phase !== 'idle')
}

/** Keep unfinished work actionable without pretending an idle Thread is running. */
export function threadNeedsControlVisibility(thread: SchedulerThreadSnapshot): boolean {
  return thread.thread.lifecycle === 'open' || thread.phase !== 'idle'
}

/**
 * Activations shown as current work must belong to a Thread whose projected
 * phase is still active. Terminal history can retain an older `running`
 * Activation row for causal inspection; treating that row as present work
 * leaves the composer status stuck until a full page reload.
 */
export function activeSchedulerActivations(snapshot: SchedulerSnapshot | null) {
  return activeSchedulerThreads(snapshot)
    .filter(thread => thread.thread.lifecycle === 'open')
    .flatMap(thread => thread.activations)
    .map(item => item.activation)
    .filter(activation => activation.status === 'queued' || activation.status === 'running')
}

/**
 * Composer activity must not collapse model evaluation and physical work into
 * one ambiguous "running" number. Dialogue counts active DialogueTurn
 * Activations; execution counts authoritative non-terminal ExecutionJobs.
 */
export function schedulerActivityCounts(snapshot: SchedulerSnapshot | null): {
  dialogue: number
  execution: number
} {
  if (!snapshot) return { dialogue: 0, execution: 0 }
  const dialogue = activeSchedulerThreads(snapshot).reduce((count, thread) => {
    if (thread.thread.lifecycle !== 'open') return count
    if (thread.thread.kind !== 'dialogue_turn') return count
    return count + thread.activations.filter(item => (
      item.activation.status === 'queued' || item.activation.status === 'running'
    )).length
  }, 0)
  return { dialogue, execution: snapshot.summary.active_jobs }
}

export function attentionJobKey(
  kind: 'approval_anomaly' | 'execution_job',
  snapshot: SchedulerJobSnapshot,
): string {
  const approval = snapshot.approval
  return [
    kind,
    snapshot.job.id,
    `r${snapshot.job.revision}`,
    snapshot.job.status,
    approval ? `a${approval.revision}:${approval.status}` : 'approval:none',
  ].join(':')
}

export function attentionDeliveryKey(snapshot: SchedulerThreadSnapshot): string {
  return [
    'delivery',
    snapshot.thread.id,
    `r${snapshot.thread.revision}`,
    snapshot.thread.lifecycle,
    snapshot.thread.delivery_status,
  ].join(':')
}

export function threadJobCount(thread: SchedulerThreadSnapshot): number {
  const loaded = thread.activations.reduce((sum, activation) => sum + activation.jobs.length, 0)
  return Math.max(loaded, thread.job_count ?? 0)
}

/**
 * Pure dialogue is already visible in the message stream. Once a DialogueTurn
 * owns an ExecutionJob, however, hiding the Thread also hides the physical work
 * reported by the authoritative Scheduler summary.
 */
export function threadCarriesExecution(thread: SchedulerThreadSnapshot): boolean {
  return thread.thread.kind !== 'dialogue_turn' || threadJobCount(thread) > 0
}

/**
 * A failure reply is retryable only while it is still the authoritative
 * terminal result of the same logical Thread. Besides ordinary DialogueTurn,
 * a root Execution Thread directly supervised by Runtime is safe to replay:
 * it has no parent/group/Objective consumer that could receive a duplicate.
 */
export function retryableDialogueThread(
  threads: SchedulerThreadSnapshot[],
  eventId: string,
  payload: Record<string, unknown>,
): SchedulerThreadSnapshot | undefined {
  if (typeof payload.runtime_failure_kind !== 'string' || !payload.runtime_failure_kind.trim()) {
    return undefined
  }
  const threadId = typeof payload.thread_id === 'string' ? payload.thread_id : ''
  const rootTurnId = typeof payload.root_turn_id === 'string' ? payload.root_turn_id : ''
  return threads.find(snapshot => {
    const thread = snapshot.thread
    const retryableKind = thread.kind === 'dialogue_turn'
      || (thread.kind === 'execution'
        && thread.supervision?.supervisor_kind === 'runtime'
        && !thread.supervision?.parent_thread_id
        && !thread.supervision?.thread_group_id
        && !thread.supervision?.origin_evaluation_id)
    return retryableKind
      && thread.lifecycle === 'failed'
      && thread.result_event_id === eventId
      && ((!threadId && !rootTurnId)
        || (threadId !== '' && thread.id === threadId)
        || (rootTurnId !== '' && thread.root_turn_id === rootTurnId))
  })
}

export function schedulerAttentionCount(snapshot: SchedulerSnapshot | null): number {
  if (!snapshot) return 0
  const failedDelivery = snapshot.threads.filter(item => (
    item.thread.lifecycle === 'completed'
    && item.thread.delivery_status !== 'delivered'
    && item.thread.delivery_status !== 'none'
  )).length
  return pendingHumanApprovals(snapshot).length
    + schedulerApprovalAnomalies(snapshot).length
    + schedulerAttentionJobs(snapshot).length
    + failedDelivery
}
