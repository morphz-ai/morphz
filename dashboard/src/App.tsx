import { mergeJobPage } from './app/jobPage'
import { resolveReasoningEffort, type ReasoningEffortSetting } from './app/reasoning'
import { CommentDiscussionPanel, CommentDiscussionMarks } from './components/CommentDiscussions'
import { StreamStatus } from './components/StreamStatus'
import { useCommentDiscussions } from './components/useCommentDiscussions'
import {observeTextPopover,positionTextPopover} from '../../application/packages/core/src/text-popover-layout'
import { sessionReadPlan } from './app/sessionReadPlan'
import { shouldAutoFocusTextInput, shouldSubmitOnEnter } from './app/dashboardViewport'
import { isPinnedToBottom, shouldShowJumpToLatest } from './app/conversationScroll'
import { readDirectoryPage, readNavigationHead, mergeDirectoryPage } from './app/directoryPage'
import { memo, startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react'
import type { CSSProperties, RefObject } from 'react'
import { useTranslation } from 'react-i18next'
import { BrandMark } from './BrandMark'
import {
  attemptMeasurementsPath, contextCapacityPresentation, ContextUsageProjection,
  contextUsageSnapshot, formatContextCapacity, latestContextUsage,
  requestedInputTokens, usageRecordsPath, type ContextUsage,
} from '../../application/packages/core/src/context-usage'
import { objectiveIsTerminal } from '../../sdk/typescript/src/runtime-state'
import type { TFunction } from 'i18next'
import ReactMarkdown from 'react-markdown'
import { SessionIoMessage } from './components/SessionIoMessage'
import { MessageMarkdown as MarkdownBody } from './components/MessageMarkdown'
import { inspectIoMessage } from './app/sessionIo'
import remarkGfm from 'remark-gfm'
import remarkBreaks from 'remark-breaks'
import { useLocation, useNavigate } from 'react-router-dom'
import {
  ArrowDown,
  ArrowLeft,
  Archive,
  Bell,
  Bot,
  BookOpen,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  CircleDot,
  Clock3,
  Cloud,
  Columns2,
  Copy,
  Database,
  Eye,
  Filter,
  FileText,
  GitBranch,
  Gauge,
  Globe,
  KeyRound,
  Layers3,
  ListTree,
  LoaderCircle,
  LockKeyhole,
  MessageSquare,
  MessageSquarePlus,
  MessageSquareText,
  Maximize2,
  Minimize2,
  Monitor,
  Moon,
  Palette,
  PanelRightClose,
  PanelRightOpen,
  Pause,
  Paperclip,
  Pencil,
  Play,
  Plus,
  Radio,
  Router,
  RefreshCw,
  Search,
  Send,
  Server,
  SlidersHorizontal,
  Square,
  Sun,
  Trash2,
  UserRound,
  X,
} from 'lucide-react'
import './App.css'
import { nextDashboardLanguage, persistDashboardLanguage } from './i18n/language'
import { selectOperatorReturnSession, type PrincipalScopeLocation } from './principalScope'
import {
  createLiveModelState,
  findReasoningSummaryChainForPayload,
  isModelStreamEvent,
  liveReasoningSummaryText,
  modelStreamReducer,
  readReasoningSummaryPreference,
  reasoningSummaryStorageKey,
  selectDurableReasoningSummaries,
  selectReasoningContinuationSummaries,
  visibleLiveModelAttempts,
  type LiveModelAttempt,
  type ModelAttemptStateItem,
  type ModelStreamBatchItem,
} from './modelStream'
import {
  attentionDeliveryKey,
  attentionJobKey,
  actionableSchedulerJobs,
  mergeSchedulerCurrentAndHistory,
  appendSchedulerCollectionPage,
  appendSchedulerHistoryPage,
  pendingHumanApprovalEntries,
  pendingHumanApprovals,
  schedulerApprovalAnomalies,
  schedulerAttentionJobs,
  schedulerDetailsTruncated,
  schedulerScheduleInventory,
  threadCarriesExecution,
  threadJobCount,
  threadNeedsControlVisibility,
  retryableDialogueThread,
} from './scheduler/model'
import { findTurnSettlement } from './turnSettlement'
import { requiresInitialProviderSetup, resolveSelectedModelOption } from './app/modelSelection'
import { buildOptimisticMessageRequest, mergeConversationTimeline, reconcileOptimisticMessages } from './app/optimisticMessages'
import { canSteerThread, threadAssignment, threadDestination, objectiveReplyDestination, type InputDestination, type InputSelection } from './app/steering'
import { SteeringTarget } from './pages/SteeringTarget'
import { currentQuestion, questionAnswerAccepted } from './app/userInput'
import { UserInputDialogHost, type UserInputDialogHandle } from './components/UserInputDialogHost'
import { UserInputPreview } from './components/UserInputPreview'
import { ObjectiveSteeringButton } from './pages/ObjectiveSteeringButton'
import {
  clearSessionDraft,
  createDraftClientMessageId,
  readSessionDraft,
  writeSessionDraft,
  type DraftAttachmentStatus,
  type PersistedDraftAttachment,
} from './app/sessionDraft'
import {
  accentThemes,
  initialAccentTheme,
  initialAppearanceMode,
  initialSystemPrefersDark,
  resolveAppearanceMode,
  type AccentTheme,
  type AppearanceMode,
} from './app/themePreferences'
import {
  insertSessionMention,
  rankSessionReferenceCandidates,
  sessionMentionAt,
  type SessionMentionRange,
  type SessionReferenceCandidate,
} from './app/sessionReferences'
import type {
  ApprovalDecision,
  ApprovalRecord,
  ScheduleRecord,
  SchedulerJobSnapshot,
  SchedulerSnapshot,
  SchedulerThreadSnapshot,
  ObjectiveRecord,
  SchedulerThreadGroupSnapshot,
  ThreadDetailResponse,
  ThreadActivationRecord,
  ThreadSignalRecord,
  ThreadRecord,
} from './scheduler/types'
import {
  dashboardPath,
  observesExactModelRequests,
  sessionStreamNeedsBodies,
  parseDashboardRoute,
  threadPath,
  type CognitionView,
  type DashboardView,
} from './app/routes'
import { EventHistoryPage } from './pages/EventHistoryPage'
import type { EventHistoryFilters } from './pages/EventHistoryPage'
import { CredentialsPage } from './pages/CredentialsPage'
import { ProvidersPage } from './pages/ProvidersPage'
import { RuntimeFailureDetails } from './components/RuntimeFailureDetails'
import { OverviewPage } from './pages/OverviewPage'
import {
  RuntimeOverviewPage,
  type RuntimeOverview,
  type RuntimeOverviewObjective,
  type RuntimeOverviewThread,
} from './pages/RuntimeOverviewPage'
import { RuntimePage } from './pages/RuntimePage'
import type { CapabilityDeltaSummary, CapabilityLeaseSummary, CloudSandboxStatus, EdgePairingCommandReceipt } from './pages/RuntimePage'
import { ThreadCausalCard } from './pages/ThreadCausalCard'
import { CORE_HTTP_URL, CORE_WS_URL } from './api/deployment'
import { DashboardApiError } from './api/client'
import { DASHBOARD_API } from './api/runtime'
import { submitThreadControl } from './app/threadControl'
import { visibleReads } from './app/visibleReads'
import { objectiveControlReceipt } from './app/objectiveControl'
import { eventHistoryInvalidatedByTopic,
  invalidatedQueriesForTopic,
  type AuthoritativeQuery,
} from './app/invalidation'
import { copyTextToClipboard } from './utils/clipboard'
import {
  autoTintDimension,
  buildObjectiveLineageIndex,
  reconcileTintSlots,
  tintIdForLineage,
  toneForSlot,
  type CausalLineage,
  type ObjectiveLineageIndex,
  type TintDimension,
} from './app/objectiveLineage'

import {
  assistantToolCalls,
  compactTokens,
  conversationEventKind,
  conversationEventLane,
  delegatedContextIds,
  formatAgo,
  formatLocalRfc3339,
  formatTime,
  shortId,
  statusLabel,
  summarizeToolCall,
  threadKindLabel,
  newestConversationEventsForLane,
  objectiveDisplayStatus,
  objectiveWaitRepresentsExecution,
  selectActiveContextPressure,
  selectConversationEvents,
  extractAssistantCallAnnotations,
  type AssistantCallAnnotations,
  type ConversationWindowLane,
} from './app/presentation'
import {
  buildExecutionTargetLabelMap,
  buildToolTimeline,
  executionTargetLabel,
  filterRevokedEdgeTargets,
  isCloudSandboxTarget,
  isLocalExecutionTargetReady,
  nextCloudSandboxSleepCheckAtMs,
  resolveCloudSandboxPhase,
  resolveExecutionTargetStatus,
  toolCallTargetIds,
  type ExecutionTargetPresentationStatus,
  type ToolTimelineItem,
} from './app/executionTools'
import { prettyPrintSExpression } from './app/sexpr'

/**
 * Resolves the colour for one causal id. Slots are allocated per live entity
 * rather than hashed, so this is handed down instead of recomputed per call
 * site: every surface has to agree on what a colour means.
 */
type TintStyleResolver = (id: string | undefined) => CSSProperties | undefined

function CausalIdentifierBadges({
  lineage,
  t,
  tintStyleFor,
}: {
  lineage: CausalLineage
  t: TFunction
  tintStyleFor: TintStyleResolver
}) {
  if (lineage.threadIds.length === 0 && lineage.objectiveIds.length === 0) return null
  return (
    <div className="message-causal-identifiers" aria-label={t('conversation.lineage.title')}>
      {lineage.threadIds.map(threadId => (
        <span
          className="causal-identifier thread"
          key={`thread-${threadId}`}
          style={tintStyleFor(threadId)}
          title={threadId}
        >
          <GitBranch size={10} />
          <b>{t('conversation.lineage.thread')}</b>
          <code>{shortId(threadId, 18)}</code>
        </span>
      ))}
      {lineage.objectiveIds.map(objectiveId => (
        <span
          className="causal-identifier objective"
          key={`objective-${objectiveId}`}
          style={tintStyleFor(objectiveId)}
          title={objectiveId}
        >
          <i aria-hidden="true" />
          <b>{t('conversation.lineage.objective')}</b>
          <code>{shortId(objectiveId, 18)}</code>
        </span>
      ))}
    </div>
  )
}

export function MessageThreadReference({
  snapshot,
  objectiveIds,
  tintStyleFor,
  targetLabels,
  loadJobs,
  onOpen,
  t,
}: {
  snapshot: SchedulerThreadSnapshot
  objectiveIds: string[]
  tintStyleFor: TintStyleResolver
  targetLabels?: ReadonlyMap<string, string>
  loadJobs?: (contextId: string, threadId: string) => Promise<SchedulerJobSnapshot[]>
  onOpen: () => void
  t: TFunction
}) {
  const referenceRef = useRef<HTMLDivElement>(null)
  const toolchainRef = useRef<HTMLElement>(null)
  const toolchainHideTimerRef = useRef<number | null>(null)
  const inFlightKeyRef = useRef('')
  const mountedRef = useRef(true)
  const inlineJobs = snapshot.activations
    .flatMap((activation, activationIndex) => activation.jobs.map((job, jobIndex) => ({
      snapshot: job,
      order: activationIndex * 10_000 + jobIndex,
    })))
    .sort((left, right) => left.snapshot.job.created_at.localeCompare(right.snapshot.job.created_at) || left.order - right.order)
  const snapshotJobCount = Math.max(inlineJobs.length, threadJobCount(snapshot))
  const cacheKey = `${snapshot.thread.id}:${snapshot.thread.revision}:${snapshot.thread.updated_at}:${snapshotJobCount}:${snapshot.phase}`
  const [loadedJobsState, setLoadedJobsState] = useState<{ threadId: string; key: string; jobs: SchedulerJobSnapshot[] } | null>(null)
  const [loadingJobs, setLoadingJobs] = useState(false)
  const [loadJobsError, setLoadJobsError] = useState('')
  const jobs = inlineJobs.length > 0
    ? inlineJobs
    : (loadedJobsState?.threadId === snapshot.thread.id
        ? [...loadedJobsState.jobs]
            .sort((left, right) => left.job.created_at.localeCompare(right.job.created_at) || left.job.id.localeCompare(right.job.id))
            .map((job, order) => ({ snapshot: job, order }))
        : [])
  const totalJobCount = Math.max(jobs.length, snapshotJobCount)
  const displayState = snapshot.phase === 'idle' ? snapshot.thread.lifecycle : snapshot.phase
  const previewId = `thread-tool-chain-${snapshot.thread.id.replace(/[^a-zA-Z0-9_-]/g, '-')}`
  // Only ids of the dimension in effect hold a slot, so at most one of these
  // resolves and the card needs no knowledge of which dimension that is.
  const threadTint = tintStyleFor(snapshot.thread.id) ?? tintStyleFor(objectiveIds[0])

  const cancelToolchainHide = () => {
    if (toolchainHideTimerRef.current === null) return
    window.clearTimeout(toolchainHideTimerRef.current)
    toolchainHideTimerRef.current = null
  }

  const hideToolchain = () => {
    cancelToolchainHide()
    const toolchain = toolchainRef.current
    if (!toolchain?.matches(':popover-open')) return
    toolchain.hidePopover()
    toolchain.classList.remove('is-positioned')
  }

  const scheduleToolchainHide = () => {
    cancelToolchainHide()
    toolchainHideTimerRef.current = window.setTimeout(hideToolchain, 120)
  }

  const positionToolchain = () => {
    const reference = referenceRef.current
    const toolchain = toolchainRef.current
    if (!reference || !toolchain) return

    if (!toolchain.matches(':popover-open')) toolchain.showPopover()
    toolchain.classList.remove('is-positioned')
    toolchain.style.setProperty('--thread-toolchain-list-max-height', '260px')

    const anchor = reference.getBoundingClientRect()
    const scrollBoundary = reference.closest('.view-frame')?.getBoundingClientRect()
    const boundaryTop = Math.max(12, (scrollBoundary?.top ?? 0) + 10)
    const boundaryBottom = Math.min(window.innerHeight - 12, (scrollBoundary?.bottom ?? window.innerHeight) - 10)
    const gap = 9
    const availableAbove = Math.max(0, anchor.top - boundaryTop - gap)
    const availableBelow = Math.max(0, boundaryBottom - anchor.bottom - gap)
    const naturalHeight = toolchain.scrollHeight
    const placement = availableBelow >= naturalHeight || availableBelow > availableAbove ? 'below' : 'above'
    const availableHeight = placement === 'below' ? availableBelow : availableAbove
    const headerHeight = toolchain.querySelector(':scope > header')?.getBoundingClientRect().height ?? 0
    const footerHeight = toolchain.querySelector(':scope > footer')?.getBoundingClientRect().height ?? 0
    const listMaxHeight = Math.max(42, Math.min(260, availableHeight - headerHeight - footerHeight - 2))
    toolchain.style.setProperty('--thread-toolchain-list-max-height', `${listMaxHeight}px`)

    const measured = toolchain.getBoundingClientRect()
    const top = placement === 'below'
      ? Math.min(anchor.bottom + gap, boundaryBottom - measured.height)
      : Math.max(boundaryTop, anchor.top - gap - measured.height)
    const left = Math.min(
      Math.max(12, anchor.right - measured.width),
      window.innerWidth - measured.width - 12,
    )
    toolchain.style.top = `${Math.max(boundaryTop, top)}px`
    toolchain.style.left = `${Math.max(12, left)}px`
    toolchain.dataset.placement = placement
    toolchain.classList.add('is-positioned')
  }

  const ensureToolchainJobs = () => {
    if (inlineJobs.length > 0 || !loadJobs || totalJobCount === 0) return
    if (inFlightKeyRef.current === cacheKey) return
    const cached = loadedJobsState?.key === cacheKey ? loadedJobsState.jobs : null
    if (cached && cached.every(item => !['queued', 'running', 'waiting_approval'].includes(item.job.status))) {
      return
    }
    const requestKey = cacheKey
    inFlightKeyRef.current = requestKey
    setLoadingJobs(true)
    setLoadJobsError('')
    void loadJobs(snapshot.thread.context_id, snapshot.thread.id)
      .then(fetched => {
        if (!mountedRef.current) return
        setLoadedJobsState({ threadId: snapshot.thread.id, key: requestKey, jobs: fetched })
        setLoadingJobs(false)
        window.requestAnimationFrame(() => {
          if (mountedRef.current && toolchainRef.current?.matches(':popover-open')) {
            positionToolchain()
          }
        })
      })
      .catch(reason => {
        if (!mountedRef.current) return
        setLoadingJobs(false)
        setLoadJobsError(reason instanceof Error ? reason.message : String(reason))
      })
      .finally(() => {
        if (inFlightKeyRef.current === requestKey) {
          inFlightKeyRef.current = ''
        }
      })
  }

  const showToolchain = () => {
    cancelToolchainHide()
    ensureToolchainJobs()
    positionToolchain()
  }

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      cancelToolchainHide()
    }
  }, [])

  useEffect(() => {
    if (inlineJobs.length > 0 || totalJobCount === 0) return
    if (!toolchainRef.current?.matches(':popover-open')) return
    ensureToolchainJobs()
  }, [cacheKey, inlineJobs.length, totalJobCount, snapshot.thread.id])

  return (
    <div
      ref={referenceRef}
      className={`message-thread-reference phase-${snapshot.phase} ${threadTint ? 'objective-tinted' : ''}`}
      style={threadTint}
      onPointerEnter={showToolchain}
      onPointerLeave={scheduleToolchainHide}
      onFocusCapture={showToolchain}
      onBlurCapture={event => {
        const nextTarget = event.relatedTarget
        if (nextTarget instanceof Node && (referenceRef.current?.contains(nextTarget) || toolchainRef.current?.contains(nextTarget))) return
        scheduleToolchainHide()
      }}
      onKeyDownCapture={event => {
        if (event.key === 'Escape') hideToolchain()
      }}
    >
      <button
        className="message-thread-capsule"
        type="button"
        onClick={onOpen}
        aria-describedby={previewId}
        aria-label={`${threadKindLabel(snapshot.thread.kind, t)} · ${shortId(snapshot.thread.id, 18)} · ${statusLabel(displayState, t)} · ${t('conversation.threadJobs', { count: totalJobCount })}`}
      >
        <span className="message-thread-mark" aria-hidden="true"><GitBranch size={13} /></span>
        <span className="message-thread-copy">
          <strong>{threadKindLabel(snapshot.thread.kind, t)}</strong>
          <small><i className={`thread-state-dot ${displayState}`} />{statusLabel(displayState, t)} · {t('conversation.threadJobs', { count: totalJobCount })}</small>
          {objectiveIds.length > 0 && (
            <em className="message-thread-objective" title={objectiveIds.join(', ')}>
              {t('conversation.lineage.objective')} · {shortId(objectiveIds[0], 18)}{objectiveIds.length > 1 ? ` +${objectiveIds.length - 1}` : ''}
            </em>
          )}
        </span>
        <code title={snapshot.thread.id}>{shortId(snapshot.thread.id, 18)}</code>
        <ChevronRight className="message-thread-open" size={13} aria-hidden="true" />
      </button>

      <aside
        ref={toolchainRef}
        className="message-thread-toolchain"
        id={previewId}
        role="tooltip"
        popover="auto"
        onPointerEnter={cancelToolchainHide}
        onPointerLeave={scheduleToolchainHide}
      >
        <header>
          <span><GitBranch size={12} />{t('conversation.threadToolChain')}</span>
          <small>{t('conversation.threadJobs', { count: totalJobCount })}</small>
        </header>
        {jobs.length > 0 ? (
          <ol>
            {jobs.map(({ snapshot: jobSnapshot }) => {
              const { job } = jobSnapshot
              const summary = summarizeToolCall(job.tool_name, JSON.stringify(job.request), t)
              const failed = job.status === 'failed' || job.status === 'lost'
              const targetLabel = job.target_id && job.target_id !== 'target-default'
                ? targetLabels?.get(job.target_id)
                  ?? (job.target_id.startsWith('target-ssh-') ? 'SSH' : shortId(job.target_id, 18))
                : undefined
              return (
                <li className={job.status} key={job.id}>
                  <span className="toolchain-step" aria-hidden="true">
                    {job.status === 'running'
                      ? <LoaderCircle size={11} />
                      : job.status === 'succeeded'
                        ? <Check size={11} />
                        : failed
                          ? <X size={11} />
                          : <CircleDot size={10} />}
                  </span>
                  <span className="toolchain-copy">
                    <strong>{summary.title}</strong>
                    <small>{targetLabel ? `${targetLabel} · ` : ''}{summary.target || shortId(job.id, 16)}</small>
                  </span>
                  <em>{statusLabel(job.status, t)}</em>
                </li>
              )
            })}
          </ol>
        ) : (
          <p>{loadingJobs ? t('conversation.threadToolChainLoading') : (loadJobsError || t('conversation.threadToolChainEmpty'))}</p>
        )}
        <footer>{t('conversation.threadToolChainHint')}</footer>
      </aside>
    </div>
  )
}

type ContextInspectTab = 'encoding' | 'attribution' | 'messages' | 'tools' | 'mind' | 'inbox' | 'metadata'

interface AppDialogBase {
  id: number
  title: string
  description?: string
  confirmLabel: string
  cancelLabel: string
  tone?: 'default' | 'danger'
  returnFocus: HTMLElement | null
}

interface AppConfirmDialog extends AppDialogBase {
  kind: 'confirm'
  resolve: (confirmed: boolean) => void
}

interface AppPromptDialog extends AppDialogBase {
  kind: 'prompt'
  defaultValue: string
  inputLabel: string
  allowEmpty?: boolean
  multiline?: boolean
  placeholder?: string
  resolve: (value: string | null) => void
}

type AppDialogRequest = AppConfirmDialog | AppPromptDialog

interface AttentionAcknowledgement {
  event_id: string
  event_sequence: number
  context_id: string
  key: string
  source_kind: string
  source_id: string
  source_revision: number
  acknowledged_by: string
  rationale?: string
  acknowledged_at: string
}

interface AttentionAcknowledgementsPage {
  acknowledgements?: AttentionAcknowledgement[]
  latest_sequence?: number
  has_more?: boolean
}

function initialShowReasoningSummary(): boolean {
  try {
    return readReasoningSummaryPreference(window.localStorage)
  } catch {
    return false
  }
}

function initialObjectiveTintEnabled(): boolean {
  return initialBooleanPreference('morphz.dashboard.objectiveTint', false)
}

function initialTintDimension(): TintDimension {
  try {
    return window.localStorage.getItem('morphz.dashboard.tintDimension') === 'thread'
      ? 'thread'
      : 'objective'
  } catch {
    return 'objective'
  }
}

function initialTintDimensionChosen(): boolean {
  return initialBooleanPreference('morphz.dashboard.tintDimensionChosen', false)
}

function initialBooleanPreference(key: string, fallback: boolean): boolean {
  try {
    const saved = window.localStorage.getItem(key)
    if (saved === 'true') return true
    if (saved === 'false') return false
  } catch {
    // Storage can be unavailable in privacy-restricted browser contexts.
  }
  return fallback
}

type ConversationLayout = 'merged' | 'split'
type ConversationMobileLane = 'dialogue' | 'execution'
interface MessageWindowState {
  sessionId: string
  merged: number
  dialogue: number
  execution_output: number
}

interface PendingScrollRestore {
  lane: ConversationWindowLane
  previousHeight: number
}

function freshMessageWindow(sessionId = ''): MessageWindowState {
  return {
    sessionId,
    merged: MESSAGE_PAGE_SIZE,
    dialogue: MESSAGE_PAGE_SIZE,
    execution_output: MESSAGE_PAGE_SIZE,
  }
}

function initialConversationLayout(): ConversationLayout {
  try {
    const saved = window.localStorage.getItem('morphz.dashboard.conversationLayout')
    if (saved === 'merged' || saved === 'split') return saved
  } catch {
    // Storage can be unavailable in privacy-restricted browser contexts.
  }
  return 'merged'
}

function useStoredDisclosure(key: string, fallback: boolean) {
  const [open, setOpen] = useState(() => initialBooleanPreference(key, fallback))

  useEffect(() => {
    try {
      window.localStorage.setItem(key, String(open))
    } catch {
      // The disclosure remains usable for the current page lifetime.
    }
  }, [key, open])
  return [open, setOpen] as const
}

const MESSAGE_PAGE_SIZE = 100
const MODEL_STREAM_RENDER_INTERVAL_MS = 50
const SCHEDULER_HISTORY_PAGE_SIZE = 60
const DIALOGUE_ACTIVITY_HISTORY_LIMIT = 12
const CONTEXT_READER_HIGHLIGHT_TOKEN_LIMIT = 16_000

function MarkdownInline({ children }: { children: string }) {
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm, remarkBreaks]}
      allowedElements={['a', 'strong', 'em', 'del', 'code', 'br']}
      unwrapDisallowed
      components={{
        p: ({ children }) => <>{children}</>,
        a: ({ href, children }) => <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>,
      }}
    >
      {children}
    </ReactMarkdown>
  )
}

export function AppDialog({
  request,
  onResolve,
}: {
  request: AppDialogRequest
  onResolve: (value: boolean | string | null) => void
}) {
  const [value, setValue] = useState(request.kind === 'prompt' ? request.defaultValue : '')
  const inputRef = useRef<HTMLInputElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const confirmRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (request.kind === 'prompt') {
      const field = request.multiline ? textareaRef.current : inputRef.current
      field?.focus()
      field?.select()
    } else if (request.tone === 'danger') {
      cancelRef.current?.focus()
    } else {
      confirmRef.current?.focus()
    }
  }, [request])

  const cancel = () => onResolve(request.kind === 'confirm' ? false : null)
  const confirm = () => {
    if (request.kind === 'prompt') {
      const normalized = value.trim()
      if (!normalized && !request.allowEmpty) return
      onResolve(normalized)
      return
    }
    onResolve(true)
  }

  return (
    <div
      className="app-dialog-backdrop"
      onMouseDown={event => {
        if (event.target === event.currentTarget) cancel()
      }}
      onKeyDown={event => {
        event.stopPropagation()
        if (event.key === 'Escape') {
          event.preventDefault()
          cancel()
        } else if (
          event.key === 'Enter'
          && !(event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)
          && request.kind === 'prompt'
          && !(event.target instanceof Element && event.target.closest('button'))
          && (!request.multiline || event.metaKey || event.ctrlKey)
        ) {
          event.preventDefault()
          confirm()
        }
      }}
    >
      <section
        aria-describedby={request.description ? `app-dialog-description-${request.id}` : undefined}
        aria-labelledby={`app-dialog-title-${request.id}`}
        aria-modal="true"
        className={`app-dialog ${request.tone === 'danger' ? 'is-danger' : ''}`}
        role="dialog"
      >
        <header>
          <div>
            <small>MORPHZ</small>
            <h2 id={`app-dialog-title-${request.id}`}>{request.title}</h2>
          </div>
          <button type="button" aria-label={request.cancelLabel} onClick={cancel}><X size={16} /></button>
        </header>
        {request.description && (
          <p
            id={`app-dialog-description-${request.id}`}
            tabIndex={0}
            onKeyDown={event => {
              if (
                event.defaultPrevented || event.nativeEvent.isComposing
                || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
                || (event.key !== 'Home' && event.key !== 'End')
              ) return
              const description = event.currentTarget
              const end = description.scrollHeight - description.clientHeight
              if (end <= 0) return
              // Keep keyboard navigation in the description on every platform,
              // without allowing the browser to scroll the modal/page instead.
              event.preventDefault()
              description.scrollTop = event.key === 'Home' ? 0 : end
            }}
          >{request.description}</p>
        )}
        {request.kind === 'prompt' && (
          <label>
            <span>{request.inputLabel}</span>
            {request.multiline ? (
              <textarea
                ref={textareaRef}
                rows={8}
                value={value}
                placeholder={request.placeholder}
                onChange={event => setValue(event.target.value)}
              />
            ) : (
              <input
                ref={inputRef}
                autoComplete="off"
                value={value}
                placeholder={request.placeholder}
                onChange={event => setValue(event.target.value)}
              />
            )}
          </label>
        )}
        <footer>
          <button ref={cancelRef} type="button" onClick={cancel}>{request.cancelLabel}</button>
          <button
            ref={confirmRef}
            className={request.tone === 'danger' ? 'danger' : 'primary'}
            disabled={request.kind === 'prompt' && !request.allowEmpty && !value.trim()}
            type="button"
            onClick={confirm}
          >
            {request.confirmLabel}
          </button>
        </footer>
      </section>
    </div>
  )
}

interface SExpressionReaderRequest {
  source: string
  eyebrow: string
  title: string
  description: string
  badge: string
  badgeTone: 'exact' | 'current'
  notice: string
  closeLabel: string
}

const SExpressionReader = memo(function SExpressionReader({
  request,
  onClose,
  t,
}: {
  request: SExpressionReaderRequest
  onClose: () => void
  t: TFunction
}) {
  const closeRef = useRef<HTMLButtonElement>(null)
  const [copied, setCopied] = useState(false)
  const pretty = useMemo(() => prettyPrintSExpression(request.source), [request.source])
  const highlighted = pretty.tokens.length <= CONTEXT_READER_HIGHLIGHT_TOKEN_LIMIT

  useEffect(() => {
    closeRef.current?.focus()
  }, [])

  const copy = () => {
    void copyTextToClipboard(pretty.text)
      .then(() => {
        setCopied(true)
        window.setTimeout(() => setCopied(false), 1400)
      })
      .catch(() => setCopied(false))
  }

  return (
    <div
      className="app-dialog-backdrop sexpr-reader-backdrop"
      onMouseDown={event => {
        if (event.target === event.currentTarget) onClose()
      }}
      onKeyDown={event => {
        event.stopPropagation()
        if (event.key === 'Escape') {
          event.preventDefault()
          onClose()
        }
      }}
    >
      <section
        aria-labelledby="sexpr-reader-title"
        aria-modal="true"
        className="sexpr-reader"
        role="dialog"
      >
        <header>
          <div>
            <small>{request.eyebrow}</small>
            <h2 id="sexpr-reader-title">{request.title}</h2>
            <p>{request.description}</p>
          </div>
          <div className="sexpr-reader-actions">
            <button type="button" onClick={copy}>
              {copied ? <Check size={14} /> : <Copy size={14} />}
              {copied ? t('sexprReader.copied') : t('sexprReader.copy')}
            </button>
            <button
              ref={closeRef}
              className="sexpr-reader-close"
              type="button"
              aria-label={request.closeLabel}
              onClick={onClose}
            >
              <X size={16} />
            </button>
          </div>
        </header>
        <div className="sexpr-reader-meta">
          <span className={request.badgeTone}>{request.badge}</span>
          <span>
            {pretty.valid
              ? highlighted
                ? t('sexprReader.highlighted')
                : t('sexprReader.formatOnly')
              : t('sexprReader.invalid')}
          </span>
        </div>
        <pre className={highlighted ? 'is-highlighted' : ''}>
          {highlighted
            ? pretty.tokens.map((token, index) => token.kind === 'whitespace'
              ? token.text
              : <span className={`sexpr-token ${token.kind}`} key={`${index}-${token.kind}`}>{token.text}</span>)
            : pretty.text}
        </pre>
        <footer>{request.notice}</footer>
      </section>
    </div>
  )
})

const ReasoningSummaryBlock = memo(function ReasoningSummaryBlock({
  summary,
  live,
  open,
  onOpenChange,
  title,
  liveLabel,
  persistedLabel,
}: {
  summary: string
  live: boolean
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  liveLabel: string
  persistedLabel: string
}) {
  if (!summary.trim()) return null
  return (
    <details
      className="reasoning-summary"
      open={open}
      onToggle={event => {
        const nextOpen = event.currentTarget.open
        if (nextOpen !== open) onOpenChange(nextOpen)
      }}
    >
      <summary>
        <FileText size={13} />
        <span>{title}</span>
        <small>{live ? liveLabel : persistedLabel}</small>
      </summary>
      {open && (
        <div className="reasoning-summary-body">
          <ReactMarkdown
            remarkPlugins={[remarkGfm, remarkBreaks]}
            components={{ a: ({ href, children }) => <a href={href} target="_blank" rel="noopener noreferrer">{children}</a> }}
          >
            {summary}
          </ReactMarkdown>
        </div>
      )}
    </details>
  )
})

interface AgentRecord {
  id: string
  title: string
  status: string
  root_context_id: string
}

interface ContextRecord {
  id: string
  agent_id: string
  title: string
  status: string
}

interface ContextTokenBudget {
  context_id: string
  requested_hard_token_limit?: number | null
  effective_hard_token_limit: number
  soft_token_limit: number
  maintenance_reserve_tokens: number
  critical_token_limit: number
  token_budget_revision: number
  provider?: string | null
  model: string
  physical_prompt_token_limit: number
  physical_context_window_tokens?: number | null
  max_output_tokens?: number | null
  capacity_source: string
}

function budgetCapacity(budget: ContextTokenBudget | null, used: number | null = null) {
  return contextCapacityPresentation({
    inputTokens: budget?.effective_hard_token_limit ?? null,
    physicalInputTokens: budget?.physical_prompt_token_limit ?? null,
    windowTokens: budget?.physical_context_window_tokens ?? null,
    outputTokens: budget?.max_output_tokens ?? null,
  }, used)
}

function contextBudgetK(budget: ContextTokenBudget): string {
  return budget.requested_hard_token_limit == null ? ''
    : String((budget.requested_hard_token_limit + budgetCapacity(budget).reservedTokens) / 1024)
}

interface ContextCapabilityBinding {
  context_id: string
  capability_id: string
  enabled: boolean
  revision: number
  updated_at?: string | null
  feature?: {
    name: string
    cargo_feature: string
    summary: string
    compiled: boolean
    enabled: boolean
    available: boolean
  } | null
}

interface CoordinationModelProfile {
  route: string
  label: string
  physical_models?: string[]
  supported_reasoning_efforts?: string[] | null
  context_window?: number | null
  max_output_tokens?: number | null
}

interface CoordinationParticipant {
  authority_id: string
  agent_id: string
  context_id: string
  session_id: string
  capabilities: string[]
  model_profiles: CoordinationModelProfile[]
  default_model: { route?: string | null; reasoning_effort?: string | null }
}

type CoordinationAssignmentStatus =
  | 'queued'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'interrupted'

interface CoordinationAssignment {
  id: string
  external_id: string
  context_id: string
  session_id: string
  role: string
  request_id?: string | null
  objective_id?: string | null
  counterparty_id?: string | null
  summary: string
  status: CoordinationAssignmentStatus
  status_reason?: string | null
  lease_expires_at: string
  updated_at: string
}

interface CognitiveCoordinationStatus {
  available: boolean
  active_assignments: number
  assignments?: CoordinationAssignment[]
  local?: {
    participant: CoordinationParticipant
    operations: string[]
    issued_at: string
    expires_at: string
  } | null
  peers: Array<{
    authority_id: string
    base_url: string
    enabled: boolean
    healthy: boolean
    latency_ms?: number | null
    participant?: CoordinationParticipant | null
    error?: string | null
    checked_at: string
  }>
}

interface SessionRecord {
  id: string
  agent_id: string
  context_id: string
  parent_session_id?: string
  title: string
  status: 'active' | 'archived'
  model_alias?: string | null
  reasoning_effort?: ReasoningEffortSetting | null
  permission_mode?: PermissionModeSetting | null
  sandbox_mode?: SandboxModeSetting | null
  default_target_id?: string | null
  context_sharing?: 'shared' | 'isolated'
  attention_state?: string
  attention_revision?: number
  attention_reason?: string
  attention_changed_at?: string
  mount_kind?: string
  created_at: string
  updated_at: string
  last_activity_at: string
}

interface PrincipalDirectoryEntry {
  principal: {
    id: string
    provider_id: string
    assurance: string
    display_name?: string
    created_at: string
    updated_at: string
  }
  session_count: number
  active_session_count: number
  context_count: number
  last_activity_at?: string
}

interface PrincipalDirectoryPage {
  entries: PrincipalDirectoryEntry[]
  next_cursor?: string
}

function scopedSessionReadPath(path: string, principalId?: string): string {
  if (!principalId) return path
  return `${path}${path.includes('?') ? '&' : '?'}principal_id=${encodeURIComponent(principalId)}`
}

export function ConversationReadError({ message, onRetry }: { message: string; onRetry: () => void }) {
  const { t } = useTranslation()
  return (
    <div className="empty-state conversation-empty" role="alert">
      <strong>{t('conversation.loadFailed')}</strong>
      <span>{message}</span>
      <button className="empty-action" type="button" onClick={onRetry}>
        <RefreshCw size={13} /> {t('conversation.retryLoading')}
      </button>
    </div>
  )
}

type SandboxModeSetting = 'workspace-write' | 'danger-full-access'
type PermissionModeSetting = 'request_approval' | 'auto_review' | 'full_access' | 'custom'

function isPermissionModeSetting(value: unknown): value is PermissionModeSetting {
  return value === 'request_approval'
    || value === 'auto_review'
    || value === 'full_access'
    || value === 'custom'
}

interface InferenceModelOption {
  id: string
  label: string
  physical_models: string[]
  aliases?: string[]
  supported_reasoning_efforts?: ReasoningEffortSetting[]
  source: 'configured' | 'manual'
}

interface RuntimeStatus {
  generated_at: string
  started: boolean
  uptime_seconds: number
  recovery: {
    preserved_execution_jobs: number
    requeued_execution_jobs: number
    lost_execution_jobs: number
    recovered_background_outboxes: number
    completed_at?: string
  }
  version: string
  git_commit: string
  agent_id: string
  context_id: string
  principal_id: string
  identity_mode?: 'default' | 'trusted-gateway'
  identity_provider_id?: string
  model: string
  models: string[]
  model_options: InferenceModelOption[]
  model_catalog_error?: string
  provider?: string
  reasoning_effort?: ReasoningEffortSetting | null
  tool_count: number
  storage: string
  storage_backend: string
  permission_mode: string
  sandbox_mode: string
  reviewer: string
  model_input: {
    max_artifacts_per_import: number
    max_artifact_bytes: number
    max_import_bytes: number
    max_artifacts_per_request: number
    max_request_bytes: number
  }
}

interface ExecutionTargetSummary {
  id: string
  revision: number
  name: string
  kind: string
  status: string
  platform?: string
  workspace_root?: string
  provider_node_id?: string
  capabilities: string[]
  metadata?: Record<string, unknown>
}

interface ExecutionNodeSummary {
  id: string
  revision: number
  name: string
  status: string
  platform?: string
  protocol_version: number
  capabilities: string[]
  last_seen_at?: string
}

interface ExecutionJobSummary {
  id: string
  revision: number
  thread_id: string
  target_id: string
  tool_name: string
  status: string
  claimed_by?: string
  progress_ref?: string
  created_at: string
}

interface MindProjectionAudit {
  context_id: string
  replayed_event_revision: number
  projection_revision?: number
  snapshot_revision?: number
  replayed_state_hash: string
  projection_hash?: string
  events_scanned: number
  incremental_transactions_scanned?: number
  incremental_matches?: boolean
  full_replay_micros: number
  incremental_replay_micros?: number
  projection_validation_micros: number
  matches: boolean
}

interface EventPayload {
  text?: string
  context_id?: string
  session_id?: string
  tool_name?: string
  status?: string
  attachments?: Array<{
    id?: string
    name?: string
    media_type?: string
    size_bytes?: number
    sha256?: string
    source_event_id?: string
  }>
  references?: Array<{
    kind: 'session'
    session_id: string
    title?: string
    context_id?: string
    agent_id?: string
  }>
  [key: string]: unknown
}

interface MorphzEvent {
  id: string
  sequence?: number
  timestamp: string
  actor: string
  type: string
  topic: string
  payload: EventPayload
}

function contextInspectMetadata(payload: EventPayload): EventPayload {
  const metadata = { ...payload }
  delete metadata.text
  delete metadata.messages
  delete metadata.tools
  delete metadata.mind
  delete metadata.inbox
  return metadata
}

interface PendingTurnState {
  startedAt: number
  rootTurnId: string | null
}

interface QuoteItem {
  id: string
  text: string
  eventId: string
  eventActor: string
  eventTime: string
  comment: string
  badgeTop: number
  badgeLeft: number
}

interface ComposerAttachment extends PersistedDraftAttachment {
  previewUrl?: string
}

interface MessageAttachmentStageRecord {
  stage_id: string
  client_message_id: string
  name: string
  media_type: string
  size_bytes: number
  offset: number
  status: DraftAttachmentStatus
  sha256?: string
  consumed_event_id?: string
}

interface ComposerSessionReference {
  sessionId: string
  title: string
  contextId: string
}

type MessageDispatchMode = 'interrupt' | 'parallel' | 'follow_up'

type OptimisticMessageStatus = 'sending' | 'accepted' | 'failed'

interface OptimisticMessage {
  inputDestination?: InputDestination
  id: string
  clientMessageId: string
  sessionId: string
  contextId: string
  text: string
  createdAt: string
  afterSequence?: number
  attachments: ComposerAttachment[]
  references: ComposerSessionReference[]
  dispatchMode?: MessageDispatchMode
  status: OptimisticMessageStatus
  eventId?: string
  error?: string
}

interface SelectionPopup {
  x: number
  y: number
  text: string
  eventId: string
  eventActor: string
  eventTime: string
  relTop: number
  relLeft: number
  anchor?: {start:number;end:number;prefix:string;suffix:string}
  range?:Range
}

interface ContextFrame {
  id: string
  body: string
  sources: string[]
  provenance: {
    formed_principal_id?: string
    formed_session_id?: string
    source_principal_ids: string[]
    source_session_ids: string[]
    state: 'unknown' | 'unattributed' | 'attributed'
  }
  revision: number
  created_version: number
  updated_version: number
}

interface ContextRelation {
  subject: string
  relation: string
  object: string
  created_version: number
}

interface FrameRetirement {
  frame_id: string
  requested_at_tick: number
  eligible_at_tick: number
  reason: string
}

interface MindState {
  version: number
  frames: ContextFrame[]
  relations: ContextRelation[]
  retired: string[]
  retiring: Record<string, FrameRetirement>
  protected: string[]
  checkpoints: Array<{ id: string; created_version: number }>
}

interface ContextObservation {
  id: string
  reference: string
  session_id?: string
  sequence: number
  topic: string
  actor: string
  timestamp: string
  preview: string
  protected: boolean
  tool_name?: string
  tool_status?: string
}

interface ContextPressure {
  level: string
  estimated_tokens: number
  soft_limit: number
  hard_limit: number
  maintenance_reserve: number
  active_frames: number
  active_observations: number
  token_accuracy?: string
  token_source?: string
}

interface ContextAttributionComponent {
  kind: string
  id: string
  label: string
  weight_units: number
  estimated_tokens: number
  share: number
}

interface ContextAttribution {
  estimated_total_tokens: number
  total_weight_units: number
  weight_algorithm: string
  components: ContextAttributionComponent[]
}

interface SessionWorkingSet {
  active_window_secs: number
  max_sessions: number
  current_session_ids: string[]
  full_session_ids: string[]
  metadata_only_session_ids: string[]
  excluded: Record<string, number>
  selection: string
}

export type {ObjectiveRecord} from './scheduler/types'


type ObjectiveMutationKind = 'edit' | 'pause' | 'resume' | 'delete' | ''

function ObjectiveCardActions({
  objective,
  expanded,
  selected,
  busy,
  disabled,
  t,
  onFilter,
  onEdit,
  onPause,
  onResume,
  onDelete,
  onToggle,
}: {
  objective: ObjectiveRecord
  expanded: boolean
  selected: boolean
  busy: ObjectiveMutationKind
  disabled: boolean
  t: TFunction
  onFilter: () => void
  onEdit: () => void
  onPause: () => void
  onResume: () => void
  onDelete: () => void
  onToggle: () => void
}) {
  const mutationPending = disabled || Boolean(busy)
  return (
    <div className="objective-card-actions">
      <button
        className={`objective-card-action filter ${selected ? 'is-active' : ''}`}
        type="button"
        aria-pressed={selected}
        aria-label={selected ? t('conversation.activity.clearObjectiveFilter') : t('conversation.activity.filterObjective')}
        title={selected ? t('conversation.activity.clearObjectiveFilter') : t('conversation.activity.filterObjective')}
        onClick={onFilter}
      >
        <Filter size={13} />
      </button>
      <button
        className="objective-card-action"
        type="button"
        disabled={mutationPending}
        aria-label={busy === 'edit' ? t('work.objectives.editing') : t('work.objectives.edit')}
        title={busy === 'edit' ? t('work.objectives.editing') : t('work.objectives.edit')}
        onClick={onEdit}
      >
        {busy === 'edit' ? <LoaderCircle className="is-spinning" size={13} /> : <Pencil size={13} />}
      </button>
      {objective.status === 'active' && (
        <button
          className="objective-card-action"
          type="button"
          disabled={mutationPending}
          aria-label={busy === 'pause' ? t('work.objectives.pausing') : t('work.objectives.pause')}
          title={busy === 'pause' ? t('work.objectives.pausing') : t('work.objectives.pause')}
          onClick={onPause}
        >
          {busy === 'pause' ? <LoaderCircle className="is-spinning" size={13} /> : <Pause size={13} />}
        </button>
      )}
      {(objective.status === 'blocked' || objective.status === 'paused') && (
        <button
          className="objective-card-action"
          type="button"
          disabled={mutationPending}
          aria-label={busy === 'resume' ? t('work.objectives.resuming') : t('work.objectives.resume')}
          title={busy === 'resume' ? t('work.objectives.resuming') : t('work.objectives.resume')}
          onClick={onResume}
        >
          {busy === 'resume' ? <LoaderCircle className="is-spinning" size={13} /> : <Play size={13} />}
        </button>
      )}
      <button
        className="objective-card-action danger"
        type="button"
        disabled={mutationPending}
        aria-label={busy === 'delete' ? t('work.objectives.deleting') : t('work.objectives.delete')}
        title={busy === 'delete' ? t('work.objectives.deleting') : t('work.objectives.delete')}
        onClick={onDelete}
      >
        {busy === 'delete' ? <LoaderCircle className="is-spinning" size={13} /> : <Trash2 size={13} />}
      </button>
      <button
        className="objective-card-action disclosure"
        type="button"
        aria-expanded={expanded}
        aria-label={expanded ? t('work.objectives.collapse') : t('work.objectives.expand')}
        title={expanded ? t('work.objectives.collapse') : t('work.objectives.expand')}
        onClick={onToggle}
      >
        <ChevronDown size={14} />
      </button>
    </div>
  )
}

interface ProjectedSession {
  session: SessionRecord
  projection: string
  principal_ids?: string[]
  active_activation_ids?: string[]
  active_objective_ids?: string[]
}

interface ContextOverviewResponse {
  context: ContextRecord
  agent?: AgentRecord
  generated_at: string
  active_session_id?: string
  sessions: ProjectedSession[]
  working_set?: SessionWorkingSet
  mind_revision: number
  active_frames: number
  retiring_frames: number
  retired_items: number
  pressure?: ContextPressure
  attribution?: ContextAttribution
  objective_status_counts: Record<string, number>
  scheduler: SchedulerSnapshot['summary']
}

interface EventHistoryResponse {
  context_id: string
  generated_at: string
  events: MorphzEvent[]
  scanned_count: number
  scan_exhaustive: boolean
  next_after_sequence?: number
  next_before_sequence?: number
}

interface ModelUsagePage {
  records: Array<{
    event_id: string
    sequence?: number
    timestamp: string
    attempt_id: string
    model?: string
    usage: {
      input_tokens?: number
      uncached_input_tokens?: number
      cached_input_tokens?: number
      cache_write_input_tokens?: number
      output_tokens?: number
      reasoning_tokens?: number
      total_tokens?: number
    }
  }>
  totals: {
    attempts: number
    input_tokens: number
    uncached_input_tokens: number
    cached_input_tokens: number
    cache_write_input_tokens: number
    output_tokens: number
    reasoning_tokens: number
    total_tokens: number
  }
  cost_totals: Array<{
    amount: number
    currency: string
    pricing_version: string
    priced_attempts: number
  }>
  next_before_sequence?: number
}

interface ContextViewResponse {
  context_id: string
  active_session_id: string
  active_principal_id?: string
  sessions: ProjectedSession[]
  session_working_set: SessionWorkingSet
  active_activations: ThreadActivationRecord[]
  threads: ThreadRecord[]
  thread_signals: ThreadSignalRecord[]
  thread_phases: Record<string, 'idle' | 'runnable' | 'running' | 'waiting'>
  schedules: ScheduleRecord[]
  objectives: ObjectiveRecord[]
  cognitive_clock: { tick: number; last_signal_batch_id?: string; revision: number }
  state: MindState
  observations: ContextObservation[]
  pressure: ContextPressure
  attribution?: ContextAttribution
  sexpr?: string
}

interface ContextEncodingResponse {
  context_id: string
  session_id: string
  mind_revision: number
  encoding: string
}

interface SystemPromptInspection {
  profile: string
  content: string
  sha256: string
  bytes: number
  chars: number
  stable: boolean
}

interface RecallSearchHit {
  document_kind: 'event' | 'frame'
  document_id: string
  revision: number
  retired: boolean
  score: number
  preview: string
}

interface DialogueHistorySearchHit {
  event_id: string
  sequence?: number
  session_id: string
  topic: 'chat/user_message' | 'chat/steering' | 'chat/reply' | 'chat/outbound_message' | 'chat/session_signal'
  timestamp: string
  actor: string
  kind: 'user' | 'agent' | 'coordination' | 'execution_result'
  score: number
  retired: boolean
  preview: string
}

interface SessionEventsPage {
  events: MorphzEvent[]
  next_before_sequence?: number
  latest_sequence?: number
}

function mergeSessionEvents(left: MorphzEvent[], right: MorphzEvent[]) {
  const byId = new Map(left.map(event => [event.id, event]))
  for (const event of right) byId.set(event.id, event)
  return Array.from(byId.values()).sort((a, b) => {
    if (a.sequence !== undefined && b.sequence !== undefined && a.sequence !== b.sequence) {
      return a.sequence - b.sequence
    }
    const timeOrder = a.timestamp.localeCompare(b.timestamp)
    return timeOrder !== 0 ? timeOrder : a.id.localeCompare(b.id)
  })
}

interface FrameRecallPage {
  root_frame_id: string
  mind_version: number
  nodes: Array<{ kind: 'frame' | 'event'; id: string; depth: number; lifecycle?: string; preview?: string }>
  edges: Array<{ subject: string; relation: string; object: string }>
  truncated: boolean
  next_cursor?: string
}

interface RecallIndexAudit {
  capability: { mode: string; indexed: boolean; unicode_normalization: string; detail: string }
  event_documents: number
  frame_documents: number
}

interface DelegationRecord {
  id: string
  agent_id: string
  parent_context_id: string
  parent_session_id: string
  child_context_id: string
  child_session_id: string
  task: string
  status: string
  created_at: string
  updated_at: string
}

function toolCallTone(status: string): 'running' | 'succeeded' | 'failed' {
  if (['success', 'succeeded', 'completed'].includes(status)) return 'succeeded'
  if (['running', 'queued', 'pending'].includes(status)) return 'running'
  return 'failed'
}

export const ExecutionToolCalls = memo(function ExecutionToolCalls({
  calls,
  targetLabels,
  locale,
  t,
}: {
  calls: ToolTimelineItem[]
  targetLabels: ReadonlyMap<string, string>
  locale: string
  t: TFunction
}) {
  const [expandedCallId, setExpandedCallId] = useState('')
  if (calls.length === 0) return null
  return (
    <section className="execution-tool-calls">
      <header>
        <span><ListTree size={13} />{t('conversation.toolCalls.title')}</span>
        <small>{t('conversation.toolCalls.count', { count: calls.length })}</small>
      </header>
      <ol>
        {calls.map(call => {
          const summary = summarizeToolCall(call.name, call.arguments, t)
          const tone = toolCallTone(call.status)
          const expanded = expandedCallId === call.id
          const targetIds = toolCallTargetIds(call)
          const targetLabel = targetIds
            .map(targetId => targetLabels.get(targetId) ?? (targetId.startsWith('target-ssh-') ? 'SSH' : shortId(targetId, 22)))
            .join(' → ')
          return (
            <li className={`${tone}${call.intent ? ' has-intent' : ''}`} key={call.id}>
              <button
                type="button"
                aria-expanded={expanded}
                onClick={() => setExpandedCallId(current => current === call.id ? '' : call.id)}
              >
                <span className="execution-tool-state" aria-hidden="true">
                  {tone === 'running'
                    ? <LoaderCircle size={12} />
                    : tone === 'succeeded'
                      ? <Check size={12} />
                      : <X size={12} />}
                </span>
                <span className={`execution-tool-copy${call.intent ? ' has-intent' : ''}`}>
                  {call.intent && (
                    <span className="execution-tool-intent">{call.intent}</span>
                  )}
                  <span className="execution-tool-heading">
                    <strong>{summary.title}</strong>
                    {targetLabel && (
                      <span
                        className="execution-tool-target"
                        title={`${t('conversation.toolCalls.target')}: ${targetLabel}`}
                      >
                        <Server size={10} />
                        <span>{targetLabel}</span>
                      </span>
                    )}
                  </span>
                  <small>
                    <span>{summary.target || shortId(call.id, 18)}</span>
                  </small>
                </span>
                <time
                  className="execution-tool-time"
                  dateTime={call.timestamp}
                  title={new Date(call.timestamp).toLocaleString(locale)}
                >
                  {formatTime(call.timestamp, locale)}
                </time>
                <em>{statusLabel(call.status, t)}</em>
                <ChevronDown className="execution-tool-expand" size={13} aria-hidden="true" />
              </button>
              {expanded && (
                <div className="execution-tool-detail">
                  <section>
                    <strong>{t('conversation.toolCalls.arguments')}</strong>
                    <pre>{call.arguments || '{}'}</pre>
                    {call.truncated && <small>{t('conversation.toolCalls.truncated')}</small>}
                  </section>
                  <section>
                    <strong>{t('conversation.toolCalls.output')}</strong>
                    <pre>{call.result || t('conversation.toolCalls.noOutput')}</pre>
                  </section>
                </div>
              )}
            </li>
          )
        })}
      </ol>
    </section>
  )
})

export function DialogueActivityDock({
  onReplyQuestion,
  acceptedQuestionObjectiveIds,
  onSteerThread,
  onSteerObjective,
  open,
  visible,
  objectives,
  threads,
  historyThreads,
  delegations,
  currentSessionId,
  expandedThreadId,
  threadDetail,
  liveModelAttempts,
  showReasoningSummary,
  expandedObjectiveIds,
  selectedObjectiveId,
  currentSessionOnly,
  objectiveTintEnabled,
  tintDimension,
  tintStyleFor,
  objectiveIdsByThread,
  pausingObjectiveId,
  resumingObjectiveId,
  editingObjectiveId,
  deletingObjectiveId,
  mutatingThreadId,
  t,
  onOpenChange,
  onVisibleChange,
  onThreadToggle,
  onReasoningOpenChange,
  onInspectThread,
  onObjectiveToggle,
  onObjectiveFilterChange,
  onCurrentSessionOnlyChange,
  onObjectiveTintChange,
  onTintDimensionChange,
  onPauseObjective,
  onResumeObjective,
  onEditObjective,
  onDeleteObjective,
  onThreadControl,
  onOpenDelegationContext,
}: {
  onReplyQuestion?: (snapshot: SchedulerThreadSnapshot) => void
  acceptedQuestionObjectiveIds?: ReadonlySet<string>
  onSteerThread: (snapshot: SchedulerThreadSnapshot) => void
  onSteerObjective: (objective: ObjectiveRecord) => void
  open: boolean
  visible: boolean
  objectives: ObjectiveRecord[]
  threads: SchedulerThreadSnapshot[]
  historyThreads: SchedulerThreadSnapshot[]
  delegations: DelegationRecord[]
  currentSessionId: string
  expandedThreadId: string
  threadDetail: ThreadDetailResponse | null
  liveModelAttempts: LiveModelAttempt[]
  showReasoningSummary: boolean
  expandedObjectiveIds: ReadonlySet<string>
  selectedObjectiveId: string
  currentSessionOnly: boolean
  objectiveTintEnabled: boolean
  tintDimension: TintDimension
  tintStyleFor: TintStyleResolver
  objectiveIdsByThread: ReadonlyMap<string, string[]>
  pausingObjectiveId: string
  resumingObjectiveId: string
  editingObjectiveId: string
  deletingObjectiveId: string
  mutatingThreadId: string
  t: TFunction
  onOpenChange: (open: boolean) => void
  onVisibleChange: (visible: boolean) => void
  onThreadToggle: (threadId: string) => void
  onReasoningOpenChange: (open: boolean) => void
  onInspectThread: (threadId: string) => void
  onObjectiveToggle: (objectiveId: string) => void
  onObjectiveFilterChange: (objectiveId: string) => void
  onCurrentSessionOnlyChange: (enabled: boolean) => void
  onObjectiveTintChange: (enabled: boolean) => void
  onTintDimensionChange: (dimension: TintDimension) => void
  onPauseObjective: (objective: ObjectiveRecord) => void
  onResumeObjective: (objective: ObjectiveRecord) => void
  onEditObjective: (objective: ObjectiveRecord) => void
  onDeleteObjective: (objective: ObjectiveRecord) => void
  onThreadControl: (thread: ThreadRecord, action: 'pause' | 'resume' | 'cancel') => void
  onOpenDelegationContext: (delegation: DelegationRecord) => void
}) {
  const [objectivesOpen, setObjectivesOpen] = useStoredDisclosure('morphz.dashboard.dialogueActivity.objectives', false)
  const [threadsOpen, setThreadsOpen] = useStoredDisclosure('morphz.dashboard.dialogueActivity.threads', true)
  const [backgroundOpen, setBackgroundOpen] = useStoredDisclosure('morphz.dashboard.dialogueActivity.background', true)
  const [delegationsOpen, setDelegationsOpen] = useStoredDisclosure('morphz.dashboard.dialogueActivity.delegations', true)
  const [historyOpen, setHistoryOpen] = useStoredDisclosure('morphz.dashboard.dialogueActivity.history', false)
  const backgroundProcesses = threads.flatMap(snapshot => (
    snapshot.activations.flatMap(activation => (
      activation.jobs
        .filter(item => item.job.tool_name === 'exec/background' && !['succeeded', 'failed', 'cancelled', 'lost'].includes(item.job.status))
        .map(item => ({ snapshot, item }))
    ))
  ))

  return (
    <>
      <aside
        className={`dialogue-activity-dock ${open ? 'is-open' : 'is-collapsed'} ${visible ? '' : 'is-hidden'}`}
        aria-label={t('conversation.activity.title')}
        aria-hidden={!visible}
        inert={!visible}
      >
        <header className="dialogue-activity-header">
          <button
            className="dialogue-activity-toggle"
            type="button"
            aria-expanded={open}
            onClick={() => onOpenChange(!open)}
          >
            <span><Radio size={13} /><strong>{t('conversation.activity.title')}</strong></span>
            <small>{t('conversation.activity.summary', { objectives: objectives.length, threads: threads.length, delegations: delegations.length })}</small>
            <ChevronDown size={14} />
          </button>
          <button
            className="dialogue-activity-hide"
            type="button"
            title={t('conversation.activity.hidePanel')}
            aria-label={t('conversation.activity.hidePanel')}
            onClick={() => onVisibleChange(false)}
          >
            <PanelRightClose size={15} />
          </button>
        </header>

        {open && (
        <>
          <div className="dialogue-activity-controls">
            <button
              className={`current-session-filter ${currentSessionOnly ? 'is-active' : ''}`}
              type="button"
              aria-pressed={currentSessionOnly}
              title={currentSessionOnly
                ? t('conversation.activity.showAllSessions')
                : t('conversation.activity.showCurrentSession')}
              onClick={() => onCurrentSessionOnlyChange(!currentSessionOnly)}
            >
              <MessageSquare size={12} />
              <span>{currentSessionOnly
                ? t('conversation.activity.currentSessionOnly')
                : t('conversation.activity.allSessions')}</span>
            </button>
            {objectiveTintEnabled && (
              <div className="tint-dimension-tabs" role="group" aria-label={t('conversation.activity.tintDimension')}>
                {(['objective', 'thread'] as const).map(dimension => {
                  // Objectives come and go, so the tab stays put and greys out
                  // instead of appearing under the pointer.
                  const unavailable = dimension === 'objective' && objectives.length === 0
                  return (
                    <button
                      key={dimension}
                      className={tintDimension === dimension ? 'is-active' : ''}
                      type="button"
                      disabled={unavailable}
                      aria-pressed={tintDimension === dimension}
                      title={unavailable ? t('conversation.activity.tintNoObjective') : undefined}
                      onClick={() => onTintDimensionChange(dimension)}
                    >
                      {dimension === 'objective'
                        ? t('conversation.activity.tintByObjective')
                        : t('conversation.activity.tintByThread')}
                    </button>
                  )
                })}
              </div>
            )}
            <button
              className={`objective-tint-toggle ${objectiveTintEnabled ? 'is-active' : ''}`}
              type="button"
              aria-pressed={objectiveTintEnabled}
              title={objectiveTintEnabled ? t('conversation.activity.disableObjectiveTint') : t('conversation.activity.enableObjectiveTint')}
              aria-label={objectiveTintEnabled ? t('conversation.activity.disableObjectiveTint') : t('conversation.activity.enableObjectiveTint')}
              onClick={() => onObjectiveTintChange(!objectiveTintEnabled)}
            >
              <Palette size={12} />
            </button>
          </div>
          <div className="dialogue-activity-content">
          <details
            className="dialogue-activity-section"
            open={objectivesOpen}
            onToggle={event => setObjectivesOpen(event.currentTarget.open)}
          >
            <summary>
              <span>{t('conversation.activity.objectives')}</span>
              <b>{objectives.length}</b>
              <ChevronDown size={12} />
            </summary>
            <div className="dialogue-objective-list">
              {objectives.map(objective => {
                const currentSession = objective.coordinator_session_id === currentSessionId
                  || objective.delivery_session_id === currentSessionId
                const expanded = expandedObjectiveIds.has(objective.id)
                const busy: ObjectiveMutationKind = pausingObjectiveId === objective.id
                  ? 'pause'
                  : resumingObjectiveId === objective.id
                    ? 'resume'
                    : editingObjectiveId === objective.id
                      ? 'edit'
                      : deletingObjectiveId === objective.id
                        ? 'delete'
                        : ''
                const selected = selectedObjectiveId === objective.id
                const displayStatus = objectiveDisplayStatus(objective)
                return (
                  <article
                    className={`dialogue-objective-card ${objective.status} ${displayStatus} ${expanded ? 'is-expanded' : ''} ${selected ? 'is-selected' : ''} ${tintStyleFor(objective.id) ? 'objective-tinted' : ''}`}
                    key={objective.id}
                    style={tintStyleFor(objective.id)}
                  >
                    <header className="objective-card-titlebar">
                      <span className={`activity-status ${displayStatus}`}><i />{statusLabel(displayStatus, t)}</span>
                      <time>{formatAgo(objective.updated_at, t)}</time>
                      <ObjectiveCardActions
                        objective={objective}
                        expanded={expanded}
                        selected={selected}
                        busy={busy}
                        disabled={Boolean(pausingObjectiveId || resumingObjectiveId || editingObjectiveId || deletingObjectiveId)}
                        t={t}
                        onFilter={() => onObjectiveFilterChange(selected ? '' : objective.id)}
                        onEdit={() => onEditObjective(objective)}
                        onPause={() => onPauseObjective(objective)}
                        onResume={() => onResumeObjective(objective)}
                        onDelete={() => onDeleteObjective(objective)}
                        onToggle={() => onObjectiveToggle(objective.id)}
                      />
                    </header>
                    <strong title={objective.stated_objective}>{objective.stated_objective}</strong>
                    <div className="objective-card-footer">
                      <code className="dialogue-objective-id" title={objective.id}>{shortId(objective.id)}</code>
                      <ObjectiveSteeringButton objective={objective} t={t} disabled={Boolean(busy)} replyAccepted={acceptedQuestionObjectiveIds?.has(objective.id)} onClick={() => onSteerObjective(objective)} />
                    </div>
                    {expanded && (
                      <div className="objective-card-details">
                        {objective.status_reason && <p>{objective.status_reason}</p>}
                        {objective.wait_condition && (
                          <div className={`dialogue-objective-wait ${objectiveWaitRepresentsExecution(objective.wait_condition) ? 'is-executing' : ''}`}>
                            {t(objectiveWaitRepresentsExecution(objective.wait_condition)
                              ? 'work.objectives.executionCondition'
                              : 'work.objectives.waitCondition', { kind: objective.wait_condition.kind })}
                          </div>
                        )}
                        <footer>
                          <code>r{objective.revision}</code>
                          <span>{currentSession ? t('conversation.activity.currentSession') : t('conversation.activity.otherSession', { id: shortId(objective.coordinator_session_id, 14) })}</span>
                        </footer>
                      </div>
                    )}
                  </article>
                )
              })}
              {objectives.length === 0 && <div className="dialogue-activity-empty">{t('conversation.activity.noObjectives')}</div>}
            </div>
          </details>

          <details
            className="dialogue-activity-section thread-section"
            open={threadsOpen}
            onToggle={event => setThreadsOpen(event.currentTarget.open)}
          >
            <summary>
              <span>{t('conversation.activity.threads')}</span>
              <b>{threads.length}</b>
              <ChevronDown size={12} />
            </summary>
            <div className="dialogue-thread-list">
              {threads.map(snapshot => {
                const expanded = expandedThreadId === snapshot.thread.id
                const effective = expanded && threadDetail?.snapshot.thread.id === snapshot.thread.id
                  ? threadDetail.snapshot
                  : snapshot
                const activationIds = new Set(effective.activations.map(item => item.activation.id))
                const attempts = liveModelAttempts.filter(attempt => activationIds.has(attempt.activationId))
                const jobs = effective.activations.flatMap(item => item.jobs)
                const jobCount = Math.max(jobs.length, threadJobCount(effective))
                const activeJob = jobs.find(item => ['queued', 'waiting_approval', 'running'].includes(item.job.status))
                  ?? jobs.at(-1)
                const jobSummary = activeJob
                  ? summarizeToolCall(activeJob.job.tool_name, JSON.stringify(activeJob.job.request), t)
                  : null
                const currentSession = effective.thread.session_id === currentSessionId
                const displayState = effective.thread.control_state === 'paused'
                  ? 'paused'
                  : effective.phase === 'idle' ? effective.thread.lifecycle : effective.phase
                const objectiveIds = objectiveIdsByThread.get(effective.thread.id) ?? []
                return (
                  <article
                    className={`dialogue-thread-card phase-${effective.phase} ${expanded ? 'is-expanded' : ''} ${(tintStyleFor(snapshot.thread.id) ?? tintStyleFor(objectiveIds[0])) ? 'objective-tinted' : ''}`}
                    key={effective.thread.id}
                    style={tintStyleFor(snapshot.thread.id) ?? tintStyleFor(objectiveIds[0])}
                  >
                    <header className="dialogue-thread-card-header">
                      <button
                        className="dialogue-thread-summary"
                        type="button"
                        aria-expanded={expanded}
                        onClick={() => onThreadToggle(effective.thread.id)}
                      >
                        <span className={`activity-status ${displayState}`} title={effective.phase === 'idle' && effective.thread.lifecycle === 'open' ? t('conversation.activity.idleThreadHint') : undefined}><i />{effective.thread.control_state !== 'paused' && currentQuestion(effective) ? t('work.attention.waitingUser') : statusLabel(displayState, t)}</span>
                        <span className="dialogue-thread-identity">
                          <strong>{threadKindLabel(effective.thread.kind, t)}</strong>
                          <span className="thread-assignment" title={threadAssignment(effective)}>{threadAssignment(effective) ?? t('steering.intentUnknown')}</span>
                          <small title={effective.thread.id}>
                            <code>{shortId(effective.thread.id, 18)}</code>
                            {jobSummary && (
                              <span>{jobSummary.title}{jobSummary.target ? ` · ${jobSummary.target}` : ''}</span>
                            )}
                          </small>
                        </span>
                      </button>
                      <div className="dialogue-thread-card-tools">
                        <span className="dialogue-thread-counts" title={t('steering.threadCounts', { activations: effective.activations.length, jobs: jobCount })} aria-label={t('steering.threadCounts', { activations: effective.activations.length, jobs: jobCount })}>
                          <span>{effective.activations.length}<small>A</small></span>
                          <span>{jobCount}<small>J</small></span>
                        </span>
                        {effective.thread.lifecycle === 'open' && (
                          <div className="dialogue-thread-card-actions">
                            {currentQuestion(effective)
                              ? <UserInputPreview snapshot={effective} onReply={onReplyQuestion} />
                              : canSteerThread(effective) && <button type="button" title={t('steering.intervene')} aria-label={t('steering.supplement')} onClick={() => onSteerThread(effective)}><MessageSquarePlus size={12} /></button>}
                            {effective.thread.control_state === 'paused' ? (
                              <button disabled={mutatingThreadId === effective.thread.id} type="button" title={t('work.causal.resumeThread')} aria-label={t('work.causal.resumeThread')} onClick={() => onThreadControl(effective.thread, 'resume')}><Play size={12} /></button>
                            ) : (
                              <button disabled={mutatingThreadId === effective.thread.id} type="button" title={t('work.causal.pauseThread')} aria-label={t('work.causal.pauseThread')} onClick={() => onThreadControl(effective.thread, 'pause')}><Pause size={12} /></button>
                            )}
                            <button disabled={mutatingThreadId === effective.thread.id} className="danger" type="button" title={t('work.causal.cancelThread')} aria-label={t('work.causal.cancelThread')} onClick={() => onThreadControl(effective.thread, 'cancel')}><X size={12} /></button>
                          </div>
                        )}
                      </div>
                      <button
                        className="dialogue-thread-disclosure"
                        type="button"
                        aria-expanded={expanded}
                        aria-label={expanded ? t('conversation.activity.collapseThread') : t('conversation.activity.expandThread')}
                        onClick={() => onThreadToggle(effective.thread.id)}
                      >
                        <ChevronDown size={13} />
                      </button>
                    </header>
                    <div className="dialogue-thread-origin">
                      <span>{currentSession ? t('conversation.activity.currentSession') : t('conversation.activity.otherSession', { id: shortId(effective.thread.session_id, 14) })}</span>
                      {objectiveIds.length > 0 && (
                        <code title={objectiveIds.join(', ')}>{t('conversation.lineage.objective')} · {shortId(objectiveIds[0], 14)}{objectiveIds.length > 1 ? ` +${objectiveIds.length - 1}` : ''}</code>
                      )}
                      <time>{formatAgo(effective.thread.updated_at, t)}</time>
                    </div>

                    {expanded && (
                      <div className="dialogue-thread-runtime">
                        {attempts.map(attempt => (
                          <section className="dialogue-live-attempt" key={attempt.attemptId}>
                            <header><Brain size={12} /><strong>{t('conversation.activity.modelEvaluation')}</strong><span>{statusLabel(attempt.runtimeState, t)}</span></header>
                            <ReasoningSummaryBlock
                              summary={attempt.reasoningSummary}
                              live
                              open={showReasoningSummary}
                              onOpenChange={onReasoningOpenChange}
                              title={t('reasoningSummary.title')}
                              liveLabel={t('reasoningSummary.live')}
                              persistedLabel={t('reasoningSummary.persisted')}
                            />
                          </section>
                        ))}

                        {effective.pending_signals.map(signal => (
                          <div className="dialogue-thread-signal" key={signal.id}>
                            <Radio size={11} /><span>{signal.kind}</span><code>#{signal.sequence}</code>
                          </div>
                        ))}

                        {effective.activations.map(activation => (
                          <section className="dialogue-activation" key={activation.activation.id}>
                            <header>
                              <span className={`activity-status ${activation.activation.status}`}><i />{statusLabel(activation.activation.status, t)}</span>
                              <code>{shortId(activation.activation.id, 17)}</code>
                              <small>{activation.activation.trigger_kind}</small>
                            </header>
                            {activation.jobs.map(jobSnapshot => {
                              const summary = summarizeToolCall(jobSnapshot.job.tool_name, JSON.stringify(jobSnapshot.job.request), t)
                              return (
                                <details className={`dialogue-job ${jobSnapshot.job.status}`} key={jobSnapshot.job.id} open={['running', 'waiting_approval', 'failed', 'lost'].includes(jobSnapshot.job.status)}>
                                  <summary>
                                    <i>{jobSnapshot.job.status === 'running' ? <LoaderCircle size={11} /> : jobSnapshot.job.status === 'succeeded' ? <Check size={11} /> : <CircleDot size={10} />}</i>
                                    <span><strong>{summary.title}</strong><small>{summary.target || shortId(jobSnapshot.job.id, 15)}</small></span>
                                    <em>{statusLabel(jobSnapshot.job.status, t)}</em>
                                    <ChevronDown size={11} />
                                  </summary>
                                  <div>
                                    <pre>{JSON.stringify(jobSnapshot.job.request, null, 2)}</pre>
                                    {jobSnapshot.approval && <p>{t('conversation.activity.approval', { status: statusLabel(jobSnapshot.approval.status, t) })}</p>}
                                    {jobSnapshot.result?.error && <p className="error">{jobSnapshot.result.error}</p>}
                                  </div>
                                </details>
                              )
                            })}
                          </section>
                        ))}

                        {attempts.length === 0 && effective.activations.length === 0 && (
                          <div className="dialogue-activity-empty">{t('conversation.activity.waitingForExecution')}</div>
                        )}
                        <footer className="dialogue-thread-delivery">
                          <span>{t('conversation.activity.delivery')}</span>
                          <b>{statusLabel(effective.thread.delivery_status, t)}</b>
                        </footer>
                        <button className="dialogue-thread-inspect" type="button" onClick={() => onInspectThread(effective.thread.id)}>
                          <GitBranch size={12} /> {t('conversation.activity.openFullThread')}
                        </button>
                      </div>
                    )}
                  </article>
                )
              })}
              {threads.length === 0 && <div className="dialogue-activity-empty">{t('conversation.activity.noThreads')}</div>}
            </div>
          </details>

          <details
            className="dialogue-activity-section background-section"
            open={backgroundOpen}
            onToggle={event => setBackgroundOpen(event.currentTarget.open)}
          >
            <summary>
              <span>{t('conversation.activity.backgroundProcesses')}</span>
              <b>{backgroundProcesses.length}</b>
              <ChevronDown size={12} />
            </summary>
            <div className="dialogue-background-list">
              {backgroundProcesses.map(({ snapshot, item }) => {
                const request = item.job.request && typeof item.job.request === 'object'
                  ? item.job.request as Record<string, unknown>
                  : {}
                const command = typeof request.command === 'string' ? request.command : ''
                return (
                  <article className={`dialogue-background-card ${item.job.status}`} key={item.job.id}>
                    <header>
                      <span className={`activity-status ${item.job.status}`}><i />{statusLabel(item.job.status, t)}</span>
                      <time>{formatAgo(item.job.updated_at, t)}</time>
                    </header>
                    <strong>{command || t('conversation.activity.backgroundTask')}</strong>
                    <footer>
                      <code>{shortId(item.job.id, 18)}</code>
                      <button type="button" onClick={() => onInspectThread(snapshot.thread.id)}>{t('conversation.activity.openFullThread')}</button>
                    </footer>
                  </article>
                )
              })}
              {backgroundProcesses.length === 0 && <div className="dialogue-activity-empty">{t('conversation.activity.noBackgroundProcesses')}</div>}
            </div>
          </details>

          <details
            className="dialogue-activity-section delegation-section"
            open={delegationsOpen}
            onToggle={event => setDelegationsOpen(event.currentTarget.open)}
          >
            <summary>
              <span>{t('conversation.activity.delegations')}</span>
              <b>{delegations.length}</b>
              <ChevronDown size={12} />
            </summary>
            <div className="dialogue-delegation-list">
              {delegations.map(delegation => {
                const currentSession = delegation.parent_session_id === currentSessionId
                return (
                  <article className={`dialogue-delegation-card ${delegation.status}`} key={delegation.id}>
                    <header>
                      <span className={`activity-status ${delegation.status}`}><i />{statusLabel(delegation.status, t)}</span>
                      <time>{formatAgo(delegation.updated_at, t)}</time>
                    </header>
                    <strong>{delegation.task}</strong>
                    <footer>
                      <span><GitBranch size={10} /> {shortId(delegation.child_session_id, 18)}</span>
                      <span>{currentSession ? t('conversation.activity.currentSession') : t('conversation.activity.otherSession', { id: shortId(delegation.parent_session_id, 14) })}</span>
                      <button type="button" onClick={() => onOpenDelegationContext(delegation)}>
                        {t('conversation.activity.openDelegationContext')}
                        <ChevronRight size={10} />
                      </button>
                    </footer>
                  </article>
                )
              })}
              {delegations.length === 0 && <div className="dialogue-activity-empty">{t('conversation.activity.noDelegations')}</div>}
            </div>
          </details>

          <details
            className="dialogue-activity-section history-section"
            open={historyOpen}
            onToggle={event => setHistoryOpen(event.currentTarget.open)}
          >
            <summary>
              <span>{t('conversation.activity.history')}</span>
              <b>{historyThreads.length}</b>
              <ChevronDown size={12} />
            </summary>
            <div className="dialogue-history-list">
              {historyThreads.map(snapshot => {
                const jobs = snapshot.activations.flatMap(item => item.jobs)
                const latestJob = jobs.at(-1)
                const summary = latestJob
                  ? summarizeToolCall(latestJob.job.tool_name, JSON.stringify(latestJob.job.request), t)
                  : null
                const objectiveIds = objectiveIdsByThread.get(snapshot.thread.id) ?? []
                return (
                  <button
                    className={`dialogue-history-card ${(tintStyleFor(snapshot.thread.id) ?? tintStyleFor(objectiveIds[0])) ? 'objective-tinted' : ''}`}
                    style={tintStyleFor(snapshot.thread.id) ?? tintStyleFor(objectiveIds[0])}
                    type="button"
                    key={snapshot.thread.id}
                    onClick={() => onInspectThread(snapshot.thread.id)}
                  >
                    <span className={`activity-status ${snapshot.thread.lifecycle}`}><i />{statusLabel(snapshot.thread.lifecycle, t)}</span>
                    <span>
                      <strong>{threadKindLabel(snapshot.thread.kind, t)}</strong>
                      <span className="thread-assignment" title={threadAssignment(snapshot)}>{threadAssignment(snapshot) ?? t('steering.intentUnknown')}</span>
                      <code title={snapshot.thread.id}>{shortId(snapshot.thread.id)}</code>
                      <small>{summary ? `${summary.title}${summary.target ? ` · ${summary.target}` : ''}` : shortId(snapshot.thread.id, 20)}</small>
                    </span>
                    <time>{formatAgo(snapshot.thread.updated_at, t)}</time>
                  </button>
                )
              })}
              {historyThreads.length === 0 && <div className="dialogue-activity-empty">{t('conversation.activity.noHistory')}</div>}
            </div>
          </details>
          </div>
        </>
        )}
      </aside>
      <button
        className={`dialogue-activity-restore ${visible ? '' : 'is-visible'}`}
        type="button"
        title={t('conversation.activity.showPanel')}
        aria-label={t('conversation.activity.showPanel')}
        aria-hidden={visible}
        tabIndex={visible ? -1 : 0}
        onClick={() => onVisibleChange(true)}
      >
        <PanelRightOpen size={16} />
      </button>
    </>
  )
}

const terminalTaskStatuses = new Set(['completed', 'cancelled', 'failed', 'succeeded', 'killed'])

function summarizeActivation(
  item: ThreadActivationRecord,
  events: MorphzEvent[],
  toolTimeline: ToolTimelineItem[],
  t: TFunction,
) {
  const trigger = events.find(event => event.id === item.trigger_event_id)
  const objectiveId = typeof trigger?.payload.objective_id === 'string' ? trigger.payload.objective_id : ''
  if (item.trigger_kind === 'chat/user_message') {
    const input = typeof trigger?.payload.text === 'string' ? trigger.payload.text.trim() : ''
    return {
      title: input ? t('activation.processDialogue', { text: input }) : t('activation.processCurrentMessage'),
      threadKind: 'dialogue_turn',
      threadId: item.session_id,
      threadDetail: `turn ${shortId(item.root_turn_id, 22)}`,
    }
  }
  if (objectiveId || item.trigger_kind === 'runtime/objective_continue' || item.trigger_kind.startsWith('objective/')) {
    return {
      title: t('activation.continueObjective'),
      threadKind: 'execution',
      threadId: item.root_turn_id,
      threadDetail: `causal ${shortId(item.root_turn_id, 22)}`,
    }
  }
  if (item.trigger_kind === 'chat/tool_output') {
    const callId = typeof trigger?.payload.tool_call_id === 'string' ? trigger.payload.tool_call_id : ''
    const call = toolTimeline.find(value => value.id === callId)
    const name = call?.name ?? (typeof trigger?.payload.tool_name === 'string' ? trigger.payload.tool_name : 'tool')
    const summary = summarizeToolCall(name, call?.arguments ?? '{}', t)
    return {
      title: t('activation.processToolResult', { tool: summary.title, target: summary.target }),
      threadKind: 'execution',
      threadId: item.root_turn_id,
      threadDetail: `from dialogue ${shortId(item.session_id, 18)}`,
    }
  }
  return {
    title: t('activation.processRuntimeEvent', { kind: item.trigger_kind }),
    threadKind: 'execution',
    threadId: item.root_turn_id,
    threadDetail: `from dialogue ${shortId(item.session_id, 18)}`,
  }
}

function eventKind(event: MorphzEvent) {
  return conversationEventKind(event.topic, event.payload)
}

// Selection changes can fire many times while the pointer is moving. Keeping
// the transient popup state here prevents text selection from re-rendering the
// entire dashboard on every animation frame.
const SelectionQuotePopup = memo(function SelectionQuotePopup({
  label,
  onAdd,
  onDiscuss,
  discussionLabel,
}: {
  label: string
  discussionLabel: string
  onDiscuss?: (popup: SelectionPopup) => void
  onAdd: (popup: SelectionPopup) => void
}) {
  const [popup, setPopup] = useState<SelectionPopup | null>(null)
  const floating=useRef<HTMLDivElement>(null)
  useLayoutEffect(()=>{const element=floating.current;if(!popup||!element)return;return observeTextPopover(element,()=>{const rect=popup.range?.getBoundingClientRect();void positionTextPopover(element,{x:popup.x,y:popup.y,...(rect?{rect}:{})},'top-start')})},[popup])

  useEffect(() => {
    let rafId: number | null = null
    const checkSelection = () => {
      rafId = null
      const selection = window.getSelection()
      if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
        setPopup(null)
        return
      }
      const selectedText = selection.toString().trim()
      if (!selectedText || selectedText.length < 2) {
        setPopup(null)
        return
      }
      let node: Node | null = selection.anchorNode
      let messageBody: Element | null = null
      while (node) {
        if (node.nodeType === Node.ELEMENT_NODE && (node as Element).classList?.contains('message-body')) {
          messageBody = node as Element
          break
        }
        node = node.parentNode
      }
      if (!messageBody) {
        setPopup(null)
        return
      }
      const article = messageBody.closest('article')
      if (!article) {
        setPopup(null)
        return
      }
      const range = selection.getRangeAt(0)
      if(!messageBody.contains(range.startContainer)||!messageBody.contains(range.endContainer)){setPopup(null);return}
      const before=range.cloneRange();before.selectNodeContents(messageBody);before.setEnd(range.startContainer,range.startOffset)
      const start=before.toString().length+range.toString().indexOf(selectedText),all=messageBody.textContent??''
      const rect = range.getBoundingClientRect()
      const articleRect = article.getBoundingClientRect()
      setPopup({
        x: rect.left + rect.width / 2,
        y: rect.top,
        text: selectedText,
        eventId: article.getAttribute('data-event-id') || '',
        eventActor: article.getAttribute('data-event-actor') || '',
        eventTime: article.getAttribute('data-event-time') || '',
        relTop: rect.top - articleRect.top + rect.height / 2 - 9,
        relLeft: rect.right - articleRect.left + 6,
        range:range.cloneRange(),
        anchor:{start,end:start+selectedText.length,prefix:all.slice(Math.max(0,start-40),start),suffix:all.slice(start+selectedText.length,start+selectedText.length+40)},
      })
    }
    const handleSelectionChange = () => {
      if (rafId !== null) return
      rafId = window.requestAnimationFrame(checkSelection)
    }
    document.addEventListener('selectionchange', handleSelectionChange)
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId)
      document.removeEventListener('selectionchange', handleSelectionChange)
    }
  }, [])

  if (!popup) return null
  return (
    <div ref={floating} className="selection-popup" role="toolbar" aria-label={label} onPointerDown={event=>event.preventDefault()}>
      <button type="button" onClick={()=>{onAdd(popup);setPopup(null);window.getSelection()?.removeAllRanges()}}><MessageSquarePlus size={13}/><span>{label}</span></button>
      {onDiscuss&&popup.eventId&&<button type="button" onClick={()=>{onDiscuss(popup);setPopup(null);window.getSelection()?.removeAllRanges()}}><MessageSquare size={13}/><span>{discussionLabel}</span></button>}
    </div>
  )
})

const MessageAttachments = memo(function MessageAttachments({
  attachments,
  eventId,
  principalId,
  sessionId,
  t,
}: {
  attachments: EventPayload['attachments']
  eventId: string
  principalId?: string
  sessionId: string
  t: TFunction
}) {
  if (!attachments?.length) return null
  return (
    <div className="message-attachments">
      {attachments.map((attachment, index) => {
        const key = attachment.id ?? attachment.sha256 ?? `${attachment.name}-${index}`
        return attachment.media_type?.startsWith('image/') && attachment.id
          ? (
              <MessageImageAttachment
                attachment={attachment}
                eventId={attachment.source_event_id ?? eventId}
                key={key}
                principalId={principalId}
                sessionId={sessionId}
                t={t}
              />
            )
          : (
              <span className="message-attachment-chip" key={key}>
                <Paperclip size={12} />
                <strong>{attachment.name ?? t('composer.attachments.unnamed')}</strong>
                {typeof attachment.size_bytes === 'number' && <small>{formatFileSize(attachment.size_bytes)}</small>}
              </span>
            )
      })}
    </div>
  )
})

const MessageImageAttachment = memo(function MessageImageAttachment({
  attachment,
  eventId,
  principalId,
  sessionId,
  t,
}: {
  attachment: NonNullable<EventPayload['attachments']>[number]
  eventId: string
  principalId?: string
  sessionId: string
  t: TFunction
}) {
  const anchorRef = useRef<HTMLButtonElement>(null)
  const popoverRef = useRef<HTMLElement>(null)
  const hideTimerRef = useRef<number | null>(null)
  const requestRef = useRef<Promise<string> | null>(null)
  const objectUrlRef = useRef('')
  const [previewUrl, setPreviewUrl] = useState('')
  const [previewError, setPreviewError] = useState('')
  const attachmentId = attachment.id ?? ''
  const previewId = `attachment-preview-${eventId}-${attachmentId}`.replace(/[^a-zA-Z0-9_-]/g, '-')

  const cancelHide = useCallback(() => {
    if (hideTimerRef.current === null) return
    window.clearTimeout(hideTimerRef.current)
    hideTimerRef.current = null
  }, [])

  const positionPopover = useCallback(() => {
    const anchor = anchorRef.current
    const popover = popoverRef.current
    if (!anchor || !popover) return
    if (!popover.matches(':popover-open')) popover.showPopover()
    const anchorBox = anchor.getBoundingClientRect()
    const measured = popover.getBoundingClientRect()
    const gap = 8
    const availableAbove = anchorBox.top - gap - 12
    const below = availableAbove < measured.height && window.innerHeight - anchorBox.bottom > availableAbove
    const top = below
      ? Math.min(window.innerHeight - measured.height - 12, anchorBox.bottom + gap)
      : Math.max(12, anchorBox.top - measured.height - gap)
    const left = Math.min(
      Math.max(12, anchorBox.left),
      window.innerWidth - measured.width - 12,
    )
    popover.style.top = `${top}px`
    popover.style.left = `${Math.max(12, left)}px`
    popover.dataset.placement = below ? 'below' : 'above'
    popover.classList.add('is-positioned')
  }, [])

  const loadPreview = useCallback(() => {
    if (previewUrl) return Promise.resolve(previewUrl)
    if (requestRef.current) return requestRef.current
    const path = scopedSessionReadPath(
      `/api/sessions/${encodeURIComponent(sessionId)}/events/${encodeURIComponent(eventId)}/attachments/${encodeURIComponent(attachmentId)}`,
      principalId,
    )
    requestRef.current = DASHBOARD_API.response(path)
      .then(async response => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const url = URL.createObjectURL(await response.blob())
        objectUrlRef.current = url
        setPreviewUrl(url)
        return url
      })
      .catch(reason => {
        setPreviewError(reason instanceof Error ? reason.message : String(reason))
        throw reason
      })
      .finally(() => { requestRef.current = null })
    return requestRef.current
  }, [attachmentId, eventId, previewUrl, principalId, sessionId])

  const showPreview = useCallback(() => {
    cancelHide()
    setPreviewError('')
    positionPopover()
    void loadPreview().then(() => window.requestAnimationFrame(positionPopover)).catch(() => {})
  }, [cancelHide, loadPreview, positionPopover])

  const hidePreview = useCallback(() => {
    cancelHide()
    hideTimerRef.current = window.setTimeout(() => {
      const popover = popoverRef.current
      if (popover?.matches(':popover-open')) popover.hidePopover()
      popover?.classList.remove('is-positioned')
    }, 140)
  }, [cancelHide])

  useEffect(() => () => {
    cancelHide()
    if (objectUrlRef.current) URL.revokeObjectURL(objectUrlRef.current)
  }, [cancelHide])

  return (
    <span className="message-image-attachment" onPointerLeave={hidePreview}>
      <button
        ref={anchorRef}
        className="message-attachment-chip"
        type="button"
        aria-describedby={previewId}
        aria-label={t('composer.attachments.preview', { name: attachment.name ?? t('composer.attachments.unnamed') })}
        onPointerEnter={showPreview}
        onFocus={showPreview}
        onBlur={hidePreview}
        onClick={() => {
          void loadPreview().then(url => window.open(url, '_blank', 'noopener,noreferrer')).catch(() => {})
        }}
      >
        <Paperclip size={12} />
        <strong>{attachment.name ?? t('composer.attachments.unnamed')}</strong>
        {typeof attachment.size_bytes === 'number' && <small>{formatFileSize(attachment.size_bytes)}</small>}
      </button>
      <aside
        ref={popoverRef}
        className="message-attachment-preview"
        id={previewId}
        role="tooltip"
        popover="manual"
        onPointerEnter={cancelHide}
        onPointerLeave={hidePreview}
      >
        {previewUrl
          ? <img src={previewUrl} alt={attachment.name ?? t('composer.attachments.unnamed')} onLoad={positionPopover} />
          : previewError
            ? <span>{t('composer.attachments.previewUnavailable')}</span>
            : <span><LoaderCircle className="is-spinning" size={16} />{t('composer.attachments.loadingPreview')}</span>}
        <footer>
          <strong>{attachment.name ?? t('composer.attachments.unnamed')}</strong>
          {typeof attachment.size_bytes === 'number' && <small>{formatFileSize(attachment.size_bytes)}</small>}
        </footer>
      </aside>
    </span>
  )
})

const MessageSessionReferences = memo(function MessageSessionReferences({
  references,
  currentContextId,
  t,
}: {
  references: EventPayload['references']
  currentContextId: string
  t: TFunction
}) {
  if (!references?.length) return null
  return (
    <div className="message-session-references" aria-label={t('conversation.sessionReferences')}>
      {references.map(reference => (
        <span key={reference.session_id} title={reference.session_id}>
          <MessageSquare size={11} />
          <strong>@{reference.title || shortId(reference.session_id, 22)}</strong>
          {reference.context_id && reference.context_id !== currentContextId && (
            <small>{t('composer.sessionReferences.otherContext')}</small>
          )}
        </span>
      ))}
    </div>
  )
})

function formatFileSize(bytes: number): string {
  const mib = 1024 * 1024
  const kib = 1024
  if (bytes >= mib) return `${Number((bytes / mib).toFixed(1))} MiB`
  if (bytes >= kib) return `${Number((bytes / kib).toFixed(1))} KiB`
  return `${bytes} B`
}

const OptimisticMessageCard = memo(function OptimisticMessageCard({
  message,
  currentContextId,
  locale,
  t,
  onRetry,
}: {
  message: OptimisticMessage
  currentContextId: string
  locale: string
  t: TFunction
  onRetry: (message: OptimisticMessage) => void
}) {
  return (
    <article
      className={`message-row user optimistic-message is-${message.status}`}
      data-client-message-id={message.clientMessageId}
    >
      <div className="message-body">
        {message.text.trim()
          ? <MarkdownBody text={message.text} />
          : message.attachments.length ? null : t('conversation.noText')}
      </div>
      {message.attachments.length > 0 && (
        <div className="optimistic-message-attachments">
          {message.attachments.map(attachment => (
            <span key={attachment.id} title={attachment.name}>
              <Paperclip size={11} />
              <strong>{attachment.name}</strong>
              <small>{formatFileSize(attachment.size)}</small>
            </span>
          ))}
        </div>
      )}
      <MessageSessionReferences
        references={message.references.map(reference => ({
          kind: 'session',
          session_id: reference.sessionId,
          title: reference.title,
          context_id: reference.contextId,
        }))}
        currentContextId={currentContextId}
        t={t}
      />
      <div className={`optimistic-delivery-state is-${message.status}`} role="status" aria-live="polite">
        {message.status === 'sending'
          ? <LoaderCircle className="is-spinning" size={11} />
          : message.status === 'accepted'
            ? <Check size={11} />
            : <RefreshCw size={11} />}
        <span>{t(`conversation.optimistic.${message.status}`)}</span>
        {message.status === 'failed' && (
          <button type="button" onClick={() => onRetry(message)}>
            <RefreshCw size={11} />
            {t('conversation.optimistic.retry')}
          </button>
        )}
      </div>
      {message.status === 'failed' && message.error && (
        <small className="optimistic-delivery-error">{message.error}</small>
      )}
      <div className="message-meta">
        <time className="message-time">{formatTime(message.createdAt, locale)}</time>
      </div>
    </article>
  )
})

const ATTACHMENT_UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024

function dashboardDraftStorage(): Storage | undefined {
  try {
    return window.localStorage
  } catch {
    return undefined
  }
}

function composerAttachmentFromStage(
  stage: MessageAttachmentStageRecord,
  previous?: ComposerAttachment,
): ComposerAttachment {
  return {
    id: stage.stage_id,
    stageId: stage.stage_id,
    name: stage.name,
    mediaType: stage.media_type,
    size: stage.size_bytes,
    offset: stage.offset,
    status: stage.status,
    sha256: stage.sha256,
    previewUrl: previous?.previewUrl,
  }
}

async function stageComposerFile(
  sessionId: string,
  clientMessageId: string,
  file: File,
  onStage: (attachment: ComposerAttachment) => void,
): Promise<ComposerAttachment> {
  const stageId = `dashboard-stage-${Date.now()}-${Math.random().toString(16).slice(2)}`
  const collectionPath = `/api/sessions/${encodeURIComponent(sessionId)}/attachment-stages`
  let stage: MessageAttachmentStageRecord
  try {
    stage = await DASHBOARD_API.command<MessageAttachmentStageRecord>(collectionPath, 'POST', {
        stage_id: stageId,
        client_message_id: clientMessageId,
        name: file.name,
        media_type: file.type || 'application/octet-stream',
        size_bytes: file.size,
    })
  } catch (reason) {
    const recovered = await DASHBOARD_API.tryGet<MessageAttachmentStageRecord>(
      `${collectionPath}/${encodeURIComponent(stageId)}`,
    )
    if (!recovered) throw reason
    stage = recovered
  }
  let attachment = composerAttachmentFromStage(stage)
  attachment.previewUrl = file.type.startsWith('image/') ? URL.createObjectURL(file) : undefined
  onStage(attachment)

  while (attachment.status === 'uploading') {
    const offset = attachment.offset
    const end = Math.min(file.size, offset + ATTACHMENT_UPLOAD_CHUNK_BYTES)
    try {
      const updated = await DASHBOARD_API.upload<MessageAttachmentStageRecord>(
        `/api/sessions/${encodeURIComponent(sessionId)}/attachment-stages/${encodeURIComponent(stageId)}/content`,
        file.slice(offset, end),
        offset,
      )
      attachment = composerAttachmentFromStage(updated, attachment)
    } catch (reason) {
      // The response may have been lost after Runtime durably accepted the
      // chunk. Inspect the authoritative offset before deciding it failed.
      const recovered = await DASHBOARD_API.tryGet<MessageAttachmentStageRecord>(
        `/api/sessions/${encodeURIComponent(sessionId)}/attachment-stages/${encodeURIComponent(stageId)}`,
      )
      if (!recovered || (recovered.offset === offset && recovered.status === 'uploading')) {
        throw reason
      }
      attachment = composerAttachmentFromStage(recovered, attachment)
    }
    onStage(attachment)
    if (attachment.status === 'uploading' && attachment.offset <= offset) {
      throw new Error('Attachment upload made no durable progress')
    }
  }
  return attachment
}

// Keep draft input state below App. A keystroke should only reconcile the
// composer, not the full event history and every dashboard view.
export const Composer = memo(function Composer({
  directedCandidates,
  selectionRequest,
  onSelectionRequestHandled,
  inputRef,
  principalId,
  selectedSessionId,
  sending,
  readOnly,
  quotes,
  activeQuoteId,
  t,
  onActiveQuoteIdChange,
  onRemoveQuote,
  onUpdateQuoteComment,
  onSend,
  onError,
  modelInputPolicy,
  sessionCandidates,
  currentAgentId,
  currentContextId,
  questionContainerRef,
}: {
  directedCandidates: InputSelection[]
  selectionRequest: InputSelection | null
  onSelectionRequestHandled: () => void
  inputRef: RefObject<HTMLTextAreaElement | null>
  principalId: string
  selectedSessionId: string
  sending: boolean
  readOnly: boolean
  quotes: QuoteItem[]
  activeQuoteId: string
  t: TFunction
  onActiveQuoteIdChange: (quoteId: string) => void
  onRemoveQuote: (quoteId: string) => void
  onUpdateQuoteComment: (quoteId: string, comment: string) => void
  onSend: (
    message: string,
    attachments: ComposerAttachment[],
    references: ComposerSessionReference[],
    dispatchMode?: MessageDispatchMode,
    clientMessageId?: string,
    inputDestination?: InputDestination,
    onEnqueued?: () => void,
  ) => Promise<boolean>
  onError: (message: string) => void
  modelInputPolicy?: RuntimeStatus['model_input']
  sessionCandidates: SessionReferenceCandidate[]
  currentAgentId: string
  currentContextId: string
  questionContainerRef?: (node: HTMLDivElement | null) => void
}) {
  const [initialDraft] = useState(() => readSessionDraft(
    dashboardDraftStorage(),
    principalId,
    selectedSessionId,
  ))
  const [draftClientMessageId, setDraftClientMessageId] = useState(
    initialDraft?.clientMessageId ?? createDraftClientMessageId(),
  )
  const [message, setMessage] = useState(initialDraft?.text ?? '')
  const [inputSelection, setInputSelection] = useState<InputSelection | undefined>(initialDraft?.inputSelection)
  const [attachments, setAttachments] = useState<ComposerAttachment[]>(
    initialDraft?.attachments.map(attachment => ({ ...attachment })) ?? [],
  )
  const [sessionReferences, setSessionReferences] = useState<ComposerSessionReference[]>(
    initialDraft?.references.map(reference => ({ ...reference })) ?? [],
  )
  const [mentionRange, setMentionRange] = useState<SessionMentionRange | null>(null)
  const [mentionIndex, setMentionIndex] = useState(0)
  const [draggingFiles, setDraggingFiles] = useState(false)
  const [sendMenuOpen, setSendMenuOpen] = useState(false)
  const composingInput = useRef(false)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const attachmentPreviewRef = useRef<ComposerAttachment[]>(attachments)

  useEffect(() => {
    if (!selectionRequest || selectionRequest.sessionId !== selectedSessionId) return
    // An external card command must enter this keyed composer's persisted draft.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setInputSelection(selectionRequest)
    setDraftClientMessageId(createDraftClientMessageId())
    onSelectionRequestHandled()
    inputRef.current?.focus({ preventScroll: true })
  }, [inputRef, onSelectionRequestHandled, selectedSessionId, selectionRequest])

  useEffect(() => {
    attachmentPreviewRef.current = attachments
  }, [attachments])

  useEffect(() => () => {
    attachmentPreviewRef.current.forEach(attachment => {
      if (attachment.previewUrl) URL.revokeObjectURL(attachment.previewUrl)
    })
  }, [])

  useEffect(() => {
    writeSessionDraft(dashboardDraftStorage(), {
      version: 1,
      principalId,
      sessionId: selectedSessionId,
      clientMessageId: draftClientMessageId,
      text: message,
      attachments: attachments.map(attachment => ({
        id: attachment.id,
        stageId: attachment.stageId,
        name: attachment.name,
        mediaType: attachment.mediaType,
        size: attachment.size,
        offset: attachment.offset,
        status: attachment.status,
        sha256: attachment.sha256,
        error: attachment.error,
      })),
      references: sessionReferences,
      inputSelection,
      updatedAt: new Date().toISOString(),
    })
  }, [attachments, draftClientMessageId, inputSelection, message, principalId, selectedSessionId, sessionReferences])

  useEffect(() => {
    if (!selectedSessionId || attachments.length === 0) return
    let active = true
    const stageIds = attachments.map(attachment => attachment.stageId)
    void Promise.allSettled(stageIds.map(stageId => DASHBOARD_API.get<MessageAttachmentStageRecord>(
      `/api/sessions/${encodeURIComponent(selectedSessionId)}/attachment-stages/${encodeURIComponent(stageId)}`,
    ))).then(results => {
      if (!active) return
      const unavailable = results.find(result => result.status === 'rejected'
        && !(result.reason instanceof DashboardApiError && result.reason.status === 404))
      if (unavailable?.status === 'rejected') throw unavailable.reason
      const available = results.flatMap(result => result.status === 'fulfilled' ? [result.value] : [])
      if (available.length === stageIds.length && available.every(record => record.status === 'consumed')) {
        clearSessionDraft(dashboardDraftStorage(), principalId, selectedSessionId)
        setMessage('')
        setSessionReferences([])
        setAttachments([])
        setDraftClientMessageId(createDraftClientMessageId())
        return
      }
      const byId = new Map(available.map(record => [record.stage_id, record]))
      setAttachments(current => current
        .filter(attachment => byId.has(attachment.stageId))
        .map(attachment => composerAttachmentFromStage(byId.get(attachment.stageId)!, attachment)))
      if (available.length !== stageIds.length) onError(t('composer.attachments.expired'))
    }).catch(reason => {
      if (active) onError(reason instanceof Error ? reason.message : String(reason))
    })
    return () => { active = false }
    // Reconcile once when this keyed Composer mounts. Attachment progress
    // updates below are already authoritative responses from the same API.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [principalId, selectedSessionId])

  const clearDraft = useCallback(() => {
    clearSessionDraft(dashboardDraftStorage(), principalId, selectedSessionId)
    setMessage('')
    setSessionReferences([])
    setMentionRange(null)
    setInputSelection(undefined)
    setAttachments(current => {
      current.forEach(attachment => attachment.previewUrl && URL.revokeObjectURL(attachment.previewUrl))
      return []
    })
    setDraftClientMessageId(createDraftClientMessageId())
  }, [principalId, selectedSessionId])

  const submit = useCallback(async (dispatchMode?: MessageDispatchMode) => {
    if (readOnly) return
    setSendMenuOpen(false)
    if (attachments.some(attachment => attachment.status !== 'ready')) {
      onError(t('composer.attachments.notReady'))
      return
    }
    let cleared = false
    const clearOnce = () => {
      if (cleared) return
      cleared = true
      clearDraft()
    }
    if (await onSend(
      message,
      attachments,
      sessionReferences,
      inputSelection ? 'parallel' : dispatchMode,
      draftClientMessageId,
      inputSelection?.destination,
      clearOnce,
    )) {
      clearOnce()
    }
  }, [attachments, clearDraft, draftClientMessageId, inputSelection, message, onError, onSend, readOnly, sessionReferences, t])

  const mentionCandidates = useMemo<Array<SessionReferenceCandidate & { selection?: InputSelection }>>(() => {
    if (!mentionRange) return []
    const directed = directedCandidates.filter(item => {
      const id = item.destination.kind === 'thread' ? item.destination.thread_id : item.destination.objective_id
      return item.sessionId === selectedSessionId && `${item.label} ${id}`.toLowerCase().includes(mentionRange.query.toLowerCase())
    }).map(selection => ({
      id: selection.destination.kind === 'thread' ? selection.destination.thread_id : selection.destination.objective_id,
      agent_id: currentAgentId, context_id: currentContextId, title: selection.label,
      status: 'active' as const, last_activity_at: '', selection,
    }))
    return [...directed, ...rankSessionReferenceCandidates(
      sessionCandidates,
      currentAgentId,
      currentContextId,
      selectedSessionId,
      mentionRange.query,
    )].slice(0, 12)
  }, [currentAgentId, currentContextId, directedCandidates, mentionRange, selectedSessionId, sessionCandidates])

  const selectSessionReference = useCallback((candidate: SessionReferenceCandidate & { selection?: InputSelection }) => {
    if (!mentionRange) return
    if (candidate.selection) {
      setInputSelection(candidate.selection)
      setDraftClientMessageId(createDraftClientMessageId())
      // Destination is structured metadata, never an instruction parsed out of text.
      setMessage(message.slice(0, mentionRange.start) + message.slice(mentionRange.end))
      setMentionRange(null)
      setMentionIndex(0)
      window.requestAnimationFrame(() => inputRef.current?.focus())
      return
    }
    const inserted = insertSessionMention(message, mentionRange, candidate.title)
    setMessage(inserted.text)
    setSessionReferences(current => current.some(item => item.sessionId === candidate.id)
      ? current
      : [...current, {
          sessionId: candidate.id,
          title: candidate.title,
          contextId: candidate.context_id,
        }])
    setMentionRange(null)
    setMentionIndex(0)
    window.requestAnimationFrame(() => {
      inputRef.current?.focus()
      inputRef.current?.setSelectionRange(inserted.cursor, inserted.cursor)
    })
  }, [inputRef, mentionRange, message])

  const addFiles = useCallback(async (files: FileList | File[]) => {
    if (readOnly) return
    if (!selectedSessionId) {
      onError(t('composer.attachments.sessionRequired'))
      return
    }
    const incoming = Array.from(files)
    if (!incoming.length) return
    if (modelInputPolicy
      && attachments.length + incoming.length > modelInputPolicy.max_artifacts_per_import) {
      onError(t('composer.attachments.tooMany', {
        count: modelInputPolicy.max_artifacts_per_import,
      }))
      return
    }
    if (modelInputPolicy
      && incoming.some(file => file.size > modelInputPolicy.max_artifact_bytes)) {
      onError(t('composer.attachments.fileTooLarge', {
        size: formatFileSize(modelInputPolicy.max_artifact_bytes),
      }))
      return
    }
    const totalBytes = attachments.reduce((total, item) => total + item.size, 0)
      + incoming.reduce((total, file) => total + file.size, 0)
    if (modelInputPolicy && totalBytes > modelInputPolicy.max_import_bytes) {
      onError(t('composer.attachments.totalTooLarge', {
        size: formatFileSize(modelInputPolicy.max_import_bytes),
      }))
      return
    }
    for (const file of incoming) {
      let stagedId = ''
      try {
        await stageComposerFile(selectedSessionId, draftClientMessageId, file, attachment => {
          stagedId = attachment.stageId
          setAttachments(current => {
            const existing = current.findIndex(item => item.stageId === attachment.stageId)
            if (existing < 0) return [...current, attachment]
            const next = [...current]
            next[existing] = attachment
            return next
          })
        })
      } catch (reason) {
        const detail = reason instanceof Error ? reason.message : String(reason)
        if (stagedId) {
          setAttachments(current => current.map(attachment => attachment.stageId === stagedId
            ? { ...attachment, error: detail }
            : attachment))
        }
        onError(detail)
      }
    }
  }, [attachments, draftClientMessageId, modelInputPolicy, onError, readOnly, selectedSessionId, t])

  const removeComposerAttachment = useCallback((attachment: ComposerAttachment) => {
    if (attachment.previewUrl) URL.revokeObjectURL(attachment.previewUrl)
    setAttachments(current => current.filter(item => item.stageId !== attachment.stageId))
    if (!selectedSessionId) return
    void DASHBOARD_API.command<void>(
      `/api/sessions/${encodeURIComponent(selectedSessionId)}/attachment-stages/${encodeURIComponent(attachment.stageId)}`,
      'DELETE',
    ).catch(reason => onError(reason instanceof Error ? reason.message : String(reason)))
  }, [onError, selectedSessionId])

  const attachmentsReady = attachments.every(attachment => attachment.status === 'ready')

  return (
    <div
      id="dashboard-composer"
      className={`composer ${draggingFiles ? 'dragging-files' : ''} ${readOnly ? 'read-only' : ''} ${inputSelection ? 'has-steering' : ''}`}
      onDragEnter={event => {
        if (event.dataTransfer.types.includes('Files')) {
          event.preventDefault()
          setDraggingFiles(true)
        }
      }}
      onDragOver={event => {
        if (event.dataTransfer.types.includes('Files')) event.preventDefault()
      }}
      onDragLeave={event => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDraggingFiles(false)
      }}
      onDrop={event => {
        event.preventDefault()
        setDraggingFiles(false)
        void addFiles(event.dataTransfer.files)
      }}
    >
      <div className="question-composer-slot" ref={questionContainerRef} />
      {inputSelection && <SteeringTarget selection={inputSelection} onClear={() => { setInputSelection(undefined); setDraftClientMessageId(createDraftClientMessageId()) }} />}
      <span className="composer-prompt">›</span>
      <div className="composer-input-area">
        {sessionReferences.length > 0 && (
          <div className="composer-session-references" aria-label={t('composer.sessionReferences.selected')}>
            {sessionReferences.map(reference => (
              <span key={reference.sessionId} title={reference.sessionId}>
                <MessageSquare size={12} />
                <strong>@{reference.title}</strong>
                {reference.contextId !== currentContextId && <small>{t('composer.sessionReferences.otherContext')}</small>}
                <button
                  type="button"
                  title={t('composer.sessionReferences.remove')}
                  onClick={() => setSessionReferences(current => current.filter(item => item.sessionId !== reference.sessionId))}
                >
                  <X size={11} />
                </button>
              </span>
            ))}
          </div>
        )}
        {attachments.length > 0 && (
          <div className="composer-attachments">
            {attachments.map(attachment => (
              <div className="composer-attachment" key={attachment.id}>
                {attachment.previewUrl
                  ? <img src={attachment.previewUrl} alt="" />
                  : <FileText size={15} />}
                <span>
                  <strong>{attachment.name}</strong>
                  <small>
                    {(attachment.size < 1024 * 1024 ? attachment.size / 1024 : attachment.size / 1024 / 1024)
                      .toFixed(attachment.size < 1024 * 1024 ? 0 : 1)}
                    {' '}{attachment.size < 1024 * 1024 ? 'KB' : 'MB'}
                    {' · '}{t(`composer.attachments.status.${attachment.status}`)}
                    {attachment.status === 'uploading' && attachment.size > 0
                      ? ` ${Math.min(100, Math.round(attachment.offset / attachment.size * 100))}%`
                      : ''}
                  </small>
                  {attachment.error && <small className="composer-attachment-error">{attachment.error}</small>}
                </span>
                <button
                  type="button"
                  title={t('composer.attachments.remove')}
                  onClick={() => removeComposerAttachment(attachment)}
                >
                  <X size={12} />
                </button>
              </div>
            ))}
          </div>
        )}
        {quotes.length > 0 && (
          <div className="quote-badges">
            {quotes.map((quote, index) => (
              <div className={`quote-badge ${activeQuoteId === quote.id ? 'active' : ''}`} key={quote.id}>
                <button
                  className="quote-badge-btn"
                  type="button"
                  onClick={() => onActiveQuoteIdChange(activeQuoteId === quote.id ? '' : quote.id)}
                >
                  <span className="quote-badge-num">{index + 1}</span>
                  {quote.comment.trim() && <span className="quote-badge-dot" />}
                </button>
                <button
                  className="quote-badge-x"
                  type="button"
                  title={t('conversation.removeQuote')}
                  onClick={() => {
                    onRemoveQuote(quote.id)
                    if (activeQuoteId === quote.id) onActiveQuoteIdChange('')
                  }}
                >
                  ×
                </button>
              </div>
            ))}
          </div>
        )}
        {activeQuoteId && (() => {
          const activeQuote = quotes.find(quote => quote.id === activeQuoteId)
          if (!activeQuote) return null
          return (
            <div className="quote-comment-area">
              <div className="quote-comment-text">{activeQuote.text}</div>
              <textarea
                className="quote-comment-input"
                placeholder={t('conversation.commentPlaceholder')}
                rows={2}
                value={activeQuote.comment}
                onChange={event => onUpdateQuoteComment(activeQuote.id, event.target.value)}
              />
            </div>
          )
        })()}
        <textarea
          ref={inputRef}
          aria-label={t('composer.inputAriaLabel')}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          enterKeyHint={shouldSubmitOnEnter() ? undefined : 'enter'}
          spellCheck={false}
          disabled={sending || readOnly}
          onChange={event => {
            const next = event.target.value
            setMessage(next)
            setMentionRange(sessionMentionAt(next, event.target.selectionStart ?? next.length))
            setMentionIndex(0)
          }}
          onSelect={event => {
            const currentText = event.currentTarget.value
            setMentionRange(sessionMentionAt(currentText, event.currentTarget.selectionStart ?? currentText.length))
          }}
          onCompositionStart={() => { composingInput.current = true }}
          onCompositionEnd={() => { composingInput.current = false }}
          onPaste={event => {
            const files = Array.from(event.clipboardData.items)
              .filter(item => item.kind === 'file')
              .map(item => item.getAsFile())
              .filter((file): file is File => file !== null)
            if (files.length === 0) return
            event.preventDefault()
            void addFiles(files)
          }}
          onKeyDown={event => {
            if (composingInput.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
            if (mentionRange && mentionCandidates.length > 0) {
              if (event.key === 'ArrowDown') {
                event.preventDefault()
                setMentionIndex(index => (index + 1) % mentionCandidates.length)
                return
              }
              if (event.key === 'ArrowUp') {
                event.preventDefault()
                setMentionIndex(index => (index + mentionCandidates.length - 1) % mentionCandidates.length)
                return
              }
              if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault()
                selectSessionReference(mentionCandidates[mentionIndex] ?? mentionCandidates[0])
                return
              }
              if (event.key === 'Escape') {
                event.preventDefault()
                setMentionRange(null)
                return
              }
            }
            if (event.key === 'Enter' && !event.shiftKey) {
              const hasModifier = event.altKey || event.ctrlKey || event.metaKey
              if (!hasModifier && !shouldSubmitOnEnter()) return
              event.preventDefault()
              if (event.altKey) {
                void submit('parallel')
              } else if (event.ctrlKey || event.metaKey) {
                void submit('follow_up')
              } else {
                void submit()
              }
            }
          }}
          placeholder={readOnly
            ? t('composer.readOnlyPlaceholder')
            : selectedSessionId
              ? t('composer.placeholder')
              : t('composer.noSessionPlaceholder')}
          rows={1}
          value={message}
        />
        {mentionRange && (
          <div className="session-mention-menu" role="listbox" aria-label={t('steering.menu')}>
            {mentionCandidates.map((candidate, index) => (
              <button
                className={index === mentionIndex ? 'active' : ''}
                key={candidate.id}
                type="button"
                role="option"
                aria-selected={index === mentionIndex}
                onMouseDown={event => event.preventDefault()}
                onClick={() => selectSessionReference(candidate)}
              >
                <MessageSquare size={13} />
                <span>
                  <strong>{candidate.title}</strong>
                  <small>{candidate.selection ? t(candidate.selection.destination.kind === 'thread' ? 'steering.intervene' : candidate.selection.destination.reply_to_request_id ? 'steering.reply' : 'steering.supplement') : candidate.context_id === currentContextId
                    ? t('composer.sessionReferences.currentContext')
                    : t('composer.sessionReferences.otherContext')}</small>
                </span>
                <code title={candidate.id}>{shortId(candidate.id)}</code>
              </button>
            ))}
            {mentionCandidates.length === 0 && (
              <p>{t('composer.sessionReferences.empty')}</p>
            )}
          </div>
        )}
      </div>
      <input
        ref={fileInputRef}
        className="composer-file-input"
        type="file"
        multiple
        disabled={sending || readOnly}
        onChange={event => {
          if (event.target.files) void addFiles(event.target.files)
          event.target.value = ''
        }}
      />
      <button
        className="attachment-button"
        type="button"
        title={t('composer.attachments.add')}
        disabled={sending || readOnly}
        onClick={() => fileInputRef.current?.click()}
      >
        <Paperclip size={15} />
      </button>
      <div className="send-control">
        {sendMenuOpen && (
          <div className="send-mode-menu" role="menu" aria-label={t('composer.modes.menu')}>
            <button type="button" role="menuitem" onClick={() => void submit('interrupt')}>
              <strong>{t('composer.modes.interrupt')}</strong>
              <span>{t('composer.modes.interruptHint')}</span>
            </button>
            <button type="button" role="menuitem" onClick={() => void submit('parallel')}>
              <strong>{t('composer.modes.parallel')}</strong>
              <span>{t('composer.modes.parallelHint')}</span>
            </button>
            <button type="button" role="menuitem" onClick={() => void submit('follow_up')}>
              <strong>{t('composer.modes.followUp')}</strong>
              <span>{t('composer.modes.followUpHint')}</span>
            </button>
          </div>
        )}
        <button
          className="send-button"
          aria-label={t('composer.send')}
          title={t('composer.modes.defaultHint')}
          disabled={(!message.trim() && quotes.length === 0 && attachments.length === 0 && sessionReferences.length === 0) || !attachmentsReady || sending || readOnly}
          type="button"
          onClick={() => void submit()}
        >
          <Send size={15} /><span>{t('composer.send')}</span>
        </button>
        <button
          className="send-mode-button"
          aria-label={t('composer.modes.menu')}
          title={t('composer.modes.menu')}
          disabled={(!message.trim() && quotes.length === 0 && attachments.length === 0 && sessionReferences.length === 0) || !attachmentsReady || sending || readOnly}
          type="button"
          aria-expanded={sendMenuOpen}
          onClick={() => setSendMenuOpen(open => !open)}
        >
          <ChevronDown size={13} />
        </button>
      </div>
    </div>
  )
})

export default function App() {
  const { t, i18n } = useTranslation()
  const location = useLocation()
  const navigate = useNavigate()
  const route = useMemo(() => parseDashboardRoute(location.pathname), [location.pathname])
  const view = route.view
  const cognitionView = route.cognitionView ?? 'mind'
  const [accentTheme, setAccentTheme] = useState<AccentTheme>(initialAccentTheme)
  const [appearanceMode, setAppearanceMode] = useState<AppearanceMode>(initialAppearanceMode)
  const [systemPrefersDark, setSystemPrefersDark] = useState(initialSystemPrefersDark)
  const [showReasoningSummary, setShowReasoningSummary] = useState(initialShowReasoningSummary)
  const [responseAnnotationsMode, setResponseAnnotationsMode] = useState<'on' | 'off' | null>(null)
  const [changingResponseAnnotations, setChangingResponseAnnotations] = useState(false)
  const [conversationLayout, setConversationLayout] = useState<ConversationLayout>(initialConversationLayout)
  const [conversationMobileLane, setConversationMobileLane] = useState<ConversationMobileLane>('dialogue')
  const [objectiveTintEnabled, setObjectiveTintEnabled] = useState(initialObjectiveTintEnabled)
  const [tintDimension, setTintDimension] = useState<TintDimension>(initialTintDimension)
  // Once the operator has picked a dimension, the automatic default steps
  // aside for good: it exists to open on a sensible view, not to keep
  // overriding a deliberate choice.
  const [tintDimensionChosen, setTintDimensionChosen] = useState(initialTintDimensionChosen)
  const [requestedObjectiveFilterId, setSelectedObjectiveFilterId] = useState('')
  const [requestedThreadGroupFilterId, setSelectedThreadGroupFilterId] = useState('')
  const [requestedSupervisorFilterId, setSelectedSupervisorFilterId] = useState('')
  const [dialogueCurrentSessionOnly, setDialogueCurrentSessionOnly] = useState(
    () => initialBooleanPreference('morphz.dashboard.dialogueActivity.currentSessionOnly', false),
  )
  const [themeMenuOpen, setThemeMenuOpen] = useState(false)
  const [status, setStatus] = useState<RuntimeStatus | null>(null)
  const [catalogReady, setCatalogReady] = useState(false)
  const [agents, setAgents] = useState<AgentRecord[]>([])
  const [contexts, setContexts] = useState<ContextRecord[]>([])
  const [sessions, setSessions] = useState<SessionRecord[]>([])
  const [delegations, setDelegations] = useState<DelegationRecord[]>([])
  const [delegationPage, setDelegationPage] = useState<{contextId:string;cursor:string|null}>({contextId:'',cursor:null})
  const [executionTargets, setExecutionTargets] = useState<ExecutionTargetSummary[]>([])
  const [executionNodes, setExecutionNodes] = useState<ExecutionNodeSummary[]>([])
  const [capabilityLeases, setCapabilityLeases] = useState<CapabilityLeaseSummary[]>([])
  const [executionJobs, setExecutionJobs] = useState<ExecutionJobSummary[]>([])
  const [cloudSandbox, setCloudSandbox] = useState<CloudSandboxStatus | null>(null)
  const [sandboxClockNowMs, setSandboxClockNowMs] = useState(() => Date.now())
  const [cloudSandboxBusy, setCloudSandboxBusy] = useState(false)
  const [cloudSandboxError, setCloudSandboxError] = useState('')
  const [executionJobScope,setExecutionJobScope]=useState<string | null>(null)
  const executionJobScopeRef=useRef<string | null>(null)
  const executionJobPageScopeRef=useRef<string | null>(null)
  const runtimeReadEpoch=useRef(0)

  const [schedulerSnapshot, setSchedulerSnapshot] = useState<SchedulerSnapshot | null>(null)
  const workControlVersion = useRef(0)
  const [attentionAcknowledgements, setAttentionAcknowledgements] = useState<AttentionAcknowledgement[]>([])
  const [acknowledgingAttentionKey, setAcknowledgingAttentionKey] = useState('')
  const [schedulerHistoryDisplayLimit, setSchedulerHistoryDisplayLimit] = useState(SCHEDULER_HISTORY_PAGE_SIZE)
  const [threadDetail, setThreadDetail] = useState<ThreadDetailResponse | null>(null)
  const [dialogueActivityOpen, setDialogueActivityOpen] = useStoredDisclosure('morphz.dashboard.dialogueActivity.open', true)
  const [dialogueActivityVisible, setDialogueActivityVisible] = useStoredDisclosure('morphz.dashboard.dialogueActivity.visible', true)
  const [agentContextsOpen, setAgentContextsOpen] = useStoredDisclosure('morphz.dashboard.contextMenu.agentContexts', false)
  const [immersiveMode, setImmersiveMode] = useStoredDisclosure('morphz.dashboard.immersiveMode', false)
  const [expandedDialogueThreadId, setExpandedDialogueThreadId] = useState('')
  const [dialogueThreadDetail, setDialogueThreadDetail] = useState<ThreadDetailResponse | null>(null)
  const [projectionAudit, setProjectionAudit] = useState<MindProjectionAudit | null>(null)
  const [auditingProjection, setAuditingProjection] = useState(false)
  const [contextOverview, setContextOverview] = useState<ContextOverviewResponse | null>(null)
  const [runtimeOverview, setRuntimeOverview] = useState<RuntimeOverview | null>(null)
  const [runtimeOverviewLoading, setRuntimeOverviewLoading] = useState(false)
  const [runtimeOverviewError, setRuntimeOverviewError] = useState('')
  const [modelUsagePage, setModelUsagePage] = useState<ModelUsagePage | null>(null)
  const [initialUsages, setInitialUsages] = useState<ContextUsage[]>([])
  const [liveUsages, setLiveUsages] = useState<ContextUsage[]>([])
  const [eventHistoryPage, setEventHistoryPage] = useState<EventHistoryResponse | null>(null)
  const [mindTransactionPage, setMindTransactionPage] = useState<EventHistoryResponse | null>(null)
  const [eventHistoryFilters, setEventHistoryFilters] = useState<EventHistoryFilters>({ sessionId: '', principalId: '', threadId: '', activationId: '', actor: '', topic: '', search: '', afterSequence: '', startTime: '', endTime: '' })
  const [eventHistoryBeforeSequence, setEventHistoryBeforeSequence] = useState('')
  const [eventHistoryCursorHistory, setEventHistoryCursorHistory] = useState<string[]>([])
  const [contextView, setContextView] = useState<ContextViewResponse | null>(null)
  const [contextEncoding, setContextEncoding] = useState<ContextEncodingResponse | null>(null)
  const [events, setEvents] = useState<MorphzEvent[]>([])
  const [eventsSessionId, setEventsSessionId] = useState('')
  const [latestContextInspect, setLatestContextInspect] = useState<MorphzEvent | null>(null)
  const [contextInspectTab, setContextInspectTab] = useState<ContextInspectTab>('encoding')
  const [contextInspectCopied, setContextInspectCopied] = useState(false)
  const [sexprReader, setSexprReader] = useState<SExpressionReaderRequest | null>(null)
  const [systemPrompt, setSystemPrompt] = useState<SystemPromptInspection | null>(null)
  const [systemPromptLoading, setSystemPromptLoading] = useState(false)
  const [systemPromptCopied, setSystemPromptCopied] = useState(false)
  const [liveModelState, dispatchModelStream] = useReducer(modelStreamReducer, createLiveModelState())
  const [selectedAgentId, setSelectedAgentId] = useState('')
  const [selectedContextId, setSelectedContextId] = useState(route.contextId || '')
  const [selectedSessionId, setSelectedSessionId] = useState(route.sessionId || '')
  const [selectedFrameId, setSelectedFrameId] = useState('')
  const [activeFramesOnly, setActiveFramesOnly] = useState(true)
  const [recallQuery, setRecallQuery] = useState('')
  const [recallMatches, setRecallMatches] = useState<RecallSearchHit[]>([])
  const [dialogueSearchQuery, setDialogueSearchQuery] = useState('')
  const [dialogueSearchMatches, setDialogueSearchMatches] = useState<DialogueHistorySearchHit[]>([])
  const [dialogueSearchOpen, setDialogueSearchOpen] = useState(false)
  const [dialogueSearchSubmitted, setDialogueSearchSubmitted] = useState(false)
  const [dialogueSearchBusy, setDialogueSearchBusy] = useState(false)
  const [pendingDialogueSearchHit, setPendingDialogueSearchHit] = useState<DialogueHistorySearchHit | null>(null)
  const [frameLineage, setFrameLineage] = useState<FrameRecallPage | null>(null)
  const [recallIndex, setRecallIndex] = useState<RecallIndexAudit | null>(null)
  const [recallBusy, setRecallBusy] = useState(false)
  const [mutatingFrameId, setMutatingFrameId] = useState('')
  const [contextMenuOpen, setContextMenuOpen] = useState(false)
  const [sessionMenuOpen, setSessionMenuOpen] = useState(false)
  const [conversationSessionMenuOpen, setConversationSessionMenuOpen] = useState(false)
  const [principalMenuOpen, setPrincipalMenuOpen] = useState(false)
  const [principalSearchQuery, setPrincipalSearchQuery] = useState('')
  const [principalSearchEntries, setPrincipalSearchEntries] = useState<PrincipalDirectoryEntry[]>([])
  const [principalSearchCursor, setPrincipalSearchCursor] = useState('')
  const [principalSearchBusy, setPrincipalSearchBusy] = useState(false)
  const [principalScope, setPrincipalScope] = useState<PrincipalDirectoryEntry | null>(null)
  const [creatingContext, setCreatingContext] = useState(false)
  const [creatingSession, setCreatingSession] = useState(false)
  const [catalogMutationKey, setCatalogMutationKey] = useState('')
  const [appDialog, setAppDialog] = useState<AppDialogRequest | null>(null)
  const [wsStatus, setWsStatus] = useState<'connecting' | 'connected' | 'disconnected'>('connecting')
  const [sending, setSending] = useState(false)
  const [optimisticMessages, setOptimisticMessages] = useState<OptimisticMessage[]>([])
  const [changingReasoning, setChangingReasoning] = useState(false)
  const [changingModel, setChangingModel] = useState(false)
  const [changingPermission, setChangingPermission] = useState(false)
  const [changingExecutionTarget, setChangingExecutionTarget] = useState(false)
  const [contextTokenBudget, setContextTokenBudget] = useState<(ContextTokenBudget & { sessionId: string }) | null>(null)
  const budgetRequest = useRef(0)
  const [contextTokenBudgetDraft, setContextTokenBudgetDraft] = useState('')
  const [contextTokenBudgetOpen, setContextTokenBudgetOpen] = useState(false)
  const [changingContextTokenBudget, setChangingContextTokenBudget] = useState(false)
  const [cognitiveCoordination, setCognitiveCoordination] = useState<ContextCapabilityBinding | null>(null)
  const [changingCognitiveCoordination, setChangingCognitiveCoordination] = useState(false)
  const [cognitiveCoordinationStatus, setCognitiveCoordinationStatus] = useState<CognitiveCoordinationStatus | null>(null)
  const [cognitiveCoordinationStatusError, setCognitiveCoordinationStatusError] = useState('')
  const [cognitiveCoordinationStatusOpen, setCognitiveCoordinationStatusOpen] = useState(false)
  const [loadingCognitiveCoordinationStatus, setLoadingCognitiveCoordinationStatus] = useState(false)
  const [pausingObjectiveId, setPausingObjectiveId] = useState('')
  const [resumingObjectiveId, setResumingObjectiveId] = useState('')
  const [editingObjectiveId, setEditingObjectiveId] = useState('')
  const [deletingObjectiveId, setDeletingObjectiveId] = useState('')
  const [mutatingThreadId, setMutatingThreadId] = useState('')
  const [mutatingDelegationId, setMutatingDelegationId] = useState('')
  const [expandedObjectiveIds, setExpandedObjectiveIds] = useState<Set<string>>(() => new Set())
  const [decidingApprovalId, setDecidingApprovalId] = useState('')
  const [mutatingScheduleId, setMutatingScheduleId] = useState('')
  const [copiedMessageId, setCopiedMessageId] = useState('')
  const [retryingTurnEventId, setRetryingTurnEventId] = useState('')
  const [pendingTurn, setPendingTurn] = useState<PendingTurnState | null>(null)
  const [error, setError] = useState('')
  const [sessionEventsError, setSessionEventsError] = useState<{ sessionId: string; message: string } | null>(null)
  const [quotes, setQuotes] = useState<QuoteItem[]>([])
  const [selectionRequest, setSelectionRequest] = useState<InputSelection | null>(null)
  const consumeSelectionRequest = useCallback(() => setSelectionRequest(null), [])
  const [activeQuoteId, setActiveQuoteId] = useState('')
  const [inlineCommentQuoteId, setInlineCommentQuoteId] = useState('')
  const conversationEnd = useRef<HTMLDivElement>(null)
  const conversationLaneRef = useRef<HTMLDivElement>(null)
  const conversationMessageListRef = useRef<HTMLDivElement>(null)
  const executionOutputEnd = useRef<HTMLDivElement>(null)
  const executionOutputLaneRef = useRef<HTMLDivElement>(null)
  const executionOutputListRef = useRef<HTMLDivElement>(null)
  const executionOutputPinnedToEnd = useRef(true)
  const composerInputRef = useRef<HTMLTextAreaElement>(null)
  const [mobileComposerControlsOpen, setMobileComposerControlsOpen] = useState(false)
  const [showJumpToLatestConversation, setShowJumpToLatestConversation] = useState(false)
  const [showJumpToLatestExecution, setShowJumpToLatestExecution] = useState(false)
  const [messageWindow, setMessageWindow] = useState<MessageWindowState>(() => freshMessageWindow())
  const [eventHistoryCursor, setEventHistoryCursor] = useState<number | null>(null)
  const [loadingOlderEvents, setLoadingOlderEvents] = useState(false)
  const loadingOlder = useRef(false)
  const eventHistoryCursorRef = useRef<{ sessionId: string, nextBeforeSequence: number | null }>({
    sessionId: '',
    nextBeforeSequence: null,
  })
  const eventDeltaCursorRef = useRef<{ sessionId: string, initialized: boolean, latestSequence: number }>({
    sessionId: '',
    initialized: false,
    latestSequence: 0,
  })
  const attentionDeltaCursorRef = useRef<{ contextId: string, initialized: boolean, latestSequence: number }>({
    contextId: '',
    initialized: false,
    latestSequence: 0,
  })
  const locatingDialogueSearchEvent = useRef('')
  const pendingScrollRestore = useRef<PendingScrollRestore | null>(null)
  const wasSending = useRef(false)
  const conversationPinnedToEnd = useRef(true)
  const lastProgrammaticScroll = useRef(0)
  const lastExecutionProgrammaticScroll = useRef(0)
  const viewFrameRef = useRef<HTMLDivElement>(null)
  const dialogueThreadReloadRef = useRef<() => Promise<void>>(async () => {})
  const sessionLoadInFlight = useRef(false)
  const sessionLoadQueued = useRef<{ sessionId: string, contextId: string, invalidated?: readonly AuthoritativeQuery[] } | null>(null)
  const loadSessionRef = useRef<(sessionId: string, contextId: string, invalidated?: readonly AuthoritativeQuery[]) => Promise<void>>(async () => {})
  const contextSelectorRef = useRef<HTMLDivElement>(null)
  const sessionSelectorRef = useRef<HTMLDivElement>(null)
  const conversationSessionSelectorRef = useRef<HTMLDivElement>(null)
  const principalSelectorRef = useRef<HTMLDivElement>(null)
  const themeSelectorRef = useRef<HTMLDivElement>(null)
  const contextTokenBudgetRef = useRef<HTMLDivElement>(null)
  const contextTokenBudgetPopoverRef = useRef<HTMLDivElement>(null)
  const cognitiveCoordinationNetworkRef = useRef<HTMLDivElement>(null)
  const cognitiveCoordinationPopoverRef = useRef<HTMLDivElement>(null)
  const appDialogRef = useRef<AppDialogRequest | null>(null)
  const userInputDialogRef = useRef<UserInputDialogHandle>(null)
  const [questionComposerSlot, setQuestionComposerSlot] = useState<HTMLDivElement | null>(null)
  const appDialogSequence = useRef(0)
  const principalSearchRequestSequence = useRef(0)
  const executionTargetCatalogRequestRef = useRef('')
  const targetCatalogFetchRef = useRef<{ scopeKey: string; fetchedAtMs: number; inFlight: boolean }>({
    scopeKey: '',
    fetchedAtMs: 0,
    inFlight: false,
  })
  const targetCatalogEpochRef = useRef(0)
  const cloudSandboxSupportRef = useRef<'unknown' | 'available' | 'unsupported'>('unknown')
  const cloudSandboxRef = useRef<CloudSandboxStatus | null>(null)
  const sessionsRef = useRef<SessionRecord[]>([])
  const selectedExecutionTargetIdRef = useRef<string | null>(null)
  const sandboxWakeSyncTimerRef = useRef<number | undefined>(undefined)
  const sandboxWakeFollowUpTimerRef = useRef<number | undefined>(undefined)
  const catalogSequence = useRef(0)
  const catalogScopeRef = useRef('')
  const catalogRequestScopeRef = useRef('')
  const [directoryCursors, setDirectoryCursors] = useState<{contexts: string | null; sessions: string | null}>({contexts: null, sessions: null})
  const [directoryBusy, setDirectoryBusy] = useState(false)
  const [openMemberGroups, setOpenMemberGroups] = useState<Set<string>>(() => new Set())
  const [groupMemberPages, setGroupMemberPages] = useState<Record<string, {members: SchedulerThreadGroupSnapshot['members']; outcomes: SchedulerThreadGroupSnapshot['outcomes']; next_cursor: string | null; has_more: boolean}>>({})
  const groupPageRequests = useRef(new Set<string>())
  const [runtimeCursors, setRuntimeCursors] = useState<Record<'targets' | 'nodes' | 'leases' | 'jobs', string | null>>({targets: null, nodes: null, leases: null, jobs: null})
  const [runtimePageBusy, setRuntimePageBusy] = useState(false)
  useLayoutEffect(()=>{runtimeReadEpoch.current++},[view,principalScope?.principal.id])

  const directoryDemandRef = useRef({contextsOpen: false, sessionsOpen: false})
  const selectedScopeRef = useRef({ sessionId: route.sessionId || '', contextId: route.contextId || '' })
  const principalScopeRef = useRef<PrincipalDirectoryEntry | null>(null)
  const operatorReturnScopeRef = useRef<PrincipalScopeLocation | null>(null)
  const activeViewRef = useRef(view)
  const threadDetailOwner = useRef({ contextId: '', threadId: '', principalId: '', epoch: 0 })
  const threadDetailReading = useRef(false)
  const threadDetailQueued = useRef<{ contextId: string; threadId: string } | null>(null)
  useLayoutEffect(() => {
    threadDetailOwner.current = {
      contextId: view === 'scheduler' ? selectedContextId : '',
      threadId: view === 'scheduler' ? route.threadId ?? '' : '',
      principalId: principalScope?.principal.id ?? '',
      epoch: threadDetailOwner.current.epoch + 1,
    }
    threadDetailQueued.current = null
    return () => {
      threadDetailOwner.current = { contextId: '', threadId: '', principalId: '', epoch: threadDetailOwner.current.epoch + 1 }
      threadDetailQueued.current = null
    }
  }, [view, route.threadId, selectedContextId, principalScope?.principal.id])
  const [schedulerHistoryBusy, setSchedulerHistoryBusy] = useState(false)
  const schedulerHistoryVersionRef = useRef(0)
  const schedulerHistoryCacheRef = useRef<{
    contextId: string; principalId: string; pages: number; version: number; snapshot: SchedulerSnapshot
  } | null>(null)
  const schedulerCurrentPageRef = useRef<{contextId:string;principalId:string;snapshot:SchedulerSnapshot}|null>(null)
  const schedulerOpenIdsRef = useRef<{ contextId: string; ids: Set<string> }>({contextId: '', ids: new Set()})

  useEffect(() => {
    try {
      window.localStorage.setItem('morphz.dashboard.conversationLayout', conversationLayout)
    } catch {
      // The layout preference remains active for the current page lifetime.
    }
  }, [conversationLayout])

  useEffect(() => {
    try {
      window.localStorage.setItem('morphz.dashboard.objectiveTint', String(objectiveTintEnabled))
    } catch {
      // The visual preference remains active for the current page lifetime.
    }
  }, [objectiveTintEnabled])

  useEffect(() => {
    try {
      window.localStorage.setItem('morphz.dashboard.tintDimension', tintDimension)
      window.localStorage.setItem('morphz.dashboard.tintDimensionChosen', String(tintDimensionChosen))
    } catch {
      // The visual preference remains active for the current page lifetime.
    }
  }, [tintDimension, tintDimensionChosen])

  useEffect(() => {
    try {
      window.localStorage.setItem(
        'morphz.dashboard.dialogueActivity.currentSessionOnly',
        String(dialogueCurrentSessionOnly),
      )
    } catch {
      // The filter remains active for the current page lifetime.
    }
  }, [dialogueCurrentSessionOnly])

  const requestConfirmation = useCallback((options: {
    title: string
    description?: string
    confirmLabel: string
    cancelLabel: string
    tone?: 'default' | 'danger'
  }) => new Promise<boolean>(resolve => {
    const previous = appDialogRef.current
    if (previous) {
      if (previous.kind === 'confirm') previous.resolve(false)
      else previous.resolve(null)
    }
    const request: AppConfirmDialog = {
      ...options,
      id: ++appDialogSequence.current,
      kind: 'confirm',
      returnFocus: document.activeElement instanceof HTMLElement ? document.activeElement : null,
      resolve,
    }
    appDialogRef.current = request
    setAppDialog(request)
  }), [])

  const requestText = useCallback((options: {
    title: string
    description?: string
    inputLabel: string
    defaultValue?: string
    allowEmpty?: boolean
    multiline?: boolean
    placeholder?: string
    confirmLabel: string
    cancelLabel: string
  }) => new Promise<string | null>(resolve => {
    const previous = appDialogRef.current
    if (previous) {
      if (previous.kind === 'confirm') previous.resolve(false)
      else previous.resolve(null)
    }
    const request: AppPromptDialog = {
      ...options,
      defaultValue: options.defaultValue ?? '',
      id: ++appDialogSequence.current,
      kind: 'prompt',
      returnFocus: document.activeElement instanceof HTMLElement ? document.activeElement : null,
      resolve,
    }
    appDialogRef.current = request
    setAppDialog(request)
  }), [])

  const resolveAppDialog = useCallback((value: boolean | string | null) => {
    const request = appDialogRef.current
    if (!request) return
    appDialogRef.current = null
    setAppDialog(null)
    if (request.kind === 'confirm') request.resolve(value === true)
    else request.resolve(typeof value === 'string' ? value : null)
    window.setTimeout(() => request.returnFocus?.focus(), 0)
  }, [])
  const authoritativeRefreshRef = useRef<(queries: readonly AuthoritativeQuery[]) => void>(() => {})
  const initialProviderSetupHandled = useRef(false)

  useLayoutEffect(() => {
    activeViewRef.current = view
  }, [view])



  useLayoutEffect(() => {
    principalScopeRef.current = principalScope
  }, [principalScope])

  const setView = useCallback((next: DashboardView | ((current: DashboardView) => DashboardView)) => {
    const resolved = typeof next === 'function' ? next(view) : next
    // Navigation and an incoming Runtime event can occur in the same browser
    // turn. Publish the requested view before changing the route so an
    // immediate authoritative refresh cannot use the previous view's query
    // contract and later overwrite the new page with that response.
    activeViewRef.current = resolved
    navigate(dashboardPath(resolved, selectedContextId, selectedSessionId, cognitionView))
  }, [cognitionView, navigate, selectedContextId, selectedSessionId, view])

  const selectCognitionView = useCallback((next: CognitionView) => {
    navigate(dashboardPath('cognition', selectedContextId, selectedSessionId, next))
  }, [navigate, selectedContextId, selectedSessionId])

  // The header owns exact selected metadata; picker heads are read only while
  // open (or when first selecting a missing Session). Ancillary registries have
  // their own visible-page owner below.
  const loadCatalog = useCallback(async () => {
    const sequence = ++catalogSequence.current
    const scope = {...selectedScopeRef.current}
    const principalId = principalScopeRef.current?.principal.id
    const key = `${principalId ?? ''}:${scope.contextId}`
    const requestKey = `${key}:${scope.sessionId}`
    catalogRequestScopeRef.current = requestKey
    const current = () => sequence === catalogSequence.current
      && principalId === principalScopeRef.current?.principal.id
      && scope.contextId === selectedScopeRef.current.contextId
      && scope.sessionId === selectedScopeRef.current.sessionId
    try {
      const [nextStatus, nextAnnotations] = await Promise.all([
        DASHBOARD_API.get<RuntimeStatus>('/api/admin/status'),
        DASHBOARD_API.tryGet<{ mode?: string }>('/api/admin/response-annotations'),
      ])
      const next = await readNavigationHead<AgentRecord, ContextRecord, SessionRecord>(DASHBOARD_API, {
        ...scope, principalId, defaultContextId: nextStatus.context_id, defaultAgentId: nextStatus.agent_id,
        ...directoryDemandRef.current,
      })
      if (!current()) return
      const sameScope = catalogScopeRef.current === key
      catalogScopeRef.current = `${principalId ?? ''}:${next.contextId}`
      setStatus(nextStatus)
      setResponseAnnotationsMode(nextAnnotations?.mode === 'on' || nextAnnotations?.mode === 'off' ? nextAnnotations.mode : null)
      setAgents(next.agents)
      setContexts(before => next.readHeads.contexts || !sameScope ? next.contexts : mergeDirectoryPage(before, next.contexts))
      setSessions(before => next.readHeads.sessions || !sameScope ? next.sessions : mergeDirectoryPage(before, next.sessions))
      setDirectoryCursors(before => ({
        contexts: next.readHeads.contexts ? next.cursors.contexts : sameScope ? before.contexts : null,
        sessions: next.readHeads.sessions ? next.cursors.sessions : sameScope ? before.sessions : null,
      }))
      setSelectedAgentId(next.agentId)
      setSelectedContextId(next.contextId)
      setSelectedSessionId(next.sessions.find(row => row.id === scope.sessionId)?.id ?? next.sessions[0]?.id ?? '')
      setError('')
      return {contexts: next.contexts, sessions: next.sessions}
    } catch (reason) {
      if (current()) setError(reason instanceof Error ? reason.message : String(reason))
      return undefined
    } finally {
      if (sequence === catalogSequence.current) catalogRequestScopeRef.current = ''
      if (current()) setCatalogReady(true)
    }
  }, [])

  const loadDirectoryHead = useCallback(async (kind: 'contexts' | 'sessions') => {
    const contextId = selectedScopeRef.current.contextId
    const principalId = principalScopeRef.current?.principal.id
    const sequence = catalogSequence.current
    try {
      if (kind === 'contexts') {
        const page = await readDirectoryPage<ContextRecord>(DASHBOARD_API, kind, {agentId: selectedAgentId})
        if (sequence !== catalogSequence.current || contextId !== selectedScopeRef.current.contextId) return
        setContexts(before => mergeDirectoryPage(page.items, before.filter(row => row.id === selectedScopeRef.current.contextId)))
        setDirectoryCursors(before => ({...before, contexts: page.nextCursor}))
      } else {
        const page = await readDirectoryPage<SessionRecord>(DASHBOARD_API, kind, {contextId, principalId})
        if (sequence !== catalogSequence.current || contextId !== selectedScopeRef.current.contextId || principalId !== principalScopeRef.current?.principal.id) return
        setSessions(before => mergeDirectoryPage(page.items, before.filter(row => row.id === selectedScopeRef.current.sessionId)))
        setDirectoryCursors(before => ({...before, sessions: page.nextCursor}))
      }
    } catch (reason) {
      if (sequence === catalogSequence.current) setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [selectedAgentId])

  const loadMoreDirectory = useCallback(async (kind: 'contexts' | 'sessions') => {
    const cursor = directoryCursors[kind]
    if (!cursor || directoryBusy) return
    const scope = {...selectedScopeRef.current}
    const principalId = principalScopeRef.current?.principal.id
    const sequence = catalogSequence.current
    setDirectoryBusy(true)
    try {
      if (kind === 'contexts') {
        const page = await readDirectoryPage<ContextRecord>(DASHBOARD_API, kind, {agentId: selectedAgentId}, {cursor})
        if (sequence !== catalogSequence.current || scope.contextId !== selectedScopeRef.current.contextId) return
        setContexts(before => mergeDirectoryPage(before, page.items))
        setDirectoryCursors(before => ({...before, contexts: page.nextCursor}))
      } else {
        const page = await readDirectoryPage<SessionRecord>(DASHBOARD_API, kind, {contextId: scope.contextId, principalId}, {cursor})
        if (sequence !== catalogSequence.current || scope.contextId !== selectedScopeRef.current.contextId
          || principalId !== principalScopeRef.current?.principal.id) return
        setSessions(before => mergeDirectoryPage(before, page.items))
        setDirectoryCursors(before => ({...before, sessions: page.nextCursor}))
      }
    } catch (reason) {
      if (sequence === catalogSequence.current) setError(reason instanceof Error ? reason.message : String(reason))
    } finally {setDirectoryBusy(false)}
  }, [directoryBusy, directoryCursors, selectedAgentId])

  const fetchCloudSandboxStatus = useCallback(async (
    options?: { forceProbe?: boolean },
  ): Promise<CloudSandboxStatus | null | undefined> => {
    if (!options?.forceProbe && cloudSandboxSupportRef.current === 'unsupported') {
      return null
    }
    try {
      const status = await DASHBOARD_API.get<CloudSandboxStatus>('/api/admin/cloud-sandbox')
      if (status?.available) {
        cloudSandboxSupportRef.current = 'available'
        return status
      }
      cloudSandboxSupportRef.current = 'unsupported'
      return null
    } catch (reason) {
      if (reason instanceof DashboardApiError) {
        if (reason.status === 404 || reason.status === 501) {
          cloudSandboxSupportRef.current = 'unsupported'
          return null
        }
        if (reason.status === 403) {
          return null
        }
      }
      return undefined
    }
  }, [])

  const loadRuntimeCatalog = useCallback(async () => {
    if(activeViewRef.current!=='runtime') return
    const readEpoch=runtimeReadEpoch.current
    const catalogEpoch = ++targetCatalogEpochRef.current
    const principalId = principalScopeRef.current?.principal.id
    const prefix = principalId ? `principal_id=${encodeURIComponent(principalId)}&` : ''
    const [targets, nodes, leases, jobs, sandboxStatus] = await Promise.all([
      DASHBOARD_API.get<{targets: ExecutionTargetSummary[]; next_cursor: string | null}>(`/api/execution-targets?${prefix}limit=50`),
      DASHBOARD_API.get<{nodes: ExecutionNodeSummary[]; next_cursor: string | null}>(`/api/edge/nodes?${prefix}limit=50`),
      DASHBOARD_API.get<{leases: CapabilityLeaseSummary[]; next_cursor: string | null}>(`/api/capability-leases?${prefix}active_only=true&limit=50`),
      DASHBOARD_API.get<{jobs: ExecutionJobSummary[]; next_cursor: string | null}>(`/api/execution-jobs?${prefix}include_terminal=true&newest_first=true&limit=100`),
      fetchCloudSandboxStatus({ forceProbe: true }),
    ])
    if (readEpoch!==runtimeReadEpoch.current || activeViewRef.current !== 'runtime' || principalId !== principalScopeRef.current?.principal.id) return
    if (catalogEpoch === targetCatalogEpochRef.current) {
      setExecutionTargets(targets.targets); setExecutionNodes(nodes.nodes)
      if (sandboxStatus !== undefined) {
        setCloudSandbox(sandboxStatus?.available ? sandboxStatus : null)
        setSandboxClockNowMs(Date.now())
      }
      targetCatalogFetchRef.current = {
        scopeKey: principalId ?? '__operator__',
        fetchedAtMs: Date.now(),
        inFlight: false,
      }
    }
    setCapabilityLeases(leases.leases)
    const sameOwner=executionJobScopeRef.current===(principalId ?? '')
    executionJobScopeRef.current=principalId ?? '';setExecutionJobScope(principalId ?? '')
    setExecutionJobs(before=>mergeJobPage(sameOwner ? before : [],jobs.jobs,true))
    const samePageOwner=executionJobPageScopeRef.current===(principalId ?? '')
    executionJobPageScopeRef.current=principalId ?? ''
    // A head invalidation updates loaded rows, not the continuation already
    // accepted by explicit older-page reads (including a completed null cursor).
    setRuntimeCursors(before=>({targets: targets.next_cursor, nodes: nodes.next_cursor, leases: leases.next_cursor, jobs: samePageOwner ? before.jobs : jobs.next_cursor}))
  }, [])

  const loadMoreRuntimeInventory = async (kind: 'targets' | 'nodes' | 'leases' | 'jobs') => {
    if(activeViewRef.current!=='runtime') return
    const readEpoch=runtimeReadEpoch.current
    const cursor = runtimeCursors[kind]
    if (!cursor || runtimePageBusy) return
    const principalId = principalScopeRef.current?.principal.id
    const path = {targets: '/api/execution-targets', nodes: '/api/edge/nodes', leases: '/api/capability-leases', jobs: '/api/execution-jobs'}[kind]
    const params = new URLSearchParams({limit: '50', cursor})
    if (principalId) params.set('principal_id', principalId)
    if (kind === 'leases') params.set('active_only', 'true')
    if (kind === 'jobs') {params.set('include_terminal', 'true'); params.set('newest_first', 'true')}
    setRuntimePageBusy(true)
    try {
      const page = await DASHBOARD_API.get<{targets: ExecutionTargetSummary[]; nodes: ExecutionNodeSummary[]; leases: CapabilityLeaseSummary[]; jobs: ExecutionJobSummary[]; next_cursor: string | null}>(`${path}?${params}`)
      if (readEpoch!==runtimeReadEpoch.current || activeViewRef.current !== 'runtime' || principalId !== principalScopeRef.current?.principal.id) return
      if (page.next_cursor === cursor) throw new Error('Inventory continuation did not advance')
      if (kind === 'targets') setExecutionTargets(before => mergeDirectoryPage(before, page.targets))
      if (kind === 'nodes') setExecutionNodes(before => mergeDirectoryPage(before, page.nodes))
      if (kind === 'leases') setCapabilityLeases(before => mergeDirectoryPage(before, page.leases))
      if (kind === 'jobs') setExecutionJobs(before => mergeJobPage(before, page.jobs))
      setRuntimeCursors(before => ({...before, [kind]: page.next_cursor}))
    } catch (reason) {setError(reason instanceof Error ? reason.message : String(reason))}
    finally {setRuntimePageBusy(false)}
  }

  const loadGroupMemberPage = useCallback(async (snapshot: SchedulerThreadGroupSnapshot, cursor = '') => {
    if (activeViewRef.current !== 'scheduler') return
    const contextId = selectedScopeRef.current.contextId
    const principalId = principalScopeRef.current?.principal.id ?? ''
    const key = `${principalId}:${contextId}:${snapshot.group.id}:${snapshot.group.revision}`
    if (groupPageRequests.current.has(key) || (!cursor && groupMemberPages[key])) return
    groupPageRequests.current.add(key)
    try {
      const params = new URLSearchParams({limit: '64', expected_revision: String(snapshot.group.revision)})
      if (cursor) params.set('cursor', cursor)
      const page = await DASHBOARD_API.get<{group: SchedulerThreadGroupSnapshot['group']; members: SchedulerThreadGroupSnapshot['members']; outcomes: SchedulerThreadGroupSnapshot['outcomes']; next_cursor: string | null; has_more: boolean}>(`/api/admin/contexts/${encodeURIComponent(contextId)}/thread-groups/${encodeURIComponent(snapshot.group.id)}/members?${params}`)
      if (activeViewRef.current !== 'scheduler' || contextId !== selectedScopeRef.current.contextId || principalId !== (principalScopeRef.current?.principal.id ?? '')) return
      if (page.members.length > 64 || page.group.id !== snapshot.group.id || page.group.revision !== snapshot.group.revision || (page.has_more && (!page.next_cursor || page.next_cursor === cursor))) throw new Error('Group member page boundary changed')
      setGroupMemberPages(before => {
        const previous = cursor ? before[key] : null
        const members = [...new Map([...(previous?.members ?? []),...page.members].map(row => [row.thread_id,row])).values()]
        const outcomes = [...new Map([...(previous?.outcomes ?? []),...page.outcomes].map(row => [row.thread_id,row])).values()]
        return Object.fromEntries([...Object.entries(before).filter(([old]) => old !== key),[key,{...page,members,outcomes}]].slice(-32))
      })
    } catch (reason) {
      if (contextId === selectedScopeRef.current.contextId) setError(reason instanceof Error ? reason.message : String(reason))
    } finally {groupPageRequests.current.delete(key)}
  }, [groupMemberPages])

  useEffect(() => {
    if (view !== 'scheduler' || !openMemberGroups.size) return
    const timer = window.setTimeout(() => {
      for (const snapshot of schedulerSnapshot?.thread_groups ?? []) {
        if (openMemberGroups.has(snapshot.group.id) && snapshot.members_loaded === false) void loadGroupMemberPage(snapshot)
      }
    }, 0)
    return () => window.clearTimeout(timer)
  }, [loadGroupMemberPage, openMemberGroups, schedulerSnapshot?.thread_groups, view])

  const reloadRuntimeStatus = useCallback(async () => {
    try {
      setStatus(await DASHBOARD_API.get<RuntimeStatus>('/api/admin/status'))
      const nextAnnotations = await DASHBOARD_API.tryGet<{ mode?: string }>('/api/admin/response-annotations')
      setResponseAnnotationsMode(nextAnnotations?.mode === 'on' || nextAnnotations?.mode === 'off' ? nextAnnotations.mode : null)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [])

  const toggleResponseAnnotations = useCallback(async () => {
    if (changingResponseAnnotations || responseAnnotationsMode === null) return
    const nextMode: 'on' | 'off' = responseAnnotationsMode === 'on' ? 'off' : 'on'
    setChangingResponseAnnotations(true)
    try {
      const updated = await DASHBOARD_API.command<{ mode: 'on' | 'off' }>(
        '/api/admin/response-annotations',
        'PUT',
        { mode: nextMode, expected_mode: responseAnnotationsMode },
      )
      setResponseAnnotationsMode(updated.mode)
      setError('')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
      const refreshed = await DASHBOARD_API.tryGet<{ mode?: string }>('/api/admin/response-annotations')
      if (refreshed?.mode === 'on' || refreshed?.mode === 'off') {
        setResponseAnnotationsMode(refreshed.mode)
      }
    } finally {
      setChangingResponseAnnotations(false)
    }
  }, [changingResponseAnnotations, responseAnnotationsMode])

  const loadExecutionJobs = useCallback(async () => {
    if(activeViewRef.current!=='runtime') return
    const readEpoch=runtimeReadEpoch.current
    const principalId=principalScopeRef.current?.principal.id
    const prefix=principalId ? `principal_id=${encodeURIComponent(principalId)}&` : ''
    try {
      const result = await DASHBOARD_API.tryGet<{ jobs?: ExecutionJobSummary[] }>(
        `/api/execution-jobs?${prefix}include_terminal=true&newest_first=true&limit=100`,
      )
      if (result && readEpoch===runtimeReadEpoch.current && activeViewRef.current==='runtime' && principalId===principalScopeRef.current?.principal.id) {
        const sameOwner=executionJobScopeRef.current===(principalId ?? '')
        executionJobScopeRef.current=principalId ?? '';setExecutionJobScope(principalId ?? '')
        setExecutionJobs(before=>mergeJobPage(sameOwner ? before : [],result.jobs ?? [],true))
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [])

  const searchPrincipalDirectory = useCallback(async (
    query: string,
    cursor = '',
    append = false,
  ) => {
    const requestSequence = ++principalSearchRequestSequence.current
    setPrincipalSearchBusy(true)
    try {
      const params = new URLSearchParams({ query, limit: '20' })
      if (cursor) params.set('cursor', cursor)
      const page = await DASHBOARD_API.get<PrincipalDirectoryPage>(
        `/api/admin/principals?${params.toString()}`,
      )
      if (requestSequence !== principalSearchRequestSequence.current) return
      setPrincipalSearchEntries(current => append ? [...current, ...page.entries] : page.entries)
      setPrincipalSearchCursor(page.next_cursor ?? '')
      setError('')
    } catch (reason) {
      if (requestSequence !== principalSearchRequestSequence.current) return
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      if (requestSequence === principalSearchRequestSequence.current) {
        setPrincipalSearchBusy(false)
      }
    }
  }, [])

  const clearPrincipalScope = useCallback(async () => {
    const rememberedScope = operatorReturnScopeRef.current
    try {
      const point = rememberedScope?.sessionId
        ? await readDirectoryPage<SessionRecord>(DASHBOARD_API, 'sessions', {}, {id: rememberedScope.sessionId}) : null
      const page = point?.items.length ? point : await readDirectoryPage<SessionRecord>(DASHBOARD_API, 'sessions', {contextId: rememberedScope?.contextId || status?.context_id || selectedContextId})
      const nextSessions = page.items
      const nextSession = selectOperatorReturnSession(
        nextSessions,
        rememberedScope,
        status?.context_id ?? selectedContextId,
      )
      principalScopeRef.current = null
      setPrincipalScope(null)
      setSessions(nextSessions)
      setPrincipalMenuOpen(false)
      setPendingTurn(null)
      if (nextSession) {
        setSelectedAgentId(nextSession.agent_id)
        setSelectedContextId(nextSession.context_id)
        setSelectedSessionId(nextSession.id)
        navigate(dashboardPath('dialogue', nextSession.context_id, nextSession.id))
      } else {
        setSelectedSessionId('')
        navigate(dashboardPath('overview', status?.context_id ?? selectedContextId))
      }
      operatorReturnScopeRef.current = null
      setError('')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [navigate, selectedContextId, status])

  const observePrincipal = useCallback(async (entry: PrincipalDirectoryEntry) => {
    const principalId = entry.principal.id
    if (principalId === status?.principal_id) {
      await clearPrincipalScope()
      return
    }
    const previousScope = principalScopeRef.current
    if (!previousScope) {
      operatorReturnScopeRef.current = { ...selectedScopeRef.current }
    }
    principalScopeRef.current = entry
    setPrincipalScope(entry)
    try {
      const response = await readDirectoryPage<SessionRecord>(DASHBOARD_API, 'sessions', {principalId})
      const nextSessions = response.items
      const nextSession = nextSessions
        .filter(item => item.status === 'active')
        .sort((left, right) => right.last_activity_at.localeCompare(left.last_activity_at))[0]
      setSessions(nextSessions)
      setPrincipalMenuOpen(false)
      setSessionMenuOpen(false)
      setConversationSessionMenuOpen(false)
      setPendingTurn(null)
      if (nextSession) {
        setSelectedAgentId(nextSession.agent_id)
        setSelectedContextId(nextSession.context_id)
        setSelectedSessionId(nextSession.id)
        navigate(dashboardPath('dialogue', nextSession.context_id, nextSession.id))
      } else {
        setSelectedSessionId('')
        navigate(dashboardPath('overview', selectedContextId))
      }
      setError('')
    } catch (reason) {
      principalScopeRef.current = previousScope
      setPrincipalScope(previousScope)
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [clearPrincipalScope, navigate, selectedContextId, status])

  useEffect(() => {
    if (!principalMenuOpen) return
    const query = principalSearchQuery.trim()
    const timer = window.setTimeout(() => {
      void searchPrincipalDirectory(query)
    }, query ? 220 : 0)
    return () => window.clearTimeout(timer)
  }, [principalMenuOpen, principalSearchQuery, searchPrincipalDirectory])

  const refreshExecutionTargetCatalog = useCallback(async (options?: { force?: boolean; minAgeMs?: number }) => {
    const principalId = principalScopeRef.current?.principal.id
    const scopeKey = principalId ?? '__operator__'
    const current = targetCatalogFetchRef.current
    const now = Date.now()
    if (!options?.force) {
      if (current.inFlight && current.scopeKey === scopeKey) return
      if (current.scopeKey === scopeKey && current.fetchedAtMs > 0) {
        if (options?.minAgeMs === undefined || now - current.fetchedAtMs < options.minAgeMs) {
          return
        }
      }
    }
    const catalogEpoch = ++targetCatalogEpochRef.current
    targetCatalogFetchRef.current = { scopeKey, fetchedAtMs: current.scopeKey === scopeKey ? current.fetchedAtMs : 0, inFlight: true }
    const prefix = principalId ? `principal_id=${encodeURIComponent(principalId)}&` : ''
    try {
      const [targetsRes, nodesRes, sandboxStatus] = await Promise.all([
        DASHBOARD_API.tryGet<{ targets?: ExecutionTargetSummary[] }>(`/api/execution-targets?${prefix}limit=50`),
        DASHBOARD_API.tryGet<{ nodes?: ExecutionNodeSummary[] }>(`/api/edge/nodes?${prefix}limit=50`),
        fetchCloudSandboxStatus(),
      ])
      if ((principalScopeRef.current?.principal.id ?? '__operator__') !== scopeKey) return
      if (catalogEpoch !== targetCatalogEpochRef.current) {
        if (targetCatalogFetchRef.current.scopeKey === scopeKey) {
          targetCatalogFetchRef.current = { ...targetCatalogFetchRef.current, inFlight: false }
        }
        return
      }
      if (!targetsRes && !nodesRes && sandboxStatus === undefined) {
        if (targetCatalogFetchRef.current.scopeKey === scopeKey) {
          targetCatalogFetchRef.current = { scopeKey, fetchedAtMs: 0, inFlight: false }
        }
        return
      }
      targetCatalogFetchRef.current = { scopeKey, fetchedAtMs: Date.now(), inFlight: false }
      if (targetsRes?.targets) setExecutionTargets(targetsRes.targets)
      if (nodesRes?.nodes) setExecutionNodes(nodesRes.nodes)
      if (sandboxStatus !== undefined) {
        setCloudSandbox(sandboxStatus?.available ? sandboxStatus : null)
        setSandboxClockNowMs(Date.now())
      }
    } catch {
      if (targetCatalogFetchRef.current.scopeKey === scopeKey) {
        targetCatalogFetchRef.current = {
          scopeKey,
          fetchedAtMs: current.scopeKey === scopeKey ? current.fetchedAtMs : 0,
          inFlight: false,
        }
      }
    }
  }, [fetchCloudSandboxStatus])

  const ensureExecutionTargetCatalog = useCallback(() => {
    void refreshExecutionTargetCatalog({ minAgeMs: 5_000 })
  }, [refreshExecutionTargetCatalog])

  const touchSandboxActivityLocally = useCallback((nowMs: number, markRunning = false) => {
    targetCatalogEpochRef.current += 1
    const nowIso = new Date(nowMs).toISOString()
    setCloudSandbox(current => (
      current?.available && current.enabled
        ? { ...current, ...(markRunning ? { running: true } : {}), lastActivityAt: nowIso }
        : current
    ))
    setSandboxClockNowMs(nowMs)
  }, [])

  const markSandboxAwakeLocally = useCallback((nodeId: string, nowMs: number) => {
    touchSandboxActivityLocally(nowMs, true)
    setExecutionTargets(current => current.map(target => (
      target.provider_node_id === nodeId && target.status !== 'disabled'
        ? { ...target, status: 'online' }
        : target
    )))
  }, [touchSandboxActivityLocally])

  const noteCloudSandboxGatewayActivity = useCallback((
    targetId: string | null | undefined,
    options: { synchronousWakeGuaranteed: boolean },
  ) => {
    const sb = cloudSandboxRef.current
    if (!sb?.available || !sb.enabled || !sb.nodeId) return
    const sandboxTargetId = `target-${sb.nodeId}-workspace`
    if (targetId !== sandboxTargetId) return
    const nowMs = Date.now()
    const wasSleeping = resolveCloudSandboxPhase(sb, nowMs) === 'sleeping'

    if (options.synchronousWakeGuaranteed) {
      markSandboxAwakeLocally(sb.nodeId, nowMs)
      if (wasSleeping) {
        void refreshExecutionTargetCatalog({ force: true })
      }
      return
    }

    void refreshExecutionTargetCatalog({ force: true })
    if (wasSleeping) {
      if (sandboxWakeSyncTimerRef.current !== undefined) {
        window.clearTimeout(sandboxWakeSyncTimerRef.current)
      }
      if (sandboxWakeFollowUpTimerRef.current !== undefined) {
        window.clearTimeout(sandboxWakeFollowUpTimerRef.current)
        sandboxWakeFollowUpTimerRef.current = undefined
      }
      sandboxWakeSyncTimerRef.current = window.setTimeout(() => {
        sandboxWakeSyncTimerRef.current = undefined
        if (cloudSandboxRef.current?.enabled && !cloudSandboxRef.current.running) {
          void refreshExecutionTargetCatalog({ force: true })
          sandboxWakeFollowUpTimerRef.current = window.setTimeout(() => {
            sandboxWakeFollowUpTimerRef.current = undefined
            if (cloudSandboxRef.current?.enabled && !cloudSandboxRef.current.running) {
              void refreshExecutionTargetCatalog({ force: true })
            }
          }, 4_000)
        }
      }, 3_000)
    }
  }, [markSandboxAwakeLocally, refreshExecutionTargetCatalog])

  const setExecutionTargetStatus = useCallback(async (targetId: string, revision: number, status: 'online' | 'disabled') => {
    try {
      await DASHBOARD_API.command(`/api/execution-targets/${encodeURIComponent(targetId)}`, 'PATCH', {
        expected_revision: revision,
        status,
      })
      void loadRuntimeCatalog().catch(() => {})
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [loadRuntimeCatalog])

  const renameExecutionNode = useCallback(async (nodeId: string, name: string) => {
    const trimmed = name.trim()
    if (!trimmed) return
    let result: { node_id?: string; name?: string }
    try {
      result = await DASHBOARD_API.command<{ node_id?: string; name?: string }>(
        `/api/edge/nodes/${encodeURIComponent(nodeId)}`,
        'PATCH',
        { name: trimmed },
      )
    } catch (reason) {
      if (reason instanceof DashboardApiError && (reason.status === 405 || reason.status === 501)) {
        throw new Error(t('runtime.deviceRenameUnsupported'), { cause: reason })
      }
      throw reason
    }
    const nextName = result?.name?.trim() || trimmed
    targetCatalogEpochRef.current += 1
    setExecutionNodes(current => current.map(node => (
      node.id === nodeId ? { ...node, name: nextName } : node
    )))
    setExecutionTargets(current => current.map(target => (
      target.kind === 'edge_node' && target.provider_node_id === nodeId
        ? { ...target, name: nextName }
        : target
    )))
    void loadRuntimeCatalog().catch(() => {})
  }, [loadRuntimeCatalog, t])

  const revokeExecutionNode = useCallback(async (nodeId: string, revision: number, displayName?: string) => {
    const confirmed = await requestConfirmation({
      title: t('dialog.revokeExecutionNodeTitle'),
      description: t('dialog.revokeExecutionNode', { name: displayName || nodeId }),
      confirmLabel: t('runtime.deviceRemove'),
      cancelLabel: t('dialog.actions.cancel'),
      tone: 'danger',
    })
    if (!confirmed) return
    try {
      await DASHBOARD_API.command(`/api/edge/nodes/${encodeURIComponent(nodeId)}`, 'DELETE', {
        expected_revision: revision,
      })
      await loadRuntimeCatalog()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [loadRuntimeCatalog, requestConfirmation, t])

  const revokeCapabilityLease = useCallback(async (leaseId: string, revision: number) => {
    const confirmed = await requestConfirmation({
      title: t('dialog.revokeAuthorizationRuleTitle'),
      description: t('dialog.revokeAuthorizationRule'),
      confirmLabel: t('runtime.deleteRule'),
      cancelLabel: t('dialog.actions.cancel'),
      tone: 'danger',
    })
    if (!confirmed) return
    try {
      await DASHBOARD_API.command(`/api/capability-leases/${encodeURIComponent(leaseId)}`, 'DELETE', {
        expected_revision: revision,
        reason: 'Revoked from Dashboard',
      })
      await loadRuntimeCatalog()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [loadRuntimeCatalog, requestConfirmation, t])

  const restrictCapabilityLease = useCallback(async (
    leaseId: string,
    revision: number,
    requested: CapabilityDeltaSummary,
    expiresAt: string,
  ) => {
    try {
      await DASHBOARD_API.command(`/api/capability-leases/${encodeURIComponent(leaseId)}`, 'PATCH', {
        expected_revision: revision,
        requested,
        expires_at: expiresAt,
      })
      await loadRuntimeCatalog()
      setError('')
      return true
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
      return false
    }
  }, [loadRuntimeCatalog])

  const cancelExecutionJob = useCallback(async (jobId: string, revision: number) => {
    try {
      const principalId=principalScopeRef.current?.principal.id
      const query=principalId ? `?principal_id=${encodeURIComponent(principalId)}` : ''
      const receipt=await DASHBOARD_API.command<ExecutionJobSummary>(`/api/execution-jobs/${encodeURIComponent(jobId)}/cancel${query}`, 'POST', {
        expected_revision: revision,
        reason: 'Cancelled from Dashboard',
      })
      if(receipt.id!==jobId || !Number.isSafeInteger(receipt.revision) || receipt.revision<revision) throw new Error('Job cancellation receipt is invalid; check its outcome before retrying')
      if(principalId===principalScopeRef.current?.principal.id) setExecutionJobs(before=>mergeJobPage(before,[receipt]))
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [])

  const generateEdgePairingCode = useCallback(async (): Promise<EdgePairingCommandReceipt> => {
    return await DASHBOARD_API.command<EdgePairingCommandReceipt>('/api/edge/pairing-codes', 'POST', {
      expires_in_seconds: 600,
    })
  }, [])

  const controlCloudSandbox = useCallback(async (
    action: 'enable' | 'wake' | 'checkpoint' | 'disable',
    instanceType?: string,
  ) => {
    setCloudSandboxBusy(true)
    setCloudSandboxError('')
    try {
      const next = await DASHBOARD_API.command<CloudSandboxStatus>(
        `/api/admin/cloud-sandbox/${action}`,
        'POST',
        action === 'enable' && instanceType ? { instance_type: instanceType } : {},
      )
      targetCatalogEpochRef.current += 1
      setCloudSandbox(next.available ? next : null)
      setSandboxClockNowMs(Date.now())
      void loadRuntimeCatalog().catch(() => {})
    } catch (reason) {
      setCloudSandboxError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setCloudSandboxBusy(false)
    }
  }, [loadRuntimeCatalog])

  const loadSession = useCallback(async (sessionId: string, contextId: string, invalidated?: readonly AuthoritativeQuery[]) => {
    if (!sessionId || !contextId || !['dialogue', 'scheduler', 'cognition', 'overview'].includes(activeViewRef.current)) return
    if (sessionLoadInFlight.current) {
      // Never lose the last WebSocket-driven refresh. Without this queue, a
      // terminal event arriving while a previous snapshot was loading could
      // leave a completed Activation rendered as running until the next poll.
      const queued = sessionLoadQueued.current
      const same = queued?.sessionId === sessionId && queued.contextId === contextId
      sessionLoadQueued.current = {sessionId, contextId, invalidated: same
        ? queued.invalidated && invalidated ? [...new Set([...queued.invalidated,...invalidated])] : undefined
        : invalidated}
      return
    }
    sessionLoadInFlight.current = true
    const controlVersion = workControlVersion.current
    try {
      const isCurrentScope = () => {
        const selectedScope = selectedScopeRef.current
        return selectedScope.sessionId === sessionId && selectedScope.contextId === contextId
      }
      const currentView = activeViewRef.current
      const readPlan = sessionReadPlan(currentView, invalidated)
      const own = (needed: boolean, read: () => Promise<unknown>) => needed ? read() : Promise.resolve()
      const includeTerminal = currentView === 'scheduler' || currentView === 'dialogue'
      // Dialogue and Scheduler render two surfaces of the same authoritative
      // read model. Re-querying that model with a different history boundary
      // on navigation used to make derived attention facts appear or vanish.
      // Keep one window for both views; "load more" then remains stable when
      // the operator returns to Dialogue and opens Scheduler again.
      const schedulerLimit = includeTerminal ? SCHEDULER_HISTORY_PAGE_SIZE : 50
      const readPrincipalId = principalScopeRef.current?.principal.id ?? ''
      let resolvedSchedulerSummary: SchedulerSnapshot['summary'] | null = null
      const applySchedulerSnapshot = (snapshot: SchedulerSnapshot) => {
        if (!isCurrentScope() || controlVersion !== workControlVersion.current) return
        resolvedSchedulerSummary = snapshot.summary
        setSchedulerSnapshot(snapshot)
        setContextOverview(previous => previous
          ? { ...previous, scheduler: snapshot.summary }
          : previous)
        const activeActivationIds = snapshot.threads
          .flatMap(thread => thread.activations)
          .map(activation => activation.activation)
          .filter(activation => activation.status === 'queued' || activation.status === 'running')
          .map(activation => activation.id)
        // Keep drafts that are still actively streaming. Snapshot rows can
        // lag behind the live stream, so filtering purely by the snapshot
        // kills bubbles mid-generation and breaks auto-scroll.
        dispatchModelStream({
          type: 'reconcile',
          sessionId,
          activeActivationIds,
          cutoffMs: Date.now() - 10_000,
        })
      }
      const overviewRequest = own(readPlan.overview, () => DASHBOARD_API.get<ContextOverviewResponse>(
        `/api/admin/contexts/${encodeURIComponent(contextId)}/overview?session_id=${encodeURIComponent(sessionId)}&include_scheduler_summary=${includeTerminal ? 'false' : 'true'}`,
      ).then(async snapshot => {
        if (!isCurrentScope()) return
        // In Dialogue/Scheduler the full snapshot is fetched in parallel.
        // Never let the intentionally empty overview summary race afterward
        // and overwrite the authoritative summary that already arrived.
        setContextOverview(includeTerminal && resolvedSchedulerSummary
          ? { ...snapshot, scheduler: resolvedSchedulerSummary }
          : snapshot)
        if (includeTerminal) return
        const summary = snapshot.scheduler
        const needsSchedulerDetail = summary.open_threads > 0
          || summary.pending_signals > 0
          || summary.queued_activations > 0
          || summary.running_activations > 0
          || summary.active_jobs > 0
          || summary.pending_approvals > 0
          || summary.active_schedules > 0
        if (!needsSchedulerDetail) {
          setSchedulerSnapshot(null)
          return
        }
        const scheduler = await DASHBOARD_API.get<SchedulerSnapshot>(
          `/api/admin/contexts/${encodeURIComponent(contextId)}/scheduler?include_terminal=false&limit=${schedulerLimit}&include_job_details=false`,
        )
        applySchedulerSnapshot(scheduler)
      }))
      const activityRequest = async () => {
        const currentPath = `/api/admin/contexts/${encodeURIComponent(contextId)}/scheduler?include_terminal=false&limit=50&include_job_details=false`
        const current = await DASHBOARD_API.get<SchedulerSnapshot>(currentPath)
        if (!isCurrentScope() || (principalScopeRef.current?.principal.id ?? '') !== readPrincipalId) return
        schedulerCurrentPageRef.current = {contextId,principalId:readPrincipalId,snapshot:current}
        const previousOpen = schedulerOpenIdsRef.current
        const ids = new Set(current.threads.map(value => value.thread.id))
        if (previousOpen.contextId === contextId && [...previousOpen.ids].some(id => !ids.has(id)))
          schedulerHistoryVersionRef.current++
        schedulerOpenIdsRef.current = {contextId, ids}
        const cached = schedulerHistoryCacheRef.current
        const matching = cached?.contextId === contextId && cached.principalId === readPrincipalId ? cached : null
        applySchedulerSnapshot(mergeSchedulerCurrentAndHistory(current, matching?.snapshot))
        const version = schedulerHistoryVersionRef.current
        if (matching && matching.version === version) return
        const history = await DASHBOARD_API.get<SchedulerSnapshot>(
          `/api/admin/contexts/${encodeURIComponent(contextId)}/scheduler?include_terminal=true&history_only=true&limit=${schedulerLimit}&include_job_details=false`,
        )
        if (!isCurrentScope() || (principalScopeRef.current?.principal.id ?? '') !== readPrincipalId) return
        const retained = matching && matching.pages > 1
          ? {...appendSchedulerHistoryPage(matching.snapshot, history), detail_bounds: {...history.detail_bounds,
            has_more_history: matching.snapshot.detail_bounds.has_more_history,
            next_history_cursor: matching.snapshot.detail_bounds.next_history_cursor}} : history
        schedulerHistoryCacheRef.current = {contextId, principalId: readPrincipalId, pages: matching?.pages ?? 1, version, snapshot: retained}
        // A historical page owns no new current read. Use the latest accepted
        // current receipt/window; scope and control-version fences still apply.
        const latest = schedulerCurrentPageRef.current
        if (latest?.contextId === contextId && latest.principalId === readPrincipalId)
          applySchedulerSnapshot(mergeSchedulerCurrentAndHistory(latest.snapshot, schedulerHistoryCacheRef.current?.snapshot))
      }
      const requests = [
        own(readPlan.attention, () => DASHBOARD_API.tryGet<AttentionAcknowledgementsPage>(
          (() => {
            const delta = attentionDeltaCursorRef.current
            const base = `/api/admin/contexts/${encodeURIComponent(contextId)}/attention/acknowledgements?limit=250`
            return delta.contextId === contextId && delta.initialized
              ? `${base}&after_sequence=${delta.latestSequence}`
              : base
          })(),
        ).then(result => {
          if (result && isCurrentScope()) {
            const next = result.acknowledgements ?? []
            const previousDelta = attentionDeltaCursorRef.current
            const isDelta = previousDelta.contextId === contextId && previousDelta.initialized
            setAttentionAcknowledgements(current => {
              if (!isDelta) return next
              const byKey = new Map(current.map(record => [record.key, record]))
              for (const record of next) byKey.set(record.key, record)
              return Array.from(byKey.values()).sort((left, right) =>
                right.acknowledged_at.localeCompare(left.acknowledged_at))
            })
            const latestSequence = result.latest_sequence
              ?? next.reduce((latest, record) => Math.max(latest, record.event_sequence ?? 0), 0)
            attentionDeltaCursorRef.current = {
              contextId,
              initialized: true,
              latestSequence: isDelta
                ? Math.max(previousDelta.latestSequence, latestSequence)
                : latestSequence,
            }
          }
        })),
        own(readPlan.messages, () => DASHBOARD_API.get<SessionEventsPage>(scopedSessionReadPath((() => {
          const delta = eventDeltaCursorRef.current
          const base = `/api/sessions/${encodeURIComponent(sessionId)}/events?conversation_only=true&limit=250`
          return delta.sessionId === sessionId && delta.initialized
            ? `${base}&after_sequence=${delta.latestSequence}`
            : base
        })(), principalScopeRef.current?.principal.id))
          .then(eventsResult => {
            if (!eventsResult || !isCurrentScope()) return
            setSessionEventsError(null)
            const nextEvents = eventsResult.events ?? []
            const hasLoadedHistory = eventHistoryCursorRef.current.sessionId === sessionId
            setEvents(previous => hasLoadedHistory
              ? mergeSessionEvents(previous, nextEvents)
              : nextEvents)
            setEventsSessionId(sessionId)
            if (!hasLoadedHistory) {
              const nextCursor = eventsResult.next_before_sequence ?? null
              eventHistoryCursorRef.current = { sessionId, nextBeforeSequence: nextCursor }
              setEventHistoryCursor(nextCursor)
            }
            const latestSequence = eventsResult.latest_sequence
              ?? nextEvents.reduce((latest, event) => Math.max(latest, event.sequence ?? 0), 0)
            const previousDelta = eventDeltaCursorRef.current
            eventDeltaCursorRef.current = {
              sessionId,
              initialized: true,
              latestSequence: previousDelta.sessionId === sessionId
                ? Math.max(previousDelta.latestSequence, latestSequence)
                : latestSequence,
            }
            for (const summary of selectDurableReasoningSummaries(nextEvents)) {
              dispatchModelStream({ type: 'persisted', sessionId, causalId: summary.attemptId })
            }
          }).catch(reason => {
            if (isCurrentScope()) {
              setSessionEventsError({ sessionId, message: reason instanceof Error ? reason.message : String(reason) })
            }
            throw reason
          })),
        own(readPlan.usage, async () => {
          // Reuse the accounting page already needed for Σ. Only first paint
          // and reconnect need the bounded request-order head.
          const [result, attempts] = await Promise.all([
            DASHBOARD_API.tryGet<ModelUsagePage>(usageRecordsPath(contextId, sessionId, 100)),
            currentView === 'dialogue' && !invalidated
              ? DASHBOARD_API.tryGet<{events: MorphzEvent[]}>(attemptMeasurementsPath(contextId, sessionId))
              : undefined,
          ])
          if (!isCurrentScope()) return
          if (result) setModelUsagePage(result)
          if (currentView === 'dialogue' && !invalidated) {
            setInitialUsages(contextUsageSnapshot(attempts?.events ?? [], result?.records ?? []))
          }
        }),
        overviewRequest,
        ...(includeTerminal && readPlan.work
          ? [activityRequest()]
          : []),
        own(readPlan.delegations, () => DASHBOARD_API.tryGet<{ delegations?: DelegationRecord[];has_more:boolean;next_cursor:string|null }>(
          `/api/admin/delegations?context_id=${encodeURIComponent(contextId)}&include_terminal=true&limit=50`,
        )
          .then(delegationsResult => {
            if (delegationsResult && isCurrentScope()) {
              const nextDelegations = delegationsResult.delegations ?? []
              setDelegations(nextDelegations)
              setDelegationPage({contextId,cursor:delegationsResult.has_more?delegationsResult.next_cursor:null})

            }
          })),
      ]
      const results = await Promise.allSettled(requests)
      const failure = results.find(result => result.status === 'rejected')
      if (failure?.status === 'rejected' && isCurrentScope()) {
        setError(failure.reason instanceof Error ? failure.reason.message : String(failure.reason))
      } else if (isCurrentScope()) {
        setError('')
      }
    } finally {
      sessionLoadInFlight.current = false
      const queued = sessionLoadQueued.current
      sessionLoadQueued.current = null
      if (queued) {
        window.setTimeout(
          () => void loadSessionRef.current(queued.sessionId, queued.contextId, queued.invalidated),
          0,
        )
      }
    }
  }, [])

  const loadContextProjection = useCallback(async (sessionId: string, contextId: string) => {
    if (!sessionId || !contextId) return
    try {
      const projection = await DASHBOARD_API.get<ContextViewResponse>(scopedSessionReadPath(
        `/api/sessions/${encodeURIComponent(sessionId)}/context`,
        principalScopeRef.current?.principal.id,
      ))
      const selectedScope = selectedScopeRef.current
      if (selectedScope.sessionId !== sessionId || selectedScope.contextId !== contextId) return
      setContextView(projection)
      setSelectedFrameId(current => current && projection.state.frames.some(frame => frame.id === current)
        ? current
        : projection.state.frames[0]?.id ?? '')
      setError('')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [])

  const loadContextEncoding = useCallback(async (sessionId: string, contextId: string) => {
    if (!sessionId || !contextId) return
    try {
      const encoding = await DASHBOARD_API.get<ContextEncodingResponse>(scopedSessionReadPath(
        `/api/admin/sessions/${encodeURIComponent(sessionId)}/context-encoding`,
        principalScopeRef.current?.principal.id,
      ))
      const selectedScope = selectedScopeRef.current
      if (selectedScope.sessionId !== sessionId || selectedScope.contextId !== contextId) return
      setContextEncoding(encoding)
      setError('')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [])

  const loadOverview = useCallback(async (contextId: string, sessionId: string) => {
    if (!contextId) return
    try {
      const query = sessionId ? `?session_id=${encodeURIComponent(sessionId)}` : ''
      const snapshot = await DASHBOARD_API.get<ContextOverviewResponse>(
        `/api/admin/contexts/${encodeURIComponent(contextId)}/overview${query}`,
      )
      if (selectedScopeRef.current.contextId !== contextId) return
      setContextOverview(snapshot)
      setError('')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [])

  const loadRuntimeOverview = useCallback(async () => {
    const controlVersion = workControlVersion.current
    setRuntimeOverviewLoading(true)
    try {
      const sessionsPerContext = activeViewRef.current === 'runtime' ? 24 : 6
      const snapshot = await DASHBOARD_API.get<RuntimeOverview>(
        `/api/admin/overview?context_limit=40&sessions_per_context=${sessionsPerContext}`,
      )
      if (controlVersion !== workControlVersion.current) return
      setRuntimeOverview(snapshot)
      setRuntimeOverviewError('')
    } catch (reason) {
      setRuntimeOverviewError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setRuntimeOverviewLoading(false)
    }
  }, [])

  const expandRuntimeOverviewSessions = useCallback(async (contextId: string) => {
    try {
      const params = new URLSearchParams({
        context_id: contextId,
        context_limit: '1',
        sessions_per_context: '200',
      })
      const expanded = await DASHBOARD_API.get<RuntimeOverview>(`/api/admin/overview?${params.toString()}`)
      const expandedContext = expanded.contexts[0]
      if (!expandedContext) return
      setRuntimeOverview(current => current ? {
        ...current,
        generated_at: expanded.generated_at,
        contexts: current.contexts.map(item => (
          item.context.id === contextId ? expandedContext : item
        )),
      } : current)
      setRuntimeOverviewError('')
    } catch (reason) {
      setRuntimeOverviewError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [])

  const loadContextTokenBudget = useCallback(async (contextId: string, sessionId = '') => {
    const request = ++budgetRequest.current
    if (!contextId) {
      setContextTokenBudget(null)
      setContextTokenBudgetDraft('')
      return
    }
    try {
      const query = sessionId ? `?session_id=${encodeURIComponent(sessionId)}` : ''
      const budget = await DASHBOARD_API.get<ContextTokenBudget>(
        `/api/admin/contexts/${encodeURIComponent(contextId)}/token-budget${query}`,
      )
      if (request !== budgetRequest.current || selectedScopeRef.current.contextId !== contextId
        || (sessionId && selectedScopeRef.current.sessionId !== sessionId)) return
      setContextTokenBudget({ ...budget, sessionId })
      setContextTokenBudgetDraft(contextBudgetK(budget))
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [])

  const loadCognitiveCoordination = useCallback(async (contextId: string) => {
    if (!contextId) {
      setCognitiveCoordination(null)
      return
    }
    try {
      const binding = await DASHBOARD_API.get<ContextCapabilityBinding>(
        `/api/admin/contexts/${encodeURIComponent(contextId)}/capabilities/cognitive-coordination`,
      )
      if (selectedScopeRef.current.contextId !== contextId) return
      setCognitiveCoordination(binding)
    } catch (reason) {
      setCognitiveCoordination(null)
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [])

  const loadCognitiveCoordinationStatus = useCallback(async () => {
    setLoadingCognitiveCoordinationStatus(true)
    try {
      const status = await DASHBOARD_API.get<CognitiveCoordinationStatus>(
        '/api/admin/experimental/cognitive-coordination/status',
      )
      setCognitiveCoordinationStatus(status)
      setCognitiveCoordinationStatusError('')
    } catch (reason) {
      setCognitiveCoordinationStatus(null)
      setCognitiveCoordinationStatusError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setLoadingCognitiveCoordinationStatus(false)
    }
  }, [])

  const loadEventHistory = useCallback(async (contextId: string, filters: EventHistoryFilters, beforeSequence = '') => {
    if (!contextId) return
    try {
      const query = new URLSearchParams({ limit: '200' })
      if (filters.sessionId) query.set('session_id', filters.sessionId)
      if (filters.principalId) query.set('principal_id', filters.principalId)
      if (filters.threadId) query.set('thread_id', filters.threadId)
      if (filters.activationId) query.set('activation_id', filters.activationId)
      if (filters.actor) query.set('actor', filters.actor)
      if (filters.topic) query.set('topic', filters.topic)
      if (filters.search) query.set('query', filters.search)
      if (filters.afterSequence) query.set('after_sequence', filters.afterSequence)
      if (beforeSequence) query.set('before_sequence', beforeSequence)
      if (filters.startTime) query.set('start_time', new Date(filters.startTime).toISOString())
      if (filters.endTime) query.set('end_time', new Date(filters.endTime).toISOString())
      const page = await DASHBOARD_API.get<EventHistoryResponse>(
        `/api/admin/contexts/${encodeURIComponent(contextId)}/events?${query}`,
      )
      if (selectedScopeRef.current.contextId !== contextId) return
      setEventHistoryPage(page)
      setError('')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [])

  const loadThreadDetail = useCallback(async function readThreadDetail(contextId: string, threadId: string) {
    const owner = threadDetailOwner.current
    if (!contextId || !threadId || owner.contextId !== contextId || owner.threadId !== threadId) return
    if (threadDetailReading.current) {
      // A relevant change during an in-flight read owns one subsequent read.
      threadDetailQueued.current = { contextId, threadId }
      return
    }
    threadDetailReading.current = true
    const controlVersion = workControlVersion.current
    const isCurrent = () => threadDetailOwner.current === owner
      && controlVersion === workControlVersion.current
    try {
      const detail = await DASHBOARD_API.get<ThreadDetailResponse>(
        `/api/admin/contexts/${encodeURIComponent(contextId)}/threads/${encodeURIComponent(threadId)}`,
      )
      if (!isCurrent() || detail.context_id !== contextId || detail.snapshot.thread.id !== threadId) return
      setThreadDetail(current => current?.snapshot.thread.id === threadId
        && current.context_id === contextId
        && current.snapshot.thread.revision > detail.snapshot.thread.revision ? current : detail)
      setError('')
    } catch (reason) {
      if (isCurrent()) setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      threadDetailReading.current = false
      const queued = threadDetailQueued.current
      threadDetailQueued.current = null
      if (queued) void readThreadDetail(queued.contextId, queued.threadId)
    }
  }, [])

  const loadThreadToolchainJobs = useCallback(async (contextId: string, threadId: string) => {
    const response = await DASHBOARD_API.get<{ jobs?: SchedulerJobSnapshot[] }>(
      `/api/admin/contexts/${encodeURIComponent(contextId)}/threads/${encodeURIComponent(threadId)}/records?kind=jobs&limit=32`,
    )
    return Array.isArray(response.jobs) ? response.jobs : []
  }, [])

  const loadMindTransactions = useCallback(async (contextId: string) => {
    if (!contextId) return
    const query = new URLSearchParams({ topic: 'chat/context_tx_committed', limit: '50' })
    try {
      const page = await DASHBOARD_API.get<EventHistoryResponse>(
        `/api/admin/contexts/${encodeURIComponent(contextId)}/events?${query}`,
      )
      if (selectedScopeRef.current.contextId === contextId) setMindTransactionPage(page)
    } catch {
      // Mind projection remains usable when optional transaction history fails.
    }
  }, [])

  const loadSystemPrompt = useCallback(async () => {
    setSystemPromptLoading(true)
    try {
      const inspection = await DASHBOARD_API.get<SystemPromptInspection>('/api/admin/system-prompt')
      setSystemPrompt(inspection)
      setError('')
    } catch (reason) {
      setSystemPrompt(null)
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setSystemPromptLoading(false)
    }
  }, [])

  useEffect(() => {
    loadSessionRef.current = loadSession
  }, [loadSession])

  const searchRecall = useCallback(async () => {
    if (!selectedContextId || !recallQuery.trim()) return
    setRecallBusy(true)
    try {
      const page = await DASHBOARD_API.get<{ matches: RecallSearchHit[] }>(
        `/api/admin/contexts/${encodeURIComponent(selectedContextId)}/recall/search?query=${encodeURIComponent(recallQuery.trim())}&limit=30`,
      )
      setRecallMatches(page.matches)
      setError('')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setRecallBusy(false)
    }
  }, [recallQuery, selectedContextId])

  const searchDialogueHistory = useCallback(async () => {
    const query = dialogueSearchQuery.trim()
    if (!selectedContextId || !query) return
    setDialogueSearchBusy(true)
    setDialogueSearchOpen(true)
    try {
      const page = await DASHBOARD_API.get<{ matches: DialogueHistorySearchHit[] }>(scopedSessionReadPath(
        `/api/admin/contexts/${encodeURIComponent(selectedContextId)}/dialogue/search?query=${encodeURIComponent(query)}&limit=60`,
        principalScopeRef.current?.principal.id,
      ))
      setDialogueSearchMatches(page.matches)
      setDialogueSearchSubmitted(true)
      setError('')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setDialogueSearchBusy(false)
    }
  }, [dialogueSearchQuery, selectedContextId])

  const openDialogueSearchHit = useCallback(async (hit: DialogueHistorySearchHit) => {
    let targetSession = sessions.find(session => session.id === hit.session_id)
    if (!targetSession) {
      const contextId = selectedContextId
      const principalId = principalScopeRef.current?.principal.id
      try {
        const point = await readDirectoryPage<SessionRecord>(DASHBOARD_API, 'sessions', {contextId, principalId}, {id: hit.session_id})
        if (contextId !== selectedScopeRef.current.contextId || principalId !== principalScopeRef.current?.principal.id) return
        targetSession = point.items[0]
        setSessions(before => mergeDirectoryPage(before, point.items))
      } catch (reason) {setError(reason instanceof Error ? reason.message : String(reason)); return}
    }
    if (!targetSession) {
      setError(t('conversation.search.sessionUnavailable'))
      return
    }
    setSelectedObjectiveFilterId('')
    setPendingDialogueSearchHit(hit)
    setDialogueSearchOpen(false)
    if (targetSession.id !== selectedSessionId) {
      setPendingTurn(null)
      setSelectedAgentId(targetSession.agent_id)
      setFrameLineage(null)
      setSelectedContextId(targetSession.context_id)
      setSelectedSessionId(targetSession.id)
    }
    navigate(dashboardPath('dialogue', targetSession.context_id, targetSession.id))
  }, [navigate, selectedContextId, selectedSessionId, sessions, t])

  const mutateFrameLifecycle = useCallback(async (frameId: string, action: 'restore' | 'protect' | 'unprotect') => {
    if (!selectedContextId || !selectedSessionId || !contextView) return
    setMutatingFrameId(frameId)
    try {
      await DASHBOARD_API.command(
        `/api/admin/contexts/${encodeURIComponent(selectedContextId)}/frames/${encodeURIComponent(frameId)}/lifecycle`,
        'POST',
        {
          session_id: selectedSessionId,
          expected_version: contextView.state.version,
          action,
        },
      )
      setContextEncoding(null)
      await Promise.all([
        loadContextProjection(selectedSessionId, selectedContextId),
        loadOverview(selectedContextId, selectedSessionId),
      ])
      setError('')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setMutatingFrameId('')
    }
  }, [contextView, loadContextProjection, loadOverview, selectedContextId, selectedSessionId])

  const retired = useMemo(
    () => new Set(contextView?.state.retired ?? []),
    [contextView?.state.retired],
  )
  const visibleFrames = useMemo(
    () => (contextView?.state.frames ?? []).filter(frame => (
      !activeFramesOnly || !retired.has(frame.id)
    )),
    [activeFramesOnly, contextView?.state.frames, retired],
  )
  const effectiveSelectedFrameId = visibleFrames.some(frame => frame.id === selectedFrameId)
    ? selectedFrameId
    : visibleFrames[0]?.id ?? ''
  const protectedFrames = useMemo(
    () => new Set(contextView?.state.protected ?? []),
    [contextView?.state.protected],
  )

  useEffect(() => {
    if (view !== 'cognition' || !selectedContextId) return
    let cancelled = false
    void DASHBOARD_API.tryGet<RecallIndexAudit>(
      `/api/admin/contexts/${encodeURIComponent(selectedContextId)}/recall/index`,
    ).then(result => {
      if (result && !cancelled) setRecallIndex(result)
    }).catch(() => {})
    return () => { cancelled = true }
  }, [selectedContextId, view])

  useEffect(() => {
    if (view !== 'cognition' || !selectedContextId || !effectiveSelectedFrameId) return
    let cancelled = false
    void DASHBOARD_API.tryGet<FrameRecallPage>(
      `/api/admin/contexts/${encodeURIComponent(selectedContextId)}/frames/${encodeURIComponent(effectiveSelectedFrameId)}/recall?depth=2&direction=both&include_bodies=false&max_nodes=64`,
    ).then(result => {
      if (result && !cancelled) setFrameLineage(result)
    }).catch(() => {})
    return () => { cancelled = true }
  }, [effectiveSelectedFrameId, selectedContextId, view])

  useEffect(() => {
    try {
      window.localStorage.setItem('morphz.dashboard.accent', accentTheme)
    } catch {
      // The visual preference remains valid for the current page lifetime.
    }
  }, [accentTheme])

  useEffect(() => {
    try {
      window.localStorage.setItem('morphz.dashboard.appearance', appearanceMode)
    } catch {
      // The visual preference remains valid for the current page lifetime.
    }
  }, [appearanceMode])

  useEffect(() => {
    const media = window.matchMedia?.('(prefers-color-scheme: dark)')
    if (!media) return
    const update = (event: MediaQueryListEvent) => setSystemPrefersDark(event.matches)
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [])

  const resolvedAppearanceMode = resolveAppearanceMode(appearanceMode, systemPrefersDark)

  useEffect(() => {
    document.documentElement.dataset.colorMode = resolvedAppearanceMode
    document.documentElement.style.colorScheme = resolvedAppearanceMode
  }, [resolvedAppearanceMode])

  useEffect(() => {
    try {
      window.localStorage.setItem(reasoningSummaryStorageKey, String(showReasoningSummary))
    } catch {
      // Storage can be unavailable in privacy-restricted browser contexts.
    }
  }, [showReasoningSummary])

  useEffect(() => {
    const previous = directoryDemandRef.current
    const next = {contextsOpen: contextMenuOpen, sessionsOpen: sessionMenuOpen || conversationSessionMenuOpen}
    const scopeKnown = catalogScopeRef.current === `${principalScope?.principal.id ?? ''}:${selectedContextId}`
      && contexts.some(row => row.id === selectedContextId)
      && (!selectedSessionId || sessions.some(row => row.id === selectedSessionId && row.context_id === selectedContextId))
    const timer = window.setTimeout(() => {
      directoryDemandRef.current = next
      if (!scopeKnown) {void loadCatalog(); return}
      if (next.contextsOpen && !previous.contextsOpen) void loadDirectoryHead('contexts')
      if (next.sessionsOpen && !previous.sessionsOpen) void loadDirectoryHead('sessions')
    }, 0)
    return () => window.clearTimeout(timer)
  }, [contexts, sessions, loadCatalog, loadDirectoryHead, selectedContextId, selectedSessionId, contextMenuOpen, sessionMenuOpen, conversationSessionMenuOpen, principalScope])

  useEffect(() => {
    if (view !== 'runtime') return
    const timer = window.setTimeout(() => void loadRuntimeCatalog().catch(reason => setError(String(reason))), 0)
    return () => window.clearTimeout(timer)
  }, [loadRuntimeCatalog, view, principalScope])

  useEffect(() => {
    if (view !== 'dialogue' || !selectedSessionId || !catalogReady) return
    const timer = window.setTimeout(() => {
      void refreshExecutionTargetCatalog()
    }, 0)
    return () => window.clearTimeout(timer)
  }, [catalogReady, principalScope?.principal.id, refreshExecutionTargetCatalog, selectedSessionId, view])

  useEffect(() => {
    const nextCheckAtMs = nextCloudSandboxSleepCheckAtMs(cloudSandbox, sandboxClockNowMs)
    if (nextCheckAtMs === null) return
    const delayMs = Math.max(250, nextCheckAtMs - Date.now())
    const timer = window.setTimeout(() => setSandboxClockNowMs(Date.now()), delayMs)
    return () => window.clearTimeout(timer)
  }, [cloudSandbox, sandboxClockNowMs])

  useEffect(() => () => {
    if (sandboxWakeSyncTimerRef.current !== undefined) {
      window.clearTimeout(sandboxWakeSyncTimerRef.current)
      sandboxWakeSyncTimerRef.current = undefined
    }
    if (sandboxWakeFollowUpTimerRef.current !== undefined) {
      window.clearTimeout(sandboxWakeFollowUpTimerRef.current)
      sandboxWakeFollowUpTimerRef.current = undefined
    }
  }, [])

  useEffect(() => {
    if (
      initialProviderSetupHandled.current
      || !catalogReady
      || !status
      || view !== 'overview'
      || route.contextId
    ) return
    initialProviderSetupHandled.current = true
    if (requiresInitialProviderSetup(status)) {
      navigate('/providers/setup', { replace: true })
    }
  }, [catalogReady, navigate, route.contextId, status, view])

  useEffect(() => {
    const timer = window.setTimeout(() => {
      if (route.contextId) setSelectedContextId(route.contextId)
      if (route.sessionId) setSelectedSessionId(route.sessionId)
    }, 0)
    return () => window.clearTimeout(timer)
  }, [route.contextId, route.sessionId])



  useEffect(() => {
    const context = contexts.find(item => item.id === selectedContextId)
    if (!context || context.agent_id === selectedAgentId) return
    const timer = window.setTimeout(() => setSelectedAgentId(context.agent_id), 0)
    return () => window.clearTimeout(timer)
  }, [contexts, selectedAgentId, selectedContextId])

  useLayoutEffect(() => {
    selectedScopeRef.current = { sessionId: selectedSessionId, contextId: selectedContextId }
  }, [selectedContextId, selectedSessionId])

  useEffect(() => {
    const reset = window.setTimeout(() => {
      attentionDeltaCursorRef.current = { contextId: '', initialized: false, latestSequence: 0 }
      setAttentionAcknowledgements([])
      setEventHistoryPage(null)
      setEventHistoryBeforeSequence('')
      setEventHistoryCursorHistory([])
      setDialogueSearchQuery('')
      setDialogueSearchMatches([])
      setDialogueSearchOpen(false)
      setDialogueSearchSubmitted(false)
    }, 0)
    return () => window.clearTimeout(reset)
  }, [selectedContextId])

  useEffect(() => {
    const resetTimer = window.setTimeout(() => {
      dispatchModelStream({ type: 'reset_session', sessionId: selectedSessionId })
      eventHistoryCursorRef.current = { sessionId: '', nextBeforeSequence: null }
      eventDeltaCursorRef.current = { sessionId: '', initialized: false, latestSequence: 0 }
      locatingDialogueSearchEvent.current = ''
      setEventHistoryCursor(null)
      setLoadingOlderEvents(false)
      setMessageWindow(freshMessageWindow(selectedSessionId))
      setEventsSessionId('')
      setLatestContextInspect(null)
      setContextView(null)
      setContextEncoding(null)
      setContextOverview(current => current?.active_session_id === selectedSessionId ? current : null)
      setContextInspectTab('encoding')
      setContextInspectCopied(false)
      setSexprReader(null)
      setSchedulerHistoryDisplayLimit(SCHEDULER_HISTORY_PAGE_SIZE)
      schedulerHistoryCacheRef.current = null
      schedulerCurrentPageRef.current = null
      setExpandedDialogueThreadId('')
      setDialogueThreadDetail(null)
    }, 0)
    return () => window.clearTimeout(resetTimer)
  }, [selectedSessionId])

  useEffect(() => {
    if (!selectedSessionId || !selectedContextId) return
    if ((view === 'overview' && !route.contextId) || !['dialogue', 'scheduler', 'cognition', 'overview'].includes(view)) return
    const initial = window.setTimeout(() => void loadSession(selectedSessionId, selectedContextId), 0)
    return () => {
      window.clearTimeout(initial)
    }
  }, [loadSession, route.contextId, selectedContextId, selectedSessionId, view])

  useEffect(() => {
    if (!selectedContextId || selectedSessionId) return
    if (view !== 'overview' || !route.contextId) return
    const initial = window.setTimeout(() => void loadOverview(selectedContextId, ''), 0)
    return () => {
      window.clearTimeout(initial)
    }
  }, [loadOverview, route.contextId, selectedContextId, selectedSessionId, view])

  useEffect(() => {
    const globalOverview = view === 'overview' && !route.contextId
    if (!globalOverview && view !== 'runtime') return
    const initial = window.setTimeout(() => void loadRuntimeOverview(), 0)
    return () => window.clearTimeout(initial)
  }, [loadRuntimeOverview, route.contextId, view])

  useEffect(() => {
    if (view !== 'runtime' && view !== 'events' && !(view === 'overview' && !route.contextId) && selectedSessionId) return
    let socket: WebSocket | undefined
    let refreshTimer: number | undefined
    let reconnectTimer: number | undefined
    let disposed = false
    const pending = new Set<AuthoritativeQuery>()
    const scheduleRefresh = (queries: readonly AuthoritativeQuery[]) => {
      for (const query of queries) pending.add(query)
      if (refreshTimer !== undefined) window.clearTimeout(refreshTimer)
      refreshTimer = window.setTimeout(() => {
        refreshTimer = undefined
        const queries = [...pending]
        pending.clear()
        authoritativeRefreshRef.current(queries)
      }, 500)
    }
    const connect = () => {
      if (disposed) return
      reconnectTimer = undefined
      void (async () => {
        const params = new URLSearchParams({ changes_only: 'true' })
        try {
          const ticket = await DASHBOARD_API.issueAuthTicket('ws')
          if (disposed) return
          if (ticket) params.set('ticket', ticket)
        } catch {
          if (!disposed) {
            reconnectTimer = window.setTimeout(connect, 3_000)
          }
          return
        }
        if (disposed) return
        const query = params.size > 0 ? `?${params}` : ''
        const nextSocket = new WebSocket(`${CORE_WS_URL}${query}`)
        socket = nextSocket
        nextSocket.onopen = () => {
          if (disposed || socket !== nextSocket) return
          scheduleRefresh(['overview', 'scheduler', 'events', 'execution-jobs'])
        }
        nextSocket.onmessage = messageEvent => {
          if (disposed || socket !== nextSocket) return
          try {
            const event = JSON.parse(messageEvent.data) as MorphzEvent
            const globalPage = view === 'runtime' || (view === 'overview' && !route.contextId)
            const invalidated = invalidatedQueriesForTopic(event.topic)
            if (!globalPage && event.payload.context_id !== selectedContextId) {
              if (invalidated.includes('catalog')) scheduleRefresh(['catalog'])
              return
            }
            if (eventHistoryInvalidatedByTopic(event.topic)) invalidated.push('events')
            if (invalidated.length) scheduleRefresh(invalidated)
          } catch {
            // The primary Session socket owns user-facing parse diagnostics.
            // This connection is only an invalidation channel.
          }
        }
        nextSocket.onclose = () => {
          if (disposed || socket !== nextSocket) return
          socket = undefined
          reconnectTimer = window.setTimeout(connect, 3_000)
        }
        nextSocket.onerror = () => {
          // A WebSocket error is not guaranteed to produce a prompt close event.
          // Close this exact transport so the close path deterministically
          // replaces it instead of leaving an unusable half-open connection.
          nextSocket.close()
        }
      })()
    }
    connect()
    return () => {
      disposed = true
      socket?.close()
      if (refreshTimer !== undefined) window.clearTimeout(refreshTimer)
      if (reconnectTimer !== undefined) window.clearTimeout(reconnectTimer)
    }
  }, [route.contextId, selectedContextId, selectedSessionId, view])

  const selectedSession = sessions.find(item => item.id === selectedSessionId)

  useEffect(() => {
    if (view === 'overview' && !route.contextId) return
    const contextId = selectedContextId
    const timer = window.setTimeout(
      () => {
        void loadContextTokenBudget(contextId, selectedSessionId)
        void loadCognitiveCoordination(contextId)
        void loadCognitiveCoordinationStatus()
      },
      0,
    )
    return () => window.clearTimeout(timer)
  }, [
    loadContextTokenBudget,
    loadCognitiveCoordination,
    loadCognitiveCoordinationStatus,
    route.contextId,
    selectedContextId,
    selectedSession?.model_alias,
    selectedSessionId,
    status?.model,
    view,
  ])

  useEffect(() => {
    if (view !== 'cognition' || !selectedContextId || !selectedSessionId) return
    const initial = window.setTimeout(
      () => void loadContextProjection(selectedSessionId, selectedContextId),
      0,
    )
    return () => {
      window.clearTimeout(initial)
    }
  }, [loadContextProjection, selectedContextId, selectedSessionId, view])

  useEffect(() => {
    if (view !== 'cognition' || cognitionView !== 'prompt') return
    const timer = window.setTimeout(() => void loadSystemPrompt(), 0)
    return () => window.clearTimeout(timer)
  }, [cognitionView, loadSystemPrompt, view])

  useEffect(() => {
    if (view !== 'cognition' || contextInspectTab !== 'encoding' || !selectedContextId || !selectedSessionId) return
    const inspectPayload = latestContextInspect?.payload
    const hasLiveEncoding = inspectPayload?.session_id === selectedSessionId && typeof inspectPayload.text === 'string'
    const hasCurrentEncoding = contextEncoding?.session_id === selectedSessionId
      && (!contextView || contextEncoding.mind_revision === contextView.state.version)
    if (hasLiveEncoding || hasCurrentEncoding) return
    const timer = window.setTimeout(
      () => void loadContextEncoding(selectedSessionId, selectedContextId),
      0,
    )
    return () => window.clearTimeout(timer)
  }, [
    contextEncoding,
    contextInspectTab,
    contextView,
    latestContextInspect,
    loadContextEncoding,
    selectedContextId,
    selectedSessionId,
    view,
  ])

  useEffect(() => {
    if (view !== 'events' || !selectedContextId) return
    const initial = window.setTimeout(() => void loadEventHistory(selectedContextId, eventHistoryFilters, eventHistoryBeforeSequence), 0)
    return () => {
      window.clearTimeout(initial)
    }
  }, [eventHistoryBeforeSequence, eventHistoryFilters, loadEventHistory, selectedContextId, view])

  useEffect(() => {
    if (view !== 'scheduler' || !selectedContextId || !route.threadId) {
      const reset = window.setTimeout(() => setThreadDetail(null), 0)
      return () => window.clearTimeout(reset)
    }
    const initial = window.setTimeout(
      () => void loadThreadDetail(selectedContextId, route.threadId ?? ''),
      0,
    )
    return () => {
      window.clearTimeout(initial)
    }
  }, [loadThreadDetail, route.threadId, selectedContextId, view])

  useEffect(() => {
    if (view !== 'dialogue' || !dialogueActivityOpen || !selectedContextId || !expandedDialogueThreadId) {
      const reset = window.setTimeout(() => setDialogueThreadDetail(null), 0)
      return () => window.clearTimeout(reset)
    }
    let cancelled = false
    const load = async () => {
      try {
        const detail = await DASHBOARD_API.get<ThreadDetailResponse>(
          `/api/admin/contexts/${encodeURIComponent(selectedContextId)}/threads/${encodeURIComponent(expandedDialogueThreadId)}`,
        )
        if (!cancelled && selectedScopeRef.current.contextId === selectedContextId) {
          setDialogueThreadDetail(detail)
          setError('')
        }
      } catch (reason) {
        if (!cancelled) {
          setDialogueThreadDetail(null)
          setError(reason instanceof Error ? reason.message : String(reason))
        }
      }
    }
    dialogueThreadReloadRef.current = load
    const initial = window.setTimeout(() => void load(), 0)
    return () => {
      cancelled = true
      dialogueThreadReloadRef.current = async () => {}
      window.clearTimeout(initial)
    }
  }, [dialogueActivityOpen, expandedDialogueThreadId, selectedContextId, view])

  useEffect(() => {
    if (view !== 'cognition' || cognitionView !== 'mind' || !selectedContextId) return
    const initial = window.setTimeout(() => void loadMindTransactions(selectedContextId), 0)
    return () => {
      window.clearTimeout(initial)
    }
  }, [cognitionView, loadMindTransactions, selectedContextId, view])

  useEffect(() => {
    authoritativeRefreshRef.current = (invalidated: readonly AuthoritativeQuery[]) => {
      const reads = visibleReads({view, cognitionView, globalOverview: view === 'overview' && !route.contextId,
        hasContext: !!selectedContextId, hasSession: !!selectedSessionId, eventHistoryBeforeSequence,
        threadId: route.threadId, dialogueActivityOpen, expandedDialogueThreadId}, invalidated)
      if (reads.catalog) void loadCatalog()
      if (reads.session) void loadSession(selectedSessionId, selectedContextId, invalidated)
      if (reads.overview) void loadOverview(selectedContextId, selectedSessionId)
      if (reads.runtimeOverview) void loadRuntimeOverview()
      if (reads.executionJobs) void loadExecutionJobs()
      if (reads.contextProjection) {
        setContextEncoding(null)
        void loadContextProjection(selectedSessionId, selectedContextId)
      }
      if (reads.eventHistory) void loadEventHistory(selectedContextId, eventHistoryFilters, eventHistoryBeforeSequence)
      if (reads.mindTransactions) void loadMindTransactions(selectedContextId)
      if (reads.thread) void loadThreadDetail(selectedContextId, route.threadId!)
      if (reads.dialogueThread) void dialogueThreadReloadRef.current()
    }
  }, [
    cognitionView,
    dialogueActivityOpen,
    expandedDialogueThreadId,
    loadExecutionJobs,
    eventHistoryBeforeSequence,
    eventHistoryFilters,
    loadEventHistory,
    loadCatalog,
    loadMindTransactions,
    loadOverview,
    loadRuntimeOverview,
    loadContextProjection,
    loadSession,
    loadThreadDetail,
    route.contextId,
    route.threadId,
    selectedContextId,
    selectedSessionId,
    view,
  ])

  useEffect(() => {
    if (!selectedSessionId || !['dialogue', 'scheduler', 'cognition', 'overview'].includes(view)) return
    if (view === 'overview' && !route.contextId) return
    let socket: WebSocket | undefined
    let reconnectTimer: number | undefined
    let refreshTimer: number | undefined
    let streamTimer: number | undefined
    let connectedOnce = false
    let pendingStreamEvents: ModelStreamBatchItem[] = []
    const pendingAuthoritativeQueries = new Set<AuthoritativeQuery>()
    const metadataOnly = !sessionStreamNeedsBodies(view,cognitionView)
    const usageProjection = new ContextUsageProjection()
    let disposed = false
    const observeSandboxExecutionEvent = (event: MorphzEvent) => {
      if (event.topic !== 'chat/tool_output' && !event.topic.startsWith('runtime/execution')) return
      const sb = cloudSandboxRef.current
      if (!sb?.available || !sb.enabled || !sb.nodeId) return
      const sandboxTargetId = `target-${sb.nodeId}-workspace`
      const eventTargetId = typeof event.payload.target_id === 'string'
        ? event.payload.target_id
        : undefined
      if (eventTargetId !== sandboxTargetId) return
      const nowMs = Date.now()
      if (resolveCloudSandboxPhase(sb, nowMs) === 'sleeping') {
        markSandboxAwakeLocally(sb.nodeId, nowMs)
        void refreshExecutionTargetCatalog({ minAgeMs: 5_000 })
      } else if (!sb.lastActivityAt || nowMs - Date.parse(sb.lastActivityAt) >= 30_000) {
        touchSandboxActivityLocally(nowMs)
      }
    }
    const scheduleAuthoritativeRefresh = (topic: string) => {
      if (['chat/reply', 'chat/no_reply', 'chat/cancelled', 'chat/runtime_error',
        'runtime/thread_completed', 'runtime/thread_cancelled', 'runtime/thread_failed'].includes(topic) || topic.startsWith('objective/'))
        schedulerHistoryVersionRef.current++
      if (eventHistoryInvalidatedByTopic(topic)) pendingAuthoritativeQueries.add('events')
      for (const query of invalidatedQueriesForTopic(topic)) {
        pendingAuthoritativeQueries.add(query)
      }
      if (pendingAuthoritativeQueries.size === 0) return
      if (refreshTimer !== undefined) window.clearTimeout(refreshTimer)
      refreshTimer = window.setTimeout(
        () => {
          refreshTimer = undefined
          const queries = Array.from(pendingAuthoritativeQueries)
          pendingAuthoritativeQueries.clear()
          authoritativeRefreshRef.current(queries)
        },
        750,
      )
    }
    const flushStreamEvents = () => {
      streamTimer = undefined
      const batch = pendingStreamEvents
      pendingStreamEvents = []
      if (batch.length === 0 || disposed) return
      startTransition(() => {
        dispatchModelStream({
          type: 'stream_batch',
          sessionId: selectedSessionId,
          items: batch,
          nowMs: Date.now(),
        })
      })
    }
    const queueStreamEvent = (item: (typeof pendingStreamEvents)[number]) => {
      pendingStreamEvents.push(item)
      if (streamTimer === undefined) {
        streamTimer = window.setTimeout(flushStreamEvents, MODEL_STREAM_RENDER_INTERVAL_MS)
      }
    }
    const connect = () => {
      if (disposed) return
      reconnectTimer = undefined
      setWsStatus('connecting')
      void (async () => {
        const params = new URLSearchParams({ session_id: selectedSessionId, lane: 'main' })
        if (metadataOnly) params.set('changes_only', 'true')
        try {
          const ticket = await DASHBOARD_API.issueAuthTicket('ws')
          if (disposed) return
          if (ticket) params.set('ticket', ticket)
        } catch {
          if (!disposed) {
            setWsStatus('disconnected')
            reconnectTimer = window.setTimeout(connect, 3_000)
          }
          return
        }
        if (disposed) return
        if (observesExactModelRequests(view, cognitionView)) {
          params.set('observe_model_requests', 'true')
        }
        const nextSocket = new WebSocket(`${CORE_WS_URL}?${params}`)
        socket = nextSocket
        nextSocket.onopen = () => {
          if (disposed || socket !== nextSocket) return
          const isReconnect = connectedOnce
          connectedOnce = true
          setWsStatus('connected')
          schedulerHistoryVersionRef.current++
          void loadSession(selectedSessionId, selectedContextId)
          if (isReconnect && activeViewRef.current === 'dialogue') {
            void refreshExecutionTargetCatalog({ minAgeMs: 5_000 })
          }
        }
        nextSocket.onmessage = messageEvent => {
        if (disposed || socket !== nextSocket) return
        try {
          const event = JSON.parse(messageEvent.data) as MorphzEvent
          if (metadataOnly) {
            observeSandboxExecutionEvent(event)
            scheduleAuthoritativeRefresh(event.topic)
            return
          }
          if (view === 'dialogue' && event.payload.context_id === selectedContextId
              && event.payload.session_id === selectedSessionId
              && (event.topic === 'runtime/model_attempt_state' || event.topic === 'runtime/model_usage')
              && usageProjection.observe(event)) {
            setLiveUsages(usageProjection.values())
          }
          if (event.topic === 'runtime/model_attempt_snapshot') {
            const items = Array.isArray(event.payload.attempts)
              ? event.payload.attempts.flatMap(value => {
                  if (!value || typeof value !== 'object') return []
                  const item = value as Record<string, unknown>
                  const attemptId = typeof item.attempt_id === 'string' ? item.attempt_id : ''
                  const activationId = typeof item.activation_id === 'string' ? item.activation_id : attemptId
                  if (!attemptId || !activationId) return []
                  return [{
                    attemptId,
                    activationId,
                    threadKind: typeof item.thread_kind === 'string' ? item.thread_kind : 'dialogue_turn',
                    threadId: typeof item.thread_id === 'string' ? item.thread_id : undefined,
                    rootTurnId: typeof item.root_turn_id === 'string' ? item.root_turn_id : undefined,
                    objectiveId: typeof item.objective_id === 'string' ? item.objective_id : undefined,
                    state: typeof item.state === 'string' ? item.state : 'streaming',
                    terminal: false,
                    continuationPending: typeof item.continuation_pending === 'boolean'
                      ? item.continuation_pending
                      : undefined,
                    timestamp: typeof item.timestamp === 'string' ? item.timestamp : event.timestamp,
                    detail: typeof item.detail === 'string' ? item.detail : undefined,
                  } satisfies ModelAttemptStateItem]
                })
              : []
            dispatchModelStream({ type: 'snapshot', sessionId: selectedSessionId, items, nowMs: Date.now(), complete: event.payload.complete !== false && event.payload.has_more !== true, coveredActivationIds: Array.isArray(event.payload.activation_ids) ? event.payload.activation_ids.filter((id): id is string => typeof id === 'string') : [] })
            return
          }
          if (event.topic === 'runtime/model_attempt_state') {
            const attemptId = typeof event.payload.attempt_id === 'string' ? event.payload.attempt_id : ''
            const activationId = typeof event.payload.activation_id === 'string' ? event.payload.activation_id : attemptId
            if (attemptId && activationId) {
              const terminal = event.payload.terminal === true
              if (terminal) {
                const matchingStreamEvents = pendingStreamEvents.filter(item => (
                  item.attemptId === attemptId || item.activationId === activationId
                ))
                pendingStreamEvents = pendingStreamEvents.filter(item => (
                  item.attemptId !== attemptId && item.activationId !== activationId
                ))
                if (matchingStreamEvents.length > 0) {
                  dispatchModelStream({
                    type: 'stream_batch',
                    sessionId: selectedSessionId,
                    items: matchingStreamEvents,
                    nowMs: Date.now(),
                  })
                }
                if (pendingStreamEvents.length === 0 && streamTimer !== undefined) {
                  window.clearTimeout(streamTimer)
                  streamTimer = undefined
                }
              }
              dispatchModelStream({
                type: 'attempt_state',
                sessionId: selectedSessionId,
                nowMs: Date.now(),
                item: {
                  attemptId,
                  activationId,
                  threadKind: typeof event.payload.thread_kind === 'string' ? event.payload.thread_kind : 'dialogue_turn',
                  threadId: typeof event.payload.thread_id === 'string' ? event.payload.thread_id : undefined,
                  rootTurnId: typeof event.payload.root_turn_id === 'string' ? event.payload.root_turn_id : undefined,
                  objectiveId: typeof event.payload.objective_id === 'string' ? event.payload.objective_id : undefined,
                  state: typeof event.payload.state === 'string' ? event.payload.state : 'streaming',
                  terminal,
                  continuationPending: typeof event.payload.continuation_pending === 'boolean'
                    ? event.payload.continuation_pending
                    : undefined,
                  timestamp: event.timestamp,
                  detail: typeof event.payload.detail === 'string' ? event.payload.detail : undefined,
                },
              })
            }
            scheduleAuthoritativeRefresh(event.topic)
            return
          }
          if (event.topic === 'runtime/model_stream') {
            const attemptId = typeof event.payload.attempt_id === 'string' ? event.payload.attempt_id : ''
            const activationId = typeof event.payload.activation_id === 'string' ? event.payload.activation_id : attemptId
            const threadKind = typeof event.payload.thread_kind === 'string' ? event.payload.thread_kind : 'dialogue_turn'
            const stream = event.payload.stream
            if (attemptId && isModelStreamEvent(stream)) {
              queueStreamEvent({
                attemptId,
                activationId,
                threadKind,
                threadId: typeof event.payload.thread_id === 'string' ? event.payload.thread_id : undefined,
                rootTurnId: typeof event.payload.root_turn_id === 'string' ? event.payload.root_turn_id : undefined,
                objectiveId: typeof event.payload.objective_id === 'string' ? event.payload.objective_id : undefined,
                timestamp: event.timestamp,
                stream,
              })
            }
            return
          }
          if (event.topic === 'runtime/model_request_snapshot') {
            // Exact physical input is process-local observability: retain only
            // the selected Session's latest request in browser memory. The
            // Events store bounded ModelAttempt metadata, not another Prompt.
            if (typeof event.payload.text === 'string') setLatestContextInspect(event)
            return
          }
          setEventsSessionId(selectedSessionId)
          setEvents(previous => {
            if (previous.some(item => item.id === event.id)) return previous
            // Server-paged history is part of the current read model. Never
            // discard it when a live Event arrives; the Event History cursor,
            // not an arbitrary browser cap, owns the history boundary.
            return mergeSessionEvents(previous, [event])
          })
          const causalId = event.topic === 'runtime/model_public_output'
            ? (typeof event.payload.attempt_id === 'string' ? event.payload.attempt_id : '')
            : typeof event.payload.activation_id === 'string'
              ? event.payload.activation_id
              : typeof event.payload.attempt_id === 'string' ? event.payload.attempt_id : ''
          const resolvesLiveAttempt = event.topic === 'chat/reply'
            || (event.topic === 'runtime/model_public_output'
              && typeof event.payload.text === 'string' && Boolean(event.payload.text.trim()))
            || event.topic === 'session/io_state'
            || event.topic === 'chat/no_reply'
            || event.topic === 'chat/cancelled'
            || event.topic === 'chat/runtime_error'
            || event.topic === 'chat/progress'
            || event.topic === 'runtime/thread_result'
            || event.topic === 'runtime/reasoning_continuation'
            || event.topic === 'runtime/response_protocol_error'
            || event.topic === 'runtime/response_protocol_fused'
            || event.topic === 'runtime/tool_calls_selected'
            || event.topic === 'runtime/session_posture_changed'
            || (event.topic === 'chat/assistant_call' && event.payload.terminal_outcome !== true)
          if (event.topic === 'runtime/model_reasoning_summary' && causalId) {
            const matchingStreamEvents = pendingStreamEvents.filter(item => (
              item.attemptId === causalId || item.activationId === causalId
            ))
            pendingStreamEvents = pendingStreamEvents.filter(item => (
              item.attemptId !== causalId && item.activationId !== causalId
            ))
            if (matchingStreamEvents.length > 0) {
              dispatchModelStream({
                type: 'stream_batch',
                sessionId: selectedSessionId,
                items: matchingStreamEvents,
                nowMs: Date.now(),
              })
            }
            dispatchModelStream({ type: 'persisted', sessionId: selectedSessionId, causalId })
          } else if (causalId && resolvesLiveAttempt) {
            pendingStreamEvents = pendingStreamEvents.filter(item => (
              item.attemptId !== causalId && item.activationId !== causalId
            ))
            if (pendingStreamEvents.length === 0 && streamTimer !== undefined) {
              window.clearTimeout(streamTimer)
              streamTimer = undefined
            }
            dispatchModelStream({
              type: 'resolve',
              sessionId: selectedSessionId,
              causalId,
              nowMs: Date.now(),
            })
          }
          observeSandboxExecutionEvent(event)
          scheduleAuthoritativeRefresh(event.topic)
        } catch {
          setError(t('errors.websocketParse'))
        }
      }
      nextSocket.onclose = () => {
        if (disposed || socket !== nextSocket) return
        socket = undefined
        setWsStatus('disconnected')
        pendingStreamEvents = []
        if (streamTimer !== undefined) window.clearTimeout(streamTimer)
        streamTimer = undefined
        dispatchModelStream({ type: 'reset_session', sessionId: selectedSessionId })
        reconnectTimer = window.setTimeout(connect, 2500)
      }
      nextSocket.onerror = () => {
        if (disposed || socket !== nextSocket) return
        setWsStatus('disconnected')
        // The browser may report an error before (or without promptly)
        // dispatching close. Force this exact failed transport through the
        // close handler so the Session socket always reconnects.
        nextSocket.close()
      }
      })()
    }
    connect()
    return () => {
      disposed = true
      if (reconnectTimer !== undefined) window.clearTimeout(reconnectTimer)
      if (refreshTimer !== undefined) window.clearTimeout(refreshTimer)
      if (streamTimer !== undefined) window.clearTimeout(streamTimer)
      pendingAuthoritativeQueries.clear()
      pendingStreamEvents = []
      socket?.close()
    }
  }, [cognitionView, loadSession, markSandboxAwakeLocally, refreshExecutionTargetCatalog, route.contextId, selectedContextId, selectedSessionId, t, touchSandboxActivityLocally, view])

  useEffect(() => {
    const handleKey = (event: KeyboardEvent) => {
      if (event.ctrlKey && event.key.toLowerCase() === 't') {
        event.preventDefault()
        setView(current => current === 'scheduler' ? 'dialogue' : 'scheduler')
      } else if (event.ctrlKey && event.key.toLowerCase() === 'm') {
        event.preventDefault()
        setView(current => current === 'cognition' ? 'dialogue' : 'cognition')
      } else if (event.key === 'Escape') {
        if (immersiveMode) {
          event.preventDefault()
          setImmersiveMode(false)
          return
        }
        setView('dialogue')
        setContextMenuOpen(false)
        setSessionMenuOpen(false)
        setConversationSessionMenuOpen(false)
        setPrincipalMenuOpen(false)
        setThemeMenuOpen(false)
      }
    }
    window.addEventListener('keydown', handleKey)
    return () => window.removeEventListener('keydown', handleKey)
  }, [immersiveMode, setImmersiveMode, setView])

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      const target = event.target as Node
      if (contextMenuOpen && contextSelectorRef.current && !contextSelectorRef.current.contains(target)) {
        setContextMenuOpen(false)
      }
      if (sessionMenuOpen && sessionSelectorRef.current && !sessionSelectorRef.current.contains(target)) {
        setSessionMenuOpen(false)
      }
      if (conversationSessionMenuOpen
        && conversationSessionSelectorRef.current
        && !conversationSessionSelectorRef.current.contains(target)) {
        setConversationSessionMenuOpen(false)
      }
      if (principalMenuOpen
        && principalSelectorRef.current
        && !principalSelectorRef.current.contains(target)) {
        setPrincipalMenuOpen(false)
      }
      if (themeMenuOpen && themeSelectorRef.current && !themeSelectorRef.current.contains(target)) {
        setThemeMenuOpen(false)
      }
      if (contextTokenBudgetOpen
        && contextTokenBudgetRef.current
        && !contextTokenBudgetRef.current.contains(target)) {
        setContextTokenBudgetOpen(false)
      }
    }
    document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [
    contextMenuOpen,
    contextTokenBudgetOpen,
    conversationSessionMenuOpen,
    principalMenuOpen,
    sessionMenuOpen,
    themeMenuOpen,
  ])

  const positionContextTokenBudgetPopover = useCallback(() => {
    const anchor = contextTokenBudgetRef.current?.querySelector<HTMLButtonElement>('.context-budget-button')
    const popover = contextTokenBudgetPopoverRef.current
    if (!anchor || !popover) return

    const anchorBox = anchor.getBoundingClientRect()
    const measured = popover.getBoundingClientRect()
    const viewportPadding = 12
    const gap = 10
    const availableAbove = anchorBox.top - gap - viewportPadding
    const availableBelow = window.innerHeight - anchorBox.bottom - gap - viewportPadding
    const below = availableAbove < measured.height && availableBelow > availableAbove
    const top = below
      ? Math.min(window.innerHeight - measured.height - viewportPadding, anchorBox.bottom + gap)
      : Math.max(viewportPadding, anchorBox.top - measured.height - gap)
    const left = Math.min(
      Math.max(viewportPadding, anchorBox.right - measured.width),
      window.innerWidth - measured.width - viewportPadding,
    )
    popover.style.top = `${Math.max(viewportPadding, top)}px`
    popover.style.left = `${Math.max(viewportPadding, left)}px`
    popover.dataset.placement = below ? 'below' : 'above'
  }, [])

  useEffect(() => {
    const popover = contextTokenBudgetPopoverRef.current
    if (!popover) return
    if (!contextTokenBudgetOpen) {
      if (popover.matches(':popover-open')) popover.hidePopover()
      return
    }

    if (!popover.matches(':popover-open')) popover.showPopover()
    const frame = window.requestAnimationFrame(positionContextTokenBudgetPopover)
    window.addEventListener('resize', positionContextTokenBudgetPopover)
    window.addEventListener('scroll', positionContextTokenBudgetPopover, true)
    return () => {
      window.cancelAnimationFrame(frame)
      window.removeEventListener('resize', positionContextTokenBudgetPopover)
      window.removeEventListener('scroll', positionContextTokenBudgetPopover, true)
    }
  }, [contextTokenBudgetDraft, contextTokenBudgetOpen, contextTokenBudget, positionContextTokenBudgetPopover])

  const positionCognitiveCoordinationPopover = useCallback(() => {
    const anchor = cognitiveCoordinationNetworkRef.current?.querySelector<HTMLButtonElement>('.coordination-health-button')
    const popover = cognitiveCoordinationPopoverRef.current
    if (!anchor || !popover) return
    const anchorBox = anchor.getBoundingClientRect()
    const measured = popover.getBoundingClientRect()
    const viewportPadding = 12
    const gap = 10
    const roomBelow = window.innerHeight - anchorBox.bottom - viewportPadding
    const top = roomBelow >= measured.height + gap
      ? anchorBox.bottom + gap
      : Math.max(viewportPadding, anchorBox.top - measured.height - gap)
    const left = Math.min(
      Math.max(viewportPadding, anchorBox.right - measured.width),
      window.innerWidth - measured.width - viewportPadding,
    )
    popover.style.top = `${top}px`
    popover.style.left = `${Math.max(viewportPadding, left)}px`
  }, [])

  useEffect(() => {
    const popover = cognitiveCoordinationPopoverRef.current
    if (!popover) return
    if (!cognitiveCoordinationStatusOpen) {
      if (popover.matches(':popover-open')) popover.hidePopover()
      return
    }
    if (!popover.matches(':popover-open')) popover.showPopover()
    const frame = window.requestAnimationFrame(positionCognitiveCoordinationPopover)
    window.addEventListener('resize', positionCognitiveCoordinationPopover)
    window.addEventListener('scroll', positionCognitiveCoordinationPopover, true)
    return () => {
      window.cancelAnimationFrame(frame)
      window.removeEventListener('resize', positionCognitiveCoordinationPopover)
      window.removeEventListener('scroll', positionCognitiveCoordinationPopover, true)
    }
  }, [cognitiveCoordinationStatus, cognitiveCoordinationStatusOpen, positionCognitiveCoordinationPopover])

  const selectedContext = contexts.find(item => item.id === selectedContextId)
  const selectedAgent = agents.find(item => item.id === selectedAgentId)
  const selectedBudget = contextTokenBudget?.context_id === selectedContextId
    && contextTokenBudget.sessionId === selectedSessionId ? contextTokenBudget : null
  const recentInput = selectedBudget ? latestContextUsage([...initialUsages, ...liveUsages], {
    contextId: selectedContextId, sessionId: selectedSessionId, model: selectedBudget.model,
  }) : null
  const capacity = budgetCapacity(selectedBudget, recentInput?.inputTokens ?? null)
  const capacityLabel = capacity.totalTokens ? formatContextCapacity(capacity.totalTokens) : '—'
  const recentLabel = recentInput
    ? (recentInput.accuracy === 'exact' ? '' : '≈ ') + formatContextCapacity(recentInput.inputTokens)
    : '—'
  const parsedContextTokenBudgetDraft = contextTokenBudgetDraft.trim() === ''
    ? null
    : requestedInputTokens(contextTokenBudgetDraft, capacity.reservedTokens)
  const contextTokenBudgetDraftValid = parsedContextTokenBudgetDraft === null
    || (Number.isSafeInteger(parsedContextTokenBudgetDraft) && parsedContextTokenBudgetDraft > 0
      && parsedContextTokenBudgetDraft + capacity.reservedTokens <= (capacity.maxTotalTokens ?? 0))
  const contextTokenBudgetChanged = contextTokenBudgetDraftValid
    && parsedContextTokenBudgetDraft !== (selectedBudget?.requested_hard_token_limit ?? null)
  const contextTokenBudgetSliderMax = (capacity.maxTotalTokens ?? 0) / 1024
  const contextTokenBudgetSliderMin = Math.min(contextTokenBudgetSliderMax, Math.floor(capacity.reservedTokens / 1024) + 1)
  const contextTokenBudgetSliderValue = contextTokenBudgetDraft.trim() === ''
    ? contextTokenBudgetSliderMax : Number(contextTokenBudgetDraft)
  const contextTokenBudgetPresets = [64, 128, 256, 512, 1024]
    .filter(value => value >= contextTokenBudgetSliderMin && value <= contextTokenBudgetSliderMax)
  const visibleContexts = contexts
    .filter(item => item.agent_id === selectedAgentId && item.status === 'active')
    .sort((left, right) => left.title.localeCompare(right.title))
  const visibleContextCount = visibleContexts.length
  const agentContextIds = delegatedContextIds(
    delegations,
    visibleContexts.map(context => context.id),
  )
  const userVisibleContexts = visibleContexts.filter(context => !agentContextIds.has(context.id))
  const agentVisibleContexts = visibleContexts.filter(context => agentContextIds.has(context.id))
  const visibleSessions = sessions
    .filter(item => item.context_id === selectedContextId && item.status === 'active')
    .sort((left, right) => right.last_activity_at.localeCompare(left.last_activity_at))
  const executionNodeNamesById = useMemo(
    () => new Map(executionNodes.map(node => [node.id, node.name] as const)),
    [executionNodes],
  )
  const executionTargetLabels = useMemo(
    () => buildExecutionTargetLabelMap(executionTargets, {
      nodeNamesById: executionNodeNamesById,
      cloudSandboxNodeId: cloudSandbox?.nodeId,
    }),
    [cloudSandbox?.nodeId, executionNodeNamesById, executionTargets],
  )
  const sessionEvents = useMemo(
    () => eventsSessionId === selectedSessionId ? events : [],
    [events, eventsSessionId, selectedSessionId],
  )
  const pendingOptimisticMessages = reconcileOptimisticMessages(optimisticMessages, selectedSessionId, sessionEvents)
  if (pendingOptimisticMessages !== optimisticMessages) {
    // An authoritative Event is a permanent acknowledgement, not just a reason
    // to hide the placeholder while that Event is in the current history page.
    // Reconcile before rendering children; a late receipt cannot resurrect a
    // removed message because delivery callbacks only update existing entries.
    setOptimisticMessages(pendingOptimisticMessages)
  }
  const visibleOptimisticMessages = useMemo(
    () => pendingOptimisticMessages.filter(message => message.sessionId === selectedSessionId),
    [pendingOptimisticMessages, selectedSessionId],
  )

  const liveModelAttempts = visibleLiveModelAttempts(liveModelState, selectedSessionId)
  const schedulerThreads = useMemo(
    () => schedulerSnapshot?.threads ?? [],
    [schedulerSnapshot],
  )
  const queuedUserInputEventIds = useMemo(() => {
    const eventIds = new Set<string>()
    const collectPending = (signals: ThreadSignalRecord[]) => {
      for (const signal of signals) {
        if (['chat/user_message', 'chat/steering'].includes(signal.kind) && signal.status === 'pending') {
          eventIds.add(signal.event_id)
        }
      }
    }
    const collectActivation = (snapshot: SchedulerSnapshot['orphan_activations'][number]) => {
      if (snapshot.activation.status !== 'queued') return
      for (const signal of snapshot.signals) {
        if (['chat/user_message', 'chat/steering'].includes(signal.kind)) eventIds.add(signal.event_id)
      }
    }
    for (const snapshot of schedulerThreads) {
      collectPending(snapshot.pending_signals)
      for (const activation of snapshot.activations) collectActivation(activation)
    }
    for (const signal of schedulerSnapshot?.orphan_signals ?? []) {
      if (['chat/user_message', 'chat/steering'].includes(signal.kind) && signal.status !== 'acknowledged') {
        eventIds.add(signal.event_id)
      }
    }
    for (const activation of schedulerSnapshot?.orphan_activations ?? []) {
      collectActivation(activation)
    }
    return eventIds
  }, [schedulerSnapshot?.orphan_activations, schedulerSnapshot?.orphan_signals, schedulerThreads])
  const objectives = useMemo(
    () => schedulerSnapshot?.objectives.map(row => row.objective) ?? contextView?.objectives ?? [],
    [schedulerSnapshot?.objectives, contextView?.objectives],
  )
  const selectedObjectiveFilterId = requestedObjectiveFilterId
    && objectives.some(objective => objective.id === requestedObjectiveFilterId)
    ? requestedObjectiveFilterId
    : ''
  const durableThreadGroups = useMemo(
    () => schedulerSnapshot?.thread_groups ?? [],
    [schedulerSnapshot?.thread_groups],
  )
  const selectedThreadGroupFilterId = requestedThreadGroupFilterId
    && durableThreadGroups.some(snapshot => snapshot.group.id === requestedThreadGroupFilterId)
    ? requestedThreadGroupFilterId
    : ''
  const selectedThreadGroupMemberIds = useMemo(
    () => new Set(
      durableThreadGroups
        .find(snapshot => snapshot.group.id === selectedThreadGroupFilterId)
        ?.members.map(member => member.thread_id) ?? [],
    ),
    [durableThreadGroups, selectedThreadGroupFilterId],
  )
  const selectedSupervisorFilterId = requestedSupervisorFilterId
    && schedulerThreads.some(snapshot => snapshot.thread.supervision.supervisor_id === requestedSupervisorFilterId)
    ? requestedSupervisorFilterId
    : ''
  const objectiveLineage = useMemo<ObjectiveLineageIndex>(
    () => buildObjectiveLineageIndex(
      schedulerThreads.map(snapshot => ({
        id: snapshot.thread.id,
        root_turn_id: snapshot.thread.root_turn_id,
        activations: snapshot.activations.map(item => item.activation),
      })),
      sessionEvents,
    ),
    [schedulerThreads, sessionEvents],
  )
  const lineageForLiveAttempt = useCallback((attempt: LiveModelAttempt) => (
    objectiveLineage.forLiveRoute({
      activationId: attempt.activationId,
      threadId: attempt.threadId,
      rootTurnId: attempt.rootTurnId,
      objectiveId: attempt.objectiveId,
    })
  ), [objectiveLineage])
  const durableReasoningSummaries = useMemo(
    () => selectDurableReasoningSummaries(sessionEvents),
    [sessionEvents],
  )
  const reasoningContinuationSummaries = useMemo(
    () => selectReasoningContinuationSummaries(sessionEvents),
    [sessionEvents],
  )
  const conversationEvents = useMemo(
    // A public stream snapshot is durable even if the Activation later hands
    // off to tools or waits without publishing a chat/reply. A same-attempt
    // semantic text outcome replaces the snapshot, never an unrelated event.
    () => selectConversationEvents(sessionEvents.filter(event => eventKind(event) !== null)),
    [sessionEvents],
  )
  const messageWindowForSession = messageWindow.sessionId === selectedSessionId
    ? messageWindow
    : freshMessageWindow(selectedSessionId)
  const conversationEventsForObjective = useMemo(
    () => selectedObjectiveFilterId
      ? conversationEvents.filter(event => objectiveLineage.forEvent(event).objectiveIds.includes(selectedObjectiveFilterId))
      : conversationEvents,
    [conversationEvents, objectiveLineage, selectedObjectiveFilterId],
  )
  const dialogueEventsForObjective = useMemo(
    () => conversationEventsForObjective.filter(event => conversationEventLane(event.topic, event.payload) === 'dialogue'),
    [conversationEventsForObjective],
  )
  const executionEventsForObjective = useMemo(
    () => conversationEventsForObjective.filter(event => conversationEventLane(event.topic, event.payload) === 'execution_output'),
    [conversationEventsForObjective],
  )
  // Split lanes are independent presentation surfaces. Each receives a full
  // window so high-volume tool calls cannot evict dialogue (or vice versa).
  const mergedConversationTimeline = useMemo(
    () => mergeConversationTimeline(conversationEventsForObjective, visibleOptimisticMessages),
    [conversationEventsForObjective, visibleOptimisticMessages],
  )
  const dialogueConversationTimeline = useMemo(
    () => mergeConversationTimeline(dialogueEventsForObjective, visibleOptimisticMessages),
    [dialogueEventsForObjective, visibleOptimisticMessages],
  )
  const visibleMergedTimeline = useMemo(
    () => mergedConversationTimeline.slice(-messageWindowForSession.merged),
    [mergedConversationTimeline, messageWindowForSession.merged],
  )
  const visibleMergedEvents = useMemo(
    () => visibleMergedTimeline.flatMap(item => item.kind === 'event' ? [item.event] : []),
    [visibleMergedTimeline],
  )
  const visibleDialogueTimeline = useMemo(
    () => conversationLayout === 'split'
      ? dialogueConversationTimeline.slice(-messageWindowForSession.dialogue)
      : visibleMergedTimeline,
    [dialogueConversationTimeline, conversationLayout, messageWindowForSession.dialogue, visibleMergedTimeline],
  )
  const visibleDialogueEvents = useMemo(
    () => visibleDialogueTimeline.flatMap(item => item.kind === 'event' ? [item.event] : []),
    [visibleDialogueTimeline],
  )
  const visibleExecutionOutputEvents = useMemo(
    () => conversationLayout === 'split'
      ? newestConversationEventsForLane(conversationEventsForObjective, 'execution_output', messageWindowForSession.execution_output)
      : [],
    [conversationEventsForObjective, conversationLayout, messageWindowForSession.execution_output],
  )
  const visibleEventsForObjective = useMemo(
    () => conversationLayout === 'split'
      ? mergeSessionEvents(visibleDialogueEvents, visibleExecutionOutputEvents)
      : visibleMergedEvents,
    [conversationLayout, visibleDialogueEvents, visibleExecutionOutputEvents, visibleMergedEvents],
  )
  const hiddenEventCounts = useMemo<Record<ConversationWindowLane, number>>(() => ({
    merged: Math.max(0, mergedConversationTimeline.length - visibleMergedTimeline.length),
    dialogue: Math.max(0, dialogueConversationTimeline.length - messageWindowForSession.dialogue),
    execution_output: Math.max(0, executionEventsForObjective.length - visibleExecutionOutputEvents.length),
  }), [
    mergedConversationTimeline.length,
    dialogueConversationTimeline.length,
    messageWindowForSession.dialogue,
    executionEventsForObjective.length,
    visibleExecutionOutputEvents.length,
    visibleMergedTimeline.length,
  ])
  const dialogueHistoryLane: 'merged' | 'dialogue' = conversationLayout === 'split' ? 'dialogue' : 'merged'
  const dialogueHiddenEventCount = hiddenEventCounts[dialogueHistoryLane]
  const executionHiddenEventCount = hiddenEventCounts.execution_output

  useEffect(() => {
    const hit = pendingDialogueSearchHit
    if (!hit || hit.session_id !== selectedSessionId || eventsSessionId !== selectedSessionId) return

    const hitEvent = conversationEvents.find(event => event.id === hit.event_id)
    if (hitEvent) {
      const hitLane: ConversationWindowLane = conversationLayout === 'split'
        ? conversationEventLane(hitEvent.topic, hitEvent.payload) === 'execution_output'
          ? 'execution_output'
          : 'dialogue'
        : 'merged'
      const laneItems = hitLane === 'execution_output'
        ? executionEventsForObjective.map(event => ({ kind: 'event' as const, event }))
        : hitLane === 'dialogue'
          ? dialogueConversationTimeline
          : mergedConversationTimeline
      const eventIndex = laneItems.findIndex(item => item.kind === 'event' && item.event.id === hit.event_id)
      const requiredCount = eventIndex >= 0 ? laneItems.length - eventIndex : MESSAGE_PAGE_SIZE
      if (messageWindowForSession[hitLane] < requiredCount) {
        const revealFrame = window.requestAnimationFrame(() => {
          setMessageWindow(current => ({
            ...(current.sessionId === selectedSessionId ? current : freshMessageWindow(selectedSessionId)),
            [hitLane]: requiredCount,
          }))
        })
        return () => window.cancelAnimationFrame(revealFrame)
      }
      const firstFrame = window.requestAnimationFrame(() => {
        if (conversationLayout === 'split') {
          setConversationMobileLane(conversationEventLane(hitEvent.topic, hitEvent.payload) === 'execution_output'
            ? 'execution'
            : 'dialogue')
        }
        window.requestAnimationFrame(() => {
          const target = Array.from(document.querySelectorAll<HTMLElement>('[data-event-id]'))
            .find(node => node.dataset.eventId === hit.event_id)
          if (!target) return
          conversationPinnedToEnd.current = false
          target.scrollIntoView({ behavior: 'smooth', block: 'center' })
          setPendingDialogueSearchHit(null)
        })
      })
      return () => window.cancelAnimationFrame(firstFrame)
    }

    if (hit.sequence === undefined || locatingDialogueSearchEvent.current === hit.event_id) return
    locatingDialogueSearchEvent.current = hit.event_id
    let cancelled = false
    void DASHBOARD_API.get<SessionEventsPage>(scopedSessionReadPath(
      `/api/sessions/${encodeURIComponent(selectedSessionId)}/events?conversation_only=true&before_sequence=${hit.sequence + 1}&limit=100`,
      principalScopeRef.current?.principal.id,
    )).then(page => {
      if (cancelled || selectedScopeRef.current.sessionId !== selectedSessionId) return
      if (!page.events.some(event => event.id === hit.event_id)) {
        setPendingDialogueSearchHit(null)
        setError(t('conversation.search.messageUnavailable'))
        return
      }
      setEvents(previous => mergeSessionEvents(previous, page.events))
      setEventsSessionId(selectedSessionId)
      setError('')
    }).catch(reason => {
      if (!cancelled) {
        setPendingDialogueSearchHit(null)
        setError(reason instanceof Error ? reason.message : String(reason))
      }
    }).finally(() => {
      if (locatingDialogueSearchEvent.current === hit.event_id) locatingDialogueSearchEvent.current = ''
    })
    return () => { cancelled = true }
  }, [
    conversationEvents,
    conversationEventsForObjective,
    conversationLayout,
    dialogueEventsForObjective,
    dialogueConversationTimeline,
    eventsSessionId,
    executionEventsForObjective,
    messageWindowForSession,
    mergedConversationTimeline,
    pendingDialogueSearchHit,
    selectedSessionId,
    t,
  ])

  const visibleReasoningSummaries = useMemo(() => {
    const byEventId = new Map<string, string>()
    for (const event of visibleEventsForObjective) {
      const kind = eventKind(event)
      if (kind !== 'agent' && kind !== 'background' && kind !== 'reasoning') continue
      const summary = findReasoningSummaryChainForPayload(
        durableReasoningSummaries,
        reasoningContinuationSummaries,
        event.payload,
      ).map(item => item.text).join('')
      if (summary) byEventId.set(event.id, summary)
    }
    return byEventId
  }, [durableReasoningSummaries, reasoningContinuationSummaries, visibleEventsForObjective])
  const streamingAttempts = useMemo(
    () => Object.values(liveModelAttempts)
      .sort((left, right) => left.startedAt.localeCompare(right.startedAt)),
    [liveModelAttempts],
  )
  const visibleStreamingAttempts = useMemo(
    () => selectedObjectiveFilterId
      ? streamingAttempts.filter(attempt => lineageForLiveAttempt(attempt).objectiveIds.includes(selectedObjectiveFilterId))
      : streamingAttempts,
    [lineageForLiveAttempt, selectedObjectiveFilterId, streamingAttempts],
  )
  const conversationStreamingAttempts = useMemo(
    // Dialogue and Delivery evaluations terminate in a user-visible reply.
    // Execution evaluations, including Objective-supervised work, render in
    // the execution lane so control-plane ownership never invents a new kind.
    () => visibleStreamingAttempts.filter(attempt => ['dialogue_turn', 'delivery'].includes(attempt.threadKind)),
    [visibleStreamingAttempts],
  )
  const dialogueStreamingAttempts = useMemo(
    () => conversationLayout === 'split'
      ? conversationStreamingAttempts.filter(attempt => attempt.threadKind === 'dialogue_turn')
      : conversationStreamingAttempts,
    [conversationLayout, conversationStreamingAttempts],
  )
  const executionOutputStreamingAttempts = useMemo(
    () => conversationLayout === 'split'
      ? visibleStreamingAttempts.filter(attempt => attempt.threadKind !== 'dialogue_turn')
      : [],
    [conversationLayout, visibleStreamingAttempts],
  )
  const turnSettlement = useMemo(
    () => findTurnSettlement(sessionEvents, pendingTurn?.rootTurnId ?? null),
    [pendingTurn?.rootTurnId, sessionEvents],
  )
  const turnPending = pendingTurn !== null && turnSettlement === undefined

  useEffect(() => {
    const settledRoot = pendingTurn?.rootTurnId
    if (!settledRoot || !turnSettlement) return
    const timer = window.setTimeout(() => {
      setPendingTurn(current => current?.rootTurnId === settledRoot ? null : current)
    }, 0)
    return () => window.clearTimeout(timer)
  }, [pendingTurn?.rootTurnId, turnSettlement])

  const toolTimeline = useMemo(() => {
    return buildToolTimeline(sessionEvents)
  }, [sessionEvents])

  useEffect(() => {
    const knownTargetIds = new Set(executionTargets.map(target => target.id))
    const missingTargetIds = [...new Set(
      toolTimeline.flatMap(call => toolCallTargetIds(call))
        .filter(targetId => !knownTargetIds.has(targetId)),
    )].sort()
    if (missingTargetIds.length === 0) {
      executionTargetCatalogRequestRef.current = ''
      return
    }

    const requestKey = `${principalScope?.principal.id ?? ''}:${missingTargetIds.join(',')}`
    if (executionTargetCatalogRequestRef.current === requestKey) return
    executionTargetCatalogRequestRef.current = requestKey
    void refreshExecutionTargetCatalog({ minAgeMs: 5_000 })
  }, [executionTargets, principalScope?.principal.id, refreshExecutionTargetCatalog, toolTimeline])

  const toolTimelineById = useMemo(
    () => new Map(toolTimeline.map(call => [call.id, call])),
    [toolTimeline],
  )
  const activeContextPressure = selectActiveContextPressure(
    view,
    contextView?.pressure,
    contextOverview?.pressure,
  )
  const activeObjectives = objectives.filter(item => !objectiveIsTerminal(item.status))
  const acceptedQuestionObjectiveIds = new Set(schedulerSnapshot?.objectives.filter(value =>
    questionAnswerAccepted(value.objective.id, value.objective.generation, value.dependencies)).map(value => value.objective.id) ?? [])
  const runningObjectives = activeObjectives.filter(item => item.status === 'active')
  const blockedObjectives = activeObjectives.filter(item => item.status === 'blocked')
  const waitingUserObjectives = runningObjectives.filter(item => item.wait_condition?.kind === 'user_input' && !acceptedQuestionObjectiveIds.has(item.id))
  const waitingQuestionThreads = schedulerThreads.filter(snapshot => currentQuestion(snapshot)
    && !waitingUserObjectives.some(objective => objective.wait_condition?.request_id === snapshot.user_input_request?.request_id))
  const acknowledgedAttentionKeys = useMemo(
    () => new Set(
      attentionAcknowledgements
        .filter(item => item.context_id === selectedContextId)
        .map(item => item.key),
    ),
    [attentionAcknowledgements, selectedContextId],
  )
  const dialogueActivityObjectives = activeObjectives
    .filter(objective => !dialogueCurrentSessionOnly
      || objective.coordinator_session_id === selectedSessionId
      || objective.delivery_session_id === selectedSessionId)
    .sort((left, right) => {
    const leftCurrent = left.coordinator_session_id === selectedSessionId || left.delivery_session_id === selectedSessionId
    const rightCurrent = right.coordinator_session_id === selectedSessionId || right.delivery_session_id === selectedSessionId
    if (leftCurrent !== rightCurrent) return leftCurrent ? -1 : 1
    return right.updated_at.localeCompare(left.updated_at)
  })
  const { dialogueActivityThreads, dialogueActivityHistoryThreads } = useMemo(() => {
    const phaseRank: Record<SchedulerThreadSnapshot['phase'], number> = { running: 0, runnable: 1, waiting: 2, idle: 3 }
    const executionBearingThreads = schedulerThreads.filter(snapshot => {
      if (!threadCarriesExecution(snapshot)) return false
      if (dialogueCurrentSessionOnly && snapshot.thread.session_id !== selectedSessionId) return false
      return !selectedObjectiveFilterId
        || (objectiveLineage.objectiveIdsByThread.get(snapshot.thread.id) ?? []).includes(selectedObjectiveFilterId)
    })
    // Unfinished idle work still needs an inspect/cancel surface. Its phase
    // remains idle; physical running counts continue to use scheduler phase.
    const active = executionBearingThreads.filter(threadNeedsControlVisibility)
    const activeIds = new Set(active.map(snapshot => snapshot.thread.id))
    const history = executionBearingThreads
      .filter(snapshot => !activeIds.has(snapshot.thread.id))
      .sort((left, right) => right.thread.updated_at.localeCompare(left.thread.updated_at))
      .slice(0, DIALOGUE_ACTIVITY_HISTORY_LIMIT)
    const sortThreads = (items: SchedulerThreadSnapshot[]) => items.sort((left, right) => {
        const leftCurrent = left.thread.session_id === selectedSessionId
        const rightCurrent = right.thread.session_id === selectedSessionId
        if (leftCurrent !== rightCurrent) return leftCurrent ? -1 : 1
        if (phaseRank[left.phase] !== phaseRank[right.phase]) return phaseRank[left.phase] - phaseRank[right.phase]
        return right.thread.updated_at.localeCompare(left.thread.updated_at)
      })
    return {
      dialogueActivityThreads: sortThreads(active),
      dialogueActivityHistoryThreads: sortThreads(history),
    }
  }, [dialogueCurrentSessionOnly, objectiveLineage, schedulerThreads, selectedObjectiveFilterId, selectedSessionId])
  const showDialogueActivity = Boolean(selectedContextId && selectedSessionId)
  // A completed Objective/Thread can disappear from the live activity
  // projection while its durable messages remain on screen. Keep those causal
  // ids in the palette candidate set so historical results do not lose their
  // colour as soon as execution settles.
  const visibleTintLineages = visibleEventsForObjective.map(event => objectiveLineage.forEvent(event))
  const streamingTintLineages = visibleStreamingAttempts.map(lineageForLiveAttempt)
  const liveTintIds = [...new Set(tintDimension === 'thread'
    ? [
        ...dialogueActivityThreads.map(snapshot => snapshot.thread.id),
        ...streamingTintLineages.flatMap(lineage => lineage.threadIds),
      ]
    : [
        ...dialogueActivityObjectives.map(objective => objective.id),
        ...streamingTintLineages.flatMap(lineage => lineage.objectiveIds),
      ])]
  const tintCandidateIds = [...new Set(tintDimension === 'thread'
    ? [
        ...liveTintIds,
        ...visibleTintLineages.flatMap(lineage => lineage.threadIds),
      ]
    : [
        ...liveTintIds,
        ...visibleTintLineages.flatMap(lineage => lineage.objectiveIds),
      ])]
  // Slot history has to survive re-renders for a colour to stay put, and the
  // key makes that history explicit rather than hiding it in a ref that is
  // read while rendering.
  const tintCandidateKey = JSON.stringify([tintCandidateIds, liveTintIds])
  const tintScopeKey = [selectedContextId, selectedSessionId, tintDimension].join('\u0000')
  const [tintSlotState, setTintSlotState] = useState<{
    key: string
    scopeKey: string
    slots: ReadonlyMap<string, number>
    recentlyReleasedSlots: readonly number[]
    liveIds: readonly string[]
  }>(() => ({ key: '', scopeKey: '', slots: new Map(), recentlyReleasedSlots: [], liveIds: [] }))
  const tintSlotAllocation = tintSlotState.key === tintCandidateKey
      && tintSlotState.scopeKey === tintScopeKey
    ? tintSlotState
    : {
        key: tintCandidateKey,
        scopeKey: tintScopeKey,
        ...reconcileTintSlots(
          tintCandidateIds,
          tintSlotState.scopeKey === tintScopeKey ? tintSlotState.slots : new Map(),
          tintSlotState.scopeKey === tintScopeKey ? tintSlotState.recentlyReleasedSlots : [],
          liveTintIds,
          tintSlotState.scopeKey === tintScopeKey ? tintSlotState.liveIds : [],
        ),
      }
  const tintSlots = tintSlotAllocation.slots
  if (tintSlotState.key !== tintCandidateKey || tintSlotState.scopeKey !== tintScopeKey) {
    setTintSlotState(tintSlotAllocation)
  }
  const tintStyleFor: TintStyleResolver = id => {
    if (!objectiveTintEnabled || !id) return undefined
    const tone = toneForSlot(tintSlots.get(id))
    return tone ? ({ '--objective-color': tone.color } as CSSProperties) : undefined
  }
  const tintStyleForLineage = (lineage: CausalLineage) =>
    tintStyleFor(tintIdForLineage(lineage, tintDimension))
  const handleObjectiveTintChange = (enabled: boolean) => {
    // The automatic pick runs only as tinting is switched on. Re-deciding
    // while the operator reads would remap every colour underneath them.
    if (enabled && !tintDimensionChosen) {
      setTintDimension(autoTintDimension(
        dialogueActivityObjectives.length,
        dialogueActivityThreads.length,
      ))
    }
    setObjectiveTintEnabled(enabled)
  }
  const handleTintDimensionChange = (dimension: TintDimension) => {
    setTintDimension(dimension)
    setTintDimensionChosen(true)
  }
  const handleDialogueCurrentSessionOnlyChange = (enabled: boolean) => {
    if (enabled && selectedObjectiveFilterId) {
      const selectedObjective = objectives.find(objective => objective.id === selectedObjectiveFilterId)
      const belongsToCurrentSession = selectedObjective
        && (selectedObjective.coordinator_session_id === selectedSessionId
          || selectedObjective.delivery_session_id === selectedSessionId)
      if (!belongsToCurrentSession) setSelectedObjectiveFilterId('')
    }
    setDialogueCurrentSessionOnly(enabled)
  }
  const visibleSchedulerThreads = useMemo(() => {
    const filtered = schedulerThreads.filter(snapshot => (
      (!selectedObjectiveFilterId
        || (objectiveLineage.objectiveIdsByThread.get(snapshot.thread.id) ?? []).includes(selectedObjectiveFilterId))
      && (!selectedThreadGroupFilterId || selectedThreadGroupMemberIds.has(snapshot.thread.id))
      && (!selectedSupervisorFilterId || snapshot.thread.supervision.supervisor_id === selectedSupervisorFilterId)
    ))
    const active = filtered.filter(threadNeedsControlVisibility)
    const activeIds = new Set(active.map(snapshot => snapshot.thread.id))
    const recentHistory = filtered
      .filter(snapshot => !activeIds.has(snapshot.thread.id))
      .sort((left, right) => right.thread.updated_at.localeCompare(left.thread.updated_at))
      .slice(0, schedulerHistoryDisplayLimit)
    return [...active, ...recentHistory]
  }, [objectiveLineage, schedulerThreads, selectedObjectiveFilterId, selectedSupervisorFilterId, selectedThreadGroupFilterId, selectedThreadGroupMemberIds, schedulerHistoryDisplayLimit])
  const schedulerFilteredThreadCount = schedulerThreads.filter(snapshot => (
    (!selectedObjectiveFilterId
      || (objectiveLineage.objectiveIdsByThread.get(snapshot.thread.id) ?? []).includes(selectedObjectiveFilterId))
    && (!selectedThreadGroupFilterId || selectedThreadGroupMemberIds.has(snapshot.thread.id))
    && (!selectedSupervisorFilterId || snapshot.thread.supervision.supervisor_id === selectedSupervisorFilterId)
  )).length
  const hiddenSchedulerThreadCount = schedulerFilteredThreadCount - visibleSchedulerThreads.length
  const schedulerHistoryPageFull = view === 'scheduler' && !!(
    schedulerSnapshot?.detail_bounds.next_thread_cursor || schedulerSnapshot?.detail_bounds.next_objective_cursor || schedulerSnapshot?.detail_bounds.next_schedule_cursor || schedulerSnapshot?.detail_bounds.next_objective_history_cursor || schedulerSnapshot?.detail_bounds.next_history_cursor || (delegationPage.contextId===selectedContextId && delegationPage.cursor))
  const loadMoreSchedulerHistory = async () => {
    const current=schedulerCurrentPageRef.current, history=schedulerHistoryCacheRef.current
    const currentBounds=current?.snapshot.detail_bounds, historyBounds=history?.snapshot.detail_bounds
    const demand = currentBounds?.next_thread_cursor ? {collection:'threads' as const,field:'thread_cursor',cursor:currentBounds.next_thread_cursor,history:false}
      : currentBounds?.next_objective_cursor ? {collection:'objectives' as const,field:'objective_cursor',cursor:currentBounds.next_objective_cursor,history:false}
      : currentBounds?.next_schedule_cursor ? {collection:'schedules' as const,field:'schedule_cursor',cursor:currentBounds.next_schedule_cursor,history:false}
      : historyBounds?.next_objective_cursor ? {collection:'objectives' as const,field:'objective_cursor',cursor:historyBounds.next_objective_cursor,history:true}
      : historyBounds?.next_history_cursor ? {collection:'threads' as const,field:'history_cursor',cursor:historyBounds.next_history_cursor,history:true}:null
    const delegationCursor=delegationPage.contextId===selectedContextId?delegationPage.cursor:null
    if ((!demand && !delegationCursor) || !current || schedulerHistoryBusy) return
    const scope={...selectedScopeRef.current},principalId=principalScopeRef.current?.principal.id ?? '', version=workControlVersion.current
    const isCurrent=()=>scope.contextId===selectedScopeRef.current.contextId && scope.sessionId===selectedScopeRef.current.sessionId && principalId===(principalScopeRef.current?.principal.id??'') && version===workControlVersion.current && schedulerCurrentPageRef.current===current && schedulerHistoryCacheRef.current===history
    setSchedulerHistoryBusy(true)
    try {
      if(!demand && delegationCursor) {
        const page=await DASHBOARD_API.get<{delegations:DelegationRecord[];has_more:boolean;next_cursor:string|null}>(`/api/admin/delegations?${new URLSearchParams({context_id:scope.contextId,include_terminal:'true',limit:'50',cursor:delegationCursor})}`)
        if(!isCurrent()) return
        if(page.has_more && (!page.next_cursor || page.next_cursor===delegationCursor)) throw new Error('Delegation continuation did not advance')
        setDelegations(previous=>[...new Map([...previous,...page.delegations].map(row=>[row.id,row])).values()])
        setDelegationPage({contextId:scope.contextId,cursor:page.has_more?page.next_cursor:null})
        return
      }
      if(!demand) return
      const page=await DASHBOARD_API.get<SchedulerSnapshot>(`/api/admin/contexts/${encodeURIComponent(scope.contextId)}/scheduler?${new URLSearchParams({include_terminal:String(demand.history),...(demand.history?{history_only:'true'}:{}),collection:demand.collection,limit:String(SCHEDULER_HISTORY_PAGE_SIZE),[demand.field]:demand.cursor,include_job_details:'false'})}`)
      if (!isCurrent()) return
      const nextField=demand.field==='history_cursor'?'next_history_cursor':`next_${demand.field}` as 'next_thread_cursor'|'next_objective_cursor'|'next_schedule_cursor'
      if (page.detail_bounds[nextField]===demand.cursor) throw new Error('Scheduler continuation did not advance')
      if (demand.history && history) schedulerHistoryCacheRef.current={...history,snapshot:appendSchedulerCollectionPage(history.snapshot,page,demand.collection,true),pages:history.pages+1}
      else schedulerCurrentPageRef.current={...current,snapshot:appendSchedulerCollectionPage(current.snapshot,page,demand.collection)}
      setSchedulerHistoryDisplayLimit(count=>count+SCHEDULER_HISTORY_PAGE_SIZE)
      setSchedulerSnapshot(mergeSchedulerCurrentAndHistory(schedulerCurrentPageRef.current!.snapshot,schedulerHistoryCacheRef.current?.snapshot))
    } catch(reason) {if(isCurrent())setError(reason instanceof Error?reason.message:String(reason))}
    finally {setSchedulerHistoryBusy(false)}
  }

  const schedulerThreadGroups = useMemo(() => {
    const groups: Record<'attention' | 'running' | 'runnable' | 'waiting' | 'recent', SchedulerThreadSnapshot[]> = {
      attention: [],
      running: [],
      runnable: [],
      waiting: [],
      recent: [],
    }
    const pendingApprovalThreadIds = new Set(
      pendingHumanApprovalEntries(schedulerSnapshot).map(entry => entry.threadId),
    )
    for (const snapshot of visibleSchedulerThreads) {
      const jobs = snapshot.activations.flatMap(activation => activation.jobs)
      const needsAttention = pendingApprovalThreadIds.has(snapshot.thread.id) || jobs.some(job => (
        job.approval?.status === 'pending_human' || (
          job.job.status === 'lost'
          && !acknowledgedAttentionKeys.has(attentionJobKey('execution_job', job))
        )
      )) || (
        snapshot.thread.lifecycle === 'completed'
        && !['none', 'delivered'].includes(snapshot.thread.delivery_status)
        && !acknowledgedAttentionKeys.has(attentionDeliveryKey(snapshot))
      )
      if (needsAttention) groups.attention.push(snapshot)
      else if (snapshot.phase === 'running') groups.running.push(snapshot)
      else if (snapshot.phase === 'runnable') groups.runnable.push(snapshot)
      else if (snapshot.thread.control_state === 'paused' || snapshot.phase === 'waiting') groups.waiting.push(snapshot)
      else groups.recent.push(snapshot)
    }
    return (Object.entries(groups) as Array<[keyof typeof groups, SchedulerThreadSnapshot[]]>)
      .filter(([, snapshots]) => snapshots.length > 0)
  }, [acknowledgedAttentionKeys, visibleSchedulerThreads])
  const derivedThreadsByRootTurn = useMemo(() => {
    const byRootTurn = new Map<string, SchedulerThreadSnapshot[]>()
    for (const snapshot of schedulerThreads) {
      if (snapshot.thread.kind === 'dialogue_turn') continue
      const existing = byRootTurn.get(snapshot.thread.root_turn_id) ?? []
      existing.push(snapshot)
      byRootTurn.set(snapshot.thread.root_turn_id, existing)
    }
    for (const snapshots of byRootTurn.values()) {
      snapshots.sort((left, right) => left.thread.created_at.localeCompare(right.thread.created_at))
    }
    return byRootTurn
  }, [schedulerThreads])
  const threadDetailLiveAttempts = useMemo(() => {
    if (!threadDetail) return []
    const activationIds = new Set(
      threadDetail.snapshot.activations.map(snapshot => snapshot.activation.id),
    )
    return streamingAttempts.filter(attempt => activationIds.has(attempt.activationId))
  }, [streamingAttempts, threadDetail])
  const schedules = schedulerScheduleInventory(schedulerSnapshot)
  const actionableJobRows = actionableSchedulerJobs(schedulerSnapshot)
  const pendingApprovalEntries = pendingHumanApprovalEntries(schedulerSnapshot)
  const pendingApprovals = pendingHumanApprovals(schedulerSnapshot)
  const pendingApprovalScopes = new Map(
    pendingApprovalEntries.map(entry => [entry.approval.id, entry] as const),
  )
  const approvalAnomalies = schedulerApprovalAnomalies(schedulerSnapshot)
    .filter(snapshot => !acknowledgedAttentionKeys.has(attentionJobKey('approval_anomaly', snapshot)))
  const failedSchedulerJobs = schedulerAttentionJobs(schedulerSnapshot)
    .filter(snapshot => !acknowledgedAttentionKeys.has(attentionJobKey('execution_job', snapshot)))
  const failedDeliveries = schedulerThreads.filter(item => {
    if (item.thread.delivery_status === 'none' || item.thread.delivery_status === 'delivered') return false
    const failedActivation = item.activations.some(activation => activation.activation.status === 'failed')
    const unresolved = item.thread.lifecycle === 'completed'
      || (item.thread.lifecycle === 'open' && item.phase === 'idle' && failedActivation)
    return unresolved && !acknowledgedAttentionKeys.has(attentionDeliveryKey(item))
  })
  const attentionCount = pendingApprovals.length
    + approvalAnomalies.length
    + failedSchedulerJobs.length
    + failedDeliveries.length
    + waitingUserObjectives.length
    + waitingQuestionThreads.length
  // The header action is Runtime-wide. Its badge must use the same bounded,
  // authoritative projection as the global Overview instead of recomputing
  // the currently selected Context's Scheduler attention.
  const globalAttentionCount = runtimeOverview?.summary.attention_required ?? attentionCount
  const contextDelegations = delegations.filter(item => item.parent_context_id === selectedContextId)
  const liveDelegations = contextDelegations.filter(item => !terminalTaskStatuses.has(item.status))
  const runningDelegations = liveDelegations.filter(item => item.status === 'queued' || item.status === 'running')
  const dialogueActivityDelegations = liveDelegations
    .filter(item => !dialogueCurrentSessionOnly
      || item.parent_session_id === selectedSessionId
      || item.child_session_id === selectedSessionId)
    .sort((left, right) => {
    const leftCurrent = left.parent_session_id === selectedSessionId
    const rightCurrent = right.parent_session_id === selectedSessionId
    if (leftCurrent !== rightCurrent) return leftCurrent ? -1 : 1
    return right.updated_at.localeCompare(left.updated_at)
  })
  const activeWorkCount = schedulerSnapshot
    ? schedulerSnapshot.summary.running_activations + schedulerSnapshot.summary.queued_activations
    : 0
  const schedulerDetailBounds = schedulerSnapshot?.detail_bounds
  const hasTruncatedSchedulerDetails = schedulerDetailsTruncated(schedulerDetailBounds)
  const waitingCount = schedulerSnapshot
    ? schedulerThreads.filter(item => item.phase === 'waiting').length
    : runningObjectives.filter(item => Boolean(item.wait_condition)).length
  const composerThreads = schedulerThreads.filter(item => item.thread.session_id === selectedSessionId)
  const activeDialogueThreads = composerThreads
    .filter(item => item.thread.kind === 'dialogue_turn' && item.thread.lifecycle === 'open' && item.phase !== 'idle')
    .sort((left, right) => right.thread.updated_at.localeCompare(left.thread.updated_at))
  const activeDialogueThreadById = new Map(activeDialogueThreads.map(item => [item.thread.id, item.thread]))
  const pendingDialogueThread = pendingTurn?.rootTurnId
    ? activeDialogueThreads.find(item => item.thread.root_turn_id === pendingTurn.rootTurnId)?.thread
    : activeDialogueThreads[0]?.thread
  const composerActivations = composerThreads
    .filter(item => item.phase !== 'idle' && item.thread.lifecycle === 'open')
    .flatMap(item => item.activations)
    .map(item => item.activation)
    .filter(activation => activation.status === 'queued' || activation.status === 'running')
  const composerJobs = actionableJobRows.filter(item => item.job.session_id === selectedSessionId)
  const composerPendingApprovalEntries = pendingApprovalEntries
    .filter(entry => entry.sessionId === selectedSessionId)
  const composerPendingApprovals = composerPendingApprovalEntries
    .map(entry => entry.approval)
  const composerDialogueCount = composerThreads.reduce((count, item) => {
    if (item.phase === 'idle' || item.thread.lifecycle !== 'open' || item.thread.kind !== 'dialogue_turn') return count
    return count + item.activations.filter(activation => (
      activation.activation.status === 'queued' || activation.activation.status === 'running'
    )).length
  }, 0)
  const composerExecutionCount = Math.max(
    composerJobs.filter(item => (
      item.job.status === 'queued'
      || item.job.status === 'waiting_approval'
      || item.job.status === 'running'
    )).length,
    composerPendingApprovalEntries.length,
  )
  const composerWaitingCount = composerThreads.filter(item => item.phase === 'waiting').length
  const composerObjectives = activeObjectives.filter(objective => (
    objective.coordinator_session_id === selectedSessionId
    || objective.delivery_session_id === selectedSessionId
  ))
  const composerRunningObjectives = composerObjectives.filter(item => item.status === 'active')
  const composerBlockedObjectives = composerObjectives.filter(item => item.status === 'blocked')
  const composerPausedObjectives = composerObjectives.filter(item => item.status === 'paused')
  const composerWaitingUserObjectives = composerRunningObjectives
    .filter(item => item.wait_condition?.kind === 'user_input' && !acceptedQuestionObjectiveIds.has(item.id))
  const composerSchedules = composerThreads
    .flatMap(item => item.schedules)
    .filter(schedule => schedule.status === 'queued' || schedule.status === 'paused')
  const activePrincipalId = principalScope?.principal.id ?? status?.principal_id
  const observingForeignPrincipal = Boolean(principalScope)
  const selectedFrameLineage = frameLineage?.root_frame_id === effectiveSelectedFrameId ? frameLineage : null
  const retiring = contextView?.state.retiring ?? {}
  const selectedFrame = visibleFrames.find(frame => frame.id === effectiveSelectedFrameId)
  const activeFrameCount = contextOverview?.active_frames
    ?? (contextView?.state.frames ?? []).filter(frame => !retired.has(frame.id)).length
  const retiringFrameCount = Object.keys(retiring).length
  const selectedRetirement = selectedFrame ? retiring[selectedFrame.id] : undefined

  const hasExactContextInspect = latestContextInspect !== null
    && latestContextInspect.payload.session_id === selectedSessionId
    && typeof latestContextInspect.payload.text === 'string'
  const contextInspectPayload = hasExactContextInspect ? latestContextInspect.payload : null
  const contextInspectContent = (() => {
    switch (contextInspectTab) {
      case 'encoding':
        return typeof contextInspectPayload?.text === 'string'
          ? contextInspectPayload.text
          : contextEncoding?.session_id === selectedSessionId
            ? contextEncoding.encoding
            : contextView?.sexpr ?? ''
      case 'attribution':
        return JSON.stringify(contextInspectPayload?.attribution ?? contextView?.attribution ?? {}, null, 2)
      case 'messages':
        return contextInspectPayload?.messages === undefined
          ? t('mindView.contextInspect.notRetained')
          : JSON.stringify(contextInspectPayload.messages, null, 2)
      case 'tools':
        return contextInspectPayload?.tools === undefined
          ? t('mindView.contextInspect.notRetained')
          : JSON.stringify(contextInspectPayload.tools, null, 2)
      case 'mind':
        return JSON.stringify(contextInspectPayload?.mind ?? contextView?.state ?? {}, null, 2)
      case 'inbox':
        return JSON.stringify(contextInspectPayload?.inbox ?? contextView?.observations ?? [], null, 2)
      case 'metadata':
        return JSON.stringify(
          contextInspectPayload
            ? contextInspectMetadata(contextInspectPayload)
            : {
                context_id: contextView?.context_id,
                session_id: contextView?.active_session_id,
                pressure: contextView?.pressure,
                source: 'current-context-encoding',
              },
          null,
          2,
        )
    }
  })()

  useEffect(() => {
    // Restore composer focus once a send finishes so desktop users can keep typing
    // without popping the soft keyboard back open on touch devices.
    if (wasSending.current && !sending && shouldAutoFocusTextInput()) composerInputRef.current?.focus({ preventScroll: true })
    wasSending.current = sending
  }, [sending])

  useEffect(() => {
    loadingOlder.current = false
    pendingScrollRestore.current = null
  }, [selectedSessionId])

  useEffect(() => {
    // Older messages were prepended; keep the viewport anchored to the same
    // message by shifting scrollTop down by the added height.
    const pending = pendingScrollRestore.current
    if (pending === null) return
    const container = pending.lane === 'execution_output'
      ? executionOutputLaneRef.current
      : pending.lane === 'dialogue'
        ? conversationLaneRef.current
        : viewFrameRef.current
    pendingScrollRestore.current = null
    if (container) container.scrollTop += container.scrollHeight - pending.previousHeight
    loadingOlder.current = false
    setLoadingOlderEvents(false)
  }, [
    conversationLayout,
    messageWindow.dialogue,
    messageWindow.execution_output,
    messageWindow.merged,
  ])

  useEffect(() => {
    if (view !== 'dialogue') {
      conversationPinnedToEnd.current = true
      return
    }
    if (!conversationPinnedToEnd.current) return
    const timer = window.setTimeout(() => {
      const container = conversationLayout === 'split' ? conversationLaneRef.current : viewFrameRef.current
      if (container) {
        lastProgrammaticScroll.current = Date.now()
        container.scrollTop = container.scrollHeight
      } else {
        conversationEnd.current?.scrollIntoView({ block: 'end' })
      }
    }, 0)
    return () => window.clearTimeout(timer)
  }, [conversationEvents.length, conversationLayout, conversationStreamingAttempts, turnPending, view])

  useEffect(() => {
    if (view !== 'dialogue') return
    const container = conversationLayout === 'split' ? conversationLaneRef.current : viewFrameRef.current
    if (!container) return
    const handleWheel = (event: WheelEvent) => {
      if (event.deltaY < 0) {
        conversationPinnedToEnd.current = false
      } else if (event.deltaY > 0) {
        const distance = container.scrollHeight - container.scrollTop - container.clientHeight
        if (distance < 48) conversationPinnedToEnd.current = true
      }
    }
    container.addEventListener('wheel', handleWheel, { passive: true })
    return () => container.removeEventListener('wheel', handleWheel)
  }, [conversationLayout, view])

  useEffect(() => {
    if (view !== 'dialogue' || conversationLayout !== 'split' || !executionOutputPinnedToEnd.current) return
    const timer = window.setTimeout(() => {
      const container = executionOutputLaneRef.current
      if (container) {
        lastExecutionProgrammaticScroll.current = Date.now()
        container.scrollTop = container.scrollHeight
      }
      else executionOutputEnd.current?.scrollIntoView({ block: 'end' })
    }, 0)
    return () => window.clearTimeout(timer)
  }, [conversationLayout, executionOutputStreamingAttempts, visibleExecutionOutputEvents.length, view])

  useEffect(() => {
    if (view !== 'dialogue') return

    // A newly selected Session or layout is a fresh presentation surface. Start
    // both tracks at their newest content; subsequent user scrolling can unpin
    // either lane independently.
    conversationPinnedToEnd.current = true
    executionOutputPinnedToEnd.current = true
    const frame = window.requestAnimationFrame(() => {
      setShowJumpToLatestConversation(false)
      setShowJumpToLatestExecution(false)
      const conversationContainer = conversationLayout === 'split'
        ? conversationLaneRef.current
        : viewFrameRef.current
      if (conversationContainer) {
        lastProgrammaticScroll.current = Date.now()
        conversationContainer.scrollTop = conversationContainer.scrollHeight
      }
      if (conversationLayout === 'split' && executionOutputLaneRef.current) {
        lastExecutionProgrammaticScroll.current = Date.now()
        executionOutputLaneRef.current.scrollTop = executionOutputLaneRef.current.scrollHeight
      }
    })
    return () => window.cancelAnimationFrame(frame)
  }, [conversationLayout, selectedSessionId, view])

  useEffect(() => {
    if (view !== 'dialogue' || typeof ResizeObserver === 'undefined') return

    // Streaming Markdown, reasoning blocks, tables, and images can grow without
    // changing the event count. This includes the empty initial stream card:
    // causal badges can make it taller before its first text delta arrives.
    // Observe the actual content in both merged and split layouts so the latest
    // status remains above the composer while the user is following the end.
    const conversationObserver = new ResizeObserver(() => {
      const container = conversationLayout === 'split'
        ? conversationLaneRef.current
        : viewFrameRef.current
      if (!container) return
      if (!conversationPinnedToEnd.current) {
        setShowJumpToLatestConversation(current => shouldShowJumpToLatest(container, current))
        return
      }
      lastProgrammaticScroll.current = Date.now()
      container.scrollTop = container.scrollHeight
    })
    const executionObserver = new ResizeObserver(() => {
      const container = executionOutputLaneRef.current
      if (!container) return
      if (!executionOutputPinnedToEnd.current) {
        setShowJumpToLatestExecution(current => shouldShowJumpToLatest(container, current))
        return
      }
      lastExecutionProgrammaticScroll.current = Date.now()
      container.scrollTop = container.scrollHeight
    })
    if (conversationMessageListRef.current) conversationObserver.observe(conversationMessageListRef.current)
    if (conversationLayout === 'split' && executionOutputListRef.current) {
      executionObserver.observe(executionOutputListRef.current)
    }
    return () => {
      conversationObserver.disconnect()
      executionObserver.disconnect()
    }
  }, [conversationLayout, selectedSessionId, view])

  const loadOlderConversationEvents = useCallback(async (
    lane: ConversationWindowLane,
    container: HTMLDivElement,
  ) => {
    if (!selectedSessionId || loadingOlder.current) return

    loadingOlder.current = true
    setLoadingOlderEvents(true)
    pendingScrollRestore.current = { lane, previousHeight: container.scrollHeight }

    // First reveal lane-local items already resident in the browser. Once that
    // lane is exhausted, continue from the shared durable Event cursor.
    if (hiddenEventCounts[lane] > 0) {
      const availableCount = lane === 'merged'
        ? mergedConversationTimeline.length
        : lane === 'dialogue'
          ? dialogueConversationTimeline.length
          : executionEventsForObjective.length
      setMessageWindow(current => {
        const base = current.sessionId === selectedSessionId ? current : freshMessageWindow(selectedSessionId)
        return {
          ...base,
          [lane]: Math.min(base[lane] + MESSAGE_PAGE_SIZE, availableCount),
        }
      })
      return
    }

    const cursorState = eventHistoryCursorRef.current
    if (cursorState.sessionId !== selectedSessionId || cursorState.nextBeforeSequence === null) {
      pendingScrollRestore.current = null
      loadingOlder.current = false
      setLoadingOlderEvents(false)
      return
    }

    try {
      const page = await DASHBOARD_API.get<SessionEventsPage>(scopedSessionReadPath(
        `/api/sessions/${encodeURIComponent(selectedSessionId)}/events?conversation_only=true&before_sequence=${cursorState.nextBeforeSequence}&limit=1000`,
        principalScopeRef.current?.principal.id,
      ))
      if (selectedScopeRef.current.sessionId !== selectedSessionId) return

      const existingIds = new Set(sessionEvents.map(event => event.id))
      const newlyLoadedMessages = page.events.filter(event => {
        if (existingIds.has(event.id) || eventKind(event) === null) return false
        return lane === 'merged' || conversationEventLane(event.topic, event.payload) === lane
      }).length
      const nextCursor = page.next_before_sequence ?? null
      eventHistoryCursorRef.current = { sessionId: selectedSessionId, nextBeforeSequence: nextCursor }
      setEventHistoryCursor(nextCursor)
      setEvents(previous => mergeSessionEvents(previous, page.events))
      setEventsSessionId(selectedSessionId)

      if (newlyLoadedMessages > 0) {
        setMessageWindow(current => {
          const base = current.sessionId === selectedSessionId ? current : freshMessageWindow(selectedSessionId)
          return { ...base, [lane]: base[lane] + newlyLoadedMessages }
        })
      } else {
        pendingScrollRestore.current = null
        loadingOlder.current = false
        setLoadingOlderEvents(false)
      }
      setError('')
    } catch (reason) {
      pendingScrollRestore.current = null
      loadingOlder.current = false
      setLoadingOlderEvents(false)
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [
    mergedConversationTimeline.length,
    dialogueConversationTimeline.length,
    executionEventsForObjective.length,
    hiddenEventCounts,
    selectedSessionId,
    sessionEvents,
  ])

  useEffect(() => {
    if (view !== 'dialogue' || conversationLayout !== 'split') return
    const frame = window.requestAnimationFrame(() => {
      const conversationContainer = conversationLaneRef.current
      const executionContainer = executionOutputLaneRef.current
      setShowJumpToLatestConversation(current => (
        conversationContainer ? shouldShowJumpToLatest(conversationContainer, current) : false
      ))
      setShowJumpToLatestExecution(current => (
        executionContainer ? shouldShowJumpToLatest(executionContainer, current) : false
      ))
    })
    return () => window.cancelAnimationFrame(frame)
  }, [conversationLayout, conversationMobileLane, view])

  const jumpToLatestMessages = useCallback(() => {
    setShowJumpToLatestConversation(false)
    setShowJumpToLatestExecution(false)
    const snap = () => {
      if (conversationLayout === 'split') {
        const conversationContainer = conversationLaneRef.current
        const executionContainer = executionOutputLaneRef.current
        if (conversationContainer && conversationContainer.clientHeight > 0) {
          conversationPinnedToEnd.current = true
          lastProgrammaticScroll.current = Date.now()
          conversationContainer.scrollTop = conversationContainer.scrollHeight
        }
        if (executionContainer && executionContainer.clientHeight > 0) {
          executionOutputPinnedToEnd.current = true
          lastExecutionProgrammaticScroll.current = Date.now()
          executionContainer.scrollTop = executionContainer.scrollHeight
        }
        return
      }
      const container = viewFrameRef.current
      if (container) {
        conversationPinnedToEnd.current = true
        lastProgrammaticScroll.current = Date.now()
        container.scrollTop = container.scrollHeight
      } else {
        conversationEnd.current?.scrollIntoView({ block: 'end' })
      }
    }
    snap()
    window.requestAnimationFrame(snap)
  }, [conversationLayout])

  const handleConversationScroll = useCallback((
    lane: 'merged' | 'dialogue',
    container: HTMLDivElement,
  ) => {
    // Ignore the scroll events fired by our own programmatic scrolling;
    // content growth between the scroll and the event would otherwise look
    // like the user scrolled away from the bottom.
    if (Date.now() - lastProgrammaticScroll.current < 120) return
    conversationPinnedToEnd.current = isPinnedToBottom(container)
    setShowJumpToLatestConversation(current => shouldShowJumpToLatest(container, current))
    if (container.scrollTop < 80) {
      void loadOlderConversationEvents(lane, container)
    }
  }, [loadOlderConversationEvents])

  const handleExecutionOutputScroll = useCallback((container: HTMLDivElement) => {
    if (Date.now() - lastExecutionProgrammaticScroll.current < 120) return
    executionOutputPinnedToEnd.current = isPinnedToBottom(container)
    setShowJumpToLatestExecution(current => shouldShowJumpToLatest(container, current))
    if (container.scrollTop < 80) {
      void loadOlderConversationEvents('execution_output', container)
    }
  }, [loadOlderConversationEvents])

  const activateContext = useCallback((context: ContextRecord, destination?: DashboardView) => {
    const nextSession = sessions
      .filter(item => item.context_id === context.id && item.status === 'active')
      .sort((left, right) => right.last_activity_at.localeCompare(left.last_activity_at))[0]
    setPendingTurn(null)
    setSelectedAgentId(context.agent_id)
    setSelectedContextId(context.id)
    setSelectedSessionId(nextSession?.id ?? '')
    setContextView(null)
    setContextEncoding(null)
    setContextOverview(null)
    setSchedulerSnapshot(null)
    setEvents([])
    setEventsSessionId('')
    setFrameLineage(null)
    setSelectedFrameId('')
    setContextMenuOpen(false)
    setSessionMenuOpen(false)
    const nextView = destination ?? (nextSession ? 'dialogue' : 'overview')
    navigate(dashboardPath(nextView, context.id, nextSession?.id, nextView === 'cognition' ? 'mind' : undefined))
    if (shouldAutoFocusTextInput()) window.setTimeout(() => composerInputRef.current?.focus(), 0)
  }, [navigate, sessions])

  const createContext = useCallback(async (): Promise<ContextRecord | null> => {
    if (creatingContext) return null
    const agentId = selectedAgentId || status?.agent_id || agents[0]?.id || ''
    if (!agentId) {
      setError(t('errors.noAgentForContext'))
      return null
    }
    setCreatingContext(true)
    try {
      const context = await DASHBOARD_API.command<ContextRecord>('/api/contexts', 'POST', {
        agent_id: agentId,
        title: t('header.newContextTitle', { count: visibleContextCount + 1 }),
      })
      setContexts(current => [...current.filter(item => item.id !== context.id), context])
      activateContext(context)
      setError('')
      return context
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
      return null
    } finally {
      setCreatingContext(false)
    }
  }, [activateContext, agents, creatingContext, selectedAgentId, status?.agent_id, t, visibleContextCount])

  const createSession = useCallback(async (targetContext?: ContextRecord): Promise<SessionRecord | null> => {
    if (creatingSession) return null
    if (principalScopeRef.current) {
      setError(t('header.principalScopeReadOnly'))
      return null
    }
    const context = targetContext ?? selectedContext
    const contextId = context?.id ?? selectedContextId
    if (!contextId) {
      setError(t('errors.noContextForSession'))
      return null
    }
    const agentId = context?.agent_id || selectedAgentId || status?.agent_id || undefined
    const count = sessions.filter(item => item.context_id === contextId).length
    setCreatingSession(true)
    try {
      const session = await DASHBOARD_API.command<SessionRecord>('/api/sessions', 'POST', {
          agent_id: agentId,
          title: t('header.newSessionTitle', { count: count + 1 }),
          mount: { type: 'existing_context', context_id: contextId },
      })
      setSessions(current => [...current.filter(item => item.id !== session.id), session])
      setPendingTurn(null)
      setSelectedAgentId(session.agent_id)
      setSelectedContextId(session.context_id)
      setSelectedSessionId(session.id)
      setContextMenuOpen(false)
      setSessionMenuOpen(false)
      navigate(dashboardPath('dialogue', session.context_id, session.id))
      setError('')
      if (shouldAutoFocusTextInput()) window.setTimeout(() => composerInputRef.current?.focus(), 0)
      return session
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
      return null
    } finally {
      setCreatingSession(false)
    }
  }, [creatingSession, navigate, selectedAgentId, selectedContext, selectedContextId, sessions, status?.agent_id, t])

  const chooseSession = (session: SessionRecord) => {
    if (session.id !== selectedSessionId) {
      setPendingTurn(null)
    }
    setSelectedAgentId(session.agent_id)
    setFrameLineage(null)
    setSelectedContextId(session.context_id)
    setSelectedSessionId(session.id)
    setSessionMenuOpen(false)
    setConversationSessionMenuOpen(false)
    navigate(dashboardPath('dialogue', session.context_id, session.id))
  }

  const renameContext = async (context: ContextRecord) => {
    const requested = await requestText({
      title: t('header.renameContext'),
      description: t('dialog.renameContext'),
      inputLabel: t('dialog.nameLabel'),
      defaultValue: context.title,
      confirmLabel: t('dialog.actions.save'),
      cancelLabel: t('dialog.actions.cancel'),
    })
    const title = requested?.trim()
    if (!title || title === context.title) return
    const mutationKey = `context:${context.id}:rename`
    setCatalogMutationKey(mutationKey)
    try {
      const updated = await DASHBOARD_API.command<ContextRecord>(
        `/api/admin/contexts/${encodeURIComponent(context.id)}`,
        'PATCH',
        { title },
      )
      setContexts(current => current.map(item => item.id === updated.id ? updated : item))
      setError('')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setCatalogMutationKey('')
    }
  }

  const archiveContext = async (context: ContextRecord) => {
    if (selectedAgent?.root_context_id === context.id) return
    const confirmed = await requestConfirmation({
      title: t('header.archiveContext'),
      description: t('dialog.archiveContext', { title: context.title }),
      confirmLabel: t('dialog.actions.archive'),
      cancelLabel: t('dialog.actions.cancel'),
      tone: 'danger',
    })
    if (!confirmed) return
    const mutationKey = `context:${context.id}:archive`
    setCatalogMutationKey(mutationKey)
    try {
      const archived = await DASHBOARD_API.command<ContextRecord>(
        `/api/admin/contexts/${encodeURIComponent(context.id)}`,
        'PATCH',
        { status: 'archived' },
      )
      setContexts(current => current.map(item => item.id === archived.id ? archived : item))
      setSessions(current => current.map(item => item.context_id === archived.id
        ? { ...item, status: 'archived' }
        : item))
      if (selectedContextId === archived.id) {
        const fallback = visibleContexts.find(item => item.id !== archived.id)
        if (fallback) activateContext(fallback)
        else {
          setSelectedContextId('')
          setSelectedSessionId('')
          setContextMenuOpen(false)
          setSessionMenuOpen(false)
          navigate(dashboardPath('overview'))
        }
      }
      setError('')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setCatalogMutationKey('')
    }
  }

  const renameSession = async (session: SessionRecord) => {
    if (principalScopeRef.current) {
      setError(t('header.principalScopeReadOnly'))
      return
    }
    const requested = await requestText({
      title: t('header.renameSession'),
      description: t('dialog.renameSession'),
      inputLabel: t('dialog.nameLabel'),
      defaultValue: session.title,
      confirmLabel: t('dialog.actions.save'),
      cancelLabel: t('dialog.actions.cancel'),
    })
    const title = requested?.trim()
    if (!title || title === session.title) return
    const mutationKey = `session:${session.id}:rename`
    setCatalogMutationKey(mutationKey)
    try {
      const updated = await DASHBOARD_API.command<SessionRecord>(
        `/api/sessions/${encodeURIComponent(session.id)}`,
        'PATCH',
        { title },
      )
      setSessions(current => current.map(item => item.id === updated.id ? updated : item))
      setError('')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setCatalogMutationKey('')
    }
  }

  const archiveSession = async (session: SessionRecord) => {
    if (principalScopeRef.current) {
      setError(t('header.principalScopeReadOnly'))
      return
    }
    const confirmed = await requestConfirmation({
      title: t('header.archiveSession'),
      description: t('dialog.archiveSession', { title: session.title }),
      confirmLabel: t('dialog.actions.archive'),
      cancelLabel: t('dialog.actions.cancel'),
      tone: 'danger',
    })
    if (!confirmed) return
    const mutationKey = `session:${session.id}:archive`
    setCatalogMutationKey(mutationKey)
    try {
      const archived = await DASHBOARD_API.command<SessionRecord>(
        `/api/sessions/${encodeURIComponent(session.id)}`,
        'PATCH',
        { status: 'archived' },
      )
      setSessions(current => current.map(item => item.id === archived.id ? archived : item))
      if (selectedSessionId === archived.id) {
        const fallback = visibleSessions.find(item => item.id !== archived.id)
        if (fallback) chooseSession(fallback)
        else {
          setSelectedSessionId('')
          setSessionMenuOpen(false)
          navigate(dashboardPath('overview', session.context_id))
        }
      }
      setError('')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setCatalogMutationKey('')
    }
  }

  const copyMessage = async (text: string, messageId: string) => {
    if (!text) return
    try {
      await copyTextToClipboard(text)
      setCopiedMessageId(messageId)
      window.setTimeout(() => setCopiedMessageId(''), 1200)
    } catch {
      setError(t('errors.copyFailed'))
    }
  }

  const addQuote = useCallback((popup: SelectionPopup) => {
    const quoteId = `quote-${Date.now()}-${Math.random().toString(16).slice(2)}`
    setQuotes(prev => [...prev, {
      id: quoteId,
      text: popup.text,
      eventId: popup.eventId,
      eventActor: popup.eventActor,
      eventTime: popup.eventTime,
      comment: '',
      badgeTop: popup.relTop,
      badgeLeft: popup.relLeft,
    }])
    // Open the box on the selection itself: writing the comment is the reason
    // the quote was made, so it should not cost a second click on the badge.
    // The composer keeps the caret only once the box is dismissed.
    setInlineCommentQuoteId(quoteId)
  }, [])

  const removeQuote = useCallback((quoteId: string) => {
    setQuotes(prev => prev.filter(q => q.id !== quoteId))
  }, [])

  const updateQuoteComment = useCallback((quoteId: string, comment: string) => {
    setQuotes(prev => prev.map(q => q.id === quoteId ? { ...q, comment } : q))
  }, [])

  // Every durable message surface must render the same quote editor. Selection
  // is shared across lanes, including assistant-call text and task results.
  const renderMessageQuoteComments = (eventId: string) => quotes.map((quote, index) => (
    quote.eventId === eventId ? (
      <span key={quote.id}>
        <button
          className={`message-quote-badge ${inlineCommentQuoteId === quote.id ? 'active' : ''}`}
          type="button"
          style={{ position: 'absolute', top: quote.badgeTop, left: quote.badgeLeft, zIndex: 10 }}
          title={quote.comment.trim() || t('conversation.commentPlaceholder')}
          onClick={() => setInlineCommentQuoteId(current => current === quote.id ? '' : quote.id)}
        >
          {index + 1}
        </button>
        {inlineCommentQuoteId === quote.id && (
          // Anchor to the message row so the editor stays inside either lane.
          <span className="inline-comment-box" style={{ top: quote.badgeTop + 22 }}>
            <textarea
              className="inline-comment-input"
              placeholder={t('conversation.commentPlaceholder')}
              rows={2}
              value={quote.comment}
              onChange={event => updateQuoteComment(quote.id, event.target.value)}
              // Blur dismisses the editor but preserves the comment on the quote.
              onBlur={() => setInlineCommentQuoteId(current => current === quote.id ? '' : current)}
              autoFocus
            />
          </span>
        )}
      </span>
    ) : null
  ))

  const deliverOptimisticMessage = useCallback(async (message: OptimisticMessage): Promise<boolean> => {
    const startedAt = Date.now()
    setOptimisticMessages(current => current.map(item => item.id === message.id
      ? { ...item, status: 'sending', error: undefined }
      : item))
    setSending(true)
    if (!message.inputDestination) setPendingTurn({ startedAt, rootTurnId: null })
    conversationPinnedToEnd.current = true
    setShowJumpToLatestConversation(false)
    try {
      const receipt = await DASHBOARD_API.command<{ event_id?: string }>(
        `/api/sessions/${encodeURIComponent(message.sessionId)}/messages`,
        'POST',
        buildOptimisticMessageRequest(message),
      )
      setOptimisticMessages(current => current.map(item => item.id === message.id
        ? { ...item, status: 'accepted', eventId: receipt.event_id ?? item.eventId, error: undefined }
        : item))
      setPendingTurn(current => current?.startedAt === startedAt
        ? { ...current, rootTurnId: receipt.event_id ?? null }
        : current)
      const targetId = sessionsRef.current.find(session => session.id === message.sessionId)?.default_target_id
        ?? selectedExecutionTargetIdRef.current
      noteCloudSandboxGatewayActivity(targetId, { synchronousWakeGuaranteed: true })
      setError('')
      window.setTimeout(() => void loadSession(message.sessionId, message.contextId), 120)
      return true
    } catch (reason) {
      const detail = reason instanceof Error ? reason.message : String(reason)
      setOptimisticMessages(current => current.map(item => item.id === message.id
        ? { ...item, status: 'failed', error: detail }
        : item))
      setPendingTurn(current => current?.startedAt === startedAt ? null : current)
      setError(detail)
      return false
    } finally {
      setSending(false)
    }
  }, [loadSession, noteCloudSandboxGatewayActivity])

  const sendMessage = useCallback(async (
    draftMessage: string,
    attachments: ComposerAttachment[],
    references: ComposerSessionReference[],
    dispatchMode?: MessageDispatchMode,
    clientMessageId?: string,
    inputDestination?: InputDestination,
    onEnqueued?: () => void,
  ): Promise<boolean> => {
    const hasQuotes = quotes.length > 0
    const text = draftMessage.trim()
    if (!text && !hasQuotes && attachments.length === 0 && references.length === 0) return false
    if (sending) return false
    if (principalScopeRef.current) {
      setError(t('header.principalScopeReadOnly'))
      return false
    }
    const composedText = hasQuotes
      ? quotes.map((q, i) => {
          const block = `> [${i + 1}] ${q.text.replace(/\n/g, '\n> ')}\n> — ${q.eventActor}, ${q.eventTime}, ${q.eventId}`
          return q.comment.trim() ? `${block}\n\n${q.comment.trim()}` : block
        }).join('\n\n') + (text ? `\n\n${text}` : '')
      : text
    setSending(true)
    conversationPinnedToEnd.current = true
    setShowJumpToLatestConversation(false)
    try {
      let targetContext: ContextRecord | null | undefined = selectedContext
      if (!targetContext) {
        targetContext = await createContext()
        if (!targetContext) {
          setSending(false)
          return false
        }
      }
      let targetSession: SessionRecord | null | undefined = selectedSession
      if (!targetSession || targetSession.context_id !== targetContext.id) {
        targetSession = await createSession(targetContext)
        if (!targetSession) {
          setSending(false)
          return false
        }
      }
      const optimisticMessage: OptimisticMessage = {
        id: `optimistic-${Date.now()}-${Math.random().toString(16).slice(2)}`,
        clientMessageId: clientMessageId ?? createDraftClientMessageId(),
        sessionId: targetSession.id,
        contextId: targetSession.context_id,
        text: composedText,
        createdAt: new Date().toISOString(),
        afterSequence: targetSession.id === selectedSessionId ? sessionEvents.at(-1)?.sequence : undefined,
        attachments: attachments.map(attachment => ({ ...attachment, previewUrl: undefined })),
        references: references.map(reference => ({ ...reference })),
        dispatchMode,
        inputDestination,
        status: 'sending',
      }
      setOptimisticMessages(current => [...current, optimisticMessage])
      setQuotes([])
      setError('')
      onEnqueued?.()
      return await deliverOptimisticMessage(optimisticMessage)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
      setSending(false)
      return false
    }
  }, [createContext, createSession, deliverOptimisticMessage, quotes, selectedContext, selectedSession, selectedSessionId, sending, sessionEvents, t])

  const steerThread = (snapshot: SchedulerThreadSnapshot) => {
    if (observingForeignPrincipal) { setError(t('header.principalScopeReadOnly')); return }
    if (currentQuestion(snapshot)) { userInputDialogRef.current?.open(snapshot); return }
    userInputDialogRef.current?.close()
    setSelectionRequest({ destination: threadDestination(snapshot), label: `${shortId(snapshot.thread.id)} · ${threadAssignment(snapshot) ?? t('steering.intentUnknown')}`, sessionId: snapshot.thread.session_id })
    navigate(dashboardPath('dialogue', snapshot.thread.context_id, snapshot.thread.session_id))
  }
  const steerObjective = (objective: ObjectiveRecord) => {
    if (observingForeignPrincipal) { setError(t('header.principalScopeReadOnly')); return }
    const requestId = objective.wait_condition?.kind === 'user_input' ? objective.wait_condition.request_id : undefined
    const asking = typeof requestId === 'string' ? schedulerThreads.find(snapshot => currentQuestion(snapshot)?.request_id === requestId
      && snapshot.thread.context_id === objective.context_id) : undefined
    if (asking) { userInputDialogRef.current?.open(asking); return }
    if (objective.wait_condition?.kind === 'user_input') {
      if (acceptedQuestionObjectiveIds.has(objective.id)) return
      const owner = schedulerSnapshot?.objectives.find(value => value.objective.id === objective.id && value.objective.generation === objective.generation)
      const edge = owner?.dependencies.find(edge => edge.dependency_kind === 'user_input' && edge.status === 'pending'
        && (edge.metadata as Record<string, unknown> | null)?.source === 'request_user_input')
      if (edge) {
        const data = edge.metadata as Record<string, unknown>
        if (typeof data.thread_id !== 'string') { setError(t('userInput.stale')); return }
        void DASHBOARD_API.get<ThreadDetailResponse>(`/api/admin/contexts/${encodeURIComponent(objective.context_id)}/threads/${encodeURIComponent(data.thread_id)}`)
          .then(detail => {
            if (principalScopeRef.current || currentQuestion(detail.snapshot)?.request_id !== requestId) { setError(t('userInput.stale')); return }
            userInputDialogRef.current?.open(detail.snapshot)
          }).catch(error => setError(error instanceof Error ? error.message : String(error)))
      } else userInputDialogRef.current?.openLegacy(objective)
      return
    }
    setSelectionRequest({ destination: objectiveReplyDestination(objective), label: objective.stated_objective, sessionId: objective.coordinator_session_id })
    navigate(dashboardPath('dialogue', objective.context_id, objective.coordinator_session_id))
  }

  const retryDialogueTurn = useCallback(async (
    failureEvent: MorphzEvent,
    snapshot: SchedulerThreadSnapshot,
  ) => {
    if (!selectedSessionId || retryingTurnEventId) return
    if (principalScopeRef.current) {
      setError(t('header.principalScopeReadOnly'))
      return
    }
    const thread = snapshot.thread
    setRetryingTurnEventId(failureEvent.id)
    conversationPinnedToEnd.current = true
    setShowJumpToLatestConversation(false)
    try {
      const receipt = await DASHBOARD_API.command<{
        event_id: string
        root_turn_id: string
        thread_id: string
        generation: number
        duplicate: boolean
      }>(
        `/api/sessions/${encodeURIComponent(selectedSessionId)}/dialogue-turns/${encodeURIComponent(thread.root_turn_id)}/retry`,
        'POST',
        {
          expected_thread_revision: thread.revision,
          expected_result_event_id: failureEvent.id,
          retry_request_id: `dashboard-retry-${Date.now()}-${Math.random().toString(16).slice(2)}`,
        },
      )
      setPendingTurn({ startedAt: Date.now(), rootTurnId: receipt.root_turn_id })
      setError('')
      window.setTimeout(() => {
        void loadSession(selectedSessionId, selectedContextId)
        void loadOverview(selectedContextId, selectedSessionId)
      }, 120)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setRetryingTurnEventId('')
    }
  }, [loadOverview, loadSession, retryingTurnEventId, selectedContextId, selectedSessionId, t])

  const changeReasoningEffort = async (value: string) => {
    if (changingReasoning || !selectedSessionId) return
    setChangingReasoning(true)
    try {
      const updated = await DASHBOARD_API.command<SessionRecord>(
        `/api/sessions/${encodeURIComponent(selectedSessionId)}`,
        'PATCH',
        { reasoning_effort: value },
      )
      setSessions(current => current.map(session => session.id === updated.id ? updated : session))
      setError('')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setChangingReasoning(false)
    }
  }

  const persistSessionModel = async (sessionId: string, model: string) => {
    const modelAlias = model === '__runtime__' ? '' : model
    const currentSession = sessions.find(session => session.id === sessionId)
    if ((currentSession?.model_alias ?? '') === modelAlias) return
    const updated = await DASHBOARD_API.command<SessionRecord>(
      `/api/sessions/${encodeURIComponent(sessionId)}`,
      'PATCH',
      { model_alias: modelAlias },
    )
    setSessions(current => current.map(session => session.id === updated.id ? updated : session))
    setRuntimeOverview(current => current ? {
      ...current,
      contexts: current.contexts.map(context => ({
        ...context,
        sessions: context.sessions.map(session => (
          session.session.id === updated.id ? { ...session, session: updated } : session
        )),
      })),
    } : current)
    if (selectedSessionId === updated.id) {
      await loadContextTokenBudget(updated.context_id, updated.id)
    }
  }

  const persistSessionContextSharing = async (
    sessionId: string,
    contextSharing: 'shared' | 'isolated',
  ) => {
    const currentSession = sessions.find(session => session.id === sessionId)
    if ((currentSession?.context_sharing ?? 'shared') === contextSharing) return
    const updated = await DASHBOARD_API.command<SessionRecord>(
      `/api/sessions/${encodeURIComponent(sessionId)}/policy`,
      'PATCH',
      { context_sharing: contextSharing },
    )
    setSessions(current => current.map(session => session.id === updated.id ? updated : session))
    setRuntimeOverview(current => current ? {
      ...current,
      contexts: current.contexts.map(context => ({
        ...context,
        sessions: context.sessions.map(session => (
          session.session.id === updated.id ? { ...session, session: updated } : session
        )),
      })),
    } : current)
  }

  const changeModel = async (model: string) => {
    if (changingModel || !selectedSessionId) return
    setChangingModel(true)
    try {
      await persistSessionModel(selectedSessionId, model)
      setError('')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setChangingModel(false)
    }
  }

  const changePermissionMode = async (value: string) => {
    if (changingPermission
      || !selectedSessionId
      || !isPermissionModeSetting(value)
      || value === 'custom') return
    setChangingPermission(true)
    try {
      const updated = await DASHBOARD_API.command<SessionRecord>(
        `/api/sessions/${encodeURIComponent(selectedSessionId)}/policy`,
        'PATCH',
        { permission_mode: value },
      )
      setSessions(current => current.map(session => session.id === updated.id ? updated : session))
      setRuntimeOverview(current => current ? {
        ...current,
        contexts: current.contexts.map(context => ({
          ...context,
          sessions: context.sessions.map(session => (
            session.session.id === updated.id ? { ...session, session: updated } : session
          )),
        })),
      } : current)
      setError('')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setChangingPermission(false)
    }
  }

  const changeExecutionTarget = async (value: string) => {
    if (changingExecutionTarget || !selectedSessionId) return
    setChangingExecutionTarget(true)
    try {
      const path = scopedSessionReadPath(
        `/api/sessions/${encodeURIComponent(selectedSessionId)}/policy`,
        principalScope?.principal.id,
      )
      const updated = await DASHBOARD_API.command<SessionRecord>(
        path,
        'PATCH',
        { default_target_id: value === '__runtime__' ? 'inherit' : value },
      )
      setSessions(current => current.map(session => session.id === updated.id ? updated : session))
      setRuntimeOverview(current => current ? {
        ...current,
        contexts: current.contexts.map(context => ({
          ...context,
          sessions: context.sessions.map(session => (
            session.session.id === updated.id ? { ...session, session: updated } : session
          )),
        })),
      } : current)
      noteCloudSandboxGatewayActivity(updated.default_target_id ?? null, { synchronousWakeGuaranteed: false })
      setError('')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setChangingExecutionTarget(false)
    }
  }

  const changeContextTokenBudget = async (requestedHardTokenLimit: number | null) => {
    if (!selectedContextId || !selectedBudget || !contextTokenBudgetDraftValid || changingContextTokenBudget) return
    setChangingContextTokenBudget(true)
    try {
      const response = await DASHBOARD_API.command<{
        outcome: 'updated'
        budget: ContextTokenBudget
      }>(
        `/api/admin/contexts/${encodeURIComponent(selectedContextId)}/token-budget`,
        'PATCH',
        {
          requested_hard_token_limit: requestedHardTokenLimit,
          expected_revision: selectedBudget.token_budget_revision,
        },
      )
      if (selectedSessionId) {
        await loadContextTokenBudget(selectedContextId, selectedSessionId)
      } else {
        setContextTokenBudget({ ...response.budget, sessionId: selectedSessionId })
        setContextTokenBudgetDraft(contextBudgetK(response.budget))
      }
      setError('')
    } catch (reason) {
      await loadContextTokenBudget(selectedContextId, selectedSessionId)
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setChangingContextTokenBudget(false)
    }
  }

  const toggleCognitiveCoordination = async () => {
    if (!selectedContextId || !cognitiveCoordination || changingCognitiveCoordination) return
    if (!cognitiveCoordination.feature?.available && !cognitiveCoordination.enabled) {
      setError(t('cognitiveCoordination.unavailable'))
      return
    }
    setChangingCognitiveCoordination(true)
    try {
      const response = await DASHBOARD_API.command<{
        outcome: 'updated'
        binding: ContextCapabilityBinding
      }>(
        `/api/admin/contexts/${encodeURIComponent(selectedContextId)}/capabilities/cognitive-coordination`,
        'PATCH',
        {
          enabled: !cognitiveCoordination.enabled,
          expected_revision: cognitiveCoordination.revision,
        },
      )
      setCognitiveCoordination({
        ...response.binding,
        feature: cognitiveCoordination.feature,
      })
      setContextView(null)
      setContextEncoding(null)
      setError('')
    } catch (reason) {
      await loadCognitiveCoordination(selectedContextId).catch(() => {})
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setChangingCognitiveCoordination(false)
    }
  }

  const auditMindProjection = async () => {
    if (!selectedContextId || auditingProjection) return
    setAuditingProjection(true)
    try {
      const audit = await DASHBOARD_API.command<MindProjectionAudit>(
        `/api/admin/contexts/${encodeURIComponent(selectedContextId)}/projection-audit`,
        'POST',
      )
      setProjectionAudit(audit)
      setError('')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setAuditingProjection(false)
    }
  }

  const toggleObjectiveExpanded = useCallback((objectiveId: string) => {
    setExpandedObjectiveIds(current => {
      const next = new Set(current)
      if (next.has(objectiveId)) next.delete(objectiveId)
      else next.add(objectiveId)
      return next
    })
  }, [])

  const editObjective = async (objective: ObjectiveRecord) => {
    if (pausingObjectiveId || resumingObjectiveId || editingObjectiveId || deletingObjectiveId) return
    const scope={...selectedScopeRef.current};const principal=principalScopeRef.current?.principal.id??''
    try {
      const full=await DASHBOARD_API.get<ObjectiveRecord>(`/api/objectives/${encodeURIComponent(objective.id)}`)
      if(scope.contextId!==selectedScopeRef.current.contextId||scope.sessionId!==selectedScopeRef.current.sessionId||principal!==(principalScopeRef.current?.principal.id??''))return
      if(full.id!==objective.id||full.context_id!==objective.context_id||full.coordinator_session_id!==objective.coordinator_session_id||full.source_event_id!==objective.source_event_id)throw Error('Objective source changed')
      objective=full
    }catch(cause){setError(cause instanceof Error?cause.message:String(cause));return}
    const requested = await requestText({
      title: t('work.objectives.edit'),
      description: t('dialog.editObjective'),
      inputLabel: t('dialog.objectiveLabel'),
      defaultValue: objective.stated_objective,
      multiline: true,
      confirmLabel: t('dialog.actions.save'),
      cancelLabel: t('dialog.actions.cancel'),
    })
    const statedObjective = requested?.trim()
    if (!statedObjective || statedObjective === objective.stated_objective) return
    setEditingObjectiveId(objective.id)
    try {
      await DASHBOARD_API.command(
        `/api/objectives/${encodeURIComponent(objective.id)}`,
        'PATCH',
        {
          expected_revision: objective.revision,
          stated_objective: statedObjective,
        },
      )
      await loadSession(selectedSessionId, selectedContextId)
      setError('')
    } catch (reason) {
      await loadSession(selectedSessionId, selectedContextId).catch(() => {})
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setEditingObjectiveId('')
    }
  }

  const publishObjectiveControl = (value: { id: string; revision: number; status: string }) => {
    workControlVersion.current++
    setSchedulerSnapshot((current) =>
      current
        ? {
            ...current,
            objectives: current.objectives.map((snapshot) =>
              snapshot.objective.id === value.id
                && (typeof snapshot.objective.revision !== 'number' || snapshot.objective.revision <= value.revision)
                ? { ...snapshot, objective: { ...snapshot.objective, ...value } }
                : snapshot,
            ),
          }
        : current,
    )
    setRuntimeOverview((current) =>
      current
        ? {
            ...current,
            contexts: current.contexts.map((context) => ({
              ...context,
              sessions: context.sessions.map((session) => ({
                ...session,
                objectives: session.objectives.map((objective) =>
                  objective.id === value.id && objective.revision <= value.revision ? { ...objective, ...value } : objective,
                ),
                current_objective:
                  session.current_objective?.id === value.id && session.current_objective.revision <= value.revision
                    ? { ...session.current_objective, ...value }
                    : session.current_objective,
              })),
            })),
          }
        : current,
    )
  }

  const pauseObjective = async (objective: ObjectiveRecord) => {
    if (pausingObjectiveId || resumingObjectiveId || editingObjectiveId || deletingObjectiveId) return
    setPausingObjectiveId(objective.id)
    try {
      const response = await DASHBOARD_API.command(
        `/api/objectives/${encodeURIComponent(objective.id)}/pause`,
        'POST',
        {
          expected_revision: objective.revision,
          reason: t('reason.pauseByUser'),
        },
      )
      publishObjectiveControl(objectiveControlReceipt(objective, 'pause', response))
      void loadSession(selectedSessionId, selectedContextId)
      setError('')
    } catch (reason) {
      // Runtime control mutations are revision fenced. Refresh after a
      // conflict so the next action does not resubmit stale control state.
      void loadSession(selectedSessionId, selectedContextId).catch(() => {})
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setPausingObjectiveId('')
    }
  }

  const resumeObjective = async (objective: ObjectiveRecord) => {
    if (pausingObjectiveId || resumingObjectiveId || editingObjectiveId || deletingObjectiveId) return
    setResumingObjectiveId(objective.id)
    try {
      const response = await DASHBOARD_API.command(
        `/api/objectives/${encodeURIComponent(objective.id)}/resume`,
        'POST',
        {
          expected_revision: objective.revision,
          reason: t('reason.resumeByUser'),
        },
      )
      publishObjectiveControl(objectiveControlReceipt(objective, 'resume', response))
      void loadSession(selectedSessionId, selectedContextId)
      setError('')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setResumingObjectiveId('')
    }
  }

  const deleteObjective = async (objective: ObjectiveRecord) => {
    if (pausingObjectiveId || resumingObjectiveId || editingObjectiveId || deletingObjectiveId) return
    const confirmed = await requestConfirmation({
      title: t('dialog.deleteObjectiveTitle'),
      description: t('dialog.deleteObjectiveBody', { objective: objective.stated_objective }),
      confirmLabel: t('dialog.actions.delete'),
      cancelLabel: t('dialog.actions.cancel'),
      tone: 'danger',
    })
    if (!confirmed) return
    setDeletingObjectiveId(objective.id)
    try {
      const response = await DASHBOARD_API.command(
        `/api/objectives/${encodeURIComponent(objective.id)}`,
        'DELETE',
        {
          expected_revision: objective.revision,
          reason: t('reason.deleteByUser'),
        },
      )
      publishObjectiveControl(objectiveControlReceipt(objective, 'delete', response))
      void loadSession(selectedSessionId, selectedContextId)
      setExpandedObjectiveIds(current => {
        const next = new Set(current)
        next.delete(objective.id)
        return next
      })
      setError('')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setDeletingObjectiveId('')
    }
  }

  const publishThreadControl = (receipt: { thread: ThreadRecord }) => {
    workControlVersion.current++
    const value = receipt.thread
    const patchSnapshot = (snapshot: SchedulerThreadSnapshot): SchedulerThreadSnapshot =>
      snapshot.thread.id === value.id && snapshot.thread.context_id === value.context_id
        && snapshot.thread.revision <= value.revision
        ? {
            ...snapshot,
            thread: value,
            ...(value.lifecycle !== 'open' ? { phase: 'idle' } : {}),
          }
        : snapshot
    setSchedulerSnapshot((current) =>
      current?.context_id === value.context_id
        ? { ...current, threads: current.threads.map(patchSnapshot) }
        : current,
    )
    setThreadDetail((current) =>
      current?.snapshot.thread.id === value.id && current.context_id === value.context_id
        ? { ...current, snapshot: patchSnapshot(current.snapshot) }
        : current,
    )
    const patchOverview = (thread: RuntimeOverviewThread): RuntimeOverviewThread =>
      thread.id !== value.id || thread.revision > value.revision
        ? thread
        : {
            ...thread,
            revision: value.revision,
            generation: value.generation,
            lifecycle: value.lifecycle,
            control_state: value.control_state,
            updated_at: value.updated_at,
            ...(value.lifecycle !== 'open'
              ? { state: 'idle' as const }
              : value.control_state === 'paused'
                ? { state: 'paused' as const }
                : {}),
          }
    setRuntimeOverview((current) =>
      current
        ? {
            ...current,
            contexts: current.contexts.map((context) =>
              context.context.id !== value.context_id
                ? context
                : {
                    ...context,
                    sessions: context.sessions.map((session) =>
                      session.session.id !== value.session_id
                        ? session
                        : {
                            ...session,
                            threads: session.threads.map(patchOverview),
                            current_thread: session.current_thread
                              ? patchOverview(session.current_thread)
                              : undefined,
                          },
                    ),
                  },
            ),
          }
        : current,
    )
  }

  const controlThread = async (thread: ThreadRecord, action: 'pause' | 'resume' | 'cancel') => {
    if (!selectedContextId || mutatingThreadId) return
    if (action === 'cancel') {
      const confirmed = await requestConfirmation({
        title: t('dialog.cancelThreadTitle'),
        description: t('dialog.cancelThreadBody', { thread: threadKindLabel(thread.kind, t), id: shortId(thread.id, 28) }),
        confirmLabel: t('work.causal.cancelThread'),
        cancelLabel: t('dialog.actions.cancel'),
        tone: 'danger',
      })
      if (!confirmed) return
    }
    setMutatingThreadId(thread.id)
    try {
      const receipt = await submitThreadControl(DASHBOARD_API, thread.context_id, thread, action,
        t(`reason.${action}ThreadByUser`), t('dialog.threadControlChanged'))
      publishThreadControl(receipt)
      void Promise.all([
        loadSession(thread.session_id, thread.context_id),
        loadOverview(thread.context_id, thread.session_id),
      ]).catch(reason => setError(reason instanceof Error ? reason.message : String(reason)))
      setError('')
    } catch (reason) {
      void loadSession(selectedSessionId, selectedContextId).catch(() => {})
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setMutatingThreadId('')
    }
  }

  const stopDialogueTurn = async (thread: ThreadRecord) => {
    if (thread.kind !== 'dialogue_turn' || thread.lifecycle !== 'open' || mutatingThreadId) return
    if (principalScopeRef.current) {
      setError(t('header.principalScopeReadOnly'))
      return
    }
    setMutatingThreadId(thread.id)
    try {
      const receipt = await submitThreadControl(DASHBOARD_API, thread.context_id, thread, 'cancel',
        t('reason.stopDialogueTurnByUser'), t('dialog.threadControlChanged'))
      publishThreadControl(receipt)
      setPendingTurn(current => current?.rootTurnId === thread.root_turn_id ? null : current)
      void Promise.all([
        loadSession(thread.session_id, thread.context_id),
        loadOverview(thread.context_id, thread.session_id),
      ]).catch(reason => setError(reason instanceof Error ? reason.message : String(reason)))
      setError('')
    } catch (reason) {
      void loadSession(thread.session_id, thread.context_id).catch(() => {})
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setMutatingThreadId('')
    }
  }

  const controlRuntimeThread = async (
    contextId: string,
    thread: RuntimeOverviewThread,
    action: 'pause' | 'resume' | 'cancel',
  ) => {
    if (principalScopeRef.current) {
      setError(t('header.principalScopeReadOnly'))
      return
    }
    if (mutatingThreadId) return
    if (action === 'cancel') {
      const confirmed = await requestConfirmation({
        title: t('dialog.cancelThreadTitle'),
        description: t('dialog.cancelThreadBody', {
          thread: t(`runtimeOverview.threadKinds.${thread.kind}`, { defaultValue: thread.kind }),
          id: shortId(thread.id, 28),
        }),
        confirmLabel: t('work.causal.cancelThread'),
        cancelLabel: t('dialog.actions.cancel'),
        tone: 'danger',
      })
      if (!confirmed) return
    }
    setMutatingThreadId(thread.id)
    try {
      const receipt = await submitThreadControl(DASHBOARD_API, contextId, thread, action,
        t(`reason.${action}ThreadByUser`), t('dialog.threadControlChanged'))
      publishThreadControl(receipt)
      void Promise.all([
        loadRuntimeOverview(),
        contextId === selectedContextId
          ? loadSession(selectedSessionId, selectedContextId)
          : Promise.resolve(),
      ]).catch(reason => setError(reason instanceof Error ? reason.message : String(reason)))
      setError('')
    } catch (reason) {
      void loadRuntimeOverview().catch(() => {})
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setMutatingThreadId('')
    }
  }

  const supersedeRuntimeThread = async (contextId: string, thread: RuntimeOverviewThread) => {
    if (principalScopeRef.current) {
      setError(t('header.principalScopeReadOnly'))
      return
    }
    if (mutatingThreadId) return
    const intent = await requestText({
      title: t('dialog.supersedeThreadTitle'),
      description: t('dialog.supersedeThreadBody', { id: shortId(thread.id, 28) }),
      inputLabel: t('dialog.supersedeThreadInput'),
      multiline: true,
      placeholder: t('dialog.supersedeThreadPlaceholder'),
      confirmLabel: t('work.causal.supersedeThread'),
      cancelLabel: t('dialog.actions.cancel'),
    })
    if (!intent?.trim()) return
    setMutatingThreadId(thread.id)
    try {
      await DASHBOARD_API.command(
        `/api/admin/contexts/${encodeURIComponent(contextId)}/threads/${encodeURIComponent(thread.id)}/supersede`,
        'POST',
        {
          expected_revision: thread.revision,
          intent: intent.trim(),
          reason: t('reason.supersedeThreadByUser'),
        },
      )
      await Promise.all([
        loadRuntimeOverview(),
        contextId === selectedContextId
          ? loadSession(selectedSessionId, selectedContextId)
          : Promise.resolve(),
      ])
      setError('')
    } catch (reason) {
      await loadRuntimeOverview().catch(() => {})
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setMutatingThreadId('')
    }
  }

  const controlRuntimeObjective = async (
    objective: RuntimeOverviewObjective,
    action: 'pause' | 'resume' | 'cancel',
  ) => {
    if (principalScopeRef.current) {
      setError(t('header.principalScopeReadOnly'))
      return
    }
    if (pausingObjectiveId || resumingObjectiveId || deletingObjectiveId) return
    if (action === 'cancel') {
      const confirmed = await requestConfirmation({
        title: t('dialog.deleteObjectiveTitle'),
        description: t('dialog.deleteObjectiveBody', { objective: objective.stated_objective }),
        confirmLabel: t('dialog.actions.delete'),
        cancelLabel: t('dialog.actions.cancel'),
        tone: 'danger',
      })
      if (!confirmed) return
    }
    const setBusy =
      action === 'pause'
        ? setPausingObjectiveId
        : action === 'resume'
          ? setResumingObjectiveId
          : setDeletingObjectiveId
    setBusy(objective.id)
    try {
      let response: unknown
      if (action === 'cancel') {
        response = await DASHBOARD_API.command(
          `/api/objectives/${encodeURIComponent(objective.id)}`,
          'DELETE',
          { expected_revision: objective.revision, reason: t('reason.deleteByUser') },
        )
      } else {
        response = await DASHBOARD_API.command(
          `/api/objectives/${encodeURIComponent(objective.id)}/${action}`,
          'POST',
          {
            expected_revision: objective.revision,
            reason: t(action === 'pause' ? 'reason.pauseByUser' : 'reason.resumeByUser'),
          },
        )
      }
      publishObjectiveControl(
        objectiveControlReceipt(objective, action === 'cancel' ? 'delete' : action, response),
      )
      void loadRuntimeOverview().catch((reason) =>
        setError(reason instanceof Error ? reason.message : String(reason)),
      )
      setError('')
    } catch (reason) {
      void loadRuntimeOverview().catch(() => {})
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy('')
    }
  }

  const cancelRuntimeDelegation = async (delegationId: string, task: string) => {
    if (principalScopeRef.current) {
      setError(t('header.principalScopeReadOnly'))
      return
    }
    if (mutatingDelegationId) return
    const confirmed = await requestConfirmation({
      title: t('dialog.cancelDelegationTitle'),
      description: t('dialog.cancelDelegationBody', { task }),
      confirmLabel: t('runtimeMonitor.actions.cancel'),
      cancelLabel: t('dialog.actions.cancel'),
      tone: 'danger',
    })
    if (!confirmed) return
    setMutatingDelegationId(delegationId)
    try {
      await DASHBOARD_API.command(
        `/api/admin/delegations/${encodeURIComponent(delegationId)}/cancel`,
        'POST',
      )
      await Promise.all([loadRuntimeOverview(), loadCatalog()])
      setError('')
    } catch (reason) {
      await loadRuntimeOverview().catch(() => {})
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setMutatingDelegationId('')
    }
  }

  const decideApproval = async (approval: ApprovalRecord, decision: ApprovalDecision) => {
    if (decision === 'deny') {
      const confirmed = await requestConfirmation({
        title: t('dialog.denyApprovalTitle'),
        description: t('dialog.denyApproval'),
        confirmLabel: t('dialog.actions.deny'),
        cancelLabel: t('dialog.actions.cancel'),
        tone: 'danger',
      })
      if (!confirmed) return
    }
    if (decision === 'allow_objective' || decision === 'allow_session') {
      const objective = decision === 'allow_objective'
      const confirmed = await requestConfirmation({
        title: t(objective ? 'dialog.allowObjectiveApprovalTitle' : 'dialog.allowSessionApprovalTitle'),
        description: t(objective ? 'dialog.allowObjectiveApproval' : 'dialog.allowSessionApproval'),
        confirmLabel: t(objective ? 'work.approvals.allowObjective' : 'work.approvals.allowSession'),
        cancelLabel: t('dialog.actions.cancel'),
        tone: 'default',
      })
      if (!confirmed) return
    }
    setDecidingApprovalId(approval.id)
    try {
      await DASHBOARD_API.command(
        `/api/admin/approvals/${encodeURIComponent(approval.id)}`,
        'POST',
        { decision, rationale: t(`reason.approval.${decision}`) },
      )
      await loadSession(selectedSessionId, selectedContextId)
      setError('')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setDecidingApprovalId('')
    }
  }

  const acknowledgeAttention = async (
    key: string,
    sourceKind: string,
    sourceId: string,
    sourceRevision: number,
  ) => {
    if (!selectedContextId || acknowledgingAttentionKey) return
    setAcknowledgingAttentionKey(key)
    try {
      const acknowledgement = await DASHBOARD_API.command<AttentionAcknowledgement>(
        `/api/admin/contexts/${encodeURIComponent(selectedContextId)}/attention/acknowledgements`,
        'POST',
        {
          key,
          source_kind: sourceKind,
          source_id: sourceId,
          source_revision: sourceRevision,
          rationale: t('reason.attentionAcknowledged'),
        },
      )
      setAttentionAcknowledgements(current => [
        acknowledgement,
        ...current.filter(item => item.key !== acknowledgement.key),
      ])
      setError('')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setAcknowledgingAttentionKey('')
    }
  }

  const mutateSchedule = async (
    schedule: ScheduleRecord,
    action: 'pause' | 'resume' | 'reschedule' | 'cancel',
  ) => {
    if (action === 'cancel') {
      const confirmed = await requestConfirmation({
        title: t('dialog.cancelScheduleTitle'),
        description: t('dialog.cancelSchedule'),
        confirmLabel: t('dialog.actions.cancelSchedule'),
        cancelLabel: t('dialog.actions.keep'),
        tone: 'danger',
      })
      if (!confirmed) return
    }
    let notBefore: string | undefined
    let intervalSeconds: number | undefined
    if (action === 'reschedule') {
      const requested = await requestText({
        title: t('work.schedules.reschedule'),
        description: t('dialog.rescheduleAt'),
        inputLabel: t('dialog.rescheduleAt'),
        defaultValue: formatLocalRfc3339(schedule.not_before ?? new Date()),
        confirmLabel: t('dialog.actions.continue'),
        cancelLabel: t('dialog.actions.cancel'),
      })
      if (requested === null) return
      const parsed = new Date(requested)
      if (Number.isNaN(parsed.getTime())) {
        setError(t('errors.invalidScheduleDate'))
        return
      }
      notBefore = parsed.toISOString()
      const interval = await requestText({
        title: t('work.schedules.reschedule'),
        description: t('dialog.rescheduleInterval'),
        inputLabel: t('dialog.rescheduleInterval'),
        defaultValue: schedule.interval_seconds?.toString() ?? '',
        allowEmpty: true,
        placeholder: t('dialog.optional'),
        confirmLabel: t('dialog.actions.save'),
        cancelLabel: t('dialog.actions.cancel'),
      })
      if (interval === null) return
      if (interval.trim()) {
        intervalSeconds = Number(interval)
        if (!Number.isInteger(intervalSeconds) || intervalSeconds <= 0) {
          setError(t('errors.invalidScheduleInterval'))
          return
        }
      }
    }
    setMutatingScheduleId(schedule.id)
    try {
      await DASHBOARD_API.command(
        `/api/admin/schedules/${encodeURIComponent(schedule.id)}`,
        'POST',
        {
          action,
          expected_revision: schedule.revision,
          not_before: notBefore,
          interval_seconds: intervalSeconds,
        },
      )
      await loadSession(selectedSessionId, selectedContextId)
      setError('')
    } catch (reason) {
      // Schedule mutations are revision fenced. Refresh after a conflict so
      // the next action carries the winning revision.
      await loadSession(selectedSessionId, selectedContextId).catch(() => {})
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setMutatingScheduleId('')
    }
  }

  const leadingActivation = composerActivations[0]
  const activationSummary = leadingActivation
    ? summarizeActivation(leadingActivation, sessionEvents, toolTimeline, t).title
    : ''
  const primaryJob = composerJobs.find(item => (
    item.job.status === 'running'
    || item.job.status === 'queued'
    || item.job.status === 'waiting_approval'
  ))
  const primaryJobSummary = primaryJob
    ? summarizeToolCall(primaryJob.job.tool_name, JSON.stringify(primaryJob.job.request), t)
    : undefined
  const failedDelivery = composerThreads.find(item => (
    item.thread.lifecycle === 'completed'
    && item.thread.delivery_status !== 'none'
    && item.thread.delivery_status !== 'delivered'
  ))
  const composerRunningDelegations = runningDelegations.filter(item => (
    item.parent_session_id === selectedSessionId || item.child_session_id === selectedSessionId
  ))
  const taskStrip = composerPendingApprovals[0]
    ? { state: 'waiting', label: t('composer.status.approvalRequired'), summary: composerPendingApprovals[0].justification }
    : composerWaitingUserObjectives[0]
      ? { state: 'waiting', label: t('composer.status.userInputRequired'), summary: composerWaitingUserObjectives[0].stated_objective }
    : failedDelivery
      ? { state: 'blocked', label: t('composer.status.deliveryFailed'), summary: failedDelivery.thread.result_text ?? failedDelivery.thread.id }
      : primaryJob
        ? {
            state: primaryJob.job.status === 'waiting_approval' ? 'waiting' : 'running',
            label: primaryJob.job.status === 'waiting_approval'
              ? primaryJob.approval?.status === 'allowed'
                ? t('composer.status.approvalGranted')
                : primaryJob.approval?.status === 'pending_auto'
                  ? t('composer.status.approvalReviewing')
                  : t('composer.status.approvalStateInvalid')
              : t('composer.status.executing'),
            summary: primaryJobSummary ? `${primaryJobSummary.title} · ${primaryJobSummary.target}` : primaryJob.job.tool_name,
          }
        : composerRunningDelegations[0]
        ? { state: 'running', label: t('composer.status.delegating'), summary: composerRunningDelegations[0].task }
        : composerWaitingCount > 0
          ? { state: 'waiting', label: t('composer.status.running'), summary: composerSchedules[0]?.intent ?? composerRunningObjectives.find(item => item.wait_condition)?.stated_objective ?? t('composer.status.waitingEvent') }
          : composerBlockedObjectives[0]
            ? { state: 'blocked', label: t('composer.status.blocked'), summary: composerBlockedObjectives[0].stated_objective }
            : composerPausedObjectives[0]
              ? { state: 'paused', label: t('composer.status.paused'), summary: composerPausedObjectives[0].stated_objective }
              : composerRunningObjectives[0]
                ? { state: 'active', label: t('composer.status.active'), summary: composerRunningObjectives[0].stated_objective }
                : leadingActivation
                  ? {
                      state: 'running',
                      label: leadingActivation.status === 'queued'
                        ? t('composer.status.waitingRuntimeAdmission')
                        : t('composer.status.modelResponding'),
                      summary: activationSummary,
                    }
                  : { state: 'idle', label: t('composer.status.idle'), summary: t('composer.status.noWork') }
  const latestTurnEvent = !turnPending || pendingTurn === null ? undefined : [...sessionEvents]
    .reverse()
    .find(event => pendingTurn.rootTurnId !== null
      ? event.payload.root_turn_id === pendingTurn.rootTurnId || event.id === pendingTurn.rootTurnId
      : new Date(event.timestamp).getTime() >= pendingTurn.startedAt - 1000)
  const turnStatus = useMemo(() => {
    if (!latestTurnEvent) return t('turnStatus.waiting')
    if (latestTurnEvent.topic === 'runtime/tool_calls_selected') {
      const calls = Array.isArray(latestTurnEvent.payload.calls) ? latestTurnEvent.payload.calls as Array<{ name?: string }> : []
      const names = calls.map(call => call.name).filter((name): name is string => Boolean(name))
      if (names.length === 0) return t('turnStatus.toolCalls', { count: calls.length })
      const shown = names.slice(0, 2).join(', ')
      const extra = names.length > 2 ? ` +${names.length - 2}` : ''
      return t('turnStatus.executingTools', { tools: `${shown}${extra}` })
    }
    if (latestTurnEvent.topic === 'chat/tool_output') {
      return t('turnStatus.toolResult', { tool: String(latestTurnEvent.payload.tool_name ?? t('toolCall.viewArgs')) })
    }
    if (latestTurnEvent.topic === 'runtime/model_attempt_state') return t('turnStatus.modelEval')
    return t('turnStatus.waiting')
  }, [latestTurnEvent, t])

  const currentTheme = accentThemes.find(theme => theme.id === accentTheme)
  const currentLangCode = i18n.language?.startsWith('zh') ? 'ZH' : 'EN'
  const applyEventHistoryFilters = (filters: EventHistoryFilters) => {
    setEventHistoryPage(null)
    setEventHistoryBeforeSequence('')
    setEventHistoryCursorHistory([])
    setEventHistoryFilters(filters)
  }
  const loadOlderEventHistoryPage = () => {
    const next = eventHistoryPage?.next_before_sequence
    if (next === undefined) return
    setEventHistoryCursorHistory(current => [...current, eventHistoryBeforeSequence])
    setEventHistoryBeforeSequence(String(next))
  }
  const loadNewerEventHistoryPage = () => {
    const previous = eventHistoryCursorHistory.at(-1)
    if (previous === undefined) return
    setEventHistoryCursorHistory(current => current.slice(0, -1))
    setEventHistoryBeforeSequence(previous)
  }

  const openDelegationContext = async (delegation: DelegationRecord) => {
    let childSession = sessions.find(session => session.id === delegation.child_session_id)
    let childContext = contexts.find(context => context.id === delegation.child_context_id)
    if (!childSession || !childContext) {
      const [sessionPoint, contextPoint] = await Promise.all([
        readDirectoryPage<SessionRecord>(DASHBOARD_API, 'sessions', {principalId: principalScopeRef.current?.principal.id}, {id: delegation.child_session_id}),
        readDirectoryPage<ContextRecord>(DASHBOARD_API, 'contexts', {}, {id: delegation.child_context_id}),
      ])
      childSession = sessionPoint.items[0]
      childContext = contextPoint.items[0]
      setSessions(before => mergeDirectoryPage(before, sessionPoint.items))
      setContexts(before => mergeDirectoryPage(before, contextPoint.items))
    }
    if (childSession) {
      chooseSession(childSession)
      return
    }
    if (childContext) {
      activateContext(childContext)
      return
    }
    setError(t('errors.delegationContextUnavailable'))
  }

  const renderDialogueActivityDock = () => (
    <DialogueActivityDock
      onReplyQuestion={snapshot => userInputDialogRef.current?.open(snapshot)}
      acceptedQuestionObjectiveIds={acceptedQuestionObjectiveIds}
      onSteerThread={steerThread}
      onSteerObjective={steerObjective}
      open={dialogueActivityOpen}
      visible={dialogueActivityVisible}
      objectives={dialogueActivityObjectives}
      threads={dialogueActivityThreads}
      historyThreads={dialogueActivityHistoryThreads}
      delegations={dialogueActivityDelegations}
      currentSessionId={selectedSessionId}
      expandedThreadId={expandedDialogueThreadId}
      threadDetail={dialogueThreadDetail}
      liveModelAttempts={streamingAttempts}
      showReasoningSummary={showReasoningSummary}
      expandedObjectiveIds={expandedObjectiveIds}
      selectedObjectiveId={selectedObjectiveFilterId}
      currentSessionOnly={dialogueCurrentSessionOnly}
      objectiveTintEnabled={objectiveTintEnabled}
      tintDimension={tintDimension}
      tintStyleFor={tintStyleFor}
      objectiveIdsByThread={objectiveLineage.objectiveIdsByThread}
      pausingObjectiveId={pausingObjectiveId}
      resumingObjectiveId={resumingObjectiveId}
      editingObjectiveId={editingObjectiveId}
      deletingObjectiveId={deletingObjectiveId}
      mutatingThreadId={mutatingThreadId}
      t={t}
      onOpenChange={setDialogueActivityOpen}
      onVisibleChange={setDialogueActivityVisible}
      onThreadToggle={threadId => {
        setExpandedDialogueThreadId(current => current === threadId ? '' : threadId)
        setDialogueThreadDetail(null)
      }}
      onReasoningOpenChange={setShowReasoningSummary}
      onInspectThread={threadId => navigate(threadPath(selectedContextId, threadId))}
      onObjectiveToggle={toggleObjectiveExpanded}
      onObjectiveFilterChange={setSelectedObjectiveFilterId}
      onCurrentSessionOnlyChange={handleDialogueCurrentSessionOnlyChange}
      onObjectiveTintChange={handleObjectiveTintChange}
      onTintDimensionChange={handleTintDimensionChange}
      onPauseObjective={objective => void pauseObjective(objective)}
      onResumeObjective={objective => void resumeObjective(objective)}
      onEditObjective={objective => void editObjective(objective)}
      onDeleteObjective={objective => void deleteObjective(objective)}
      onThreadControl={(thread, action) => void controlThread(thread, action)}
      onOpenDelegationContext={delegation => void openDelegationContext(delegation)}
    />
  )

  const renderContextCatalogOption = (context: ContextRecord) => {
    const isRootContext = selectedAgent?.root_context_id === context.id
    const isMutating = catalogMutationKey.startsWith(`context:${context.id}:`)
    return (
      <div className={`catalog-option ${context.id === selectedContextId ? 'is-current' : ''}`} key={context.id}>
        <button className="catalog-option-main" disabled={isMutating} type="button" onClick={() => activateContext(context)}>
          <i className={`presence ${context.status}`} />
          <span><strong>{context.title}</strong><small>{shortId(context.id, 25)}</small></span>
          <em>{context.id === selectedContextId ? t('header.active').toUpperCase() : ''}</em>
        </button>
        <div className="catalog-option-actions">
          <button type="button" title={t('header.inspectContext')} aria-label={t('header.inspectNamedContext', { title: context.title })} onClick={() => activateContext(context, 'cognition')}><Eye size={13} /></button>
          <button disabled={isMutating} type="button" title={t('header.renameContext')} aria-label={t('header.renameNamedContext', { title: context.title })} onClick={() => void renameContext(context)}><Pencil size={13} /></button>
          <button disabled={isMutating || isRootContext} type="button" title={isRootContext ? t('header.rootContextCannotArchive') : t('header.archiveContext')} aria-label={t('header.archiveNamedContext', { title: context.title })} onClick={() => void archiveContext(context)}><Archive size={13} /></button>
        </div>
      </div>
    )
  }

  const modelOptions = status?.model_options ?? []
  const effectiveSessionModel = selectedSession?.model_alias ?? status?.model
  const selectedModelOption = resolveSelectedModelOption(modelOptions, effectiveSessionModel)
  const reasoningEffortOptions = selectedModelOption?.supported_reasoning_efforts
    ?? (['none', 'low', 'medium', 'high', 'max'] satisfies ReasoningEffortSetting[])
  const selectedReasoningEffort = resolveReasoningEffort(
    reasoningEffortOptions,
    selectedSession?.reasoning_effort ?? status?.reasoning_effort,
  )
  const runtimeModelOption = resolveSelectedModelOption(modelOptions, status?.model)
  const runtimeReasoningEffort = resolveReasoningEffort(
    runtimeModelOption?.supported_reasoning_efforts ?? [],
    status?.reasoning_effort,
  ) ?? status?.reasoning_effort ?? null
  const commentDiscussions=useCommentDiscussions({api:DASHBOARD_API,sessionId:selectedSessionId,principalId:principalScope?.principal.id,actorIdentity:activePrincipalId??'',readOnly:observingForeignPrincipal||!activePrincipalId,model:effectiveSessionModel,reasoning:selectedReasoningEffort,visible:view==='dialogue',connected:wsStatus==='connected',sources:events,title:selectedSession?.title})
  useEffect(()=>{if(view!=='dialogue')commentDiscussions.controller.close()},[view,commentDiscussions.controller])
  const selectedPermissionMode: PermissionModeSetting = isPermissionModeSetting(selectedSession?.permission_mode)
    ? selectedSession.permission_mode
    : selectedSession?.sandbox_mode === 'danger-full-access'
      ? 'full_access'
      : selectedSession?.sandbox_mode === 'workspace-write'
        ? status?.reviewer === 'auto_review'
          ? 'auto_review'
          : status?.reviewer === 'user'
            ? 'request_approval'
            : 'custom'
      : isPermissionModeSetting(status?.permission_mode)
        ? status.permission_mode
        : 'custom'
  const localExecutionTarget = executionTargets.find(target => target.id === 'target-default')
  const selectedExecutionTargetId = selectedSession?.default_target_id === 'target-default'
    ? null
    : selectedSession?.default_target_id ?? null
  const selectedExecutionTarget = selectedExecutionTargetId
    ? executionTargets.find(target => target.id === selectedExecutionTargetId)
    : undefined
  useLayoutEffect(() => {
    cloudSandboxRef.current = cloudSandbox
    sessionsRef.current = sessions
    selectedExecutionTargetIdRef.current = selectedExecutionTargetId
  }, [cloudSandbox, selectedExecutionTargetId, sessions])
  const revokedExecutionNodeIds = useMemo(
    () => new Set(executionNodes.filter(node => node.status === 'revoked').map(node => node.id)),
    [executionNodes],
  )
  const selectableExecutionTargets = filterRevokedEdgeTargets(
    executionTargets,
    revokedExecutionNodeIds,
    selectedExecutionTargetId,
  )
    .filter(target => target.id !== 'target-default')
    .sort((left, right) => {
      const leftStatus = resolveExecutionTargetStatus(left, cloudSandbox, sandboxClockNowMs)
      const rightStatus = resolveExecutionTargetStatus(right, cloudSandbox, sandboxClockNowMs)
      const leftReady = leftStatus === 'online' ? 2 : leftStatus === 'sleeping' ? 1 : 0
      const rightReady = rightStatus === 'online' ? 2 : rightStatus === 'sleeping' ? 1 : 0
      const leftLabel = executionTargetLabels.get(left.id) ?? executionTargetLabel(left)
      const rightLabel = executionTargetLabels.get(right.id) ?? executionTargetLabel(right)
      return (rightReady - leftReady) || leftLabel.localeCompare(rightLabel)
    })
  const inheritedExecutionTargetReady = isLocalExecutionTargetReady(localExecutionTarget)
  const selectedExecutionTargetStatus: ExecutionTargetPresentationStatus = selectedExecutionTarget
    ? resolveExecutionTargetStatus(selectedExecutionTarget, cloudSandbox, sandboxClockNowMs)
    : (!selectedExecutionTargetId && inheritedExecutionTargetReady ? 'online' : 'offline')
  const selectedExecutionTargetWaking = sending && selectedExecutionTargetStatus === 'sleeping'
  const sandboxIdleMinutes = Math.max(1, Math.round((cloudSandbox?.idleSleepMs ?? 600_000) / 60_000))
  const hasConnectedUserExecutionTarget = selectableExecutionTargets.some(
    target => resolveExecutionTargetStatus(target, cloudSandbox, sandboxClockNowMs) !== 'offline',
  )
  const executionTargetNeedsOnboarding = !selectedExecutionTargetId
    && !inheritedExecutionTargetReady
    && !hasConnectedUserExecutionTarget
  const contextBudgetModelLabel = resolveSelectedModelOption(
    modelOptions,
    selectedBudget?.model,
  )?.label
  const cognitiveCoordinationHealthyPeers = cognitiveCoordinationStatus?.peers.filter(peer => peer.healthy).length ?? 0
  const cognitiveCoordinationHasFailedPeers = cognitiveCoordinationStatus?.peers.some(peer => !peer.healthy) ?? false
  const cognitiveCoordinationNetworkAvailable = cognitiveCoordination?.feature?.available
    || cognitiveCoordinationStatus?.available

  return (
    <main className="page-shell" data-accent={accentTheme} data-color-mode={resolvedAppearanceMode}>
      <section className={`morphz-shell ${immersiveMode ? 'is-immersive' : ''}`} data-accent={accentTheme} data-view={view}>
        <header className="runtime-header">
          <button
            className="brand"
            type="button"
            title={`${t('header.machineTagline')} · ${t('header.agentLabel', { title: selectedAgent?.title ?? (selectedAgentId || 'default') })}`}
            onClick={() => navigate('/')}
          >
            <BrandMark />
            <span><strong>Morphz</strong><small>{t('header.machineTagline')}</small></span>
          </button>

          <div className="identity-trail">
            <div className="context-selector" ref={contextSelectorRef}>
              <button className={`identity-chip context-chip ${view === 'cognition' ? 'is-active' : ''} ${!selectedContext ? 'unset' : ''}`} type="button" onClick={() => setContextMenuOpen(open => !open)}>
                <small>{t('header.context').toUpperCase()}</small>
                <strong>{selectedContext?.title ?? (selectedContextId || t('header.noContext'))}</strong>
                <span>{t('common.shared')} · r{contextOverview?.mind_revision ?? contextView?.state.version ?? 0}</span>
                <ChevronDown size={13} />
              </button>
              {contextMenuOpen && (
                <div className="session-popover context-popover">
                  <header>
                    <strong>{t('header.contextCount', { count: visibleContexts.length })}</strong>
                    <button type="button" onClick={() => void createContext()} disabled={creatingContext}>
                      <Plus size={13} />{creatingContext ? t('header.creatingContext') : t('header.createContext')}
                    </button>
                  </header>
                  <div className="session-options">
                    {userVisibleContexts.map(renderContextCatalogOption)}
                    {agentVisibleContexts.length > 0 && (
                      <details
                        className="catalog-context-group"
                        open={agentContextsOpen}
                        onToggle={event => setAgentContextsOpen(event.currentTarget.open)}
                      >
                        <summary>
                          <span><GitBranch size={12} />{t('header.agentContexts')}</span>
                          <b>{agentVisibleContexts.length}</b>
                          <ChevronDown size={12} />
                        </summary>
                        <div className="catalog-context-group-list">
                          {agentVisibleContexts.map(renderContextCatalogOption)}
                        </div>
                      </details>
                    )}
                    {directoryCursors.contexts && <button className="history-more" type="button" disabled={directoryBusy} onClick={() => void loadMoreDirectory('contexts')}>{t('header.loadMorePrincipals')}</button>}
                    {visibleContexts.length === 0 && <div className="catalog-empty">{t('header.noVisibleContexts')}</div>}
                  </div>
                </div>
              )}
            </div>
            <span className="trail-separator">/</span>
            <div className="session-selector" ref={sessionSelectorRef}>
              <button className={`identity-chip session-chip ${!selectedSession ? 'unset' : ''}`} type="button" onClick={() => setSessionMenuOpen(open => !open)}>
                <small>{t('header.session').toUpperCase()}</small>
                <strong>{selectedSession?.title ?? (selectedSessionId || t('header.noSession'))}</strong>
                <span>{statusLabel(selectedSession?.attention_state ?? 'active', t)} · {shortId(selectedSessionId, 11)}</span>
                <ChevronDown size={13} />
              </button>
              {sessionMenuOpen && (
                <div className="session-popover">
                  <header>
                    <strong>{t('header.sessionCount', { count: visibleSessions.length })}</strong>
                    <button type="button" onClick={() => void createSession()} disabled={creatingSession || !selectedContextId || observingForeignPrincipal}>
                      <Plus size={13} />{creatingSession ? t('header.creatingSession') : t('header.createSession')}
                    </button>
                  </header>
                  <div className="session-options">
                    {visibleSessions.map(session => {
                      const isMutating = catalogMutationKey.startsWith(`session:${session.id}:`)
                      return <div className={`catalog-option ${session.id === selectedSessionId ? 'is-current' : ''}`} key={session.id}>
                        <button className="catalog-option-main" disabled={isMutating} type="button" onClick={() => chooseSession(session)}>
                          <i className={`presence ${session.attention_state ?? 'active'}`} />
                          <span><strong>{session.title}</strong><small>{shortId(session.id, 25)} · {formatAgo(session.last_activity_at, t)}</small></span>
                          <em>{session.id === selectedSessionId ? t('header.active').toUpperCase() : statusLabel(session.attention_state ?? 'resident', t).toUpperCase()}</em>
                        </button>
                        <div className="catalog-option-actions">
                          <button disabled={isMutating || observingForeignPrincipal} type="button" title={t('header.renameSession')} aria-label={t('header.renameNamedSession', { title: session.title })} onClick={() => void renameSession(session)}><Pencil size={13} /></button>
                          <button disabled={isMutating || observingForeignPrincipal} type="button" title={t('header.archiveSession')} aria-label={t('header.archiveNamedSession', { title: session.title })} onClick={() => void archiveSession(session)}><Archive size={13} /></button>
                        </div>
                      </div>
                    })}
                    {directoryCursors.sessions && <button className="history-more" type="button" disabled={directoryBusy} onClick={() => void loadMoreDirectory('sessions')}>{t('header.loadMorePrincipals')}</button>}
                    {visibleSessions.length === 0 && <div className="catalog-empty">{t('header.noVisibleSessions')}</div>}
                  </div>
                </div>
              )}
            </div>
            <span className="trail-separator">/</span>
            <div className="principal-selector" ref={principalSelectorRef}>
              <button
                className={`identity-chip principal-chip ${activePrincipalId ? '' : 'unset'} ${principalScope ? 'is-observing' : ''}`}
                type="button"
                aria-label={t('header.principalDirectory')}
                aria-expanded={principalMenuOpen}
                title={t('header.principalDirectory')}
                onClick={() => setPrincipalMenuOpen(open => !open)}
              >
                <UserRound className="principal-directory-icon" size={14} />
                <small>{t('header.principal').toUpperCase()}</small>
                <strong>{activePrincipalId ? shortId(activePrincipalId, 26) : t('header.noPrincipal')}</strong>
                <span>{principalScope ? t('header.observingPrincipal') : t('header.runtimeVerified')}</span>
                <ChevronDown size={13} />
              </button>
              {principalMenuOpen && (
                <div className="session-popover principal-popover">
                  <header>
                    <strong>{t('header.principalDirectory')}</strong>
                    {principalScope && (
                      <button type="button" onClick={() => void clearPrincipalScope()}>
                        <ArrowLeft size={13} />{t('header.returnToOperator')}
                      </button>
                    )}
                  </header>
                  <div className="principal-search">
                    <Search size={14} />
                    <input
                      autoFocus
                      type="search"
                      value={principalSearchQuery}
                      placeholder={t('header.searchPrincipalPlaceholder')}
                      aria-label={t('header.searchPrincipals')}
                      onChange={event => setPrincipalSearchQuery(event.target.value)}
                    />
                    {principalSearchBusy && <LoaderCircle size={13} className="spin" />}
                  </div>
                  <div className="principal-results">
                    {!principalSearchBusy && principalSearchEntries.length === 0 && (
                      <p>{t(principalSearchQuery.trim()
                        ? 'header.noPrincipalMatches'
                        : 'header.noKnownPrincipals')}</p>
                    )}
                    {principalSearchEntries.map(entry => (
                      <button
                        className={entry.principal.id === activePrincipalId ? 'is-current' : ''}
                        type="button"
                        key={entry.principal.id}
                        onClick={() => void observePrincipal(entry)}
                      >
                        <i className="presence active" />
                        <span>
                          <strong>{entry.principal.display_name || entry.principal.id}</strong>
                          <small>{entry.principal.id} · {entry.principal.provider_id}</small>
                        </span>
                        <em>
                          {t('header.principalSessionSummary', {
                            sessions: entry.active_session_count,
                            contexts: entry.context_count,
                          })}
                        </em>
                      </button>
                    ))}
                    {principalSearchCursor && (
                      <button
                        className="principal-load-more"
                        type="button"
                        disabled={principalSearchBusy}
                        onClick={() => void searchPrincipalDirectory(
                          principalSearchQuery.trim(),
                          principalSearchCursor,
                          true,
                        )}
                      >
                        {t('header.loadMorePrincipals')}
                      </button>
                    )}
                  </div>
                  <footer>
                    {t(status?.identity_mode === 'default'
                      ? 'header.defaultIdentityModeHint'
                      : status?.identity_mode === 'trusted-gateway'
                        ? 'header.trustedGatewayIdentityModeHint'
                        : 'header.operatorReadOnlyHint')}
                  </footer>
                </div>
              )}
            </div>
          </div>

          <div className="runtime-side">
            <div className="cognitive-coordination-selector">
              <button
                className={`theme-button coordination-context-button ${cognitiveCoordination?.enabled ? 'is-active' : ''}`}
                type="button"
                aria-pressed={cognitiveCoordination?.enabled ?? false}
                disabled={!selectedContextId || !cognitiveCoordination || changingCognitiveCoordination
                  || (!cognitiveCoordination.enabled && !cognitiveCoordination.feature?.available)}
                title={cognitiveCoordination?.feature?.available
                  ? t(cognitiveCoordination.enabled
                    ? 'cognitiveCoordination.disableHint'
                    : 'cognitiveCoordination.enableHint')
                  : t('cognitiveCoordination.unavailable')}
                onClick={() => void toggleCognitiveCoordination()}
              >
                {changingCognitiveCoordination
                  ? <LoaderCircle className="is-spinning" size={15} />
                  : <Brain size={15} />}
                <span>{t('cognitiveCoordination.short')}</span>
              </button>
            </div>
            {cognitiveCoordinationNetworkAvailable && (
              <div className="coordination-network-selector" ref={cognitiveCoordinationNetworkRef}>
                <button
                  className={`theme-button coordination-health-button ${cognitiveCoordinationStatusError || cognitiveCoordinationHasFailedPeers ? 'has-error' : ''}`}
                  type="button"
                  aria-expanded={cognitiveCoordinationStatusOpen}
                  title={t('cognitiveCoordination.peerStatus')}
                  onClick={() => {
                    setCognitiveCoordinationStatusOpen(open => !open)
                    if (!cognitiveCoordinationStatus) void loadCognitiveCoordinationStatus()
                  }}
                >
                  {loadingCognitiveCoordinationStatus
                    ? <LoaderCircle className="is-spinning" size={15} />
                    : <Radio size={15} />}
                  <span>{t('cognitiveCoordination.networkShort')}</span>
                  <em>{cognitiveCoordinationStatusError || cognitiveCoordinationHasFailedPeers
                    ? '!'
                    : cognitiveCoordinationStatus == null ? '—' : cognitiveCoordinationHealthyPeers}</em>
                </button>
                {cognitiveCoordinationStatusOpen && (
                  <div
                    className="coordination-status-popover"
                    popover="auto"
                    ref={cognitiveCoordinationPopoverRef}
                    onToggle={event => setCognitiveCoordinationStatusOpen(event.currentTarget.matches(':popover-open'))}
                  >
                    <header>
                      <span>
                        <small>{t('cognitiveCoordination.network')}</small>
                        <strong>{cognitiveCoordinationStatus?.local?.participant.authority_id ?? t('cognitiveCoordination.notConfigured')}</strong>
                        <em>{cognitiveCoordinationStatus?.local?.participant.default_model.route ?? '—'}</em>
                      </span>
                      <button type="button" aria-label={t('common.close')} onClick={() => setCognitiveCoordinationStatusOpen(false)}><X size={12} /></button>
                    </header>
                    <p>{t('cognitiveCoordination.networkHint')}</p>
                    <div className="coordination-peer-list">
                      {(cognitiveCoordinationStatus?.peers ?? []).map(peer => (
                        <article
                          className={peer.healthy ? 'is-healthy' : 'is-offline'}
                          key={`${peer.authority_id}:${peer.base_url}`}
                          title={peer.healthy
                            ? undefined
                            : peer.latency_ms == null
                              ? peer.error ?? t('cognitiveCoordination.probeFailed')
                              : `${peer.error ?? t('cognitiveCoordination.probeFailed')} · ${t('cognitiveCoordination.probeFailureDuration', { duration: `${peer.latency_ms} ms` })}`}
                        >
                          <span className="coordination-peer-state" />
                          <span>
                            <strong>{peer.authority_id}</strong>
                            <small>{peer.participant?.default_model.route ?? peer.error ?? peer.base_url}</small>
                          </span>
                          <em>{peer.healthy
                            ? peer.latency_ms == null ? '—' : `${peer.latency_ms} ms`
                            : t('cognitiveCoordination.probeFailed')}</em>
                        </article>
                      ))}
                      {cognitiveCoordinationStatusError && (
                        <small className="coordination-peer-error">{cognitiveCoordinationStatusError}</small>
                      )}
                      {cognitiveCoordinationStatus && cognitiveCoordinationStatus.peers.length === 0 && (
                        <small className="coordination-peer-empty">{t('cognitiveCoordination.noPeers')}</small>
                      )}
                    </div>
                    <section className="coordination-assignment-section">
                      <header>
                        <strong>{t('cognitiveCoordination.assignments')}</strong>
                        <small>{cognitiveCoordinationStatus?.assignments?.length ?? 0}</small>
                      </header>
                      <div className="coordination-assignment-list">
                        {(cognitiveCoordinationStatus?.assignments ?? []).slice(0, 8).map(assignment => (
                          <article
                            className={`is-${assignment.status}`}
                            key={assignment.id}
                            title={assignment.status_reason ?? assignment.external_id}
                          >
                            <span className="coordination-assignment-state" />
                            <span>
                              <strong>{assignment.summary}</strong>
                              <small>
                                {t(`cognitiveCoordination.assignmentRoles.${assignment.role}`, { defaultValue: assignment.role })}
                                {' · '}
                                {assignment.counterparty_id ?? assignment.session_id}
                              </small>
                            </span>
                            <em>{t(`cognitiveCoordination.assignmentStatuses.${assignment.status}`)}</em>
                          </article>
                        ))}
                        {cognitiveCoordinationStatus && (cognitiveCoordinationStatus.assignments?.length ?? 0) === 0 && (
                          <small className="coordination-assignment-empty">{t('cognitiveCoordination.noAssignments')}</small>
                        )}
                      </div>
                    </section>
                    <footer>
                      <small>{t('cognitiveCoordination.localStatus', {
                        count: cognitiveCoordinationStatus?.local?.participant.capabilities.length ?? 0,
                        active: cognitiveCoordinationStatus?.active_assignments ?? 0,
                      })}</small>
                      <button type="button" disabled={loadingCognitiveCoordinationStatus} onClick={() => void loadCognitiveCoordinationStatus()}>
                        <RefreshCw className={loadingCognitiveCoordinationStatus ? 'is-spinning' : ''} size={11} />
                        {t('cognitiveCoordination.refresh')}
                      </button>
                    </footer>
                  </div>
                )}
              </div>
            )}
            <div className="theme-selector" ref={themeSelectorRef}>
              <button className="theme-button" type="button" aria-label={t('theme.title')} aria-expanded={themeMenuOpen} title={t('theme.title')} onClick={() => setThemeMenuOpen(open => !open)}>
                <Palette size={15} />
                <span>{currentTheme ? t(currentTheme.labelKey) : ''}</span>
                <ChevronDown size={12} />
              </button>
              {themeMenuOpen && (
                <div className="theme-popover">
                  <header><span>{t('theme.title').toUpperCase()}</span></header>
                  <div className="appearance-mode-selector" role="group" aria-label={t('theme.appearance.title')}>
                    <button className={appearanceMode === 'system' ? 'is-selected' : ''} type="button" onClick={() => setAppearanceMode('system')} title={t('theme.appearance.systemHint')}><Monitor size={13} /><span>{t('theme.appearance.system')}</span></button>
                    <button className={appearanceMode === 'dark' ? 'is-selected' : ''} type="button" onClick={() => setAppearanceMode('dark')}><Moon size={13} /><span>{t('theme.appearance.dark')}</span></button>
                    <button className={appearanceMode === 'light' ? 'is-selected' : ''} type="button" onClick={() => setAppearanceMode('light')}><Sun size={13} /><span>{t('theme.appearance.light')}</span></button>
                  </div>
                  {accentThemes.map(theme => (
                    <button className={theme.id === accentTheme ? 'is-selected' : ''} key={theme.id} type="button" onClick={() => { setAccentTheme(theme.id); setThemeMenuOpen(false) }}>
                      <i className={`theme-swatch ${theme.id}`} />
                      <span><strong>{t(theme.labelKey)}</strong><small>{t(theme.descKey)}</small></span>
                      <em>{theme.id === accentTheme ? t('header.active').toUpperCase() : ''}</em>
                    </button>
                  ))}
                </div>
              )}
            </div>
            <button
              className={`theme-button reasoning-summary-toggle ${showReasoningSummary ? 'is-active' : ''}`}
              type="button"
              aria-pressed={showReasoningSummary}
              title={t('reasoningSummary.toggleTitle')}
              onClick={() => setShowReasoningSummary(current => !current)}
            >
              <FileText size={15} />
              <span>{t('reasoningSummary.toggle')}</span>
            </button>
            {responseAnnotationsMode !== null && (
              <button
                className={`theme-button response-annotations-toggle ${responseAnnotationsMode === 'on' ? 'is-active' : ''}`}
                type="button"
                aria-pressed={responseAnnotationsMode === 'on'}
                aria-label={t('annotations.toggleLabel')}
                title={t('annotations.toggleHint')}
                disabled={changingResponseAnnotations}
                onClick={() => void toggleResponseAnnotations()}
              >
                <MessageSquareText size={15} />
                <span>{t('annotations.toggle')}</span>
              </button>
            )}
            <button
              className={`theme-button global-attention ${globalAttentionCount > 0 ? 'has-attention' : ''}`}
              type="button"
              title={t('header.globalAttention')}
              onClick={() => setView('runtime')}
            >
              <Bell size={15} />
              <span>{t('header.attention')}</span>
              {globalAttentionCount > 0 && <em>{globalAttentionCount}</em>}
            </button>
            <button
              className="theme-button language-toggle"
              type="button"
              title={t('language.toggle')}
              onClick={() => {
                const language = nextDashboardLanguage(i18n.language)
                persistDashboardLanguage(language)
                void i18n.changeLanguage(language)
              }}
            >
              <Globe size={15} />
              <span>{currentLangCode}</span>
            </button>
          </div>
        </header>

        <div className="runtime-navigation-row">
          <nav className="runtime-navigation" aria-label={t('navigation.label')}>
            <button className={view === 'overview' && !route.contextId ? 'is-active' : ''} type="button" aria-label={t('navigation.overview')} title={t('navigation.overview')} onClick={() => navigate('/')} aria-current={view === 'overview' && !route.contextId ? 'page' : undefined}>
              <CircleDot size={14} /><span>{t('navigation.overview')}</span>
            </button>
            <button className={view === 'dialogue' ? 'is-active' : ''} type="button" aria-label={t('navigation.dialogue')} title={t('navigation.dialogue')} disabled={!selectedSessionId} onClick={() => setView('dialogue')} aria-current={view === 'dialogue' ? 'page' : undefined}>
              <MessageSquare size={14} /><span>{t('navigation.dialogue')}</span>
            </button>
            <button className={view === 'scheduler' ? 'is-active' : ''} type="button" aria-label={t('navigation.scheduler')} title={t('navigation.scheduler')} disabled={!selectedContextId} onClick={() => setView('scheduler')} aria-current={view === 'scheduler' ? 'page' : undefined}>
              <GitBranch size={14} /><span>{t('navigation.scheduler')}</span>{attentionCount > 0 && <em>{attentionCount}</em>}
            </button>
            <button className={view === 'cognition' ? 'is-active' : ''} type="button" aria-label={t('navigation.cognition')} title={t('navigation.cognition')} disabled={!selectedContextId} onClick={() => setView('cognition')} aria-current={view === 'cognition' ? 'page' : undefined}>
              <Brain size={14} /><span>{t('navigation.cognition')}</span>
            </button>
            <button className={view === 'events' ? 'is-active' : ''} type="button" aria-label={t('navigation.events')} title={t('navigation.events')} disabled={!selectedContextId} onClick={() => setView('events')} aria-current={view === 'events' ? 'page' : undefined}>
              <Database size={14} /><span>{t('navigation.events')}</span>
            </button>
            <button className={view === 'runtime' ? 'is-active' : ''} type="button" aria-label={t('navigation.runtime')} title={t('navigation.runtime')} onClick={() => setView('runtime')} aria-current={view === 'runtime' ? 'page' : undefined}>
              <Radio size={14} /><span>{t('navigation.runtime')}</span>
            </button>
            <button className={view === 'credentials' ? 'is-active' : ''} type="button" aria-label={t('navigation.credentials')} title={t('navigation.credentials')} onClick={() => setView('credentials')} aria-current={view === 'credentials' ? 'page' : undefined}>
              <KeyRound size={14} /><span>{t('navigation.credentials')}</span>
            </button>
            <button className={view === 'providers' ? 'is-active' : ''} type="button" aria-label={t('navigation.providers')} title={t('navigation.providers')} onClick={() => setView('providers')} aria-current={view === 'providers' ? 'page' : undefined}>
              <Router size={14} /><span>{t('navigation.providers')}</span>
            </button>
          </nav>
          <div className="navigation-page-toolbar">
            {view === 'dialogue' && selectedSessionId && (
              <div className="conversation-toolbar">
              <div className="conversation-toolbar-session" ref={conversationSessionSelectorRef}>
                <button
                  className="conversation-toolbar-title"
                  type="button"
                  aria-expanded={conversationSessionMenuOpen}
                  title={selectedSession?.title ?? selectedSessionId}
                  onClick={() => setConversationSessionMenuOpen(open => !open)}
                >
                  <MessageSquare size={12} />
                  <span>{t('conversation.heading', { title: selectedSession?.title ?? shortId(selectedSessionId) })}</span>
                  <ChevronDown size={11} />
                </button>
                {conversationSessionMenuOpen && (
                  <div className="session-popover conversation-session-popover">
                    <header>
                      <strong>{t('header.sessionCount', { count: visibleSessions.length })}</strong>
                      <button
                        type="button"
                        onClick={() => {
                          setConversationSessionMenuOpen(false)
                          void createSession()
                        }}
                        disabled={creatingSession || !selectedContextId}
                      >
                        <Plus size={13} />{creatingSession ? t('header.creatingSession') : t('header.createSession')}
                      </button>
                    </header>
                    <div className="session-options">
                      {visibleSessions.map(session => (
                        <div className={`catalog-option ${session.id === selectedSessionId ? 'is-current' : ''}`} key={session.id}>
                          <button className="catalog-option-main" type="button" onClick={() => chooseSession(session)}>
                            <i className={`presence ${session.attention_state ?? 'active'}`} />
                            <span>
                              <strong>{session.title}</strong>
                              <small>{shortId(session.id, 25)} · {formatAgo(session.last_activity_at, t)}</small>
                            </span>
                            <em>{session.id === selectedSessionId ? t('header.active').toUpperCase() : ''}</em>
                          </button>
                        </div>
                      ))}
                      {directoryCursors.sessions && <button className="history-more" type="button" disabled={directoryBusy} onClick={() => void loadMoreDirectory('sessions')}>{t('header.loadMorePrincipals')}</button>}
                    {visibleSessions.length === 0 && <div className="catalog-empty">{t('header.noVisibleSessions')}</div>}
                    </div>
                  </div>
                )}
              </div>
              <div className="conversation-history-search">
                <form onSubmit={event => { event.preventDefault(); void searchDialogueHistory() }}>
                  <button type="submit" disabled={dialogueSearchBusy || !dialogueSearchQuery.trim()} title={t('conversation.search.action')} aria-label={t('conversation.search.action')}>
                    {dialogueSearchBusy ? <LoaderCircle className="spinning" size={13} /> : <Search size={13} />}
                  </button>
                  <input
                    type="search"
                    value={dialogueSearchQuery}
                    placeholder={t('conversation.search.placeholder')}
                    aria-label={t('conversation.search.placeholder')}
                    onFocus={() => { if (dialogueSearchSubmitted) setDialogueSearchOpen(true) }}
                    onChange={event => {
                      setDialogueSearchQuery(event.target.value)
                      setDialogueSearchSubmitted(false)
                      setDialogueSearchOpen(false)
                    }}
                  />
                  {dialogueSearchQuery && (
                    <button
                      type="button"
                      title={t('conversation.search.clear')}
                      aria-label={t('conversation.search.clear')}
                      onClick={() => {
                        setDialogueSearchQuery('')
                        setDialogueSearchMatches([])
                        setDialogueSearchSubmitted(false)
                        setDialogueSearchOpen(false)
                      }}
                    >
                      <X size={12} />
                    </button>
                  )}
                </form>
                {dialogueSearchOpen && dialogueSearchSubmitted && (
                  <div className="conversation-history-results" role="dialog" aria-label={t('conversation.search.results')}>
                    <header>
                      <span>
                        <strong>{t('conversation.search.results')}</strong>
                        <small>{t('conversation.search.scope')}</small>
                      </span>
                      <button type="button" title={t('conversation.search.close')} aria-label={t('conversation.search.close')} onClick={() => setDialogueSearchOpen(false)}><X size={13} /></button>
                    </header>
                    {dialogueSearchMatches.length === 0 ? (
                      <div className="conversation-history-empty"><Search size={17} /><span>{t('conversation.search.empty')}</span></div>
                    ) : (
                      <div className="conversation-history-result-list">
                        {dialogueSearchMatches.map(hit => (
                          <button key={hit.event_id} type="button" onClick={() => openDialogueSearchHit(hit)}>
                            <span>
                              <b>{t(`conversation.search.kind.${hit.kind}`)}</b>
                              <code>{sessions.find(session => session.id === hit.session_id)?.title ?? shortId(hit.session_id, 22)}</code>
                              <code>{formatTime(hit.timestamp, i18n.language)}</code>
                              {hit.retired && <em>{t('mindView.retired')}</em>}
                            </span>
                            <p>{hit.preview || t('conversation.noText')}</p>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
              <div className="conversation-layout-switch" role="group" aria-label={t('conversation.layout.title')}>
                <button
                  className={conversationLayout === 'merged' ? 'is-active' : ''}
                  type="button"
                  title={t('conversation.layout.mergedHint')}
                  aria-pressed={conversationLayout === 'merged'}
                  onClick={() => setConversationLayout('merged')}
                >
                  <ListTree size={13} /> <span>{t('conversation.layout.merged')}</span>
                </button>
                <button
                  className={conversationLayout === 'split' ? 'is-active' : ''}
                  type="button"
                  title={t('conversation.layout.splitHint')}
                  aria-pressed={conversationLayout === 'split'}
                  onClick={() => setConversationLayout('split')}
                >
                  <Columns2 size={13} /> <span>{t('conversation.layout.split')}</span>
                </button>
              </div>
              </div>
            )}
          </div>
          <div className="immersive-controls">
            <button
              className={`immersive-toggle ${immersiveMode ? 'is-active' : ''}`}
              type="button"
              aria-pressed={immersiveMode}
              title={immersiveMode ? t('header.exitImmersive') : t('header.enterImmersive')}
              aria-label={immersiveMode ? t('header.exitImmersive') : t('header.enterImmersive')}
              onClick={() => setImmersiveMode(value => !value)}
            >
              {immersiveMode ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
            </button>
          </div>
        </div>

        <div
          className="view-frame"
          ref={viewFrameRef}
          onScroll={event => {
            if (view === 'dialogue' && conversationLayout === 'merged') {
              handleConversationScroll('merged', event.currentTarget)
            }
          }}
          onWheel={event => {
            if (view === 'dialogue' && conversationLayout === 'merged' && event.deltaY < 0 && event.currentTarget.scrollTop < 80) {
              void loadOlderConversationEvents('merged', event.currentTarget)
            }
          }}
        >
          {!catalogReady && (
            <div className="runtime-initial-loading" role="status" aria-live="polite">
              <LoaderCircle size={18} />
              <span><strong>{t('runtime.loading')}</strong><small>{t('runtime.loadingHint')}</small></span>
            </div>
          )}
          {view === 'overview' && !route.contextId && (
            <RuntimeOverviewPage
              overview={runtimeOverview}
              loading={runtimeOverviewLoading}
              error={runtimeOverviewError}
              onRefresh={() => void loadRuntimeOverview()}
              onOpenContext={contextId => {
                setSelectedContextId(contextId)
                navigate(dashboardPath('overview', contextId))
              }}
              onOpenSession={(contextId, sessionId) => {
                const session = sessions.find(item => item.id === sessionId)
                if (session) setSelectedAgentId(session.agent_id)
                setSelectedContextId(contextId)
                setSelectedSessionId(sessionId)
                navigate(dashboardPath('dialogue', contextId, sessionId))
              }}
              onExpandSessions={expandRuntimeOverviewSessions}
              modelOptions={status?.model_options ?? []}
              runtimeDefaultModel={status?.model ?? ''}
              onChangeSessionModel={persistSessionModel}
              onChangeSessionContextSharing={persistSessionContextSharing}
            />
          )}
          {view === 'overview' && Boolean(route.contextId) && (
            <OverviewPage
              contextTitle={contextOverview?.context.title ?? selectedContext?.title}
              sessionTitle={selectedSession?.title}
              sessionCount={contextOverview?.sessions.length ?? visibleSessions.length}
              mindRevision={contextOverview?.mind_revision ?? contextView?.state.version ?? 0}
              frames={contextOverview ? {
                active: contextOverview.active_frames,
                retiring: contextOverview.retiring_frames,
                retired: contextOverview.retired_items,
              } : { active: activeFrameCount, retiring: retiringFrameCount, retired: retired.size }}
              scheduling={{
                openThreads: contextOverview?.scheduler.open_threads ?? schedulerSnapshot?.summary.open_threads ?? 0,
                pendingSignals: contextOverview?.scheduler.pending_signals ?? schedulerSnapshot?.summary.pending_signals ?? 0,
                activeSchedules: contextOverview?.scheduler.active_schedules ?? schedulerSnapshot?.summary.active_schedules ?? 0,
              }}
              execution={{
                activeJobs: contextOverview?.scheduler.active_jobs ?? schedulerSnapshot?.summary.active_jobs ?? 0,
                activeActivations: activeWorkCount,
                pendingApprovals: pendingApprovals.length,
              }}
              attention={{
                approvals: pendingApprovals.length,
                failedJobs: failedSchedulerJobs.length,
                failedDeliveries: failedDeliveries.length,
                inactiveObjectives: contextOverview ? (contextOverview.objective_status_counts.blocked ?? 0) : blockedObjectives.length,
                waitingUser: waitingUserObjectives.length,
              }}
              activities={schedulerThreads
                .filter(item => item.phase !== 'idle' || (item.thread.lifecycle === 'open' && item.thread.control_state === 'paused'))
                .sort((left, right) => right.thread.updated_at.localeCompare(left.thread.updated_at))
                .slice(0, 8)
                .map(snapshot => ({
                  id: snapshot.thread.id,
                  displayId: shortId(snapshot.thread.id, 28),
                  kind: threadKindLabel(snapshot.thread.kind, t),
                  phase: snapshot.phase,
                  phaseLabel: statusLabel(snapshot.phase, t),
                  executor: snapshot.thread.executor_kind,
                  updatedAgo: formatAgo(snapshot.thread.updated_at, t),
                  thread: snapshot.thread,
                }))}
              canRefresh={Boolean(selectedContextId)}
              mutatingThreadId={mutatingThreadId}
              onRefresh={() => void loadOverview(selectedContextId, selectedSessionId)}
              onNavigate={setView}
              onOpenMind={() => selectCognitionView('mind')}
              onThreadControl={(thread, action) => void controlThread(thread, action)}
            />
          )}

          <section
            className={`conversation-view ${showDialogueActivity ? 'has-activity' : ''} layout-${conversationLayout} mobile-lane-${conversationMobileLane}`}
            hidden={view !== 'dialogue'}
          >
              {showDialogueActivity && renderDialogueActivityDock()}
              {conversationLayout === 'split' && (
                <div className="conversation-mobile-lane-switch" role="tablist" aria-label={t('conversation.layout.mobileTitle')}>
                  <button
                    className={conversationMobileLane === 'dialogue' ? 'is-active' : ''}
                    type="button"
                    role="tab"
                    aria-selected={conversationMobileLane === 'dialogue'}
                    onClick={() => setConversationMobileLane('dialogue')}
                  >
                    <MessageSquare size={13} />{t('conversation.layout.dialogueLane')}
                  </button>
                  <button
                    className={conversationMobileLane === 'execution' ? 'is-active' : ''}
                    type="button"
                    role="tab"
                    aria-selected={conversationMobileLane === 'execution'}
                    onClick={() => setConversationMobileLane('execution')}
                  >
                    <GitBranch size={13} />{t('conversation.layout.executionLane')}
                    {(visibleExecutionOutputEvents.length + executionOutputStreamingAttempts.length) > 0 && (
                      <em>{visibleExecutionOutputEvents.length + executionOutputStreamingAttempts.length}</em>
                    )}
                  </button>
                </div>
              )}
              <div className="conversation-lanes">
                <div
                  className="conversation-dialogue-lane"
                  ref={conversationLaneRef}
                  onScroll={event => {
                    if (conversationLayout === 'split') handleConversationScroll('dialogue', event.currentTarget)
                  }}
                  onWheel={event => {
                    if (conversationLayout === 'split' && event.deltaY < 0 && event.currentTarget.scrollTop < 80) {
                      void loadOlderConversationEvents('dialogue', event.currentTarget)
                    }
                  }}
                >
              <div className="message-list" ref={conversationMessageListRef}>
                {sessionEventsError?.sessionId === selectedSessionId && (
                  <ConversationReadError message={sessionEventsError.message} onRetry={() => void loadSession(selectedSessionId, selectedContextId)} />
                )}
                {eventsSessionId === selectedSessionId && sessionEventsError?.sessionId !== selectedSessionId && visibleDialogueTimeline.length === 0 && dialogueStreamingAttempts.length === 0 && (
                  <div className="empty-state conversation-empty">
                    <div className="empty-icon"><MessageSquare size={28} /></div>
                    <strong>{t('conversation.emptyTitle')}</strong>
                    <span dangerouslySetInnerHTML={{ __html: t('conversation.emptyDescription') }} />
                    <button className="empty-action" type="button" onClick={() => { const ta = document.querySelector('.composer textarea') as HTMLTextAreaElement | null; ta?.focus() }}>
                      <Send size={13} /> {t('conversation.startChat')}
                    </button>
                  </div>
                )}
                {(dialogueHiddenEventCount > 0 || eventHistoryCursor !== null) && (
                  <button
                    className="history-hint"
                    type="button"
                    disabled={loadingOlderEvents}
                    onClick={event => {
                      const container = conversationLayout === 'split'
                        ? conversationLaneRef.current
                        : viewFrameRef.current
                      if (container) void loadOlderConversationEvents(dialogueHistoryLane, container)
                      event.currentTarget.blur()
                    }}
                  >
                    {loadingOlderEvents
                      ? t('conversation.historyLoading')
                      : dialogueHiddenEventCount > 0
                        ? t('conversation.historyHint', { count: dialogueHiddenEventCount })
                        : t('conversation.historyMore')}
                  </button>
                )}
                {visibleDialogueTimeline.map(item => {
                  if (item.kind === 'optimistic') {
                    return <OptimisticMessageCard
                      key={item.message.id}
                      message={item.message}
                      currentContextId={selectedContextId}
                      locale={i18n.language}
                      t={t}
                      onRetry={message => void deliverOptimisticMessage(message)}
                    />
                  }
                  const event = item.event
                  const kind = eventKind(event) ?? 'system'
                  const lineage = objectiveLineage.forEvent(event)
                  const tintStyle = tintStyleForLineage(lineage)
                  const waitingForModelRead = kind === 'user' && queuedUserInputEventIds.has(event.id)
                  if (kind === 'progress') {
                    if (inspectIoMessage(event.payload)) {
                      return (
                        <div className={`progress-note session-io-progress-note ${tintStyleForLineage(lineage) ? 'objective-tinted' : ''}`} style={tintStyle} key={event.id} data-event-id={event.id} data-event-actor={event.actor} data-event-time={event.timestamp}>
                          <i />
                          <div className="progress-note-body">
                            <CausalIdentifierBadges lineage={lineage} t={t} tintStyleFor={tintStyleFor} />
                            <SessionIoMessage payload={event.payload} compact t={t} />
                          </div>
                          <time>{formatTime(event.timestamp, i18n.language)}</time>
                        </div>
                      )
                    }
                    return <div className={`progress-note ${tintStyleForLineage(lineage) ? 'objective-tinted' : ''}`} style={tintStyle} key={event.id}><i /> <div className="progress-note-body">{event.payload.disposition === 'steering_draft' && <p className="steering-draft-label">{t('conversation.steeringDraft')}</p>}<MarkdownBody text={typeof event.payload.text === 'string' ? event.payload.text : ''} /></div><time>{formatTime(event.timestamp, i18n.language)}</time></div>
                  }
                  const persistedReasoningSummary = visibleReasoningSummaries.get(event.id) ?? ''
                  if (kind === 'reasoning') {
                    const assistantText = typeof event.payload.text === 'string' ? event.payload.text.trim() : ''
                    const rawCalls = assistantToolCalls(event.payload)
                    const stepAnnotations: AssistantCallAnnotations | null = extractAssistantCallAnnotations(event.payload, rawCalls)
                    const eventToolCalls = rawCalls.map(call => {
                      const base = toolTimelineById.get(call.id) ?? {
                        ...call,
                        timestamp: event.timestamp,
                        status: 'running',
                      }
                      const intent = stepAnnotations?.callIntents.get(call.id)
                      return intent ? { ...base, intent } : base
                    })
                    // In merged mode the Assistant Call is the durable home of
                    // Execution output as well as reasoning. Do not discard a
                    // call merely because the provider emitted no reasoning
                    // summary: tool-only calls are common and still need to be
                    // visible alongside the dialogue that caused them.
                    if (!persistedReasoningSummary && !assistantText && eventToolCalls.length === 0 && !stepAnnotations) return null
                    return (
                      <article
                        className={`message-row agent persisted-reasoning merged-execution-output ${tintStyleForLineage(lineage) ? 'objective-tinted' : ''}`}
                        style={tintStyle}
                        key={event.id}
                        data-event-id={event.id}
                        data-event-actor={event.actor}
                        data-event-time={event.timestamp}
                      >
                        <CausalIdentifierBadges lineage={lineage} t={t} tintStyleFor={tintStyleFor} />
                        {persistedReasoningSummary && (
                          <ReasoningSummaryBlock
                            summary={persistedReasoningSummary}
                            live={false}
                            open={showReasoningSummary}
                            onOpenChange={setShowReasoningSummary}
                            title={t('reasoningSummary.title')}
                            liveLabel={t('reasoningSummary.live')}
                            persistedLabel={t('reasoningSummary.persisted')}
                          />
                        )}
                        {stepAnnotations && (stepAnnotations.observations.length > 0 || stepAnnotations.title || stepAnnotations.progress) && (
                          <div className="execution-step-narrative">
                            {stepAnnotations.observations.length > 0 && (
                              <ul className="execution-step-observations">
                                {stepAnnotations.observations.map((obs, idx) => (
                                  <li key={`${obs.ref ?? idx}-${obs.text}`}>
                                    {obs.ref && <code>{obs.ref}</code>}
                                    <span>{obs.text}</span>
                                  </li>
                                ))}
                              </ul>
                            )}
                            {stepAnnotations.title && (
                              <p className="execution-step-title">
                                <i aria-hidden="true" />
                                <strong>{stepAnnotations.title}</strong>
                              </p>
                            )}
                            {stepAnnotations.progress && (
                              <p className="execution-step-progress">{stepAnnotations.progress}</p>
                            )}
                          </div>
                        )}
                        {assistantText && (
                          <div className="message-body"><MarkdownBody text={assistantText} /></div>
                        )}
                        <ExecutionToolCalls calls={eventToolCalls} targetLabels={executionTargetLabels} locale={i18n.language} t={t} />
                        {stepAnnotations?.result && (
                          <p className="execution-step-result">
                            <Check size={12} aria-hidden="true" />
                            <span>{stepAnnotations.result}</span>
                          </p>
                        )}
                        {renderMessageQuoteComments(event.id)}
                        <div className="message-meta execution-output-meta">
                          <time className="message-time" title={new Date(event.timestamp).toLocaleString(i18n.language)}>
                            {formatTime(event.timestamp, i18n.language)}
                          </time>
                        </div>
                      </article>
                    )
                  }
                  const role = kind === 'user'
                    ? t('conversation.roleYou')
                    : kind === 'agent'
                      ? t('conversation.roleAgent')
                      : kind === 'coordination'
                        ? t('conversation.roleCoordination')
                      : kind === 'background'
                        ? t('conversation.roleDelivery')
                        : t('conversation.roleRuntime')
                  const showRole = kind === 'coordination' || kind === 'background' || kind === 'system'
                  const derivedThreads = derivedThreadsByRootTurn.get(event.id) ?? []
                  const retryableTurn = retryableDialogueThread(schedulerThreads, event.id, event.payload)
                  return (
                    <article className={`message-row ${kind} ${waitingForModelRead ? 'awaiting-model-read' : ''} ${tintStyleForLineage(lineage) ? 'objective-tinted' : ''}`} style={tintStyle} key={event.id} data-event-id={event.id} data-event-actor={event.actor} data-event-time={event.timestamp}>
                      {showRole && (
                        <div className="message-role">
                          <strong>{role}</strong>
                          <time>{formatTime(event.timestamp, i18n.language)}</time>
                          {kind === 'coordination' && (
                            <small>{t('conversation.coordinationFrom', {
                              session: shortId(String(event.payload.source_session_id ?? ''), 18),
                            })}</small>
                          )}
                          {kind === 'background' && <small>{shortId(String(event.payload.root_turn_id ?? ''), 18)}</small>}
                        </div>
                      )}
                      <CausalIdentifierBadges lineage={lineage} t={t} tintStyleFor={tintStyleFor} />
                      {persistedReasoningSummary && (
                        <ReasoningSummaryBlock
                          summary={persistedReasoningSummary}
                          live={false}
                          open={showReasoningSummary}
                          onOpenChange={setShowReasoningSummary}
                          title={t('reasoningSummary.title')}
                          liveLabel={t('reasoningSummary.live')}
                          persistedLabel={t('reasoningSummary.persisted')}
                        />
                      )}
                      <div className="message-body">
                        {event.topic === 'chat/steering' && <small className="message-input-queue-state" title={String(event.payload.thread_id ?? '')}>@{shortId(String(event.payload.thread_id ?? ''))}</small>}
                        {inspectIoMessage(event.payload)?.chat === false ? <SessionIoMessage payload={event.payload} t={t} /> : typeof event.payload.text === 'string' && event.payload.text.trim()
                          ? <MarkdownBody text={event.payload.text} />
                          : event.payload.attachments?.length ? null : t('conversation.noText')}
                        <RuntimeFailureDetails payload={event.payload} />
                      </div>
                      <MessageAttachments
                        attachments={event.payload.attachments}
                        eventId={event.id}
                        principalId={principalScope?.principal.id}
                        sessionId={selectedSessionId}
                        t={t}
                      />
                      <MessageSessionReferences
                        references={event.payload.references}
                        currentContextId={selectedContextId}
                        t={t}
                      />
                      {waitingForModelRead && (
                        <div className="message-input-queue-state" role="status">
                          <Clock3 size={11} />
                          <span>{t('conversation.awaitingModelRead')}</span>
                        </div>
                      )}
                      {retryableTurn && (
                        <div className="message-retry-panel">
                          <span>
                            <strong>{t('conversation.retryTurn.title')}</strong>
                            <small>{t('conversation.retryTurn.description')}</small>
                          </span>
                          <button
                            type="button"
                            disabled={observingForeignPrincipal || Boolean(retryingTurnEventId)}
                            title={observingForeignPrincipal ? t('header.principalScopeReadOnly') : undefined}
                            onClick={() => void retryDialogueTurn(event, retryableTurn)}
                          >
                            <RefreshCw size={13} className={retryingTurnEventId === event.id ? 'is-spinning' : ''} />
                            {retryingTurnEventId === event.id
                              ? t('conversation.retryTurn.retrying')
                              : t('conversation.retryTurn.action')}
                          </button>
                        </div>
                      )}
                      {derivedThreads.length > 0 && (
                        <div className="message-thread-capsules" aria-label={t('conversation.derivedThreads')}>
                          {derivedThreads.map(snapshot => (
                            <MessageThreadReference
                              key={snapshot.thread.id}
                              snapshot={snapshot}
                              objectiveIds={objectiveLineage.objectiveIdsByThread.get(snapshot.thread.id) ?? []}
                              tintStyleFor={tintStyleFor}
                              targetLabels={executionTargetLabels}
                              loadJobs={loadThreadToolchainJobs}
                              onOpen={() => navigate(threadPath(selectedContextId, snapshot.thread.id))}
                              t={t}
                            />
                          ))}
                        </div>
                      )}
                      {renderMessageQuoteComments(event.id)}
                      {!showRole && (
                        <div className="message-meta">
                          <time className="message-time">{formatTime(event.timestamp, i18n.language)}</time>
                          <button
                            className="message-copy"
                            type="button"
                            title={copiedMessageId === event.id ? t('conversation.copied') : t('conversation.copy')}
                            onClick={() => void copyMessage(event.payload.text ?? inspectIoMessage(event.payload)?.text ?? '', event.id)}
                          >
                            {copiedMessageId === event.id ? <Check size={14} /> : <Copy size={14} />}
                          </button>
                        </div>
                      )}
                    </article>
                  )
                })}
                {dialogueStreamingAttempts.map(attempt => {
                  const lineage = lineageForLiveAttempt(attempt)
                  const dialogueThread = attempt.threadKind === 'dialogue_turn'
                    ? activeDialogueThreadById.get(attempt.threadId)
                    : undefined
                  return (
                  <article className={`message-row agent streaming ${tintStyleForLineage(lineage) ? 'objective-tinted' : ''}`} style={tintStyleForLineage(lineage)} key={`stream-${attempt.attemptId}`} aria-live="polite">
                    <div className="stream-control-line">
                      <CausalIdentifierBadges lineage={lineage} t={t} tintStyleFor={tintStyleFor} />
                      {dialogueThread && attempt.status !== 'failed' && (
                        <button
                          className="turn-stop-button"
                          type="button"
                          disabled={Boolean(mutatingThreadId)}
                          title={t('conversation.stopCurrentResponseHint')}
                          aria-label={t('conversation.stopCurrentResponse')}
                          onClick={() => void stopDialogueTurn(dialogueThread)}
                        >
                          <Square size={10} /> {mutatingThreadId === dialogueThread.id
                            ? t('conversation.stoppingCurrentResponse')
                            : t('conversation.stopCurrentResponse')}
                        </button>
                      )}
                    </div>
                    <ReasoningSummaryBlock
                      summary={liveReasoningSummaryText(reasoningContinuationSummaries, attempt)}
                      live
                      open={showReasoningSummary}
                      onOpenChange={setShowReasoningSummary}
                      title={t('reasoningSummary.title')}
                      liveLabel={t('reasoningSummary.live')}
                      persistedLabel={t('reasoningSummary.persisted')}
                    />
                    {attempt.text.trim() && (
                      <div className="message-body">
                        <MarkdownBody text={attempt.text} />
                        {attempt.status !== 'failed' && <span className="stream-caret" aria-hidden="true" />}
                      </div>
                    )}
                    {attempt.error && !attempt.text.trim() && <div className="message-body stream-error">{attempt.error}</div>}
                    <StreamStatus failed={attempt.status === 'failed'} label={attempt.status === 'failed'
                        ? t('conversation.streamFailed')
                        : attempt.runtimeState === 'waiting_final_output'
                          ? t('conversation.reasoningCompleted')
                          : attempt.runtimeState === 'queued'
                            ? t('conversation.waitingForModel')
                            : t('conversation.streaming')} />
                  </article>
                  )
                })}
                {turnPending && dialogueStreamingAttempts.length === 0 && (
                  <article className="message-row agent streaming" role="status" aria-live="polite">
                    <StreamStatus label={turnStatus}>
                      {pendingDialogueThread && (
                        <button
                          className="turn-stop-button"
                          type="button"
                          disabled={Boolean(mutatingThreadId)}
                          title={t('conversation.stopCurrentResponseHint')}
                          aria-label={t('conversation.stopCurrentResponse')}
                          onClick={() => void stopDialogueTurn(pendingDialogueThread)}
                        >
                          <Square size={10} /> {mutatingThreadId === pendingDialogueThread.id
                            ? t('conversation.stoppingCurrentResponse')
                            : t('conversation.stopCurrentResponse')}
                        </button>
                      )}
                    </StreamStatus>
                  </article>
                )}
                <div ref={conversationEnd} />
              </div>
                </div>
                {conversationLayout === 'split' && (
                  <div
                    className="conversation-execution-lane"
                    ref={executionOutputLaneRef}
                    onWheel={event => {
                      if (event.deltaY < 0) {
                        executionOutputPinnedToEnd.current = false
                        if (event.currentTarget.scrollTop < 80) {
                          void loadOlderConversationEvents('execution_output', event.currentTarget)
                        }
                      }
                    }}
                    onScroll={event => handleExecutionOutputScroll(event.currentTarget)}
                  >
                    <header className="conversation-lane-heading">
                      <span><GitBranch size={13} /> {t('conversation.layout.executionLane')}</span>
                      <small>{t('conversation.layout.executionLaneHint')}</small>
                    </header>
                    <div className="message-list execution-output-list" ref={executionOutputListRef}>
                      {(executionHiddenEventCount > 0 || eventHistoryCursor !== null) && (
                        <button
                          className="history-hint"
                          type="button"
                          disabled={loadingOlderEvents}
                          onClick={event => {
                            const container = executionOutputLaneRef.current
                            if (container) void loadOlderConversationEvents('execution_output', container)
                            event.currentTarget.blur()
                          }}
                        >
                          {loadingOlderEvents
                            ? t('conversation.historyLoading')
                            : executionHiddenEventCount > 0
                              ? t('conversation.historyHint', { count: executionHiddenEventCount })
                              : t('conversation.historyMore')}
                        </button>
                      )}
                      {visibleExecutionOutputEvents.length === 0 && executionOutputStreamingAttempts.length === 0 && (
                        <div className="conversation-lane-empty">
                          <GitBranch size={20} />
                          <span>{t('conversation.layout.executionEmpty')}</span>
                        </div>
                      )}
                      {visibleExecutionOutputEvents.map(event => {
                        const kind = eventKind(event) ?? 'background'
                        const lineage = objectiveLineage.forEvent(event)
                        const tintStyle = tintStyleForLineage(lineage)
                        const persistedReasoningSummary = visibleReasoningSummaries.get(event.id) ?? ''
                        if (kind === 'progress') {
                          if (inspectIoMessage(event.payload)) {
                            return (
                              <div className={`progress-note session-io-progress-note ${tintStyleForLineage(lineage) ? 'objective-tinted' : ''}`} style={tintStyle} key={event.id} data-event-id={event.id} data-event-actor={event.actor} data-event-time={event.timestamp}>
                                <i />
                                <div className="progress-note-body">
                                  <CausalIdentifierBadges lineage={lineage} t={t} tintStyleFor={tintStyleFor} />
                                  <SessionIoMessage payload={event.payload} compact t={t} />
                                </div>
                                <time>{formatTime(event.timestamp, i18n.language)}</time>
                              </div>
                            )
                          }
                          return <div className={`progress-note ${tintStyleForLineage(lineage) ? 'objective-tinted' : ''}`} style={tintStyle} key={event.id}><i /> <div className="progress-note-body">{event.payload.disposition === 'steering_draft' && <p className="steering-draft-label">{t('conversation.steeringDraft')}</p>}<MarkdownBody text={typeof event.payload.text === 'string' ? event.payload.text : ''} /></div><time>{formatTime(event.timestamp, i18n.language)}</time></div>
                        }
                        if (kind === 'reasoning') {
                          const assistantText = typeof event.payload.text === 'string' ? event.payload.text.trim() : ''
                          const rawCalls = assistantToolCalls(event.payload)
                          const stepAnnotations: AssistantCallAnnotations | null = extractAssistantCallAnnotations(event.payload, rawCalls)
                          const eventToolCalls = rawCalls.map(call => {
                            const base = toolTimelineById.get(call.id) ?? {
                              ...call,
                              timestamp: event.timestamp,
                              status: 'running',
                            }
                            const intent = stepAnnotations?.callIntents.get(call.id)
                            return intent ? { ...base, intent } : base
                          })
                          return (
                            <article
                              className={`message-row agent persisted-reasoning execution-output ${tintStyleForLineage(lineage) ? 'objective-tinted' : ''}`}
                              style={tintStyle}
                              key={event.id}
                              data-event-id={event.id}
                              data-event-actor={event.actor}
                              data-event-time={event.timestamp}
                            >
                              <CausalIdentifierBadges lineage={lineage} t={t} tintStyleFor={tintStyleFor} />
                              <ReasoningSummaryBlock
                                summary={persistedReasoningSummary}
                                live={false}
                                open={showReasoningSummary}
                                onOpenChange={setShowReasoningSummary}
                                title={t('reasoningSummary.title')}
                                liveLabel={t('reasoningSummary.live')}
                                persistedLabel={t('reasoningSummary.persisted')}
                              />
                              {stepAnnotations && (stepAnnotations.observations.length > 0 || stepAnnotations.title || stepAnnotations.progress) && (
                                <div className="execution-step-narrative">
                                  {stepAnnotations.observations.length > 0 && (
                                    <ul className="execution-step-observations">
                                      {stepAnnotations.observations.map((obs, idx) => (
                                        <li key={`${obs.ref ?? idx}-${obs.text}`}>
                                          {obs.ref && <code>{obs.ref}</code>}
                                          <span>{obs.text}</span>
                                        </li>
                                      ))}
                                    </ul>
                                  )}
                                  {stepAnnotations.title && (
                                    <p className="execution-step-title">
                                      <i aria-hidden="true" />
                                      <strong>{stepAnnotations.title}</strong>
                                    </p>
                                  )}
                                  {stepAnnotations.progress && (
                                    <p className="execution-step-progress">{stepAnnotations.progress}</p>
                                  )}
                                </div>
                              )}
                              {assistantText && (
                                <div className="message-body"><MarkdownBody text={assistantText} /></div>
                              )}
                              <ExecutionToolCalls calls={eventToolCalls} targetLabels={executionTargetLabels} locale={i18n.language} t={t} />
                              {stepAnnotations?.result && (
                                <p className="execution-step-result">
                                  <Check size={12} aria-hidden="true" />
                                  <span>{stepAnnotations.result}</span>
                                </p>
                              )}
                              {renderMessageQuoteComments(event.id)}
                              <div className="message-meta execution-output-meta">
                                <time className="message-time" title={new Date(event.timestamp).toLocaleString(i18n.language)}>
                                  {formatTime(event.timestamp, i18n.language)}
                                </time>
                              </div>
                              {!persistedReasoningSummary && !assistantText && eventToolCalls.length === 0 && !stepAnnotations && (
                                <div className="message-body">{t('conversation.noText')}</div>
                              )}
                            </article>
                          )
                        }
                        const derivedThreads = derivedThreadsByRootTurn.get(event.id) ?? []
                        return (
                          <article className={`message-row background execution-output ${tintStyleForLineage(lineage) ? 'objective-tinted' : ''}`} style={tintStyle} key={event.id} data-event-id={event.id} data-event-actor={event.actor} data-event-time={event.timestamp}>
                            {renderMessageQuoteComments(event.id)}
                            <div className="message-role">
                              <strong>{t('conversation.roleDelivery')}</strong>
                              <time>{formatTime(event.timestamp, i18n.language)}</time>
                              <small>{shortId(String(event.payload.root_turn_id ?? ''), 18)}</small>
                            </div>
                            <CausalIdentifierBadges lineage={lineage} t={t} tintStyleFor={tintStyleFor} />
                            {persistedReasoningSummary && (
                              <ReasoningSummaryBlock
                                summary={persistedReasoningSummary}
                                live={false}
                                open={showReasoningSummary}
                                onOpenChange={setShowReasoningSummary}
                                title={t('reasoningSummary.title')}
                                liveLabel={t('reasoningSummary.live')}
                                persistedLabel={t('reasoningSummary.persisted')}
                              />
                            )}
                            <div className="message-body">
                              {inspectIoMessage(event.payload)?.chat === false ? <SessionIoMessage payload={event.payload} t={t} /> : typeof event.payload.text === 'string' && event.payload.text.trim()
                                ? <MarkdownBody text={event.payload.text} />
                                : t('conversation.noText')}
                              <RuntimeFailureDetails payload={event.payload} />
                            </div>
                            {derivedThreads.length > 0 && (
                              <div className="message-thread-capsules" aria-label={t('conversation.derivedThreads')}>
                                {derivedThreads.map(snapshot => (
                                  <MessageThreadReference
                                    key={snapshot.thread.id}
                                    snapshot={snapshot}
                                    objectiveIds={objectiveLineage.objectiveIdsByThread.get(snapshot.thread.id) ?? []}
                                    tintStyleFor={tintStyleFor}
                                    targetLabels={executionTargetLabels}
                                    loadJobs={loadThreadToolchainJobs}
                                    onOpen={() => navigate(threadPath(selectedContextId, snapshot.thread.id))}
                                    t={t}
                                  />
                                ))}
                              </div>
                            )}
                            <div className="message-meta">
                              <button
                                className="message-copy"
                                type="button"
                                title={copiedMessageId === event.id ? t('conversation.copied') : t('conversation.copy')}
                                onClick={() => void copyMessage(event.payload.text ?? inspectIoMessage(event.payload)?.text ?? '', event.id)}
                              >
                                {copiedMessageId === event.id ? <Check size={14} /> : <Copy size={14} />}
                              </button>
                            </div>
                          </article>
                        )
                      })}
                      {executionOutputStreamingAttempts.map(attempt => {
                        const lineage = lineageForLiveAttempt(attempt)
                        return (
                        <article className={`message-row agent streaming execution-output ${tintStyleForLineage(lineage) ? 'objective-tinted' : ''}`} style={tintStyleForLineage(lineage)} key={`execution-stream-${attempt.attemptId}`} aria-live="polite">
                          <CausalIdentifierBadges lineage={lineage} t={t} tintStyleFor={tintStyleFor} />
                          <ReasoningSummaryBlock
                            summary={liveReasoningSummaryText(reasoningContinuationSummaries, attempt)}
                            live
                            open={showReasoningSummary}
                            onOpenChange={setShowReasoningSummary}
                            title={t('reasoningSummary.title')}
                            liveLabel={t('reasoningSummary.live')}
                            persistedLabel={t('reasoningSummary.persisted')}
                          />
                          {attempt.text.trim() && (
                            <div className="message-body">
                              <MarkdownBody text={attempt.text} />
                              {attempt.status !== 'failed' && <span className="stream-caret" aria-hidden="true" />}
                            </div>
                          )}
                          {attempt.error && !attempt.text.trim() && <div className="message-body stream-error">{attempt.error}</div>}
                          <StreamStatus failed={attempt.status === 'failed'} label={attempt.status === 'failed'
                              ? t('conversation.streamFailed')
                              : attempt.runtimeState === 'waiting_final_output'
                                ? t('conversation.reasoningCompleted')
                                : attempt.runtimeState === 'queued'
                                  ? t('conversation.waitingForModel')
                                  : t('conversation.streaming')} />
                        </article>
                        )
                      })}
                      <div ref={executionOutputEnd} />
                    </div>
                  </div>
                )}
              </div>
          </section>

          {view === 'scheduler' && (
            <section className="scheduler-view">
              <header className="workspace-heading">
                <div><span>{t('work.title').toUpperCase()}</span><h1>{t('work.heading')}</h1><p>{t('work.description')}</p></div>
                <div className="workspace-actions">
                  <button type="button" onClick={() => { schedulerHistoryVersionRef.current++; void loadSession(selectedSessionId, selectedContextId) }}><RefreshCw size={14} /> {t('work.refresh')}</button>
                  <button type="button" onClick={() => setView('dialogue')}><ArrowLeft size={14} /> {t('work.backToChat')}</button>
                </div>
              </header>

              {route.threadId && (
                <section className="thread-detail-view">
                  <header>
                    <div>
                      <span>{t('work.causal.detail').toUpperCase()}</span>
                      <h2>{shortId(route.threadId, 64)}</h2>
                    </div>
                    <button type="button" onClick={() => navigate(dashboardPath('scheduler', selectedContextId))}>
                      <ArrowLeft size={14} /> {t('work.causal.backToBoard')}
                    </button>
                  </header>
                  {threadDetail?.snapshot.thread.id === route.threadId && threadDetail.context_id === selectedContextId ? (
                    <ThreadCausalCard
                      onSteer={steerThread}
                      onReplyQuestion={snapshot => userInputDialogRef.current?.open(snapshot)}
                      snapshot={threadDetail.snapshot}
                      continuations={threadDetail.continuations}
                      modelAttemptEvents={threadDetail.model_attempt_events}
                      liveModelAttempts={threadDetailLiveAttempts}
                      t={t}
                      locale={i18n.language}
                      decidingApprovalId={decidingApprovalId}
                      mutatingScheduleId={mutatingScheduleId}
                      mutatingThreadId={mutatingThreadId}
                      onApproval={(approval, decision) => void decideApproval(approval, decision)}
                      onSchedule={(schedule, action) => void mutateSchedule(schedule, action)}
                      onThreadControl={(thread, action) => void controlThread(thread, action)}
                      selectedSupervisorId={selectedSupervisorFilterId}
                      onSupervisorFilter={(supervisorId) => setSelectedSupervisorFilterId(current => current === supervisorId ? '' : supervisorId)}
                    />
                  ) : <div className="small-empty">{t('work.causal.loadingDetail')}</div>}
                </section>
              )}

              {!route.threadId && (<>

              {hasTruncatedSchedulerDetails && schedulerDetailBounds && (
                <p className="scheduler-boundary-note">
                  {t('work.detailBoundsNotice', { limit: schedulerDetailBounds.limit })}
                </p>
              )}

              <div className="work-metrics">
                <div><CircleDot size={17} /><span><small>{t('work.metrics.active').toUpperCase()}</small><strong>{activeWorkCount}</strong></span></div>
                <div><Clock3 size={17} /><span><small>{t('work.metrics.waiting').toUpperCase()}</small><strong>{waitingCount}</strong></span></div>
                <div><Radio size={17} /><span><small>{t('work.metrics.pendingSignals').toUpperCase()}</small><strong>{schedulerSnapshot?.summary.pending_signals ?? 0}</strong></span></div>
                <div><Layers3 size={17} /><span><small>{t('work.metrics.objectives').toUpperCase()}</small><strong>{activeObjectives.length}</strong></span></div>
              </div>

              {attentionCount > 0 && (
                <section className="attention-board">
                  <header><span>{t('work.attention.title').toUpperCase()}</span><b>{attentionCount}</b><small>{t('work.attention.subtitle')}</small></header>
                  <div className="attention-list">
                    {waitingQuestionThreads.map(snapshot => <article className="attention-card user-input" key={snapshot.user_input_request!.request_id}>
                      <div><span className="status-pill pending_human">{t('work.attention.waitingUser')}</span><time>{formatAgo(snapshot.thread.updated_at, t)}</time></div>
                      <h2>{threadAssignment(snapshot) ?? snapshot.thread.id}</h2>
                      <UserInputPreview snapshot={snapshot} onReply={snapshot => userInputDialogRef.current?.open(snapshot)} />
                    </article>)}
                    {waitingUserObjectives.map(objective => {
                      return <article className="attention-card user-input" key={`waiting-user-${objective.id}`}>
                        <div><span className="status-pill pending_human">{t('work.attention.waitingUser')}</span><time>{formatAgo(objective.updated_at, t)}</time></div>
                        <h2>{objective.stated_objective}</h2>
                        {objective.status_reason && <p>{objective.status_reason}</p>}
                        <div className="attention-actions">
                          <ObjectiveSteeringButton objective={objective} t={t} replyAccepted={acceptedQuestionObjectiveIds.has(objective.id)} onClick={() => steerObjective(objective)} />
                        </div>
                      </article>
                    })}
                    {pendingApprovals.map(approval => (
                      <article className="attention-card approval" key={approval.id}>
                        <div><span className="status-pill pending_human">{t('work.approvals.needsYou')}</span><time>{formatAgo(approval.created_at, t)}</time></div>
                        <h2>{approval.justification}</h2>
                        {approval.risk_tags.length > 0 && <small>{approval.risk_tags.join(' · ')}</small>}
                        <div className="approval-actions">
                          <button disabled={decidingApprovalId === approval.id} type="button" onClick={() => void decideApproval(approval, 'allow_once')}><Check size={13} /> {t('work.approvals.allowOnce')}</button>
                          {pendingApprovalScopes.get(approval.id)?.initiatingPrincipalId && pendingApprovalScopes.get(approval.id)?.allowsReusableApproval && <>
                            <button disabled={decidingApprovalId === approval.id} type="button" onClick={() => void decideApproval(approval, 'allow_thread')}><GitBranch size={13} /> {t('work.approvals.allowThread')}</button>
                            {pendingApprovalScopes.get(approval.id)?.hasObjectiveScope && <button disabled={decidingApprovalId === approval.id} type="button" onClick={() => void decideApproval(approval, 'allow_objective')}><Layers3 size={13} /> {t('work.approvals.allowObjective')}</button>}
                            <button disabled={decidingApprovalId === approval.id} className="session-rule" type="button" onClick={() => void decideApproval(approval, 'allow_session')}><KeyRound size={13} /> {t('work.approvals.allowSession')}</button>
                          </>}
                          <button disabled={decidingApprovalId === approval.id} className="danger" type="button" onClick={() => void decideApproval(approval, 'deny')}><Square size={12} /> {t('work.approvals.deny')}</button>
                        </div>
                      </article>
                    ))}
                    {approvalAnomalies.map(snapshot => {
                      const attentionKey = attentionJobKey('approval_anomaly', snapshot)
                      return <article className="attention-card failure" key={`approval-anomaly-${snapshot.job.id}`}>
                        <div><span className="status-pill failed">{t('work.attention.stateMismatch')}</span><time>{formatAgo(snapshot.job.updated_at, t)}</time></div>
                        <h2>{snapshot.job.tool_name}</h2>
                        <p>{snapshot.approval?.status === 'allowed'
                          ? t('work.attention.approvedWithoutOwner')
                          : snapshot.approval
                            ? t('work.attention.terminalApprovalMismatch', { status: statusLabel(snapshot.approval.status, t) })
                            : t('work.attention.missingApproval')}</p>
                        <div className="attention-actions">
                          <button type="button" onClick={() => navigate(threadPath(selectedContextId, snapshot.job.thread_id))}><GitBranch size={12} /> {t('work.attention.inspect')}</button>
                          <button disabled={Boolean(acknowledgingAttentionKey)} type="button" onClick={() => void acknowledgeAttention(attentionKey, 'approval_anomaly', snapshot.job.id, snapshot.job.revision)}><Check size={12} /> {acknowledgingAttentionKey === attentionKey ? t('work.attention.acknowledging') : t('work.attention.acknowledge')}</button>
                        </div>
                      </article>
                    })}
                    {failedSchedulerJobs.map(snapshot => {
                      const attentionKey = attentionJobKey('execution_job', snapshot)
                      return <article className="attention-card failure" key={snapshot.job.id}>
                        <div><span className="status-pill failed">{statusLabel(snapshot.job.status, t)}</span><time>{formatAgo(snapshot.job.updated_at, t)}</time></div>
                        <h2>{snapshot.job.tool_name}</h2>
                        <p>{snapshot.job.error ?? t('work.attention.jobFailed')}</p>
                        <div className="attention-actions">
                          <button type="button" onClick={() => navigate(threadPath(selectedContextId, snapshot.job.thread_id))}><GitBranch size={12} /> {t('work.attention.inspect')}</button>
                          <button disabled={Boolean(acknowledgingAttentionKey)} type="button" onClick={() => void acknowledgeAttention(attentionKey, 'execution_job', snapshot.job.id, snapshot.job.revision)}><Check size={12} /> {acknowledgingAttentionKey === attentionKey ? t('work.attention.acknowledging') : t('work.attention.acknowledge')}</button>
                        </div>
                      </article>
                    })}
                    {failedDeliveries.map(snapshot => {
                      const attentionKey = attentionDeliveryKey(snapshot)
                      return <article className="attention-card delivery" key={snapshot.thread.id}>
                        <div><span className="status-pill deferred">{statusLabel(snapshot.thread.delivery_status, t)}</span><time>{formatAgo(snapshot.thread.updated_at, t)}</time></div>
                        <h2>{t('work.attention.deliveryFailed')}</h2>
                        <p>{snapshot.thread.result_text ?? shortId(snapshot.thread.id, 30)}</p>
                        <div className="attention-actions">
                          <button type="button" onClick={() => navigate(threadPath(selectedContextId, snapshot.thread.id))}><GitBranch size={12} /> {t('work.attention.inspect')}</button>
                          <button disabled={Boolean(acknowledgingAttentionKey)} type="button" onClick={() => void acknowledgeAttention(attentionKey, 'delivery', snapshot.thread.id, snapshot.thread.revision)}><Check size={12} /> {acknowledgingAttentionKey === attentionKey ? t('work.attention.acknowledging') : t('work.attention.acknowledge')}</button>
                        </div>
                      </article>
                    })}
                  </div>
                </section>
              )}

              <section className="objective-board">
                <header><span>{t('work.objectives.title').toUpperCase()}</span><b>{activeObjectives.length}</b><small>{t('work.objectives.confirm')}</small></header>
                <div className="objective-grid">
                  {activeObjectives.map(objective => {
                    const expanded = expandedObjectiveIds.has(objective.id)
                    const busy: ObjectiveMutationKind = pausingObjectiveId === objective.id
                      ? 'pause'
                      : resumingObjectiveId === objective.id
                        ? 'resume'
                        : editingObjectiveId === objective.id
                          ? 'edit'
                          : deletingObjectiveId === objective.id
                            ? 'delete'
                            : ''
                    return (
                      <article className={`work-card objective-work-card ${expanded ? 'is-expanded' : ''}`} key={objective.id}>
                        <header className="objective-card-titlebar">
                          <span className={`status-pill ${objective.status}`}>{statusLabel(objective.status, t)}</span>
                          <time>{formatAgo(objective.updated_at, t)}</time>
                          <ObjectiveCardActions
                            objective={objective}
                            expanded={expanded}
                            selected={selectedObjectiveFilterId === objective.id}
                            busy={busy}
                            disabled={Boolean(pausingObjectiveId || resumingObjectiveId || editingObjectiveId || deletingObjectiveId)}
                            t={t}
                            onFilter={() => setSelectedObjectiveFilterId(current => current === objective.id ? '' : objective.id)}
                            onEdit={() => void editObjective(objective)}
                            onPause={() => void pauseObjective(objective)}
                            onResume={() => void resumeObjective(objective)}
                            onDelete={() => void deleteObjective(objective)}
                            onToggle={() => toggleObjectiveExpanded(objective.id)}
                          />
                        </header>
                        <h2 title={objective.stated_objective}><MarkdownInline>{objective.stated_objective}</MarkdownInline></h2>
                        <div className="objective-work-input">
                          <ObjectiveSteeringButton objective={objective} t={t} disabled={Boolean(busy)} replyAccepted={acceptedQuestionObjectiveIds.has(objective.id)} onClick={() => steerObjective(objective)} />
                          {objective.wait_condition?.kind === 'user_input' && !acceptedQuestionObjectiveIds.has(objective.id) && <div className="objective-wait-user"><MessageSquare size={12} /> {t('work.attention.waitingUser')}</div>}
                        </div>
                        {expanded && (
                          <div className="objective-work-details">
                            {objective.status_reason && <p title={objective.status_reason}><MarkdownInline>{objective.status_reason}</MarkdownInline></p>}
                            <footer><span>{t('work.objectives.revision', { revision: objective.revision })}</span><span>{t('work.objectives.tokens', { tokens: compactTokens(objective.tokens_used) })}</span><span>{t('work.objectives.seconds', { seconds: objective.time_used_seconds })}</span><span>{shortId(objective.coordinator_session_id)}</span></footer>
                            {objective.wait_condition && (
                              <div className="wait-condition">
                                {t(objectiveWaitRepresentsExecution(objective.wait_condition)
                                  ? 'work.objectives.executionCondition'
                                  : 'work.objectives.waitCondition', { kind: objective.wait_condition.kind })}
                              </div>
                            )}
                          </div>
                        )}
                      </article>
                    )
                  })}
                  {activeObjectives.length === 0 && <div className="small-empty">{t('work.objectives.empty')}</div>}
                </div>
              </section>

              <section className="schedule-board">
                <header><span>{t('work.schedules.title').toUpperCase()}</span><b>{schedules.length}</b><small>{t('work.schedules.subtitle')}</small></header>
                <div className="schedule-control-list">
                  {schedules.map(schedule => (
                    <article key={schedule.id}>
                      <Clock3 size={15} />
                      <span>
                        <strong>{schedule.intent}</strong>
                        <small>{shortId(schedule.id, 24)} · {t('work.schedules.thread')} {shortId(schedule.thread_id, 18)}</small>
                      </span>
                      <span className={`status-pill ${schedule.status}`}>{statusLabel(schedule.status, t)}</span>
                      <time>{schedule.not_before ? formatAgo(schedule.not_before, t) : t('work.schedules.noDeadline')}</time>
                      <div className="schedule-actions">
                        {schedule.status === 'queued' && <button disabled={mutatingScheduleId === schedule.id} type="button" onClick={() => void mutateSchedule(schedule, 'pause')}>{t('work.schedules.pause')}</button>}
                        {schedule.status === 'paused' && <button disabled={mutatingScheduleId === schedule.id} type="button" onClick={() => void mutateSchedule(schedule, 'resume')}>{t('work.schedules.resume')}</button>}
                        {['queued', 'paused'].includes(schedule.status) && <button className="danger" disabled={mutatingScheduleId === schedule.id} type="button" onClick={() => void mutateSchedule(schedule, 'cancel')}>{t('work.schedules.cancel')}</button>}
                      </div>
                    </article>
                  ))}
                  {schedules.length === 0 && <div className="small-empty">{t('work.schedules.empty')}</div>}
                </div>
              </section>

              {schedulerSnapshot && (
                <details className={`kernel-diagnostics ${schedulerSnapshot.admission.context_deferred > 0 ? 'pressured' : ''}`}>
                  <summary>{t('work.kernelDiagnostics')} · {schedulerSnapshot.admission.context_in_flight}/{schedulerSnapshot.admission.total_slots}</summary>
                  <div className="admission-board">
                    <header><span>{t('work.admission.title').toUpperCase()}</span><small>{t('work.admission.subtitle')}</small></header>
                    <div className="admission-line">
                      <span>{t('work.admission.inFlight', { count: schedulerSnapshot.admission.context_in_flight })}</span>
                      <span>{t('work.admission.loaded', { count: schedulerSnapshot.admission.context_loaded_queued })}</span>
                      <span>{t('work.admission.durable', { count: schedulerSnapshot.admission.context_durable_queued })}</span>
                      <span className={schedulerSnapshot.admission.context_deferred > 0 ? 'warning' : ''}>{t('work.admission.deferred', { count: schedulerSnapshot.admission.context_deferred })}</span>
                      <span>{t('work.admission.reserved', { count: schedulerSnapshot.admission.dialogue_delivery_slots })}</span>
                    </div>
                  </div>
                </details>
              )}

              <section className="thread-group-board">
                <header>
                  <span>{t('work.causal.groups.title').toUpperCase()}</span>
                  <b>{durableThreadGroups.length}</b>
                  <small>{t('work.causal.groups.subtitle')}</small>
                </header>
                <div className="thread-group-grid">
                  {durableThreadGroups.map(snapshot => {
                    const selected = selectedThreadGroupFilterId === snapshot.group.id
                    const memberKey = `${principalScope?.principal.id ?? ''}:${selectedContextId}:${snapshot.group.id}:${snapshot.group.revision}`
                    const page = groupMemberPages[memberKey]
                    const members = snapshot.members_loaded === false ? page?.members ?? [] : snapshot.members
                    const outcomesByThread = new Map((snapshot.members_loaded === false ? page?.outcomes ?? [] : snapshot.outcomes).map(outcome => [outcome.thread_id, outcome] as const))
                    return (
                      <details onToggle={event => {const open = event.currentTarget.open; setOpenMemberGroups(before => {const next = new Set(before); if (open) next.add(snapshot.group.id); else next.delete(snapshot.group.id); return next})}} className={`thread-group-card ${selected ? 'is-filtered' : ''}`} key={snapshot.group.id} open={snapshot.group.status === 'open'}>
                        <summary>
                          <span className={`status-pill ${snapshot.group.status}`}>{statusLabel(snapshot.group.status, t)}</span>
                          <span>
                            <strong>{shortId(snapshot.group.id, 36)}</strong>
                            <small>{t('work.causal.groups.supervision', {
                              kind: t(`work.causal.supervisorValues.${snapshot.group.supervisor_kind}`),
                              id: shortId(snapshot.group.supervisor_id, 22),
                            })}</small>
                          </span>
                          <code>{snapshot.group.policy.toUpperCase()} · g{snapshot.group.generation}</code>
                          <small>{t('work.causal.groups.progress', {
                            terminal: snapshot.group.terminal_count,
                            required: snapshot.group.required_count,
                            successful: snapshot.group.successful_count,
                          })}</small>
                          <ChevronDown size={13} />
                        </summary>
                        <div className="thread-group-card-body">
                          <header>
                            <span>{t('work.causal.groups.barrier')} · {snapshot.group.barrier_event_id ? shortId(snapshot.group.barrier_event_id, 24) : t('work.causal.none')}</span>
                            <button
                              type="button"
                              onClick={() => setSelectedThreadGroupFilterId(current => current === snapshot.group.id ? '' : snapshot.group.id)}
                            >
                              <Filter size={11} /> {selected ? t('work.causal.groups.clearFilter') : t('work.causal.groups.filter')}
                            </button>
                          </header>
                          {members.map(member => {
                            const outcome = outcomesByThread.get(member.thread_id)
                            return (
                              <button
                                className="thread-group-member"
                                type="button"
                                key={member.thread_id}
                                onClick={() => navigate(threadPath(selectedContextId, member.thread_id))}
                              >
                                <span className={`status-pill ${member.status}`}>{statusLabel(member.status, t)}</span>
                                <span>
                                  <strong>{t('work.causal.groups.member')} · {shortId(member.thread_id, 32)}</strong>
                                  <small>{outcome?.summary ?? outcome?.disposition ?? t('work.causal.none')}</small>
                                </span>
                                <small>{member.required ? t('work.causal.groups.required') : t('work.causal.groups.optional')}</small>
                              </button>
                            )
                          })}
                          {page?.has_more && <button className="history-more" type="button" onClick={() => void loadGroupMemberPage(snapshot,page.next_cursor ?? '')}>{t('header.loadMorePrincipals')}</button>}
                        </div>
                      </details>
                    )
                  })}
                  {durableThreadGroups.length === 0 && <div className="small-empty">{t('work.causal.groups.empty')}</div>}
                </div>
              </section>

              <section className="causal-board">
                <header><span>{t('work.causal.title').toUpperCase()}</span><b>{visibleSchedulerThreads.length}</b><small>{t('work.causal.subtitle')}</small></header>
                <div className="causal-thread-list">
                  {hiddenSchedulerThreadCount > 0 && (
                    <div className="history-hint">{t('work.causal.historyLimited', { count: hiddenSchedulerThreadCount })}</div>
                  )}
                  {schedulerThreadGroups.map(([group, snapshots]) => (
                    <section className={`thread-phase-group ${group}`} key={group}>
                      <header><strong>{t(`work.threadGroups.${group}`)}</strong><span>{snapshots.length}</span></header>
                      {snapshots.map(snapshot => (
                        <ThreadCausalCard
                          onSteer={steerThread}
                          onReplyQuestion={snapshot => userInputDialogRef.current?.open(snapshot)}
                          key={snapshot.thread.id}
                          snapshot={snapshot}
                          t={t}
                          locale={i18n.language}
                          decidingApprovalId={decidingApprovalId}
                          mutatingScheduleId={mutatingScheduleId}
                          mutatingThreadId={mutatingThreadId}
                          onApproval={(approval, decision) => void decideApproval(approval, decision)}
                          onSchedule={(schedule, action) => void mutateSchedule(schedule, action)}
                          onThreadControl={(thread, action) => void controlThread(thread, action)}
                          selectedSupervisorId={selectedSupervisorFilterId}
                          onSupervisorFilter={(supervisorId) => setSelectedSupervisorFilterId(current => current === supervisorId ? '' : supervisorId)}
                          onInspect={(threadId) => navigate(threadPath(selectedContextId, threadId))}
                        />
                      ))}
                    </section>
                  ))}
                  {visibleSchedulerThreads.length === 0 && <div className="small-empty">{t('work.causal.empty')}</div>}
                  {schedulerHistoryPageFull && (
                    <button
                      className="history-more"
                      type="button"
                      disabled={schedulerHistoryBusy}
                      onClick={() => void loadMoreSchedulerHistory()}
                    >
                      {t('header.loadMorePrincipals')}
                    </button>
                  )}
                </div>
                {schedulerSnapshot && (
                  schedulerSnapshot.orphan_activations.length > 0
                  || schedulerSnapshot.orphan_jobs.length > 0
                  || schedulerSnapshot.orphan_signals.length > 0
                  || schedulerSnapshot.orphan_approvals.length > 0
                ) && (
                  <details className="scheduler-diagnostics">
                    <summary>{t('work.causal.diagnostics')} · {schedulerSnapshot.orphan_activations.length + schedulerSnapshot.orphan_jobs.length + schedulerSnapshot.orphan_signals.length + schedulerSnapshot.orphan_approvals.length}</summary>
                    <pre>{JSON.stringify({
                      activations: schedulerSnapshot.orphan_activations,
                      jobs: schedulerSnapshot.orphan_jobs,
                      signals: schedulerSnapshot.orphan_signals,
                      approvals: schedulerSnapshot.orphan_approvals,
                    }, null, 2)}</pre>
                  </details>
                )}
              </section>

              </>)}

            </section>
          )}

          {view === 'events' && (
            <EventHistoryPage
              key={selectedContextId}
              contextTitle={selectedContext?.title ?? shortId(selectedContextId)}
              sessionTitle={eventHistoryFilters.sessionId
                ? sessions.find(session => session.id === eventHistoryFilters.sessionId)?.title ?? shortId(eventHistoryFilters.sessionId)
                : t('eventHistory.allSessions')}
              events={(eventHistoryPage?.events ?? []).map(event => ({
                id: event.id,
                sequence: event.sequence,
                timestamp: event.timestamp,
                timeLabel: formatTime(event.timestamp, i18n.language),
                actor: event.actor,
                type: event.type,
                topic: event.topic,
                payload: event.payload,
              }))}
              scannedCount={eventHistoryPage?.scanned_count ?? 0}
              scanExhaustive={eventHistoryPage?.scan_exhaustive ?? true}
              pageNumber={eventHistoryCursorHistory.length + 1}
              canLoadNewer={eventHistoryCursorHistory.length > 0}
              canLoadOlder={eventHistoryPage?.next_before_sequence !== undefined}
              sessions={sessions.filter(session => session.context_id === selectedContextId).map(session => ({ id: session.id, title: session.title }))}
              filters={eventHistoryFilters}
              canRefresh={Boolean(selectedContextId)}
              onRefresh={() => void loadEventHistory(selectedContextId, eventHistoryFilters, eventHistoryBeforeSequence)}
              onApplyFilters={applyEventHistoryFilters}
              onLoadNewer={loadNewerEventHistoryPage}
              onLoadOlder={loadOlderEventHistoryPage}
              onOpenThread={(threadId) => navigate(threadPath(selectedContextId, threadId))}
              onOpenSession={(sessionId) => { setSelectedSessionId(sessionId); navigate(dashboardPath('dialogue', selectedContextId, sessionId)) }}
              onOpenFrame={(frameId) => { setSelectedFrameId(frameId); navigate(dashboardPath('cognition', selectedContextId, undefined, 'mind')) }}
            />
          )}

          {view === 'runtime' && (
            <RuntimePage
              overview={runtimeOverview}
              overviewLoading={runtimeOverviewLoading}
              overviewError={runtimeOverviewError}
              connection={t(`connection.${wsStatus}`)}
              endpoint={CORE_HTTP_URL}
              model={status?.model ?? t('model.unavailable')}
              provider={status?.provider ?? t('runtime.providerUnknown')}
              toolCount={status?.tool_count ?? 0}
              reasoning={runtimeReasoningEffort ?? '—'}
              pressure={statusLabel(activeContextPressure?.level ?? 'normal', t)}
              estimatedTokens={compactTokens(activeContextPressure?.estimated_tokens)}
              softLimit={compactTokens(activeContextPressure?.soft_limit)}
              hardLimit={compactTokens(activeContextPressure?.hard_limit)}
              tokenSource={activeContextPressure?.token_source ?? '—'}
              schedulerGeneratedAgo={schedulerSnapshot?.generated_at ? formatAgo(schedulerSnapshot.generated_at, t) : '—'}
              totalSlots={schedulerSnapshot?.admission.total_slots ?? '—'}
              inFlight={schedulerSnapshot?.admission.context_in_flight ?? '—'}
              durableQueued={schedulerSnapshot?.admission.context_durable_queued ?? '—'}
              deferred={schedulerSnapshot?.admission.context_deferred ?? '—'}
              reservedSlots={schedulerSnapshot?.admission.dialogue_delivery_slots ?? '—'}
              version={`${status?.version ?? '—'} · ${status?.git_commit ?? '—'}`}
              uptimeSeconds={status?.uptime_seconds ?? 0}
              recovery={status?.recovery ?? { preserved_execution_jobs: 0, requeued_execution_jobs: 0, lost_execution_jobs: 0, recovered_background_outboxes: 0 }}
              projectionAudit={projectionAudit?.context_id === selectedContextId ? projectionAudit : null}
              auditingProjection={auditingProjection}
              storage={status?.storage ?? '—'}
              sandbox={`${status?.sandbox_mode ?? '—'} · ${status?.permission_mode ?? '—'}`}
              identity={status?.principal_id ?? '—'}
              eventWriter={schedulerSnapshot?.event_writer ?? {}}
              modelProvider={schedulerSnapshot?.model_provider ?? {}}
              contextCapacity={schedulerSnapshot?.context_capacity ?? {}}
              executionTargets={executionTargets}
              executionTargetLabels={executionTargetLabels}
              executionNodes={executionNodes}
              capabilityLeases={capabilityLeases}
              inventoryCursors={runtimeCursors}
              inventoryBusy={runtimePageBusy}
              onLoadMoreInventory={kind => void loadMoreRuntimeInventory(kind)}
              executionJobs={executionJobScope===(principalScope?.principal.id ?? '') ? executionJobs : []}
              onRefresh={() => void loadRuntimeCatalog().catch(reason => setError(String(reason)))}
              onRefreshOverview={() => void loadRuntimeOverview()}
              onOpenSession={(contextId, sessionId) => {
                const session = sessions.find(item => item.id === sessionId)
                if (session) setSelectedAgentId(session.agent_id)
                setSelectedContextId(contextId)
                setSelectedSessionId(sessionId)
                navigate(dashboardPath('dialogue', contextId, sessionId))
              }}
              onOpenThread={(contextId, threadId) => navigate(threadPath(contextId, threadId))}
              onThreadControl={(contextId, thread, action) => void controlRuntimeThread(contextId, thread, action)}
              onThreadSupersede={(contextId, thread) => void supersedeRuntimeThread(contextId, thread)}
              onObjectiveControl={(objective, action) => void controlRuntimeObjective(objective, action)}
              onDelegationCancel={(delegationId, task) => void cancelRuntimeDelegation(delegationId, task)}
              mutatingThreadId={mutatingThreadId}
              mutatingObjectiveId={pausingObjectiveId || resumingObjectiveId || deletingObjectiveId}
              mutatingDelegationId={mutatingDelegationId}
              onOpenCredentials={() => setView('credentials')}
              onAuditProjection={() => void auditMindProjection()}
              onSetTargetStatus={(targetId, revision, nextStatus) => void setExecutionTargetStatus(targetId, revision, nextStatus)}
              onRevokeNode={(nodeId, revision, displayName) => void revokeExecutionNode(nodeId, revision, displayName)}
              onRenameExecutionNode={renameExecutionNode}
              onRevokeLease={(leaseId, revision) => void revokeCapabilityLease(leaseId, revision)}
              onRestrictLease={(leaseId, revision, requested, expiresAt) => restrictCapabilityLease(leaseId, revision, requested, expiresAt)}
              onCancelJob={(jobId, revision) => void cancelExecutionJob(jobId, revision)}
              onGeneratePairingCode={generateEdgePairingCode}
              cloudSandbox={cloudSandbox}
              cloudSandboxNowMs={sandboxClockNowMs}
              cloudSandboxBusy={cloudSandboxBusy}
              cloudSandboxError={cloudSandboxError}
              onControlCloudSandbox={controlCloudSandbox}
            />
          )}

          {view === 'credentials' && <CredentialsPage api={DASHBOARD_API} contextId={selectedContextId} principalId={activePrincipalId ?? ''} />}

          {view === 'providers' && (
            <ProvidersPage
              api={DASHBOARD_API}
              startInSetup={route.providerSetup}
              onModelCatalogChanged={reloadRuntimeStatus}
            />
          )}

          {view === 'cognition' && (
            <section className="cognition-view">
              <header className="workspace-heading">
                <div><span>{t('mindView.title').toUpperCase()}</span><h1>{t('mindView.heading')}</h1><p>{t('mindView.description')}</p></div>
                <button type="button" onClick={() => setView('dialogue')}><ArrowLeft size={14} /> {t('mindView.backToChat')}</button>
              </header>

              <nav className="cognition-navigation" aria-label={t('cognition.navigationLabel')}>
                {(['mind', 'attention', 'encoding', 'prompt', 'recall'] as CognitionView[]).map(item => (
                  <button className={cognitionView === item ? 'is-active' : ''} key={item} type="button" onClick={() => selectCognitionView(item)} aria-current={cognitionView === item ? 'page' : undefined}>
                    {t(`cognition.tabs.${item}`)}
                  </button>
                ))}
              </nav>

              <div className="mind-metrics">
                <div><Brain size={18} /><span><small>{t('mindView.metrics.frames').toUpperCase()}</small><strong className="frame-lifecycle-counts" aria-label={t('mindView.metrics.frameLifecycle.summary', { active: activeFrameCount, retiring: retiringFrameCount, retired: retired.size })}>
                  <span className="frame-lifecycle-value" tabIndex={0} aria-label={t('mindView.metrics.frameLifecycle.active', { count: activeFrameCount })} data-hover={t('mindView.metrics.frameLifecycle.active', { count: activeFrameCount })}>{activeFrameCount}</span>
                  <i aria-hidden="true">·</i>
                  <span className="frame-lifecycle-value" tabIndex={0} aria-label={t('mindView.metrics.frameLifecycle.retiring', { count: retiringFrameCount })} data-hover={t('mindView.metrics.frameLifecycle.retiring', { count: retiringFrameCount })}>{retiringFrameCount}</span>
                  <i aria-hidden="true">·</i>
                  <span className="frame-lifecycle-value" tabIndex={0} aria-label={t('mindView.metrics.frameLifecycle.retired', { count: retired.size })} data-hover={t('mindView.metrics.frameLifecycle.retired', { count: retired.size })}>{retired.size}</span>
                </strong></span></div>
                <div><GitBranch size={18} /><span><small>{t('mindView.metrics.relations').toUpperCase()}</small><strong>{contextView?.state.relations.length ?? 0}</strong></span></div>
                <div><Database size={18} /><span><small>{t('mindView.metrics.observations').toUpperCase()}</small><strong>{contextView?.observations.length ?? 0}</strong></span></div>
                <div><Clock3 size={18} /><span><small>{t('mindView.metrics.cognitiveTick').toUpperCase()}</small><strong>{contextView?.cognitive_clock.tick ?? 0}</strong></span></div>
              </div>

              {cognitionView === 'encoding' && <details className="context-inspect-view" open>
                <summary>
                  <span className="context-inspect-title">
                    <Brain size={15} />
                    <span><small>{t('mindView.contextInspect.eyebrow').toUpperCase()}</small><strong>{t('mindView.contextInspect.title')}</strong></span>
                  </span>
                  <span className={`context-inspect-source ${hasExactContextInspect ? 'exact' : 'current'}`}>
                    {hasExactContextInspect ? t('mindView.contextInspect.exact') : t('mindView.contextInspect.current')}
                  </span>
                  <span className="context-inspect-summary">
                    {hasExactContextInspect && latestContextInspect
                      ? `${formatTime(latestContextInspect.timestamp, i18n.language)} · ${shortId(String(latestContextInspect.payload.attempt_id ?? latestContextInspect.id), 26)}`
                      : t('mindView.contextInspect.currentHint')}
                  </span>
                  <ChevronDown size={14} />
                </summary>
                <div className="context-inspect-body">
                  <header>
                    <nav aria-label={t('mindView.contextInspect.tabsLabel')}>
                      {(['encoding', 'attribution', 'messages', 'tools', 'mind', 'inbox', 'metadata'] as ContextInspectTab[]).map(tab => (
                        <button
                          className={contextInspectTab === tab ? 'is-active' : ''}
                          key={tab}
                          type="button"
                          onClick={() => { setContextInspectTab(tab); setContextInspectCopied(false) }}
                        >
                          {t(`mindView.contextInspect.tabs.${tab}`)}
                        </button>
                      ))}
                    </nav>
                    <div className="context-inspect-actions">
                      {contextInspectTab === 'encoding' && Boolean(contextInspectContent) && (
                        <button
                          className="context-inspect-reader"
                          type="button"
                          onClick={() => setSexprReader({
                            source: contextInspectContent,
                            eyebrow: t('mindView.contextInspect.reader.eyebrow'),
                            title: t('mindView.contextInspect.reader.title'),
                            description: t('mindView.contextInspect.reader.description'),
                            badge: hasExactContextInspect
                              ? t('mindView.contextInspect.exact')
                              : t('mindView.contextInspect.current'),
                            badgeTone: hasExactContextInspect ? 'exact' : 'current',
                            notice: t('mindView.contextInspect.reader.notice'),
                            closeLabel: t('mindView.contextInspect.reader.close'),
                          })}
                        >
                          <BookOpen size={13} />
                          {t('mindView.contextInspect.reader.open')}
                        </button>
                      )}
                      <button
                        className="context-inspect-copy"
                        type="button"
                        onClick={() => {
                          void copyTextToClipboard(contextInspectContent)
                            .then(() => {
                              setContextInspectCopied(true)
                              window.setTimeout(() => setContextInspectCopied(false), 1400)
                            })
                            .catch(() => setError(t('errors.copyFailed')))
                        }}
                      >
                        {contextInspectCopied ? <Check size={13} /> : <Copy size={13} />}
                        {contextInspectCopied ? t('mindView.contextInspect.copied') : t('mindView.contextInspect.copy')}
                      </button>
                    </div>
                  </header>
                  <pre>{contextInspectContent || t('mindView.contextInspect.empty')}</pre>
                  <footer>
                    {hasExactContextInspect
                      ? t('mindView.contextInspect.ephemeralNotice')
                      : t('mindView.contextInspect.reconstructedNotice')}
                  </footer>
                </div>
              </details>}

              {cognitionView === 'prompt' && (
                <section className="system-prompt-inspector">
                  <header>
                    <div>
                      <small>{t('systemPrompt.eyebrow').toUpperCase()}</small>
                      <h2>{t('systemPrompt.title')}</h2>
                      <p>{t('systemPrompt.description')}</p>
                    </div>
                    {systemPrompt && <span>{systemPrompt.profile}</span>}
                  </header>
                  {systemPromptLoading ? (
                    <div className="system-prompt-empty"><LoaderCircle className="spinning" size={18} />{t('systemPrompt.loading')}</div>
                  ) : systemPrompt ? (
                    <>
                      <div className="system-prompt-meta">
                        <div><small>{t('systemPrompt.profile').toUpperCase()}</small><strong>{systemPrompt.profile}</strong></div>
                        <div><small>SHA-256</small><strong title={systemPrompt.sha256}>{shortId(systemPrompt.sha256, 28)}</strong></div>
                        <div><small>{t('systemPrompt.characters').toUpperCase()}</small><strong>{systemPrompt.chars.toLocaleString()}</strong></div>
                        <div><small>{t('systemPrompt.bytes').toUpperCase()}</small><strong>{systemPrompt.bytes.toLocaleString()}</strong></div>
                      </div>
                      <nav>
                        <button
                          type="button"
                          onClick={() => setSexprReader({
                            source: systemPrompt.content,
                            eyebrow: t('systemPrompt.reader.eyebrow'),
                            title: t('systemPrompt.reader.title'),
                            description: t('systemPrompt.reader.description'),
                            badge: systemPrompt.profile,
                            badgeTone: 'exact',
                            notice: t('systemPrompt.reader.notice'),
                            closeLabel: t('systemPrompt.reader.close'),
                          })}
                        >
                          <BookOpen size={13} />{t('sexprReader.open')}
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            void copyTextToClipboard(systemPrompt.content)
                              .then(() => {
                                setSystemPromptCopied(true)
                                window.setTimeout(() => setSystemPromptCopied(false), 1400)
                              })
                              .catch(() => setError(t('errors.copyFailed')))
                          }}
                        >
                          {systemPromptCopied ? <Check size={13} /> : <Copy size={13} />}
                          {systemPromptCopied ? t('sexprReader.copied') : t('sexprReader.copy')}
                        </button>
                        <button type="button" onClick={() => void loadSystemPrompt()}>
                          <RefreshCw size={13} />{t('systemPrompt.refresh')}
                        </button>
                      </nav>
                      <pre>{systemPrompt.content}</pre>
                      <footer>{t('systemPrompt.notice')}</footer>
                    </>
                  ) : (
                    <div className="system-prompt-empty">{t('systemPrompt.unavailable')}</div>
                  )}
                </section>
              )}

              {cognitionView === 'recall' && <>
                <form className="recall-search" onSubmit={event => { event.preventDefault(); void searchRecall() }}>
                  <input value={recallQuery} onChange={event => setRecallQuery(event.target.value)} placeholder={t('mindView.searchPlaceholder')} />
                  <button type="submit" disabled={recallBusy || !recallQuery.trim()}><Database size={14} /> {recallBusy ? t('mindView.searching') : t('mindView.search')}</button>
                  {recallIndex && <small className={recallIndex.capability.indexed ? 'indexed' : 'degraded'}>{recallIndex.capability.mode} · {recallIndex.event_documents + recallIndex.frame_documents}</small>}
                </form>
                {recallMatches.length > 0 && <div className="recall-results">{recallMatches.map(hit => (
                  <button
                    key={`${hit.document_kind}-${hit.document_id}`}
                    type="button"
                    onClick={() => {
                      if (hit.document_kind !== 'frame') return
                      setSelectedFrameId(hit.document_id)
                      selectCognitionView('mind')
                    }}
                  >
                    <span><b>{hit.document_kind}</b><strong>{hit.document_id}</strong>{hit.retired && <em>{t('mindView.retired')}</em>}</span>
                    <small>{hit.preview}</small>
                  </button>
                ))}</div>}
                {recallMatches.length === 0 && <div className="cognition-empty-panel"><Database size={20} /><strong>{t('cognition.recall.emptyTitle')}</strong><span>{t('cognition.recall.emptyDescription')}</span></div>}
              </>}

              {cognitionView === 'mind' && <>
              <div className="mind-grid">
                <div className="frame-library">
                  <header>
                    <span>{t('mindView.frameLibrary').toUpperCase()}</span>
                    <div>
                      <button
                        aria-pressed={activeFramesOnly}
                        className={activeFramesOnly ? 'is-active' : ''}
                        type="button"
                        onClick={() => setActiveFramesOnly(current => !current)}
                      >
                        <Filter size={11} />
                        {t('mindView.activeFramesOnly')}
                      </button>
                      <b>r{contextView?.state.version ?? 0}</b>
                    </div>
                  </header>
                  <div className="frame-list">
                    {visibleFrames.map(frame => (
                      <button className={frame.id === effectiveSelectedFrameId ? 'is-selected' : ''} key={frame.id} type="button" onClick={() => setSelectedFrameId(frame.id)}>
                        <span><strong>{frame.id}</strong><small>r{frame.revision} · v{frame.updated_version} · {t('mindView.sourceCount', { count: frame.sources.length })}</small></span>
                        <div className="frame-badges">
                          {protectedFrames.has(frame.id) && <em className="protected" title={t('mindView.protected')}><LockKeyhole size={9} /> {t('mindView.protected')}</em>}
                          {retired.has(frame.id) ? <em>{t('mindView.retired').toUpperCase()}</em> : retiring[frame.id] ? <em className="retiring">{t('mindView.retiring').toUpperCase()}</em> : null}
                        </div>
                      </button>
                    ))}
                    {visibleFrames.length === 0 && <div className="frame-list-empty">{activeFramesOnly ? t('mindView.emptyActiveFrames') : t('mindView.emptyFrame')}</div>}
                  </div>
                </div>

                <article className="frame-inspector">
                  {selectedFrame ? (
                    <>
                      <header>
                        <span><small>{t('mindView.frame').toUpperCase()}</small><strong>{selectedFrame.id}</strong></span>
                        <div className="frame-inspector-actions">
                          <em>{t('mindView.revision', { revision: selectedFrame.revision })}</em>
                          <button
                            type="button"
                            onClick={() => setSexprReader({
                              source: selectedFrame.body,
                              eyebrow: t('mindView.frameReader.eyebrow'),
                              title: selectedFrame.id,
                              description: t('mindView.frameReader.description'),
                              badge: t('mindView.revision', { revision: selectedFrame.revision }),
                              badgeTone: 'current',
                              notice: t('mindView.frameReader.notice'),
                              closeLabel: t('mindView.frameReader.close'),
                            })}
                          >
                            <BookOpen size={12} />{t('sexprReader.open')}
                          </button>
                        </div>
                      </header>
                      <div className="frame-lifecycle">
                        <strong>{retired.has(selectedFrame.id) ? t('mindView.retired') : selectedRetirement ? t('mindView.retiring') : t('mindView.active')}</strong>
                        {selectedRetirement && <span>{t('mindView.remainingTicks', { count: Math.max(0, selectedRetirement.eligible_at_tick - (contextView?.cognitive_clock.tick ?? 0)) })} · {selectedRetirement.reason}</span>}
                        <div>
                          {(retired.has(selectedFrame.id) || selectedRetirement) && <button type="button" disabled={mutatingFrameId === selectedFrame.id} onClick={() => void mutateFrameLifecycle(selectedFrame.id, 'restore')}>{t('mindView.restore')}</button>}
                          <button type="button" disabled={mutatingFrameId === selectedFrame.id} onClick={() => void mutateFrameLifecycle(selectedFrame.id, protectedFrames.has(selectedFrame.id) ? 'unprotect' : 'protect')}>{protectedFrames.has(selectedFrame.id) ? t('mindView.unprotect') : t('mindView.protect')}</button>
                        </div>
                      </div>
                      <pre>{selectedFrame.body}</pre>
                      <div className="frame-meta">
                        <div><small>{t('mindView.created').toUpperCase()}</small><strong>v{selectedFrame.created_version}</strong></div>
                        <div><small>{t('mindView.updated').toUpperCase()}</small><strong>v{selectedFrame.updated_version}</strong></div>
                        <div><small>{t('mindView.sources').toUpperCase()}</small><strong>{selectedFrame.sources.length}</strong></div>
                        <div><small>{t('mindView.protected').toUpperCase()}</small><strong>{protectedFrames.has(selectedFrame.id) ? t('mindView.yes') : t('mindView.no')}</strong></div>
                        <div><small>{t('mindView.provenance.state').toUpperCase()}</small><strong>{t(`mindView.provenance.states.${selectedFrame.provenance.state}`)}</strong></div>
                        <div><small>{t('mindView.provenance.formedPrincipal').toUpperCase()}</small><strong>{selectedFrame.provenance.formed_principal_id ? shortId(selectedFrame.provenance.formed_principal_id, 24) : '—'}</strong></div>
                        <div><small>{t('mindView.provenance.formedSession').toUpperCase()}</small><strong>{selectedFrame.provenance.formed_session_id ? shortId(selectedFrame.provenance.formed_session_id, 24) : '—'}</strong></div>
                        <div><small>{t('mindView.provenance.evidence').toUpperCase()}</small><strong>{selectedFrame.provenance.source_principal_ids.length}P · {selectedFrame.provenance.source_session_ids.length}S</strong></div>
                      </div>
                      {selectedFrame.sources.length > 0 && <div className="source-list">{selectedFrame.sources.map(source => <span key={source}>{source}</span>)}</div>}
                      {(selectedFrame.provenance.source_principal_ids.length > 0 || selectedFrame.provenance.source_session_ids.length > 0) && (
                        <section className="frame-provenance">
                          <h3>{t('mindView.provenance.lineage').toUpperCase()}</h3>
                          <div>{selectedFrame.provenance.source_principal_ids.map(id => <span key={`principal-${id}`}>P · {id}</span>)}</div>
                          <div>{selectedFrame.provenance.source_session_ids.map(id => <span key={`session-${id}`}>S · {id}</span>)}</div>
                        </section>
                      )}
                      <section className="relations"><h3>{t('mindView.relationsTitle').toUpperCase()}</h3>{(contextView?.state.relations ?? []).filter(item => item.subject === selectedFrame.id || item.object === selectedFrame.id).map((item, index) => <div key={`${item.subject}-${item.relation}-${item.object}-${index}`}><span>{item.subject}</span><b>{item.relation}</b><span>{item.object}</span></div>)}</section>
                      <section className="relations lineage"><h3>{t('mindView.lineage').toUpperCase()}</h3>{(selectedFrameLineage?.edges ?? []).map((item, index) => <div key={`${item.subject}-${item.relation}-${item.object}-${index}`}><span>{item.subject}</span><b>{item.relation}</b><span>{item.object}</span></div>)}{selectedFrameLineage?.truncated && <small>{t('mindView.lineageTruncated')}</small>}</section>
                    </>
                  ) : <div className="small-empty">{t('mindView.emptyFrame')}</div>}
                </article>
              </div>
              <section className="mind-transaction-history">
                <header><span>{t('mindView.transactions.title').toUpperCase()}</span><small>{t('mindView.transactions.subtitle')}</small></header>
                <div>
                  {(mindTransactionPage?.events ?? []).slice().reverse().map(event => (
                    <details key={event.id}>
                      <summary><code>#{event.sequence ?? '—'}</code><strong>{String(event.payload.reason ?? t('mindView.transactions.updated'))}</strong><time>{formatTime(event.timestamp, i18n.language)}</time><ChevronDown size={13} /></summary>
                      <pre>{JSON.stringify(event.payload, null, 2)}</pre>
                    </details>
                  ))}
                  {(mindTransactionPage?.events.length ?? 0) === 0 && <div className="small-empty">{t('mindView.transactions.empty')}</div>}
                </div>
              </section>
              </>}

              {cognitionView === 'attention' && <div className="attention-view">
                <section className="context-facts cognition-attention">
                  <div><small>{t('mindView.sessionWindow').toUpperCase()}</small><strong>{Math.round((contextView?.session_working_set.active_window_secs ?? 0) / 3600)}h</strong><span>{t('mindView.sessionWindowDetail', { count: contextView?.session_working_set.max_sessions ?? 0 })}</span></div>
                  <div><small>{t('mindView.pressure').toUpperCase()}</small><strong>{statusLabel(contextView?.pressure.level ?? 'normal', t)}</strong><span>{contextView?.pressure.token_accuracy ?? 'estimate'}</span></div>
                  <div><small>{t('mindView.checkpoints').toUpperCase()}</small><strong>{contextView?.state.checkpoints.length ?? 0}</strong><span>{t('mindView.checkpointsDetail')}</span></div>
                  <div><small>{t('mindView.recallIndex').toUpperCase()}</small><strong>{recallIndex?.capability.indexed ? t('mindView.indexed') : t('mindView.degraded')}</strong><span>{recallIndex?.capability.detail ?? t('mindView.indexUnknown')}</span></div>
                </section>
                <section className="working-set-board">
                  <header>
                    <div><span>{t('mindView.attention.workingSet').toUpperCase()}</span><strong>{contextView?.session_working_set.selection ?? '—'}</strong></div>
                    <small>{t('mindView.attention.population', {
                      full: contextView?.session_working_set.full_session_ids.length ?? 0,
                      metadata: contextView?.session_working_set.metadata_only_session_ids.length ?? 0,
                    })}</small>
                  </header>
                  <div className="working-set-exclusions">
                    {Object.entries(contextView?.session_working_set.excluded ?? {}).map(([reason, count]) => (
                      <span key={reason}>{t(`mindView.attention.exclusions.${reason}`)} <b>{count}</b></span>
                    ))}
                  </div>
                  <div className="working-set-sessions">
                    {(contextView?.sessions ?? []).map(projected => (
                      <article key={projected.session.id}>
                        <span className={`projection-state ${projected.projection}`}>{projected.projection}</span>
                        <div>
                          <strong>{projected.session.title}</strong>
                          <small>{shortId(projected.session.id, 32)} · {projected.principal_ids?.length ?? 0}P · {formatAgo(projected.session.last_activity_at, t)}</small>
                          {projected.session.attention_reason && <p>{projected.session.attention_reason}</p>}
                        </div>
                        <span className={`attention-state ${projected.session.attention_state ?? 'active'}`}>{projected.session.attention_state ?? 'active'}</span>
                      </article>
                    ))}
                    {(contextView?.sessions.length ?? 0) === 0 && <div className="small-empty">{t('mindView.attention.empty')}</div>}
                  </div>
                </section>
                <section className="observation-board">
                  <header><span>{t('mindView.attention.observations').toUpperCase()}</span><small>{t('mindView.attention.observationHint')}</small></header>
                  <div>
                    {(contextView?.observations ?? []).slice(-40).reverse().map(observation => (
                      <article key={observation.id}>
                        <code>{observation.reference}</code>
                        <span><strong>{observation.topic}</strong><small>{observation.actor} · {observation.session_id ? shortId(observation.session_id, 22) : t('mindView.attention.contextScope')}</small></span>
                        <p>{observation.preview}</p>
                        {observation.protected && <em>{t('mindView.attention.protected')}</em>}
                      </article>
                    ))}
                    {(contextView?.observations.length ?? 0) === 0 && <div className="small-empty">{t('mindView.attention.noObservations')}</div>}
                  </div>
                </section>
              </div>}
            </section>
          )}
        </div>

        <footer className="composer-area">
          <div
            className={`composer-control-strip ${composerPendingApprovals.length > 0 ? 'has-approval' : ''}`}
            data-policy-open={mobileComposerControlsOpen ? 'true' : 'false'}
          >
            <button className={`composer-task-status ${taskStrip.state}`} type="button" onClick={() => setView(current => current === 'scheduler' ? 'dialogue' : 'scheduler')} title={t('nav.toggleTasks')}>
              <i className={composerActivations.length || turnPending ? 'busy' : taskStrip.state} />
              <strong>{turnPending ? turnStatus : taskStrip.label}</strong>
              {!turnPending && <span>{taskStrip.summary}</span>}
              <em>{t('composer.status.summary', {
                dialogue: composerDialogueCount,
                executing: composerExecutionCount,
                waiting: composerWaitingCount,
              })}</em>
            </button>
            <button
              className={`composer-policy-toggle ${selectedPermissionMode === 'full_access' ? 'is-danger' : selectedExecutionTargetStatus === 'offline' ? 'is-unavailable' : ''}`}
              type="button"
              aria-expanded={mobileComposerControlsOpen}
              aria-controls="composer-policy-controls"
              title={mobileComposerControlsOpen ? t('composer.controlsCollapse') : t('composer.controlsExpand')}
              onClick={() => setMobileComposerControlsOpen(open => !open)}
            >
              <SlidersHorizontal size={11} />
              <span>{t('composer.controlsToggle')}</span>
              {(selectedPermissionMode === 'full_access' || selectedExecutionTargetStatus === 'offline') && (
                <i className="composer-policy-toggle-dot" aria-hidden="true" />
              )}
              <ChevronDown className="composer-policy-toggle-chevron" size={11} aria-hidden="true" />
            </button>
            {composerPendingApprovals[0] && (
              <div className="composer-approval-actions" aria-label={t('work.approvals.quickActions')}>
                <button
                  className="allow"
                  disabled={Boolean(decidingApprovalId)}
                  type="button"
                  onClick={() => void decideApproval(composerPendingApprovals[0], 'allow_once')}
                >
                  <Check size={12} /> {t('work.approvals.allowOnce')}
                </button>
                {composerPendingApprovalEntries[0]?.initiatingPrincipalId && composerPendingApprovalEntries[0]?.allowsReusableApproval && (
                  <>
                    <button
                      disabled={Boolean(decidingApprovalId)}
                      type="button"
                      onClick={() => void decideApproval(composerPendingApprovals[0], 'allow_thread')}
                    >
                      <GitBranch size={12} /> {t('work.approvals.allowThread')}
                    </button>
                    {composerPendingApprovalEntries[0]?.hasObjectiveScope && <button
                      disabled={Boolean(decidingApprovalId)}
                      type="button"
                      onClick={() => void decideApproval(composerPendingApprovals[0], 'allow_objective')}
                    >
                      <Layers3 size={12} /> {t('work.approvals.allowObjective')}
                    </button>}
                    <button
                      className="session-rule"
                      disabled={Boolean(decidingApprovalId)}
                      type="button"
                      onClick={() => void decideApproval(composerPendingApprovals[0], 'allow_session')}
                    >
                      <KeyRound size={12} /> {t('work.approvals.allowSession')}
                    </button>
                  </>
                )}
                <button type="button" onClick={() => setView('scheduler')}>
                  {t('work.approvals.viewAll', { count: composerPendingApprovals.length })}
                </button>
                <button
                  className="deny"
                  disabled={Boolean(decidingApprovalId)}
                  type="button"
                  onClick={() => void decideApproval(composerPendingApprovals[0], 'deny')}
                >
                  <Square size={11} /> {t('work.approvals.deny')}
                </button>
              </div>
            )}
            <div className="composer-policy-controls" id="composer-policy-controls">
              <label
                className={`composer-reasoning-control composer-permission-control ${selectedPermissionMode === 'full_access' ? 'is-danger' : ''}`}
                title={t('permission.title')}
              >
                <LockKeyhole size={11} />
                <select
                  aria-label={t('permission.label')}
                  disabled={changingPermission || !selectedSessionId}
                  value={selectedPermissionMode}
                  onChange={event => void changePermissionMode(event.target.value)}
                >
                  {selectedPermissionMode === 'custom' && (
                    <option value="custom" disabled>{t('permission.customDefault')}</option>
                  )}
                  <option value="auto_review">{t('permission.autoApproval')}</option>
                  <option value="request_approval">{t('permission.requestApproval')}</option>
                  <option value="full_access">{t('permission.fullAccess')}</option>
                </select>
              </label>
              <label
                className={`composer-reasoning-control composer-target-control ${
                  selectedExecutionTargetStatus === 'online'
                    ? 'is-ready'
                    : selectedExecutionTargetStatus === 'sleeping'
                      ? 'is-sleeping'
                      : 'is-unavailable'
                }`}
                title={selectedExecutionTargetStatus === 'sleeping'
                  ? t('executionTarget.sleepingTitle', { minutes: sandboxIdleMinutes })
                  : t('executionTarget.title')}
              >
                {isCloudSandboxTarget(selectedExecutionTarget, cloudSandbox) ? <Cloud size={11} /> : <Monitor size={11} />}
                <select
                  aria-label={t('executionTarget.label')}
                  disabled={changingExecutionTarget || !selectedSessionId}
                  value={selectedExecutionTargetId ?? '__runtime__'}
                  onFocus={ensureExecutionTargetCatalog}
                  onPointerDown={ensureExecutionTargetCatalog}
                  onChange={event => void changeExecutionTarget(event.target.value)}
                >
                  <option value="__runtime__">
                    {inheritedExecutionTargetReady
                      ? t('executionTarget.localDefault')
                      : t('executionTarget.noDefault')}
                  </option>
                  {selectedExecutionTargetId && !selectedExecutionTarget && (
                    <option value={selectedExecutionTargetId} disabled>
                      {t('executionTarget.missing', { id: selectedExecutionTargetId })}
                    </option>
                  )}
                  {selectableExecutionTargets.map(target => {
                    const label = executionTargetLabels.get(target.id) ?? executionTargetLabel(target)
                    const targetStatus = resolveExecutionTargetStatus(target, cloudSandbox, sandboxClockNowMs)
                    const isWaking = target.id === selectedExecutionTargetId && selectedExecutionTargetWaking
                    return (
                      <option key={target.id} value={target.id} disabled={targetStatus === 'offline'}>
                        {targetStatus === 'online'
                          ? label
                          : targetStatus === 'sleeping'
                            ? (isWaking
                              ? t('executionTarget.waking', { target: label })
                              : t('executionTarget.sleepingAutoWake', { target: label }))
                            : t('executionTarget.offline', { target: label })}
                      </option>
                    )
                  })}
                </select>
              </label>
              {executionTargetNeedsOnboarding && (
                <button
                  className="composer-policy-control composer-target-onboarding"
                  type="button"
                  title={t('executionTarget.connectHint')}
                  onClick={() => setView('runtime')}
                >
                  <Plus size={11} /> {t('executionTarget.connect')}
                </button>
              )}
              {modelOptions.length > 0 ? (
                <label className={`composer-model-control ${selectedModelOption ? 'ok' : ''}`} title={t('model.sessionSelectorTitle')}>
                  <Bot size={11} />
                  <select
                    aria-label={t('model.sessionSelector')}
                    disabled={changingModel || !selectedSessionId}
                    value={selectedSession?.model_alias ?? '__runtime__'}
                    onChange={event => void changeModel(event.target.value)}
                  >
                    <option value="__runtime__">{t('model.runtimeDefault', { model: status?.model ?? '—' })}</option>
                    {!selectedModelOption && selectedSession?.model_alias && <option value={selectedSession.model_alias} disabled>{t('model.chooseAvailable')}</option>}
                    {modelOptions.map(option => (
                      <option key={option.id} value={option.id}>{option.label}</option>
                    ))}
                  </select>
                </label>
              ) : (
                <button
                  className="composer-model-control is-empty"
                  type="button"
                  title={status?.model_catalog_error || t('model.manageModelsHint')}
                  onClick={() => setView('providers')}
                >
                  <Bot size={11} />{t('model.manageModels')}
                </button>
              )}
              <label className="composer-reasoning-control" title={t('reasoning.title')}>
                <Gauge size={11} />
                <select
                  aria-label={t('reasoning.label')}
                  disabled={changingReasoning || !selectedSessionId || reasoningEffortOptions.length === 0}
                  value={selectedReasoningEffort ?? ''}
                  onChange={event => {
                    if (event.target.value) void changeReasoningEffort(event.target.value)
                  }}
                >
                  {reasoningEffortOptions.length === 0 && <option value="">{t('reasoning.unavailable')}</option>}
                  {reasoningEffortOptions.includes('none') && <option value="none">{t('reasoning.off')}</option>}
                  {reasoningEffortOptions.includes('low') && <option value="low">{t('reasoning.low')}</option>}
                  {reasoningEffortOptions.includes('medium') && <option value="medium">{t('reasoning.medium')}</option>}
                  {reasoningEffortOptions.includes('high') && <option value="high">{t('reasoning.high')}</option>}
                  {reasoningEffortOptions.includes('xhigh') && <option value="xhigh">{t('reasoning.xhigh')}</option>}
                  {reasoningEffortOptions.includes('max') && <option value="max">{t('reasoning.max')}</option>}
                </select>
              </label>
              <div className="context-budget-selector" ref={contextTokenBudgetRef}>
                <button
                  className={`composer-policy-control context-budget-button ${contextTokenBudgetOpen ? 'is-active' : ''}`}
                  type="button"
                  aria-expanded={contextTokenBudgetOpen}
                  disabled={!selectedContextId}
                  title={t('contextBudget.title')}
                  onClick={() => setContextTokenBudgetOpen(open => !open)}
                >
                  <CircleDot size={11} />
                  <span>{capacityLabel}</span>
                </button>
                {selectedBudget && (
                  <div
                    className="context-budget-popover"
                    popover="auto"
                    ref={contextTokenBudgetPopoverRef}
                    onToggle={event => setContextTokenBudgetOpen(event.currentTarget.matches(':popover-open'))}
                  >
                    <header>
                      <strong>{t('contextBudget.title')}</strong>
                      {contextBudgetModelLabel && <em>{contextBudgetModelLabel}</em>}
                    </header>
                    <div className="context-budget-metrics">
                      <span><small>{t('contextBudget.used')}</small><strong>{recentLabel}</strong></span>
                      <span><small>{t('contextBudget.remaining')}</small><strong>
                        {capacity.remainingTokens === null ? '—' : formatContextCapacity(capacity.remainingTokens)}
                      </strong></span>
                      {capacity.reservedRatio > 0 && (
                        <span><small>{t('contextBudget.reserve')}</small><strong>{formatContextCapacity(capacity.reservedTokens)}</strong></span>
                      )}
                      <span><small>{t('contextBudget.effective')}</small><strong>{capacityLabel}</strong></span>
                    </div>
                    <div className="context-budget-mode">
                      <button
                        className={contextTokenBudgetDraft.trim() === '' ? 'is-selected' : ''}
                        type="button"
                        onClick={() => setContextTokenBudgetDraft('')}
                      >
                        {t('contextBudget.auto')}
                      </button>
                      {contextTokenBudgetPresets.map(value => (
                        <button
                          className={Number(contextTokenBudgetDraft) === value ? 'is-selected' : ''}
                          key={value}
                          type="button"
                          onClick={() => setContextTokenBudgetDraft(String(value))}
                        >
                          {formatContextCapacity(value * 1024)}
                        </button>
                      ))}
                    </div>
                    <input
                      aria-label={t('contextBudget.slider')}
                      type="range"
                      min={contextTokenBudgetSliderMin}
                      max={contextTokenBudgetSliderMax}
                      step={1}
                      value={contextTokenBudgetSliderValue}
                      onChange={event => setContextTokenBudgetDraft(event.target.value)}
                    />
                    {!contextTokenBudgetDraftValid && (
                      <p className="context-budget-validation" role="alert">
                        {parsedContextTokenBudgetDraft !== null && parsedContextTokenBudgetDraft > 0
                          ? t('contextBudget.tooLarge', { maximum: formatContextCapacity(capacity.maxTotalTokens!) })
                          : capacity.reservedTokens > 0
                            ? t('contextBudget.tooSmall', { reserve: formatContextCapacity(capacity.reservedTokens) })
                            : t('contextBudget.positive')}
                      </p>
                    )}
                    <footer>
                      <label className="context-budget-exact">
                        <span>{t('contextBudget.requested')}</span>
                        <input
                          inputMode="decimal"
                          min={(capacity.reservedTokens + 1) / 1024}
                          max={contextTokenBudgetSliderMax}
                          step="any"
                          placeholder={t('contextBudget.autoPlaceholder', { capacity: capacityLabel })}
                          type="number"
                          value={contextTokenBudgetDraft}
                          onChange={event => setContextTokenBudgetDraft(event.target.value)}
                        />
                      </label>
                      <button
                        type="button"
                        disabled={!contextTokenBudgetChanged || changingContextTokenBudget}
                        onClick={() => void changeContextTokenBudget(parsedContextTokenBudgetDraft)}
                      >
                        {changingContextTokenBudget ? t('contextBudget.saving') : t('contextBudget.save')}
                      </button>
                    </footer>
                  </div>
                )}
              </div>
            </div>
          </div>
          <div className="composer-box-anchor">
            {view === 'dialogue' && (conversationLayout === 'split' ? (showJumpToLatestConversation || showJumpToLatestExecution) : showJumpToLatestConversation) && (
              <button
                className="scroll-to-latest-button"
                type="button"
                onClick={jumpToLatestMessages}
                aria-label={t('conversation.jumpToLatest')}
                title={t('conversation.jumpToLatest')}
              >
                <ArrowDown size={12} strokeWidth={2.1} aria-hidden="true" />
              </button>
            )}
            <Composer
              questionContainerRef={setQuestionComposerSlot}
              selectionRequest={selectionRequest}
              onSelectionRequestHandled={consumeSelectionRequest}
              directedCandidates={[
                ...composerThreads.filter(canSteerThread).map(item => ({ destination: threadDestination(item), label: `${shortId(item.thread.id)} · ${threadAssignment(item) ?? t('steering.intentUnknown')}`, sessionId: item.thread.session_id })),
                ...runningObjectives.filter(item => item.coordinator_session_id === selectedSessionId).map(item => ({ destination: objectiveReplyDestination(item), label: `${shortId(item.id)} · ${item.stated_objective}`, sessionId: item.coordinator_session_id })),
              ]}
              key={`${status?.principal_id ?? 'principal'}:${selectedSessionId || 'unbound'}`}
              inputRef={composerInputRef}
              principalId={status?.principal_id ?? ''}
              selectedSessionId={selectedSessionId}
              sending={sending}
              readOnly={observingForeignPrincipal}
              quotes={quotes}
              activeQuoteId={activeQuoteId}
              t={t}
              onActiveQuoteIdChange={setActiveQuoteId}
              onRemoveQuote={removeQuote}
              onUpdateQuoteComment={updateQuoteComment}
              onSend={sendMessage}
              onError={setError}
              modelInputPolicy={status?.model_input}
              sessionCandidates={sessions}
              currentAgentId={selectedAgentId}
              currentContextId={selectedContextId}
            />
          </div>
          <div className="composer-footer-row">
            <div className="shortcut-row"><span>{t('composer.shortcuts.send')}</span><span>{t('composer.shortcuts.newline')}</span><span>{t('composer.shortcuts.tasks')}</span><span>{t('composer.shortcuts.mind')}</span><span>{t('composer.shortcuts.back')}</span></div>
            <div className="composer-telemetry" aria-label={t('nav.runtime')}>
              <span
                className={`token-usage pressure-${capacity.overflowTokens > 0 ? 'critical' : 'normal'}`}
                title={t(recentInput ? 'model.inputUsage' : 'model.unknownInput',
                  { used: recentLabel, limit: capacityLabel })}
              >
                {recentLabel} / {capacityLabel}
              </span>
              <span
                className="token-usage exact-usage"
                title={[
                  t('model.actualUsageTitle', {
                    attempts: modelUsagePage?.totals.attempts ?? 0,
                    input: compactTokens(modelUsagePage?.totals.input_tokens),
                    output: compactTokens(modelUsagePage?.totals.output_tokens),
                    cached: compactTokens(modelUsagePage?.totals.cached_input_tokens),
                  }),
                  modelUsagePage?.cost_totals?.[0]
                    ? t('model.actualCost', {
                        amount: modelUsagePage.cost_totals[0].amount.toFixed(6),
                        currency: modelUsagePage.cost_totals[0].currency,
                        version: modelUsagePage.cost_totals[0].pricing_version,
                      })
                    : t('model.costUnavailable'),
                ].join(' · ')}
              >Σ {compactTokens(modelUsagePage?.totals.total_tokens)}</span>
              <span className="connection-status" title={t('nav.connection')}><i className={`status-dot ${wsStatus === 'connected' ? '' : wsStatus === 'connecting' ? 'connecting' : 'disconnected'}`} />{t(`connection.${wsStatus}`)}</span>
            </div>
          </div>
          {error && (
            <div className="error-banner" role="alert">
              <span>{error}</span>
              <button type="button" aria-label={t('errors.dismiss')} onClick={() => setError('')}><X size={12} /></button>
            </div>
          )}
        </footer>
        <SelectionQuotePopup label={t('conversation.addToChat')} discussionLabel={t('discussion.title')} onAdd={addQuote} onDiscuss={selectedSessionId&&!observingForeignPrincipal?popup=>{
          if(!popup.eventId)return
          const event=events.find(item=>item.id===popup.eventId)
          const payload=event?.payload
          const clientId=payload?.client_message_id
          const attempt=payload?.publication_key??payload?.attempt_id??payload?.model_attempt_id
          const sourceKey=typeof clientId==='string'?`input:${clientId}`:typeof attempt==='string'?`publication:${attempt}`:`event:${popup.eventId}`
          commentDiscussions.open({key:sourceKey,title:selectedSession?.title??t('discussion.title'),text:popup.text,locator:{kind:'runtime-event',event_id:popup.eventId,anchor:popup.anchor}},popup)
        }:undefined}/>
        {view==='dialogue'&&<><CommentDiscussionMarks owner={commentDiscussions.marks}/><CommentDiscussionPanel controller={commentDiscussions.controller} point={commentDiscussions.point} readOnly={observingForeignPrincipal||!activePrincipalId}/></>}
      </section>
      {sexprReader && (
        <SExpressionReader
          request={sexprReader}
          t={t}
          onClose={() => setSexprReader(null)}
        />
      )}
      {appDialog && <AppDialog key={appDialog.id} request={appDialog} onResolve={resolveAppDialog} />}
      <UserInputDialogHost key={`${activePrincipalId ?? ''}:${observingForeignPrincipal}`} ref={userInputDialogRef}
        container={questionComposerSlot} onEngage={() => setView('dialogue')}
        onRelease={() => { if (shouldAutoFocusTextInput()) requestAnimationFrame(() => composerInputRef.current?.focus({ preventScroll: true })) }}
        principalId={activePrincipalId ?? ''} readOnly={observingForeignPrincipal || !activePrincipalId}
        onAccepted={() => { if (selectedSessionId && selectedContextId) void loadSession(selectedSessionId, selectedContextId) }} />
    </main>
  )
}
