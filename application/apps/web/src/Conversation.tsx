import {
  Fragment,
  memo,
  startTransition,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  useStartupSplashActive,
  useStartupSplashDeferWorkspace,
} from "./StartupButterflyStage.js";
import { ObjectResults, useScheduleReferences } from "./ObjectResults.js";
import { attachReferences, groupReferences } from "./reference-timeline.js";
import { createPortal } from "react-dom";
import { observeSupplementAttention } from "./supplement-attention.js";
import { SafeMarkdown } from "./SafeMarkdown.js";
import {
  AppInlineBlocks,
  stripAppInlineBlocks,
} from "./components/AppInlineBlocks.js";
import { isMachineDirectory } from "../../../packages/core/src/execution-files.js";
import { BrowserInputFile } from "./BrowserInputFile.js";
import { MessageFileLabel } from "./MessageFileLabel.js";
import { RuntimeMessageError } from "./RuntimeMessageError.js";
import { presentRuntimeErrors } from "./runtime-error-presentation.js";
import { EvaluationMessage } from "./EvaluationMessage.js";
import { evaluationDisplayText } from "../../../packages/core/src/evaluation-result.js";
import { copyText as copyMessage } from "./clipboard-text.js";
import { hasPrimaryShortcutModifier } from "./keyboard-shortcuts.js";
import { Tooltip } from "./ui/Tooltip.js";
import {
  MessageShareDialog,
  type MessageShareContent,
} from "./MessageShareDialog.js";
import {
  sameMessageActionPresentation,
  type MessageActionProps,
} from "./message-action-presentation.js";
import { ResponseWaiting } from "./ResponseWaiting.js";
import { PerchedButterflyTakeoff } from "./ThinkingButterfly.js";
import type { ActivityStatus, ActivityThread } from "./execution-activity.js";
import { ConversationSearch } from "./ConversationSearch.js";
import { inputIntents } from "../../../packages/core/src/input-intent.js";
import type { Workspace } from "../../../packages/core/src/model.js";
import { discussionId } from "../../../packages/core/src/model.js";
import { SentTextQuotes } from "./TextQuotes.js";
import { quoteSource } from "./text-quote-dom.js";
import {
  quotedInputText,
  type TextQuote,
  type TextQuoteSource,
} from "../../../packages/core/src/text-quotes.js";
import {
  conversationGroups,
  conversationTimeline,
  type ConversationRuntime,
} from "../../../packages/core/src/conversation.js";
import { actorName } from "./client.js";
import {
  hasUnreadReplies,
  focusedInputs,
  projectConversationReadScope,
  windowedConversationInputs,
  replyReceipts,
  type ReadReplies,
  type ReplyReceipt,
} from "./conversation-read.js";
import type { LiveMessage } from "../../../packages/core/src/live-conversation.js";
import {
  channelDeliveryUncertainty,
  isAttachmentDeliveryErrorClass,
  type ChannelDeliveryView,
  type ChannelKind,
} from "../../../packages/core/src/channels.js";
import {
  CHANNEL_UI_META,
  ChannelBrandIcon,
  deliveryErrorExplanation,
} from "./channels/ChannelBrandIcon.js";
import {
  ArrowDown,
  Wrench,
  ChevronRight,
  CornerDownRight,
  Copy,
  Check,
  Square,
  FilePlus2,
  BookOpen,
  Film,
  RotateCcw,
  LoaderCircle,
  Clock3,
  CircleHelp,
  MessageSquarePlus,
  Pause,
  Link2,
  Search,
  SquarePen,
  Forward,
  Image as ImageIcon,
  Bot,
  UserRound,
} from "lucide-react";
import { isCollaboratorActantId } from "./collaborators/collaborator-helpers.js";
import {
  scriptOutputKey,
  type ScriptOutput,
} from "../../../packages/core/src/script-delivery.js";
import { scriptKindLabels } from "../../../packages/core/src/script-studio.js";
import type { WorkspaceClient } from "./client.js";
import { ObjectIcon, kindLabel } from "./ui/ObjectIcon.js";
import { BrandMark } from "./BrandMark.js";
import { Button } from "./components/ui/index.js";
import {
  extractLeadingLibraryRefs,
} from "./features/content/library-reference-format.js";
import {
  isStagedDraftExecutionFile,
  stagedDraftDisplayTitle,
} from "./features/content/staged-drafts.js";
import { AttachmentPreview } from "./AttachmentPreview.js";
import {
  conversationDate,
  isPendingResponse,
  responseAnswered,
  messageSourceSummary,
  responseWaitingPresentation,
  unsentLocalInputAction,
} from "./conversation-presentation.js";
import { ApprovalList } from "./ApprovalCard.js";
import { liveToolPresentation } from "./execution-presentation.js";
import { inputExecutionActivityPresentation } from "./execution-activity.js";
import { isPhysicalWorkToolMessage } from "./execution-activity.js";
import { inputExecutionRecordStatus } from "./message-execution-record.js";
import { MessageActivityLink } from "./MessageActivityLink.js";
import {
  isDirectedContinuation,
  type InputContinuation,
} from "../../../packages/core/src/continuation.js";
import type { CognitiveAppObjectLocator } from "../../../packages/core/src/cognitive-app-object-locator.js";
import { cognitiveWorkSurfaceKey } from "./host/work-surface.js";

import {
  useConversationViewportState,
  useConversationViewportCommit,
  useConversationMessageReveal,
  type ExchangePosition,
} from "./features/exchange/useConversationViewport.js";
import { deriveConversationNavAnchors } from "./features/exchange/conversation-navigation-model.js";
import { ConversationMessageNavigator } from "./features/exchange/ConversationMessageNavigator.js";

export type { ExchangePosition } from "./features/exchange/useConversationViewport.js";
import { t, useLocale } from "./i18n/index.js";
import { intlLocale } from "./i18n/format.js";

const getDialogueStarterPrompts = () =>
  [
    {
      label: t("conversation.starter.planLabel"),
      prompt: t("conversation.starter.planPrompt"),
    },
    {
      label: t("conversation.starter.draftLabel"),
      prompt: t("conversation.starter.draftPrompt"),
    },
    {
      label: t("conversation.starter.organizeLabel"),
      prompt: t("conversation.starter.organizePrompt"),
    },
  ] as const;

function sameRowDeps(a: readonly unknown[], b: readonly unknown[]) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (!Object.is(a[i], b[i])) return false;
  }
  return true;
}

/** The conversation shares the primary column with objects and the global composer. */
export function Conversation({
  inputs: allInputs,
  state,
  runtime,
  messages,
  streamConnected,
  seenReplies,
  onRead,
  conversationId,
  onRetry: onRetryProp,
  onEditFailedInput: onEditFailedInputProp,
  onDiscardFailedInput: onDiscardFailedInputProp,
  onResend: onResendProp,
  client,
  onOpen: onOpenProp,
  onOpenStagedDraft: onOpenStagedDraftProp,
  onOpenScript: onOpenScriptProp,
  onNotice: onNoticeProp,
  positions,
  revealInputId,
  revealFollow = true,
  revealNonce = 0,
  sourceJump,
  onSourceJump,
  onInspect: onInspectProp,
  onSupplement: onSupplementProp,
  focusedArtifactId,
  focusedApplicationId,
  focusedCognitiveObject,
  onOpenCognitiveObject: onOpenCognitiveObjectProp,
  toolbarTarget,
  searchToolbarTarget,
  onSearchEngage,
  onFocusComposer,
  onOpenQuote: onOpenQuoteProp,
  quoteReveal,
  onQuoteUnavailable,
  hasEarlierHistory,
  onLoadEarlierHistory,
  searchProjectId,
  notice,
  dialogueCanvas = false,
  onPickStarterPrompt,
  channelDeliveries,
  onRetryChannelDelivery: onRetryChannelDeliveryProp,
  retryingDeliveryIds,
  activeChannelKind,
  observationMode = false,
  observationPartnerName,
  observationPartnerKind,
  observationAgentName,
  showAgentSpeaker = false,
  unwindowedInputs = false,
  extraItems,
  afterMessages,
  onForwardReply: onForwardReplyProp,
  forwardReplyLabel,
}: {
  dialogueCanvas?: boolean;
  observationMode?: boolean;
  observationPartnerName?: string;
  observationPartnerKind?: "agent" | "human";
  observationAgentName?: string;
  showAgentSpeaker?: boolean;
  unwindowedInputs?: boolean;
  extraItems?: Array<{
    id: string;
    createdAt: string;
    versionKey?: string;
    render: () => ReactNode;
  }>;
  afterMessages?: ReactNode;
  onForwardReply?: (replyText: string) => void;
  forwardReplyLabel?: string;
  onPickStarterPrompt?: (prompt: string) => void;
  channelDeliveries?: ReadonlyMap<string, ChannelDeliveryView>;
  onRetryChannelDelivery?: (deliveryId: string) => void | Promise<void>;
  retryingDeliveryIds?: ReadonlySet<string>;
  activeChannelKind?: ChannelKind;
  searchProjectId?: string;
  notice?: ReactNode;
  onOpenQuote?: (quote: TextQuote) => void;
  quoteReveal?: { quote: TextQuote; token: string } | null;
  onQuoteUnavailable?: (reason?: string) => void;
  hasEarlierHistory?: boolean;
  onLoadEarlierHistory?: () => Promise<void>;
  onFocusComposer?: () => void;
  toolbarTarget?: HTMLElement | null;
  searchToolbarTarget?: HTMLElement | null;
  onSearchEngage?: () => void;
  focusedArtifactId?: string;
  focusedApplicationId?: string;
  focusedCognitiveObject?: CognitiveAppObjectLocator;
  onOpenCognitiveObject?: (locator: CognitiveAppObjectLocator) => void;
  inputs: Workspace["inputs"];
  state: Workspace;
  runtime: ConversationRuntime;
  messages: LiveMessage[];
  streamConnected: boolean;
  seenReplies: ReadReplies;
  onRead: (receipts: ReplyReceipt[]) => void;
  conversationId: string;
  onRetry: (id: string) => Promise<void>;
  onEditFailedInput?: (id: string) => void;
  onDiscardFailedInput?: (id: string) => void;
  onResend?: (id: string) => Promise<void>;
  client: WorkspaceClient;
  onOpen: (
    id: string,
    revision?: number,
    page?: number,
    reading?: import("../../../packages/core/src/reader.js").ReadingLocation,
  ) => void;
  onOpenStagedDraft?: (projectId: string) => void;
  onOpenScript?: (output: ScriptOutput) => void;
  onNotice?: (text: string) => void;
  positions: Map<string, ExchangePosition>;
  revealInputId: string | null;
  revealFollow?: boolean;
  revealNonce?: number;
  sourceJump?: { messageId: string; token: string };
  onSourceJump?: (token: string) => void;
  onInspect?: (inputId: string) => void;
  onSupplement?: (target: InputContinuation) => void;
  onReply?: (thread: ActivityThread) => void;
}) {
  const locale = useLocale();
  const rowHandlersRef = useRef({
    onRetry: onRetryProp,
    onEditFailedInput: onEditFailedInputProp,
    onDiscardFailedInput: onDiscardFailedInputProp,
    onResend: onResendProp,
    onOpen: onOpenProp,
    onOpenStagedDraft: onOpenStagedDraftProp,
    onOpenScript: onOpenScriptProp,
    onNotice: onNoticeProp,
    onInspect: onInspectProp,
    onSupplement: onSupplementProp,
    onOpenCognitiveObject: onOpenCognitiveObjectProp,
    onOpenQuote: onOpenQuoteProp,
    onRetryChannelDelivery: onRetryChannelDeliveryProp,
    onForwardReply: onForwardReplyProp,
  });
  rowHandlersRef.current = {
    onRetry: onRetryProp,
    onEditFailedInput: onEditFailedInputProp,
    onDiscardFailedInput: onDiscardFailedInputProp,
    onResend: onResendProp,
    onOpen: onOpenProp,
    onOpenStagedDraft: onOpenStagedDraftProp,
    onOpenScript: onOpenScriptProp,
    onNotice: onNoticeProp,
    onInspect: onInspectProp,
    onSupplement: onSupplementProp,
    onOpenCognitiveObject: onOpenCognitiveObjectProp,
    onOpenQuote: onOpenQuoteProp,
    onRetryChannelDelivery: onRetryChannelDeliveryProp,
    onForwardReply: onForwardReplyProp,
  };
  const onRetry = useCallback<typeof onRetryProp>(
    (...args) => rowHandlersRef.current.onRetry(...args),
    [],
  );
  const onOpen = useCallback<typeof onOpenProp>(
    (...args) => rowHandlersRef.current.onOpen(...args),
    [],
  );
  const hasOnEditFailedInput = Boolean(onEditFailedInputProp);
  const onEditFailedInput = useMemo(
    () =>
      hasOnEditFailedInput
        ? (...args: Parameters<NonNullable<typeof onEditFailedInputProp>>) =>
            rowHandlersRef.current.onEditFailedInput?.(...args)
        : undefined,
    [hasOnEditFailedInput],
  );
  const hasOnDiscardFailedInput = Boolean(onDiscardFailedInputProp);
  const onDiscardFailedInput = useMemo(
    () =>
      hasOnDiscardFailedInput
        ? (...args: Parameters<NonNullable<typeof onDiscardFailedInputProp>>) =>
            rowHandlersRef.current.onDiscardFailedInput?.(...args)
        : undefined,
    [hasOnDiscardFailedInput],
  );
  const hasOnResend = Boolean(onResendProp);
  const onResend = useMemo(
    () =>
      hasOnResend
        ? (...args: Parameters<NonNullable<typeof onResendProp>>) =>
            rowHandlersRef.current.onResend!(...args)
        : undefined,
    [hasOnResend],
  );
  const hasOnOpenStagedDraft = Boolean(onOpenStagedDraftProp);
  const onOpenStagedDraft = useMemo(
    () =>
      hasOnOpenStagedDraft
        ? (...args: Parameters<NonNullable<typeof onOpenStagedDraftProp>>) =>
            rowHandlersRef.current.onOpenStagedDraft?.(...args)
        : undefined,
    [hasOnOpenStagedDraft],
  );
  const hasOnOpenScript = Boolean(onOpenScriptProp);
  const onOpenScript = useMemo(
    () =>
      hasOnOpenScript
        ? (...args: Parameters<NonNullable<typeof onOpenScriptProp>>) =>
            rowHandlersRef.current.onOpenScript?.(...args)
        : undefined,
    [hasOnOpenScript],
  );
  const hasOnNotice = Boolean(onNoticeProp);
  const onNotice = useMemo(
    () =>
      hasOnNotice
        ? (...args: Parameters<NonNullable<typeof onNoticeProp>>) =>
            rowHandlersRef.current.onNotice?.(...args)
        : undefined,
    [hasOnNotice],
  );
  const hasOnInspect = Boolean(onInspectProp);
  const onInspect = useMemo(
    () =>
      hasOnInspect
        ? (...args: Parameters<NonNullable<typeof onInspectProp>>) =>
            rowHandlersRef.current.onInspect?.(...args)
        : undefined,
    [hasOnInspect],
  );
  const hasOnSupplement = Boolean(onSupplementProp);
  const onSupplement = useMemo(
    () =>
      hasOnSupplement
        ? (...args: Parameters<NonNullable<typeof onSupplementProp>>) =>
            rowHandlersRef.current.onSupplement?.(...args)
        : undefined,
    [hasOnSupplement],
  );
  const hasOnOpenCognitiveObject = Boolean(onOpenCognitiveObjectProp);
  const onOpenCognitiveObject = useMemo(
    () =>
      hasOnOpenCognitiveObject
        ? (
            ...args: Parameters<NonNullable<typeof onOpenCognitiveObjectProp>>
          ) => rowHandlersRef.current.onOpenCognitiveObject?.(...args)
        : undefined,
    [hasOnOpenCognitiveObject],
  );
  const hasOnOpenQuote = Boolean(onOpenQuoteProp);
  const onOpenQuote = useMemo(
    () =>
      hasOnOpenQuote
        ? (...args: Parameters<NonNullable<typeof onOpenQuoteProp>>) =>
            rowHandlersRef.current.onOpenQuote?.(...args)
        : undefined,
    [hasOnOpenQuote],
  );
  const hasOnRetryChannelDelivery = Boolean(onRetryChannelDeliveryProp);
  const onRetryChannelDelivery = useMemo(
    () =>
      hasOnRetryChannelDelivery
        ? (
            ...args: Parameters<NonNullable<typeof onRetryChannelDeliveryProp>>
          ) => rowHandlersRef.current.onRetryChannelDelivery?.(...args)
        : undefined,
    [hasOnRetryChannelDelivery],
  );
  const hasOnForwardReply = Boolean(onForwardReplyProp);
  const onForwardReply = useMemo(
    () =>
      hasOnForwardReply
        ? (...args: Parameters<NonNullable<typeof onForwardReplyProp>>) =>
            rowHandlersRef.current.onForwardReply?.(...args)
        : undefined,
    [hasOnForwardReply],
  );
  const rowCacheRef = useRef<
    Map<string, { deps: readonly unknown[]; node: ReactNode }>
  >(new Map());
  const pendingRowCacheRef = useRef<
    Map<string, { deps: readonly unknown[]; node: ReactNode }>
  >(new Map());
  useEffect(() => {
    rowCacheRef.current = pendingRowCacheRef.current;
  });
  const [allHistory, setAllHistory] = useState(true);
  const personalDeskId = useMemo(
    () =>
      state.projects.find(
        (p) =>
          p.kind === "desk" &&
          p.ownerPrincipalId === client.boot?.principalId &&
          !p.deletedAt,
      )?.id,
    [state.projects, client.boot?.principalId],
  );
  const projectKindById = useMemo(() => {
    const map = new Map<string, string | undefined>();
    for (const p of state.projects) map.set(p.id, p.kind);
    return map;
  }, [state.projects]);
  const resending = useRef(new Set<string>());
  const [resendStates, setResendStates] = useState<
    Record<string, { pending: boolean; error?: string }>
  >({});
  async function resend(id: string) {
    if (!onResend || resending.current.has(id)) return;
    resending.current.add(id);
    setResendStates((old) => ({ ...old, [id]: { pending: true } }));
    try {
      await onResend(id);
      setResendStates((old) => ({ ...old, [id]: { pending: false } }));
    } catch (error) {
      setResendStates((old) => ({
        ...old,
        [id]: {
          pending: false,
          error:
            error instanceof Error
              ? error.message
              : t("conversation.resendFailed"),
        },
      }));
    } finally {
      resending.current.delete(id);
    }
  }
  const [searchOpen, setSearchOpen] = useState(false);
  const searchWasOpen = useRef(false);
  const canSearchRef = useRef(false);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229 || event.defaultPrevented)
        return;
      if (document.querySelector("dialog[open]")) return;
      if (
        hasPrimaryShortcutModifier(event) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === "f" &&
        canSearchRef.current
      ) {
        const inDialogueCanvas = Boolean(
          scroller.current?.closest('[data-dialogue-canvas="true"]'),
        );
        const exchangeRoot = scroller.current?.closest(".exchange-surface");
        const active = document.activeElement;
        const inExchange = Boolean(
          exchangeRoot && active && exchangeRoot.contains(active),
        );
        if (!inDialogueCanvas && !inExchange) return;
        event.preventDefault();
        onSearchEngage?.();
        setSearchOpen(true);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onSearchEngage]);
  useLayoutEffect(() => {
    // Native dialog cleanup restores focus during React's commit, when the
    // trigger's synthetic onFocus cannot run. Closing search is not an intent
    // to hide the exchange; cancel that stale leave after focus is restored.
    if (searchWasOpen.current && !searchOpen) onSearchEngage?.();
    searchWasOpen.current = searchOpen;
  }, [searchOpen, onSearchEngage]);
  const [messageReveal, setMessageReveal] = useState<{
    messageId: string;
    token: string;
  } | null>(null);
  const revealMessage = (messageId: string) =>
    setMessageReveal({ messageId, token: crypto.randomUUID() });
  useEffect(() => {
    if (quoteReveal?.token) setMessageReveal(null);
  }, [quoteReveal?.token]);
  useLayoutEffect(() => {
    if (!sourceJump) return;
    if (
      !allInputs.some((input) => input.id === sourceJump.messageId) &&
      !hasEarlierHistory
    )
      return;
    setMessageReveal(sourceJump);
    onSourceJump?.(sourceJump.token);
  }, [sourceJump, hasEarlierHistory, allInputs, onSourceJump]);
  const cognitiveFocusKey = focusedCognitiveObject
    ? cognitiveWorkSurfaceKey({
        kind: "original",
        locator: focusedCognitiveObject,
      })
    : undefined;
  useEffect(
    () => setAllHistory(true),
    [focusedArtifactId, focusedApplicationId, cognitiveFocusKey],
  );
  const focused =
    !!(focusedArtifactId || focusedApplicationId || focusedCognitiveObject) &&
    !allHistory;
  // The choice is useful only when it changes readable history. Keep this
  // independent of the selected choice: selecting all must not remove its
  // return path. Ownership remains the same as the existing read projector.
  const objectInputIds = new Set(
    focusedInputs(allInputs, client.boot!.outputs, {
      artifactId: focusedArtifactId,
      applicationId: focusedApplicationId,
      cognitiveObject: focusedCognitiveObject,
    }).map((input) => input.id),
  );
  const hasOtherHistory =
    !!(focusedArtifactId || focusedApplicationId || focusedCognitiveObject) &&
    (allInputs.some((input) => !objectInputIds.has(input.id)) ||
      messages.some(
        (message) =>
          (!message.inputId || !objectInputIds.has(message.inputId)) &&
          (!onInspect || message.kind !== "tool") &&
          (message.kind === "tool" || message.text.trim()),
      ));
  const readScope = useMemo(
    () =>
      projectConversationReadScope({
        inputs: allInputs,
        messages,
        outputs: client.boot!.outputs,
        scriptOutputs: client.boot?.scriptOutputs ?? [],
        scope: {
          focus: focused
            ? {
                artifactId: focusedArtifactId,
                applicationId: focusedApplicationId,
                cognitiveObject: focusedCognitiveObject,
              }
            : {},
          messageArray: "filter-always",
        },
      }),
    [
      allInputs,
      messages,
      client.boot?.outputs,
      client.boot?.scriptOutputs,
      focused,
      focusedArtifactId,
      focusedApplicationId,
      focusedCognitiveObject,
    ],
  );
  // Window only device-local display rows after the existing authorized focus
  // projection. The viewport and quote/reveal ports retain the original input
  // capture rather than receiving a substituted source of authority.
  const inputs = useMemo(
    () =>
      observationMode || unwindowedInputs
        ? readScope.inputs
        : windowedConversationInputs(
            readScope.inputs,
            client.boot?.localSavedInputIds ?? [],
            client.boot?.localInputSubmissions ?? {},
            client.olderHistoryCursor?.createdAt,
          ),
    [
      observationMode,
      unwindowedInputs,
      readScope.inputs,
      client.boot?.localSavedInputIds,
      client.boot?.localInputSubmissions,
      client.olderHistoryCursor?.createdAt,
    ],
  );
  const inputById = useMemo(
    () => new Map(inputs.map((input) => [input.id, input])),
    [inputs],
  );
  const stateInputById = useMemo(
    () => new Map(state.inputs.map((input) => [input.id, input])),
    [state.inputs],
  );
  const deliveryByInputId = useMemo(
    () => new Map(runtime.deliveries.map((delivery) => [delivery.inputId, delivery])),
    [runtime.deliveries],
  );
  const [stopStates, setStopStates] = useState<
    Record<string, { pending: boolean; error: string }>
  >({});
  async function stopResponse(inputId: string) {
    // The stop button is disabled, then removed when cancellation completes.
    // Hand focus to a stable control synchronously, before either change, so
    // stopping is not mistaken for leaving the unpinned exchange. Never focus
    // from the async reply: the user may have navigated elsewhere by then.
    onFocusComposer?.();
    if (!onFocusComposer) scroller.current?.focus({ preventScroll: true });
    setStopStates((states) => ({
      ...states,
      [inputId]: { pending: true, error: "" },
    }));
    try {
      await client.cancelInput(inputId);
      setStopStates((states) => ({
        ...states,
        [inputId]: { pending: false, error: "" },
      }));
    } catch (cause) {
      setStopStates((states) => ({
        ...states,
        [inputId]: {
          pending: false,
          error:
            cause instanceof Error
              ? cause.message
              : t("conversation.stopUnconfirmed"),
        },
      }));
    }
  }
  const viewport = useConversationViewportState({
    conversationId,
    focused,
    focusedArtifactId,
    focusedApplicationId,
    focusedCognitiveKey: cognitiveFocusKey,
    positions,
    revealInputId,
    revealFollow,
    revealNonce,
  });
  const {
    scroller,
    latestButton,
    loadingEarlier,
    earlierError,
    awayFromLatest,
  } = viewport;
  const groups = useMemo(
    () => conversationGroups(inputs, readScope.messages),
    [inputs, readScope.messages],
  );
  const groupMessagesByInputId = useMemo(
    () =>
      new Map(
        groups
          .filter((group) => group.inputId)
          .map((group) => [group.inputId!, group.messages]),
      ),
    [groups],
  );
  const publishedErrorInputs = useMemo(
    () =>
      new Set(
        readScope.messages
          .filter(
            (message) =>
              message.kind === "error" &&
              message.failure?.phase !== "diagnostic" &&
              message.inputId,
          )
          .map((message) => message.inputId),
      ),
    [readScope.messages],
  );
  // The initiating input owns cancellation, even without a current output.
  // Background execution branches retain their separate inspector controls.
  const responseControls = useMemo(
    () =>
      new Map(
        groups.flatMap((group) => {
          const delivery = group.inputId
            ? deliveryByInputId.get(group.inputId)
            : undefined;
          if (
            !delivery ||
            !["queued", "sending", "running"].includes(delivery.state) ||
            !(delivery.cancellable || delivery.cancelRequested)
          )
            return [];
          return [[group.id, delivery] as const];
        }),
      ),
    [groups, deliveryByInputId],
  );
  const items = conversationTimeline(
    groups.flatMap((group) => [
      ...(group.inputId && inputById.has(group.inputId)
        ? [inputById.get(group.inputId)!]
        : []
      ).map((input) => ({
        id: input.id,
        createdAt: input.createdAt,
        input,
        reply: null,
      })),
      ...presentRuntimeErrors(group.messages)
        .filter(
          (m) =>
            m.kind !== "evaluation" ||
            (!m.evaluation?.consumed && evaluationDisplayText(m).trim()),
        )
        .filter((m) => !onInspect || m.kind !== "tool")
        .filter((m) => m.kind === "tool" || m.text.trim())
        .map((reply) => ({
          id: reply.id,
          createdAt: reply.createdAt,
          input: null,
          reply,
        })),
    ]),
  );
  const outputs = readScope.outputs;
  const scriptOutputs = readScope.scriptOutputs;
  // Presentation only, owned by the actual input. Waiting is not a reply,
  // publication or unread receipt, and does not depend on cancellation support.
  const waitingResponses = new Map(
    groups.flatMap((group) => {
      const submission = group.inputId
        ? client.boot?.localInputSubmissions?.[group.inputId]
        : undefined;
      const delivery =
        (group.inputId ? deliveryByInputId.get(group.inputId) : undefined) ??
        (group.inputId &&
        (submission?.state === "sending" || submission?.state === "accepted")
          ? {
              inputId: group.inputId,
              state:
                submission.state === "sending"
                  ? ("sending" as const)
                  : ("running" as const),
              error: null,
              retryable: false,
              cancelRequested: false,
              cancellable: false,
            }
          : undefined);
      if (
        !runtime.configured ||
        !delivery ||
        group.messages.some(
          (message) =>
            message.kind === "evaluation" &&
            message.streaming &&
            !message.evaluation?.consumed &&
            evaluationDisplayText(message).trim(),
        ) ||
        !isPendingResponse({
          configured: runtime.configured,
          delivery,
          answered:
            responseAnswered(group.messages, group.inputId!) ||
            outputs.some((o) => o.inputId === group.inputId) ||
            scriptOutputs.some((o) => o.inputId === group.inputId),
          approvalPending:
            runtime.attention?.approvals.some(
              (a) => a.scope.inputId === group.inputId,
            ) ?? false,
        })
      )
        return [];
      const connected = client.online && runtime.connected;
      const presentation = responseWaitingPresentation(
        delivery,
        group.messages,
        connected,
        stopStates[delivery.inputId]?.pending,
        runtime.activity,
      );
      return [[group.id, presentation] as const];
    }),
  );
  const scheduleReferences = useScheduleReferences(
    client,
    [...inputById.keys()],
    runtime.activity?.schedules ?? [],
  );
  const resultGroups = useMemo(
    () =>
      groupReferences(
        new Set(inputById.keys()),
        client.boot?.objectReferences,
        outputs,
        scheduleReferences.timers,
        (id, revision) => client.contentVersionTitle(id, revision),
        (id) =>
          Number(
            client.contentCatalog.find((c) => c.id === id)?.observedVersionRef,
          ) || undefined,
        scheduleReferences.unavailable,
      ),
    [
      inputById,
      client.boot?.objectReferences,
      outputs,
      scheduleReferences.timers,
      scheduleReferences.unavailable,
      client.contentCatalog,
    ],
  );
  const timeline = useMemo(
    () =>
      attachReferences(
        conversationTimeline([
          ...items.map((item) => ({
            ...item,
            scriptOutput: null as ScriptOutput | null,
            extraItem: null as NonNullable<typeof extraItems>[number] | null,
          })),
          ...scriptOutputs.map((o) => ({
            id: scriptOutputKey(o),
            createdAt: o.createdAt,
            input: null,
            reply: null,
            scriptOutput: o,
            extraItem: null as NonNullable<typeof extraItems>[number] | null,
          })),
          ...(extraItems ?? []).map((extraItem) => ({
            id: extraItem.id,
            createdAt: extraItem.createdAt,
            input: null,
            reply: null,
            scriptOutput: null as ScriptOutput | null,
            extraItem,
          })),
        ]),
        resultGroups,
      ),
    [items, scriptOutputs, extraItems, resultGroups],
  );
  // Published progress can precede more physical work. The exact execution
  // snapshot, not prose or a finished stream, owns that continuation cue.
  const continuingResponses = new Map<
    string,
    {
      inputId: string;
      createdAt: string;
      label: string;
      connected: boolean;
    }
  >();
  for (const group of groups) {
    const input = inputs.find((input) => input.id === group.inputId);
    if (!input) continue;
    const latest = timeline
      .filter(
        (entry) =>
          entry.reply?.inputId === input.id &&
          (entry.reply.kind === "reply" ||
            entry.reply.kind === "error" ||
            entry.reply.kind === "evaluation") &&
          entry.reply.text.trim(),
      )
      .at(-1);
    if (
      !latest?.reply ||
      latest.reply.kind === "error" ||
      latest.reply.streaming
    )
      continue;
    const waiting = waitingResponses.get(group.id);
    if (waiting) {
      waitingResponses.delete(group.id);
      continuingResponses.set(latest.id, {
        inputId: input.id,
        createdAt: input.createdAt,
        ...waiting,
        ...(latest.reply.kind === "evaluation" &&
        waiting.label === t("conversation.waiting.reply")
          ? { label: t("conversation.continuing") }
          : {}),
      });
      continue;
    }
    const { activeBranch, workStatus } = inputExecutionActivityPresentation(
      runtime,
      input,
      client.online,
    );
    if (activeBranch && workStatus?.kind === "running")
      continuingResponses.set(latest.id, {
        inputId: input.id,
        createdAt: input.createdAt,
        label: t("conversation.continuing"),
        connected: true,
      });
  }
  const prevWaitingInputsRef = useRef<Set<string>>(new Set());
  const launchedTakeoffsRef = useRef<Set<string>>(new Set());
  const [takeoffMessageIds, setTakeoffMessageIds] = useState<string[]>([]);
  const currentWaitingInputIds = new Set<string>();
  for (const group of groups) {
    if (group.inputId && waitingResponses.has(group.id)) {
      currentWaitingInputIds.add(group.inputId);
    }
  }
  for (const entry of continuingResponses.values()) {
    currentWaitingInputIds.add(entry.inputId);
  }
  useEffect(() => {
    const newTakeoffIds: string[] = [];
    const prevWaiting = prevWaitingInputsRef.current;
    for (const row of timeline) {
      const reply = row.reply;
      if (
        reply?.streaming &&
        reply.kind !== "evaluation" &&
        reply.inputId &&
        prevWaiting.has(reply.inputId) &&
        !launchedTakeoffsRef.current.has(reply.inputId)
      ) {
        launchedTakeoffsRef.current.add(reply.inputId);
        newTakeoffIds.push(row.id);
      }
    }
    prevWaitingInputsRef.current = currentWaitingInputIds;
    if (newTakeoffIds.length > 0) {
      setTakeoffMessageIds((prev) => [...prev, ...newTakeoffIds]);
    }
  });
  const receipts = replyReceipts(
    items.flatMap((item) =>
      item.reply ? (item.reply.representedMessages ?? [item.reply]) : [],
    ),
    outputs,
    scriptOutputs,
  );
  const readVersion = JSON.stringify(receipts);
  const unread = hasUnreadReplies(seenReplies, receipts);
  const hasActiveDelivery =
    client.online &&
    runtime.connected &&
    groups.some((group) => {
      if (!group.inputId) return false;
      const delivery = deliveryByInputId.get(group.inputId);
      if (delivery) {
        return (
          ["queued", "sending", "running"].includes(delivery.state) &&
          !delivery.error &&
          !delivery.cancelRequested
        );
      }
      const submission = client.boot?.localInputSubmissions?.[group.inputId];
      return (
        submission?.state === "sending" || submission?.state === "accepted"
      );
    });
  const hasStreamingResponse = readScope.messages.some(
    (m) =>
      m.streaming &&
      (m.kind === "reply" ||
        m.kind === "progress" ||
        (m.kind === "evaluation" && !m.evaluation?.consumed)),
  );
  const hasActiveTool =
    client.online &&
    runtime.connected &&
    readScope.messages.some(
      (m) =>
        m.kind === "tool" &&
        ["running", "generating", "pending"].includes(m.tool?.status ?? ""),
    );
  const latestActive =
    waitingResponses.size > 0 ||
    hasActiveDelivery ||
    hasStreamingResponse ||
    hasActiveTool;
  const returnState = latestActive ? "active" : unread ? "unread" : "idle";
  const splashActive = useStartupSplashActive();
  const deferWorkspaceMount = useStartupSplashDeferWorkspace();
  const [tailHydrated, setTailHydrated] = useState(() => !splashActive);
  useEffect(() => {
    if (tailHydrated) return;
    if (revealInputId || quoteReveal || messageReveal || awayFromLatest) {
      setTailHydrated(true);
      return;
    }
    if (deferWorkspaceMount) return;
    if (typeof document !== "undefined" && document.hidden) {
      startTransition(() => setTailHydrated(true));
      return;
    }
    const raf = window.requestAnimationFrame(() => {
      startTransition(() => setTailHydrated(true));
    });
    return () => window.cancelAnimationFrame(raf);
  }, [tailHydrated, deferWorkspaceMount, revealInputId, quoteReveal, messageReveal, awayFromLatest]);
  const INITIAL_SPLASH_TAIL_COUNT = 10;
  const sliceOffset =
    !tailHydrated &&
    !revealInputId &&
    !quoteReveal &&
    !messageReveal &&
    !awayFromLatest &&
    timeline.length > INITIAL_SPLASH_TAIL_COUNT
      ? timeline.length - INITIAL_SPLASH_TAIL_COUNT
      : 0;
  const visibleTimeline =
    sliceOffset > 0 ? timeline.slice(sliceOffset) : timeline;
  const effectiveHasEarlierHistory = Boolean(
    hasEarlierHistory && sliceOffset === 0,
  );
  const streamingInputIds = useMemo(() => {
    const ids = new Set<string>();
    for (const row of timeline) {
      if (row.reply?.streaming && row.reply.inputId) {
        ids.add(row.reply.inputId);
      }
    }
    return ids;
  }, [timeline]);
  const fallbackSourceLabel = t("conversation.sourceUnavailable");
  const fallbackUntitledLabel = t("conversation.nav.untitled");
  const runningHintLabel = t("conversation.nav.runningHint");
  const { anchors: navAnchors, delayedRepliesByInputId } = useMemo(
    () =>
      deriveConversationNavAnchors({
        timeline,
        groupMessagesByInputId,
        stateInputById,
        seenReplies,
        waitingInputIds: currentWaitingInputIds,
        streamingInputIds,
        fallbackSourceLabel,
        fallbackUntitledLabel,
        runningHintLabel,
      }),
    [
      timeline,
      groupMessagesByInputId,
      stateInputById,
      seenReplies,
      currentWaitingInputIds,
      streamingInputIds,
      fallbackSourceLabel,
      fallbackUntitledLabel,
      runningHintLabel,
    ],
  );
  const contentVersion =
    timeline
      .map(
        (item) =>
          item.id +
          ":" +
          (item.reply?.text.length ?? 0) +
          ":" +
          (item.reply?.tool?.arguments.length ?? 0) +
          ":" +
          (item.reply?.tool?.result?.length ?? 0) +
          ":" +
          (item.reply?.tool?.status ?? "") +
          ":" +
          item.reply?.streaming +
          ":" +
          ("extraItem" in item && item.extraItem?.versionKey
            ? item.extraItem.versionKey
            : ""),
      )
      .join("|") +
    ":" +
    sliceOffset +
    JSON.stringify([[...waitingResponses], [...continuingResponses]]);
  const { loadEarlier, onScroll, returnLatest } = useConversationViewportCommit(
    viewport,
    {
      contentVersion,
      readVersion,
      receipts,
      onRead,
      onFocusComposer,
      onLoadEarlierHistory,
      quoteReveal,
      onQuoteUnavailable,
      focused,
      allInputs,
      messages,
      hasEarlierHistory: effectiveHasEarlierHistory,
      setAllHistory,
      client,
    },
  );
  useConversationMessageReveal(viewport, {
    request: messageReveal,
    quoteToken: quoteReveal?.token,
    contentVersion,
    focused,
    allInputs,
    messages,
    hasEarlierHistory: effectiveHasEarlierHistory,
    setAllHistory,
    client,
    onUnavailable: onQuoteUnavailable,
  });
  canSearchRef.current = Boolean(
    searchToolbarTarget && (timeline.length > 0 || hasEarlierHistory),
  );
  return (
    <section
      className="conversation"
      aria-label={
        observationMode
          ? t("conversation.observationLabel", {
              partner:
                observationPartnerName ?? t("conversation.partnerFallback"),
              agent: observationAgentName ?? "Morphz",
            })
          : t("conversation.currentLabel")
      }
      data-observation={observationMode || undefined}
      tabIndex={-1}
      ref={scroller}
      onScroll={onScroll}
    >
      {searchOpen && (
        <ConversationSearch
          client={client}
          projectId={searchProjectId ?? client.boot!.workspace.id}
          conversationId={conversationId}
          onClose={() => setSearchOpen(false)}
          onReveal={revealMessage}
        />
      )}
      {notice}
      {effectiveHasEarlierHistory && onLoadEarlierHistory && (
        <Button
          unstyled
          className="conversation-load-older"
          disabled={loadingEarlier}
          onClick={() => void loadEarlier()}
        >
          {loadingEarlier
            ? t("conversation.loadingEarlier")
            : t("conversation.loadEarlier")}
        </Button>
      )}
      {earlierError && (
        <p className="conversation-load-error" role="alert">
          {earlierError}
        </p>
      )}
      {toolbarTarget &&
        hasOtherHistory &&
        createPortal(
          <div className="conversation-reading-tools">
            <div
              className="conversation-scope"
              role="group"
              aria-label={t("conversation.scopeGroupLabel")}
            >
              <Button
                unstyled
                aria-pressed={!allHistory}
                onClick={() => setAllHistory(false)}
              >
                {focusedArtifactId || focusedCognitiveObject
                  ? t("conversation.scopeCurrentWork")
                  : t("conversation.scopeCurrentApp")}
              </Button>
              <Button
                unstyled
                aria-pressed={allHistory}
                onClick={() => setAllHistory(true)}
              >
                {t("conversation.scopeAll")}
              </Button>
            </div>
          </div>,
          toolbarTarget,
        )}
      {searchToolbarTarget &&
        (timeline.length > 0 || hasEarlierHistory) &&
        createPortal(
          <Tooltip label={t("conversation.searchTrigger")}>
            <Button
              unstyled
              className="icon-button conversation-search-trigger"
              aria-label={t("conversation.searchTrigger")}
              onFocus={onSearchEngage}
              onClick={() => {
                onSearchEngage?.();
                setSearchOpen(true);
              }}
            >
              <Search size={16} />
            </Button>
          </Tooltip>,
          searchToolbarTarget,
        )}
      {timeline.length || afterMessages ? (
        <div
          className="conversation-messages"
          role="log"
          aria-label={t("conversation.messagesLogLabel")}
          aria-live="polite"
          aria-relevant="additions"
        >
          {(() => {
            const nextRowCache = new Map<
              string,
              { deps: readonly unknown[]; node: ReactNode }
            >();
            pendingRowCacheRef.current = nextRowCache;
            const localSavedIds = client.boot?.localSavedInputIds;
            const localSubmissions = client.boot?.localInputSubmissions;
            const csrfToken = client.boot?.csrfToken;
            const centerId = client.boot?.centerId;
            const principalId = client.boot?.principalId;
            const actantId = client.boot?.actantId;
            const runtimeConnected = runtime.connected;
            const runtimeConfigured = runtime.configured;
            const attentionAvailable = runtime.attention?.available;
            const attentionApprovals = runtime.attention?.approvals;
            const activityAvailable = runtime.activity?.available;
            const activityThreads = runtime.activity?.threads;
            const searchGen = client.conversationSearchGeneration;
            const catalog = client.contentCatalog;
            return visibleTimeline.map(
            (
              entry,
              visibleIndex,
            ) => {
              const index = sliceOffset + visibleIndex;
              const { input: item, reply, references, scriptOutput, id, createdAt } = entry;
              const extraItem = "extraItem" in entry ? entry.extraItem : null;
              const date = conversationDate(createdAt);
              const previous = timeline[index - 1];
              const previousDateKey = conversationDate(previous?.createdAt ?? "")?.key;
              const showDateDivider = Boolean(date && date.key !== previousDateKey);
              const dateDivider = showDateDivider && date && (
                  <div className="conversation-date">
                    <time dateTime={date.key}>{date.label}</time>
                  </div>
                );
              const inputId =
                item?.id ??
                reply?.inputId ??
                references?.inputId ??
                scriptOutput?.inputId;
              const previousInputId =
                previous?.input?.id ??
                previous?.reply?.inputId ??
                previous?.references?.inputId ??
                previous?.scriptOutput?.inputId;
              const startsTurn =
                !!previous &&
                !showDateDivider &&
                (!inputId || inputId !== previousInputId);
              const delivery = item ? deliveryByInputId.get(item.id) : undefined;
              const rowControl = responseControls.get(id);
              const rowStopState = rowControl ? stopStates[rowControl.inputId] : undefined;
              const rowWaiting = waitingResponses.get(id);
              const rowContinuing = continuingResponses.get(id);
              const rowDelayed = item ? delayedRepliesByInputId.get(item.id) : undefined;
              const rowHasTakeoff = Boolean(reply && takeoffMessageIds.includes(id));
              const rowChannelDelivery =
                reply && channelDeliveries
                  ? (reply.sequence != null
                      ? channelDeliveries.get(`seq:${reply.sequence}`)
                      : undefined) ??
                    (reply.inputId
                      ? channelDeliveries.get(`in:${reply.inputId}`)
                      : undefined)
                  : undefined;
              const rowRetryingDelivery = Boolean(
                rowChannelDelivery &&
                  retryingDeliveryIds?.has(rowChannelDelivery.deliveryId),
              );
              const rowLocalSaved = Boolean(item && localSavedIds?.includes(item.id));
              const rowSubmission = item ? localSubmissions?.[item.id] : undefined;
              const rowStateInput = reply?.inputId
                ? stateInputById.get(reply.inputId)
                : undefined;
              const rowHasErrorForInput = Boolean(
                item && publishedErrorInputs.has(item.id),
              );
              const rowItemMessages = item
                ? groupMessagesByInputId.get(item.id)
                : undefined;
              const rowDeps: readonly unknown[] = [
                id,
                createdAt,
                item,
                reply,
                references,
                scriptOutput,
                extraItem,
                showDateDivider,
                date?.key,
                startsTurn,
                previous?.input?.id,
                previous?.reply?.kind,
                previous && "extraItem" in previous ? Boolean(previous.extraItem) : false,
                delivery,
                rowControl,
                rowStopState?.pending,
                rowStopState?.error,
                rowWaiting?.label,
                rowWaiting?.connected,
                rowContinuing?.label,
                rowContinuing?.connected,
                rowContinuing?.inputId,
                rowDelayed?.count,
                rowDelayed?.firstMessageId,
                rowDelayed?.latestMessageId,
                rowDelayed?.createdAt,
                rowHasTakeoff,
                rowChannelDelivery,
                rowRetryingDelivery,
                activeChannelKind,
                rowLocalSaved,
                rowSubmission,
                rowStateInput,
                rowHasErrorForInput,
                rowItemMessages,
                streamConnected,
                Boolean(item || rowControl) ? client.online : undefined,
                runtimeConnected,
                runtimeConfigured,
                attentionAvailable,
                attentionApprovals,
                activityAvailable,
                activityThreads,
                outputs,
                scriptOutputs,
                state,
                catalog,
                csrfToken,
                centerId,
                principalId,
                actantId,
                searchGen,
                searchProjectId,
                conversationId,
                observationMode,
                observationPartnerName,
                observationPartnerKind,
                observationAgentName,
                showAgentSpeaker,
                forwardReplyLabel,
                locale,
                hasOnInspect,
                hasOnOpenScript,
                hasOnSupplement,
                hasOnForwardReply,
                hasOnResend,
                hasOnEditFailedInput,
                hasOnDiscardFailedInput,
                hasOnRetryChannelDelivery,
                hasOnOpenCognitiveObject,
                hasOnNotice,
                hasOnOpenStagedDraft,
                hasOnOpenQuote,
              ];
              const cachedRow = rowCacheRef.current.get(id);
              if (cachedRow && sameRowDeps(cachedRow.deps, rowDeps)) {
                nextRowCache.set(id, cachedRow);
                return cachedRow.node;
              }
              const replySourceText = reply?.inputId
                ? (messageSourceSummary(stateInputById.get(reply.inputId)) ??
                  reply.inputPreview ??
                  t("conversation.sourceUnavailable"))
                : "";
              if (extraItem) {
                const node = (
                  <Fragment key={id}>
                    {dateDivider}
                    {extraItem.render()}
                  </Fragment>
                );
                nextRowCache.set(id, { deps: rowDeps, node });
                return node;
              }
              if (scriptOutput) {
                const catalogEntry = client.contentCatalog.find(
                  (entry) =>
                    entry.appId === "morphz.script-studio" &&
                    entry.appObjectId === scriptOutput.productionId &&
                    entry.availability === "available",
                );
                const label =
                  scriptOutput.kind === "production"
                    ? t("conversation.script.production")
                    : scriptOutput.kind === "candidate"
                      ? t("conversation.script.candidate", {
                          status:
                            scriptOutput.candidateStatus === "accepted"
                              ? t("conversation.script.candidateAccepted")
                              : scriptOutput.candidateStatus === "rejected"
                                ? t("conversation.script.candidateRejected")
                                : t("conversation.script.candidatePending"),
                        })
                      : scriptOutput.kind === "review"
                        ? t("conversation.script.review")
                        : `${scriptKindLabels[scriptOutput.itemKind!]}${scriptOutput.isEmpty ? t("conversation.script.emptySuffix") : ""}`;
                const node = (
                  <Fragment key={id}>
                    {dateDivider}
                    <article
                      className="conversation-message agent-message delivery-message"
                      data-starts-turn={startsTurn || undefined}
                      data-message-id={id}
                    >
                      <Button
                        unstyled
                        className="delivery-object"
                        disabled={!catalogEntry || !onOpenScript}
                        aria-label={t("conversation.script.openAria", {
                          kind:
                            scriptOutput.kind === "production"
                              ? t("conversation.script.production")
                              : t("conversation.script.result"),
                          title: scriptOutput.title,
                        })}
                        onClick={() => onOpenScript?.(scriptOutput)}
                      >
                        <Film aria-hidden />
                        <span className="delivery-object-info">
                          <small>{label}</small>
                          <span>{scriptOutput.title}</span>
                          {scriptOutput.itemId && (
                            <small>{scriptOutput.productionTitle}</small>
                          )}
                        </span>
                        {scriptOutput.itemId && (
                          <small>v{scriptOutput.revision}</small>
                        )}
                        <ChevronRight size={14} aria-hidden />
                      </Button>
                    </article>
                  </Fragment>
                );
                nextRowCache.set(id, { deps: rowDeps, node });
                return node;
              }
              if (references) {
                const source = inputById.get(references.inputId)!;
                const node = (
                  <Fragment key={id}>
                    {dateDivider}
                    <article
                      className="conversation-message agent-message delivery-message"
                      data-starts-turn={startsTurn || undefined}
                      data-message-id={id}
                    >
                      <ObjectResults
                        key={
                          client.boot!.csrfToken +
                          ":" +
                          client.conversationSearchGeneration +
                          ":" +
                          id
                        }
                        group={references}
                        client={client}
                        state={state}
                        onOpen={onOpen}
                        scope={{
                          projectId: searchProjectId ?? source.projectId,
                          conversationId:
                            source.conversationId ?? conversationId,
                        }}
                      />
                    </article>
                  </Fragment>
                );
                nextRowCache.set(id, { deps: rowDeps, node });
                return node;
              }
              const localInput =
                !!item && client.boot!.localSavedInputIds.includes(item.id);
              const submission = item
                ? client.boot!.localInputSubmissions[item.id]
                : undefined;
              const messageSource: TextQuoteSource = {
                kind: "message",
                messageId: id,
                inputId: item?.id ?? reply?.inputId ?? null,
                projectId: (item ?? reply)!.projectId,
                conversationId: discussionId((item ?? reply)!),
                title: item
                  ? item.author.actantId === client.boot?.actantId
                    ? t("conversation.author.me")
                    : actorName(state, item.author.actantId)
                  : "Morphz",
                createdAt: (item ?? reply)!.createdAt,
              };
              const textSource = quoteSource(
                messageSource,
                item ? 0 : undefined,
              );
              const linkedArtifact = item?.artifactId
                ? state.artifacts.find(
                    (artifact) => artifact.id === item.artifactId,
                  )
                : undefined;
              const linkedCatalog = item?.artifactId
                ? client.contentCatalog.find(
                    (entry) => entry.id === item.artifactId,
                  )
                : undefined;
              const catalogKind = linkedCatalog?.kind;
              const linkedKind =
                linkedArtifact?.content.kind ??
                (catalogKind && Object.hasOwn(kindLabel, catalogKind)
                  ? (catalogKind as keyof typeof kindLabel)
                  : undefined);
              const linkedTitle = item?.artifactId
                ? (client.contentVersionTitle(
                    item.artifactId,
                    item.artifactRevision ?? undefined,
                  ) ?? t("conversation.linkedResourceFallback"))
                : "";
              const linkedVersion =
                item?.artifactRevision != null
                  ? `v${item.artifactRevision}`
                  : "";
              const linkedLabel = `${linkedTitle}${item?.reading ? ` · ${item.reading.chapter}` : ""}${linkedVersion ? ` · ${linkedVersion}` : ""}`;
              const originalTitle = item?.cognitiveObject
                ? (client.contentCatalog.find(
                    (entry) => entry.id === item.cognitiveObject!.contentId,
                  )?.title ?? t("conversation.linkedOriginalFallback"))
                : "";
              const { activeBranch, workStatus } =
                inputExecutionActivityPresentation(
                  runtime,
                  item,
                  item && client.online,
                );
              const recordStatus = item
                ? inputExecutionRecordStatus(runtime, item, client.online)
                : undefined;
              const WorkStatusIcon =
                workStatus?.kind === "paused"
                  ? Pause
                  : workStatus?.kind === "waiting"
                    ? Clock3
                    : CircleHelp;
              const showWorkStatus =
                activeBranch &&
                onInspect &&
                workStatus &&
                workStatus.kind !== "running";
              const itemMessages = item
                ? (groupMessagesByInputId.get(item.id) ?? [])
                : [];
              const itemAnswered = item
                ? responseAnswered(itemMessages, item.id) ||
                  outputs.some((o) => o.inputId === item.id) ||
                  scriptOutputs.some((o) => o.inputId === item.id)
                : false;
              const deliveryActive = delivery
                ? ["queued", "sending", "running"].includes(delivery.state) &&
                  !delivery.error &&
                  !delivery.cancelRequested
                : submission?.state === "sending" ||
                  submission?.state === "accepted";
              const hasActiveLiveTool = itemMessages.some(
                (m) =>
                  isPhysicalWorkToolMessage(m) &&
                  ["running", "generating", "pending"].includes(
                    m.tool?.status ?? "",
                  ),
              );
              const hasCompletedLiveToolWhileRunning =
                deliveryActive &&
                !itemAnswered &&
                itemMessages.some(isPhysicalWorkToolMessage);
              const liveToolExecution = Boolean(
                item &&
                  client.online &&
                  runtime.connected &&
                  !delivery?.error &&
                  !delivery?.cancelRequested &&
                  (!delivery ||
                    ["queued", "sending", "running"].includes(delivery.state)) &&
                  ((!activeBranch && recordStatus?.kind === "running") ||
                    (streamConnected && hasActiveLiveTool) ||
                    hasCompletedLiveToolWhileRunning),
              );
              const inspectStatus: ActivityStatus | undefined =
                recordStatus ??
                (liveToolExecution
                  ? { kind: "running", label: t("conversation.status.running") }
                  : undefined);
              const inspectable = !!inspectStatus && !!onInspect;
              const approvals = item
                ? (runtime.attention?.approvals.filter(
                    (a) => a.scope.inputId === item.id,
                  ) ?? [])
                : [];
              const targets =
                item &&
                !isDirectedContinuation(item.continuation) &&
                runtime.activity?.available &&
                runtime.connected &&
                client.online
                  ? runtime.activity.threads.filter(
                      (t) =>
                        t.inputId === item.id &&
                        t.kind === "execution" &&
                        t.lifecycle === "open" &&
                        t.continuation,
                    )
                  : [];
              const directedLabel =
                item?.continuation?.mode === "reply"
                  ? t("conversation.directed.reply")
                  : t("conversation.directed.supplement");
              const unsentAction = unsentLocalInputAction({
                delivery,
                localInput,
                hasSubmission: Boolean(submission),
                configured: runtime.configured,
              });
              const status = delivery?.supplement
                ? {
                    pending: t("conversation.directed.pending", {
                      label: directedLabel,
                    }),
                    delivered: t("conversation.directed.delivered", {
                      label: directedLabel,
                    }),
                    rejected: t("conversation.directed.rejected", {
                      label: directedLabel,
                    }),
                    unknown: t("conversation.directed.unknown", {
                      label: directedLabel,
                    }),
                  }[delivery.supplement]
                : submission
                  ? ""
                  : !delivery
                    ? unsentAction.statusLabel
                    : {
                        queued: "",
                        sending: "",
                        running: "",
                        completed: "",
                        failed:
                          delivery.error ||
                          publishedErrorInputs.has(item?.id ?? "")
                            ? ""
                            : t("conversation.status.failed"),
                        cancelled: itemMessages.some((message) => message.interrupted)
                          ? ""
                          : t("conversation.status.cancelled"),
                        merged: t("conversation.status.merged"),
                      }[delivery.state];
              const control = responseControls.get(id);
              const waiting = waitingResponses.get(id);
              const stopControl = control && (
                <StopResponse
                  key={control.inputId}
                  compact
                  delivery={control}
                  stopping={stopStates[control.inputId]?.pending ?? false}
                  error={stopStates[control.inputId]?.error ?? ""}
                  onStop={stopResponse}
                  available={client.online && runtime.connected}
                />
              );
              const resendControl =
                item &&
                onResend &&
                !submission &&
                delivery?.state === "failed" &&
                !delivery.retryable &&
                !item.continuation &&
                item.author.actantId === client.boot?.actantId;
              const isCollaboratorAuthor = Boolean(
                item && isCollaboratorActantId(item.author.actantId),
              );
              const node = (
                <Fragment key={id}>
                  {dateDivider}
                  <article
                    className={
                      "message conversation-message" +
                      (reply ? " agent-reply " + reply.kind : " human-message")
                    }
                    key={id}
                    data-author-role={
                      isCollaboratorAuthor ? "collaborator" : undefined
                    }
                    data-input-id={item?.id ?? reply?.inputId ?? undefined}
                    data-submission-state={submission?.state}
                    data-message-id={id}
                    data-starts-turn={startsTurn || undefined}
                    data-background-execution={activeBranch || undefined}
                    data-tool-execution={
                      (!activeBranch && liveToolExecution) || undefined
                    }
                    data-execution-inspectable={inspectable || undefined}
                    data-execution-record={
                      (!activeBranch &&
                        !liveToolExecution &&
                        inspectable &&
                        recordStatus?.kind) ||
                      undefined
                    }
                    data-supplement-target={targets.length > 0 || undefined}
                    onClick={
                      inspectable && item && onInspect
                        ? (event) => {
                            // The card is a shortcut, not a wrapper button:
                            // nested references/actions and selecting original
                            // message text keep their own interaction.
                            if (
                              document.getSelection()?.isCollapsed === false ||
                              (event.target instanceof Element &&
                                event.target.closest(
                                  "button, a, input, textarea, select, summary, [role=button], [contenteditable=true], [data-quote-ui], [data-quote-ignore], .sent-text-quotes",
                                ))
                            )
                              return;
                            onInspect(item.id);
                          }
                        : undefined
                    }
                    aria-description={
                      activeBranch
                        ? t("conversation.aria.backgroundRunning")
                        : liveToolExecution
                          ? t("conversation.aria.toolRunning")
                          : recordStatus
                            ? t("conversation.aria.activity", {
                                label: recordStatus.label,
                              })
                            : undefined
                    }
                    data-streaming={reply?.streaming || undefined}
                    data-stream-output-id={reply?.streamOutputId}
                    data-stream-active={
                      (streamConnected &&
                        reply?.streaming &&
                        (!reply.tool || reply.tool.status === "generating")) ||
                      undefined
                    }
                  >
                    {reply && takeoffMessageIds.includes(id) && (
                      <PerchedButterflyTakeoff
                        onDone={() =>
                          setTakeoffMessageIds((prev) =>
                            prev.filter((entry) => entry !== id),
                          )
                        }
                      />
                    )}
                    {observationMode && item && (
                      <div className="observation-speaker" data-quote-ignore="true">
                        {isCollaboratorAuthor &&
                        observationPartnerKind !== "human" ? (
                          <Bot size={13} aria-hidden="true" />
                        ) : (
                          <UserRound size={13} aria-hidden="true" />
                        )}
                        <span>
                          {isCollaboratorAuthor
                            ? observationPartnerName ||
                              actorName(state, item.author.actantId)
                            : actorName(state, item.author.actantId)}
                        </span>
                      </div>
                    )}
                    {item?.continuation && (
                      <Button
                        unstyled
                        className="message-source response-source"
                        aria-label={
                          item.continuation.mode === "reply"
                            ? t("conversation.source.viewReply")
                            : t("conversation.source.viewSupplement")
                        }
                        onClick={() => onInspect?.(item.continuation!.inputId)}
                      >
                        <span>
                          {stateInputById
                            .get(item.continuation!.inputId)
                            ?.body.slice(0, 50) ||
                            t("conversation.source.originalWork")}
                        </span>
                        <ChevronRight size={12} aria-hidden />
                      </Button>
                    )}
                    {reply?.inputId &&
                      (timeline[index - 1]?.input?.id ??
                        timeline[index - 1]?.reply?.inputId ??
                        timeline[index - 1]?.references?.inputId) !==
                        reply.inputId && (
                        <Button
                          unstyled
                          className="message-source response-source"
                          aria-label={t("conversation.source.replyAria", {
                            text: replySourceText,
                          })}
                          title={replySourceText}
                          onClick={() => revealMessage(reply.inputId!)}
                        >
                          <span>{replySourceText}</span>
                        </Button>
                      )}
                    {item?.intent && (
                      <small className="message-intent">
                        {inputIntents[item.intent].label}
                      </small>
                    )}
                    {item?.channelOrigin && (
                      <small
                        className="message-channel-origin"
                        data-channel-origin={item.channelOrigin.channel}
                      >
                        <ChannelBrandIcon
                          channel={item.channelOrigin.channel}
                          size={11}
                        />
                        <span>
                          {CHANNEL_UI_META[item.channelOrigin.channel].name}
                          {item.channelOrigin.peerName &&
                          item.channelOrigin.peerName !==
                            CHANNEL_UI_META[item.channelOrigin.channel].name
                            ? ` · ${item.channelOrigin.peerName}`
                            : ""}
                        </span>
                      </small>
                    )}
                    {item?.selection && (
                      <blockquote>{item.selection}</blockquote>
                    )}
                    {!!item?.textQuotes?.length && onOpenQuote && (
                      <SentTextQuotes
                        quotes={item.textQuotes}
                        onOpen={onOpenQuote}
                        message={{ source: messageSource, body: item.body }}
                      />
                    )}
                    {item ? (() => {
                      const regularExecutionFiles = (
                        item.executionFiles ?? []
                      ).filter((f) => !isStagedDraftExecutionFile(f));
                      const hiddenStagedDraftFiles = (
                        item.executionFiles ?? []
                      ).filter((f) => isStagedDraftExecutionFile(f));
                      const { refs: leadingRefs, displayBody } = item.body
                        ? extractLeadingLibraryRefs(item.body)
                        : { refs: [], displayBody: "" };
                      const hasDraftInLeadingRefs = leadingRefs.some(
                        (r) => r.isDraft,
                      );
                      const legacyStagedDraftFiles = hasDraftInLeadingRefs
                        ? []
                        : hiddenStagedDraftFiles;
                      return (
                      <>
                        {(!!regularExecutionFiles.length ||
                          !!item.attachments?.length) && (
                          <div className="message-attachments">
                            {regularExecutionFiles.map((file, fileIndex) =>
                              file.kind === "browser" && client.boot ? (
                                <BrowserInputFile
                                  key={file.id}
                                  file={file}
                                  conversation={{
                                    centerId: client.boot.centerId,
                                    principalId: client.boot.principalId,
                                    projectId: item.projectId,
                                    conversationId: discussionId(item),
                                  }}
                                />
                              ) : (
                                <span
                                  className="message-attachment message-file-chip"
                                  key={file.targetId + fileIndex}
                                >
                                  <MessageFileLabel
                                    name={file.name}
                                    kind={
                                      file.kind === "browser-workspace" ||
                                      isMachineDirectory(file)
                                        ? "folder"
                                        : "file"
                                    }
                                  />
                                </span>
                              ),
                            )}
                            {item.attachments?.map((a, index) => (
                              <AttachmentPreview
                                key={a.assetId + index}
                                attachment={a}
                                client={client}
                                onOpen={onOpen}
                                onNotice={onNotice}
                                source={
                                  localInput
                                    ? undefined
                                    : {
                                        projectId: item.projectId,
                                        conversationId: discussionId(item),
                                        inputId: item.id,
                                      }
                                }
                              />
                            ))}
                          </div>
                        )}
                        {displayBody && (
                          <p
                            data-quotable={!localInput || undefined}
                            {...textSource}
                          >
                            {displayBody}
                          </p>
                        )}
                        {(leadingRefs.length > 0 ||
                          legacyStagedDraftFiles.length > 0) && (
                          <div
                            className="message-library-refs"
                            role="group"
                            aria-label={t("conversation.refs.groupLabel")}
                            data-quote-ignore="true"
                          >
                            {leadingRefs.map((ref) => {
                              if (ref.isDraft && ref.draftProjectId) {
                                return (
                                  <Button
                                    key={ref.id}
                                    unstyled
                                    className="message-object-link message-library-ref-chip is-draft"
                                    aria-label={t(
                                      "conversation.refs.openDraftAria",
                                      { title: ref.title },
                                    )}
                                    onClick={() =>
                                      onOpenStagedDraft?.(ref.draftProjectId!)
                                    }
                                  >
                                    <span
                                      className="message-resource-icon is-draft"
                                      aria-hidden="true"
                                    >
                                      <SquarePen />
                                    </span>
                                    <span className="message-resource-title">
                                      {ref.title}
                                    </span>
                                    <small className="message-resource-badge is-draft">
                                      {t("conversation.refs.draftBadge")}
                                    </small>
                                  </Button>
                                );
                              }
                              const matchedKind =
                                client.contentCatalog.find(
                                  (entry) => entry.id === ref.id,
                                )?.kind ??
                                state.artifacts.find(
                                  (entry) => entry.id === ref.id,
                                )?.content.kind;
                              const validKind =
                                matchedKind && matchedKind in kindLabel
                                  ? (matchedKind as keyof typeof kindLabel)
                                  : null;
                              return (
                                <Button
                                  key={ref.id}
                                  unstyled
                                  className="message-object-link message-library-ref-chip"
                                  onClick={() => onOpen(ref.id)}
                                >
                                  <span
                                    className="message-resource-icon"
                                    aria-hidden="true"
                                  >
                                    {validKind ? (
                                      <ObjectIcon kind={validKind} />
                                    ) : (
                                      <BookOpen />
                                    )}
                                  </span>
                                  <span className="message-resource-title">
                                    {ref.title}
                                  </span>
                                </Button>
                              );
                            })}
                            {legacyStagedDraftFiles.map((file, idx) => (
                              <span
                                key={file.targetId + "-draft-" + idx}
                                className="message-object-link message-library-ref-chip is-draft is-static"
                              >
                                <span
                                  className="message-resource-icon is-draft"
                                  aria-hidden="true"
                                >
                                  <SquarePen />
                                </span>
                                <span className="message-resource-title">
                                  {stagedDraftDisplayTitle(file.name)}
                                </span>
                                <small className="message-resource-badge is-draft">
                                  {t("conversation.refs.draftBadge")}
                                </small>
                              </span>
                            ))}
                          </div>
                        )}
                        {(item.artifactId ||
                          (item.cognitiveObject && onOpenCognitiveObject) ||
                          item.localFile) && (
                          <div
                            className="message-resources"
                            role="group"
                            aria-label={t("conversation.resources.groupLabel")}
                            data-quote-ignore="true"
                          >
                            {item.artifactId && (
                              <Tooltip
                                label={t(
                                  "conversation.resources.openTooltip",
                                  {
                                    kind: linkedKind
                                      ? kindLabel[linkedKind]
                                      : t("conversation.resources.genericKind"),
                                    label: linkedLabel,
                                  },
                                )}
                              >
                                <Button
                                  unstyled
                                  className="message-object-link"
                                  aria-label={t(
                                    "conversation.resources.openAria",
                                    { label: linkedLabel },
                                  )}
                                  onClick={() =>
                                    onOpen(
                                      item.artifactId!,
                                      item.artifactRevision ?? undefined,
                                      undefined,
                                      item.reading?.location,
                                    )
                                  }
                                >
                                  <span
                                    className="message-resource-icon"
                                    aria-hidden
                                  >
                                    {linkedKind ? (
                                      <ObjectIcon kind={linkedKind} />
                                    ) : (
                                      <Link2 />
                                    )}
                                  </span>
                                  <span className="message-resource-title">
                                    {linkedTitle}
                                  </span>
                                  {item.reading && (
                                    <span className="message-resource-location">
                                      {item.reading.chapter}
                                    </span>
                                  )}
                                  {linkedVersion && (
                                    <small className="message-resource-version">
                                      {linkedVersion}
                                    </small>
                                  )}
                                </Button>
                              </Tooltip>
                            )}
                            {item.cognitiveObject && onOpenCognitiveObject && (
                              <Tooltip
                                label={t(
                                  "conversation.resources.openOriginalTooltip",
                                  {
                                    title: originalTitle,
                                    version:
                                      item.cognitiveObject.object.versionRef,
                                  },
                                )}
                              >
                                <Button
                                  unstyled
                                  className="message-object-link"
                                  aria-label={t(
                                    "conversation.resources.openOriginalAria",
                                    {
                                      title: originalTitle,
                                      version:
                                        item.cognitiveObject.object.versionRef,
                                    },
                                  )}
                                  onClick={() =>
                                    onOpenCognitiveObject(item.cognitiveObject!)
                                  }
                                >
                                  <span
                                    className="message-resource-icon"
                                    aria-hidden
                                  >
                                    <Link2 />
                                  </span>
                                  <span className="message-resource-title">
                                    {originalTitle}
                                  </span>
                                  <small className="message-resource-version">
                                    {item.cognitiveObject.object.versionRef}
                                  </small>
                                </Button>
                              </Tooltip>
                            )}
                            {item.localFile && (
                              <small
                                className="message-local-file"
                                title={t(
                                  "conversation.resources.localFileTitle",
                                )}
                              >
                                {t("conversation.resources.localFileLabel", {
                                  name: item.localFile.name,
                                })}
                              </small>
                            )}
                          </div>
                        )}
                      </>
                      );
                    })() : (
                      <>
                        {(observationMode || showAgentSpeaker) &&
                          reply?.kind === "reply" &&
                          (!previous ||
                            Boolean(previous.input) ||
                            previous.reply?.kind !== "reply" ||
                            ("extraItem" in previous && Boolean(previous.extraItem)) ||
                            startsTurn) && (
                            <div
                              className="observation-speaker is-agent"
                              data-quote-ignore="true"
                            >
                              <BrandMark />
                              <span>{observationAgentName || "Morphz"}</span>
                            </div>
                          )}
                        <div
                          className="reply-content"
                        {...textSource}
                        data-quotable={
                          reply?.kind === "reply" || reply?.kind === "error"
                            ? true
                            : undefined
                        }
                      >
                        {reply?.kind === "evaluation" ? (
                          <EvaluationMessage
                            message={reply}
                            streaming={!!(streamConnected && reply.streaming)}
                            renderText={(text) => (
                              <SafeMarkdown
                                resourceScope={{
                                  projectId: reply!.projectId,
                                  conversationId: reply!.conversationId,
                                  threadId: reply?.threadId,
                                  rootTurnId: reply?.rootId ?? undefined,
                                  browserWorkspace: client.boot
                                    ? {
                                        centerId: client.boot.centerId,
                                        principalId: client.boot.principalId,
                                      }
                                    : undefined,
                                }}
                                state={state}
                                catalog={client.contentCatalog}
                                onOpen={onOpen}
                                streaming={
                                  !!(streamConnected && reply.streaming)
                                }
                              >
                                {text}
                              </SafeMarkdown>
                            )}
                          />
                        ) : reply?.kind === "error" && reply.failure ? (
                          <RuntimeMessageError message={reply} />
                        ) : reply?.tool ? (
                          <ToolMessage message={reply} state={state} />
                        ) : (
                          <>
                            <SafeMarkdown
                              resourceScope={{
                                projectId: reply!.projectId,
                                conversationId: reply!.conversationId,
                                threadId: reply?.threadId,
                                rootTurnId: reply?.rootId ?? undefined,
                                browserWorkspace: client.boot
                                  ? {
                                      centerId: client.boot.centerId,
                                      principalId: client.boot.principalId,
                                    }
                                  : undefined,
                              }}
                              state={state}
                              catalog={client.contentCatalog}
                              onOpen={onOpen}
                              streaming={
                                !!(streamConnected && reply?.streaming)
                              }
                            >
                              {streamConnected && reply?.streaming
                                ? reply!.text
                                : stripAppInlineBlocks(reply!.text)}
                            </SafeMarkdown>
                            <AppInlineBlocks
                              text={reply!.text}
                              streaming={!!(streamConnected && reply?.streaming)}
                              onOpenObject={onOpen}
                            />
                          </>
                        )}
                      </div>
                      </>
                    )}
                    {item && inspectable && inspectStatus && (
                      <MessageActivityLink
                        status={inspectStatus}
                        live={activeBranch || liveToolExecution}
                        onOpen={() => onInspect?.(item.id)}
                      />
                    )}
                    {item && (() => {
                      const delayed = delayedRepliesByInputId.get(item.id);
                      if (!delayed) return null;
                      const delayedTime = new Date(delayed.createdAt);
                      const formattedTime = Number.isNaN(delayedTime.getTime())
                        ? ""
                        : delayedTime.toLocaleTimeString(intlLocale(), {
                            hour: "2-digit",
                            minute: "2-digit",
                            hour12: false,
                          });
                      const label =
                        delayed.count > 1
                          ? t("conversation.nav.delayedReplyMultiple", {
                              count: delayed.count,
                            })
                          : t("conversation.nav.delayedReplySingle", {
                              time: formattedTime,
                            });
                      return (
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          className="message-delayed-reply-link h-auto min-h-[22px] gap-1 px-1.5 py-0.5 text-[12px] font-normal [@media(pointer:coarse)]:min-h-0"
                          aria-label={t("conversation.nav.delayedReplyAria")}
                          onClick={() => revealMessage(delayed.latestMessageId)}
                        >
                          <CornerDownRight size={12} aria-hidden="true" />
                          <span>{label}</span>
                        </Button>
                      );
                    })()}
                    {reply?.kind !== "tool" && (
                      <div
                        className="message-meta"
                        data-work-actions={
                          Boolean(
                            item &&
                            ((onSupplement && targets.length > 0) ||
                              showWorkStatus),
                          ) || undefined
                        }
                      >
                        {reply?.interrupted && (
                          <span>{t("conversation.message.interrupted")}</span>
                        )}
                        {!item &&
                          reply &&
                          reply.kind === "reply" &&
                          !reply.streaming &&
                          reply.text.trim() &&
                          onForwardReply && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="xs"
                              className="message-forward"
                              aria-label={
                                forwardReplyLabel ||
                                t("conversation.message.forward")
                              }
                              onClick={() =>
                                onForwardReply(stripAppInlineBlocks(reply.text))
                              }
                            >
                              <Forward size={13} aria-hidden="true" />
                              <span>
                                {forwardReplyLabel ||
                                  t("conversation.message.forward")}
                              </span>
                            </Button>
                          )}
                        <MessageActions
                          createdAt={createdAt}
                          client={client}
                          saveProjectId={
                            reply &&
                            reply.kind === "reply" &&
                            !reply.streaming &&
                            reply.text.trim()
                              ? (() => {
                                  const kind = projectKindById.get(
                                    reply.projectId,
                                  );
                                  if (kind === "project" || kind === "desk")
                                    return reply.projectId;
                                  return personalDeskId;
                                })()
                              : undefined
                          }
                          onOpen={onOpen}
                          onNotice={onNotice}
                          share={{
                            text: item
                              ? item.body
                              : reply!.kind === "evaluation"
                                ? evaluationDisplayText(reply!)
                                : reply!.text,
                            author: item
                              ? item.author.actantId === client.boot?.actantId
                                ? t("conversation.author.me")
                                : actorName(state, item.author.actantId)
                              : "Morphz",
                            createdAt,
                            format:
                              item || reply?.kind === "progress"
                                ? "plain"
                                : "markdown",
                            partial: !!(
                              reply?.streaming ||
                              reply?.incomplete ||
                              reply?.truncated
                            ),
                            quotes:
                              item?.textQuotes?.map(({ text, comment }) => ({
                                text,
                                comment,
                              })) ?? [],
                            attachments:
                              item?.attachments?.map(
                                (attachment) => attachment.name,
                              ) ?? [],
                            state,
                            catalog: client.contentCatalog,
                          }}
                          control={
                            item && (stopControl || resendControl) ? (
                              <>
                                {stopControl}
                                {resendControl && (
                                  <Tooltip
                                    label={t(
                                      "conversation.message.resendOriginal",
                                    )}
                                  >
                                    <Button
                                      unstyled
                                      className="message-copy message-resend"
                                      aria-label={t(
                                        "conversation.message.resendOriginal",
                                      )}
                                      disabled={
                                        !runtime.connected ||
                                        !client.online ||
                                        resendStates[item.id]?.pending
                                      }
                                      onClick={() => void resend(item.id)}
                                    >
                                      {resendStates[item.id]?.pending ? (
                                        <LoaderCircle
                                          size={13}
                                          aria-hidden="true"
                                        />
                                      ) : (
                                        <RotateCcw
                                          size={13}
                                          aria-hidden="true"
                                        />
                                      )}
                                    </Button>
                                  </Tooltip>
                                )}
                              </>
                            ) : undefined
                          }
                          text={
                            item
                              ? quotedInputText(item.body, item.textQuotes)
                              : reply!.kind === "evaluation"
                                ? evaluationDisplayText(reply!)
                                : reply!.text
                          }
                        />
                        {item &&
                          ((onSupplement && targets.length > 0) ||
                            showWorkStatus) && (
                            <span className="message-work-actions">
                              {onSupplement && targets.length > 0 && (
                                <Tooltip
                                  label={
                                    targets.length === 1
                                      ? t("conversation.message.supplement")
                                      : t(
                                          "conversation.message.chooseSupplementBranch",
                                        )
                                  }
                                >
                                  <Button
                                    unstyled
                                    className={`message-execution-link message-supplement${targets.some((target) => !!target.userInputRequest) ? " needs-input" : ""}`}
                                    ref={
                                      targets.some(
                                        (target) => !!target.userInputRequest,
                                      )
                                        ? observeSupplementAttention
                                        : undefined
                                    }
                                    aria-label={
                                      targets.length === 1
                                        ? t("conversation.message.supplement")
                                        : t(
                                            "conversation.message.chooseSupplementBranch",
                                          )
                                    }
                                    onClick={() =>
                                      targets.length === 1
                                        ? onSupplement(
                                            targets[0]!.continuation!,
                                          )
                                        : onInspect?.(item.id)
                                    }
                                  >
                                    <MessageSquarePlus
                                      size={14}
                                      aria-hidden="true"
                                    />
                                    {targets.length > 1 && (
                                      <ChevronRight
                                        size={12}
                                        aria-hidden="true"
                                      />
                                    )}
                                  </Button>
                                </Tooltip>
                              )}
                              {showWorkStatus && onInspect && workStatus && (
                                <Button
                                  unstyled
                                  className="message-execution-link message-work-status"
                                  data-status={workStatus.kind}
                                  aria-label={t(
                                    "conversation.message.backgroundWorkAria",
                                    { label: workStatus.label },
                                  )}
                                  title={t(
                                    "conversation.message.viewExecutionTitle",
                                    { label: workStatus.label },
                                  )}
                                  onClick={() => onInspect(item.id)}
                                >
                                  <WorkStatusIcon
                                    size={14}
                                    aria-hidden="true"
                                  />
                                  <span>{workStatus.label}</span>
                                </Button>
                              )}
                            </span>
                          )}
                        {reply?.truncated && (
                          <span>{t("conversation.message.truncated")}</span>
                        )}
                        {(() => {
                          if (
                            !reply ||
                            reply.kind === "evaluation" ||
                            reply.streaming ||
                            !channelDeliveries
                          ) {
                            return null;
                          }
                          const matched =
                            (reply.sequence !== undefined
                              ? channelDeliveries.get(`seq:${reply.sequence}`)
                              : undefined) ??
                            (reply.inputId
                              ? channelDeliveries.get(`in:${reply.inputId}`)
                              : undefined);
                          if (!matched || matched.state === "delivered") {
                            return null;
                          }
                          const channelLabel = activeChannelKind
                            ? CHANNEL_UI_META[activeChannelKind].name
                            : t("conversation.channel.fallback");
                          if (
                            matched.state === "pending" ||
                            matched.state === "streaming"
                          ) {
                            return (
                              <span
                                className="message-channel-sync"
                                data-delivery-id={matched.deliveryId}
                              >
                                {t("conversation.channel.syncing", {
                                  channel: channelLabel,
                                })}
                              </span>
                            );
                          }
                          const uncertainty = activeChannelKind
                            ? channelDeliveryUncertainty(matched, activeChannelKind)
                            : null;
                          const canRetryChannelDelivery =
                            !uncertainty &&
                            !(
                              matched.state === "quarantined" &&
                              isAttachmentDeliveryErrorClass(matched.errorClass)
                            );
                          const retrying = Boolean(
                            retryingDeliveryIds?.has(matched.deliveryId),
                          );
                          return (
                            <span
                              className="message-channel-sync is-failed"
                              data-delivery-id={matched.deliveryId}
                            >
                              <span>
                                {uncertainty ??
                                  t("conversation.channel.syncFailed", {
                                    channel: channelLabel,
                                    reason: deliveryErrorExplanation(
                                      matched.errorClass,
                                    ),
                                  })}
                              </span>
                              {canRetryChannelDelivery && onRetryChannelDelivery && (
                                <Button
                                  type="button"
                                  variant="link"
                                  size="xs"
                                  className="channel-retry-button h-auto min-h-0 px-0.5 py-0 text-[11px] leading-4"
                                  disabled={retrying}
                                  onClick={() =>
                                    void onRetryChannelDelivery(
                                      matched.deliveryId,
                                    )
                                  }
                                >
                                  {retrying
                                    ? t("conversation.channel.retrying")
                                    : t("conversation.channel.retrySync")}
                                </Button>
                              )}
                            </span>
                          );
                        })()}
                        {!observationMode &&
                          item &&
                          item.author.actantId !== client.boot?.actantId && (
                            <span>
                              {actorName(state, item.author.actantId)}
                            </span>
                          )}
                        {item && status && <span>{status}</span>}
                      </div>
                    )}
                    {delivery?.error &&
                      !publishedErrorInputs.has(item?.id ?? "") && (
                        <div className="delivery-error" role="alert">
                          {delivery.error}
                        </div>
                      )}
                    {item && submission?.state === "sending" && (
                      <span
                        className="message-submission"
                        role="status"
                        aria-label={t("conversation.submission.sending")}
                      >
                        <LoaderCircle size={16} aria-hidden="true" />
                      </span>
                    )}
                    {item && submission?.state === "failed" && (
                      <>
                        <Button
                          unstyled
                          className="message-submission retry-submission"
                          aria-label={t("conversation.submission.retryAria")}
                          title={t("conversation.submission.failedTitle", {
                            error:
                              submission.error ??
                              t("conversation.submission.retryFallback"),
                          })}
                          disabled={!runtime.configured || !client.online}
                          onClick={() => void onRetry(item.id)}
                        >
                          <RotateCcw size={16} aria-hidden="true" />
                        </Button>
                        {(submission.error || onEditFailedInput || onDiscardFailedInput) && (
                          <div
                            className="local-submission-recovery"
                            data-quote-ignore="true"
                          >
                            {submission.error && (
                              <div
                                className="delivery-error local-submission-error"
                                role="alert"
                              >
                                {submission.error}
                              </div>
                            )}
                            {(onEditFailedInput || onDiscardFailedInput) && (
                              <div className="local-submission-actions">
                                {onEditFailedInput && (
                                  <Button
                                    unstyled
                                    className="local-submission-action is-primary"
                                    onClick={() => onEditFailedInput(item.id)}
                                  >
                                    {t("conversation.submission.editFailed")}
                                  </Button>
                                )}
                                {onDiscardFailedInput && (
                                  <Button
                                    unstyled
                                    className="local-submission-action"
                                    aria-label={t(
                                      "conversation.submission.removeFailedAria",
                                    )}
                                    onClick={() => onDiscardFailedInput(item.id)}
                                  >
                                    {t("conversation.submission.removeFailed")}
                                  </Button>
                                )}
                              </div>
                            )}
                          </div>
                        )}
                      </>
                    )}
                    {item && resendStates[item.id]?.error && (
                      <div className="delivery-error" role="alert">
                        {resendStates[item.id]!.error}
                      </div>
                    )}
                    {item && unsentAction.actionLabel && (
                      <Button
                        unstyled
                        className="retry-input"
                        onClick={() => void onRetry(item.id)}
                      >
                        {unsentAction.actionLabel}
                      </Button>
                    )}
                  </article>
                  {approvals.length > 0 && (
                    <ApprovalList
                      entries={approvals}
                      client={client}
                      available={
                        !!(
                          client.online &&
                          runtime.connected &&
                          runtime.attention?.available
                        )
                      }
                      getOnInspect={
                        item && onInspect
                          ? () => () => onInspect(item.id)
                          : undefined
                      }
                    />
                  )}
                  {item &&
                    waiting &&
                    !runtime.activity?.threads.some(
                      (thread) =>
                        thread.lifecycle === "open" &&
                        thread.inputId === item.id &&
                        !!thread.userInputRequest,
                    ) && (
                      <ResponseWaiting
                        inputId={item.id}
                        createdAt={item.createdAt}
                        {...waiting}
                      />
                    )}
                  {reply &&
                    continuingResponses.has(id) &&
                    !runtime.activity?.threads.some(
                      (thread) =>
                        thread.lifecycle === "open" &&
                        thread.inputId ===
                          continuingResponses.get(id)!.inputId &&
                        !!thread.userInputRequest,
                    ) && (
                      <ResponseWaiting
                        {...continuingResponses.get(id)!}
                        showElapsed={false}
                      />
                    )}
                </Fragment>
              );
              nextRowCache.set(id, { deps: rowDeps, node });
              return node;
            },
          );
          })()}
          {afterMessages}
        </div>
      ) : dialogueCanvas && !focused ? (
        <div
          className="conversation-empty conversation-empty-canvas"
          data-testid="dialogue-empty-state"
        >
          <div className="conversation-empty-emblem" aria-hidden="true">
            <BrandMark />
          </div>
          <h2 className="conversation-empty-title">
            {t("conversation.empty.canvasTitle")}
          </h2>
          <p className="conversation-empty-subtitle">
            {t("conversation.empty.canvasSubtitle")}
          </p>
          {onPickStarterPrompt && (
            <div
              className="conversation-empty-starters"
              role="group"
              aria-label={t("conversation.empty.startersLabel")}
            >
              {getDialogueStarterPrompts().map((starter) => (
                <Button
                  key={starter.label}
                  type="button"
                  variant="outline"
                  size="sm"
                  className="conversation-starter-chip h-auto min-h-8 rounded-full px-3.5 py-1.5 text-[12px] font-normal text-ink-secondary hover:text-ink motion-safe:hover:-translate-y-px"
                  onClick={() => onPickStarterPrompt(starter.prompt)}
                >
                  {starter.label}
                </Button>
              ))}
            </div>
          )}
        </div>
      ) : (
        <div className="conversation-empty">
          <p>
            {focused
              ? t("conversation.empty.focused")
              : t("conversation.empty.default")}
          </p>
          {focused && hasOtherHistory && (
            <Button
              variant="secondary"
              size="sm"
              className="secondary-action"
              onClick={() => setAllHistory(true)}
            >
              {t("conversation.empty.viewAll")}
            </Button>
          )}
        </div>
      )}
      {awayFromLatest && (
        <div className="conversation-return">
          <Button
            unstyled
            ref={latestButton}
            className="new-exchange"
            data-return-state={returnState}
            onClick={returnLatest}
          >
            {returnState === "active" && (
              <span className="new-exchange-live" aria-hidden="true">
                <span />
                <span />
                <span />
              </span>
            )}
            {returnState === "unread" && (
              <span className="new-exchange-dot" aria-hidden="true" />
            )}
            <span className="new-exchange-label">
              {returnState === "active"
                ? t("conversation.return.active")
                : returnState === "unread"
                  ? t("conversation.return.unread")
                  : t("conversation.return.latest")}
            </span>
            <ArrowDown
              size={13}
              strokeWidth={2}
              className="new-exchange-arrow"
              aria-hidden="true"
            />
          </Button>
        </div>
      )}
      <ConversationMessageNavigator
        scrollerRef={scroller}
        anchors={navAnchors}
        contentVersion={contentVersion}
        hasEarlierHistory={hasEarlierHistory}
        loadingEarlier={loadingEarlier}
        onLoadEarlier={
          hasEarlierHistory && onLoadEarlierHistory
            ? () => void loadEarlier()
            : undefined
        }
        onReveal={revealMessage}
      />
    </section>
  );
}

export function StopResponse({
  delivery,
  stopping,
  error,
  onStop,
  available = true,
  compact = false,
}: {
  delivery: ConversationRuntime["deliveries"][number];
  stopping: boolean;
  error: string;
  onStop: (inputId: string) => Promise<void>;
  available?: boolean;
  compact?: boolean;
}) {
  useLocale();
  const pending = stopping || delivery.cancelRequested;
  const label = pending
    ? t("conversation.stop.pendingAria")
    : t("conversation.stop.aria");
  const Container = compact ? "span" : "div";
  const stopControl = (
    <Button
      unstyled
      className="stop-response"
      aria-label={label}
      aria-busy={pending || undefined}
      title={pending ? t("conversation.stop.stopping") : undefined}
      disabled={pending || !available}
      onClick={() => {
        if (!pending) void onStop(delivery.inputId);
      }}
    >
      {pending ? (
        <LoaderCircle size={12} className="spin" aria-hidden="true" />
      ) : (
        <Square size={12} fill="currentColor" aria-hidden="true" />
      )}
      {!compact && (
        <span>
          {pending
            ? t("conversation.stop.stopping")
            : t("conversation.stop.action")}
        </span>
      )}
    </Button>
  );
  return (
    <Container
      className={`response-controls${compact ? " message-stop-controls" : ""}`}
      data-response-input-id={delivery.inputId}
      data-stop-pending={pending || undefined}
    >
      {pending || !available ? (
        stopControl
      ) : (
        <Tooltip label={t("conversation.stop.action")}>{stopControl}</Tooltip>
      )}
      {error && (
        <span className="delivery-error" role="alert">
          {error}
        </span>
      )}
    </Container>
  );
}

function deriveDocumentTitleFromReply(text: string): string {
  for (const raw of text.split(/\r?\n/)) {
    const clean = raw
      .replace(/^#+\s*/, "")
      .replace(/[*_`>#~]+/g, "")
      .trim();
    if (clean) return clean.slice(0, 60);
  }
  return t("conversation.saveDoc.defaultTitle");
}

export const MessageActions = memo(function MessageActions({
  createdAt,
  text,
  control,
  share,
  client,
  saveProjectId,
  onOpen,
  onNotice,
}: MessageActionProps) {
  const locale = useLocale();
  // Locale formatting is relatively expensive across a long history. The
  // timestamp is immutable while typing or streaming, unlike the message body.
  const formattedTime = useMemo(
    () =>
      new Date(createdAt).toLocaleString(intlLocale(locale), {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      }),
    [createdAt, locale],
  );
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState(false);
  const [sharing, setSharing] = useState<MessageShareContent | null>(null);
  const [savingDoc, setSavingDoc] = useState(false);
  const [savedDocId, setSavedDocId] = useState<string | null>(null);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1600);
    return () => window.clearTimeout(timer);
  }, [copied]);
  async function handleSaveAsDocument() {
    if (!saveProjectId || savingDoc) return;
    if (savedDocId) {
      onOpen?.(savedDocId);
      return;
    }
    const trimmed = text.trim();
    if (!trimmed || !client.online) return;
    setSavingDoc(true);
    try {
      const title = deriveDocumentTitleFromReply(trimmed);
      const receipt = await client.execute({
        type: "create-artifact",
        projectId: saveProjectId,
        title,
        content: { kind: "document", markdown: trimmed },
      });
      setSavedDocId(receipt.entityId);
      onNotice?.(t("conversation.saveDoc.saved", { title }));
    } catch (cause) {
      onNotice?.(
        cause instanceof Error ? cause.message : t("conversation.saveDoc.failed"),
      );
    } finally {
      setSavingDoc(false);
    }
  }
  return (
    <>
      <span className="message-peek">
        <time dateTime={createdAt}>{formattedTime}</time>
        <Tooltip
          label={
            copied
              ? t("conversation.actions.copied")
              : t("conversation.actions.copy")
          }
        >
          <Button
            unstyled
            className="message-copy"
            aria-label={
              copied
                ? t("conversation.actions.copiedAria")
                : t("conversation.actions.copy")
            }
            onClick={async () => {
              setError(false);
              try {
                await copyMessage(text);
                setCopied(true);
              } catch {
                setCopied(false);
                setError(true);
              }
            }}
          >
            {copied ? (
              <Check size={13} aria-hidden="true" />
            ) : (
              <Copy size={13} aria-hidden="true" />
            )}
          </Button>
        </Tooltip>
        <Tooltip label={t("conversation.actions.shareImage")}>
          <Button
            unstyled
            className="message-copy message-share"
            aria-label={t("conversation.actions.shareImage")}
            disabled={
              !share.text.trim() &&
              !share.quotes.length &&
              !share.attachments.length
            }
            onClick={() => setSharing(share)}
          >
            <ImageIcon size={13} aria-hidden="true" />
          </Button>
        </Tooltip>
        {saveProjectId && (
          <Tooltip
            label={
              savedDocId
                ? t("conversation.actions.openSavedDoc")
                : t("conversation.actions.saveAsDoc")
            }
          >
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="message-save-doc"
              aria-label={
                savedDocId
                  ? t("conversation.actions.openSavedDoc")
                  : t("conversation.actions.saveAsDoc")
              }
              disabled={savingDoc || !client.online}
              onClick={() => void handleSaveAsDocument()}
            >
              {savedDocId ? (
                <Check size={13} aria-hidden="true" />
              ) : (
                <FilePlus2 size={13} aria-hidden="true" />
              )}
            </Button>
          </Tooltip>
        )}
        {control}
      </span>
      {error && (
        <span className="delivery-error" role="alert">
          {t("conversation.actions.copyFailed")}
        </span>
      )}
      {sharing && (
        <MessageShareDialog
          content={sharing}
          client={client}
          onClose={() => setSharing(null)}
        />
      )}
    </>
  );
}, sameMessageActionPresentation);

export function ToolMessage({
  message,
  state,
}: {
  message: LiveMessage;
  state: Workspace;
}) {
  useLocale();
  const tool = message.tool!;
  const presentation = liveToolPresentation(tool, state);
  const [copiedField, setCopiedField] = useState<"args" | "result" | null>(
    null,
  );
  const copyTimer = useRef<number | undefined>(undefined);
  const handleCopy = (field: "args" | "result", value: string) => {
    void copyMessage(value)
      .then(() => {
        setCopiedField(field);
        window.clearTimeout(copyTimer.current);
        copyTimer.current = window.setTimeout(() => setCopiedField(null), 1600);
      })
      .catch(() => {});
  };
  return (
    <details className="message-tool" data-tool-status={tool.status}>
      <summary>
        <ChevronRight className="tool-chevron" size={14} />
        <Wrench size={14} aria-hidden="true" />
        <span className="tool-name" title={presentation.detail}>
          {presentation.title}
          {presentation.detail ? ` · ${presentation.detail}` : ""}
        </span>
        <span className="tool-state">{presentation.statusLabel}</span>
      </summary>
      <div className="tool-details">
        {tool.arguments && (
          <>
            <div className="tool-detail-header">
              <span className="tool-detail-label">
                {t("conversation.tool.args")}
              </span>
              <Button
                unstyled
                className="inline-pre-copy"
                onClick={() => handleCopy("args", tool.arguments ?? "")}
              >
                {copiedField === "args" ? (
                  <Check size={12} aria-hidden="true" />
                ) : (
                  <Copy size={12} aria-hidden="true" />
                )}
                <span>
                  {copiedField === "args"
                    ? t("conversation.tool.copied")
                    : t("conversation.tool.copy")}
                </span>
              </Button>
            </div>
            <pre>{tool.arguments}</pre>
          </>
        )}
        {tool.result !== undefined && (
          <>
            <div className="tool-detail-header">
              <span className="tool-detail-label">
                {t("conversation.tool.result")}
              </span>
              {tool.result && (
                <Button
                  unstyled
                  className="inline-pre-copy"
                  onClick={() => handleCopy("result", tool.result ?? "")}
                >
                  {copiedField === "result" ? (
                    <Check size={12} aria-hidden="true" />
                  ) : (
                    <Copy size={12} aria-hidden="true" />
                  )}
                  <span>
                    {copiedField === "result"
                      ? t("conversation.tool.copied")
                      : t("conversation.tool.copy")}
                  </span>
                </Button>
              )}
            </div>
            <pre>{tool.result || t("conversation.tool.noTextOutput")}</pre>
          </>
        )}
        {tool.truncated && <small>{t("conversation.tool.truncated")}</small>}
      </div>
    </details>
  );
}
