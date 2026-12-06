import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Brain, Check, CheckCircle2, ChevronDown, Clock3, Cloud, Copy, Database, GitBranch, KeyRound, Layers3, Monitor, Pause, Pencil, Play, Power, Radio, RefreshCw, Save, Server, ShieldCheck, Terminal, Trash2, TriangleAlert, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import {
  executionTargetLabel,
  filterRevokedEdgeTargets,
  formatEdgePlatformShort,
  resolveCloudSandboxPhase,
  resolveExecutionTargetStatus,
} from '../app/executionTools'
import { statusLabel } from '../app/presentation'
import { copyTextToClipboard } from '../utils/clipboard'
import { RuntimeMonitor } from './RuntimeMonitor'
import type { RuntimeOverview, RuntimeOverviewObjective, RuntimeOverviewThread } from './RuntimeOverviewPage'

export interface EdgePairingCommandReceipt {
  code: string
  expires_at: string
  server_url?: string
  cli_command?: string
  shell_command?: string
}

export interface CloudSandboxStatus {
  available: boolean
  enabled: boolean
  running: boolean
  nodeId?: string | null
  instanceType?: 'lite' | 'basic' | 'standard-1' | 'standard-2'
  dirty?: boolean
  snapshot?: { id: string; size: number; name?: string; createdAtMs: number } | null
  lastActivityAt?: string | null
  lastCheckpointAt?: string | null
  lastCheckpointError?: string | null
  idleSleepMs?: number | null
}

export interface CapabilityDeltaSummary {
  network: boolean
  read_roots: string[]
  write_roots: string[]
  secret_env: string[]
}

export interface CapabilityLeaseSummary {
  id: string
  revision: number
  principal_id: string
  agent_id: string
  scope: 'thread' | 'objective' | 'session'
  session_id: string
  thread_id: string
  scope_id: string
  target_id: string
  capabilities: string[]
  requested: CapabilityDeltaSummary
  status: string
  issued_at: string
  expires_at: string
}

interface RuntimePageProps {
  overview: RuntimeOverview | null
  overviewLoading: boolean
  overviewError: string
  connection: string
  endpoint: string
  model: string
  provider: string
  toolCount: number
  reasoning: string
  pressure: string
  estimatedTokens: string
  softLimit: string
  hardLimit: string
  tokenSource: string
  schedulerGeneratedAgo: string
  totalSlots: number | string
  inFlight: number | string
  durableQueued: number | string
  deferred: number | string
  reservedSlots: number | string
  version: string
  uptimeSeconds: number
  recovery: {
    preserved_execution_jobs: number
    requeued_execution_jobs: number
    lost_execution_jobs: number
    recovered_background_outboxes: number
    completed_at?: string
  }
  projectionAudit: {
    replayed_event_revision: number
    projection_revision?: number
    snapshot_revision?: number
    events_scanned: number
    incremental_transactions_scanned?: number
    incremental_matches?: boolean
    full_replay_micros: number
    incremental_replay_micros?: number
    projection_validation_micros: number
    matches: boolean
  } | null
  auditingProjection: boolean
  storage: string
  sandbox: string
  identity: string
  eventWriter: Record<string, unknown>
  modelProvider: Record<string, unknown>
  contextCapacity: Record<string, unknown>
  executionTargets: Array<{ id: string; revision: number; name: string; kind: string; status: string; platform?: string; workspace_root?: string; provider_node_id?: string; capabilities: string[] }>
  executionTargetLabels?: ReadonlyMap<string, string>
  executionNodes: Array<{ id: string; revision: number; name: string; status: string; platform?: string; protocol_version: number; capabilities: string[]; last_seen_at?: string }>
  capabilityLeases: CapabilityLeaseSummary[]
  inventoryCursors: Record<'targets' | 'nodes' | 'leases' | 'jobs', string | null>
  inventoryBusy: boolean
  onLoadMoreInventory: (kind: 'targets' | 'nodes' | 'leases' | 'jobs') => void
  executionJobs: Array<{ id: string; revision: number; thread_id: string; target_id: string; tool_name: string; status: string; claimed_by?: string; progress_ref?: string; created_at: string }>
  onRefresh: () => void
  onRefreshOverview: () => void
  onOpenSession: (contextId: string, sessionId: string) => void
  onOpenThread: (contextId: string, threadId: string) => void
  onThreadControl: (contextId: string, thread: RuntimeOverviewThread, action: 'pause' | 'resume' | 'cancel') => void
  onThreadSupersede: (contextId: string, thread: RuntimeOverviewThread) => void
  onObjectiveControl: (objective: RuntimeOverviewObjective, action: 'pause' | 'resume' | 'cancel') => void
  onDelegationCancel: (delegationId: string, task: string) => void
  mutatingThreadId: string
  mutatingObjectiveId: string
  mutatingDelegationId: string
  onOpenCredentials: () => void
  onAuditProjection: () => void
  onSetTargetStatus: (targetId: string, revision: number, status: 'online' | 'disabled') => void
  onRevokeNode: (nodeId: string, revision: number, displayName?: string) => void
  onRenameExecutionNode?: (nodeId: string, name: string) => Promise<void>
  onRevokeLease: (leaseId: string, revision: number) => void
  onRestrictLease: (leaseId: string, revision: number, requested: CapabilityDeltaSummary, expiresAt: string) => Promise<boolean>
  onCancelJob: (jobId: string, revision: number) => void
  onGeneratePairingCode: () => Promise<EdgePairingCommandReceipt>
  cloudSandbox: CloudSandboxStatus | null
  cloudSandboxNowMs?: number
  cloudSandboxBusy: boolean
  cloudSandboxError: string
  onControlCloudSandbox: (action: 'enable' | 'wake' | 'checkpoint' | 'disable', instanceType?: string) => Promise<void>
}

interface ArtifactProgress {
  kind: 'artifact_transfer'
  phase: string
  bytes_transferred: number
  total_bytes?: number
  current_entry?: string
  throughput_bytes_per_second?: number
}

function artifactProgress(value?: string): ArtifactProgress | null {
  if (!value?.startsWith('{')) return null
  try {
    const parsed = JSON.parse(value) as Partial<ArtifactProgress>
    return parsed.kind === 'artifact_transfer' && typeof parsed.bytes_transferred === 'number'
      ? parsed as ArtifactProgress
      : null
  } catch {
    return null
  }
}

function formatBytes(value: number) {
  if (value < 1024) return `${value} B`
  if (value < 1024 ** 2) return `${(value / 1024).toFixed(1)} KiB`
  if (value < 1024 ** 3) return `${(value / 1024 ** 2).toFixed(1)} MiB`
  return `${(value / 1024 ** 3).toFixed(1)} GiB`
}

function localDateTimeValue(iso: string) {
  const date = new Date(iso)
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000)
  return local.toISOString().slice(0, 19)
}

function AuthorizationRule({
  lease,
  onRestrict,
  onRevoke,
}: {
  lease: CapabilityLeaseSummary
  onRestrict: RuntimePageProps['onRestrictLease']
  onRevoke: RuntimePageProps['onRevokeLease']
}) {
  const { t } = useTranslation()
  const [editing, setEditing] = useState(false)
  const [saving, setSaving] = useState(false)
  const [network, setNetwork] = useState(lease.requested.network)
  const [readRoots, setReadRoots] = useState(() => new Set(lease.requested.read_roots))
  const [writeRoots, setWriteRoots] = useState(() => new Set(lease.requested.write_roots))
  const [secretEnv, setSecretEnv] = useState(() => new Set(lease.requested.secret_env))
  const [expiresAt, setExpiresAt] = useState(() => localDateTimeValue(lease.expires_at))
  const [minimumExpiry] = useState(() => localDateTimeValue(new Date(Date.now() + 60_000).toISOString()))
  const permissionCount = Number(network) + readRoots.size + writeRoots.size + secretEnv.size
  const permissions = [
    ...(lease.requested.network ? [t('runtime.authorizationNetwork')] : []),
    ...lease.requested.read_roots.map(path => t('runtime.authorizationRead', { path })),
    ...lease.requested.write_roots.map(path => t('runtime.authorizationWrite', { path })),
    ...lease.requested.secret_env.map(name => t('runtime.authorizationSecret', { name })),
  ]
  const toggleSet = (current: Set<string>, value: string, setter: (next: Set<string>) => void) => {
    const next = new Set(current)
    if (next.has(value)) next.delete(value)
    else next.add(value)
    setter(next)
  }
  const save = async () => {
    if (permissionCount === 0 || saving) return
    setSaving(true)
    const saved = await onRestrict(
      lease.id,
      lease.revision,
      {
        network,
        read_roots: [...readRoots],
        write_roots: [...writeRoots],
        secret_env: [...secretEnv],
      },
      new Date(expiresAt).toISOString(),
    )
    setSaving(false)
    if (saved) setEditing(false)
  }
  return <article className="authorization-rule">
    <i data-status={lease.status} />
    <div className="authorization-rule-body">
      <header>
        <strong>{lease.capabilities.join(', ') || '—'}</strong>
        <span>{t(`runtime.authorizationScope.${lease.scope}`)}</span>
      </header>
      <small title={lease.id}>{lease.target_id} · {lease.scope_id}</small>
      <div className="authorization-rule-permissions">
        {permissions.map(permission => <code key={permission}>{permission}</code>)}
      </div>
      <em><Clock3 size={11} /> {t('runtime.authorizationExpires', { value: new Date(lease.expires_at).toLocaleString() })}</em>
      {editing && <div className="authorization-rule-editor">
        <p>{t('runtime.authorizationAdjustHint')}</p>
        <div className="authorization-rule-checks">
          {lease.requested.network && <label><input type="checkbox" checked={network} onChange={event => setNetwork(event.target.checked)} /> {t('runtime.authorizationNetwork')}</label>}
          {lease.requested.read_roots.map(path => <label key={`read:${path}`}><input type="checkbox" checked={readRoots.has(path)} onChange={() => toggleSet(readRoots, path, setReadRoots)} /> {t('runtime.authorizationRead', { path })}</label>)}
          {lease.requested.write_roots.map(path => <label key={`write:${path}`}><input type="checkbox" checked={writeRoots.has(path)} onChange={() => toggleSet(writeRoots, path, setWriteRoots)} /> {t('runtime.authorizationWrite', { path })}</label>)}
          {lease.requested.secret_env.map(name => <label key={`secret:${name}`}><input type="checkbox" checked={secretEnv.has(name)} onChange={() => toggleSet(secretEnv, name, setSecretEnv)} /> {t('runtime.authorizationSecret', { name })}</label>)}
        </div>
        <label className="authorization-rule-expiry"><span>{t('runtime.authorizationExpiry')}</span><input type="datetime-local" step="1" min={minimumExpiry} max={localDateTimeValue(lease.expires_at)} value={expiresAt} onChange={event => setExpiresAt(event.target.value)} /></label>
        {permissionCount === 0 && <strong className="authorization-rule-warning">{t('runtime.authorizationEmptyHint')}</strong>}
        <footer>
          <button type="button" disabled={saving || permissionCount === 0 || !expiresAt} onClick={() => void save()}><Save size={12} /> {saving ? t('runtime.saving') : t('runtime.saveRule')}</button>
          <button type="button" onClick={() => setEditing(false)}><X size={12} /> {t('runtime.cancel')}</button>
        </footer>
      </div>}
    </div>
    <div className="authorization-rule-actions">
      <button type="button" onClick={() => setEditing(current => !current)}><Pencil size={12} /> {t('runtime.adjustRule')}</button>
      <button type="button" className="danger" onClick={() => onRevoke(lease.id, lease.revision)}><Trash2 size={12} /> {t('runtime.deleteRule')}</button>
    </div>
  </article>
}

export function RuntimePage(props: RuntimePageProps) {
  const { t } = useTranslation()
  const [pairingBusy, setPairingBusy] = useState(false)
  const [pairingError, setPairingError] = useState('')
  const [pairingReceipt, setPairingReceipt] = useState<EdgePairingCommandReceipt | null>(null)
  const [copiedKind, setCopiedKind] = useState<'cli' | 'shell' | ''>('')
  const [editingNodeId, setEditingNodeId] = useState('')
  const [editingNodeName, setEditingNodeName] = useState('')
  const [renamingNodeBusy, setRenamingNodeBusy] = useState(false)
  const [deviceActionError, setDeviceActionError] = useState('')
  const renameInputRef = useRef<HTMLInputElement>(null)
  const [sandboxInstance, setSandboxInstance] = useState<'lite' | 'basic' | 'standard-1' | 'standard-2'>(
    props.cloudSandbox?.instanceType ?? 'basic',
  )
  const [sandboxInstanceTouched, setSandboxInstanceTouched] = useState(false)

  useEffect(() => {
    if (!sandboxInstanceTouched && props.cloudSandbox?.instanceType) {
      setSandboxInstance(props.cloudSandbox.instanceType)
    }
  }, [props.cloudSandbox?.instanceType, sandboxInstanceTouched])

  useEffect(() => {
    if (!editingNodeId) return
    renameInputRef.current?.focus()
    renameInputRef.current?.select()
  }, [editingNodeId])

  const handleGeneratePairing = async () => {
    setPairingBusy(true)
    setPairingError('')
    setCopiedKind('')
    try {
      const receipt = await props.onGeneratePairingCode()
      setPairingReceipt(receipt)
    } catch (reason) {
      setPairingError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setPairingBusy(false)
    }
  }

  const effectiveCliCommand = pairingReceipt
    ? (pairingReceipt.cli_command
      || `morphz-edge pair --server-url '${(pairingReceipt.server_url || (typeof window !== 'undefined' ? window.location.origin : '')).replaceAll("'", "'\\''")}' --pairing-code '${pairingReceipt.code.replaceAll("'", "'\\''")}' --node-name "$(hostname -s)" && morphz-edge run --target-name "$(hostname -s)"`)
    : ''

  const copyCommandText = async (value: string, kind: 'cli' | 'shell') => {
    try {
      await copyTextToClipboard(value)
      setCopiedKind(kind)
      window.setTimeout(() => setCopiedKind(current => current === kind ? '' : current), 1600)
    } catch {
      setPairingError(t('errors.copyFailed'))
    }
  }

  const sandbox = props.cloudSandbox
  const sandboxNowMs = props.cloudSandboxNowMs ?? Date.now()
  const sandboxPhase = resolveCloudSandboxPhase(sandbox, sandboxNowMs)
  const sandboxIdleMinutes = Math.max(1, Math.round((sandbox?.idleSleepMs ?? 600_000) / 60_000))
  const activeSandboxInstance = sandbox?.enabled && sandbox.instanceType ? sandbox.instanceType : sandboxInstance

  const nodeNamesById = new Map(props.executionNodes.map(node => [node.id, node.name]))
  const targetsByNodeId = new Map(
    props.executionTargets
      .filter(target => target.kind === 'edge_node' && target.provider_node_id)
      .map(target => [target.provider_node_id!, target]),
  )
  const visibleNodes = props.executionNodes.filter(node => node.status !== 'revoked')
  const revokedNodeIds = new Set(
    props.executionNodes.filter(node => node.status === 'revoked').map(node => node.id),
  )
  const activeTargets = filterRevokedEdgeTargets(props.executionTargets, revokedNodeIds)
  const seenNodeIds = new Set<string>()
  type ManagedDeviceEntry = {
    key: string
    node?: RuntimePageProps['executionNodes'][number]
    target?: RuntimePageProps['executionTargets'][number]
    isSandbox: boolean
    displayName: string
    status: 'online' | 'sleeping' | 'disabled' | 'offline'
    platform?: string
    workspaceRoot?: string
    capabilityCount: number
    lastSeenAt?: string
  }
  const managedDevices: ManagedDeviceEntry[] = []

  for (const node of visibleNodes) {
    seenNodeIds.add(node.id)
    const target = targetsByNodeId.get(node.id)
    const isSandbox = Boolean(sandbox?.nodeId && sandbox.nodeId === node.id)
    const labelContext = { nodeNamesById, cloudSandboxNodeId: sandbox?.nodeId }
    const displayName = (target && props.executionTargetLabels?.get(target.id))
      || (target ? executionTargetLabel(target, labelContext) : undefined)
      || (isSandbox ? 'Cloud Sandbox' : undefined)
      || (node.name && !['Edge Workspace', 'Morphz Edge Node'].includes(node.name.trim()) ? node.name.trim() : `Edge · ${node.id.replace(/[^a-zA-Z0-9]/g, '').slice(-4).toLowerCase()}`)
    let status: ManagedDeviceEntry['status']
    if (target?.status === 'disabled') {
      status = 'disabled'
    } else if (target) {
      status = resolveExecutionTargetStatus(target, sandbox, sandboxNowMs)
    } else if (isSandbox && sandbox?.enabled) {
      status = sandboxPhase === 'running' ? 'online' : 'sleeping'
    } else {
      status = node.status === 'connected' ? 'online' : 'offline'
    }
    managedDevices.push({
      key: node.id,
      node,
      target,
      isSandbox,
      displayName,
      status,
      platform: target?.platform ?? node.platform,
      workspaceRoot: target?.workspace_root,
      capabilityCount: target?.capabilities.length ?? node.capabilities.length,
      lastSeenAt: node.last_seen_at,
    })
  }

  for (const target of activeTargets) {
    if (target.kind !== 'edge_node') continue
    if (target.provider_node_id && seenNodeIds.has(target.provider_node_id)) continue
    const isSandbox = Boolean(sandbox?.nodeId && sandbox.nodeId === target.provider_node_id)
    const displayName = props.executionTargetLabels?.get(target.id)
      ?? executionTargetLabel(target, { nodeNamesById, cloudSandboxNodeId: sandbox?.nodeId })
    const status: ManagedDeviceEntry['status'] = target.status === 'disabled'
      ? 'disabled'
      : resolveExecutionTargetStatus(target, sandbox, sandboxNowMs)
    managedDevices.push({
      key: target.id,
      target,
      isSandbox,
      displayName,
      status,
      platform: target.platform,
      workspaceRoot: target.workspace_root,
      capabilityCount: target.capabilities.length,
    })
  }

  managedDevices.sort((left, right) => {
    const rank = (s: ManagedDeviceEntry['status']) => (s === 'online' ? 3 : s === 'sleeping' ? 2 : s === 'offline' ? 1 : 0)
    return (rank(right.status) - rank(left.status)) || left.displayName.localeCompare(right.displayName)
  })

  const onlineDeviceCount = managedDevices.filter(device => device.status === 'online').length
  const sleepingDeviceCount = managedDevices.filter(device => device.status === 'sleeping').length

  const startRenameDevice = (nodeId: string, currentName: string) => {
    setDeviceActionError('')
    setEditingNodeId(nodeId)
    setEditingNodeName(currentName)
  }

  const cancelRenameDevice = () => {
    setEditingNodeId('')
    setEditingNodeName('')
    setDeviceActionError('')
  }

  const submitRenameDevice = async (event: FormEvent<HTMLFormElement>, nodeId: string) => {
    event.preventDefault()
    if (renamingNodeBusy || !props.onRenameExecutionNode) return
    const trimmed = editingNodeName.trim()
    if (!trimmed) return
    setRenamingNodeBusy(true)
    setDeviceActionError('')
    try {
      await props.onRenameExecutionNode(nodeId, trimmed)
      setEditingNodeId('')
      setEditingNodeName('')
    } catch (reason) {
      setDeviceActionError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setRenamingNodeBusy(false)
    }
  }
  const sandboxSizeOptions: Array<{
    id: 'lite' | 'basic' | 'standard-1' | 'standard-2'
    label: string
    spec: string
  }> = [
    { id: 'lite', label: 'Lite', spec: '1/16 vCPU · 256 MiB' },
    { id: 'basic', label: 'Basic', spec: '1/4 vCPU · 1 GiB' },
    { id: 'standard-1', label: 'Standard', spec: '1/2 vCPU · 4 GiB' },
    ...(sandbox?.instanceType === 'standard-2' || sandboxInstance === 'standard-2'
      ? [{ id: 'standard-2' as const, label: 'Standard 2', spec: '1 vCPU · 6 GiB' }]
      : []),
  ]

  return (
    <section className="runtime-view">
      <header className="workspace-heading">
        <div><span>{t('runtime.eyebrow').toUpperCase()}</span><h1>{t('runtime.heading')}</h1><p>{t('runtime.description')}</p></div>
      </header>
      <RuntimeMonitor
        overview={props.overview}
        loading={props.overviewLoading}
        error={props.overviewError}
        onRefresh={props.onRefreshOverview}
        onOpenSession={props.onOpenSession}
        onOpenThread={props.onOpenThread}
        onThreadControl={props.onThreadControl}
        onThreadSupersede={props.onThreadSupersede}
        onObjectiveControl={props.onObjectiveControl}
        onDelegationCancel={props.onDelegationCancel}
        mutatingThreadId={props.mutatingThreadId}
        mutatingObjectiveId={props.mutatingObjectiveId}
        mutatingDelegationId={props.mutatingDelegationId}
      />

      <section className="runtime-execution-connect" aria-label={t('runtime.devicesSection')}>
        <header className="runtime-execution-connect-heading">
          <span>
            <Terminal size={14} />
            <strong>{t('runtime.devicesSection').toUpperCase()}</strong>
          </span>
          <div className="runtime-heading-actions">
            <em className={`runtime-online-pill${onlineDeviceCount > 0 ? ' is-online' : sleepingDeviceCount > 0 ? ' is-sleeping' : ''}`}>
              <i aria-hidden="true" />
              {onlineDeviceCount > 0 && sleepingDeviceCount > 0
                ? t('runtime.devicesSummaryReady', { online: onlineDeviceCount, sleeping: sleepingDeviceCount })
                : onlineDeviceCount > 0
                  ? t('runtime.devicesOnlineCount', { count: onlineDeviceCount })
                  : sleepingDeviceCount > 0
                    ? t('runtime.devicesSummaryReady', { online: 0, sleeping: sleepingDeviceCount })
                    : t('runtime.devicesNoneOnline')}
            </em>
            <button
              type="button"
              className="runtime-btn is-icon"
              aria-label={t('runtime.refresh')}
              title={t('runtime.refresh')}
              onClick={props.onRefresh}
            >
              <RefreshCw size={12} />
            </button>
          </div>
        </header>

        <section className="runtime-device-list-panel" aria-label={t('runtime.connectedDevicesTitle')}>
          <header className="runtime-device-list-header">
            <span>{t('runtime.connectedDevicesTitle')}</span>
            <b>{managedDevices.length}</b>
          </header>
          {deviceActionError && (
            <p className="runtime-device-error" role="alert">{deviceActionError}</p>
          )}
          {managedDevices.length > 0 ? (
            <ul className="runtime-device-list">
              {managedDevices.map(device => {
                const node = device.node
                const isEditing = Boolean(node && editingNodeId === node.id)
                const platformLabel = formatEdgePlatformShort(device.platform)
                const statusText = device.status === 'online'
                  ? t('runtime.deviceStatusOnline')
                  : device.status === 'sleeping'
                    ? t('runtime.deviceStatusSleeping')
                    : device.status === 'disabled'
                      ? t('runtime.deviceStatusDisabled')
                      : t('runtime.deviceStatusOffline')
                const metaParts = [
                  device.isSandbox ? t('runtime.deviceManagedSandbox') : platformLabel,
                  device.workspaceRoot,
                  device.capabilityCount > 0 ? t('runtime.deviceCapabilitiesCount', { count: device.capabilityCount }) : undefined,
                  device.lastSeenAt ? new Date(device.lastSeenAt).toLocaleTimeString() : undefined,
                ].filter((part): part is string => Boolean(part))

                return (
                  <li key={device.key} className="runtime-device-row">
                    <div className="runtime-device-identity">
                      <span className={`runtime-device-icon is-${device.status}`} aria-hidden="true">
                        {device.isSandbox ? <Cloud size={14} /> : <Monitor size={14} />}
                      </span>
                      <div className="runtime-device-info">
                        {isEditing && node ? (
                          <form
                            className="runtime-device-rename-form"
                            onSubmit={event => void submitRenameDevice(event, node.id)}
                          >
                            <input
                              ref={renameInputRef}
                              type="text"
                              maxLength={64}
                              aria-label={t('runtime.deviceRename')}
                              placeholder={t('runtime.deviceRenamePlaceholder')}
                              value={editingNodeName}
                              disabled={renamingNodeBusy}
                              onChange={event => setEditingNodeName(event.target.value)}
                              onKeyDown={event => {
                                if (event.key === 'Escape') cancelRenameDevice()
                              }}
                            />
                            <button
                              type="submit"
                              className="runtime-btn is-compact is-primary"
                              disabled={renamingNodeBusy || !editingNodeName.trim()}
                            >
                              <Check size={12} />
                              {t('runtime.deviceRenameSave')}
                            </button>
                            <button
                              type="button"
                              className="runtime-btn is-compact"
                              disabled={renamingNodeBusy}
                              onClick={cancelRenameDevice}
                            >
                              <X size={12} />
                              {t('runtime.deviceRenameCancel')}
                            </button>
                          </form>
                        ) : (
                          <>
                            <div className="runtime-device-title-row">
                              <strong title={device.displayName}>{device.displayName}</strong>
                              <em className={`runtime-device-status is-${device.status}`}>
                                <i aria-hidden="true" />
                                {statusText}
                              </em>
                            </div>
                            <small title={node?.id ?? device.target?.id}>
                              {metaParts.join(' · ') || (node?.id ?? device.key)}
                            </small>
                          </>
                        )}
                      </div>
                    </div>

                    {!isEditing && (
                      <div className="runtime-device-actions">
                        {node && props.onRenameExecutionNode && (
                          <button
                            type="button"
                            className="runtime-btn is-compact"
                            onClick={() => startRenameDevice(node.id, device.displayName)}
                          >
                            <Pencil size={12} />
                            <span>{t('runtime.deviceRename')}</span>
                          </button>
                        )}
                        {device.isSandbox && device.status === 'sleeping' && (
                          <button
                            type="button"
                            className="runtime-btn is-compact is-primary"
                            disabled={props.cloudSandboxBusy}
                            onClick={() => void props.onControlCloudSandbox('wake')}
                          >
                            <Play size={12} />
                            <span>{t('runtime.sandboxWake')}</span>
                          </button>
                        )}
                        {!device.isSandbox && device.target && (
                          <button
                            type="button"
                            className="runtime-btn is-compact"
                            onClick={() => props.onSetTargetStatus(
                              device.target!.id,
                              device.target!.revision,
                              device.target!.status === 'disabled' ? 'online' : 'disabled',
                            )}
                          >
                            {device.target.status === 'disabled' ? <Play size={12} /> : <Pause size={12} />}
                            <span>{device.target.status === 'disabled' ? t('runtime.deviceResume') : t('runtime.devicePause')}</span>
                          </button>
                        )}
                        {!device.isSandbox && node && (
                          <button
                            type="button"
                            className="runtime-btn is-compact is-danger-subtle"
                            onClick={() => props.onRevokeNode(node.id, node.revision, device.displayName)}
                          >
                            <Trash2 size={12} />
                            <span>{t('runtime.deviceRemove')}</span>
                          </button>
                        )}
                      </div>
                    )}
                  </li>
                )
              })}
            </ul>
          ) : (
            <p className="runtime-device-empty">{t('runtime.connectedDevicesEmpty')}</p>
          )}
        </section>

        <div className={`runtime-connect-grid${sandbox?.available ? '' : ' is-single'}`}>
          <article className="runtime-connect-pane">
            <header>
              <span><Monitor size={14} /><strong>{t('runtime.edgeConnectTitle')}</strong></span>
              <em className="runtime-connect-tag">morphz-edge</em>
            </header>
            <p className="runtime-connect-pane-desc">{t('runtime.edgeConnectHint')}</p>

            {pairingError && <p className="runtime-device-error" role="alert">{pairingError}</p>}

            {pairingReceipt ? (
              <div className="runtime-pairing-output">
                <div className="runtime-terminal-block">
                  <div className="runtime-terminal-bar">
                    <span>sh · {t('runtime.pairingExpires', { value: new Date(pairingReceipt.expires_at).toLocaleTimeString() })}</span>
                    <button
                      type="button"
                      className="runtime-copy-btn"
                      onClick={() => void copyCommandText(
                        pairingReceipt.shell_command || effectiveCliCommand,
                        pairingReceipt.shell_command ? 'shell' : 'cli',
                      )}
                    >
                      {(copiedKind === 'shell' || (!pairingReceipt.shell_command && copiedKind === 'cli'))
                        ? <Check size={12} />
                        : <Copy size={12} />}
                      {(copiedKind === 'shell' || (!pairingReceipt.shell_command && copiedKind === 'cli'))
                        ? t('runtime.copiedCommand')
                        : t('runtime.copyCommand')}
                    </button>
                  </div>
                  <code>{pairingReceipt.shell_command || effectiveCliCommand}</code>
                </div>
                {pairingReceipt.shell_command && (
                  <details className="runtime-alt-command">
                    <summary><ChevronDown size={12} />{t('runtime.directCliCommand')}</summary>
                    <div className="runtime-terminal-block is-compact">
                      <div className="runtime-terminal-bar">
                        <span>cli</span>
                        <button
                          type="button"
                          className="runtime-copy-btn"
                          onClick={() => void copyCommandText(effectiveCliCommand, 'cli')}
                        >
                          {copiedKind === 'cli' ? <Check size={12} /> : <Copy size={12} />}
                          {copiedKind === 'cli' ? t('runtime.copiedCommand') : t('runtime.copyCommand')}
                        </button>
                      </div>
                      <code>{effectiveCliCommand}</code>
                    </div>
                  </details>
                )}
              </div>
            ) : (
              <div className="runtime-connect-note">
                <ShieldCheck size={13} />
                <span>{t('runtime.edgeConnectPillars')}</span>
              </div>
            )}

            <footer className="runtime-connect-footer">
              <button
                type="button"
                className={pairingReceipt ? 'runtime-btn' : 'runtime-btn is-primary'}
                disabled={pairingBusy}
                onClick={() => void handleGeneratePairing()}
              >
                <Terminal size={13} />
                {pairingBusy
                  ? t('runtime.generatingPairingCommand')
                  : (pairingReceipt ? t('runtime.regeneratePairingCommand') : t('runtime.generatePairingCommand'))}
              </button>
              {pairingReceipt && (
                <button type="button" className="runtime-btn" onClick={props.onRefresh}>
                  <RefreshCw size={12} />
                  {t('runtime.refresh')}
                </button>
              )}
            </footer>
          </article>

          {sandbox?.available && (
            <article className="runtime-connect-pane">
              <header>
                <span><Cloud size={14} /><strong>{t('runtime.cloudSandboxTitle')}</strong></span>
                <em className={`runtime-sandbox-badge ${sandbox.enabled ? (sandboxPhase === 'running' ? 'is-running' : 'is-sleeping') : 'is-off'}`}>
                  <i aria-hidden="true" />
                  {sandbox.enabled
                    ? (sandboxPhase === 'running' ? t('runtime.sandboxStatusRunning') : t('runtime.sandboxStatusSleeping'))
                    : t('runtime.sandboxStatusOff')}
                </em>
              </header>
              <p className="runtime-connect-pane-desc">{t('runtime.cloudSandboxHint')}</p>

              {!sandbox.enabled ? (
                <div className="runtime-sandbox-setup">
                  <div
                    className="runtime-size-segmented"
                    role="radiogroup"
                    aria-label={t('runtime.sandboxInstanceType')}
                  >
                    {sandboxSizeOptions.map(opt => (
                      <button
                        key={opt.id}
                        type="button"
                        role="radio"
                        aria-checked={sandboxInstance === opt.id}
                        className={sandboxInstance === opt.id ? 'is-active' : undefined}
                        disabled={props.cloudSandboxBusy}
                        onClick={() => {
                          setSandboxInstanceTouched(true)
                          setSandboxInstance(opt.id)
                        }}
                      >
                        <strong>{opt.label}</strong>
                        <small>{opt.spec}</small>
                      </button>
                    ))}
                  </div>
                  {sandbox.snapshot && (
                    <div className="runtime-connect-note is-snapshot">
                      <Database size={13} />
                      <span>
                        {t('runtime.sandboxSavedSnapshot')} · {formatBytes(sandbox.snapshot.size)}
                        {sandbox.lastCheckpointAt ? ` · ${new Date(sandbox.lastCheckpointAt).toLocaleString()}` : ''}
                      </span>
                    </div>
                  )}
                </div>
              ) : (
                <div className="runtime-sandbox-live">
                  <dl className="runtime-sandbox-metrics">
                    <div>
                      <dt>{t('runtime.sandboxInstanceType')}</dt>
                      <dd>{activeSandboxInstance}</dd>
                    </div>
                    <div>
                      <dt>{t('runtime.sandboxSnapshot')}</dt>
                      <dd>
                        {sandbox.snapshot
                          ? `${formatBytes(sandbox.snapshot.size)} · ${sandbox.dirty ? t('runtime.sandboxSyncDirty') : t('runtime.sandboxSyncClean')}`
                          : t('runtime.sandboxNoSnapshot')}
                      </dd>
                    </div>
                    <div>
                      <dt>{t('runtime.sandboxNode')}</dt>
                      <dd title={sandbox.nodeId ?? undefined}>
                        <code>{sandbox.nodeId ?? '—'}</code>
                      </dd>
                    </div>
                  </dl>
                  <small className="runtime-sandbox-meta">
                    <Clock3 size={11} />
                    {sandboxPhase === 'running'
                      ? t('runtime.sandboxIdlePolicy', { minutes: sandboxIdleMinutes })
                      : t('runtime.sandboxSleepingHint')}
                    {sandbox.lastCheckpointAt
                      ? ` · ${t('runtime.sandboxSnapshot')} · ${new Date(sandbox.lastCheckpointAt).toLocaleString()}`
                      : ''}
                  </small>
                </div>
              )}

              {(props.cloudSandboxError || sandbox.lastCheckpointError) && (
                <p className="runtime-device-error" role="alert">{props.cloudSandboxError || sandbox.lastCheckpointError}</p>
              )}

              <footer className="runtime-connect-footer">
                {!sandbox.enabled && (
                  <button
                    type="button"
                    className="runtime-btn is-primary"
                    disabled={props.cloudSandboxBusy}
                    onClick={() => void props.onControlCloudSandbox('enable', sandboxInstance)}
                  >
                    <Play size={12} />
                    {props.cloudSandboxBusy
                      ? t('runtime.sandboxEnabling')
                      : (sandbox.snapshot ? t('runtime.sandboxResumeFromSnapshot') : t('runtime.sandboxEnable'))}
                  </button>
                )}
                {sandbox.enabled && sandboxPhase === 'sleeping' && (
                  <button
                    type="button"
                    className="runtime-btn is-primary"
                    disabled={props.cloudSandboxBusy}
                    onClick={() => void props.onControlCloudSandbox('wake')}
                  >
                    <Play size={12} />
                    {props.cloudSandboxBusy ? t('runtime.sandboxBusy') : t('runtime.sandboxWake')}
                  </button>
                )}
                {sandbox.enabled && sandboxPhase === 'running' && (
                  <button
                    type="button"
                    className="runtime-btn"
                    disabled={props.cloudSandboxBusy}
                    onClick={() => void props.onControlCloudSandbox('checkpoint')}
                  >
                    <Save size={12} />
                    {props.cloudSandboxBusy ? t('runtime.sandboxBusy') : t('runtime.sandboxCheckpoint')}
                  </button>
                )}
                {sandbox.enabled && (
                  <button
                    type="button"
                    className="runtime-btn is-danger-subtle"
                    disabled={props.cloudSandboxBusy}
                    onClick={() => void props.onControlCloudSandbox('disable')}
                  >
                    <Power size={12} />
                    {t('runtime.sandboxDisable')}
                  </button>
                )}
              </footer>
            </article>
          )}
        </div>
      </section>
      <details className="runtime-infrastructure">
        <summary><Server size={14} /><span><strong>{t('runtime.infrastructure')}</strong><small>{t('runtime.infrastructureHint')}</small></span><ChevronDown size={14} /></summary>
        <div>
      <div className="runtime-infrastructure-toolbar">
        <button type="button" onClick={props.onRefresh}><RefreshCw size={13} /> {t('runtime.refresh')}</button>
      </div>
      <div className="runtime-health-grid">
        <article><Radio size={18} /><span><small>{t('runtime.connection').toUpperCase()}</small><strong>{props.connection}</strong><em>{props.endpoint}</em></span></article>
        <article><Brain size={18} /><span><small>{t('runtime.model').toUpperCase()}</small><strong>{props.model}</strong><em>{props.provider}</em></span></article>
        <article><Layers3 size={18} /><span><small>{t('runtime.tools').toUpperCase()}</small><strong>{props.toolCount}</strong><em>{t('runtime.registeredTools')}</em></span></article>
        <article><GitBranch size={18} /><span><small>{t('runtime.reasoning').toUpperCase()}</small><strong>{props.reasoning}</strong><em>{t('runtime.reasoningHint')}</em></span></article>
      </div>
      <section className="execution-plane">
        <header className="execution-plane-heading">
          <span><Server size={16} /><strong>{t('runtime.executionPlane')}</strong></span>
          <small>{t('runtime.executionPlaneHint')}</small>
        </header>
        <div className="execution-plane-grid">
          <section>
            <header><span>{t('runtime.executionTargets')}</span><b>{props.executionTargets.length}</b></header>
            <div className="execution-plane-list">
              {props.executionTargets.map(target => {
                const targetStatus = resolveExecutionTargetStatus(target, sandbox, sandboxNowMs)
                return (
                  <article key={target.id}>
                    <i data-status={targetStatus === 'sleeping' ? 'sleeping' : target.status} />
                    <span>
                      <strong>{props.executionTargetLabels?.get(target.id) ?? target.name}</strong>
                      <small title={target.id}>
                        {target.id} · {target.kind}{targetStatus === 'sleeping' ? ` · ${t('runtime.sandboxStatusSleeping')}` : ''}
                      </small>
                    </span>
                    <em title={target.capabilities.join(', ')}>{target.platform ?? '—'} · {target.capabilities.length}</em>
                    <button type="button" onClick={() => props.onSetTargetStatus(target.id, target.revision, target.status === 'disabled' ? 'online' : 'disabled')}>
                      {target.status === 'disabled' ? t('runtime.enable') : t('runtime.disable')}
                    </button>
                  </article>
                )
              })}
              {props.inventoryCursors.targets && <button className="history-more" type="button" disabled={props.inventoryBusy} onClick={() => props.onLoadMoreInventory('targets')}>{t('header.loadMorePrincipals')}</button>}
              {props.executionTargets.length === 0 && <p>{t('runtime.noExecutionTargets')}</p>}
            </div>
          </section>
          <section>
            <header><span>{t('runtime.executionNodes')}</span><b>{props.executionNodes.length}</b></header>
            <div className="execution-plane-list">
              {props.executionNodes.map(node => {
                const isActiveSandboxNode = Boolean(sandbox?.enabled && sandbox.nodeId && sandbox.nodeId === node.id)
                return (
                  <article key={node.id}>
                    <i data-status={node.status} />
                    <span><strong>{node.name}</strong><small title={node.id}>{node.id} · protocol v{node.protocol_version}</small></span>
                    <em>{node.platform ?? '—'} · {node.capabilities.length}</em>
                    {node.status !== 'revoked' && !isActiveSandboxNode && (
                      <button type="button" onClick={() => props.onRevokeNode(node.id, node.revision, node.name)}>{t('runtime.revoke')}</button>
                    )}
                  </article>
                )
              })}
              {props.inventoryCursors.nodes && <button className="history-more" type="button" disabled={props.inventoryBusy} onClick={() => props.onLoadMoreInventory('nodes')}>{t('header.loadMorePrincipals')}</button>}
              {props.executionNodes.length === 0 && <p>{t('runtime.noExecutionNodes')}</p>}
            </div>
          </section>
          <section>
            <header><span><Terminal size={13} /> {t('runtime.executionJobs')}</span><b>{props.executionJobs.length}</b></header>
            <div className="execution-plane-list">
              {props.executionJobs.map(job => {
                const progress = artifactProgress(job.progress_ref)
                const percent = progress?.total_bytes
                  ? Math.min(100, progress.bytes_transferred / progress.total_bytes * 100)
                  : undefined
                return <article key={job.id} className={progress ? 'artifact-transfer-job' : undefined}>
                  <i data-status={job.status} />
                  <span>
                    <strong>{job.tool_name}</strong>
                    <small title={job.id}>{job.target_id} · {job.thread_id}</small>
                    {progress && <span className="artifact-transfer-progress" title={progress.current_entry}>
                      <span><b>{t(`runtime.artifactPhase.${progress.phase}`, { defaultValue: progress.phase })}</b><em>{formatBytes(progress.bytes_transferred)}{progress.total_bytes ? ` / ${formatBytes(progress.total_bytes)}` : ''}{progress.throughput_bytes_per_second ? ` · ${formatBytes(progress.throughput_bytes_per_second)}/s` : ''}</em></span>
                      <i><b style={{ width: `${percent ?? 12}%` }} /></i>
                    </span>}
                  </span>
                  <em>{statusLabel(job.status, t)}</em>
                  {!['succeeded', 'failed', 'cancelled', 'lost'].includes(job.status) && <button type="button" onClick={() => props.onCancelJob(job.id, job.revision)}>{t('runtime.cancel')}</button>}
                </article>
              })}
              {props.inventoryCursors.jobs && <button className="history-more" type="button" disabled={props.inventoryBusy} onClick={() => props.onLoadMoreInventory('jobs')}>{t('header.loadMorePrincipals')}</button>}
              {props.executionJobs.length === 0 && <p>{t('runtime.noExecutionJobs')}</p>}
            </div>
          </section>
          <section className="authorization-rules-panel">
            <header><span><ShieldCheck size={13} /> {t('runtime.capabilityLeases')}</span><b>{props.capabilityLeases.length}</b></header>
            <p className="authorization-rules-hint">{t('runtime.authorizationRulesHint')}</p>
            <div className="execution-plane-list authorization-rules-list">
              {props.capabilityLeases.map(lease => <AuthorizationRule key={`${lease.id}:${lease.revision}`} lease={lease} onRestrict={props.onRestrictLease} onRevoke={props.onRevokeLease} />)}
              {props.inventoryCursors.leases && <button className="history-more" type="button" disabled={props.inventoryBusy} onClick={() => props.onLoadMoreInventory('leases')}>{t('header.loadMorePrincipals')}</button>}
              {props.capabilityLeases.length === 0 && <p>{t('runtime.noCapabilityLeases')}</p>}
            </div>
          </section>
        </div>
      </section>
      <section className="runtime-credential-entry">
        <header>
          <span><ShieldCheck size={16} /><strong>{t('runtime.secrets')}</strong></span>
          <small>{t('runtime.secretsHint')}</small>
        </header>
        <button type="button" onClick={props.onOpenCredentials}>
          <KeyRound size={14} /> {t('runtime.openCredentials')}
        </button>
      </section>
      <div className="runtime-panels">
        <section>
          <header><span>{t('runtime.contextCapacity').toUpperCase()}</span><small>{t('runtime.authoritativeProjection')}</small></header>
          <dl>
            <dt>{t('runtime.pressure')}</dt><dd>{props.pressure}</dd>
            <dt>{t('runtime.estimatedTokens')}</dt><dd>{props.estimatedTokens}</dd>
            <dt>{t('runtime.softLimit')}</dt><dd>{props.softLimit}</dd>
            <dt>{t('runtime.hardLimit')}</dt><dd>{props.hardLimit}</dd>
            <dt>{t('runtime.tokenSource')}</dt><dd>{props.tokenSource}</dd>
          </dl>
        </section>
        <section>
          <header><span>{t('runtime.schedulerCapacity').toUpperCase()}</span><small>{props.schedulerGeneratedAgo}</small></header>
          <dl>
            <dt>{t('runtime.totalSlots')}</dt><dd>{props.totalSlots}</dd>
            <dt>{t('runtime.inFlight')}</dt><dd>{props.inFlight}</dd>
            <dt>{t('runtime.durableQueued')}</dt><dd>{props.durableQueued}</dd>
            <dt>{t('runtime.deferred')}</dt><dd>{props.deferred}</dd>
            <dt>{t('runtime.reservedSlots')}</dt><dd>{props.reservedSlots}</dd>
          </dl>
        </section>
        <section>
          <header><span>{t('runtime.host').toUpperCase()}</span><small>{t('runtime.hostHint')}</small></header>
          <dl>
            <dt>{t('runtime.version')}</dt><dd>{props.version}</dd>
            <dt>{t('runtime.uptime')}</dt><dd>{t('runtime.uptimeSeconds', { count: props.uptimeSeconds })}</dd>
            <dt>{t('runtime.storage')}</dt><dd>{props.storage}</dd>
            <dt>{t('runtime.sandbox')}</dt><dd>{props.sandbox}</dd>
            <dt>{t('runtime.identity')}</dt><dd>{props.identity}</dd>
          </dl>
        </section>
        <section>
          <header><span>{t('runtime.recovery').toUpperCase()}</span><small>{props.recovery.completed_at ?? t('runtime.notStarted')}</small></header>
          <dl>
            <dt>{t('runtime.recoveryPreserved')}</dt><dd>{props.recovery.preserved_execution_jobs}</dd>
            <dt>{t('runtime.recoveryRequeued')}</dt><dd>{props.recovery.requeued_execution_jobs}</dd>
            <dt>{t('runtime.recoveryLost')}</dt><dd>{props.recovery.lost_execution_jobs}</dd>
            <dt>{t('runtime.recoveryOutboxes')}</dt><dd>{props.recovery.recovered_background_outboxes}</dd>
          </dl>
        </section>
      </div>
      <details className="runtime-diagnostics">
        <summary>{t('runtime.kernelDiagnostics')}</summary>
        <div>
          <section><header>{t('runtime.eventWriter')}</header><pre>{JSON.stringify(props.eventWriter, null, 2)}</pre></section>
          <section><header>{t('runtime.modelProviderMetrics')}</header><pre>{JSON.stringify(props.modelProvider, null, 2)}</pre></section>
          <section><header>{t('runtime.contextCapacityMetrics')}</header><pre>{JSON.stringify(props.contextCapacity, null, 2)}</pre></section>
        </div>
      </details>
      <section className={`projection-audit ${props.projectionAudit?.matches === false ? 'failed' : ''}`}>
        <header>
          <span>
            {props.projectionAudit?.matches === false ? <TriangleAlert size={16} /> : <CheckCircle2 size={16} />}
            <strong>{t('runtime.projectionAudit')}</strong>
            <small>{t('runtime.projectionAuditHint')}</small>
          </span>
          <button type="button" disabled={props.auditingProjection} onClick={props.onAuditProjection}>
            <RefreshCw className={props.auditingProjection ? 'spin' : ''} size={13} />
            {props.auditingProjection ? t('runtime.auditingProjection') : t('runtime.runProjectionAudit')}
          </button>
        </header>
        {props.projectionAudit ? (
          <dl>
            <dt>{t('runtime.auditResult')}</dt><dd>{props.projectionAudit.matches ? t('runtime.auditMatches') : t('runtime.auditMismatch')}</dd>
            <dt>{t('runtime.auditRevisions')}</dt><dd>Event Replay r{props.projectionAudit.replayed_event_revision} · Projection r{props.projectionAudit.projection_revision ?? '—'} · Snapshot r{props.projectionAudit.snapshot_revision ?? '—'}</dd>
            <dt>{t('runtime.auditScanned')}</dt><dd>{props.projectionAudit.events_scanned} / {props.projectionAudit.incremental_transactions_scanned ?? '—'}</dd>
            <dt>{t('runtime.auditLatency')}</dt><dd>{props.projectionAudit.full_replay_micros} / {props.projectionAudit.incremental_replay_micros ?? '—'} / {props.projectionAudit.projection_validation_micros} μs</dd>
          </dl>
        ) : <p>{t('runtime.projectionAuditNotRun')}</p>}
      </section>
      <div className="runtime-boundary-note"><Database size={16} /><span><strong>{t('runtime.boundaryTitle')}</strong><small>{t('runtime.boundaryDescription')}</small></span></div>
        </div>
      </details>
    </section>
  )
}
