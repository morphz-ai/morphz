import type { TFunction } from 'i18next'
import type { ThreadRecord } from '../scheduler/types'
import { isResponseAnnotationsPayload } from './sessionIo.ts'

export interface ToolCallSummary {
  title: string
  target: string
  detail: string
}

export interface PresentedToolCall {
  id: string
  name: string
  arguments: string
  arguments_chars?: number
  truncated?: boolean
  targetIds?: string[]
}

export type ConversationEventKind = 'user' | 'agent' | 'coordination' | 'background' | 'progress' | 'reasoning' | 'system'
export type ConversationLane = 'dialogue' | 'execution_output'
export type ConversationWindowLane = 'merged' | ConversationLane

export interface ConversationPresentationEvent {
  id?: string
  topic: string
  payload: Record<string, unknown>
}

export interface AssistantCallObservation {
  ref?: string
  text: string
}

export interface AssistantCallAnnotations {
  title?: string
  progress?: string
  result?: string
  callIntents: ReadonlyMap<string, string>
  observations: ReadonlyArray<AssistantCallObservation>
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

/** Runtime records verified response annotations onto `chat/assistant_call`.
 * Fail closed on protocol, scope, effectiveness, or duplicate call_id conflicts. */
export function extractAssistantCallAnnotations(
  payload: Record<string, unknown>,
  calls: ReadonlyArray<{ id: string; name?: string }>,
): AssistantCallAnnotations | null {
  if (payload.response_annotations !== 'on') return null
  const threadId = typeof payload.thread_id === 'string' ? payload.thread_id.trim() : ''
  const generation = payload.thread_generation
  if (
    !threadId
    || typeof generation !== 'number'
    || !Number.isSafeInteger(generation)
    || generation < 0
  ) {
    return null
  }
  const bundle = asRecord(payload.response_annotation_bundle)
  const bundleScope = asRecord(bundle?.scope)
  if (
    !bundle
    || bundle.protocol !== 'on'
    || (typeof bundleScope?.execution_id === 'string' ? bundleScope.execution_id.trim() : '') !== threadId
    || bundleScope?.generation !== generation
  ) {
    return null
  }

  const callCounts = new Map<string, number>()
  for (const call of calls) {
    const id = typeof call.id === 'string' ? call.id.trim() : ''
    if (!id || call.name === 'no_reply') continue
    callCounts.set(id, (callCounts.get(id) ?? 0) + 1)
  }

  let title: string | undefined
  let progress: string | undefined
  let result: string | undefined
  const callIntents = new Map<string, string>()
  const seenIntentCallIds = new Set<string>()
  const conflictedIntentCallIds = new Set<string>()
  const observations: AssistantCallObservation[] = []

  const records = Array.isArray(bundle.records) ? bundle.records : []
  for (const rawRecord of records) {
    const record = asRecord(rawRecord)
    if (!record || record.effective !== true || record.protocol !== 'on') continue
    const recordScope = asRecord(record.scope)
    if (
      (typeof recordScope?.execution_id === 'string' ? recordScope.execution_id.trim() : '') !== threadId
      || recordScope?.generation !== generation
    ) {
      continue
    }
    const value = typeof record.value === 'string' ? record.value.trim() : ''
    if (!value) continue

    if (record.kind === 'execution.title') {
      title = value
    } else if (record.kind === 'execution.progress') {
      progress = value
    } else if (record.kind === 'execution.result') {
      result = value
    } else if (record.kind === 'observation.result') {
      const ref = typeof record.observation_ref === 'string' ? record.observation_ref.trim() : ''
      observations.push(ref ? { ref, text: value } : { text: value })
    } else if (record.kind === 'intent') {
      const callId = typeof record.call_id === 'string' ? record.call_id.trim() : ''
      if (!callId || callCounts.get(callId) !== 1) continue
      if (seenIntentCallIds.has(callId)) {
        callIntents.delete(callId)
        conflictedIntentCallIds.add(callId)
        continue
      }
      seenIntentCallIds.add(callId)
      const length = [...value].length
      if (length < 1 || length > 256 || conflictedIntentCallIds.has(callId)) continue
      callIntents.set(callId, value)
    }
  }

  if (!title && !progress && !result && callIntents.size === 0 && observations.length === 0) {
    return null
  }

  return {
    ...(title ? { title } : {}),
    ...(progress ? { progress } : {}),
    ...(result ? { result } : {}),
    callIntents,
    observations,
  }
}

export interface DelegatedContextReference {
  child_context_id?: string
}

const objectiveExecutionWaitKinds = new Set(['thread_group', 'tool_task', 'delegation'])

export function objectiveWaitRepresentsExecution(
  waitCondition?: { kind?: string } | null,
): boolean {
  return objectiveExecutionWaitKinds.has(waitCondition?.kind ?? '')
}

export function objectiveDisplayStatus(objective: {
  status: string
  wait_condition?: { kind?: string } | null
}): string {
  if (objective.status !== 'active' || !objective.wait_condition) return objective.status
  return objectiveWaitRepresentsExecution(objective.wait_condition) ? 'running' : 'waiting'
}

export function delegatedContextIds(
  delegations: ReadonlyArray<DelegatedContextReference>,
  candidateContextIds: ReadonlyArray<string> = [],
): ReadonlySet<string> {
  const ids = new Set(
    delegations
      .map(delegation => delegation.child_context_id?.trim() ?? '')
      .filter(Boolean),
  )
  // Delegation rows describe the live relationship, but old or interrupted
  // recovery paths can leave an active child Context after that row has gone.
  // Runtime-issued child Context ids retain their origin, so keep those
  // orphaned Contexts grouped with sub-agents without inventing Delegation
  // state that no longer exists.
  for (const contextId of candidateContextIds) {
    const normalized = contextId.trim()
    if (normalized.startsWith('delegate-context-')) ids.add(normalized)
  }
  return ids
}

export function conversationEventKind(
  topic: string,
  payload: Record<string, unknown>,
): ConversationEventKind | null {
  if (topic === 'chat/user_message' || topic === 'chat/steering') return 'user'
  if (topic === 'session/io_output') return isResponseAnnotationsPayload(payload) ? 'progress' : 'agent'
  if (topic === 'session/io_state') return 'system'
  if (topic === 'runtime/model_public_output') {
    // Stream text is already visible to the user. Its durable snapshot must
    // survive physical completion even when no semantic reply follows.
    if (payload.model_output_visibility === 'internal'
      || typeof payload.text !== 'string' || !payload.text.trim()) return null
    return payload.thread_kind === 'execution' ? 'progress'
      : payload.thread_kind === 'delivery' ? 'background' : 'agent'
  }
  if (topic === 'chat/reply') {
    // `thread_kind` is causal provenance, not presentation semantics. A
    // tool-assisted reply can originate from an Execution Thread while still
    // being the ordinary answer to the active user turn. Only an explicit
    // asynchronous Delivery gets a result card. The thread_kind fallback also
    // renders legacy persisted Delivery events correctly.
    const deliveryKind = typeof payload.delivery_kind === 'string' ? payload.delivery_kind : ''
    const threadKind = typeof payload.thread_kind === 'string' ? payload.thread_kind : 'dialogue_turn'
    return deliveryKind === 'thread_delivery' || (!deliveryKind && threadKind === 'delivery')
      ? 'background'
      : 'agent'
  }
  if (topic === 'chat/outbound_message') return 'agent'
  if (topic === 'chat/session_signal') return 'coordination'
  // Infrastructure failures are durable notices, not ephemeral model progress.
  // Keep them in the dialogue lane even while a later Attempt is retrying.
  if (topic === 'chat/progress') return typeof payload.runtime_failure_error === 'string'
    && payload.runtime_failure_error.trim() ? 'system' : 'progress'
  if (topic === 'chat/assistant_call' && payload.terminal_outcome !== true) return 'reasoning'
  if (topic === 'chat/cancelled') return 'system'
  return null
}

export function selectConversationEvents<T extends ConversationPresentationEvent>(events: ReadonlyArray<T>): T[] {
  const outcomesByAttempt = new Map<string, T[]>()
  const renderedAnnotatedCallIds = new Set<string>()
  for (const event of events) {
    if (
      event.topic === 'chat/assistant_call'
      && event.payload.terminal_outcome !== true
      && typeof event.id === 'string'
      && event.id.length > 0
      && extractAssistantCallAnnotations(event.payload, assistantToolCalls(event.payload)) !== null
    ) {
      renderedAnnotatedCallIds.add(event.id)
    }
    if (!['chat/reply', 'chat/outbound_message', 'chat/progress', 'chat/assistant_call'].includes(event.topic)
      || (event.topic === 'chat/assistant_call' && event.payload.terminal_outcome === true)
      || typeof event.payload.text !== 'string' || !event.payload.text.trim()) continue
    const attemptId = (typeof event.payload.model_attempt_id === 'string'
      ? event.payload.model_attempt_id : '')
      || event.payload.attempt_id
    if (typeof attemptId !== 'string' || !attemptId) continue
    const outcomes = outcomesByAttempt.get(attemptId) ?? []
    outcomes.push(event)
    outcomesByAttempt.set(attemptId, outcomes)
  }
  return events.filter(event => {
    if (
      event.topic === 'session/io_output'
      && isResponseAnnotationsPayload(event.payload)
      && typeof event.payload.source_event_id === 'string'
      && renderedAnnotatedCallIds.has(event.payload.source_event_id)
    ) {
      return false
    }
    if (event.topic !== 'runtime/model_public_output') return true
    const attemptId = typeof event.payload.attempt_id === 'string' ? event.payload.attempt_id : ''
    return !(outcomesByAttempt.get(attemptId) ?? []).some(outcome =>
      outcome.topic === 'chat/reply' || outcome.topic === 'chat/outbound_message'
      || outcome.payload.text === event.payload.text)
  })
}

export function conversationEventLane(
  topic: string,
  payload: Record<string, unknown>,
): ConversationLane | null {
  const kind = conversationEventKind(topic, payload)
  if (kind === null) return null
  // A public answer handed to steering stays beside the user's dialogue in
  // split mode, rather than disappearing into the execution-output pane.
  if (topic === 'chat/progress' && payload.disposition === 'steering_draft') return 'dialogue'
  return kind === 'background' || kind === 'progress' || kind === 'reasoning'
    ? 'execution_output'
    : 'dialogue'
}

export function newestConversationEventsForLane<T extends ConversationPresentationEvent>(
  events: ReadonlyArray<T>,
  lane: ConversationWindowLane,
  count: number,
): T[] {
  const laneEvents = lane === 'merged'
    ? events
    : events.filter(event => conversationEventLane(event.topic, event.payload) === lane)
  return laneEvents.slice(-Math.max(0, count))
}

export function formatTime(value: string | undefined, locale: string, now = new Date()) {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  const sameYear = date.getFullYear() === now.getFullYear()
  const today = sameYear
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate()
  const options: Intl.DateTimeFormatOptions = { hour: '2-digit', minute: '2-digit' }
  if (!today) {
    options.month = '2-digit'
    options.day = '2-digit'
    if (!sameYear) options.year = 'numeric'
  }
  return date.toLocaleString([locale], options)
}

/** Format an instant as RFC 3339 in the browser's local time zone. */
export function formatLocalRfc3339(value: Date | string = new Date()) {
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (part: number) => String(part).padStart(2, '0')
  const offsetMinutes = -date.getTimezoneOffset()
  const sign = offsetMinutes >= 0 ? '+' : '-'
  const absoluteOffset = Math.abs(offsetMinutes)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
    + `${sign}${pad(Math.floor(absoluteOffset / 60))}:${pad(absoluteOffset % 60)}`
}

export function formatAgo(value: string | undefined, t: TFunction) {
  if (!value) return '—'
  const seconds = Math.max(0, Math.floor((Date.now() - new Date(value).getTime()) / 1000))
  if (seconds < 60) return t('time.ago.seconds', { count: seconds })
  if (seconds < 3600) return t('time.ago.minutes', { count: Math.floor(seconds / 60) })
  if (seconds < 86400) return t('time.ago.hours', { count: Math.floor(seconds / 3600) })
  return t('time.ago.days', { count: Math.floor(seconds / 86400) })
}

export function compactTokens(value?: number) {
  if (value === undefined) return '—'
  if (value < 1000) return String(value)
  return `${Math.round(value / 100) / 10}k`
}

export function shortId(value?: string, size = 15) {
  if (!value) return '—'
  if (value.startsWith('thread_') && value.length > 19) return `thread_…${value.slice(-12)}`
  if (value.length <= size) return value
  return `…${value.slice(-(size - 1))}`
}

export function statusLabel(value: string, t: TFunction) {
  const key = `status.${value}`
  const translated = t(key)
  return translated === key ? value : translated
}

export function threadKindLabel(kind: ThreadRecord['kind'], t: TFunction) {
  return t(`work.threadKind.${kind}`)
}

function objectFromJson(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {}
  } catch {
    return {}
  }
}

export const CONTEXT_TX_BATCH_REJECTED_ID = 'context_tx_batch_rejected'

/** Original model requests rejected by Runtime's single batch receipt. */
export function rejectedContextTxCallIds(payload: Record<string, unknown>): string[] {
  if (!Array.isArray(payload.rejected_context_tx_ids)) return []
  return [...new Set(payload.rejected_context_tx_ids
    .filter((id): id is string => typeof id === 'string')
    .map(id => id.trim())
    .filter(id => id.length > 0 && id !== CONTEXT_TX_BATCH_REJECTED_ID))]
}

/**
 * Assistant Call events use the provider-shaped `function` envelope while
 * Runtime selection events use a flattened call. Normalising both here keeps
 * the execution lane independent from provider wire formats.
 */
export function assistantToolCalls(payload: Record<string, unknown>): PresentedToolCall[] {
  // Keep both original requests and continuation-only calls. A Runtime batch
  // rejection also has a synthetic continuation envelope for the Provider;
  // that control record is not an additional model request.
  const rawCalls = [
    ...(Array.isArray(payload.tool_calls) ? payload.tool_calls : []),
    ...(Array.isArray(payload.continuation_tool_calls) ? payload.continuation_tool_calls : []),
  ]
  if (rawCalls.length === 0) return []
  const calls: PresentedToolCall[] = []
  const seen = new Set<string>()
  for (const value of rawCalls) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    const call = value as Record<string, unknown>
    const functionValue = call.function && typeof call.function === 'object' && !Array.isArray(call.function)
      ? call.function as Record<string, unknown>
      : {}
    const id = typeof call.id === 'string' ? call.id.trim() : ''
    const nameValue = typeof call.name === 'string' ? call.name : functionValue.name
    const argumentsValue = typeof call.arguments === 'string' ? call.arguments : functionValue.arguments
    const name = typeof nameValue === 'string' ? nameValue.trim() : ''
    if (!id || !name || seen.has(id)) continue
    seen.add(id)
    const rawTargetIds = [
      call.source_target_id,
      call.destination_target_id,
      ...(Array.isArray(call.target_ids) ? call.target_ids : []),
      call.target_id,
      call.execution_target_id,
    ]
      .filter((item): item is string => typeof item === 'string')
      .map(item => item.trim())
      .filter(item => item.length > 0 && item !== 'target-default')
    const targetIds = rawTargetIds.length > 0 ? [...new Set(rawTargetIds)] : undefined
    calls.push({
      id,
      name,
      arguments: typeof argumentsValue === 'string' ? argumentsValue : '{}',
      arguments_chars: typeof call.arguments_chars === 'number' ? call.arguments_chars : undefined,
      truncated: typeof call.truncated === 'boolean' ? call.truncated : undefined,
      ...(targetIds ? { targetIds } : {}),
    })
  }
  if (rejectedContextTxCallIds(payload).length === 0) return calls
  return calls.filter(call => !(call.id === CONTEXT_TX_BATCH_REJECTED_ID
    && call.name === 'context_tx'
    && objectFromJson(call.arguments).runtime_rejected_batch === true))
}

function stringField(value: Record<string, unknown>, ...names: string[]) {
  for (const name of names) {
    const field = value[name]
    if (typeof field === 'string' && field.trim()) return field.trim()
  }
  return ''
}

export function summarizeToolCall(name: string, rawArguments: string, t: TFunction): ToolCallSummary {
  const argumentsValue = objectFromJson(rawArguments)
  const path = stringField(argumentsValue, 'path', 'file_path', 'file')
  const query = stringField(argumentsValue, 'query', 'pattern', 'search_query')
  const command = stringField(argumentsValue, 'command', 'cmd')
  const task = stringField(argumentsValue, 'task', 'prompt')
  const taskId = stringField(argumentsValue, 'task_id')
  const session = stringField(argumentsValue, 'session_id', 'target_session_id')
  const content = stringField(argumentsValue, 'content', 'message', 'text')
  const startLine = argumentsValue.start_line
  const endLine = argumentsValue.end_line
  const range = typeof startLine === 'number'
    ? `${startLine}${typeof endLine === 'number' ? `–${endLine}` : ''}`
    : ''
  const lines = range ? t('toolCall.lines', { range }) : ''

  switch (name) {
    case 'read': {
      const refValue = argumentsValue.ref
      const refId =
        refValue && typeof refValue === 'object' && !Array.isArray(refValue)
          ? stringField(refValue as Record<string, unknown>, 'id')
          : ''
      const readTarget = path || stringField(argumentsValue, 'url', 'uri') || refId
      return { title: t('toolCall.read'), target: `${readTarget || t('toolCall.unspecifiedFile')}${lines ? ` · ${lines}` : ''}`, detail: name }
    }
    case 'write':
      return { title: t('toolCall.write'), target: path || t('toolCall.unspecifiedFile'), detail: name }
    case 'edit':
    case 'apply_patch':
      return { title: t('toolCall.edit'), target: path || stringField(argumentsValue, 'patch') || t('toolCall.viewArgs'), detail: name }
    case 'exec':
    case 'exec_command':
      return { title: t('toolCall.exec'), target: command || t('toolCall.unspecifiedCommand'), detail: name }
    case 'search':
      return { title: t('toolCall.search'), target: query || path || t('toolCall.unspecifiedQuery'), detail: name }
    case 'list_files':
      return { title: t('toolCall.listFiles'), target: path || stringField(argumentsValue, 'glob') || t('toolCall.workspace'), detail: name }
    case 'recall':
      return { title: t('toolCall.recall'), target: query || stringField(argumentsValue, 'ref') || t('toolCall.contextEvents'), detail: name }
    case 'context_tx':
      return { title: t('toolCall.contextTx'), target: 'Context Transaction', detail: name }
    case 'delegate':
      return { title: t('toolCall.delegate'), target: task || t('toolCall.subAgent'), detail: name }
    case 'check_task_after':
    case 'wait_task':
      return { title: t('toolCall.waitTask'), target: taskId || t('toolCall.backgroundTask'), detail: name }
    case 'task_status':
      return { title: t('toolCall.taskStatus'), target: taskId || t('toolCall.backgroundTask'), detail: name }
    case 'kill_task':
      return { title: t('toolCall.killTask'), target: taskId || t('toolCall.backgroundTask'), detail: name }
    case 'send_message':
      return { title: t('toolCall.sendMessage'), target: `${session || t('toolCall.targetSession')}${content ? ` · ${content}` : ''}`, detail: name }
    case 'no_reply':
      return { title: t('toolCall.noReply'), target: t('toolCall.noMessage'), detail: name }
    default:
      return { title: name, target: path || query || command || task || taskId || content || t('toolCall.viewArgs'), detail: name }
  }
}

export function selectActiveContextPressure<T>(
  view: string,
  contextViewPressure?: T | null,
  contextOverviewPressure?: T | null,
): T | undefined {
  if (view === 'cognition') {
    return contextViewPressure ?? contextOverviewPressure ?? undefined
  }
  return contextOverviewPressure ?? contextViewPressure ?? undefined
}
