import { assistantToolCalls, CONTEXT_TX_BATCH_REJECTED_ID, rejectedContextTxCallIds, type PresentedToolCall } from './presentation.ts'

export interface ToolTimelineEvent {
  timestamp: string
  type?: string
  topic: string
  payload: Record<string, unknown>
}

export interface ToolTimelineItem extends PresentedToolCall {
  timestamp: string
  status: string
  result?: string
  /** Verified plain-language intent attached to this exact call. */
  intent?: string
  /** Durable physical task launched by an asynchronous tool invocation. */
  backgroundTaskId?: string
}

export interface ExecutionTargetLabelSource {
  id: string
  name: string
  kind: string
  platform?: string
  workspace_root?: string
  provider_node_id?: string
  metadata?: Record<string, unknown>
}

export interface ExecutionTargetLabelContext {
  nodeNamesById?: ReadonlyMap<string, string>
  cloudSandboxNodeId?: string | null
}

export interface ExecutionTargetAvailabilitySource {
  id: string
  status: string
  capabilities?: readonly string[]
  metadata?: Record<string, unknown>
}

/**
 * Reports whether the runtime's local in-process execution target can actually
 * run physical tools (as opposed to hosted `artifact_transfer_only` or disabled).
 */
export function isLocalExecutionTargetReady(
  target: ExecutionTargetAvailabilitySource | undefined,
): boolean {
  if (!target || target.id !== 'target-default' || target.status !== 'online') {
    return false
  }
  const availability = target.metadata?.availability
  if (availability === 'artifact_transfer_only' || availability === 'disabled_by_configuration') {
    return false
  }
  if (Array.isArray(target.capabilities)) {
    return target.capabilities.some(capability => capability !== 'transfer')
  }
  return true
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed || undefined
}

function sshPort(value: unknown): number | undefined {
  const port = typeof value === 'number'
    ? value
    : typeof value === 'string' && value.trim()
      ? Number(value)
      : Number.NaN
  return Number.isInteger(port) && port > 0 && port <= 65_535 ? port : undefined
}

const GENERIC_EDGE_TARGET_NAMES = new Set(['Edge Workspace'])
const GENERIC_EDGE_NODE_NAMES = new Set(['Edge Workspace', 'Morphz Edge Node'])

/** Concise human-readable platform metadata shown beside connected devices. */
export function formatEdgePlatformShort(platform: string | undefined): string | undefined {
  const normalized = platform?.trim()
  if (!normalized) return undefined
  switch (normalized) {
    case 'macos-aarch64':
      return 'macOS · arm64'
    case 'macos-x86_64':
      return 'macOS · x86_64'
    case 'linux-x86_64':
      return 'Linux · x86_64'
    case 'linux-aarch64':
      return 'Linux · arm64'
    default:
      return normalized
  }
}

/**
 * Exclude offline targets left behind by revoked Edge Nodes so removing a device
 * removes it from device pickers and lists instead of leaving a dead entry.
 */
export function filterRevokedEdgeTargets<T extends { id: string; kind: string; provider_node_id?: string }>(
  targets: ReadonlyArray<T>,
  revokedNodeIds: ReadonlySet<string>,
  keepTargetId?: string | null,
): T[] {
  return targets.filter(target => (
    !(target.kind === 'edge_node' && target.provider_node_id && revokedNodeIds.has(target.provider_node_id))
    || (Boolean(keepTargetId) && target.id === keepTargetId)
  ))
}

function shortPlatformBadge(platform: string | undefined): string | undefined {
  const normalized = platform?.trim()
  if (!normalized) return undefined
  if (normalized.startsWith('macos-')) return 'macOS'
  if (normalized.startsWith('linux-')) return 'Linux'
  if (normalized.startsWith('windows-')) return 'Windows'
  return normalized
}

function shortNodeSuffix(target: ExecutionTargetLabelSource): string {
  const raw = (target.provider_node_id || target.id).replace(/[^a-zA-Z0-9]/g, '')
  return (raw.slice(-4) || target.id).toLowerCase()
}

/** Operator-facing label for a physical execution target. */
export function executionTargetLabel(
  target: ExecutionTargetLabelSource,
  context?: ExecutionTargetLabelContext,
): string {
  const name = target.name.trim()
  if (target.kind === 'edge_node') {
    if (name && !GENERIC_EDGE_TARGET_NAMES.has(name)) {
      return name
    }
    const nodeId = target.provider_node_id?.trim()
    if (nodeId && context?.cloudSandboxNodeId && nodeId === context.cloudSandboxNodeId) {
      return 'Cloud Sandbox'
    }
    const nodeName = nodeId ? context?.nodeNamesById?.get(nodeId)?.trim() : undefined
    if (nodeName && !GENERIC_EDGE_NODE_NAMES.has(nodeName)) {
      return nodeName
    }
    // Use a neutral node identity instead of falling back to OS/arch ("macOS (arm64)")
    // so device names keep one consistent dimension across all paired machines.
    return target.provider_node_id || name ? `Edge · ${shortNodeSuffix(target)}` : (formatEdgePlatformShort(target.platform) ?? target.id)
  }
  if (target.kind !== 'managed_ssh') return name || target.id

  const host = nonEmptyString(target.metadata?.host)
  const user = nonEmptyString(target.metadata?.user)
  const port = sshPort(target.metadata?.port)
  if (host) {
    const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
    const destination = user ? `${user}@${formattedHost}` : formattedHost
    return port && port !== 22 ? `${destination}:${port}` : destination
  }

  const legacyName = name.replace(/^SSH\s+/i, '').replace(/:22$/, '')
  return legacyName || 'SSH'
}

/**
 * Resolve unique, human-readable labels for all known execution targets,
 * automatically disambiguating same-named devices or legacy defaults.
 */
export function buildExecutionTargetLabelMap(
  targets: ReadonlyArray<ExecutionTargetLabelSource>,
  context?: ExecutionTargetLabelContext,
): Map<string, string> {
  const baseById = new Map<string, string>()
  const badgesByBase = new Map<string, Set<string>>()
  const counts = new Map<string, number>()
  for (const target of targets) {
    const base = executionTargetLabel(target, context)
    baseById.set(target.id, base)
    counts.set(base, (counts.get(base) ?? 0) + 1)
    if (target.kind === 'edge_node') {
      const badge = shortPlatformBadge(target.platform)
      if (badge) {
        const set = badgesByBase.get(base) ?? new Set<string>()
        set.add(badge)
        badgesByBase.set(base, set)
      }
    }
  }

  const withPlatform = new Map<string, string>()
  const platformCounts = new Map<string, number>()
  for (const target of targets) {
    const base = baseById.get(target.id)!
    let candidate = base
    const distinctBadges = badgesByBase.get(base)?.size ?? 0
    if ((counts.get(base) ?? 0) > 1 && distinctBadges > 1 && target.kind === 'edge_node') {
      const badge = shortPlatformBadge(target.platform)
      if (badge && !base.toLowerCase().includes(badge.toLowerCase())) {
        candidate = `${base} · ${badge}`
      }
    }
    withPlatform.set(target.id, candidate)
    platformCounts.set(candidate, (platformCounts.get(candidate) ?? 0) + 1)
  }

  const resolved = new Map<string, string>()
  for (const target of targets) {
    const candidate = withPlatform.get(target.id)!
    if ((platformCounts.get(candidate) ?? 0) > 1) {
      resolved.set(target.id, `${candidate} · ${shortNodeSuffix(target)}`)
    } else {
      resolved.set(target.id, candidate)
    }
  }
  return resolved
}

function toolArgumentsQuality(call: PresentedToolCall): number {
  if (!call.arguments.trim() || call.arguments.trim() === '{}') return 0
  return call.truncated === true ? 1 : 2
}

function mergeTargetIds(...lists: Array<readonly string[] | undefined>): string[] | undefined {
  const merged: string[] = []
  const seen = new Set<string>()
  for (const list of lists) {
    if (!list) continue
    for (const item of list) {
      const normalized = item.trim()
      if (!normalized || normalized === 'target-default' || seen.has(normalized)) continue
      seen.add(normalized)
      merged.push(normalized)
    }
  }
  return merged.length > 0 ? merged : undefined
}

function executionTargetIdsFromPayload(payload: Record<string, unknown>): string[] {
  const raw: unknown[] = []
  for (const endpoint of [payload.source, payload.destination]) {
    if (typeof endpoint === 'object' && endpoint != null && !Array.isArray(endpoint)) {
      raw.push((endpoint as Record<string, unknown>).target_id)
    }
  }
  raw.push(payload.source_target_id, payload.destination_target_id)
  if (Array.isArray(payload.target_ids)) raw.push(...payload.target_ids)
  raw.push(payload.target_id, payload.execution_target_id)
  return mergeTargetIds(
    raw.filter((item): item is string => typeof item === 'string'),
  ) ?? []
}

/** Runtime-owned target identities carried by a physical tool invocation. */
export function executionTargetIds(argumentsText: string): string[] {
  let value: unknown
  try {
    value = JSON.parse(argumentsText)
  } catch {
    return []
  }
  if (typeof value !== 'object' || value == null || Array.isArray(value)) return []
  const object = value as Record<string, unknown>
  const ids = [object.target, object.target_id, object.execution_target_id]
  for (const endpoint of [object.source, object.destination]) {
    if (typeof endpoint === 'object' && endpoint != null && !Array.isArray(endpoint)) {
      ids.push((endpoint as Record<string, unknown>).target_id)
    }
  }
  return mergeTargetIds(
    ids.filter((item): item is string => typeof item === 'string'),
  ) ?? []
}

/** Resolved non-local Execution Target identities for a tool call card. */
export function toolCallTargetIds(call: Pick<ToolTimelineItem, 'arguments' | 'targetIds'>): string[] {
  return mergeTargetIds(executionTargetIds(call.arguments), call.targetIds) ?? []
}

function rejectionRoute(payload: Record<string, unknown>): string | undefined {
  const context = nonEmptyString(payload.context_id)
  const session = nonEmptyString(payload.session_id)
  const attempt = nonEmptyString(payload.attempt_id) ?? nonEmptyString(payload.activation_id)
  return context && session && attempt ? JSON.stringify([context, session, attempt]) : undefined
}

/** Build the durable call/result projection used by execution-output cards. */
export function buildToolTimeline(events: ReadonlyArray<ToolTimelineEvent>): ToolTimelineItem[] {
  const calls = new Map<string, ToolTimelineItem>()
  const backgroundTaskOwners = new Map<string, string>()
  const inputs = events.map(event => ({
    event,
    selectedCalls: event.topic === 'chat/assistant_call'
      ? assistantToolCalls(event.payload)
      : event.topic === 'runtime/tool_calls_selected' && Array.isArray(event.payload.calls)
        ? assistantToolCalls({ tool_calls: event.payload.calls })
        : [],
  }))
  const rejectedByRoute = new Map<string, Set<string>>()
  const origins = new Map<string, Array<{ route?: string; call: PresentedToolCall; timestamp: string }>>()
  // Historical receipts lack original IDs, but their Assistant Call durably
  // records them. Index that explicit lineage before projecting outputs so
  // paginated/out-of-order history works without matching by name or time.
  for (const { event, selectedCalls } of inputs) {
    const route = rejectionRoute(event.payload)
    for (const call of selectedCalls) {
      const sources = origins.get(call.id) ?? []
      sources.push({ route, call, timestamp: event.timestamp })
      origins.set(call.id, sources)
    }
    if (!route || !['chat/assistant_call', 'runtime/tool_calls_selected'].includes(event.topic)) continue
    const ids = rejectedByRoute.get(route) ?? new Set<string>()
    for (const id of rejectedContextTxCallIds(event.payload)) ids.add(id)
    rejectedByRoute.set(route, ids)
  }
  for (const { event, selectedCalls } of inputs) {
    if (selectedCalls.length > 0) {
      for (const call of selectedCalls) {
        const previous = calls.get(call.id)
        // `chat/assistant_call` owns the complete invocation while
        // `runtime/tool_calls_selected` carries a bounded activity preview.
        // A large write usually puts `path` after several KiB of `content`, so
        // replacing the complete call with that later, invalid JSON preview
        // makes the summary claim that no file was specified. Keep the richer
        // argument source while still accepting a preview when it is all the
        // Dashboard has (for example during a narrowly paged live tail).
        const argumentsSource = previous && toolArgumentsQuality(previous) > toolArgumentsQuality(call)
          ? previous
          : call
        const mergedTargetIds = mergeTargetIds(previous?.targetIds, call.targetIds)
        calls.set(call.id, {
          ...argumentsSource,
          ...(mergedTargetIds ? { targetIds: mergedTargetIds } : {}),
          timestamp: previous?.timestamp ?? event.timestamp,
          status: previous?.status ?? 'running',
          result: previous?.result,
        })
      }
      continue
    }
    // Runtime-owned physical capabilities may expose a domain-specific topic
    // (for example artifact_transfer_completed) while retaining the canonical
    // tool_output Event type. The type is the lifecycle contract; restricting
    // this projection to the legacy chat/tool_output topic strands the
    // matching call in a permanent running state.
    if (event.type !== 'tool_output' && event.topic !== 'chat/tool_output') continue
    const id = typeof event.payload.tool_call_id === 'string' ? event.payload.tool_call_id : ''
    if (!id) continue
    if (id === CONTEXT_TX_BATCH_REJECTED_ID
      && event.payload.tool_name === 'context_tx' && event.payload.tool_status === 'rejected') {
      const route = rejectionRoute(event.payload)
      const explicitIds = rejectedContextTxCallIds(event.payload)
      const rejectedIds = explicitIds.length > 0 ? explicitIds : [...(rejectedByRoute.get(route ?? '') ?? [])]
      // A receipt cannot relabel a call from another route, or a physical tool.
      // With no provable lineage, retain the standalone receipt below.
      if (route && rejectedIds.length > 0 && rejectedIds.every(originalId =>
        (origins.get(originalId) ?? []).every(origin => origin.route === route && origin.call.name === 'context_tx'))) {
        for (const originalId of rejectedIds) {
          const source = origins.get(originalId)?.reduce((best, origin) =>
            toolArgumentsQuality(origin.call) > toolArgumentsQuality(best.call) ? origin : best)
          const previous = calls.get(originalId)
          const original = previous ?? source?.call
          calls.set(originalId, {
            id: originalId,
            name: 'context_tx',
            arguments: original?.arguments ?? '{}',
            arguments_chars: original?.arguments_chars,
            truncated: original?.truncated,
            timestamp: previous?.timestamp ?? source?.timestamp ?? event.timestamp,
            status: 'rejected',
            result: typeof event.payload.text === 'string' ? event.payload.text : '',
          })
        }
        continue
      }
    }
    const taskId = nonEmptyString(event.payload.task_id)
    const taskStatus = nonEmptyString(event.payload.task_status)
    const isBackgroundLaunch = event.payload.execution === 'background'
    const isBackgroundCompletion = event.payload.tool_name === 'exec/background'
      || id.endsWith(':background')

    // `exec(background=true)` has two distinct lifecycles: the foreground
    // tool invocation completes once the process is launched, while the
    // durable Execution Job remains queued/running until its own terminal
    // output arrives. Keep the original Assistant Call as the visual owner and
    // project the physical Job state onto it instead of claiming that the
    // whole operation completed when only the launcher succeeded.
    if (taskId && isBackgroundCompletion) {
      const ownerCallId = backgroundTaskOwners.get(taskId)
      const owner = ownerCallId ? calls.get(ownerCallId) : undefined
      if (owner) {
        const mergedTargetIds = mergeTargetIds(owner.targetIds, executionTargetIdsFromPayload(event.payload))
        calls.set(owner.id, {
          ...owner,
          ...(mergedTargetIds ? { targetIds: mergedTargetIds } : {}),
          status: taskStatus ?? nonEmptyString(event.payload.tool_status) ?? owner.status,
          result: typeof event.payload.text === 'string' ? event.payload.text : owner.result,
          backgroundTaskId: taskId,
        })
        continue
      }
    }
    const previous = calls.get(id)
    const backgroundTaskId = taskId && (isBackgroundLaunch || isBackgroundCompletion)
      ? taskId
      : previous?.backgroundTaskId
    if (backgroundTaskId && isBackgroundLaunch) backgroundTaskOwners.set(backgroundTaskId, id)
    const mergedTargetIds = mergeTargetIds(previous?.targetIds, executionTargetIdsFromPayload(event.payload))
    calls.set(id, {
      id,
      name: typeof event.payload.tool_name === 'string' ? event.payload.tool_name : previous?.name ?? 'tool',
      arguments: previous?.arguments ?? '{}',
      arguments_chars: previous?.arguments_chars,
      truncated: previous?.truncated,
      ...(mergedTargetIds ? { targetIds: mergedTargetIds } : {}),
      timestamp: previous?.timestamp ?? event.timestamp,
      status: backgroundTaskId && taskStatus
        ? taskStatus
        : typeof event.payload.tool_status === 'string' ? event.payload.tool_status : 'success',
      result: typeof event.payload.text === 'string' ? event.payload.text : '',
      backgroundTaskId,
    })
  }
  return [...calls.values()].sort((left, right) => left.timestamp.localeCompare(right.timestamp))
}

export interface CloudSandboxStateSource {
  available?: boolean
  enabled?: boolean
  running?: boolean
  nodeId?: string | null
  lastActivityAt?: string | null
  idleSleepMs?: number | null
}

export type CloudSandboxPhase = 'disabled' | 'running' | 'sleeping'
export type ExecutionTargetPresentationStatus = 'online' | 'sleeping' | 'offline'

export interface ExecutionTargetPhaseSource {
  id: string
  kind: string
  status: string
  provider_node_id?: string
}

const DEFAULT_SANDBOX_SLEEP_GRACE_MS = 2_000

function parseTimestampMs(iso: string | null | undefined): number | null {
  if (typeof iso !== 'string' || !iso.trim()) return null
  const parsed = Date.parse(iso)
  return Number.isFinite(parsed) ? parsed : null
}

/** Reports whether an Execution Target is the Runtime's managed Cloud Sandbox node. */
export function isCloudSandboxTarget(
  target: Pick<ExecutionTargetPhaseSource, 'kind' | 'provider_node_id'> | undefined,
  sandbox: Pick<CloudSandboxStateSource, 'nodeId'> | null | undefined,
): boolean {
  return Boolean(
    target
    && target.kind === 'edge_node'
    && sandbox?.nodeId
    && target.provider_node_id === sandbox.nodeId,
  )
}

/**
 * Derive the current Cloud Sandbox lifecycle phase without network polling:
 * if the server reported `running: true` at `lastActivityAt` and the host's
 * idle-sleep window has already elapsed locally, treat it as sleeping until
 * the next message/activity wakes it or the user inspects Runtime.
 */
export function resolveCloudSandboxPhase(
  sandbox: CloudSandboxStateSource | null | undefined,
  nowMs: number,
  graceMs = DEFAULT_SANDBOX_SLEEP_GRACE_MS,
): CloudSandboxPhase {
  if (!sandbox?.available || !sandbox.enabled) return 'disabled'
  if (!sandbox.running) return 'sleeping'
  const idleSleepMs = typeof sandbox.idleSleepMs === 'number' && sandbox.idleSleepMs > 0
    ? sandbox.idleSleepMs
    : 0
  const lastActivityMs = parseTimestampMs(sandbox.lastActivityAt)
  if (idleSleepMs > 0 && lastActivityMs !== null && nowMs >= lastActivityMs + idleSleepMs + graceMs) {
    return 'sleeping'
  }
  return 'running'
}

/**
 * Next wall-clock timestamp when a presentation-only UI clock should re-check
 * whether a running Cloud Sandbox has reached its idle-sleep threshold.
 */
export function nextCloudSandboxSleepCheckAtMs(
  sandbox: CloudSandboxStateSource | null | undefined,
  nowMs: number,
  graceMs = DEFAULT_SANDBOX_SLEEP_GRACE_MS,
): number | null {
  if (!sandbox?.available || !sandbox.enabled || !sandbox.running) return null
  const idleSleepMs = typeof sandbox.idleSleepMs === 'number' && sandbox.idleSleepMs > 0
    ? sandbox.idleSleepMs
    : 0
  const lastActivityMs = parseTimestampMs(sandbox.lastActivityAt)
  if (idleSleepMs <= 0 || lastActivityMs === null) return null
  const targetMs = lastActivityMs + idleSleepMs + graceMs
  return targetMs > nowMs ? targetMs : null
}

/** Operator-facing availability of an Execution Target, including Cloud Sandbox sleep state. */
export function resolveExecutionTargetStatus(
  target: ExecutionTargetPhaseSource | undefined,
  sandbox: CloudSandboxStateSource | null | undefined,
  nowMs: number,
): ExecutionTargetPresentationStatus {
  if (!target) return 'offline'
  if (
    isCloudSandboxTarget(target, sandbox)
    && sandbox?.available
    && sandbox.enabled
    && target.status !== 'disabled'
  ) {
    return resolveCloudSandboxPhase(sandbox, nowMs) === 'running' ? 'online' : 'sleeping'
  }
  return target.status === 'online' ? 'online' : 'offline'
}
